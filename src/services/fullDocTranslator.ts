/**
 * fullDocTranslator.ts — 全文档翻译编排 + 双语导出
 *
 * 职责：
 *   - 以可配置并发（默认 3）驱动 translateParagraph，注入上下段语境
 *   - 支持 pause / resume / cancel，并实时上报进度、缓存命中、QA warning 数
 *   - 提供打印就绪的双语 Markdown / HTML 导出
 */

import type {
  ExtractedParagraph,
  FullDocJobStatus,
  FullDocTranslationProgress,
  GlossaryEntry,
  ParagraphTranslationResult,
  TranslationConfig,
} from '../types';
import {
  translateParagraph,
  type HttpFetcher,
  type TranslationCachePort,
} from './translationEngine';

export interface FullDocTranslateOptions {
  config: TranslationConfig;
  glossary: GlossaryEntry[];
  cache?: TranslationCachePort;
  onProgress: (progress: FullDocTranslationProgress) => void;
  onParagraphTranslated: (result: ParagraphTranslationResult) => void;
  /** 可选：注入自定义 fetch（测试 / 代理） */
  httpFetcher?: HttpFetcher;
}

const DEFAULT_CONCURRENCY = 3;
const MAX_CONCURRENCY = 8;

function clampConcurrency(value: number | undefined): number {
  const raw =
    Number.isFinite(value) && (value as number) > 0
      ? (value as number)
      : DEFAULT_CONCURRENCY;
  return Math.max(1, Math.min(MAX_CONCURRENCY, Math.floor(raw)));
}

export class FullDocTranslator {
  private status: FullDocJobStatus = 'idle';
  private paused = false;
  private cancelled = false;
  private waiters: Array<() => void> = [];
  private options: FullDocTranslateOptions | null = null;
  private progress: FullDocTranslationProgress = createInitialProgress();
  private startedAt: number | null = null;

  getStatus(): FullDocJobStatus {
    return this.status;
  }

  getProgress(): FullDocTranslationProgress {
    return { ...this.progress };
  }

  pause(): void {
    if (this.status !== 'running') return;
    this.paused = true;
    this.status = 'paused';
    this.emit();
  }

  resume(): void {
    if (this.status !== 'paused') return;
    this.paused = false;
    this.status = 'running';
    this.emit();
    const pending = this.waiters;
    this.waiters = [];
    for (const resolve of pending) resolve();
  }

  cancel(): void {
    if (this.status === 'completed' || this.status === 'cancelled') return;
    this.cancelled = true;
    this.status = 'cancelled';
    const pending = this.waiters;
    this.waiters = [];
    for (const resolve of pending) resolve();
    this.emit();
  }

  /**
   * 启动全文档翻译。返回 paragraphId → 译文 的映射。
   * 同一实例同一时刻只允许一个运行中的任务。
   */
  async start(
    paragraphs: ExtractedParagraph[],
    options: FullDocTranslateOptions,
  ): Promise<Map<string, ParagraphTranslationResult>> {
    if (this.status === 'running' || this.status === 'paused') {
      throw new Error('已有全文翻译任务正在运行，请先取消或等待其完成');
    }

    this.paused = false;
    this.cancelled = false;
    this.waiters = [];
    this.options = options;
    this.status = 'running';
    this.startedAt = Date.now();
    this.progress = {
      status: 'running',
      totalParagraphs: paragraphs.length,
      completedParagraphs: 0,
      cachedHits: 0,
      failedParagraphs: 0,
      qaWarnings: 0,
      currentPage: paragraphs[0]?.pageNumber ?? 0,
      startedAt: this.startedAt,
    };
    this.emit();

    const { config, glossary, cache, onParagraphTranslated, httpFetcher } = options;
    const results = new Map<string, ParagraphTranslationResult>();
    const concurrency = clampConcurrency(config.maxConcurrency);
    const useContext = config.includeContext;

    let cursor = 0;

    const runWorker = async (): Promise<void> => {
      while (true) {
        if (this.cancelled) return;

        await this.waitWhilePaused();
        if (this.cancelled) return;

        const index = cursor;
        cursor += 1;
        if (index >= paragraphs.length) return;

        const paragraph = paragraphs[index];
        const prevContext =
          useContext && index > 0 ? paragraphs[index - 1].text : undefined;
        const nextContext =
          useContext && index < paragraphs.length - 1
            ? paragraphs[index + 1].text
            : undefined;

        try {
          const result = await translateParagraph({
            paragraph,
            prevContext,
            nextContext,
            config,
            glossary,
            cache,
            httpFetcher,
          });

          results.set(paragraph.id, result);
          this.progress.completedParagraphs += 1;
          if (result.cached) this.progress.cachedHits += 1;
          this.progress.qaWarnings += result.qa.issues.filter(
            (issue) => issue.severity === 'warning',
          ).length;
          this.progress.currentPage = paragraph.pageNumber;
          onParagraphTranslated(result);
        } catch (error) {
          this.progress.failedParagraphs += 1;
          this.progress.currentPage = paragraph.pageNumber;
          this.progress.errorMessage =
            error instanceof Error ? error.message : String(error);
        }

        this.emit();
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => runWorker()));

    this.status = this.cancelled ? 'cancelled' : 'completed';
    this.emit();

    return results;
  }

  private async waitWhilePaused(): Promise<void> {
    while (this.paused && !this.cancelled) {
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
      });
    }
  }

  private emit(): void {
    if (!this.options) return;
    this.progress.status = this.status;
    if (this.status === 'running' || this.status === 'paused') {
      this.progress.startedAt = this.startedAt;
    }
    this.options.onProgress({ ...this.progress });
  }
}

function createInitialProgress(): FullDocTranslationProgress {
  return {
    status: 'idle',
    totalParagraphs: 0,
    completedParagraphs: 0,
    cachedHits: 0,
    failedParagraphs: 0,
    qaWarnings: 0,
    currentPage: 0,
    startedAt: null,
  };
}

// ---------------------------------------------------------------------------
// 导出：Markdown
// ---------------------------------------------------------------------------

function markdownQuote(text: string): string {
  return text
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
}

export function exportBilingualMarkdown(
  docTitle: string,
  paragraphs: ExtractedParagraph[],
  translations: Map<string, ParagraphTranslationResult>,
): string {
  const lines: string[] = [
    `# ${docTitle || '未命名文档'}`,
    '',
    '> 双语对照 · 由 VeritasPDF 生成',
    '',
  ];

  let currentPage = -1;

  for (const paragraph of paragraphs) {
    const result = translations.get(paragraph.id);

    if (paragraph.pageNumber !== currentPage) {
      currentPage = paragraph.pageNumber;
      lines.push(`## 第 ${currentPage} 页`, '');
    }

    lines.push(`### ¶${paragraph.indexOnPage + 1}（${paragraph.kind}）`, '');
    lines.push('**原文**', '', markdownQuote(paragraph.text), '');
    lines.push('**译文**', '');

    if (result) {
      lines.push(markdownQuote(result.translatedText));
      const warnings = result.qa.issues.filter((i) => i.severity === 'warning');
      if (!result.qa.passed) {
        lines.push('', `> ⚠️ 质检未通过（${result.qa.score}/100）`);
      } else if (warnings.length > 0) {
        lines.push(
          '',
          `> ⚠️ 质检提示（${result.qa.score}/100）：${warnings
            .map((issue) => issue.code)
            .join('、')}`,
        );
      }
    } else {
      lines.push('> （尚未翻译）');
    }

    lines.push('', '---', '');
  }

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// 导出：HTML
// ---------------------------------------------------------------------------

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function toHtmlParagraphs(text: string): string {
  return text
    .split('\n')
    .map((line) => escapeHtml(line))
    .join('<br />');
}

export function exportBilingualHtml(
  docTitle: string,
  paragraphs: ExtractedParagraph[],
  translations: Map<string, ParagraphTranslationResult>,
): string {
  const rows: string[] = [];
  let currentPage = -1;

  for (const paragraph of paragraphs) {
    const result = translations.get(paragraph.id);

    if (paragraph.pageNumber !== currentPage) {
      currentPage = paragraph.pageNumber;
      rows.push(
        `<tr class="page-divider"><td colspan="2">第 ${currentPage} 页</td></tr>`,
      );
    }

    rows.push(
      [
        '<tr class="para">',
        `  <td class="src" lang="en">${toHtmlParagraphs(paragraph.text)}</td>`,
        `  <td class="dst" lang="zh-CN">${
          result ? toHtmlParagraphs(result.translatedText) : '<em>（尚未翻译）</em>'
        }</td>`,
        '</tr>',
      ].join('\n'),
    );

    if (result) {
      const cls = result.qa.passed ? 'ok' : 'fail';
      rows.push(
        `<tr class="qa-row"><td colspan="2"><span class="qa ${cls}">QA ${result.qa.score}</span></td></tr>`,
      );
    }
  }

  return [
    '<!DOCTYPE html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1" />',
    `<title>${escapeHtml(docTitle || '未命名文档')} · 双语对照</title>`,
    '<style>',
    '  body { margin: 0; padding: 32px 20px 64px; font-family: "Source Han Serif SC", "Songti SC", Georgia, serif; line-height: 1.7; color: #1c1c1c; background: #fff; }',
    '  h1 { font-size: 26px; margin: 0 0 4px; }',
    '  .meta { color: #777; font-size: 13px; margin-bottom: 28px; }',
    '  table { width: 100%; border-collapse: collapse; table-layout: fixed; }',
    '  td { vertical-align: top; padding: 10px 14px; border-bottom: 1px solid #e6e6e6; }',
    '  td.src { width: 50%; font-size: 14.5px; }',
    '  td.dst { width: 50%; font-size: 15px; }',
    '  tr.page-divider td { background: #f4f4f4; font-weight: 600; font-size: 13px; letter-spacing: .04em; }',
    '  .qa { display: inline-block; font-size: 11px; padding: 1px 6px; border-radius: 999px; }',
    '  .qa.ok { background: #e7f5ec; color: #1f7a45; }',
    '  .qa.fail { background: #fdecec; color: #a12626; }',
    '  @media print {',
    '    body { padding: 0; }',
    '    tr.page-divider td { background: #eee; print-color-adjust: exact; }',
    '    tr.para, tr.qa-row { break-inside: avoid; page-break-inside: avoid; }',
    '  }',
    '</style>',
    '</head>',
    '<body>',
    `<h1>${escapeHtml(docTitle || '未命名文档')}</h1>`,
    '<div class="meta">双语对照 · 由 VeritasPDF 生成</div>',
    '<table>',
    '<tbody>',
    ...rows,
    '</tbody>',
    '</table>',
    '</body>',
    '</html>',
  ].join('\n');
}
