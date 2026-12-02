/**
 * PdfPageCanvas — one PDF page with a Zotero-style annotation canvas.
 *
 * Layer stack, bottom -> top (container space = PDF page + optional StarNote margins):
 *
 *   0     paper backdrop      `marginConfig.pattern` (blank / grid / dots / ruled)
 *   10    page box            the PDF page itself — bitmap + everything page-clipped:
 *     10a   <canvas>          PDF bitmap, HiDPI-backed via `renderPageToCanvas`
 *     10b   paragraph ring    visual only, never interactive
 *     10c   annotation fills  highlight / underline / strikethrough (under the glyphs)
 *     10d   text layer        transparent, selectable glyph boxes from `extractPageTextItems`
 *     10e   reading ruler     dim bands + focus band, only while `readingRulerActive`
 *     10f   notes / areas     note pins + dashed area boxes + hover translate affordance
 *     10g   inline cards      under-paragraph translation cards
 *   34   ink strokes          freehand SVG polylines (multi-brush: fountain / ballpoint /
 *                             dashed / dotted / highlighter-with-multiply)
 *   36   study tape           opaque masking tape, tap to reveal a dashed outline
 *   38   shapes               rect / ellipse / line / arrow with an SVG `<marker>` head
 *   40   draft marquee        lasso / area / clip / tape preview box
 *   44   text boxes           editable floating note cards
 *   46   stickers             emoji stamps, draggable
 *   48   laser trail          glowing red/cyan trail that fades in `laserDurationMs`
 *   50   gesture sink         transparent surface that swallows drawing gestures
 *   54   lasso action bar     move / recolor / delete / cancel, floats above the marquee
 *
 * Geometry rules:
 *   - Everything that crosses this component boundary stays normalized `[0, 1]` *page*
 *     space, so nothing depends on the current zoom level.
 *   - With `marginConfig`, the interactive surface grows around the page and page-space
 *     coordinates are allowed to fall outside `[0, 1]` (down to `-left` / `-top`, up to
 *     `1 + right` / `1 + bottom`) so ink, shapes and notes can live in the extra margin.
 *     A single conversion pair (`canvasFractionToPage` / `pageRectToCanvasPercent`)
 *     keeps both spaces in sync, and with zero margins it degenerates to the identity.
 *   - Rotation measures the *surface* box, not the page box, so 90°/270° turns the whole
 *     sheet (page + margins) sideways without any layer reflowing.
 *
 * Layers (`layers` / `activeLayerId`): an element whose `layerId` points at a hidden layer
 * is not rendered; one on a locked layer cannot be erased, lassoed or moved. Elements with
 * no `layerId` are treated as always visible & unlocked, which keeps documents created
 * before multi-layer notes 100% intact.
 */

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type {
  CSSProperties,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  ReactElement,
} from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { Highlighter, Languages, StickyNote, Trash2, X } from 'lucide-react';

import { extractPageTextItems, renderPageToCanvas } from '../services/pdfService';
import { cropCanvasRegionToDataUrl } from '../services/inkClipService';
import type { RawTextItem } from '../services/paragraphExtractor';
import type {
  AnnotationColor,
  BrushKind,
  CanvasShape,
  CanvasSticker,
  CanvasTextBox,
  ExtractedParagraph,
  InkPoint,
  InkStroke,
  MarginPaperPattern,
  NoteLayer,
  NormalizedRect,
  ParagraphKind,
  ParagraphTranslationResult,
  PdfAnnotation,
  PdfCanvasFilter,
  PdfMarginConfig,
  ShapeKind,
  StudyTape,
  StudyTapeStyle,
  TextSelectionInfo,
  TranslationQAReport,
} from '../types';
import { ReadingRulerOverlay } from './ReadingRulerOverlay';

/* -------------------------------------------------------------------------- */
/* Public contract                                                            */
/* -------------------------------------------------------------------------- */

/** Every canvas tool StarNote exposes on a single PDF page. */
export type PdfPageTool =
  | 'select'
  | 'highlight'
  | 'underline'
  | 'area'
  | 'note'
  | 'ink'
  | 'eraser'
  | 'lasso'
  | 'tape'
  | 'shape'
  | 'textbox'
  | 'sticker'
  | 'laser'
  | 'clip';

/** 一次尚未提交的手写笔迹（归一化点序列 + 画笔属性）。 */
export interface InkStrokeDraft {
  color: string;
  width: number;
  opacity: number;
  points: InkPoint[];
  /** 画笔种类；缺省时按 `ballpoint` 渲染，旧调用方无需改动。 */
  brush?: BrushKind;
  /** 目标图层；缺省时由父级写入当前活动图层。 */
  layerId?: string;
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

  /* ---------------------------- StarNote additions ---------------------------- */

  /**
   * Expands the paper around the PDF page so notes/ink can live in the margin.
   * Ratios are relative to the page dimensions; `pattern` paints the extra area.
   * @default zero margins, no pattern
   */
  marginConfig?: PdfMarginConfig;
  /** Multi-layer note stack. Hidden layers are not rendered; locked ones reject edits. */
  layers?: NoteLayer[];
  /** Layer new elements belong to (shown in the status hint; the parent stamps `layerId`). */
  activeLayerId?: string;

  /** Active pen brush; drives dash pattern / multiply-highlighter rendering. */
  activeBrush?: BrushKind;
  /** Pen colour as a CSS colour; falls back to `activeColor`'s hex. */
  activePenColor?: string;
  /** Pen width in px; falls back to the legacy 3px nib. */
  activePenWidth?: number;
  /** Pen opacity `0..1`; falls back to the legacy 0.85. */
  activePenOpacity?: number;
  /** Eraser / lasso delete path for a single stroke. */
  onDeleteInkStroke?: (strokeId: string) => void;
  /** Batch write used by lasso recolor and lasso move. */
  onBatchUpdateInkStrokes?: (updates: InkStroke[]) => void;

  /** Study tape rectangles for this page only. */
  studyTapes?: StudyTape[];
  /** Style applied to newly dragged tape segments. */
  activeTapeStyle?: StudyTapeStyle;
  onAddStudyTape?: (rect: NormalizedRect) => void;
  onToggleTapeReveal?: (tapeId: string) => void;
  onDeleteStudyTape?: (tapeId: string) => void;

  /** Geometric shapes for this page only. */
  shapes?: CanvasShape[];
  /** Shape committed by the next drag. */
  activeShapeKind?: ShapeKind;
  onAddShape?: (rect: NormalizedRect, kind: ShapeKind) => void;
  onDeleteShape?: (shapeId: string) => void;
  /** Batch write used by lasso recolor and lasso move. */
  onBatchUpdateShapes?: (updates: CanvasShape[]) => void;

  /** Editable floating text boxes for this page only. */
  textBoxes?: CanvasTextBox[];
  onAddTextBox?: (x: number, y: number) => void;
  onUpdateTextBox?: (id: string, patch: Partial<CanvasTextBox>) => void;
  onDeleteTextBox?: (id: string) => void;

  /** Draggable emoji stickers for this page only. */
  stickers?: CanvasSticker[];
  /** Sticker stamped by the next click / drag in `sticker` mode. */
  activeSticker?: { id: string; emoji: string; label: string };
  onAddSticker?: (x: number, y: number) => void;
  onMoveSticker?: (id: string, x: number, y: number) => void;
  onDeleteSticker?: (id: string) => void;

  /**
   * Lifetime of one laser trail sample in ms. The whole trail clears itself once
   * the last sample has faded — nothing is ever persisted.
   * @default 1500
   */
  laserDurationMs?: number;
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
/** 胶带比文本类手势略宽松，窄条胶带也能拖出来 */
const MIN_TAPE_SIZE = 0.006;
/** 形状最小尺寸：防止误点留下零面积形状 */
const MIN_SHAPE_SIZE = 0.004;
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
/* StarNote tokens                                                            */
/* -------------------------------------------------------------------------- */

/** 零边距：与改造前的页面盒完全等价，保证旧调用方像素级不变。 */
const NO_MARGIN: PdfMarginConfig = { top: 0, right: 0, bottom: 0, left: 0, pattern: 'blank' };
/** 单侧最多扩到页面的 60%，再大就不是「纸边」而是新画布了。 */
const MARGIN_MAX_RATIO = 0.6;
const DEFAULT_BRUSH: BrushKind = 'ballpoint';
const DEFAULT_SHAPE_KIND: ShapeKind = 'rect';
const DEFAULT_TAPE_STYLE: StudyTapeStyle = 'warm-yellow';
const DEFAULT_LASER_DURATION = 1500;
/** 橡皮擦命中半径（屏幕像素，换算成归一化距离后使用） */
const ERASE_RADIUS_PX = 7;
/** 贴纸命中半径（屏幕像素） */
const STICKER_HIT_RADIUS_PX = 20;

/** 激光笔：红核 + 青色辉光，读起来像真的激光点。 */
const LASER_CORE_COLOR = '#f43f5e';
const LASER_GLOW_COLOR = 'rgba(34, 211, 238, 0.9)';

/** 套索快捷改色的四颗色点（与 `COLOR_HEX` 同源，避免两套色板漂移）。 */
const LASSO_COLORS: readonly { color: AnnotationColor; hex: string }[] = [
  { color: 'yellow', hex: COLOR_HEX.yellow },
  { color: 'green', hex: COLOR_HEX.green },
  { color: 'blue', hex: COLOR_HEX.blue },
  { color: 'pink', hex: COLOR_HEX.pink },
];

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

/** 页脚状态栏用的画笔短标签 */
const BRUSH_LABELS: Record<BrushKind, string> = {
  fountain: '钢笔',
  ballpoint: '圆珠笔',
  dashed: '虚线',
  dotted: '点线',
  highlighter: '荧光笔',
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

/**
 * 拖拽两点 → 归一化矩形。
 *
 * 这里刻意**不夹到 `[0, 1]`**：`marginConfig` 打开后，指针可以落在纸边之外的
 * 留白里，墨迹 / 形状 / 胶带要能画进去；零留白时指针坐标本就被夹在 `[0, 1]`，
 * 因此行为与旧版逐像素一致。
 */
function normalizeCanvasRect(points: {
  startX: number;
  startY: number;
  endX: number;
  endY: number;
}): NormalizedRect {
  const x = Math.min(points.startX, points.endX);
  const y = Math.min(points.startY, points.endY);
  const right = Math.max(points.startX, points.endX);
  const bottom = Math.max(points.startY, points.endY);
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
 * 手写点序列 → SVG `polyline` 的 `points` 属性（画布像素空间）。
 *
 * 为什么不用 `viewBox="0 0 1 1"` + 用户单位：虚线 `stroke-dasharray`、荧光笔的加宽
 * 描边都必须按屏幕像素解释，在归一化用户单位里「6 个单位的虚线」等于 6 个页面宽，
 * 虚线会被直接拉平。改成像素坐标系后，间距、线宽、箭头都回到直觉尺度。
 */
function toCanvasPolyline(
  points: readonly InkPoint[],
  bounds: CanvasBounds,
  pageWidth: number,
  pageHeight: number,
): string {
  let out = '';
  for (const point of points) {
    const x = (point.x + bounds.left) * pageWidth;
    const y = (point.y + bounds.top) * pageHeight;
    out += `${x.toFixed(2)},${y.toFixed(2)} `;
  }
  return out.trim();
}

/**
 * 旋转后的图层度量。图层绕自身中心旋转，因此中心点在各旋转角下保持不变，
 * 只需额外记录「未旋转」时的像素宽高即可把屏幕坐标反解回 `[0, 1]` 图层空间。
 */
interface LayerGeometry {
  centerX: number;
  centerY: number;
  /** 未旋转时的图层像素宽度 */
  boxWidth: number;
  /** 未旋转时的图层像素高度 */
  boxHeight: number;
  cos: number;
  sin: number;
}

function measureLayerGeometry(
  layer: HTMLElement,
  rotation: PdfPageRotation,
): LayerGeometry | null {
  const bounds = layer.getBoundingClientRect();
  if (bounds.width <= 0 || bounds.height <= 0) return null;

  const quarter = isQuarterTurn(rotation);
  const radians = (rotation * Math.PI) / 180;
  return {
    centerX: bounds.left + bounds.width / 2,
    centerY: bounds.top + bounds.height / 2,
    // 90° / 270° 时元素的外接盒宽高互换
    boxWidth: quarter ? bounds.height : bounds.width,
    boxHeight: quarter ? bounds.width : bounds.height,
    cos: Math.cos(radians),
    sin: Math.sin(radians),
  };
}

/** 屏幕坐标 → 图层内 0..1 比例（未夹取，旋转已反解） */
function screenToLayerFraction(
  geometry: LayerGeometry,
  clientX: number,
  clientY: number,
): { u: number; v: number } {
  const dx = clientX - geometry.centerX;
  const dy = clientY - geometry.centerY;
  // 逆旋转：把屏幕偏移旋转回图层自身的坐标系
  const localX = dx * geometry.cos + dy * geometry.sin;
  const localY = -dx * geometry.sin + dy * geometry.cos;
  return {
    u: 0.5 + localX / geometry.boxWidth,
    v: 0.5 + localY / geometry.boxHeight,
  };
}

/** 屏幕坐标 → 页面归一化坐标（旋转已反解，夹到纸面内） */
function screenToPagePoint(
  geometry: LayerGeometry,
  clientX: number,
  clientY: number,
): { x: number; y: number } {
  const { u, v } = screenToLayerFraction(geometry, clientX, clientY);
  return { x: clamp01(u), y: clamp01(v) };
}

/** 屏幕矩形（选区 client rect）→ 页面归一化矩形（旋转已反解，取四角外接盒） */
function screenRectToPageRect(geometry: LayerGeometry, rect: DOMRect): NormalizedRect | null {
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
/* Margin geometry (page space <-> expanded canvas space)                     */
/* -------------------------------------------------------------------------- */

/** 四周留白比例（相对页面宽/高），`left` 即页面左边多出来的那一张纸。 */
interface CanvasBounds {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

interface Offset {
  dx: number;
  dy: number;
}

function resolveCanvasBounds(config: PdfMarginConfig | undefined): CanvasBounds {
  const source = config ?? NO_MARGIN;
  const ratio = (value: number | undefined): number =>
    clamp(Number.isFinite(value) ? (value as number) : 0, 0, MARGIN_MAX_RATIO);
  return {
    top: ratio(source.top),
    right: ratio(source.right),
    bottom: ratio(source.bottom),
    left: ratio(source.left),
  };
}

function hasMargin(bounds: CanvasBounds): boolean {
  return bounds.top > 0 || bounds.right > 0 || bounds.bottom > 0 || bounds.left > 0;
}

/** 画布内 0..1 比例 → 页面归一化坐标（可落在 `[0, 1]` 之外，即留白区）。 */
function canvasFractionToPage(
  u: number,
  v: number,
  bounds: CanvasBounds,
): { x: number; y: number } {
  return {
    x: u * (1 + bounds.left + bounds.right) - bounds.left,
    y: v * (1 + bounds.top + bounds.bottom) - bounds.top,
  };
}

/** 页面归一化矩形 → 画布内百分比（留白区元素靠它定位）。 */
function pageRectToCanvasPercent(
  rect: NormalizedRect,
  bounds: CanvasBounds,
): { left: string; top: string; width: string; height: string } {
  const totalWidth = 1 + bounds.left + bounds.right;
  const totalHeight = 1 + bounds.top + bounds.bottom;
  return {
    left: `${((rect.x + bounds.left) / totalWidth) * 100}%`,
    top: `${((rect.y + bounds.top) / totalHeight) * 100}%`,
    width: `${(Math.max(rect.width, 0) / totalWidth) * 100}%`,
    height: `${(Math.max(rect.height, 0) / totalHeight) * 100}%`,
  };
}

/** 页面归一化点 → 画布内百分比。 */
function pagePointToCanvasPercent(
  x: number,
  y: number,
  bounds: CanvasBounds,
): { left: string; top: string } {
  const totalWidth = 1 + bounds.left + bounds.right;
  const totalHeight = 1 + bounds.top + bounds.bottom;
  return {
    left: `${((x + bounds.left) / totalWidth) * 100}%`,
    top: `${((y + bounds.top) / totalHeight) * 100}%`,
  };
}

/**
 * 纸纹背景。线条用中性灰半透明，浅色纸与夜间底色上都读得出来，
 * 因此不必为暗色模式再写一套内联样式。
 */
const PAPER_LINE = 'rgba(100, 116, 139, 0.24)';

function paperPatternStyle(pattern: MarginPaperPattern): CSSProperties {
  switch (pattern) {
    case 'grid':
      return {
        backgroundImage: `linear-gradient(${PAPER_LINE} 1px, transparent 1px), linear-gradient(90deg, ${PAPER_LINE} 1px, transparent 1px)`,
        backgroundSize: '22px 22px',
      };
    case 'dots':
      return {
        backgroundImage: `radial-gradient(${PAPER_LINE} 1.1px, transparent 1.2px)`,
        backgroundSize: '18px 18px',
      };
    case 'ruled':
      return {
        backgroundImage: `linear-gradient(${PAPER_LINE} 1px, transparent 1px)`,
        backgroundSize: '100% 26px',
      };
    case 'blank':
    default:
      return {};
  }
}

/* -------------------------------------------------------------------------- */
/* StarNote hit-test helpers                                                  */
/* -------------------------------------------------------------------------- */

/**
 * 纯几何命中检测。
 *
 * 与 `src/services/starnoteService.ts` 的同名函数语义一致（那是一次并发改造里提到
 * 服务层的纯函数）。这里保留一份本地实现，避免本文件在服务尚未落地时产生导入竞态；
 * 服务就绪后把本段删掉、改成
 * `import { isShapeInRect, isPointNearStroke, isStrokeInRect } from '../services/starnoteService'`
 * 即可，全部调用点无需改动。
 */

function strokeBoundingRect(points: readonly InkPoint[]): NormalizedRect {
  if (points.length === 0) return { x: 0, y: 0, width: 0, height: 0 };
  let minX = points[0].x;
  let minY = points[0].y;
  let maxX = minX;
  let maxY = minY;
  for (const point of points) {
    if (point.x < minX) minX = point.x;
    if (point.x > maxX) maxX = point.x;
    if (point.y < minY) minY = point.y;
    if (point.y > maxY) maxY = point.y;
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/** 整条笔迹是否完整落在选框内（套索只吃「整笔选中」的笔画）。 */
function isStrokeInRect(stroke: InkStroke, rect: NormalizedRect): boolean {
  if (stroke.points.length === 0) return false;
  const bounds = strokeBoundingRect(stroke.points);
  return (
    bounds.x >= rect.x &&
    bounds.y >= rect.y &&
    bounds.x + bounds.width <= rect.x + rect.width &&
    bounds.y + bounds.height <= rect.y + rect.height
  );
}

/** 形状的外接盒是否完整落在选框内。 */
function isShapeInRect(shape: CanvasShape, rect: NormalizedRect): boolean {
  return (
    shape.rect.x >= rect.x &&
    shape.rect.y >= rect.y &&
    shape.rect.x + shape.rect.width <= rect.x + rect.width &&
    shape.rect.y + shape.rect.height <= rect.y + rect.height
  );
}

/** 点到线段的最短距离（归一化空间，调用方按页面尺寸挑一个统一容差）。 */
function distanceToSegment(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSquared = dx * dx + dy * dy;
  if (lengthSquared === 0) return Math.hypot(px - ax, py - ay);
  const t = clamp(((px - ax) * dx + (py - ay) * dy) / lengthSquared, 0, 1);
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/** 点是否贴近某条笔迹的任意一段（橡皮擦命中判定）。 */
function isPointNearStroke(
  stroke: InkStroke,
  x: number,
  y: number,
  tolerance: number,
): boolean {
  const points = stroke.points;
  if (points.length === 0) return false;
  if (points.length === 1) return Math.hypot(points[0].x - x, points[0].y - y) <= tolerance;

  // 先用外接盒挡掉绝大部分笔画，再逐段算距离
  const bounds = strokeBoundingRect(points);
  if (!containsPoint(bounds, x, y, tolerance)) return false;

  for (let index = 1; index < points.length; index += 1) {
    const previous = points[index - 1];
    const current = points[index];
    if (distanceToSegment(x, y, previous.x, previous.y, current.x, current.y) <= tolerance) {
      return true;
    }
  }
  return false;
}

/** 笔迹整体平移（套索移动的即时预览与提交共用）。 */
function translateInkStroke(stroke: InkStroke, dx: number, dy: number): InkStroke {
  return {
    ...stroke,
    points: stroke.points.map((point) => ({ x: point.x + dx, y: point.y + dy })),
  };
}

function translateShape(shape: CanvasShape, dx: number, dy: number): CanvasShape {
  return { ...shape, rect: { ...shape.rect, x: shape.rect.x + dx, y: shape.rect.y + dy } };
}

/** 图层可见性：没有 `layerId` 的元素永远可见（旧文档兼容）。 */
function isLayerVisible(map: Map<string, NoteLayer>, layerId: string | undefined): boolean {
  if (!layerId) return true;
  return map.get(layerId)?.visible ?? true;
}

/** 图层锁定：锁住的元素不吃橡皮擦、不进套索。 */
function isLayerLocked(map: Map<string, NoteLayer>, layerId: string | undefined): boolean {
  if (!layerId) return false;
  return map.get(layerId)?.locked ?? false;
}

/* -------------------------------------------------------------------------- */
/* Brush rendering                                                            */
/* -------------------------------------------------------------------------- */

interface BrushRender {
  strokeWidth: number;
  strokeOpacity: number;
  /** `undefined` 时输出实线 */
  dashArray?: string;
  blendMode?: CSSProperties['mixBlendMode'];
  linecap: 'round' | 'butt' | 'square';
}

/**
 * 画笔 → SVG 描边参数。
 *
 * - `fountain`  钢笔：略粗、圆头，视觉上最接近压感笔。
 * - `ballpoint` 圆珠笔：细、圆头，默认值。
 * - `dashed`    虚线：`6 4`（像素）。
 * - `dotted`    点线：`1.5 4`，配合圆头得到圆点串。
 * - `highlighter` 荧光笔：加宽 + 半透明 + `multiply`，压在文字上也不糊死字形。
 */
function resolveBrushRender(brush: BrushKind, width: number, opacity: number): BrushRender {
  switch (brush) {
    case 'fountain':
      return { strokeWidth: width * 1.3, strokeOpacity: opacity, linecap: 'round' };
    case 'dashed':
      return { strokeWidth: width, strokeOpacity: opacity, dashArray: '6 4', linecap: 'round' };
    case 'dotted':
      return {
        strokeWidth: width * 1.05,
        strokeOpacity: opacity,
        dashArray: '1.5 4',
        linecap: 'round',
      };
    case 'highlighter':
      return {
        strokeWidth: width * 3.2,
        strokeOpacity: opacity * 0.42,
        blendMode: 'multiply',
        linecap: 'round',
      };
    case 'ballpoint':
    default:
      return { strokeWidth: width * 0.85, strokeOpacity: opacity, linecap: 'round' };
  }
}

/* -------------------------------------------------------------------------- */
/* Study tape appearance                                                      */
/* -------------------------------------------------------------------------- */

interface TapeAppearance {
  /** 未揭开：完全不透明的遮蔽胶带；已揭开：细虚线框，答案透出来。 */
  className: string;
  style: CSSProperties;
}

function tapeAppearance(style: StudyTapeStyle, revealed: boolean): TapeAppearance {
  const base = 'rounded-[2px]';
  if (revealed) {
    const outline: Record<StudyTapeStyle, string> = {
      'grid-blue': 'border-sky-500/70 bg-sky-400/10',
      'warm-yellow': 'border-amber-500/70 bg-amber-300/10',
      'sage-green': 'border-emerald-600/70 bg-emerald-300/10',
      'slate-mask': 'border-slate-500/70 bg-slate-400/10',
    };
    return { className: `${base} border border-dashed ${outline[style]}`, style: {} };
  }

  switch (style) {
    case 'grid-blue':
      return {
        className: base,
        style: {
          backgroundColor: '#dbeafe',
          backgroundImage:
            'linear-gradient(rgba(59,130,246,0.30) 1px, transparent 1px), linear-gradient(90deg, rgba(59,130,246,0.30) 1px, transparent 1px)',
          backgroundSize: '10px 10px',
        },
      };
    case 'sage-green':
      return {
        className: base,
        style: {
          backgroundColor: '#cfe6cf',
          backgroundImage:
            'repeating-linear-gradient(45deg, rgba(255,255,255,0.45) 0 5px, transparent 5px 10px)',
        },
      };
    case 'slate-mask':
      return {
        className: base,
        style: { backgroundColor: '#64748b' },
      };
    case 'warm-yellow':
    default:
      return {
        className: base,
        style: {
          backgroundColor: '#fde68a',
          backgroundImage:
            'repeating-linear-gradient(45deg, rgba(255,255,255,0.40) 0 6px, transparent 6px 12px)',
        },
      };
  }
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
  widthPx: number,
  fontPx: number,
): number {
  if (!text.trim()) return 1;
  const cardWidthPx = widthNorm * (widthPx > 0 ? widthPx : CARD_FALLBACK_WIDTH_PX * 2);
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
/* Gesture / selection models                                                 */
/* -------------------------------------------------------------------------- */

/** 套索命中结果。 */
interface LassoSelection {
  rect: NormalizedRect;
  strokeIds: string[];
  shapeIds: string[];
}

/** 激光笔采样点（带时间戳，用于逐帧淡出）。 */
interface LaserPoint {
  x: number;
  y: number;
  /** `performance.now()` 采样时刻 */
  t: number;
}

/** 形状草稿。 */
interface ShapeDraft {
  kind: ShapeKind;
  rect: NormalizedRect;
  color: string;
  width: number;
}

/** 当前活跃手势的判别联合 —— 比一堆并列 ref 更难写出非法状态。 */
type GestureState =
  | { kind: 'rect'; pointerId: number; startX: number; startY: number }
  | { kind: 'ink'; pointerId: number; points: InkPoint[] }
  | { kind: 'erase'; pointerId: number; erased: Set<string> }
  | { kind: 'lasso-move'; pointerId: number; startX: number; startY: number };

const ZERO_OFFSET: Offset = { dx: 0, dy: 0 };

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
    marginConfig,
    layers,
    activeLayerId,
    activeBrush,
    activePenColor,
    activePenWidth,
    activePenOpacity,
    onDeleteInkStroke,
    onBatchUpdateInkStrokes,
    studyTapes,
    activeTapeStyle,
    onAddStudyTape,
    onToggleTapeReveal,
    onDeleteStudyTape,
    shapes,
    activeShapeKind,
    onAddShape,
    onDeleteShape,
    onBatchUpdateShapes,
    textBoxes,
    onAddTextBox,
    onUpdateTextBox,
    onDeleteTextBox,
    stickers,
    activeSticker,
    onAddSticker,
    onMoveSticker,
    onDeleteSticker,
    laserDurationMs,
  } = props;

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textLayerRef = useRef<HTMLDivElement | null>(null);
  /** 交互面：PDF 页面 + 留白。所有指针坐标都以它为基准反解。 */
  const surfaceRef = useRef<HTMLDivElement | null>(null);

  const renderTokenRef = useRef(0);
  const hoverFrameRef = useRef(0);
  const hasActiveSelectionRef = useRef(false);
  /** 当前进行中的手势（框选 / 手写 / 擦除 / 套索移动）。 */
  const gestureRef = useRef<GestureState | null>(null);
  /** 贴纸拖动锚点（起点 + 原始位置）。 */
  const stickerDragRef = useRef<{
    pointerId: number;
    id: string;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  } | null>(null);
  /** 激光笔采样点（带时间戳），rAF 只读它、状态只用于渲染。 */
  const laserPointsRef = useRef<LaserPoint[]>([]);
  const laserFrameRef = useRef(0);
  const laserRunningRef = useRef(false);

  const [pageSize, setPageSize] = useState<{ width: number; height: number } | null>(null);
  const [textItems, setTextItems] = useState<RawTextItem[]>([]);
  const [textLayerError, setTextLayerError] = useState<string | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [hoveredParagraphId, setHoveredParagraphId] = useState<string | null>(null);
  const [draftRect, setDraftRect] = useState<NormalizedRect | null>(null);
  /** 手写中的实时预览点序列（与手势 ref 同步，用于渲染） */
  const [draftStroke, setDraftStroke] = useState<InkPoint[] | null>(null);
  /** 阅读尺高亮带中心，容器内百分比 0–100 */
  const [rulerY, setRulerY] = useState(50);
  /** 套索选区（拖动结束后确定，含命中的笔迹与形状 id）。 */
  const [lassoSelection, setLassoSelection] = useState<LassoSelection | null>(null);
  /** 套索移动的即时位移，松手才提交。 */
  const [lassoOffset, setLassoOffset] = useState<Offset>(ZERO_OFFSET);
  /** 正在编辑的文本框 id 与草稿文本。 */
  const [editingTextBoxId, setEditingTextBoxId] = useState<string | null>(null);
  const [textBoxDraft, setTextBoxDraft] = useState('');
  /** 贴纸拖动中的即时位移。 */
  const [stickerDrag, setStickerDrag] = useState<{ id: string; offset: Offset } | null>(null);
  /** 激光笔当前存活的采样点。 */
  const [laserTrail, setLaserTrail] = useState<LaserPoint[] | null>(null);

  const isInkTool = activeTool === 'ink';
  const isClipTool = activeTool === 'clip';
  const isEraserTool = activeTool === 'eraser';
  const isLassoTool = activeTool === 'lasso';
  const isTapeTool = activeTool === 'tape';
  const isShapeTool = activeTool === 'shape';
  const isTextBoxTool = activeTool === 'textbox';
  const isStickerTool = activeTool === 'sticker';
  const isLaserTool = activeTool === 'laser';
  const isDrawTool = activeTool === 'area' || activeTool === 'note' || isClipTool;
  const isTextTool =
    activeTool === 'select' || activeTool === 'highlight' || activeTool === 'underline';
  /**
   * 需要独占整张纸面的手势层：这些工具下所有指针事件都由画布接管，
   * 贴在纸上的胶带 / 文本框 / 贴纸一律不接收点击（透明闸门在 50 层）。
   */
  const isGestureTool =
    isDrawTool || isInkTool || isEraserTool || isLassoTool || isTapeTool || isShapeTool;
  /** 独占纸面（含激光笔）的工具：不要在它们上面做段落悬停高亮。 */
  const isSurfaceTool = isGestureTool || isLaserTool;
  /**
   * 纸面浮层（胶带 / 文本框 / 贴纸）可交互的工具集合：
   * 选词类与「放置类」工具里浮层自己吃点击；绘图类工具里放行给画布。
   */
  const isOverlayInteractive = isTextTool || isTextBoxTool || isStickerTool;
  const rulerActive = Boolean(readingRulerActive);

  const pageInkStrokes = inkStrokes ?? [];
  const pageShapes = shapes ?? [];
  const pageTapes = studyTapes ?? [];
  const pageTextBoxes = textBoxes ?? [];
  const pageStickers = stickers ?? [];

  /* --------------------------- StarNote settings --------------------------- */

  const brush = activeBrush ?? DEFAULT_BRUSH;
  const penColor = activePenColor ?? COLOR_HEX[activeColor];
  const penWidth =
    typeof activePenWidth === 'number' && Number.isFinite(activePenWidth) && activePenWidth > 0
      ? activePenWidth
      : INK_WIDTH;
  const penOpacity =
    typeof activePenOpacity === 'number' && Number.isFinite(activePenOpacity)
      ? clamp(activePenOpacity, 0.02, 1)
      : INK_OPACITY;
  const shapeKind = activeShapeKind ?? DEFAULT_SHAPE_KIND;
  const tapeStyle = activeTapeStyle ?? DEFAULT_TAPE_STYLE;
  const laserDuration =
    typeof laserDurationMs === 'number' && Number.isFinite(laserDurationMs) && laserDurationMs > 0
      ? laserDurationMs
      : DEFAULT_LASER_DURATION;

  const canvasBounds = useMemo(() => resolveCanvasBounds(marginConfig), [marginConfig]);
  const marginActive = hasMargin(canvasBounds);
  const paperPattern = marginConfig?.pattern ?? 'blank';

  /** 图层索引：id → 图层。没有图层时不隐藏、不锁定任何元素。 */
  const layerMap = useMemo(() => {
    const map = new Map<string, NoteLayer>();
    for (const layer of layers ?? []) map.set(layer.id, layer);
    return map;
  }, [layers]);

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
        canvas.style.width = staging.style.width || `${Math.floor(result.viewport.width)}px`;
        canvas.style.height = staging.style.height || `${Math.floor(result.viewport.height)}px`;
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

    const geometry = measureLayerGeometry(layer, pageRotation);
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

  /* --------------------------- layer-aware lists --------------------------- */

  /** 可见笔迹（隐藏图层不参与渲染）。 */
  const visibleInkStrokes = useMemo(
    () => pageInkStrokes.filter((stroke) => isLayerVisible(layerMap, stroke.layerId)),
    [pageInkStrokes, layerMap],
  );
  /** 可编辑笔迹（隐藏 + 锁定都排除，橡皮擦与套索只吃这一份）。 */
  const editableInkStrokes = useMemo(
    () => visibleInkStrokes.filter((stroke) => !isLayerLocked(layerMap, stroke.layerId)),
    [visibleInkStrokes, layerMap],
  );
  const visibleShapes = useMemo(
    () => pageShapes.filter((shape) => isLayerVisible(layerMap, shape.layerId)),
    [pageShapes, layerMap],
  );
  const editableShapes = useMemo(
    () => visibleShapes.filter((shape) => !isLayerLocked(layerMap, shape.layerId)),
    [visibleShapes, layerMap],
  );

  /** 套索位移的即时预览：选中的元素临时平移，松手才写回。 */
  const displayInkStrokes = useMemo(() => {
    if (!lassoSelection || (lassoOffset.dx === 0 && lassoOffset.dy === 0)) return visibleInkStrokes;
    const selected = new Set(lassoSelection.strokeIds);
    return visibleInkStrokes.map((stroke) =>
      selected.has(stroke.id)
        ? translateInkStroke(stroke, lassoOffset.dx, lassoOffset.dy)
        : stroke,
    );
  }, [visibleInkStrokes, lassoSelection, lassoOffset]);

  const displayShapes = useMemo(() => {
    if (!lassoSelection || (lassoOffset.dx === 0 && lassoOffset.dy === 0)) return visibleShapes;
    const selected = new Set(lassoSelection.shapeIds);
    return visibleShapes.map((shape) =>
      selected.has(shape.id) ? translateShape(shape, lassoOffset.dx, lassoOffset.dy) : shape,
    );
  }, [visibleShapes, lassoSelection, lassoOffset]);

  const visibleTapes = useMemo(
    () => pageTapes.filter((tape) => isLayerVisible(layerMap, tape.layerId)),
    [pageTapes, layerMap],
  );
  const visibleTextBoxes = useMemo(
    () => pageTextBoxes.filter((box) => isLayerVisible(layerMap, box.layerId)),
    [pageTextBoxes, layerMap],
  );
  const visibleStickers = useMemo(
    () => pageStickers.filter((sticker) => isLayerVisible(layerMap, sticker.layerId)),
    [pageStickers, layerMap],
  );

  /* --------------------------- click / hover hits -------------------------- */

  /**
   * 屏幕坐标 → 页面归一化坐标。
   *
   * 以整张「画布」（页面 + 留白）为基准测量，再按边距比例换算回页面坐标：
   * 无留白时 `canvasFractionToPage` 就是恒等映射，行为与改造前完全一致；
   * 有留白时坐标可以落在 `[0, 1]` 之外，墨迹 / 形状就能画到纸边外面去。
   */
  const pointFromEvent = (
    clientX: number,
    clientY: number,
  ): { x: number; y: number } | null => {
    const layer = surfaceRef.current ?? textLayerRef.current;
    if (!layer) return null;
    const geometry = measureLayerGeometry(layer, pageRotation);
    if (!geometry) return null;
    const { u, v } = screenToLayerFraction(geometry, clientX, clientY);
    return canvasFractionToPage(clamp01(u), clamp01(v), canvasBounds);
  };

  /** 屏幕像素 → 归一化容差（取宽高较小的一边，避免细长页面容差失真）。 */
  const pixelTolerance = (px: number): number => {
    const basis = Math.min(pageSize?.width ?? 0, pageSize?.height ?? 0);
    return basis > 0 ? px / basis : 0.01;
  };

  const handleClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed && selection.rangeCount > 0) {
        // A drag-select just finished: the selection owns this gesture.
        return;
      }

      const layer = textLayerRef.current;
      if (!layer) return;
      const geometry = measureLayerGeometry(layer, pageRotation);
      if (!geometry) return;
      const point = screenToPagePoint(geometry, event.clientX, event.clientY);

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
    [annotations, onSelectAnnotation, onSelectParagraph, paragraphs, pageRotation],
  );

  const handleDoubleClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      const layer = textLayerRef.current;
      if (!layer) return;
      const geometry = measureLayerGeometry(layer, pageRotation);
      if (!geometry) return;
      const point = screenToPagePoint(geometry, event.clientX, event.clientY);
      const paragraph = findParagraphAtPoint(paragraphs, point.x, point.y);
      if (paragraph) onTranslateParagraph(paragraph);
    },
    [onTranslateParagraph, paragraphs, pageRotation],
  );

  useEffect(() => {
    return () => {
      if (hoverFrameRef.current) cancelAnimationFrame(hoverFrameRef.current);
      if (laserFrameRef.current) cancelAnimationFrame(laserFrameRef.current);
    };
  }, []);

  /**
   * 阅读尺：把指针位置换算成页面内 Y 百分比 0–100。
   * 走的是和墨迹/标注同一套旋转反解，因此 90°/270° 旋转页面下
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

  /* -------------------------------- laser -------------------------------- */

  /**
   * 激光笔：每个采样点带 `performance.now()` 时间戳，rAF 逐帧丢掉过期点。
   * 轨迹只是瞬时 SVG，不进入任何持久化结构 —— 「零永久墨迹」是结构保证而非约定。
   */
  const startLaserLoop = () => {
    if (laserRunningRef.current) return;
    laserRunningRef.current = true;
    const tick = () => {
      const now = performance.now();
      const alive = laserPointsRef.current.filter((point) => now - point.t < laserDuration);
      laserPointsRef.current = alive;
      setLaserTrail(alive.length > 0 ? alive : null);
      if (alive.length > 0) {
        laserFrameRef.current = requestAnimationFrame(tick);
      } else {
        laserFrameRef.current = 0;
        laserRunningRef.current = false;
      }
    };
    laserFrameRef.current = requestAnimationFrame(tick);
  };

  const pushLaserPoint = (x: number, y: number) => {
    const points = laserPointsRef.current;
    const last = points[points.length - 1];
    if (last && Math.abs(last.x - x) < INK_SAMPLE_EPSILON && Math.abs(last.y - y) < INK_SAMPLE_EPSILON) {
      // 同一点只刷新时间戳，避免静止时堆出上千个重合点
      points[points.length - 1] = { x, y, t: performance.now() };
      startLaserLoop();
      return;
    }
    points.push({ x, y, t: performance.now() });
    // 长时间移动也只保留最近 600 个样本
    if (points.length > 600) points.splice(0, points.length - 600);
    startLaserLoop();
  };

  useEffect(() => {
    if (isLaserTool) return;
    if (laserFrameRef.current) cancelAnimationFrame(laserFrameRef.current);
    laserFrameRef.current = 0;
    laserRunningRef.current = false;
    laserPointsRef.current = [];
    setLaserTrail(null);
  }, [isLaserTool]);

  /* ------------------------------ lasso actions ---------------------------- */

  const clearLasso = useCallback(() => {
    setLassoSelection(null);
    setLassoOffset(ZERO_OFFSET);
  }, []);

  /** 拖出选框后判定命中：整笔 / 整个形状落在框内才算选中。 */
  const commitLassoSelection = (rect: NormalizedRect) => {
    const strokeIds = editableInkStrokes
      .filter((stroke) => isStrokeInRect(stroke, rect))
      .map((stroke) => stroke.id);
    const shapeIds = editableShapes.filter((shape) => isShapeInRect(shape, rect)).map((shape) => shape.id);

    if (strokeIds.length === 0 && shapeIds.length === 0) {
      clearLasso();
      return;
    }
    setLassoSelection({ rect, strokeIds, shapeIds });
    setLassoOffset(ZERO_OFFSET);
  };

  const recolorLassoSelection = (hex: string) => {
    if (!lassoSelection) return;
    const strokeIds = new Set(lassoSelection.strokeIds);
    const shapeIds = new Set(lassoSelection.shapeIds);

    const strokeUpdates = editableInkStrokes
      .filter((stroke) => strokeIds.has(stroke.id))
      .map((stroke) => ({ ...stroke, color: hex }));
    if (strokeUpdates.length > 0) onBatchUpdateInkStrokes?.(strokeUpdates);

    const shapeUpdates = editableShapes
      .filter((shape) => shapeIds.has(shape.id))
      .map((shape) => ({ ...shape, color: hex }));
    if (shapeUpdates.length > 0) onBatchUpdateShapes?.(shapeUpdates);
  };

  const deleteLassoSelection = () => {
    if (!lassoSelection) return;
    for (const id of lassoSelection.strokeIds) onDeleteInkStroke?.(id);
    for (const id of lassoSelection.shapeIds) onDeleteShape?.(id);
    clearLasso();
  };

  /* ------------------------------ eraser ---------------------------------- */

  /** 橡皮擦：笔迹按「点到线段距离」判定，形状按外接盒判定；同一手势内不重复回调。 */
  const eraseAt = (x: number, y: number, erased: Set<string>) => {
    const tolerance = pixelTolerance(ERASE_RADIUS_PX);

    for (const stroke of editableInkStrokes) {
      if (erased.has(stroke.id)) continue;
      if (!isPointNearStroke(stroke, x, y, tolerance)) continue;
      erased.add(stroke.id);
      onDeleteInkStroke?.(stroke.id);
    }

    const probe: NormalizedRect = {
      x: x - tolerance,
      y: y - tolerance,
      width: tolerance * 2,
      height: tolerance * 2,
    };
    for (const shape of editableShapes) {
      if (erased.has(shape.id)) continue;
      // 形状是空心的：既算「擦到外框/描边」，也算「按在框内空白处」
      if (!isShapeInRect(shape, probe) && !containsPoint(shape.rect, x, y, tolerance)) continue;
      erased.add(shape.id);
      onDeleteShape?.(shape.id);
    }
  };

  /* ------------------------------- gestures -------------------------------- */

  const releaseCapture = (event: ReactPointerEvent<HTMLDivElement>, pointerId: number) => {
    if (event.currentTarget.hasPointerCapture(pointerId)) {
      event.currentTarget.releasePointerCapture(pointerId);
    }
  };

  const beginInkStroke = (event: ReactPointerEvent<HTMLDivElement>, point: InkPoint) => {
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    gestureRef.current = { kind: 'ink', pointerId: event.pointerId, points: [point] };
    setDraftStroke([point]);
  };

  const appendInkPoint = (point: InkPoint) => {
    const gesture = gestureRef.current;
    if (!gesture || gesture.kind !== 'ink') return;
    const last = gesture.points[gesture.points.length - 1];
    if (
      last &&
      Math.abs(last.x - point.x) < INK_SAMPLE_EPSILON &&
      Math.abs(last.y - point.y) < INK_SAMPLE_EPSILON
    ) {
      return;
    }
    gesture.points.push(point);
    setDraftStroke([...gesture.points]);
  };

  const commitInkStroke = () => {
    const gesture = gestureRef.current;
    setDraftStroke(null);
    if (!gesture || gesture.kind !== 'ink') return;
    if (gesture.points.length < MIN_INK_POINTS) return;
    onAddInkStroke?.({
      color: penColor,
      width: penWidth,
      opacity: penOpacity,
      points: gesture.points,
      brush,
    });
  };

  /** 找到指针命中的胶带（只查可见且未锁定的胶带）。 */
  const findTapeAt = (x: number, y: number): StudyTape | null => {
    for (let index = pageTapes.length - 1; index >= 0; index -= 1) {
      const tape = pageTapes[index];
      if (!isLayerVisible(layerMap, tape.layerId)) continue;
      if (isLayerLocked(layerMap, tape.layerId)) continue;
      if (containsPoint(tape.rect, x, y)) return tape;
    }
    return null;
  };

  /** 找到指针命中的贴纸（按屏幕距离判定，只用可见未锁定的）。 */
  const findStickerAt = (x: number, y: number): CanvasSticker | null => {
    const width = pageSize?.width ?? 0;
    const height = pageSize?.height ?? 0;
    if (width <= 0 || height <= 0) return null;
    for (let index = pageStickers.length - 1; index >= 0; index -= 1) {
      const sticker = pageStickers[index];
      if (!isLayerVisible(layerMap, sticker.layerId)) continue;
      if (isLayerLocked(layerMap, sticker.layerId)) continue;
      const dx = (x - sticker.x) * width;
      const dy = (y - sticker.y) * height;
      if (Math.hypot(dx, dy) <= STICKER_HIT_RADIUS_PX) return sticker;
    }
    return null;
  };

  const handleSurfacePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!isSurfaceTool && !isTextBoxTool) return;
    // 鼠标只认主键；触控 / 笔没有「主键」概念，直接放行
    if (event.pointerType === 'mouse' && event.button !== 0) return;

    const point = pointFromEvent(event.clientX, event.clientY);
    if (!point) return;

    if (isLaserTool) {
      pushLaserPoint(point.x, point.y);
      return;
    }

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

    if (isTextBoxTool) {
      // 点纸面插入新文本框；点到已有文本框时浮层自己接管（stopPropagation）
      onAddTextBox?.(point.x, point.y);
      return;
    }

    if (isStickerTool) {
      const hit = findStickerAt(point.x, point.y);
      if (hit) {
        event.currentTarget.setPointerCapture(event.pointerId);
        stickerDragRef.current = {
          pointerId: event.pointerId,
          id: hit.id,
          startX: point.x,
          startY: point.y,
          originX: hit.x,
          originY: hit.y,
        };
        setStickerDrag({ id: hit.id, offset: ZERO_OFFSET });
        return;
      }
      if (activeSticker) onAddSticker?.(point.x, point.y);
      return;
    }

    if (isEraserTool) {
      event.currentTarget.setPointerCapture(event.pointerId);
      const erased = new Set<string>();
      gestureRef.current = { kind: 'erase', pointerId: event.pointerId, erased };
      eraseAt(point.x, point.y, erased);
      return;
    }

    if (isInkTool) {
      beginInkStroke(event, point);
      return;
    }

    if (isTapeTool) {
      // 先判点击已有胶带：点一下 = 揭开 / 盖回，不新建
      const tapeHit = findTapeAt(point.x, point.y);
      if (tapeHit) {
        onToggleTapeReveal?.(tapeHit.id);
        return;
      }
    }

    if (isLassoTool && lassoSelection && containsPoint(lassoSelection.rect, point.x, point.y)) {
      // 在选区内按下 = 拖动整个选区
      event.currentTarget.setPointerCapture(event.pointerId);
      gestureRef.current = {
        kind: 'lasso-move',
        pointerId: event.pointerId,
        startX: point.x,
        startY: point.y,
      };
      setLassoOffset(ZERO_OFFSET);
      return;
    }

    if (isDrawTool || isLassoTool || isTapeTool || isShapeTool) {
      event.currentTarget.setPointerCapture(event.pointerId);
      gestureRef.current = {
        kind: 'rect',
        pointerId: event.pointerId,
        startX: point.x,
        startY: point.y,
      };
      setDraftRect({ x: point.x, y: point.y, width: 0, height: 0 });
    }
  };

  const handleSurfacePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const point = pointFromEvent(event.clientX, event.clientY);

    if (rulerActive && point) trackRuler(point.y);

    if (isLaserTool) {
      if (point) pushLaserPoint(point.x, point.y);
      return;
    }

    const stickerDragState = stickerDragRef.current;
    if (stickerDragState) {
      if (!point) return;
      setStickerDrag({
        id: stickerDragState.id,
        offset: {
          dx: point.x - stickerDragState.startX,
          dy: point.y - stickerDragState.startY,
        },
      });
      return;
    }

    const gesture = gestureRef.current;
    if (gesture) {
      if (!point) return;
      if (gesture.kind === 'ink') {
        appendInkPoint(point);
        return;
      }
      if (gesture.kind === 'erase') {
        eraseAt(point.x, point.y, gesture.erased);
        return;
      }
      if (gesture.kind === 'lasso-move') {
        setLassoOffset({ dx: point.x - gesture.startX, dy: point.y - gesture.startY });
        return;
      }
      setDraftRect(
        normalizeCanvasRect({
          startX: gesture.startX,
          startY: gesture.startY,
          endX: point.x,
          endY: point.y,
        }),
      );
      return;
    }

    if (isSurfaceTool) return;
    if (!point || hoverFrameRef.current) return;

    const { x, y } = point;
    hoverFrameRef.current = requestAnimationFrame(() => {
      hoverFrameRef.current = 0;
      const hit = findParagraphAtPoint(paragraphs, x, y);
      setHoveredParagraphId(hit ? hit.id : null);
    });
  };

  const handleSurfacePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const point = pointFromEvent(event.clientX, event.clientY);

    const stickerDragState = stickerDragRef.current;
    if (stickerDragState) {
      releaseCapture(event, stickerDragState.pointerId);
      stickerDragRef.current = null;
      const offset = stickerDrag && stickerDrag.id === stickerDragState.id
        ? stickerDrag.offset
        : ZERO_OFFSET;
      setStickerDrag(null);
      if (offset.dx !== 0 || offset.dy !== 0) {
        const current = pageStickers.find((sticker) => sticker.id === stickerDragState.id);
        const baseX = current ? current.x : stickerDragState.originX;
        const baseY = current ? current.y : stickerDragState.originY;
        onMoveSticker?.(stickerDragState.id, baseX + offset.dx, baseY + offset.dy);
      }
      return;
    }

    const gesture = gestureRef.current;
    if (!gesture) return;

    releaseCapture(event, gesture.pointerId);
    gestureRef.current = null;

    if (gesture.kind === 'ink') {
      commitInkStroke();
      return;
    }
    if (gesture.kind === 'erase') return;

    if (gesture.kind === 'lasso-move') {
      const offset = lassoOffset;
      setLassoOffset(ZERO_OFFSET);
      if (!lassoSelection || (offset.dx === 0 && offset.dy === 0)) return;

      const strokeIds = new Set(lassoSelection.strokeIds);
      const shapeIds = new Set(lassoSelection.shapeIds);
      const strokeUpdates = editableInkStrokes
        .filter((stroke) => strokeIds.has(stroke.id))
        .map((stroke) => translateInkStroke(stroke, offset.dx, offset.dy));
      const shapeUpdates = editableShapes
        .filter((shape) => shapeIds.has(shape.id))
        .map((shape) => translateShape(shape, offset.dx, offset.dy));

      if (strokeUpdates.length > 0) onBatchUpdateInkStrokes?.(strokeUpdates);
      if (shapeUpdates.length > 0) onBatchUpdateShapes?.(shapeUpdates);

      setLassoSelection((previous) =>
        previous
          ? {
              ...previous,
              rect: {
                ...previous.rect,
                x: previous.rect.x + offset.dx,
                y: previous.rect.y + offset.dy,
              },
            }
          : previous,
      );
      return;
    }

    // 框选手势：按工具分派
    const rect = draftRect;
    setDraftRect(null);
    if (!rect || !point) return;

    if (isClipTool) {
      if (rect.width < MIN_DRAG_SIZE || rect.height < MIN_DRAG_SIZE) return;
      // 截图裁剪读的是已渲染位图的像素，rect 仍是归一化页面空间，
      // 因此旋转 / 缩放都不需要在裁剪前做额外换算。
      const canvas = canvasRef.current;
      if (!canvas) return;
      const dataUrl = cropCanvasRegionToDataUrl(canvas, rect);
      if (!dataUrl) return;
      onCreateImageClip?.(rect, dataUrl);
      return;
    }

    if (isTapeTool) {
      if (rect.width < MIN_TAPE_SIZE || rect.height < MIN_TAPE_SIZE) return;
      onAddStudyTape?.(rect);
      return;
    }

    if (isShapeTool) {
      if (rect.width < MIN_SHAPE_SIZE || rect.height < MIN_SHAPE_SIZE) return;
      onAddShape?.(rect, shapeKind);
      return;
    }

    if (isLassoTool) {
      commitLassoSelection(rect);
      return;
    }

    if (rect.width < MIN_DRAG_SIZE || rect.height < MIN_DRAG_SIZE) return;
    onCreateAreaAnnotation(rect, 'area');
  };

  const handleSurfacePointerCancel = (event: ReactPointerEvent<HTMLDivElement>) => {
    const stickerDragState = stickerDragRef.current;
    if (stickerDragState) {
      releaseCapture(event, stickerDragState.pointerId);
      stickerDragRef.current = null;
      setStickerDrag(null);
      return;
    }
    const gesture = gestureRef.current;
    if (!gesture) return;
    releaseCapture(event, gesture.pointerId);
    gestureRef.current = null;
    setDraftRect(null);
    setDraftStroke(null);
    setLassoOffset(ZERO_OFFSET);
  };

  const handlePointerLeave = useCallback(() => {
    setHoveredParagraphId(null);
  }, []);

  /* --------------------------- tool-change resets -------------------------- */

  useEffect(() => {
    if (isGestureTool) return;
    gestureRef.current = null;
    setDraftRect(null);
  }, [isGestureTool]);

  useEffect(() => {
    if (isInkTool) return;
    setDraftStroke(null);
  }, [isInkTool]);

  useEffect(() => {
    if (isLassoTool) return;
    clearLasso();
  }, [isLassoTool, clearLasso]);

  useEffect(() => {
    if (isTextBoxTool || isTextTool) return;
    setEditingTextBoxId(null);
    setTextBoxDraft('');
  }, [isTextBoxTool, isTextTool]);

  /* ------------------------------ text boxes ------------------------------- */

  const beginTextBoxEdit = (box: CanvasTextBox) => {
    setEditingTextBoxId(box.id);
    setTextBoxDraft(box.text);
  };

  const commitTextBoxEdit = (id: string) => {
    if (editingTextBoxId !== id) return;
    onUpdateTextBox?.(id, { text: textBoxDraft.trim() });
    setEditingTextBoxId(null);
    setTextBoxDraft('');
  };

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

  /** 页面 + 留白的整张纸尺寸 */
  const surfaceWidth = canvasWidth * (1 + canvasBounds.left + canvasBounds.right);
  const surfaceHeight = canvasHeight * (1 + canvasBounds.top + canvasBounds.bottom);

  /** 旋转后整张纸的外接盒：90°/270° 时宽高互换，外层占位不塌陷也不跳动 */
  const frameWidth = quarterTurn ? surfaceHeight : surfaceWidth;
  const frameHeight = quarterTurn ? surfaceWidth : surfaceHeight;

  /** 整张纸绕自身中心旋转：中心点不变，因此外接盒居中即可精确贴合 */
  const surfaceStyle: CSSProperties | undefined = pageSize
    ? {
        width: surfaceWidth,
        height: surfaceHeight,
        transform: `translate(-50%, -50%) rotate(${pageRotation}deg)`,
      }
    : undefined;

  /** 页面盒在纸面上的位置（百分比，随留白比例变化；零留白时就是 inset-0） */
  const totalWidthRatio = 1 + canvasBounds.left + canvasBounds.right;
  const totalHeightRatio = 1 + canvasBounds.top + canvasBounds.bottom;
  const pageBoxStyle: CSSProperties = {
    left: `${((canvasBounds.left / totalWidthRatio) * 100).toFixed(4)}%`,
    top: `${((canvasBounds.top / totalHeightRatio) * 100).toFixed(4)}%`,
    width: `${((1 / totalWidthRatio) * 100).toFixed(4)}%`,
    height: `${((1 / totalHeightRatio) * 100).toFixed(4)}%`,
  };

  /**
   * 内联译文的最终几何。锚在每段原文正下方，同列依次向下错开；
   * 页面尺寸参与高度估算，因此缩放后推挤量依然贴合真实像素。
   */
  const inlineTranslationLayouts = useMemo(
    () => buildInlineTranslationLayouts(visibleTranslations, canvasWidth, canvasHeight),
    [canvasWidth, canvasHeight, visibleTranslations],
  );

  /** 手写预览的画笔参数（与提交时共用同一套换算） */
  const draftBrush = resolveBrushRender(brush, penWidth, penOpacity);

  /** 形状草稿：拖动中直接显示最终会提交的几何。 */
  const shapeDraft: ShapeDraft | null =
    isShapeTool && draftRect
      ? { kind: shapeKind, rect: draftRect, color: penColor, width: Math.max(1.5, penWidth) }
      : null;

  /** 胶带草稿：用当前胶带样式预览，松手才落库。 */
  const tapeDraftAppearance = isTapeTool && draftRect ? tapeAppearance(tapeStyle, false) : null;

  /** 套索选框（跟随移动位移一起平移） */
  const lassoRect: NormalizedRect | null = lassoSelection
    ? {
        ...lassoSelection.rect,
        x: lassoSelection.rect.x + lassoOffset.dx,
        y: lassoSelection.rect.y + lassoOffset.dy,
      }
    : null;

  const cursorClass = (() => {
    if (isInkTool || isShapeTool || isTapeTool || isLassoTool) return 'cursor-crosshair';
    if (isEraserTool) return 'cursor-cell';
    if (isLaserTool) return 'cursor-crosshair';
    if (isTextBoxTool) return 'cursor-text';
    if (isStickerTool) return 'cursor-copy';
    if (isClipTool) return 'cursor-copy';
    if (activeTool === 'area') return 'cursor-crosshair';
    return '';
  })();

  const activeLayer = activeLayerId ? layerMap.get(activeLayerId) : undefined;
  const tapeCount = visibleTapes.length;

  return (
    <div className="flex w-full justify-center">
      <div className="relative">
        <div
          className="relative"
          style={pageSize ? { width: frameWidth, height: frameHeight } : undefined}
        >
          {/* 交互面 = 页面 + 留白；旋转、指针反解、留白换算都以它为基准 */}
          <div
            ref={surfaceRef}
            data-active-layer={activeLayerId}
            data-paper-pattern={marginActive ? paperPattern : undefined}
            className={[
              pageSize ? 'absolute left-1/2 top-1/2' : 'relative min-h-[320px] min-w-[240px]',
              marginActive ? 'bg-[#fbf9f4] dark:bg-slate-900' : '',
              cursorClass,
            ].join(' ')}
            style={surfaceStyle}
            onPointerMove={handleSurfacePointerMove}
            onPointerDown={handleSurfacePointerDown}
            onPointerUp={handleSurfacePointerUp}
            onPointerCancel={handleSurfacePointerCancel}
            onPointerLeave={handlePointerLeave}
          >
            {/* 0 — 纸纹留白（仅扩边时绘制） */}
            {marginActive ? (
              <div
                className="pointer-events-none absolute inset-0 rounded-[10px]"
                style={paperPatternStyle(paperPattern)}
                aria-hidden="true"
              />
            ) : null}

            {/* 10 — PDF 页面盒（位图 + 页内所有图层，保持原有百分号语义） */}
            <div
              className={[
                'absolute overflow-hidden rounded-md shadow-[0_1px_2px_rgba(15,23,42,0.10),0_12px_28px_-12px_rgba(15,23,42,0.35)] ring-1 ring-slate-900/10 dark:ring-slate-100/10',
                filterBackdropClass,
              ].join(' ')}
              style={pageBoxStyle}
            >
              <canvas
                ref={canvasRef}
                className="absolute inset-0 block h-full w-full"
                style={filterCss === 'none' ? undefined : { filter: filterCss }}
              />

              {!pageSize && !renderError ? (
                <div className="absolute inset-0 flex animate-pulse items-center justify-center bg-slate-100 dark:bg-slate-800">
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
                style={{ touchAction: isSurfaceTool ? 'none' : 'auto' }}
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
            </div>

            {/* 34 — freehand ink: committed strokes + the live draft */}
            {pageSize ? (
              <InkLayer
                strokes={displayInkStrokes}
                draft={draftStroke}
                draftBrush={draftBrush}
                draftColor={penColor}
                bounds={canvasBounds}
                pageWidth={canvasWidth}
                pageHeight={canvasHeight}
              />
            ) : null}

            {/* 36 — study tape: opaque mask, tap to reveal a dashed outline */}
            {pageSize ? (
              <StudyTapeLayer
                tapes={visibleTapes}
                bounds={canvasBounds}
                interactive={isOverlayInteractive}
                locked={(layerId) => isLayerLocked(layerMap, layerId)}
                onToggle={onToggleTapeReveal}
                onDelete={onDeleteStudyTape}
              />
            ) : null}

            {/* 38 — geometric shapes (rect / ellipse / line / arrow) */}
            {pageSize ? (
              <ShapeLayer
                shapes={displayShapes}
                draft={shapeDraft}
                bounds={canvasBounds}
                pageWidth={canvasWidth}
                pageHeight={canvasHeight}
              />
            ) : null}

            {/* 40 — live marquee / draft previews */}
            {draftRect && isLassoTool ? (
              <div
                className="pointer-events-none absolute z-40 rounded-[3px] border-2 border-dashed border-indigo-500 bg-indigo-400/15"
                style={pageRectToCanvasPercent(draftRect, canvasBounds)}
              />
            ) : null}
            {draftRect && isDrawTool ? (
              <div
                className={[
                  'pointer-events-none absolute z-40 rounded-[3px] border-2 border-dashed',
                  isClipTool
                    ? 'border-cyan-400 bg-cyan-400/10'
                    : 'border-indigo-500 bg-indigo-400/15',
                ].join(' ')}
                style={pageRectToCanvasPercent(draftRect, canvasBounds)}
              />
            ) : null}
            {draftRect && isTapeTool && tapeDraftAppearance ? (
              <div
                className={['pointer-events-none absolute z-40 opacity-80', tapeDraftAppearance.className].join(
                  ' ',
                )}
                style={{
                  ...pageRectToCanvasPercent(draftRect, canvasBounds),
                  ...tapeDraftAppearance.style,
                }}
              />
            ) : null}

            {/* 44 — editable text boxes */}
            {pageSize ? (
              <TextBoxLayer
                boxes={visibleTextBoxes}
                bounds={canvasBounds}
                interactive={isOverlayInteractive}
                editingId={editingTextBoxId}
                draft={textBoxDraft}
                locked={(layerId) => isLayerLocked(layerMap, layerId)}
                onBeginEdit={beginTextBoxEdit}
                onChangeDraft={setTextBoxDraft}
                onCommit={commitTextBoxEdit}
                onDelete={onDeleteTextBox}
              />
            ) : null}

            {/* 46 — draggable emoji stickers */}
            {pageSize ? (
              <StickerLayer
                stickers={visibleStickers}
                bounds={canvasBounds}
                interactive={isOverlayInteractive}
                dragId={stickerDrag?.id ?? null}
                dragOffset={stickerDrag?.offset ?? ZERO_OFFSET}
                locked={(layerId) => isLayerLocked(layerMap, layerId)}
                onDelete={onDeleteSticker}
              />
            ) : null}

            {/* 48 — laser trail (fades, never persisted) */}
            {pageSize && isLaserTool && laserTrail && laserTrail.length > 1 ? (
              <LaserTrailLayer
                points={laserTrail}
                bounds={canvasBounds}
                pageWidth={canvasWidth}
                pageHeight={canvasHeight}
                durationMs={laserDuration}
              />
            ) : null}

            {/* 50 — gesture sink: swallows drawing gestures so nothing under it reacts */}
            {isGestureTool ? (
              <div
                className="absolute inset-0 z-50"
                style={{ touchAction: 'none' }}
                aria-hidden="true"
              />
            ) : null}

            {/* 54 — lasso action bar */}
            {isLassoTool && lassoSelection && lassoRect ? (
              <LassoActionBar
                rect={lassoRect}
                bounds={canvasBounds}
                canRecolor={Boolean(onBatchUpdateInkStrokes || onBatchUpdateShapes)}
                canDelete={Boolean(onDeleteInkStroke || onDeleteShape)}
                onRecolor={recolorLassoSelection}
                onDelete={deleteLassoSelection}
                onCancel={clearLasso}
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
            {activeLayer ? (
              <span className={activeLayer.locked ? 'text-amber-600 dark:text-amber-400' : ''}>
                {activeLayer.name}
                {activeLayer.visible ? '' : '（已隐藏）'}
                {activeLayer.locked ? '（已锁定）' : ''}
              </span>
            ) : null}
            {tapeCount > 0 ? <span>胶带 {tapeCount}</span> : null}
            {pageRotation !== 0 ? <span>旋转 {pageRotation}°</span> : null}
            {activeFilter !== 'none' ? <span>{FILTER_LABELS[activeFilter]}</span> : null}
            {textLayerError ? (
              <span className="text-amber-600 dark:text-amber-400">文本层不可选</span>
            ) : null}
            <span>
              {Math.round(scale * 100)}% · {isInkTool ? BRUSH_LABELS[brush] : activeColor}
            </span>
          </span>
        </div>
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* StarNote layers                                                            */
/* -------------------------------------------------------------------------- */

interface InkLayerProps {
  strokes: InkStroke[];
  draft: InkPoint[] | null;
  draftBrush: BrushRender;
  draftColor: string;
  bounds: CanvasBounds;
  pageWidth: number;
  pageHeight: number;
}

/**
 * 墨迹层。SVG 用像素 `viewBox`（而不是 `0 0 1 1`）：
 * 虚线间隔、线宽、荧光笔宽度都必须按屏幕像素解释；归一化用户单位下「6 个单位的
 * 虚线」等于 6 个页面宽，虚线与点线会被直接拉成实线。
 */
function InkLayer({
  strokes,
  draft,
  draftBrush,
  draftColor,
  bounds,
  pageWidth,
  pageHeight,
}: InkLayerProps): ReactElement {
  return (
    <div className="pointer-events-none absolute inset-0 z-[34]">
      <svg
        viewBox={`0 0 ${pageWidth} ${pageHeight}`}
        className="pointer-events-none absolute inset-0 h-full w-full"
        aria-hidden="true"
      >
        {strokes.map((stroke) => {
          const render = resolveBrushRender(
            stroke.brush ?? DEFAULT_BRUSH,
            stroke.width,
            stroke.opacity,
          );
          const points = toCanvasPolyline(stroke.points, bounds, pageWidth, pageHeight);
          if (!points) return null;
          return (
            <polyline
              key={stroke.id}
              points={points}
              fill="none"
              stroke={stroke.color}
              strokeWidth={render.strokeWidth}
              strokeOpacity={render.strokeOpacity}
              strokeDasharray={render.dashArray}
              strokeLinecap={render.linecap}
              strokeLinejoin="round"
              style={render.blendMode ? { mixBlendMode: render.blendMode } : undefined}
            />
          );
        })}
        {draft && draft.length >= MIN_INK_POINTS ? (
          <polyline
            points={toCanvasPolyline(draft, bounds, pageWidth, pageHeight)}
            fill="none"
            stroke={draftColor}
            strokeWidth={draftBrush.strokeWidth}
            strokeOpacity={draftBrush.strokeOpacity}
            strokeDasharray={draftBrush.dashArray}
            strokeLinecap={draftBrush.linecap}
            strokeLinejoin="round"
            style={draftBrush.blendMode ? { mixBlendMode: draftBrush.blendMode } : undefined}
          />
        ) : null}
      </svg>
    </div>
  );
}

interface StudyTapeLayerProps {
  tapes: StudyTape[];
  bounds: CanvasBounds;
  interactive: boolean;
  locked: (layerId: string | undefined) => boolean;
  onToggle?: (tapeId: string) => void;
  onDelete?: (tapeId: string) => void;
}

/** 学习胶带层：不透明遮蔽 → 点一下变成虚线轮廓，答案透出来。 */
function StudyTapeLayer({
  tapes,
  bounds,
  interactive,
  locked,
  onToggle,
  onDelete,
}: StudyTapeLayerProps): ReactElement {
  return (
    <div className="pointer-events-none absolute inset-0 z-[36]">
      {tapes.map((tape) => {
        const appearance = tapeAppearance(tape.style, tape.revealed);
        const canInteract = interactive && !locked(tape.layerId);
        return (
          <div
            key={tape.id}
            data-tape-revealed={tape.revealed || undefined}
            title={
              tape.revealed
                ? `${tape.label ?? '学习胶带'}（已揭开 · 点击盖回）`
                : `${tape.label ?? '学习胶带'}（点击揭开）`
            }
            onClick={
              canInteract
                ? (event) => {
                    event.stopPropagation();
                    onToggle?.(tape.id);
                  }
                : undefined
            }
            className={[
              'absolute',
              appearance.className,
              canInteract
                ? 'group/tape pointer-events-auto cursor-pointer transition-shadow hover:ring-1 hover:ring-slate-900/20'
                : 'pointer-events-none',
            ].join(' ')}
            style={{ ...pageRectToCanvasPercent(tape.rect, bounds), ...appearance.style }}
          >
            {canInteract && onDelete ? (
              <button
                type="button"
                title="删除胶带"
                aria-label="删除胶带"
                onClick={(event) => {
                  event.stopPropagation();
                  onDelete(tape.id);
                }}
                className="absolute -right-2 -top-2 flex h-4 w-4 items-center justify-center rounded-full bg-slate-900/85 text-white opacity-0 shadow-sm transition-opacity group-hover/tape:opacity-100"
              >
                <X className="h-2.5 w-2.5" aria-hidden="true" />
              </button>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

interface ShapeLayerProps {
  shapes: CanvasShape[];
  draft: ShapeDraft | null;
  bounds: CanvasBounds;
  pageWidth: number;
  pageHeight: number;
}

/**
 * 形状层。像素 `viewBox` + `markerUnits="strokeWidth"` 才能得到等比例箭头；
 * 归一化 `viewBox` 下 `preserveAspectRatio="none"` 会把箭头拉成斜块。
 */
function ShapeLayer({
  shapes,
  draft,
  bounds,
  pageWidth,
  pageHeight,
}: ShapeLayerProps): ReactElement {
  // marker id 必须按实例唯一：同屏多页时会撞名，`url(#id)` 只认文档里第一个
  const scope = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const markerId = (color: string) => `arrow-${scope}-${color.replace(/[^a-zA-Z0-9]/g, '')}`;

  const markerColors = useMemo(() => {
    const colors = new Set<string>();
    for (const shape of shapes) {
      if (shape.kind === 'arrow') colors.add(shape.color);
    }
    if (draft?.kind === 'arrow') colors.add(draft.color);
    return [...colors];
  }, [shapes, draft]);

  const toPxX = (x: number) => (x + bounds.left) * pageWidth;
  const toPxY = (y: number) => (y + bounds.top) * pageHeight;

  const renderShape = (
    key: string,
    kind: ShapeKind,
    rect: NormalizedRect,
    color: string,
    width: number,
    dashed: boolean,
  ): ReactElement | null => {
    const x = toPxX(rect.x);
    const y = toPxY(rect.y);
    const w = rect.width * pageWidth;
    const h = rect.height * pageHeight;
    const common = {
      fill: 'none',
      stroke: color,
      strokeWidth: width,
      strokeDasharray: dashed ? '5 4' : undefined,
      strokeLinecap: 'round' as const,
      strokeLinejoin: 'round' as const,
      opacity: dashed ? 0.75 : 1,
    };

    if (kind === 'rect') {
      return (
        <rect key={key} x={x} y={y} width={Math.max(w, 0)} height={Math.max(h, 0)} {...common} />
      );
    }
    if (kind === 'ellipse') {
      return (
        <ellipse
          key={key}
          cx={x + w / 2}
          cy={y + h / 2}
          rx={Math.max(Math.abs(w) / 2, 0.5)}
          ry={Math.max(Math.abs(h) / 2, 0.5)}
          {...common}
        />
      );
    }

    /**
     * line / arrow：几何固定为矩形左上 → 右下。
     * `CanvasShape` 只持久化 `rect`（没有方向字段），预览与落库必须共用同一套推导，
     * 否则反向拖出的箭头会在松手瞬间跳到矩形另一条对角线上。
     */
    return (
      <line
        key={key}
        x1={x}
        y1={y}
        x2={x + w}
        y2={y + h}
        {...common}
        markerEnd={kind === 'arrow' ? `url(#${markerId(color)})` : undefined}
      />
    );
  };

  return (
    <div className="pointer-events-none absolute inset-0 z-[38]">
      <svg
        viewBox={`0 0 ${pageWidth} ${pageHeight}`}
        className="pointer-events-none absolute inset-0 h-full w-full"
        aria-hidden="true"
      >
        <defs>
          {markerColors.map((color) => (
            <marker
              key={color}
              id={markerId(color)}
              viewBox="0 0 10 10"
              refX="8"
              refY="5"
              markerWidth="5"
              markerHeight="5"
              markerUnits="strokeWidth"
              orient="auto-start-reverse"
            >
              <path d="M 0 0 L 10 5 L 0 10 z" fill={color} />
            </marker>
          ))}
        </defs>
        {shapes.map((shape) =>
          renderShape(shape.id, shape.kind, shape.rect, shape.color, shape.width, false),
        )}
        {draft
          ? renderShape('shape-draft', draft.kind, draft.rect, draft.color, draft.width, true)
          : null}
      </svg>
    </div>
  );
}

interface TextBoxLayerProps {
  boxes: CanvasTextBox[];
  bounds: CanvasBounds;
  interactive: boolean;
  editingId: string | null;
  draft: string;
  locked: (layerId: string | undefined) => boolean;
  onBeginEdit: (box: CanvasTextBox) => void;
  onChangeDraft: (value: string) => void;
  onCommit: (id: string) => void;
  onDelete?: (id: string) => void;
}

/** 浮动文本框层：双击 / 聚焦进入编辑，悬停露出删除按钮。 */
function TextBoxLayer({
  boxes,
  bounds,
  interactive,
  editingId,
  draft,
  locked,
  onBeginEdit,
  onChangeDraft,
  onCommit,
  onDelete,
}: TextBoxLayerProps): ReactElement {
  const totalWidth = 1 + bounds.left + bounds.right;

  return (
    <div className="pointer-events-none absolute inset-0 z-[44]">
      {boxes.map((box) => {
        const canInteract = interactive && !locked(box.layerId);
        const isEditing = editingId === box.id;
        const hasText = box.text.trim().length > 0;

        return (
          <div
            key={box.id}
            data-text-box={box.id}
            className={[
              'absolute rounded-[3px]',
              canInteract ? 'group/textbox pointer-events-auto' : 'pointer-events-none',
            ].join(' ')}
            style={{
              ...pagePointToCanvasPercent(box.x, box.y, bounds),
              width: `${((box.width > 0 ? box.width : 0.18) / totalWidth) * 100}%`,
            }}
            onClick={(event) => event.stopPropagation()}
            onDoubleClick={
              canInteract
                ? (event) => {
                    event.stopPropagation();
                    onBeginEdit(box);
                  }
                : undefined
            }
          >
            {isEditing && canInteract ? (
              <textarea
                autoFocus
                value={draft}
                onChange={(event) => onChangeDraft(event.target.value)}
                onBlur={() => onCommit(box.id)}
                onPointerDown={(event) => event.stopPropagation()}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey) {
                    event.preventDefault();
                    onCommit(box.id);
                  }
                  if (event.key === 'Escape') {
                    event.preventDefault();
                    onCommit(box.id);
                  }
                }}
                aria-label="文本框内容"
                spellCheck={false}
                className="min-h-[1.4em] w-full resize-none rounded-[3px] border border-sky-400/70 bg-white/95 px-1 py-0.5 leading-[1.35] text-slate-900 shadow-sm outline-none ring-1 ring-sky-400/30 dark:bg-slate-900/95 dark:text-slate-100"
                style={{ fontSize: `${Math.max(8, box.fontSize)}px` }}
              />
            ) : (
              <div
                role="textbox"
                tabIndex={canInteract ? 0 : -1}
                title={canInteract ? '双击编辑文本' : undefined}
                onFocus={canInteract ? () => onBeginEdit(box) : undefined}
                className={[
                  'min-h-[1.4em] whitespace-pre-wrap break-words rounded-[3px] px-1 py-0.5 leading-[1.35]',
                  'border border-sky-400/60 bg-white/80 shadow-[0_1px_3px_rgba(15,23,42,0.18)] backdrop-blur-xs',
                  'dark:border-sky-400/40 dark:bg-slate-900/75',
                  canInteract ? 'cursor-text hover:ring-1 hover:ring-sky-400/50' : '',
                  hasText ? '' : 'italic opacity-70',
                ].join(' ')}
                style={{ fontSize: `${Math.max(8, box.fontSize)}px`, color: box.color }}
              >
                {hasText ? box.text : '双击输入…'}
              </div>
            )}

            {canInteract && onDelete && !isEditing ? (
              <button
                type="button"
                title="删除文本框"
                aria-label="删除文本框"
                onClick={(event) => {
                  event.stopPropagation();
                  onDelete(box.id);
                }}
                className="absolute -right-2 -top-2 flex h-4 w-4 items-center justify-center rounded-full bg-slate-900/85 text-white opacity-0 shadow-sm transition-opacity group-hover/textbox:opacity-100"
              >
                <Trash2 className="h-2.5 w-2.5" aria-hidden="true" />
              </button>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

interface StickerLayerProps {
  stickers: CanvasSticker[];
  bounds: CanvasBounds;
  interactive: boolean;
  dragId: string | null;
  dragOffset: Offset;
  locked: (layerId: string | undefined) => boolean;
  onDelete?: (id: string) => void;
}

/** 贴纸层：emoji 印章，拖动时跟随指针，悬停露出删除按钮。 */
function StickerLayer({
  stickers,
  bounds,
  interactive,
  dragId,
  dragOffset,
  locked,
  onDelete,
}: StickerLayerProps): ReactElement {
  return (
    <div className="pointer-events-none absolute inset-0 z-[46]">
      {stickers.map((sticker) => {
        const canInteract = interactive && !locked(sticker.layerId);
        const isDragging = dragId === sticker.id;
        const x = sticker.x + (isDragging ? dragOffset.dx : 0);
        const y = sticker.y + (isDragging ? dragOffset.dy : 0);
        const scale = Number.isFinite(sticker.scale) && sticker.scale > 0 ? sticker.scale : 1;

        return (
          <div
            key={sticker.id}
            data-sticker={sticker.id}
            title={sticker.label}
            className={[
              'absolute -translate-x-1/2 -translate-y-1/2 select-none leading-none',
              canInteract ? 'group/sticker pointer-events-auto cursor-grab' : 'pointer-events-none',
              isDragging ? 'cursor-grabbing' : '',
            ].join(' ')}
            style={{
              ...pagePointToCanvasPercent(x, y, bounds),
              fontSize: `${Math.round(26 * scale)}px`,
              filter: isDragging ? 'drop-shadow(0 4px 6px rgba(15,23,42,0.35))' : undefined,
            }}
            onClick={(event) => event.stopPropagation()}
          >
            <span aria-hidden="true">{sticker.emoji}</span>
            {canInteract && onDelete ? (
              <button
                type="button"
                title="删除贴纸"
                aria-label="删除贴纸"
                onClick={(event) => {
                  event.stopPropagation();
                  onDelete(sticker.id);
                }}
                className="absolute -right-1.5 -top-1.5 flex h-4 w-4 items-center justify-center rounded-full bg-slate-900/85 text-white opacity-0 shadow-sm transition-opacity group-hover/sticker:opacity-100"
              >
                <X className="h-2.5 w-2.5" aria-hidden="true" />
              </button>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

interface LaserTrailLayerProps {
  points: LaserPoint[];
  bounds: CanvasBounds;
  pageWidth: number;
  pageHeight: number;
  durationMs: number;
}

/**
 * 激光笔轨迹。逐段透明度按「采样点年龄 / 存活时长」线性衰减，
 * 于是尾巴随时间自然熄灭；整条轨迹都是瞬时 SVG，没有任何持久化出口。
 */
function LaserTrailLayer({
  points,
  bounds,
  pageWidth,
  pageHeight,
  durationMs,
}: LaserTrailLayerProps): ReactElement {
  const now = performance.now();
  const segments: ReactElement[] = [];

  for (let index = 1; index < points.length; index += 1) {
    const previous = points[index - 1];
    const current = points[index];
    const life = clamp(1 - (now - current.t) / durationMs, 0, 1);
    if (life <= 0.02) continue;

    segments.push(
      <line
        key={`laser-${index}-${Math.round(current.t)}`}
        x1={(previous.x + bounds.left) * pageWidth}
        y1={(previous.y + bounds.top) * pageHeight}
        x2={(current.x + bounds.left) * pageWidth}
        y2={(current.y + bounds.top) * pageHeight}
        stroke={LASER_CORE_COLOR}
        strokeWidth={2.4}
        strokeOpacity={life}
        strokeLinecap="round"
      />,
    );
  }

  return (
    <div
      className="pointer-events-none absolute inset-0 z-[48]"
      style={{ filter: `drop-shadow(0 0 6px ${LASER_GLOW_COLOR})` }}
      aria-hidden="true"
    >
      <svg
        viewBox={`0 0 ${pageWidth} ${pageHeight}`}
        className="pointer-events-none absolute inset-0 h-full w-full"
      >
        {segments}
      </svg>
    </div>
  );
}

interface LassoActionBarProps {
  rect: NormalizedRect;
  bounds: CanvasBounds;
  canRecolor: boolean;
  canDelete: boolean;
  onRecolor: (hex: string) => void;
  onDelete: () => void;
  onCancel: () => void;
}

/** 套索浮动操作条：贴在选框顶边，靠近纸张顶部时自动翻到选框下方。 */
function LassoActionBar({
  rect,
  bounds,
  canRecolor,
  canDelete,
  onRecolor,
  onDelete,
  onCancel,
}: LassoActionBarProps): ReactElement {
  const anchor = pagePointToCanvasPercent(rect.x + rect.width / 2, rect.y, bounds);
  const flipBelow = rect.y < 0.05;

  return (
    <div
      role="toolbar"
      aria-label="套索操作"
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      className="pointer-events-auto absolute z-[54] flex items-center gap-1.5 rounded-full border border-slate-700/50 bg-slate-900/95 px-2 py-1 text-[10px] font-medium text-slate-100 shadow-[0_6px_18px_-6px_rgba(2,6,23,0.65)] backdrop-blur-xs"
      style={{
        left: anchor.left,
        top: anchor.top,
        transform: flipBelow ? 'translate(-50%, 6px)' : 'translate(-50%, calc(-100% - 6px))',
      }}
    >
      <span className="select-none whitespace-nowrap text-slate-300">移动: 拖动选框</span>

      {canRecolor
        ? LASSO_COLORS.map((entry) => (
            <button
              key={entry.color}
              type="button"
              title={`改色为 ${entry.color}`}
              aria-label={`改色为 ${entry.color}`}
              onClick={() => onRecolor(entry.hex)}
              className="h-2.5 w-2.5 rounded-full ring-1 ring-white/50 transition-transform hover:scale-125"
              style={{ backgroundColor: entry.hex }}
            />
          ))
        : null}

      {canDelete ? (
        <button
          type="button"
          title="删除选中内容"
          onClick={onDelete}
          className="flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-rose-300 transition-colors hover:bg-rose-400/15 hover:text-rose-200"
        >
          <Trash2 className="h-2.5 w-2.5" aria-hidden="true" />
          删除
        </button>
      ) : null}

      <button
        type="button"
        title="取消选择"
        onClick={onCancel}
        className="flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-slate-300 transition-colors hover:bg-white/10 hover:text-white"
      >
        <X className="h-2.5 w-2.5" aria-hidden="true" />
        取消
      </button>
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
        selected ? 'ring-indigo-300/60' : 'ring-white/[0.06] hover:ring-indigo-300/30',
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
