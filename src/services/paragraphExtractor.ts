/**
 * VeritasPDF - Academic paragraph layout reconstruction.
 *
 * The pipeline is model-free and deterministic, inspired by the layout heuristics used
 * by PDFMathTranslate (pdf2zh) and PyMuPDF's `get_text("blocks")` clustering:
 *
 *   1. two-column detection via a vertical whitespace gutter,
 *   2. baseline clustering into visual lines,
 *   3. reading-order sort (column 0 top->bottom, then column 1 top->bottom),
 *   4. logical paragraph grouping (gap / indentation / font-size / kind change),
 *   5. English de-hyphenation with compound-word preservation,
 *   6. paragraph kind classification (heading / caption / footnote / formula / list / body).
 *
 * Every coordinate space handled here is normalized top-left `[0, 1]` page space, which is
 * the same space used by `PdfAnnotation.rects` (Zotero-style), so a paragraph bbox can be
 * reused directly as an annotation rect.
 */

import type { ExtractedParagraph, NormalizedRect, ParagraphKind } from '../types';

/** A single positioned text run as produced by `pdfService.extractPageTextItems`. */
export interface RawTextItem {
  str: string;
  /** Left edge, normalized `[0, 1]`, built from `page.getViewport({ scale: 1 })`. */
  x: number;
  /** Top edge, normalized `[0, 1]`. */
  y: number;
  /** Run width, normalized `[0, 1]`. */
  width: number;
  /** Run height, normalized `[0, 1]`. */
  height: number;
  /** Effective font size as a fraction of page height (normalized). */
  fontSize: number;
  /** Whether PDF.js reported an end-of-line after this run. */
  hasEOL: boolean;
}

export interface ReconstructOptions {
  /** Items required on each side of the gutter before 2-column layout is accepted. */
  minColumnItems?: number;
  /** Gutter search window in normalized page X space. */
  gutterRange?: readonly [number, number];
  /** Force single-column reading order (useful for tests / user override). */
  detectColumns?: boolean;
}

/* -------------------------------------------------------------------------- */
/* Tuning constants                                                           */
/* -------------------------------------------------------------------------- */

const DEFAULT_MIN_COLUMN_ITEMS = 3;
const DEFAULT_GUTTER_RANGE: readonly [number, number] = [0.42, 0.58];
/** Half-width of the whitespace band a feasible gutter must keep clear. */
const GUTTER_HALF_BAND = 0.012;
/** Fraction of items allowed to straddle the gutter before 2-column layout is rejected. */
const GUTTER_CROSSING_TOLERANCE = 0.15;
/** Baseline tolerance for merging runs into the same visual line (x fontSize). */
const LINE_BASELINE_TOLERANCE = 0.55;
/** Extra baseline gap, relative to normal leading, that starts a new paragraph. */
const BREAK_GAP_RATIO = 1.55;
/** First-line indent, relative to body font size, that starts a new paragraph. */
const BREAK_INDENT_RATIO = 0.6;
/** Relative font-size change that starts a new paragraph. */
const BREAK_FONT_RATIO = 0.12;
/** Horizontal gap, relative to font size, that implies a word space between runs. */
const WORD_SPACE_RATIO = 0.18;
/** A line smaller than this fraction of body size may be a footnote. */
const FOOTNOTE_FONT_RATIO = 0.82;
/** Normalized Y beyond which small text is considered page-bottom matter. */
const FOOTNOTE_TOP = 0.78;
/** A line larger than this fraction of body size may be a heading. */
const HEADING_FONT_RATIO = 1.18;

/** Hyphenated prefixes that are intentional compounds and must keep their hyphen. */
const COMPOUND_PREFIXES = new Set([
  'self', 'well', 'state', 'cross', 'multi', 'semi', 'quasi', 'anti', 'mid',
  'sub', 'super', 'co', 'end', 'long', 'short', 'wide', 'broad', 'deep', 'high',
  'low', 'fine', 'full', 'half', 'one', 'two', 'three', 'zero', 'real', 'open',
  'closed', 'top', 'bottom', 'left', 'right', 'follow', 'up', 'down', 'off',
  'on', 'over', 'under', 'large', 'small', 'dense', 'sparse', 'light', 'heavy',
]);

/** Prefixes that look like compounds but are usually word fragments at a line break. */
const NON_COMPOUND_PREFIXES = new Set([
  'inter', 'intra', 'trans', 'pre', 'post', 'meta', 'para', 'hyper', 'hypo',
  'ultra', 'infra', 'contra', 'counter', 'electro', 'thermo', 'neuro', 'micro',
  'macro', 'bio', 'geo', 'photo', 'pseudo', 'proto', 'retro',
]);

const MATH_CHARS = /[=+\-×÷/^√∑∫∏≤≥≈≠→←↔±·⋅∞∂∇πθλμσαβγ]/g;
const TERMINAL_PUNCTUATION = /[.!?:;。！？：；]$/;

/* -------------------------------------------------------------------------- */
/* Public API                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Rebuild logical paragraphs from positioned text runs of a single page.
 *
 * `indexOnPage` follows reading order and the paragraph id is deterministic:
 * `p-${pageNumber}-${indexOnPage}`.
 */
export function reconstructParagraphs(
  items: RawTextItem[],
  pageNumber: number,
  options: ReconstructOptions = {},
): ExtractedParagraph[] {
  const prepared = prepareItems(items);
  if (prepared.length === 0) return [];

  const layout = options.detectColumns === false
    ? { twoColumn: false, gutter: 0.5 }
    : detectColumnLayout(
        prepared,
        options.minColumnItems ?? DEFAULT_MIN_COLUMN_ITEMS,
        options.gutterRange ?? DEFAULT_GUTTER_RANGE,
      );

  const columnOf = (item: RawTextItem): number =>
    layout.twoColumn ? (item.x + item.width / 2 < layout.gutter ? 0 : 1) : 0;

  const columnIds = layout.twoColumn ? [0, 1] : [0];
  const linesByColumn = new Map<number, Line[]>();
  for (const column of columnIds) {
    const columnItems = prepared.filter((item) => columnOf(item) === column);
    linesByColumn.set(column, buildLines(columnItems, column));
  }

  const bodyFontSize = estimateBodyFontSize(prepared);
  const normalPitch = estimateNormalPitch(linesByColumn, bodyFontSize);
  const ctx: KindContext = { bodyFontSize, normalPitch };

  const paragraphs: ExtractedParagraph[] = [];

  for (const column of columnIds) {
    const lines = linesByColumn.get(column) ?? [];
    if (lines.length === 0) continue;

    let buffer: Line[] = [];
    let bufferKind: ParagraphKind | null = null;

    const flush = (): void => {
      if (buffer.length === 0 || bufferKind === null) return;
      paragraphs.push(buildParagraph(buffer, bufferKind, pageNumber, paragraphs.length));
      buffer = [];
      bufferKind = null;
    };

    for (const line of lines) {
      const kind = classifyLine(line, ctx);
      const previous = buffer[buffer.length - 1];

      if (!previous) {
        buffer = [line];
        bufferKind = kind;
        continue;
      }

      if (sharesParagraph(previous, line, kind, bufferKind as ParagraphKind, ctx)) {
        buffer.push(line);
        continue;
      }

      flush();
      buffer = [line];
      bufferKind = kind;
    }

    flush();
  }

  return paragraphs;
}

/* -------------------------------------------------------------------------- */
/* Item preparation                                                           */
/* -------------------------------------------------------------------------- */

function prepareItems(items: RawTextItem[]): RawTextItem[] {
  const out: RawTextItem[] = [];
  for (const item of items) {
    if (!item || typeof item.str !== 'string') continue;
    if (item.str.replace(/\s+/g, ' ').trim().length === 0) continue;
    const height = Math.max(0, finite(item.height, 0));
    const declared = finite(item.fontSize, 0);
    const fontSize = declared > 0 ? declared : Math.max(height, 0.001);
    out.push({
      str: item.str,
      x: finite(item.x, 0),
      y: finite(item.y, 0),
      width: Math.max(0, finite(item.width, 0)),
      height,
      fontSize,
      hasEOL: Boolean(item.hasEOL),
    });
  }
  return out;
}

function finite(value: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/* -------------------------------------------------------------------------- */
/* Column detection                                                           */
/* -------------------------------------------------------------------------- */

interface ColumnLayout {
  twoColumn: boolean;
  gutter: number;
}

/**
 * Look for a clear vertical whitespace gutter within `range`. A candidate gutter is
 * feasible when no more than `GUTTER_CROSSING_TOLERANCE` of the runs straddle it and both
 * halves still carry `minColumnItems` runs.
 */
function detectColumnLayout(
  items: RawTextItem[],
  minColumnItems: number,
  range: readonly [number, number],
): ColumnLayout {
  if (items.length < minColumnItems * 2) return { twoColumn: false, gutter: 0.5 };

  const maxCrossing = Math.floor(items.length * GUTTER_CROSSING_TOLERANCE);
  let best: { gutter: number; score: number } | null = null;

  for (let gutter = range[0]; gutter <= range[1] + 1e-9; gutter += 0.01) {
    let left = 0;
    let right = 0;
    let crossing = 0;

    for (const item of items) {
      const itemRight = item.x + item.width;
      if (itemRight <= gutter - GUTTER_HALF_BAND) left += 1;
      else if (item.x >= gutter + GUTTER_HALF_BAND) right += 1;
      else crossing += 1;
    }

    if (left < minColumnItems || right < minColumnItems || crossing > maxCrossing) continue;

    // Favour balanced halves, an empty gutter, and a gutter near the optical centre.
    const score = Math.min(left, right) * 10 - crossing * 20 - Math.abs(gutter - 0.5);
    if (!best || score > best.score + 1e-9) best = { gutter, score };
  }

  if (!best) return { twoColumn: false, gutter: 0.5 };
  return { twoColumn: true, gutter: Math.round(best.gutter * 1000) / 1000 };
}

/* -------------------------------------------------------------------------- */
/* Line building                                                              */
/* -------------------------------------------------------------------------- */

interface Line {
  column: number;
  /** Baseline Y (the top-left `y` of the runs, averaged across the line). */
  baseline: number;
  items: RawTextItem[];
  text: string;
  left: number;
  right: number;
  top: number;
  bottom: number;
  fontSize: number;
}

function buildLines(items: RawTextItem[], column: number): Line[] {
  if (items.length === 0) return [];

  const ordered = items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => a.item.y - b.item.y || a.item.x - b.item.x || a.index - b.index)
    .map((entry) => entry.item);

  const groups: Array<{ baseline: number; items: RawTextItem[] }> = [];

  for (const item of ordered) {
    const group = groups[groups.length - 1];
    const tolerance = group ? toleranceFor(group, item) : 0;

    if (group && Math.abs(item.y - group.baseline) <= tolerance) {
      group.items.push(item);
      const count = group.items.length;
      group.baseline = (group.baseline * (count - 1) + item.y) / count;
      continue;
    }

    groups.push({ baseline: item.y, items: [item] });
  }

  return groups.map((group) => finalizeLine(group, column));
}

function toleranceFor(group: { baseline: number; items: RawTextItem[] }, item: RawTextItem): number {
  const reference = group.items[group.items.length - 1] ?? item;
  return Math.max(
    reference.fontSize * LINE_BASELINE_TOLERANCE,
    item.fontSize * LINE_BASELINE_TOLERANCE,
    0.002,
  );
}

function finalizeLine(group: { baseline: number; items: RawTextItem[] }, column: number): Line {
  const items = [...group.items].sort((a, b) => a.x - b.x);
  const text = joinRuns(items);

  let left = Number.POSITIVE_INFINITY;
  let right = Number.NEGATIVE_INFINITY;
  let top = Number.POSITIVE_INFINITY;
  let bottom = Number.NEGATIVE_INFINITY;
  let weight = 0;
  let fontSizeWeighted = 0;

  for (const item of items) {
    left = Math.min(left, item.x);
    right = Math.max(right, item.x + item.width);
    top = Math.min(top, item.y);
    bottom = Math.max(bottom, item.y + item.height);
    const itemWeight = Math.max(1, item.str.trim().length);
    weight += itemWeight;
    fontSizeWeighted += item.fontSize * itemWeight;
  }

  return {
    column,
    baseline: group.baseline,
    items,
    text,
    left: Number.isFinite(left) ? left : 0,
    right: Number.isFinite(right) ? right : 0,
    top: Number.isFinite(top) ? top : 0,
    bottom: Number.isFinite(bottom) ? bottom : 0,
    fontSize: weight > 0 ? fontSizeWeighted / weight : items[0]?.fontSize ?? 0,
  };
}

/** Concatenate runs of one visual line, inserting word spaces where geometry demands it. */
function joinRuns(items: RawTextItem[]): string {
  let out = '';
  let previous: RawTextItem | null = null;

  for (const item of items) {
    if (!item.str) continue;
    if (previous) {
      const gap = item.x - (previous.x + previous.width);
      const alreadySpaced = /\s$/.test(out) || /^\s/.test(item.str);
      const reference = Math.max(previous.fontSize, item.fontSize);
      if (!alreadySpaced && gap > reference * WORD_SPACE_RATIO) out += ' ';
    }
    out += item.str;
    previous = item;
  }

  return out.replace(/\s+/g, ' ').trim();
}

/* -------------------------------------------------------------------------- */
/* Paragraph grouping                                                         */
/* -------------------------------------------------------------------------- */

interface KindContext {
  /** Dominant (character-weighted median) font size on the page. */
  bodyFontSize: number;
  /** Lower-quartile baseline pitch, i.e. the document's normal leading. */
  normalPitch: number;
}

function sharesParagraph(
  previous: Line,
  line: Line,
  kind: ParagraphKind,
  previousKind: ParagraphKind,
  ctx: KindContext,
): boolean {
  if (kind !== previousKind) return false;
  if (line.baseline - previous.baseline > ctx.normalPitch * BREAK_GAP_RATIO) return false;
  if (line.left - previous.left > ctx.bodyFontSize * BREAK_INDENT_RATIO) return false;
  if (
    ctx.bodyFontSize > 0 &&
    Math.abs(line.fontSize - previous.fontSize) / ctx.bodyFontSize > BREAK_FONT_RATIO
  ) {
    return false;
  }
  return true;
}

function buildParagraph(
  lines: Line[],
  kind: ParagraphKind,
  pageNumber: number,
  indexOnPage: number,
): ExtractedParagraph {
  let text = lines[0]?.text ?? '';
  for (let i = 1; i < lines.length; i += 1) {
    text = joinLines(text, lines[i].text);
  }

  return {
    id: `p-${pageNumber}-${indexOnPage}`,
    pageNumber,
    indexOnPage,
    column: lines[0]?.column ?? 0,
    kind,
    text,
    bbox: unionBbox(lines),
  };
}

function unionBbox(lines: Line[]): NormalizedRect {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (const line of lines) {
    for (const item of line.items) {
      minX = Math.min(minX, item.x);
      minY = Math.min(minY, item.y);
      maxX = Math.max(maxX, item.x + item.width);
      maxY = Math.max(maxY, item.y + item.height);
    }
  }

  if (!Number.isFinite(minX)) return { x: 0, y: 0, width: 0, height: 0 };

  const x = clamp01(minX);
  const y = clamp01(minY);
  const right = clamp01(maxX);
  const bottom = clamp01(maxY);

  return {
    x,
    y,
    width: Math.max(0, right - x),
    height: Math.max(0, bottom - y),
  };
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

/* -------------------------------------------------------------------------- */
/* De-hyphenation                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Join two visual lines of the same paragraph.
 *
 * English works typeset line breaks inside words (`inter-` / `national`); those must be
 * joined without a space and without the hyphen. Intentional compounds (`well-` / `known`,
 * `state-` / `of-the-art`) and proper-noun compounds keep the hyphen.
 */
export function joinLines(previousText: string, nextText: string): string {
  const left = previousText.replace(/\s+$/, '');
  const right = nextText.replace(/^\s+/, '');
  if (left.length === 0) return right;
  if (right.length === 0) return left;

  // Typeset double hyphen (em-dash substitute): join without a space, keep the dashes.
  if (/--$/.test(left)) return left + right;

  const hyphenated = /([^\s-]+)-$/.exec(left);
  if (hyphenated) {
    const stem = hyphenated[1];
    const stemLower = stem.toLowerCase();
    const nextWord = /^[A-Za-z]+/.exec(right)?.[0] ?? '';

    if (nextWord.length === 0) return `${left} ${right}`;

    const isCompound = COMPOUND_PREFIXES.has(stemLower) && !NON_COMPOUND_PREFIXES.has(stemLower);
    const isProperNoun = /^[A-Z]/.test(nextWord);

    if (isCompound || isProperNoun) return left + right;

    // Word fragment broken across lines (`inter-` + `national`).
    if (stemLower.length >= 5) return left.slice(0, -1) + right;

    // Unknown short stem: gluing is safer than inventing a space.
    return left + right;
  }

  return `${left} ${right}`;
}

/* -------------------------------------------------------------------------- */
/* Classification                                                             */
/* -------------------------------------------------------------------------- */

function classifyLine(line: Line, ctx: KindContext): ParagraphKind {
  const text = line.text;
  if (text.length === 0) return 'body';

  if (looksLikeFormula(text)) return 'formula';
  if (looksLikeCaption(text)) return 'caption';
  if (looksLikeFootnote(line, text, ctx)) return 'footnote';
  if (looksLikeHeading(line, text, ctx)) return 'heading';
  if (looksLikeList(text)) return 'list';
  return 'body';
}

function countWords(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

function looksLikeFormula(text: string): boolean {
  const t = text.trim();
  if (t.length === 0) return false;

  // Complexity notation: O(n log n), O(1).
  if (/^(?:O|Θ|Ω)\([^()]*\)$/.test(t)) return true;

  // Standalone equation numbering: (1) or 12.
  if (/^\(\s*\d{1,3}\s*\)$/.test(t) || /^\d{1,3}$/.test(t)) return true;

  const mathChars = t.match(MATH_CHARS)?.length ?? 0;
  if (mathChars === 0) return false;

  const words = countWords(t);
  const letters = t.match(/[A-Za-z]/g)?.length ?? 0;
  const digits = t.match(/\d/g)?.length ?? 0;

  // Short standalone relation, e.g. `E = mc^2` or `x <= 3y + 1`.
  if (words <= 8 && /[=≈≤≥∝≠∑∫]/.test(t) && letters + digits > 0) return true;

  // Dense math with few natural-language letters.
  if (mathChars / t.length > 0.12 && letters / t.length < 0.55) return true;

  return false;
}

function looksLikeCaption(text: string): boolean {
  return /^(?:figure|fig\.?|table|tab\.?|algorithm|listing|scheme|chart|supplementary)\s*[0-9IVX]+/i.test(
    text,
  );
}

function looksLikeFootnote(line: Line, text: string, ctx: KindContext): boolean {
  const ratio = ctx.bodyFontSize > 0 ? line.fontSize / ctx.bodyFontSize : 1;
  if (ratio > FOOTNOTE_FONT_RATIO) return false;

  if (line.top >= FOOTNOTE_TOP) return true;
  if (/^[*†‡§¶]/.test(text)) return true;
  if (/^(?:notes?|footnotes?|references?|bibliography)\b/i.test(text)) return true;
  return /^\d{1,2}\s+[A-Z]/.test(text);
}

function looksLikeHeading(line: Line, text: string, ctx: KindContext): boolean {
  const words = countWords(text);
  const ratio = ctx.bodyFontSize > 0 ? line.fontSize / ctx.bodyFontSize : 1;

  if (ratio >= HEADING_FONT_RATIO && words <= 24 && !/[.,;]$/.test(text)) return true;

  // Numbered sections: `1 Introduction`, `2.1 Layout Reconstruction`.
  if (/^\d+(?:\.\d+)*\.?\s+[A-Z]/.test(text) && words <= 14 && text.length <= 96) return true;

  // Canonical academic section names.
  if (
    /^(?:abstract|introduction|background|related work|method|methods|methodology|approach|experiments?|results?|evaluation|discussion|limitations|conclusions?|future work|references|acknowledg(?:e)?ments?|appendix)\b/i.test(
      text,
    ) &&
    words <= 14
  ) {
    return true;
  }

  // ALL CAPS short runs.
  if (words <= 14 && /^[A-Z][A-Z0-9\s\-&:/,.(]{2,}$/.test(text) && /[A-Z]{3,}/.test(text)) {
    return true;
  }

  return false;
}

function looksLikeList(text: string): boolean {
  return /^(?:[-•▪◦‣●○–—]|\(?\d{1,2}[.)]|\(?[a-zA-Z][.)]|\[\d{1,3}\])\s+\S/.test(text);
}

/* -------------------------------------------------------------------------- */
/* Page statistics                                                            */
/* -------------------------------------------------------------------------- */

/** Character-weighted median font size: body text carries by far the most characters. */
function estimateBodyFontSize(items: RawTextItem[]): number {
  const counts = new Map<number, number>();
  for (const item of items) {
    const key = Math.round(item.fontSize * 1e6) / 1e6;
    counts.set(key, (counts.get(key) ?? 0) + Math.max(1, item.str.trim().length));
  }
  if (counts.size === 0) return 0;

  const entries = [...counts.entries()].sort((a, b) => a[0] - b[0]);
  const total = entries.reduce((sum, entry) => sum + entry[1], 0);
  let accumulated = 0;
  for (const [size, weight] of entries) {
    accumulated += weight;
    if (accumulated >= total / 2) return size;
  }
  return entries[entries.length - 1][0];
}

/**
 * Lower-quartile baseline pitch approximates the document's normal leading, so a few
 * paragraph gaps do not inflate the reference spacing used to detect breaks.
 */
function estimateNormalPitch(linesByColumn: Map<number, Line[]>, bodyFontSize: number): number {
  const deltas: number[] = [];
  for (const lines of linesByColumn.values()) {
    for (let i = 1; i < lines.length; i += 1) {
      const delta = lines[i].baseline - lines[i - 1].baseline;
      if (delta > 1e-4) deltas.push(delta);
    }
  }

  const fallback = bodyFontSize > 0 ? bodyFontSize * 1.4 : 0.02;
  if (deltas.length === 0) return fallback;

  deltas.sort((a, b) => a - b);
  const pitch = deltas[Math.floor((deltas.length - 1) * 0.25)];
  return pitch > 1e-4 ? pitch : fallback;
}
