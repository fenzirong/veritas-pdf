/**
 * PdfPageCanvas — one PDF page with a Zotero-style annotation canvas.
 *
 * Layer stack (bottom -> top):
 *   0  <canvas>              PDF bitmap, HiDPI-backed via `renderPageToCanvas`
 *   5  paragraph hover ring  visual only, never interactive
 *   10 annotation fills      highlight / underline / strikethrough (under the text glyphs)
 *   20 text layer            transparent, selectable glyph boxes produced from
 *                            `extractPageTextItems` (mouse drag on Windows, long-press on Android)
 *   25 reading ruler          dim bands + focus band, only while `readingRulerActive`
 *   30 notes / area boxes / translated-paragraph cards
 *   34 ink strokes            freehand `<svg viewBox="0 0 1 1">`, non-scaling strokes
 *   40 live drag preview      area box / screenshot-clip selection box
 *   50 drawing surface        only mounted while `activeTool` is `area` / `note` / `clip` / `ink`
 *
 * All geometry that crosses this component boundary is normalized top-left `[0, 1]`
 * page space, so nothing here depends on the current zoom level.
 *
 * Paid-reader affordances added on top of the Zotero layer stack:
 *   - eye-care canvas filter (`canvasFilter`): dark-invert / sepia / high-contrast,
 *     applied to the bitmap only so the transparent text layer keeps working.
 *   - page rotation (`rotation`): 0/90/180/270 whole-frame rotation with a
 *     swapped bounding box, so the surrounding reader layout never reflows.
 *   - search hit highlight (`highlightQuery`): Ctrl+F hits get an amber wash in
 *     the text layer, instantly visible on the page.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  CSSProperties,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  ReactElement,
} from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { Highlighter, Languages, StickyNote } from 'lucide-react';

import { extractPageTextItems, renderPageToCanvas } from '../services/pdfService';
import { cropCanvasRegionToDataUrl } from '../services/inkClipService';
import type { RawTextItem } from '../services/paragraphExtractor';
import type {
  AnnotationColor,
  ExtractedParagraph,
  InkPoint,
  InkStroke,
  NormalizedRect,
  ParagraphKind,
  ParagraphTranslationResult,
  PdfAnnotation,
  PdfCanvasFilter,
  TextSelectionInfo,
  TranslationQAReport,
} from '../types';
import { ReadingRulerOverlay } from './ReadingRulerOverlay';

/* -------------------------------------------------------------------------- */
/* Public contract                                                            */
/* -------------------------------------------------------------------------- */

export type PdfPageTool =
  | 'select'
  | 'highlight'
  | 'underline'
  | 'area'
  | 'note'
  | 'ink'
  | 'clip';

/** 一次尚未提交的手写笔迹（归一化点序列 + 画笔属性）。 */
export interface InkStrokeDraft {
  color: string;
  width: number;
  opacity: number;
  points: InkPoint[];
}

export interface PdfPageCanvasProps {
  pdfDocument: PDFDocumentProxy;
  pageNumber: number;
  scale: number;
  /** Annotations belonging to this page only. */
  annotations: PdfAnnotation[];
  /** Reconstructed paragraphs belonging to this page only. */
  paragraphs: ExtractedParagraph[];
  /** Paragraph translations keyed by `ExtractedParagraph.id`. */
  translations: Map<string, ParagraphTranslationResult>;
  selectedParagraphId: string | null;
  activeTool: PdfPageTool;
  activeColor: AnnotationColor;
  showInlineOverlay: boolean;
  onTextSelected: (selection: TextSelectionInfo | null) => void;
  onCreateAreaAnnotation: (rect: NormalizedRect, type: 'area' | 'note') => void;
  onSelectAnnotation: (annotation: PdfAnnotation) => void;
  onSelectParagraph: (paragraph: ExtractedParagraph) => void;
  onTranslateParagraph: (paragraph: ExtractedParagraph) => void;
  /**
   * Eye-care filter applied to the rendered page bitmap.
   * `'dark-invert'` is the PDF Expert / MarginNote night mode: white paper turns
   * dark while diagrams and figures keep their hue.
   * @default 'none'
   */
  canvasFilter?: PdfCanvasFilter;
  /**
   * Page rotation in degrees, normalized to the nearest right angle.
   * @default 0
   */
  rotation?: number;
  /**
   * Ctrl+F query. When its trimmed length is >= 2, every text-layer span whose
   * text contains it (case-insensitive) is washed with amber.
   */
  highlightQuery?: string;
  /**
   * Handwriting strokes belonging to this page only. Rendered as an SVG polyline
   * layer; every point is normalized `[0..1]` page space, so zoom/rotation never
   * invalidates the geometry.
   */
  inkStrokes?: InkStroke[];
  /**
   * Called once per committed freehand stroke on pointer-up. The parent owns
   * persistence (`saveInkStroke`) and the `InkStroke.id` / `pageNumber` fields.
   */
  onAddInkStroke?: (stroke: InkStrokeDraft) => void;
  /**
   * Called with the normalized selection rect plus the cropped PNG data URL when
   * a `clip` gesture completes on a rendered page.
   */
  onCreateImageClip?: (rect: NormalizedRect, dataUrl: string) => void;
  /**
   * Reading ruler: dims everything except a band that follows the pointer Y.
   * @default false
   */
  readingRulerActive?: boolean;
}

/* -------------------------------------------------------------------------- */
/* Design tokens                                                              */
/* -------------------------------------------------------------------------- */

interface ColorStyle {
  /** Highlighter fill, multiplied over the glyphs. */
  fill: string;
  /** Solid rule used by `underline` / `strikethrough`. */
  rule: string;
  /** Note pin colour. */
  pin: string;
  /** Dashed area border. */
  border: string;
}

const COLOR_STYLES: Record<AnnotationColor, ColorStyle> = {
  yellow: {
    fill: 'bg-amber-300/60',
    rule: 'bg-amber-500',
    pin: 'bg-amber-400 text-amber-950',
    border: 'border-amber-500/80',
  },
  green: {
    fill: 'bg-emerald-300/60',
    rule: 'bg-emerald-500',
    pin: 'bg-emerald-400 text-emerald-950',
    border: 'border-emerald-500/80',
  },
  blue: {
    fill: 'bg-sky-300/60',
    rule: 'bg-sky-500',
    pin: 'bg-sky-400 text-sky-950',
    border: 'border-sky-500/80',
  },
  pink: {
    fill: 'bg-pink-300/60',
    rule: 'bg-pink-500',
    pin: 'bg-pink-400 text-pink-950',
    border: 'border-pink-500/80',
  },
  purple: {
    fill: 'bg-violet-300/60',
    rule: 'bg-violet-500',
    pin: 'bg-violet-400 text-violet-950',
    border: 'border-violet-500/80',
  },
};

const PIN_SIZE = 0.024;
const MIN_DRAG_SIZE = 0.005;
const CONTEXT_RADIUS = 180;
/** 搜索高亮的最短查询长度：单字符会把整页洗成琥珀色 */
const MIN_HIGHLIGHT_QUERY_LENGTH = 2;

/** 手写笔迹画笔：与标注色同名，但需要真正可绘制的十六进制色值 */
const COLOR_HEX: Record<AnnotationColor, string> = {
  yellow: '#f59e0b',
  green: '#10b981',
  blue: '#0ea5e9',
  pink: '#ec4899',
  purple: '#8b5cf6',
};

const INK_WIDTH = 3;
const INK_OPACITY = 0.85;
/** 笔迹重绘时最少采样点：少于两点画不出线，pointer-up 也不提交 */
const MIN_INK_POINTS = 2;
/** 指针移动小于该归一化距离不追加采样点，避免一次手写塞进上千个点 */
const INK_SAMPLE_EPSILON = 0.0015;

/* -------------------------------------------------------------------------- */
/* Eye-care filters                                                           */
/* -------------------------------------------------------------------------- */

/**
 * CSS `filter` 值。只作用在 PDF 位图上：
 * - `dark-invert`：先整体反相把白纸压成深色，再用 180° 色相旋转把图片/示意图的颜色
 *   拧回原色（经典 PDF Expert / MarginNote 夜间阅读配方）。
 * - `sepia`：轻微褐化 + 略降对比，长时间阅读不刺眼。
 * - `high-contrast`：只提对比，不动色相，适合投影/强光环境。
 */
const CANVAS_FILTER_CSS: Record<PdfCanvasFilter, string> = {
  none: 'none',
  'dark-invert': 'invert(0.92) hue-rotate(180deg) brightness(0.96)',
  sepia: 'sepia(0.32) contrast(0.96) brightness(0.98)',
  'high-contrast': 'contrast(1.18)',
};

/** 页面纸底色：滤镜把位图翻黑后，圆角边缘不能漏出白底 */
const CANVAS_FILTER_BACKDROP: Record<PdfCanvasFilter, string> = {
  none: 'bg-white',
  'dark-invert': 'bg-slate-900',
  sepia: 'bg-[#f7f1e3]',
  'high-contrast': 'bg-white',
};

/** 页脚状态栏用的短标签 */
const FILTER_LABELS: Record<PdfCanvasFilter, string> = {
  none: '原色',
  'dark-invert': '夜间反色',
  sepia: '护眼褐',
  'high-contrast': '高对比',
};

function resolveCanvasFilter(value: PdfCanvasFilter | undefined): PdfCanvasFilter {
  return value && value in CANVAS_FILTER_CSS ? value : 'none';
}

/* -------------------------------------------------------------------------- */
/* Rotation                                                                   */
/* -------------------------------------------------------------------------- */

export type PdfPageRotation = 0 | 90 | 180 | 270;

/** 任意输入吸附到最近的 90° 倍数，非法值回落 0 */
function resolveRotation(value: number | undefined): PdfPageRotation {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  const snapped = ((Math.round(value / 90) * 90) % 360 + 360) % 360;
  return snapped === 90 || snapped === 180 || snapped === 270 ? snapped : 0;
}

function isQuarterTurn(rotation: PdfPageRotation): boolean {
  return rotation === 90 || rotation === 270;
}

/* -------------------------------------------------------------------------- */
/* Geometry helpers (pure)                                                    */
/* -------------------------------------------------------------------------- */

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function clamp01(value: number): number {
  return clamp(value, 0, 1);
}

function normalizeRect(points: {
  startX: number;
  startY: number;
  endX: number;
  endY: number;
}): NormalizedRect {
  const x = clamp01(Math.min(points.startX, points.endX));
  const y = clamp01(Math.min(points.startY, points.endY));
  const right = clamp01(Math.max(points.startX, points.endX));
  const bottom = clamp01(Math.max(points.startY, points.endY));
  return { x, y, width: Math.max(0, right - x), height: Math.max(0, bottom - y) };
}

function percentRect(rect: NormalizedRect): {
  left: string;
  top: string;
  width: string;
  height: string;
} {
  return {
    left: `${rect.x * 100}%`,
    top: `${rect.y * 100}%`,
    width: `${Math.max(rect.width, 0) * 100}%`,
    height: `${Math.max(rect.height, 0) * 100}%`,
  };
}

/**
 * 手写点序列 → SVG `polyline` 的 `points` 属性。
 * 坐标保持 `[0..1]`，配合 `viewBox="0 0 1 1" + preserveAspectRatio="none"`，
 * 单元正方形被拉伸成整个页面框，因此笔迹天然跟随缩放与旋转。
 */
function toPolylinePoints(points: readonly InkPoint[]): string {
  let out = '';
  for (const point of points) {
    out += `${clamp01(point.x).toFixed(5)},${clamp01(point.y).toFixed(5)} `;
  }
  return out.trim();
}

/**
 * 旋转后的页面度量。页面帧绕自身中心旋转，因此中心点在各旋转角下保持不变，
 * 只需额外记录「未旋转」时的像素宽高即可把屏幕坐标反解回 `[0, 1]` 页面空间。
 */
interface PageGeometry {
  centerX: number;
  centerY: number;
  /** 未旋转时的页面像素宽度 */
  pageWidth: number;
  /** 未旋转时的页面像素高度 */
  pageHeight: number;
  cos: number;
  sin: number;
}

function measurePageGeometry(
  layer: HTMLElement,
  rotation: PdfPageRotation,
): PageGeometry | null {
  const bounds = layer.getBoundingClientRect();
  if (bounds.width <= 0 || bounds.height <= 0) return null;

  const quarter = isQuarterTurn(rotation);
  const radians = (rotation * Math.PI) / 180;
  return {
    centerX: bounds.left + bounds.width / 2,
    centerY: bounds.top + bounds.height / 2,
    // 90° / 270° 时元素的外接盒宽高互换
    pageWidth: quarter ? bounds.height : bounds.width,
    pageHeight: quarter ? bounds.width : bounds.height,
    cos: Math.cos(radians),
    sin: Math.sin(radians),
  };
}

/** 屏幕坐标 → 页面归一化坐标（旋转已反解） */
function screenToPagePoint(
  geometry: PageGeometry,
  clientX: number,
  clientY: number,
): { x: number; y: number } {
  const dx = clientX - geometry.centerX;
  const dy = clientY - geometry.centerY;
  // 逆旋转：把屏幕偏移旋转回页面自身的坐标系
  const localX = dx * geometry.cos + dy * geometry.sin;
  const localY = -dx * geometry.sin + dy * geometry.cos;
  return {
    x: clamp01(0.5 + localX / geometry.pageWidth),
    y: clamp01(0.5 + localY / geometry.pageHeight),
  };
}

/** 屏幕矩形（选区 client rect）→ 页面归一化矩形（旋转已反解，取四角外接盒） */
function screenRectToPageRect(geometry: PageGeometry, rect: DOMRect): NormalizedRect | null {
  const corners = [
    screenToPagePoint(geometry, rect.left, rect.top),
    screenToPagePoint(geometry, rect.right, rect.top),
    screenToPagePoint(geometry, rect.right, rect.bottom),
    screenToPagePoint(geometry, rect.left, rect.bottom),
  ];
  const xs = corners.map((corner) => corner.x);
  const ys = corners.map((corner) => corner.y);
  const left = Math.min(...xs);
  const top = Math.min(...ys);
  return {
    x: left,
    y: top,
    width: Math.max(0, Math.max(...xs) - left),
    height: Math.max(0, Math.max(...ys) - top),
  };
}

function containsPoint(rect: NormalizedRect, x: number, y: number, padding = 0): boolean {
  return (
    x >= rect.x - padding &&
    x <= rect.x + rect.width + padding &&
    y >= rect.y - padding &&
    y <= rect.y + rect.height + padding
  );
}

function overlapArea(a: NormalizedRect, b: NormalizedRect): number {
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  if (right <= left || bottom <= top) return 0;
  return (right - left) * (bottom - top);
}

function findParagraphAtPoint(
  paragraphs: readonly ExtractedParagraph[],
  x: number,
  y: number,
): ExtractedParagraph | null {
  for (const paragraph of paragraphs) {
    if (containsPoint(paragraph.bbox, x, y, 0.006)) return paragraph;
  }
  return null;
}

function findParagraphByOverlap(
  paragraphs: readonly ExtractedParagraph[],
  rects: readonly NormalizedRect[],
): ExtractedParagraph | null {
  let best: ExtractedParagraph | null = null;
  let bestScore = 0;
  for (const paragraph of paragraphs) {
    let score = 0;
    for (const rect of rects) score += overlapArea(paragraph.bbox, rect);
    if (score > bestScore) {
      bestScore = score;
      best = paragraph;
    }
  }
  return best;
}

/** Sentence-ish window around the selection, used when no paragraph bbox matches. */
function buildContextWindow(pageText: string, selectedText: string): string {
  if (!pageText) return selectedText;
  const needle = selectedText.slice(0, 64);
  const index = needle ? pageText.indexOf(needle) : -1;
  if (index < 0) return pageText.slice(0, CONTEXT_RADIUS * 2).trim();
  const start = Math.max(0, index - CONTEXT_RADIUS);
  const end = Math.min(pageText.length, index + selectedText.length + CONTEXT_RADIUS);
  return pageText.slice(start, end).trim();
}

/**
 * QA 徽章配色。
 * - `paper`：浅色纸面（旧版浮层卡片）用。
 * - `on-card`：夜间半透明译文卡（深底）用，保证 9px 徽章仍有足够对比度。
 */
function qaBadgeClasses(qa: TranslationQAReport, tone: 'paper' | 'on-card' = 'paper'): string {
  if (tone === 'on-card') {
    return qa.passed
      ? 'bg-emerald-400/15 text-emerald-200 ring-emerald-300/30'
      : 'bg-rose-400/15 text-rose-200 ring-rose-300/35';
  }
  return qa.passed
    ? 'bg-emerald-500/15 text-emerald-700 ring-emerald-500/30 dark:text-emerald-300'
    : 'bg-rose-500/15 text-rose-700 ring-rose-500/30 dark:text-rose-300';
}

/* -------------------------------------------------------------------------- */
/* Inline (under-paragraph) translation cards                                 */
/* -------------------------------------------------------------------------- */

/**
 * 段落内联译文的布局。核心目标：**原文绝不被遮挡**。
 * 卡片顶边永远锚在 `bbox.y + bbox.height + gap`，只在水平方向复用段落栏宽，
 * 因此视觉上读起来就是「原文下面紧跟一行译文」，与 Immersive Translate /
 * PDFMathTranslate 的段落对照一致。
 */

/** 卡片顶边相对段落底边的下移量（归一化页面高度） */
const CARD_BELOW_GAP = 0.004;
/** 同列相邻卡片之间的最小垂直缝隙 */
const CARD_STACK_GAP = 0.006;
/** 卡片最小宽度：极窄 bbox（脚注、图注）也要读得出来 */
const CARD_MIN_WIDTH = 0.22;
/** 卡片右边界安全线：`left + width` 不得超过 98% */
const CARD_MAX_RIGHT = 0.98;
/** 折叠态最多显示的行数 */
const CARD_CLAMP_LINES = 4;
/** 折叠态估算高度的上限，防止长译文一次糊住下半页 */
const CARD_COLLAPSED_MAX_HEIGHT = 0.34;
/** 估算高度的下限（空译文 / 一行） */
const CARD_MIN_HEIGHT = 0.018;
/** 允许触底的顶边：超出则底部轻微溢出页面（靠阴影托住），不再往上压原文 */
const CARD_MAX_TOP = 0.96;
/** 卡片左右内边距 + 左侧 2px 分隔条的像素合计 */
const CARD_HORIZONTAL_CHROME_PX = 20;
/** 卡片头部行 + 上下内边距的像素合计 */
const CARD_VERTICAL_CHROME_PX = 26;
/** 页面尺寸未知时（首帧）用于估算的兜底 A4 像素高度 */
const CARD_FALLBACK_PAGE_HEIGHT_PX = 792;
/** 页面尺寸未知时的兜底卡片宽度 */
const CARD_FALLBACK_WIDTH_PX = 180;

interface TranslationCardTypography {
  /** 估算换行用的字号（px），与 `textClass` 保持一致 */
  fontPx: number;
  /** 估算换行用的行高（px） */
  lineHeightPx: number;
  /** 译文正文的排版类名 */
  textClass: string;
  /** 左上角来源标签的排版类名 */
  labelClass: string;
}

/** 按 `paragraph.kind` 缩放排版：标题加重、图表注/脚注收紧、正文常规可读 */
const CARD_TYPOGRAPHY: Record<ParagraphKind, TranslationCardTypography> = {
  heading: {
    fontPx: 12.5,
    lineHeightPx: 18,
    textClass: 'text-[12.5px] font-semibold leading-[1.45] tracking-[0.005em] text-slate-50',
    labelClass: 'text-[9px] font-bold uppercase tracking-[0.14em] text-indigo-300',
  },
  list: {
    fontPx: 11.5,
    lineHeightPx: 17,
    textClass: 'text-[11.5px] leading-[1.5] text-slate-100',
    labelClass: 'text-[9px] font-semibold uppercase tracking-[0.12em] text-indigo-300/90',
  },
  body: {
    fontPx: 11.5,
    lineHeightPx: 17,
    textClass: 'text-[11.5px] leading-[1.55] text-slate-100',
    labelClass: 'text-[9px] font-semibold uppercase tracking-[0.12em] text-indigo-300/90',
  },
  formula: {
    fontPx: 11,
    lineHeightPx: 16,
    textClass: 'font-mono text-[11px] leading-[1.45] text-slate-100',
    labelClass: 'text-[9px] font-semibold uppercase tracking-[0.12em] text-indigo-300/90',
  },
  caption: {
    fontPx: 10.5,
    lineHeightPx: 15,
    textClass: 'text-[10.5px] leading-[1.45] text-slate-200/90',
    labelClass: 'text-[8.5px] font-semibold uppercase tracking-[0.1em] text-indigo-300/80',
  },
  footnote: {
    fontPx: 10,
    lineHeightPx: 14,
    textClass: 'text-[10px] leading-[1.4] text-slate-300/85',
    labelClass: 'text-[8px] font-semibold uppercase tracking-[0.1em] text-indigo-300/70',
  },
};

const KIND_LABELS: Record<ParagraphKind, string> = {
  heading: '标题',
  body: '正文',
  caption: '图表注',
  footnote: '脚注',
  formula: '公式',
  list: '列表',
};

function resolveCardTypography(kind: ParagraphKind | undefined): TranslationCardTypography {
  return (kind && CARD_TYPOGRAPHY[kind]) || CARD_TYPOGRAPHY.body;
}

function resolveKindLabel(kind: ParagraphKind | undefined): string {
  return (kind && KIND_LABELS[kind]) || KIND_LABELS.body;
}

/**
 * 估算视觉长度：CJK / 全角按 1 个字号宽，拉丁字母约 0.56，空格 0.28。
 * 只用于「行数 → 高度」的布局推挤，不需要和最终渲染像素完全一致。
 */
function textVisualLength(text: string): number {
  let total = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 0x2e80) total += 1;
    else if (char === ' ') total += 0.28;
    else total += 0.56;
  }
  return total;
}

/** 译文在给定像素宽度下的估算行数（未做 clamp） */
function estimateTranslationLines(
  text: string,
  widthNorm: number,
  pageWidthPx: number,
  fontPx: number,
): number {
  if (!text.trim()) return 1;
  const cardWidthPx = widthNorm * (pageWidthPx > 0 ? pageWidthPx : CARD_FALLBACK_WIDTH_PX * 2);
  const usablePx = Math.max(cardWidthPx - CARD_HORIZONTAL_CHROME_PX, 40);
  const perLine = Math.max(usablePx / fontPx, 1);
  return Math.max(1, Math.ceil(textVisualLength(text) / perLine));
}

/** 折叠态卡片的归一化估算高度（同列防叠推挤用） */
function estimateCardHeightNorm(
  lines: number,
  pageHeightPx: number,
  lineHeightPx: number,
): number {
  const visibleLines = Math.min(lines, CARD_CLAMP_LINES);
  const heightPx = visibleLines * lineHeightPx + CARD_VERTICAL_CHROME_PX;
  const basis = pageHeightPx > 0 ? pageHeightPx : CARD_FALLBACK_PAGE_HEIGHT_PX;
  return clamp(heightPx / basis, CARD_MIN_HEIGHT, CARD_COLLAPSED_MAX_HEIGHT);
}

/** 一张已定位的内联译文卡片（几何全部完成，渲染层零计算） */
interface InlineTranslationCardLayout {
  paragraph: ExtractedParagraph;
  result: ParagraphTranslationResult;
  /** 卡片左边界 0–1 */
  left: number;
  /** 卡片顶边 0–1，恒 >= 段落底边 */
  top: number;
  /** 卡片宽度 0–1，`left + width <= 0.98` */
  width: number;
  /** 估算行数（未 clamp），决定是否显示「展开全部」 */
  lines: number;
  /** 折叠态估算高度 0–1 */
  estimatedHeight: number;
  /** 是否被同列上一张卡片推开（而非紧贴段落底边） */
  nudged: boolean;
  /** 卡片是否在页面底部轻微溢出 */
  overflowsBottom: boolean;
}

/**
 * 把 `visibleTranslations` 排成「每段原文正下方」的卡片布局。
 *
 * 排序按阅读顺序（先 y 后 x），同一 `paragraph.column` 维护一条底部游标：
 * 下一张卡片的顶边不得高于上一张卡片的估算底边 + 缝隙，于是密集段落里的
 * 连续译文会依次向下错开而不是盲目叠成一坨；每列游标互相独立，
 * 双栏排版互不干扰。
 */
function buildInlineTranslationLayouts(
  entries: readonly { paragraph: ExtractedParagraph; result: ParagraphTranslationResult }[],
  pageWidthPx: number,
  pageHeightPx: number,
): InlineTranslationCardLayout[] {
  const ordered = [...entries].sort(
    (a, b) => a.paragraph.bbox.y - b.paragraph.bbox.y || a.paragraph.bbox.x - b.paragraph.bbox.x,
  );

  /** 每列上一张卡片的底边（归一化页面高度） */
  const columnCursors = new Map<number, number>();
  const layouts: InlineTranslationCardLayout[] = [];

  for (const { paragraph, result } of ordered) {
    // 水平：贴着段落所在栏，最小 22% 宽，右侧收在 98% 以内
    const rawWidth = Math.max(paragraph.bbox.width, CARD_MIN_WIDTH);
    const left = clamp(paragraph.bbox.x, 0, Math.max(0, CARD_MAX_RIGHT - rawWidth));
    const width = Math.min(rawWidth, CARD_MAX_RIGHT - left);

    const typography = resolveCardTypography(paragraph.kind);
    const lines = estimateTranslationLines(
      result.translatedText ?? '',
      width,
      pageWidthPx,
      typography.fontPx,
    );
    const estimatedHeight = estimateCardHeightNorm(lines, pageHeightPx, typography.lineHeightPx);

    // 垂直：锚在段落底边之下 —— top 永远 >= bbox.y + bbox.height，绝不盖住原文
    const anchorTop = clamp01(paragraph.bbox.y + paragraph.bbox.height + CARD_BELOW_GAP);
    const columnKey = Number.isFinite(paragraph.column) ? paragraph.column : 0;
    const previousBottom = columnCursors.get(columnKey);

    let top = anchorTop;
    if (previousBottom !== undefined && top < previousBottom + CARD_STACK_GAP) {
      top = previousBottom + CARD_STACK_GAP;
    }
    const nudged = top > anchorTop + 1e-6;

    // 页面框内兜底：锚点本身已贴底时允许底部轻微溢出（有阴影托住），
    // 否则把被推开的卡片压回安全线内，避免整张掉出纸面。
    if (anchorTop <= CARD_MAX_TOP) top = Math.min(top, CARD_MAX_TOP);

    const overflowsBottom = top + estimatedHeight > 1;
    columnCursors.set(columnKey, top + estimatedHeight);

    layouts.push({
      paragraph,
      result,
      left,
      top,
      width,
      lines,
      estimatedHeight,
      nudged,
      overflowsBottom,
    });
  }

  return layouts;
}

/* -------------------------------------------------------------------------- */
/* Component                                                                  */
/* -------------------------------------------------------------------------- */

export function PdfPageCanvas(props: PdfPageCanvasProps): ReactElement {
  const {
    pdfDocument,
    pageNumber,
    scale,
    annotations,
    paragraphs,
    translations,
    selectedParagraphId,
    activeTool,
    activeColor,
    showInlineOverlay,
    onTextSelected,
    onCreateAreaAnnotation,
    onSelectAnnotation,
    onSelectParagraph,
    onTranslateParagraph,
    canvasFilter,
    rotation,
    highlightQuery,
    inkStrokes,
    onAddInkStroke,
    onCreateImageClip,
    readingRulerActive,
  } = props;

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textLayerRef = useRef<HTMLDivElement | null>(null);
  const drawLayerRef = useRef<HTMLDivElement | null>(null);

  const renderTokenRef = useRef(0);
  const hoverFrameRef = useRef(0);
  const hasActiveSelectionRef = useRef(false);
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number } | null>(null);
  /** 手写进行中的原始点序列；ref 保证 pointer-move 高频写入不触发额外批处理 */
  const inkRef = useRef<{ pointerId: number; points: InkPoint[] } | null>(null);

  const [pageSize, setPageSize] = useState<{ width: number; height: number } | null>(null);
  const [textItems, setTextItems] = useState<RawTextItem[]>([]);
  const [textLayerError, setTextLayerError] = useState<string | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [hoveredParagraphId, setHoveredParagraphId] = useState<string | null>(null);
  const [draftRect, setDraftRect] = useState<NormalizedRect | null>(null);
  /** 手写中的实时预览点序列（与 `inkRef` 同步，用于渲染） */
  const [draftStroke, setDraftStroke] = useState<InkPoint[] | null>(null);
  /** 阅读尺高亮带中心，容器内百分比 0–100 */
  const [rulerY, setRulerY] = useState(50);

  const isInkTool = activeTool === 'ink';
  const isClipTool = activeTool === 'clip';
  const isDrawTool = activeTool === 'area' || activeTool === 'note' || isClipTool;
  const isTextTool =
    activeTool === 'select' || activeTool === 'highlight' || activeTool === 'underline';
  /** 需要挂 50 号手势层的工具集合 */
  const isGestureTool = isDrawTool || isInkTool;
  const rulerActive = Boolean(readingRulerActive);

  const pageInkStrokes = inkStrokes ?? [];

  /* --------------------------- display modifiers -------------------------- */

  const activeFilter = resolveCanvasFilter(canvasFilter);
  const filterCss = CANVAS_FILTER_CSS[activeFilter];
  const filterBackdropClass = CANVAS_FILTER_BACKDROP[activeFilter];
  const pageRotation = resolveRotation(rotation);
  const quarterTurn = isQuarterTurn(pageRotation);

  /** 裁剪后的查询串；长度不足 2 时视为未开启搜索高亮 */
  const normalizedHighlight = (highlightQuery ?? '').trim().toLowerCase();
  const isHighlightActive = normalizedHighlight.length >= MIN_HIGHLIGHT_QUERY_LENGTH;

  /** 命中搜索的文本层下标集合；未开启时为 null，避免每次渲染都做一次全量小写化 */
  const highlightHits = useMemo(() => {
    if (!isHighlightActive) return null;
    const hits = new Set<number>();
    textItems.forEach((item, index) => {
      if (item.str.toLowerCase().includes(normalizedHighlight)) hits.add(index);
    });
    return hits;
  }, [isHighlightActive, normalizedHighlight, textItems]);

  /* ------------------------------ page bitmap ----------------------------- */

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const token = renderTokenRef.current + 1;
    renderTokenRef.current = token;

    let disposed = false;
    let cancelRender: (() => void) | null = null;

    setRenderError(null);

    void (async () => {
      try {
        const page = await pdfDocument.getPage(pageNumber);
        // Render off-screen first: PDF.js refuses two concurrent renders on one canvas,
        // and a stale scale change must never interleave with the live one.
        const staging = document.createElement('canvas');
        const result = await renderPageToCanvas(page, staging, scale);
        cancelRender = result.cancel;

        if (disposed || token !== renderTokenRef.current) {
          cancelRender();
          return;
        }

        const context = canvas.getContext('2d');
        if (!context) throw new Error('无法获取 canvas 2D 上下文，页面渲染中止。');

        canvas.width = staging.width;
        canvas.height = staging.height;
        canvas.style.width =
          staging.style.width || `${Math.floor(result.viewport.width)}px`;
        canvas.style.height =
          staging.style.height || `${Math.floor(result.viewport.height)}px`;
        context.clearRect(0, 0, canvas.width, canvas.height);
        context.drawImage(staging, 0, 0);

        setPageSize({
          width: Math.floor(result.viewport.width),
          height: Math.floor(result.viewport.height),
        });
      } catch (error) {
        if (disposed || token !== renderTokenRef.current) return;
        setRenderError(error instanceof Error ? error.message : '页面渲染失败。');
      }
    })();

    return () => {
      disposed = true;
      // Cancels an in-flight PDF.js render task; a settled task is a no-op by contract.
      if (cancelRender) cancelRender();
    };
  }, [pdfDocument, pageNumber, scale]);

  /* ------------------------------ text layer ------------------------------ */

  useEffect(() => {
    let disposed = false;
    setTextItems([]);
    setTextLayerError(null);

    void (async () => {
      try {
        const page = await pdfDocument.getPage(pageNumber);
        const items = await extractPageTextItems(page);
        if (!disposed) setTextItems(items);
      } catch (error) {
        if (disposed) return;
        setTextItems([]);
        setTextLayerError(error instanceof Error ? error.message : '文本层提取失败。');
      }
    })();

    return () => {
      disposed = true;
    };
  }, [pdfDocument, pageNumber]);

  /** Reconstructed reading-order page text, used for selection context fallbacks. */
  const pageText = useMemo(() => {
    let buffer = '';
    for (const item of textItems) {
      buffer += item.str;
      if (item.hasEOL) buffer += ' ';
    }
    return buffer.replace(/\s+/g, ' ').trim();
  }, [textItems]);

  /* ------------------------------- selection ------------------------------ */

  const reportSelection = useCallback(
    (next: TextSelectionInfo | null) => {
      if (next) {
        hasActiveSelectionRef.current = true;
      } else {
        if (!hasActiveSelectionRef.current) return;
        hasActiveSelectionRef.current = false;
      }
      onTextSelected(next);
    },
    [onTextSelected],
  );

  const readSelection = useCallback(() => {
    const layer = textLayerRef.current;
    if (!layer) return;

    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
      reportSelection(null);
      return;
    }

    const range = selection.getRangeAt(0);
    if (!layer.contains(range.commonAncestorContainer)) {
      reportSelection(null);
      return;
    }

    const plainText = selection.toString().replace(/\s+/g, ' ').trim();
    if (!plainText) {
      reportSelection(null);
      return;
    }

    const geometry = measurePageGeometry(layer, pageRotation);
    if (!geometry) return;

    const clientRects = Array.from(range.getClientRects());
    const rects: NormalizedRect[] = [];
    const seen = new Set<string>();

    for (const clientRect of clientRects) {
      if (clientRect.width <= 0) continue;
      const rect = screenRectToPageRect(geometry, clientRect);
      if (!rect || rect.width <= 0 || rect.height <= 0.0008) continue;

      const key = `${rect.x.toFixed(4)}:${rect.y.toFixed(4)}:${rect.width.toFixed(4)}:${rect.height.toFixed(4)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rects.push(rect);
    }

    if (rects.length === 0) {
      reportSelection(null);
      return;
    }

    const anchorRect = clientRects[0];
    const anchorX = anchorRect ? anchorRect.left + anchorRect.width / 2 : geometry.centerX;
    const anchorY = anchorRect ? anchorRect.top : geometry.centerY;
    const anchorPoint = screenToPagePoint(geometry, anchorX, anchorY);

    const hitParagraph =
      findParagraphByOverlap(paragraphs, rects) ??
      findParagraphAtPoint(paragraphs, anchorPoint.x, anchorPoint.y);

    const contextText = hitParagraph
      ? hitParagraph.text.replace(/\s+/g, ' ').trim()
      : buildContextWindow(pageText, plainText);

    reportSelection({
      text: plainText,
      pageNumber,
      rects,
      contextText,
      anchorX,
      anchorY,
    });
  }, [pageNumber, pageRotation, paragraphs, pageText, reportSelection]);

  useEffect(() => {
    let frame = 0;
    const handler = () => {
      if (frame) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = 0;
        readSelection();
      });
    };

    document.addEventListener('selectionchange', handler);
    return () => {
      document.removeEventListener('selectionchange', handler);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [readSelection]);

  /* --------------------------- click / hover hits -------------------------- */

  /**
   * 屏幕坐标 → 页面归一化坐标。旋转页面时按逆旋转矩阵反解，
   * 因此 0/90/180/270 四种角度下点选、框选、批注命中都落在正确位置。
   */
  const pointFromEvent = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } | null => {
      const layer = textLayerRef.current ?? drawLayerRef.current;
      if (!layer) return null;
      const geometry = measurePageGeometry(layer, pageRotation);
      if (!geometry) return null;
      return screenToPagePoint(geometry, clientX, clientY);
    },
    [pageRotation],
  );

  const handleClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed && selection.rangeCount > 0) {
        // A drag-select just finished: the selection owns this gesture.
        return;
      }

      const point = pointFromEvent(event.clientX, event.clientY);
      if (!point) return;

      const reversed = [...annotations].reverse();
      const noteHit = reversed.find(
        (annotation) =>
          annotation.type === 'note' &&
          annotation.rects.some((rect) => containsPoint(rect, point.x, point.y, PIN_SIZE)),
      );
      if (noteHit) {
        onSelectAnnotation(noteHit);
        return;
      }

      const areaHit = reversed.find(
        (annotation) =>
          annotation.type === 'area' &&
          annotation.rects.some((rect) => containsPoint(rect, point.x, point.y)),
      );
      if (areaHit) {
        onSelectAnnotation(areaHit);
        return;
      }

      const paragraph = findParagraphAtPoint(paragraphs, point.x, point.y);
      if (paragraph) onSelectParagraph(paragraph);
    },
    [annotations, onSelectAnnotation, onSelectParagraph, paragraphs, pointFromEvent],
  );

  const handleDoubleClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      const point = pointFromEvent(event.clientX, event.clientY);
      if (!point) return;
      const paragraph = findParagraphAtPoint(paragraphs, point.x, point.y);
      if (paragraph) onTranslateParagraph(paragraph);
    },
    [onTranslateParagraph, paragraphs, pointFromEvent],
  );

  useEffect(() => {
    return () => {
      if (hoverFrameRef.current) cancelAnimationFrame(hoverFrameRef.current);
    };
  }, []);

  /**
   * 阅读尺：把指针位置换算成页面内 Y 百分比 0–100。
   * 走的是和墨迹/标注同一套旋转反解（`pointFromEvent`），因此 90°/270° 旋转页面下
   * 高亮带依旧贴着指针所在的那一行，而不会歪成整屏横带。关闭时完全不动 state。
   */
  const trackRuler = useCallback(
    (pageY: number) => {
      if (!rulerActive) return;
      const next = clamp01(pageY) * 100;
      setRulerY((previous) => (Math.abs(previous - next) < 0.25 ? previous : next));
    },
    [rulerActive],
  );

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const point = pointFromEvent(event.clientX, event.clientY);
      if (rulerActive) {
        if (point) trackRuler(point.y);
      }
      if (isGestureTool || dragRef.current || inkRef.current) return;
      if (!point || hoverFrameRef.current) return;

      const { x, y } = point;
      hoverFrameRef.current = requestAnimationFrame(() => {
        hoverFrameRef.current = 0;
        const hit = findParagraphAtPoint(paragraphs, x, y);
        setHoveredParagraphId(hit ? hit.id : null);
      });
    },
    [isGestureTool, paragraphs, pointFromEvent, rulerActive, trackRuler],
  );

  const handlePointerLeave = useCallback(() => {
    setHoveredParagraphId(null);
  }, []);

  /* ------------------------------ area / note ----------------------------- */

  const handleDrawStart = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!isDrawTool) return;

      const point = pointFromEvent(event.clientX, event.clientY);
      if (!point) return;

      if (activeTool === 'note') {
        const half = PIN_SIZE / 2;
        onCreateAreaAnnotation(
          {
            x: clamp(point.x - half, 0, 1 - PIN_SIZE),
            y: clamp(point.y - half, 0, 1 - PIN_SIZE),
            width: PIN_SIZE,
            height: PIN_SIZE,
          },
          'note',
        );
        return;
      }

      event.currentTarget.setPointerCapture(event.pointerId);
      dragRef.current = { pointerId: event.pointerId, startX: point.x, startY: point.y };
      setDraftRect({ x: point.x, y: point.y, width: 0, height: 0 });
    },
    [activeTool, isDrawTool, onCreateAreaAnnotation, pointFromEvent],
  );

  const handleDrawMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag) return;
      const point = pointFromEvent(event.clientX, event.clientY);
      if (!point) return;
      setDraftRect(
        normalizeRect({
          startX: drag.startX,
          startY: drag.startY,
          endX: point.x,
          endY: point.y,
        }),
      );
    },
    [pointFromEvent],
  );

  const finishDrag = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag) return;

      if (event.currentTarget.hasPointerCapture(drag.pointerId)) {
        event.currentTarget.releasePointerCapture(drag.pointerId);
      }

      const point = pointFromEvent(event.clientX, event.clientY);
      dragRef.current = null;
      setDraftRect(null);
      if (!point) return;

      const rect = normalizeRect({
        startX: drag.startX,
        startY: drag.startY,
        endX: point.x,
        endY: point.y,
      });
      if (rect.width < MIN_DRAG_SIZE || rect.height < MIN_DRAG_SIZE) return;

      if (isClipTool) {
        // 截图裁剪读的是已渲染位图的像素，rect 仍是归一化页面空间，
        // 因此旋转 / 缩放都不需要在裁剪前做额外换算。
        const canvas = canvasRef.current;
        if (!canvas) return;
        const dataUrl = cropCanvasRegionToDataUrl(canvas, rect);
        if (!dataUrl) return;
        onCreateImageClip?.(rect, dataUrl);
        return;
      }

      onCreateAreaAnnotation(rect, 'area');
    },
    [isClipTool, onCreateAreaAnnotation, onCreateImageClip, pointFromEvent],
  );

  /* -------------------------------- ink ----------------------------------- */

  const appendInkPoint = useCallback((point: InkPoint) => {
    const drawing = inkRef.current;
    if (!drawing) return;
    const last = drawing.points[drawing.points.length - 1];
    if (
      last &&
      Math.abs(last.x - point.x) < INK_SAMPLE_EPSILON &&
      Math.abs(last.y - point.y) < INK_SAMPLE_EPSILON
    ) {
      return;
    }
    drawing.points.push(point);
    setDraftStroke([...drawing.points]);
  }, []);

  const handleInkStart = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!isInkTool) return;
      const point = pointFromEvent(event.clientX, event.clientY);
      if (!point) return;

      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      inkRef.current = { pointerId: event.pointerId, points: [point] };
      setDraftStroke([point]);
    },
    [isInkTool, pointFromEvent],
  );

  const handleInkMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!inkRef.current) return;
      const point = pointFromEvent(event.clientX, event.clientY);
      if (!point) return;
      appendInkPoint(point);
    },
    [appendInkPoint, pointFromEvent],
  );

  const finishInk = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const drawing = inkRef.current;
      if (!drawing) return;

      if (event.currentTarget.hasPointerCapture(drawing.pointerId)) {
        event.currentTarget.releasePointerCapture(drawing.pointerId);
      }

      inkRef.current = null;
      setDraftStroke(null);

      if (drawing.points.length < MIN_INK_POINTS) return;
      onAddInkStroke?.({
        color: COLOR_HEX[activeColor],
        width: INK_WIDTH,
        opacity: INK_OPACITY,
        points: drawing.points,
      });
    },
    [activeColor, onAddInkStroke],
  );

  useEffect(() => {
    if (!isDrawTool) {
      dragRef.current = null;
      setDraftRect(null);
    }
  }, [isDrawTool]);

  useEffect(() => {
    if (!isInkTool) {
      inkRef.current = null;
      setDraftStroke(null);
    }
  }, [isInkTool]);

  /* ------------------------------- rendering ------------------------------ */

  const visibleTranslations = useMemo(() => {
    const entries: Array<{ paragraph: ExtractedParagraph; result: ParagraphTranslationResult }> = [];
    if (!showInlineOverlay) return entries;
    for (const paragraph of paragraphs) {
      const result = translations.get(paragraph.id);
      if (result) entries.push({ paragraph, result });
    }
    return entries;
  }, [paragraphs, showInlineOverlay, translations]);

  const canvasWidth = pageSize ? pageSize.width : 0;
  const canvasHeight = pageSize ? pageSize.height : 0;

  /** 旋转后页面的外接盒：90°/270° 时宽高互换，外层占位不塌陷也不跳动 */
  const frameWidth = quarterTurn ? canvasHeight : canvasWidth;
  const frameHeight = quarterTurn ? canvasWidth : canvasHeight;

  /** 页面帧绕自身中心旋转：中心点不变，因此外接盒居中即可精确贴合 */
  const pageFrameStyle: CSSProperties | undefined = pageSize
    ? {
        width: canvasWidth,
        height: canvasHeight,
        transform: `translate(-50%, -50%) rotate(${pageRotation}deg)`,
      }
    : undefined;

  /**
   * 内联译文的最终几何。锚在每段原文正下方，同列依次向下错开；
   * 页面尺寸参与高度估算，因此缩放后推挤量依然贴合真实像素。
   */
  const inlineTranslationLayouts = useMemo(
    () => buildInlineTranslationLayouts(visibleTranslations, canvasWidth, canvasHeight),
    [canvasWidth, canvasHeight, visibleTranslations],
  );

  return (
    <div className="flex w-full justify-center">
      <div className="relative">
        <div
          className="relative"
          style={pageSize ? { width: frameWidth, height: frameHeight } : undefined}
        >
          <div
            className={[
              'overflow-hidden rounded-md shadow-[0_1px_2px_rgba(15,23,42,0.10),0_12px_28px_-12px_rgba(15,23,42,0.35)] ring-1 ring-slate-900/10 dark:ring-slate-100/10',
              pageSize ? 'absolute left-1/2 top-1/2' : 'relative min-h-[320px] min-w-[240px]',
              filterBackdropClass,
            ].join(' ')}
            style={pageFrameStyle}
            onPointerMove={handlePointerMove}
            onPointerLeave={handlePointerLeave}
          >
            <canvas
              ref={canvasRef}
              className="absolute inset-0 block h-full w-full"
              style={filterCss === 'none' ? undefined : { filter: filterCss }}
            />

            {!pageSize && !renderError ? (
              <div className="absolute inset-0 flex min-h-[320px] min-w-[240px] animate-pulse items-center justify-center bg-slate-100 dark:bg-slate-800">
                <span className="text-xs font-medium tracking-wide text-slate-500 dark:text-slate-400">
                  渲染第 {pageNumber} 页…
                </span>
              </div>
            ) : null}

            {/* 5 — paragraph hover / selection ring (visual only) */}
            <div className="pointer-events-none absolute inset-0 z-[5]">
              {paragraphs.map((paragraph) => {
                const isHovered = paragraph.id === hoveredParagraphId;
                const isSelected = paragraph.id === selectedParagraphId;
                if (!isHovered && !isSelected) return null;
                return (
                  <div
                    key={`para-ring-${paragraph.id}`}
                    className={[
                      'absolute rounded-[3px] transition-colors duration-150',
                      isSelected
                        ? 'bg-sky-400/10 ring-1 ring-sky-500/60'
                        : 'bg-sky-400/[0.06] ring-1 ring-sky-400/30',
                    ].join(' ')}
                    style={percentRect(paragraph.bbox)}
                  />
                );
              })}
            </div>

            {/* 10 — annotation fills, kept under the glyphs */}
            <div className="pointer-events-none absolute inset-0 z-10">
              {annotations.map((annotation) => {
                const style = COLOR_STYLES[annotation.color];
                return annotation.rects.map((rect, index) => {
                  if (annotation.type === 'highlight') {
                    return (
                      <div
                        key={`${annotation.id}-hl-${index}`}
                        className={`absolute rounded-[2px] mix-blend-multiply ${style.fill}`}
                        style={percentRect(rect)}
                      />
                    );
                  }
                  if (annotation.type === 'underline') {
                    return (
                      <div
                        key={`${annotation.id}-ul-${index}`}
                        className={`absolute ${style.rule}`}
                        style={{
                          left: `${rect.x * 100}%`,
                          width: `${rect.width * 100}%`,
                          top: `${(rect.y + rect.height) * 100}%`,
                          height: '2px',
                          transform: 'translateY(-1px)',
                        }}
                      />
                    );
                  }
                  if (annotation.type === 'strikethrough') {
                    return (
                      <div
                        key={`${annotation.id}-st-${index}`}
                        className={`absolute ${style.rule}`}
                        style={{
                          left: `${rect.x * 100}%`,
                          width: `${rect.width * 100}%`,
                          top: `${(rect.y + rect.height / 2) * 100}%`,
                          height: '1.5px',
                          transform: 'translateY(-50%)',
                        }}
                      />
                    );
                  }
                  return null;
                });
              })}
            </div>

            {/* 20 — transparent selectable text layer */}
            <div
              ref={textLayerRef}
              className={[
                'absolute inset-0 z-20 select-text',
                isTextTool ? 'pointer-events-auto cursor-text' : 'pointer-events-none',
              ].join(' ')}
              style={{ touchAction: isDrawTool ? 'none' : 'auto' }}
              onClick={handleClick}
              onDoubleClick={handleDoubleClick}
            >
              {textItems.map((item, index) => {
                const isHit = highlightHits?.has(index) ?? false;
                return (
                  <span
                    key={`txt-${index}-${item.x.toFixed(4)}-${item.y.toFixed(4)}`}
                    data-search-hit={isHit || undefined}
                    className={[
                      'absolute overflow-hidden whitespace-pre text-transparent selection:bg-sky-400/50',
                      // 搜索命中：琥珀色半透明底 + 细环，Ctrl+F 之后再也不用满页找
                      isHit ? 'rounded-xs bg-amber-400/35 ring-1 ring-amber-500/50' : '',
                    ].join(' ')}
                    style={{
                      left: `${item.x * 100}%`,
                      top: `${item.y * 100}%`,
                      width: `${Math.max(item.width, 0.004) * 100}%`,
                      height: `${Math.max(item.height, 0.004) * 100}%`,
                      fontSize: `${Math.max(4, item.fontSize * (canvasHeight || 1))}px`,
                      lineHeight: 1,
                    }}
                  >
                    {item.str}
                  </span>
                );
              })}
            </div>

            {/* 30 — area boxes, note pins, translated paragraph cards */}
            <div className="pointer-events-none absolute inset-0 z-30">
              {annotations.map((annotation) => {
                const style = COLOR_STYLES[annotation.color];
                return annotation.rects.map((rect, index) => {
                  if (annotation.type === 'area') {
                    return (
                      <div
                        key={`${annotation.id}-area-${index}`}
                        className={`absolute rounded-[3px] border-2 border-dashed ${style.border}`}
                        style={percentRect(rect)}
                      />
                    );
                  }
                  if (annotation.type === 'note') {
                    return (
                      <button
                        key={`${annotation.id}-note-${index}`}
                        type="button"
                        title={annotation.comment || '便签'}
                        aria-label={annotation.comment || '便签'}
                        onClick={(event) => {
                          event.stopPropagation();
                          onSelectAnnotation(annotation);
                        }}
                        className={`pointer-events-auto absolute flex items-center justify-center rounded-full shadow-md ring-1 ring-black/10 transition-transform hover:scale-110 ${style.pin}`}
                        style={{
                          left: `${rect.x * 100}%`,
                          top: `${rect.y * 100}%`,
                          width: 22,
                          height: 22,
                          transform: 'translate(-4px, -4px)',
                        }}
                      >
                        <StickyNote className="h-3 w-3" aria-hidden="true" />
                      </button>
                    );
                  }
                  return null;
                });
              })}

              {inlineTranslationLayouts.map((layout) => (
                <InlineTranslationCard
                  key={`tr-${layout.paragraph.id}`}
                  layout={layout}
                  selected={layout.paragraph.id === selectedParagraphId}
                  onSelect={onSelectParagraph}
                />
              ))}
            </div>

            {/* 30 — translate affordance on the hovered paragraph */}
            {hoveredParagraphId ? (
              <HoverTranslateButton
                paragraph={paragraphs.find((item) => item.id === hoveredParagraphId) ?? null}
                onTranslate={onTranslateParagraph}
              />
            ) : null}

            {/* 25 — reading ruler (pointer-events-none, below ink & popovers) */}
            <ReadingRulerOverlay active={rulerActive} yPercent={rulerY} />

            {/* 34 — freehand ink strokes for this page + the stroke being drawn */}
            <div className="pointer-events-none absolute inset-0 z-[34]">
              <svg
                viewBox="0 0 1 1"
                preserveAspectRatio="none"
                className="pointer-events-none absolute inset-0 h-full w-full"
                aria-hidden="true"
              >
                {pageInkStrokes.map((stroke) => (
                  <polyline
                    key={stroke.id}
                    points={toPolylinePoints(stroke.points)}
                    fill="none"
                    stroke={stroke.color}
                    strokeWidth={stroke.width}
                    strokeOpacity={stroke.opacity}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    vectorEffect="non-scaling-stroke"
                  />
                ))}
                {draftStroke && draftStroke.length >= MIN_INK_POINTS ? (
                  <polyline
                    points={toPolylinePoints(draftStroke)}
                    fill="none"
                    stroke={COLOR_HEX[activeColor]}
                    strokeWidth={INK_WIDTH}
                    strokeOpacity={INK_OPACITY}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    vectorEffect="non-scaling-stroke"
                  />
                ) : null}
              </svg>
            </div>

            {/* 40 — live drag preview */}
            {draftRect ? (
              <div
                className={[
                  'pointer-events-none absolute z-40 rounded-[3px] border-2 border-dashed',
                  isClipTool
                    ? 'border-cyan-400 bg-cyan-400/10'
                    : 'border-indigo-500 bg-indigo-400/15',
                ].join(' ')}
                style={percentRect(draftRect)}
              />
            ) : null}

            {/* 50 — drawing surface */}
            {isGestureTool ? (
              <div
                ref={drawLayerRef}
                className={[
                  'absolute inset-0 z-50',
                  activeTool === 'area' || isInkTool ? 'cursor-crosshair' : 'cursor-copy',
                ].join(' ')}
                style={{ touchAction: 'none' }}
                onPointerDown={isInkTool ? handleInkStart : handleDrawStart}
                onPointerMove={isInkTool ? handleInkMove : handleDrawMove}
                onPointerUp={isInkTool ? finishInk : finishDrag}
                onPointerCancel={isInkTool ? finishInk : finishDrag}
              />
            ) : null}

            {renderError ? (
              <div className="absolute inset-0 z-[60] flex items-center justify-center bg-rose-50/90 p-4 text-center dark:bg-rose-950/80">
                <p className="text-xs font-medium text-rose-700 dark:text-rose-300">{renderError}</p>
              </div>
            ) : null}
          </div>
        </div>

        <div className="mt-1 flex items-center justify-between px-0.5 text-[10px] text-slate-400 dark:text-slate-500">
          <span>第 {pageNumber} 页</span>
          <span className="flex items-center gap-2">
            {isHighlightActive ? (
              <span className="flex items-center gap-1 text-amber-600 dark:text-amber-400">
                <Highlighter className="h-2.5 w-2.5" aria-hidden="true" />
                {highlightHits && highlightHits.size > 0
                  ? `${highlightHits.size} 处命中`
                  : '本页无命中'}
              </span>
            ) : null}
            {pageRotation !== 0 ? <span>旋转 {pageRotation}°</span> : null}
            {activeFilter !== 'none' ? <span>{FILTER_LABELS[activeFilter]}</span> : null}
            {textLayerError ? (
              <span className="text-amber-600 dark:text-amber-400">文本层不可选</span>
            ) : null}
            <span>
              {Math.round(scale * 100)}% · {activeColor}
            </span>
          </span>
        </div>
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Sub-components                                                             */
/* -------------------------------------------------------------------------- */

interface InlineTranslationCardProps {
  layout: InlineTranslationCardLayout;
  selected: boolean;
  onSelect: (paragraph: ExtractedParagraph) => void;
}

/**
 * 原文正下方的译文卡（Immersive Translate / PDFMathTranslate 风格）。
 *
 * - 位置完全由 `buildInlineTranslationLayouts` 给定，组件本身不做几何计算，
 *   因此缩放、旋转都只是父容器的百分比换算，不会这里重排。
 * - 默认折叠到 4 行，长译文不会糊住下面的段落；点一次展开即可读全文。
 * - 左侧 2px 靛蓝细边 + 半透明深底，压在纸面上仍有「旁批」的轻量感。
 */
function InlineTranslationCard({
  layout,
  selected,
  onSelect,
}: InlineTranslationCardProps): ReactElement {
  const { paragraph, result, left, top, width, lines, nudged, overflowsBottom } = layout;
  const [expanded, setExpanded] = useState(false);
  const typography = resolveCardTypography(paragraph.kind);
  const canExpand = lines > CARD_CLAMP_LINES;

  return (
    <div
      role="group"
      data-inline-translation={paragraph.id}
      data-nudged={nudged || undefined}
      aria-label={`${resolveKindLabel(paragraph.kind)}译文`}
      title={`${paragraph.kind} · ${result.provider}${result.cached ? ' · 缓存' : ''}`}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        onSelect(paragraph);
      }}
      className={[
        'pointer-events-auto absolute cursor-pointer rounded-r-[4px] border-l-2 border-indigo-400',
        'bg-slate-950/88 backdrop-blur-xs text-slate-100',
        'ring-1 transition-shadow duration-150',
        selected
          ? 'ring-indigo-300/60'
          : 'ring-white/[0.06] hover:ring-indigo-300/30',
        // 溢出页面底部时用更长的投影托住，读起来像一张轻轻压在纸外的旁批
        overflowsBottom
          ? 'shadow-[0_10px_26px_-8px_rgba(2,6,23,0.72)]'
          : 'shadow-[0_2px_6px_rgba(2,6,23,0.32),0_10px_22px_-12px_rgba(2,6,23,0.5)]',
      ].join(' ')}
      style={{
        left: `${left * 100}%`,
        top: `${top * 100}%`,
        width: `${width * 100}%`,
        zIndex: expanded ? 30 : selected ? 20 : 10,
      }}
    >
      <div className="flex items-center gap-1.5 px-2 pb-0.5 pt-1">
        <span className={['shrink-0', typography.labelClass].join(' ')}>
          {resolveKindLabel(paragraph.kind)}
        </span>
        <span
          className={[
            'shrink-0 rounded-full px-1 py-px text-[8.5px] font-semibold leading-none ring-1',
            qaBadgeClasses(result.qa, 'on-card'),
          ].join(' ')}
          title={
            result.qa.issues.length > 0
              ? result.qa.issues.map((issue) => issue.message).join('\n')
              : '质检通过'
          }
        >
          QA {result.qa.score}
        </span>
        {result.notes ? (
          <span className="truncate text-[8.5px] italic leading-none text-slate-400">
            {result.notes}
          </span>
        ) : null}
        {canExpand ? (
          <button
            type="button"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              setExpanded((previous) => !previous);
            }}
            className="ml-auto shrink-0 rounded-sm px-1 py-px text-[8.5px] font-medium leading-none text-indigo-200/80 transition-colors hover:bg-indigo-300/15 hover:text-indigo-100"
          >
            {expanded ? '收起' : '展开全部'}
          </button>
        ) : null}
      </div>

      <p
        className={[
          'whitespace-pre-wrap break-words px-2 pb-1',
          typography.textClass,
          expanded ? 'max-h-[38vh] overflow-y-auto' : 'line-clamp-4',
        ].join(' ')}
      >
        {result.translatedText}
      </p>
    </div>
  );
}

interface HoverTranslateButtonProps {
  paragraph: ExtractedParagraph | null;
  onTranslate: (paragraph: ExtractedParagraph) => void;
}

function HoverTranslateButton({
  paragraph,
  onTranslate,
}: HoverTranslateButtonProps): ReactElement | null {
  if (!paragraph) return null;
  return (
    <button
      type="button"
      title="翻译该段落"
      aria-label="翻译该段落"
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        onTranslate(paragraph);
      }}
      className="absolute z-30 flex items-center gap-1 rounded-full bg-slate-900/90 px-2 py-1 text-[10px] font-medium text-white shadow-md transition hover:bg-slate-900 dark:bg-slate-100/90 dark:text-slate-900 dark:hover:bg-white"
      style={{
        left: `calc(${clamp01(paragraph.bbox.x + paragraph.bbox.width) * 100}% - 3.25rem)`,
        top: `${clamp01(paragraph.bbox.y) * 100}%`,
        transform: 'translateY(-100%)',
      }}
    >
      <Languages className="h-3 w-3" aria-hidden="true" />
      译
    </button>
  );
}

export default PdfPageCanvas;
