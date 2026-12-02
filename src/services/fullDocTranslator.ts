/**
 * fullDocTranslator.ts — 全文档翻译编排 + 双语导出
 *
 * 职责：
 *   - 以可配置并发（默认 3）驱动 translateParagraph，注入上下段语境
 *   - 支持 pause / resume / cancel，并实时上报进度、缓存命中、QA warning 数
 *   - 提供打印就绪的双语 Markdown / HTML 导出（排版保持 · 逐段交错）
 *
 * 导出的排版模型（`layoutPageParagraphs` 等）同时被
 * `<InterleavedBilingualView />` 复用，保证「屏幕上的交错视图」与
 * 「打印出来的 PDF」使用同一套单栏 / 双栏、通栏判定，不会一处两页一处一页。
 */

import type {
  ExtractedParagraph,
  FullDocJobStatus,
  FullDocTranslationProgress,
  GlossaryEntry,
  ParagraphKind,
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
// 排版模型：导出与交错视图共用的「单栏 / 双栏 + 通栏」判定
// ---------------------------------------------------------------------------

/** 归一化宽度超过该阈值的段落视为通栏（大标题、摘要、宽表说明等）。 */
export const FULL_WIDTH_WIDTH_THRESHOLD = 0.65;

/** 页面顶部区域的下界；该区域内的标题即使不满宽也按通栏处理。 */
export const TOP_ZONE_Y = 0.22;

/** 通栏判定的最小宽度：栏内小标题不该横跨两栏。 */
export const TOP_ZONE_MIN_WIDTH = 0.5;

const KIND_LABEL: Record<ParagraphKind, string> = {
  heading: '标题',
  body: '正文',
  caption: '图表说明',
  footnote: '脚注',
  formula: '公式',
  list: '列表',
};

/**
 * 是否通栏：`bbox.width > 0.65`（标题 / 摘要 / 宽元素），
 * 或贴近页眉且宽度过半的 heading。
 */
export function isFullWidthParagraph(paragraph: ExtractedParagraph): boolean {
  if (paragraph.bbox.width > FULL_WIDTH_WIDTH_THRESHOLD) return true;
  if (paragraph.kind !== 'heading') return false;
  return paragraph.bbox.y <= TOP_ZONE_Y && paragraph.bbox.width > TOP_ZONE_MIN_WIDTH;
}

/** 页内只要出现第二栏（`column === 1`）就判定为双栏排版。 */
export function pageHasTwoColumns(paragraphs: ExtractedParagraph[]): boolean {
  return paragraphs.some((paragraph) => paragraph.column === 1);
}

export interface PlacedParagraph {
  paragraph: ExtractedParagraph;
  /** 通栏：横跨两栏（等价 `grid-column: 1 / -1`） */
  fullWidth: boolean;
  /** 0 起始的栏序号 */
  column: number;
  /** 双栏页内的显式行号（1 起始）；0 表示单栏流式排列 */
  row: number;
}

export interface PageLayout {
  /** 该页是否为双栏排版 */
  twoColumn: boolean;
  /** 按原始阅读顺序（indexOnPage 升序）排好的段落 */
  placed: PlacedParagraph[];
}

/**
 * 计算一页的排版位置。
 *
 * 单栏页：全部段落 `fullWidth = true`，按阅读顺序流式堆叠。
 * 双栏页：每条栏内段落按所属栏独立累计行号（左栏上到下、右栏上到下），
 * 通栏段落单独占一行并把两栏一起「切断」重排——这样既保住视觉上的两栏版式，
 * 又让 DOM 顺序严格等于 PDF 的阅读顺序（复制 / 朗读都不会串栏）。
 */
export function layoutPageParagraphs(paragraphs: ExtractedParagraph[]): PageLayout {
  const ordered = [...paragraphs].sort((a, b) => a.indexOnPage - b.indexOnPage);
  const twoColumn = pageHasTwoColumns(ordered);

  if (!twoColumn) {
    return {
      twoColumn: false,
      placed: ordered.map((paragraph) => ({
        paragraph,
        fullWidth: true,
        column: 0,
        row: 0,
      })),
    };
  }

  const placed: PlacedParagraph[] = [];
  /** 当前栏段的起始行 */
  let base = 1;
  /** 两栏各自已占用的行数 */
  let used: [number, number] = [0, 0];

  for (const paragraph of ordered) {
    if (isFullWidthParagraph(paragraph)) {
      base += Math.max(used[0], used[1]);
      placed.push({ paragraph, fullWidth: true, column: 0, row: base });
      base += 1;
      used = [0, 0];
      continue;
    }

    const column = paragraph.column > 0 ? 1 : 0;
    placed.push({ paragraph, fullWidth: false, column, row: base + used[column] });
    used[column] += 1;
  }

  return { twoColumn: true, placed };
}

/** 按页码分组，页内按 indexOnPage 升序；返回按页码升序的条目。 */
export function groupParagraphsByPage(
  paragraphs: ExtractedParagraph[],
): Array<[number, ExtractedParagraph[]]> {
  const grouped = new Map<number, ExtractedParagraph[]>();

  for (const paragraph of paragraphs) {
    const bucket = grouped.get(paragraph.pageNumber);
    if (bucket) bucket.push(paragraph);
    else grouped.set(paragraph.pageNumber, [paragraph]);
  }

  return Array.from(grouped.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([pageNumber, items]) => [
      pageNumber,
      items.slice().sort((a, b) => a.indexOnPage - b.indexOnPage),
    ]);
}

// ---------------------------------------------------------------------------
// 导出：Markdown（原文按 ParagraphKind 排版，译文紧跟其下用引用块呈现）
// ---------------------------------------------------------------------------

function markdownQuote(text: string): string {
  return text
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
}

/** 把单个段落按 `ParagraphKind` 渲染成 Markdown 片段。 */
function formatMarkdownSource(paragraph: ExtractedParagraph): string {
  const raw = paragraph.text.trim();
  const lines = raw
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const safeLines = lines.length > 0 ? lines : [raw];
  const single = raw.replace(/\s*\n\s*/g, ' ');

  switch (paragraph.kind) {
    case 'heading':
      return `### ${single}`;
    case 'list':
      // 多行列表：首行带 `-`，续行缩进对齐
      return safeLines
        .map((line, index) => `${index === 0 ? '- ' : '  '}${line}`)
        .join('\n');
    case 'caption':
      return `*${single}*`;
    case 'formula':
      // 单行公式走行内代码，多行 / 含反引号公式走围栏代码块
      return raw.includes('\n') || raw.includes('`')
        ? ['```', raw, '```'].join('\n')
        : `\`${raw}\``;
    case 'footnote':
      return raw;
    default:
      return raw;
  }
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

    lines.push(
      `**¶${paragraph.indexOnPage + 1} · ${KIND_LABEL[paragraph.kind]}**`,
      '',
      '**原文**',
      '',
      formatMarkdownSource(paragraph),
      '',
      '**译文**',
      '',
    );

    if (result) {
      // 译文紧跟原文，作为引用块呈现，视觉上不会被误读成原文的一部分
      lines.push(markdownQuote(result.translatedText.trim()));

      const warnings = result.qa.issues.filter((issue) => issue.severity === 'warning');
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
// 导出：HTML（排版保持 · 逐段交错，打印即得双语论文）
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

function indentBlock(block: string, pad: string): string {
  return block
    .split('\n')
    .map((line) => `${pad}${line}`)
    .join('\n');
}

/** 单个 `.para-block`：原文在上，译文紧贴其下，质检信息附在译文行尾。 */
function renderParaBlock(
  placed: PlacedParagraph,
  result: ParagraphTranslationResult | undefined,
  twoColumn: boolean,
): string {
  const { paragraph } = placed;
  const attrs: string[] = [
    `class="para-block kind-${paragraph.kind}"`,
    `data-page="${paragraph.pageNumber}"`,
    `data-index="${paragraph.indexOnPage}"`,
    `data-kind="${paragraph.kind}"`,
  ];

  if (twoColumn) {
    attrs.push(
      placed.fullWidth
        ? 'style="grid-column: 1 / -1;"'
        : `style="grid-column: ${placed.column + 1}; grid-row: ${placed.row};"`,
    );
  }

  const lines: string[] = [`<div ${attrs.join(' ')}>`];
  lines.push(`  <div class="src" lang="en">${toHtmlParagraphs(paragraph.text)}</div>`);

  if (result) {
    const qaClass = result.qa.passed ? 'ok' : 'fail';
    const issues = result.qa.issues
      .map((issue) => `<span class="qa-issue">${escapeHtml(issue.code)}</span>`)
      .join(' ');
    lines.push('  <div class="dst" lang="zh-CN">');
    lines.push(`    <p class="dst-text">${toHtmlParagraphs(result.translatedText)}</p>`);
    lines.push(
      `    <p class="dst-qa"><span class="qa ${qaClass}">QA ${result.qa.score}</span>${
        issues ? ` ${issues}` : ''
      }</p>`,
    );
    lines.push('  </div>');
  } else {
    lines.push('  <div class="dst" lang="zh-CN"><em>（尚未翻译）</em></div>');
  }

  lines.push('</div>');
  return lines.join('\n');
}

const BILINGUAL_STYLES: string[] = [
  '  :root { color-scheme: light; }',
  '  * { box-sizing: border-box; }',
  '  body { margin: 0; padding: 28px 20px 56px; background: #f5f6fa; color: #1c1c1c;',
  '         font-family: "Source Han Serif SC", "Songti SC", Georgia, serif; line-height: 1.7; }',
  '  .doc-head { max-width: 880px; margin: 0 auto 20px; }',
  '  h1 { font-size: 26px; margin: 0 0 4px; line-height: 1.3; }',
  '  .meta { color: #77808f; font-size: 13px; }',
  '  .page { max-width: 880px; margin: 0 auto 22px; padding: 22px 26px 18px; background: #fff;',
  '          border: 1px solid #e5e7ee; border-radius: 10px;',
  '          box-shadow: 0 12px 28px -24px rgb(16 26 44 / 0.55); }',
  '  .page-divider { margin: 0 0 16px; padding-bottom: 6px; border-bottom: 1px solid #eef0f6;',
  '                  font-size: 12px; font-weight: 600; letter-spacing: .06em; color: #8894a8; }',
  '  .page-body.single-col { display: block; }',
  '  .page-body.two-col { display: grid; grid-template-columns: 1fr 1fr;',
  '                       column-gap: 26px; row-gap: 16px; align-items: start; }',
  '  .page-body.two-col > .para-block { margin: 0; min-width: 0; }',
  '  .para-block { margin: 0 0 16px; break-inside: avoid; page-break-inside: avoid; }',
  '  .para-block:last-child { margin-bottom: 0; }',
  '  .para-block .src { color: #1f2735; }',
  '  .para-block .dst { margin-top: 6px; padding-left: 10px; border-left: 2px solid #8b8ef0; }',
  '  .dst-text { margin: 0; color: #232f45; }',
  '  .dst-qa { margin: 4px 0 0; font-family: ui-sans-serif, system-ui, sans-serif;',
  '            font-size: 10.5px; color: #7f8b9e; }',
  '  .qa { display: inline-block; font-size: 10px; padding: 1px 6px; border-radius: 999px; }',
  '  .qa.ok { background: #e7f5ec; color: #1f7a45; }',
  '  .qa.fail { background: #fdecec; color: #a12626; }',
  '  .qa-issue { margin-left: 4px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace;',
  '              font-size: 9.5px; color: #98a2b8; }',
  '  /* ---- ParagraphKind 层次还原 ---- */',
  '  .kind-heading .src { font-size: 18px; font-weight: 700; line-height: 1.35; }',
  '  .kind-heading .dst-text { font-size: 17px; font-weight: 700; line-height: 1.4; }',
  '  .kind-body .src { font-size: 14px; line-height: 1.75; }',
  '  .kind-body .dst-text { font-size: 14.5px; line-height: 1.8; }',
  '  .kind-list .src { padding-left: 1.1em; }',
  '  .kind-list .src::before { content: "•"; margin-right: .5em; color: #98a2b8; }',
  '  .kind-list .dst-text { padding-left: 1.1em; }',
  '  .kind-caption .src { font-size: 12px; font-style: italic; color: #5a6478; }',
  '  .kind-caption .dst-text { font-size: 11.5px; font-style: italic; color: #4c586e; }',
  '  .kind-formula .src { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;',
  '                       font-size: 13px; text-align: center; background: #f5f6fa;',
  '                       border-radius: 4px; padding: 7px 10px; }',
  '  .kind-formula .dst-text { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;',
  '                            font-size: 12.5px; text-align: center; }',
  '  .kind-footnote .src { border-top: 1px solid #e6e8ef; padding-top: 5px;',
  '                        font-size: 11.5px; color: #59637a; }',
  '  .kind-footnote .dst-text { font-size: 11px; color: #4c586e; }',
  '  @media print {',
  '    body { padding: 0; background: #fff; }',
  '    .doc-head { margin-bottom: 14px; }',
  '    .page { max-width: none; margin: 0; padding: 0 0 14px; border: 0; border-radius: 0;',
  '            box-shadow: none; break-after: page; page-break-after: always; }',
  '    .page:last-child { break-after: auto; page-break-after: auto; }',
  '    .page-divider { print-color-adjust: exact; -webkit-print-color-adjust: exact; }',
  '    .para-block { break-inside: avoid; page-break-inside: avoid; }',
  '    .page-body.two-col { grid-template-columns: 1fr 1fr; }',
  '  }',
];

export function exportBilingualHtml(
  docTitle: string,
  paragraphs: ExtractedParagraph[],
  translations: Map<string, ParagraphTranslationResult>,
): string {
  const sections: string[] = [];

  for (const [pageNumber, pageParagraphs] of groupParagraphsByPage(paragraphs)) {
    const layout = layoutPageParagraphs(pageParagraphs);
    const blocks = layout.placed.map((item) =>
      indentBlock(
        renderParaBlock(item, translations.get(item.paragraph.id), layout.twoColumn),
        '      ',
      ),
    );

    sections.push(
      [
        `<section class="page" data-page="${pageNumber}">`,
        `  <h2 class="page-divider">第 ${pageNumber} 页</h2>`,
        `  <div class="page-body ${layout.twoColumn ? 'two-col' : 'single-col'}">`,
        ...blocks,
        '  </div>',
        '</section>',
      ].join('\n'),
    );
  }

  return [
    '<!DOCTYPE html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1" />',
    `<title>${escapeHtml(docTitle || '未命名文档')} · 双语对照</title>`,
    '<style>',
    ...BILINGUAL_STYLES,
    '</style>',
    '</head>',
    '<body>',
    '<header class="doc-head">',
    `  <h1>${escapeHtml(docTitle || '未命名文档')}</h1>`,
    '  <div class="meta">双语对照 · 逐段交错排版 · 由 VeritasPDF 生成</div>',
    '</header>',
    '<main>',
    ...sections,
    '</main>',
    '</body>',
    '</html>',
  ].join('\n');
}
