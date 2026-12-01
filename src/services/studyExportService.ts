/**
 * studyExportService.ts — 学习产物导出（Anki 卡片 + MarginNote/Obsidian 阅读笔记）
 *
 * 学术 PDF 阅读的价值不在「读完」，而在「沉淀」：术语要能进 Anki 反复复习，
 * 标注要能变成可被 Obsidian / MarginNote 二次编排的 Markdown。
 *
 * 1. `exportAnkiCsv`
 *    - RFC-4180：字段含 `"` `,` CR LF 或首尾空白时整体加引号，内部 `"` 双写转义。
 *    - UTF-8 BOM 前置（`\uFEFF`）：Excel / Anki 直接打开中文不乱码。
 *    - 行尾 CRLF，`Tags` 以空格分隔（Anki 的标签分隔语义），内部空格替换为下划线。
 *    - 术语表 + 「有文本或批注」的标注合并，一次导入即可复习。
 *
 * 2. `exportStudyNoteMarkdown`
 *    - 顶部元信息行给出计数，便于快速判断这份笔记值不值得读。
 *    - Paper Digest（若已生成）：研究问题 / 方法论 / 主要贡献 / 量化发现 / 局限 / 引用锚点。
 *    - Annotations：按页码分组，保留颜色与标签，原文用引用块，批注用子条目。
 *    - 末尾 Terminology Table：可直接粘进 Obsidian 表格继续编辑。
 *
 * 两个函数都是纯函数：不读时钟、不读文件，输出对相同输入完全确定（可测试）。
 */

import type { GlossaryEntry, PaperDigest, PdfAnnotation } from '../types';

/** Anki 导入表头 */
const ANKI_HEADER = ['Front', 'Back', 'Context', 'Tags'] as const;
/** 行尾：RFC-4180 要求 CRLF */
const CRLF = '\r\n';
/** UTF-8 BOM，紧跟其后写表头 */
const UTF8_BOM = '\uFEFF';

export interface StudyNoteParams {
  docTitle: string;
  annotations: PdfAnnotation[];
  glossary: GlossaryEntry[];
  digest?: PaperDigest | null;
}

/** 需要被字段引号包裹的情形（RFC-4180 + 首尾空白保护） */
function csvField(value: string | null | undefined): string {
  const text = typeof value === 'string' ? value : '';
  const needsQuoting = /[",\r\n]/.test(text) || text !== text.trim();
  if (!needsQuoting) return text;
  return `"${text.replace(/"/g, '""')}"`;
}

function csvRow(fields: Array<string | null | undefined>): string {
  return fields.map(csvField).join(',');
}

/** Anki 标签不允许空格与逗号；统一替换下划线并去重 */
function sanitizeTags(tags: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of tags) {
    if (typeof raw !== 'string') continue;
    const tag = raw
      .trim()
      .replace(/[\s,]+/g, '_')
      .replace(/^_+|_+$/g, '');
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(tag);
  }
  return result;
}

/** 标注是否值得做成卡片：至少有原文或批注 */
function isCardWorthyAnnotation(annotation: PdfAnnotation): boolean {
  const selected = typeof annotation.selectedText === 'string' ? annotation.selectedText.trim() : '';
  const comment = typeof annotation.comment === 'string' ? annotation.comment.trim() : '';
  return selected.length > 0 || comment.length > 0;
}

/** 术语表标签：领域与文档范围做命名空间，方便 Anki 侧筛选 */
function glossaryTags(entry: GlossaryEntry): string[] {
  const tags = ['glossary', 'veritas'];
  if (entry.domain) tags.push(`domain::${entry.domain}`);
  if (entry.docId) tags.push(`doc::${entry.docId}`);
  if (entry.caseSensitive) tags.push('case-sensitive');
  return tags;
}

/**
 * 导出 Anki 可直接导入的 CSV（UTF-8 BOM + RFC-4180）。
 */
export function exportAnkiCsv(glossary: GlossaryEntry[], annotations: PdfAnnotation[]): string {
  const rows: string[] = [csvRow([...ANKI_HEADER])];

  for (const entry of Array.isArray(glossary) ? glossary : []) {
    if (!entry) continue;
    const front = (entry.sourceTerm ?? '').trim();
    const back = (entry.targetTerm ?? '').trim();
    if (!front && !back) continue;

    rows.push(csvRow([front, back, entry.notes ?? '', sanitizeTags(glossaryTags(entry)).join(' ')]));
  }

  for (const annotation of Array.isArray(annotations) ? annotations : []) {
    if (!annotation || !isCardWorthyAnnotation(annotation)) continue;

    const selected = (annotation.selectedText ?? '').trim();
    const comment = (annotation.comment ?? '').trim();
    // 只有批注没有原文时（note 型标注），Front 退化为批注，避免出现空白卡片正面
    const front = selected || comment;
    const back = selected ? comment : '';

    rows.push(
      csvRow([
        front,
        back,
        `p.${annotation.pageNumber} · ${annotation.color}`,
        sanitizeTags(['annotation', annotation.color, ...(annotation.tags ?? [])]).join(' '),
      ]),
    );
  }

  return `${UTF8_BOM}${rows.join(CRLF)}${CRLF}`;
}

/** 表格单元转义：竖线与换行会破坏 Markdown 表格 */
function mdTableCell(value: string | null | undefined): string {
  const text = (value ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '—';
  return text.replace(/\|/g, '\\|');
}

/** 单行文本（标题、批注）：折叠空白，避免破坏列表结构 */
function mdInline(value: string | null | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').trim();
}

/** 长文本 → 折行后的 Markdown 引用块 */
function mdQuote(value: string | null | undefined): string {
  const text = mdInline(value);
  if (!text) return '';

  const lines: string[] = [];
  for (const word of text.split(' ')) {
    const last = lines[lines.length - 1];
    if (last !== undefined && last.length + word.length + 1 <= 90) {
      lines[lines.length - 1] = `${last} ${word}`;
    } else {
      lines.push(word);
    }
  }
  return lines.map((line) => `> ${line}`).join('\n');
}

function mdBulletList(items: string[], emptyPlaceholder: string): string[] {
  const cleaned = (items ?? []).map((item) => mdInline(item)).filter((item) => item.length > 0);
  if (cleaned.length === 0) return [emptyPlaceholder];
  return cleaned.map((item) => `- ${item}`);
}

function renderDigest(digest: PaperDigest): string[] {
  const lines: string[] = ['## Paper Digest / 论文速读', ''];

  if (digest.title) lines.push(`- **标题**：${mdInline(digest.title)}`);
  lines.push(`- **研究问题**：${mdInline(digest.researchQuestion) || '—'}`);
  lines.push(`- **方法论**：${mdInline(digest.methodology) || '—'}`);
  lines.push('');

  lines.push('### 主要贡献 / Key Contributions', '');
  lines.push(...mdBulletList(digest.keyContributions ?? [], '_（无）_'));
  lines.push('');

  lines.push('### 量化发现 / Quantitative Findings', '');
  lines.push(...mdBulletList(digest.quantitativeFindings ?? [], '_（无）_'));
  lines.push('');

  lines.push('### 局限 / Limitations', '');
  lines.push(...mdBulletList(digest.limitations ?? [], '_（无）_'));
  lines.push('');

  const citations = digest.citations ?? [];
  if (citations.length > 0) {
    lines.push('### 引用锚点 / Grounded Citations', '');
    for (const citation of citations) {
      const excerpt = mdInline(citation.excerpt);
      lines.push(
        `- p.${citation.pageNumber} ¶${citation.paragraphId}${excerpt ? ` — “${excerpt}”` : ''}`,
      );
    }
    lines.push('');
  }

  return lines;
}

function renderAnnotations(annotations: PdfAnnotation[]): string[] {
  const lines: string[] = ['## Annotations / 标注（按页）', ''];

  const grouped = new Map<number, PdfAnnotation[]>();
  for (const annotation of annotations) {
    if (!annotation) continue;
    const bucket = grouped.get(annotation.pageNumber);
    if (bucket) bucket.push(annotation);
    else grouped.set(annotation.pageNumber, [annotation]);
  }

  if (grouped.size === 0) {
    lines.push('_（暂无标注）_', '');
    return lines;
  }

  const pages = Array.from(grouped.keys()).sort((a, b) => a - b);
  for (const page of pages) {
    lines.push(`### Page ${page}`, '');
    for (const annotation of grouped.get(page) ?? []) {
      const color = annotation.color ?? 'yellow';
      const type = annotation.type ?? 'highlight';
      const tags = sanitizeTags(annotation.tags ?? []);

      lines.push(`- **[${color} · ${type}]**`);

      const quote = mdQuote(annotation.selectedText);
      if (quote) {
        lines.push(...quote.split('\n').map((line) => `  ${line}`));
      }

      const comment = mdInline(annotation.comment);
      if (comment) lines.push(`  - 批注：${comment}`);
      if (tags.length > 0) {
        lines.push(`  - 标签：${tags.map((tag) => `\`${tag}\``).join(', ')}`);
      }
    }
    lines.push('');
  }

  return lines;
}

function renderGlossaryTable(glossary: GlossaryEntry[]): string[] {
  const lines: string[] = [
    '## Terminology Table / 术语表',
    '',
    '| Source Term | Target Term | Domain | Notes |',
    '| --- | --- | --- | --- |',
  ];

  const entries = Array.isArray(glossary) ? glossary.filter(Boolean) : [];
  if (entries.length === 0) {
    lines.push('| — | — | — | _（暂无术语）_ |');
    lines.push('');
    return lines;
  }

  for (const entry of entries) {
    lines.push(
      `| ${mdTableCell(entry.sourceTerm)} | ${mdTableCell(entry.targetTerm)} | ${mdTableCell(
        entry.domain ?? '',
      )} | ${mdTableCell(entry.notes ?? '')} |`,
    );
  }
  lines.push('');

  return lines;
}

/**
 * 导出 MarginNote / Obsidian 风格的综合阅读笔记。
 */
export function exportStudyNoteMarkdown(params: StudyNoteParams): string {
  const docTitle = mdInline(params?.docTitle) || '未命名文档';
  const annotations = (Array.isArray(params?.annotations) ? params.annotations : []).filter(Boolean);
  const glossary = (Array.isArray(params?.glossary) ? params.glossary : []).filter(Boolean);
  const digest = params?.digest ?? null;

  const lines: string[] = [`# ${docTitle}`, ''];
  lines.push(
    `> VeritasPDF 阅读笔记 · 标注 ${annotations.length} 条 · 术语 ${glossary.length} 条${
      digest ? ' · 含论文速读' : ''
    }`,
  );
  lines.push('');

  if (digest) lines.push(...renderDigest(digest));

  lines.push(...renderAnnotations(annotations));
  lines.push(...renderGlossaryTable(glossary));

  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}
