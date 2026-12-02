/**
 * VeritasPDF - StarNote note-taking service.
 *
 * StarNote is the signature study stack: note layers, PDF margin expansion, the pen box,
 * study tapes ("cover the answer, tap to reveal"), canvas shapes / text boxes / stickers,
 * voice memos, plus the geometry behind lasso selection and the stroke eraser.
 *
 * Everything is small, document-scoped and read on every render, so it lives in
 * `localStorage` under the `veritas-pdf:starnote:` namespace:
 *
 *   veritas-pdf:starnote:layers:<docId>    -> NoteLayer[]
 *   veritas-pdf:starnote:margin:<docId>    -> PdfMarginConfig
 *   veritas-pdf:starnote:pens              -> PenPreset[]            (global, not per doc)
 *   veritas-pdf:starnote:tapes:<docId>     -> StudyTape[]
 *   veritas-pdf:starnote:shapes:<docId>    -> CanvasShape[]
 *   veritas-pdf:starnote:textboxes:<docId> -> CanvasTextBox[]
 *   veritas-pdf:starnote:stickers:<docId>  -> CanvasSticker[]
 *   veritas-pdf:starnote:audio:<docId>     -> AudioMemo[]
 *   veritas-pdf:starnote:ink:<docId>       -> InkStroke[]            (lasso / eraser working set)
 *
 * Every read is re-sanitised against the shared contract in `src/types` (finite numbers,
 * normalised [0..1] geometry, known enums, non-empty ids) so a corrupted or hand-edited
 * payload can never poison the renderer. When `localStorage` is missing or throws (jsdom,
 * private webview, quota), a module-level in-memory mirror keeps the session working - it
 * just forgets on reload.
 *
 * This module is deliberately self-contained: it never imports `inkClipService` and writes
 * its own ink key, so the freehand canvas and the StarNote editing tools cannot fight over
 * one storage slot.
 */

import type {
  AudioMemo,
  BrushKind,
  CanvasShape,
  CanvasSticker,
  CanvasTextBox,
  InkPoint,
  InkStroke,
  MarginPaperPattern,
  NormalizedRect,
  NoteLayer,
  PdfMarginConfig,
  PenPreset,
  ShapeKind,
  StudyTape,
  StudyTapeStyle,
} from '../types';

/* -------------------------------------------------------------------------- */
/* Constants & presets                                                        */
/* -------------------------------------------------------------------------- */

/** The three shipping note layers, seeded for every document on first read. */
export const DEFAULT_NOTE_LAYERS: NoteLayer[] = [
  { id: 'layer-main', name: '主笔记层', visible: true, locked: false, order: 0 },
  { id: 'layer-exercise', name: '刷题解答层', visible: true, locked: false, order: 1 },
  { id: 'layer-tape', name: '背书胶带层', visible: true, locked: false, order: 2 },
];

/** Default pen box: two text pens, one dashed markup pen and two translucent highlighters. */
export const DEFAULT_PEN_BOX: PenPreset[] = [
  {
    id: 'pen-fountain-black',
    name: '钢笔黑',
    brush: 'fountain',
    color: '#1e293b',
    width: 2.4,
    opacity: 1,
  },
  {
    id: 'pen-ballpoint-blue',
    name: '圆珠笔蓝',
    brush: 'ballpoint',
    color: '#2563eb',
    width: 2.2,
    opacity: 1,
  },
  {
    id: 'pen-dashed-red',
    name: '虚线红',
    brush: 'dashed',
    color: '#dc2626',
    width: 2.2,
    opacity: 1,
  },
  {
    id: 'pen-highlighter-yellow',
    name: '荧光黄',
    brush: 'highlighter',
    color: '#facc15',
    width: 14,
    opacity: 0.38,
  },
  {
    id: 'pen-highlighter-green',
    name: '荧光绿',
    brush: 'highlighter',
    color: '#34d399',
    width: 14,
    opacity: 0.38,
  },
];

/** No extra writing surface: the page is rendered exactly as the PDF defines it. */
export const DEFAULT_MARGIN_CONFIG: PdfMarginConfig = {
  top: 0,
  right: 0,
  bottom: 0,
  left: 0,
  pattern: 'blank',
};

/**
 * Ready-made margin configurations. Ratios are relative to the rendered page box and clamped
 * to `[0, 0.6]` on save, so a preset can never swallow the whole page.
 */
export const MARGIN_PRESETS: ReadonlyArray<{
  key: string;
  label: string;
  config: PdfMarginConfig;
}> = [
  {
    key: 'none',
    label: '无留白',
    config: { top: 0, right: 0, bottom: 0, left: 0, pattern: 'blank' },
  },
  {
    key: 'cornell-right-grid',
    label: '康奈尔右侧40%网格',
    config: { top: 0, right: 0.4, bottom: 0, left: 0, pattern: 'grid' },
  },
  {
    key: 'dots-all-around',
    label: '四周20%点阵',
    config: { top: 0.2, right: 0.2, bottom: 0.2, left: 0.2, pattern: 'dots' },
  },
  {
    key: 'ruled-bottom',
    label: '底部35%横线',
    config: { top: 0, right: 0, bottom: 0.35, left: 0, pattern: 'ruled' },
  },
];

/** Ten academic stamps offered by the sticker palette. */
export const ACADEMIC_STICKERS: ReadonlyArray<{ id: string; emoji: string; label: string }> = [
  { id: 'sticker-key-point', emoji: '⭐', label: '重点' },
  { id: 'sticker-error-prone', emoji: '⚠️', label: '易错' },
  { id: 'sticker-inspiration', emoji: '💡', label: '灵感' },
  { id: 'sticker-mastered', emoji: '✅', label: '已掌握' },
  { id: 'sticker-doubtful', emoji: '❓', label: '存疑' },
  { id: 'sticker-must-test', emoji: '🔥', label: '必考' },
  { id: 'sticker-review-later', emoji: '🔁', label: '待复盘' },
  { id: 'sticker-formula', emoji: '🧮', label: '公式' },
  { id: 'sticker-chart', emoji: '📊', label: '图表' },
  { id: 'sticker-conclusion', emoji: '🏁', label: '结论' },
];

/* -------------------------------------------------------------------------- */
/* Storage plumbing                                                           */
/* -------------------------------------------------------------------------- */

const STORAGE_PREFIX = 'veritas-pdf:starnote:';

const layersKey = (docId: string): string => `${STORAGE_PREFIX}layers:${docId}`;
const marginKey = (docId: string): string => `${STORAGE_PREFIX}margin:${docId}`;
const pensKey = (): string => `${STORAGE_PREFIX}pens`;
const tapesKey = (docId: string): string => `${STORAGE_PREFIX}tapes:${docId}`;
const shapesKey = (docId: string): string => `${STORAGE_PREFIX}shapes:${docId}`;
const textBoxesKey = (docId: string): string => `${STORAGE_PREFIX}textboxes:${docId}`;
const stickersKey = (docId: string): string => `${STORAGE_PREFIX}stickers:${docId}`;
const audioKey = (docId: string): string => `${STORAGE_PREFIX}audio:${docId}`;
const inkKey = (docId: string): string => `${STORAGE_PREFIX}ink:${docId}`;

/** Session mirror used when `localStorage` is unavailable or write-restricted. */
const memoryLists = new Map<string, unknown[]>();
const memoryMargins = new Map<string, PdfMarginConfig>();

let idCounter = 0;

function storageBackend(): Storage | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const probe = '__veritas_pdf_starnote_probe__';
    localStorage.setItem(probe, '1');
    localStorage.removeItem(probe);
    return localStorage;
  } catch {
    return null;
  }
}

function readRaw(key: string): unknown {
  const backend = storageBackend();
  if (!backend) return null;
  try {
    const raw = backend.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function writeRaw(key: string, value: unknown): void {
  const backend = storageBackend();
  if (!backend) return;
  try {
    backend.setItem(key, JSON.stringify(value));
  } catch {
    // Quota / private mode: the in-memory mirror still serves this session.
  }
}

/** Drop every StarNote cache entry. Intended for unit tests and a "reset local data" action. */
export function resetStarNoteStateForTests(): void {
  memoryLists.clear();
  memoryMargins.clear();
  idCounter = 0;

  const backend = storageBackend();
  if (!backend) return;
  try {
    const doomed: string[] = [];
    for (let index = 0; index < backend.length; index += 1) {
      const key = backend.key(index);
      if (key && key.startsWith(STORAGE_PREFIX)) doomed.push(key);
    }
    for (const key of doomed) backend.removeItem(key);
  } catch {
    // Ignore: nothing removable.
  }
}

/* -------------------------------------------------------------------------- */
/* Value guards & normalisation                                               */
/* -------------------------------------------------------------------------- */

type SortFn<T> = (a: T, b: T) => number;

const BRUSH_KINDS: readonly BrushKind[] = [
  'fountain',
  'ballpoint',
  'dashed',
  'dotted',
  'highlighter',
];
const SHAPE_KINDS: readonly ShapeKind[] = ['rect', 'ellipse', 'line', 'arrow'];
const MARGIN_PATTERNS: readonly MarginPaperPattern[] = ['blank', 'grid', 'dots', 'ruled'];
const TAPE_STYLES: readonly StudyTapeStyle[] = [
  'grid-blue',
  'warm-yellow',
  'sage-green',
  'slate-mask',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function clamp01(value: unknown): number {
  const numeric = toFiniteNumber(value);
  if (numeric === null) return 0;
  return clampNumber(numeric, 0, 1);
}

/** Margin ratios may not eat more than 60% of the page per side. */
function clampMarginRatio(value: unknown): number {
  const numeric = toFiniteNumber(value);
  if (numeric === null) return 0;
  return clampNumber(numeric, 0, 0.6);
}

/** Trimmed, non-empty string or `fallback` (names, labels, ids). */
function toName(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return trimmed === '' ? fallback : trimmed;
}

/** Free-form string kept verbatim (text box bodies, data URLs). */
function toStringValue(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

function toColor(value: unknown, fallback = '#1e293b'): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return trimmed === '' ? fallback : trimmed;
}

function toTimestamp(value: unknown): number {
  const numeric = toFiniteNumber(value);
  if (numeric === null || numeric <= 0) return Date.now();
  return Math.floor(numeric);
}

function toPageNumber(value: unknown): number {
  const numeric = toFiniteNumber(value);
  if (numeric === null) return 1;
  return Math.max(1, Math.floor(numeric));
}

function pickEnum<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

function normalizeRect(rect: unknown): NormalizedRect {
  const source = isRecord(rect) ? rect : {};
  return {
    x: clamp01(source['x']),
    y: clamp01(source['y']),
    width: clamp01(source['width']),
    height: clamp01(source['height']),
  };
}

function normalizeInkPoint(point: unknown): InkPoint | null {
  if (!isRecord(point)) return null;
  const x = toFiniteNumber(point['x']);
  const y = toFiniteNumber(point['y']);
  if (x === null || y === null) return null;
  return { x: clamp01(x), y: clamp01(y) };
}

function createId(prefix: string, taken: readonly { id: string }[] = []): string {
  const used = new Set(taken.map((entry) => entry.id));
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    idCounter += 1;
    const candidate = `${prefix}-${Date.now().toString(36)}-${idCounter.toString(36)}`;
    if (!used.has(candidate)) return candidate;
  }
  idCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${idCounter.toString(36)}`;
}

/* -------------------------------------------------------------------------- */
/* Generic list storage                                                       */
/* -------------------------------------------------------------------------- */

function loadList<T>(key: string, sanitize: (raw: unknown) => T | null, compare?: SortFn<T>): T[] {
  const stored = readRaw(key);
  const source: unknown[] = Array.isArray(stored) ? stored : (memoryLists.get(key) ?? []);

  const items: T[] = [];
  for (const candidate of source) {
    const item = sanitize(candidate);
    if (item) items.push(item);
  }

  const next = compare ? [...items].sort(compare) : items;
  memoryLists.set(key, next);
  return [...next];
}

function persistList<T>(key: string, items: readonly T[], compare?: SortFn<T>): T[] {
  const next = compare ? [...items].sort(compare) : [...items];
  memoryLists.set(key, next);
  writeRaw(key, next);
  return [...next];
}

/* -------------------------------------------------------------------------- */
/* Note layers                                                                */
/* -------------------------------------------------------------------------- */

function cloneDefaultLayers(): NoteLayer[] {
  return DEFAULT_NOTE_LAYERS.map((layer) => ({ ...layer }));
}

function sanitizeLayer(raw: unknown): NoteLayer | null {
  if (!isRecord(raw)) return null;
  const id = toName(raw['id'], '');
  if (!id) return null;

  const order = toFiniteNumber(raw['order']);
  return {
    id,
    name: toName(raw['name'], '未命名图层'),
    visible: raw['visible'] !== false,
    locked: raw['locked'] === true,
    order: order !== null ? Math.max(0, Math.floor(order)) : 0,
  };
}

const compareLayers: SortFn<NoteLayer> = (a, b) => a.order - b.order || a.id.localeCompare(b.id);

/** Every layer of one document, seeded with the three StarNote defaults on first read. */
export function listNoteLayers(docId: string): NoteLayer[] {
  if (!docId) return [];

  const stored = loadList(layersKey(docId), sanitizeLayer, compareLayers);
  if (stored.length > 0) return stored;

  return persistList(layersKey(docId), cloneDefaultLayers(), compareLayers);
}

/** Replace the whole layer stack. Ids are de-duplicated and `order` is re-indexed 0..n-1. */
export function saveNoteLayers(docId: string, layers: NoteLayer[]): NoteLayer[] {
  if (!docId) return [];

  const sanitized: NoteLayer[] = [];
  const seen = new Set<string>();
  for (const candidate of layers) {
    const layer = sanitizeLayer(candidate);
    if (!layer || seen.has(layer.id)) continue;
    seen.add(layer.id);
    sanitized.push(layer);
  }

  const base = sanitized.length > 0 ? sanitized : cloneDefaultLayers();
  const ordered = [...base].sort(compareLayers);
  const normalized = ordered.map((layer, index) => ({ ...layer, order: index }));
  return persistList(layersKey(docId), normalized, compareLayers);
}

/** Append a layer at the top of the stack; returns the full stack. */
export function addNoteLayer(docId: string, name: string): NoteLayer[] {
  if (!docId) return [];

  const layers = listNoteLayers(docId);
  const label = toName(name, '新图层');
  const order = layers.reduce((max, layer) => Math.max(max, layer.order + 1), 0);
  const layer: NoteLayer = {
    id: createId('layer', layers),
    name: label,
    visible: true,
    locked: false,
    order,
  };
  return persistList(layersKey(docId), [...layers, layer], compareLayers);
}

function flipLayer(docId: string, layerId: string, field: 'visible' | 'locked'): NoteLayer[] {
  if (!docId) return [];

  const layers = listNoteLayers(docId);
  const next = layers.map((layer) => {
    if (layer.id !== layerId) return layer;
    return field === 'visible'
      ? { ...layer, visible: !layer.visible }
      : { ...layer, locked: !layer.locked };
  });
  return persistList(layersKey(docId), next, compareLayers);
}

/** Flip one layer's visibility; unknown ids leave the stack untouched. */
export function toggleLayerVisibility(docId: string, layerId: string): NoteLayer[] {
  return flipLayer(docId, layerId, 'visible');
}

/** Flip one layer's lock; unknown ids leave the stack untouched. */
export function toggleLayerLock(docId: string, layerId: string): NoteLayer[] {
  return flipLayer(docId, layerId, 'locked');
}

/** Delete one layer. The last remaining layer is protected - the stack is never empty. */
export function deleteNoteLayer(docId: string, layerId: string): NoteLayer[] {
  if (!docId) return [];

  const layers = listNoteLayers(docId);
  if (layers.length <= 1) return layers;
  if (!layers.some((layer) => layer.id === layerId)) return layers;

  return saveNoteLayers(
    docId,
    layers.filter((layer) => layer.id !== layerId),
  );
}

/* -------------------------------------------------------------------------- */
/* PDF margin expansion                                                       */
/* -------------------------------------------------------------------------- */

function sanitizeMargin(raw: unknown): PdfMarginConfig {
  const source = isRecord(raw) ? raw : {};
  return {
    top: clampMarginRatio(source['top']),
    right: clampMarginRatio(source['right']),
    bottom: clampMarginRatio(source['bottom']),
    left: clampMarginRatio(source['left']),
    pattern: pickEnum(source['pattern'], MARGIN_PATTERNS, 'blank'),
  };
}

/** Margin config of one document, falling back to "no extra surface". */
export function loadMarginConfig(docId: string): PdfMarginConfig {
  if (!docId) return { ...DEFAULT_MARGIN_CONFIG };

  const stored = readRaw(marginKey(docId));
  if (isRecord(stored)) {
    const config = sanitizeMargin(stored);
    memoryMargins.set(docId, config);
    return { ...config };
  }

  const mirrored = memoryMargins.get(docId);
  if (mirrored) return { ...mirrored };
  return { ...DEFAULT_MARGIN_CONFIG };
}

/** Persist a margin config after clamping ratios to `[0, 0.6]` and validating the pattern. */
export function saveMarginConfig(docId: string, config: PdfMarginConfig): PdfMarginConfig {
  const sanitized = sanitizeMargin(config);
  if (!docId) return sanitized;

  memoryMargins.set(docId, sanitized);
  writeRaw(marginKey(docId), sanitized);
  return { ...sanitized };
}

/* -------------------------------------------------------------------------- */
/* Pen box                                                                    */
/* -------------------------------------------------------------------------- */

function sanitizePenPreset(raw: unknown): PenPreset | null {
  if (!isRecord(raw)) return null;
  const id = toName(raw['id'], '');
  if (!id) return null;

  const width = toFiniteNumber(raw['width']);
  const opacity = toFiniteNumber(raw['opacity']);

  return {
    id,
    name: toName(raw['name'], '画笔'),
    brush: pickEnum(raw['brush'], BRUSH_KINDS, 'ballpoint'),
    color: toColor(raw['color']),
    width: width !== null && width > 0 ? width : 2,
    opacity: opacity !== null ? clampNumber(opacity, 0, 1) : 1,
  };
}

/** Pen box presets (global, not per document); seeded with the five StarNote pens. */
export function listPenPresets(): PenPreset[] {
  const stored = loadList(pensKey(), sanitizePenPreset);
  if (stored.length > 0) return stored;
  return DEFAULT_PEN_BOX.map((pen) => ({ ...pen }));
}

/** Replace the pen box. An empty selection falls back to the five defaults. */
export function savePenPresets(presets: PenPreset[]): PenPreset[] {
  const sanitized: PenPreset[] = [];
  const seen = new Set<string>();
  for (const candidate of presets) {
    const pen = sanitizePenPreset(candidate);
    if (!pen || seen.has(pen.id)) continue;
    seen.add(pen.id);
    sanitized.push(pen);
  }

  if (sanitized.length === 0) return DEFAULT_PEN_BOX.map((pen) => ({ ...pen }));
  return persistList(pensKey(), sanitized);
}

/* -------------------------------------------------------------------------- */
/* Study tapes                                                                */
/* -------------------------------------------------------------------------- */

function sanitizeTape(raw: unknown, docId: string): StudyTape | null {
  if (!isRecord(raw)) return null;
  const id = toName(raw['id'], '');
  if (!id) return null;

  const tape: StudyTape = {
    id,
    docId: toName(raw['docId'], docId),
    pageNumber: toPageNumber(raw['pageNumber']),
    layerId: toName(raw['layerId'], 'layer-tape'),
    rect: normalizeRect(raw['rect']),
    style: pickEnum(raw['style'], TAPE_STYLES, 'grid-blue'),
    revealed: raw['revealed'] === true,
    createdAt: toTimestamp(raw['createdAt']),
  };

  const label = toName(raw['label'], '');
  if (label) tape.label = label;
  return tape;
}

const compareTapes: SortFn<StudyTape> = (a, b) =>
  a.pageNumber - b.pageNumber || a.createdAt - b.createdAt || a.id.localeCompare(b.id);

/** Every study tape of one document, ordered by page then creation time. */
export function listStudyTapes(docId: string): StudyTape[] {
  if (!docId) return [];
  return loadList(
    tapesKey(docId),
    (raw) => sanitizeTape(raw, docId),
    compareTapes,
  );
}

/** Create or replace one tape (matched by `id`); returns the document's full tape list. */
export function saveStudyTape(tape: StudyTape): StudyTape[] {
  const normalized = sanitizeTape(tape, tape?.docId ?? '');
  if (!normalized || !normalized.docId) return [];

  const docId = normalized.docId;
  const existing = listStudyTapes(docId).filter((entry) => entry.id !== normalized.id);
  return persistList(tapesKey(docId), [...existing, normalized], compareTapes);
}

/** Flip one tape between masked and revealed; returns the full tape list. */
export function toggleStudyTapeReveal(docId: string, tapeId: string): StudyTape[] {
  if (!docId) return [];

  const tapes = listStudyTapes(docId);
  const next = tapes.map((tape) =>
    tape.id === tapeId ? { ...tape, revealed: !tape.revealed } : tape,
  );
  return persistList(tapesKey(docId), next, compareTapes);
}

/** Reveal (or re-mask) every tape on one page; other pages stay untouched. */
export function setAllTapesRevealed(
  docId: string,
  pageNumber: number,
  revealed: boolean,
): StudyTape[] {
  if (!docId) return [];

  const targetPage = toPageNumber(pageNumber);
  const flag = revealed === true;
  const next = listStudyTapes(docId).map((tape) =>
    tape.pageNumber === targetPage ? { ...tape, revealed: flag } : tape,
  );
  return persistList(tapesKey(docId), next, compareTapes);
}

/** Delete one tape; returns the remaining tapes. */
export function deleteStudyTape(docId: string, tapeId: string): StudyTape[] {
  if (!docId) return [];

  const remaining = listStudyTapes(docId).filter((tape) => tape.id !== tapeId);
  return persistList(tapesKey(docId), remaining, compareTapes);
}

/** Re-mask every tape of a document (used when leaving a self-test session). */
export function resetStudyTapeReveals(docId: string): StudyTape[] {
  if (!docId) return [];

  const next = listStudyTapes(docId).map((tape) => ({ ...tape, revealed: false }));
  return persistList(tapesKey(docId), next, compareTapes);
}

/* -------------------------------------------------------------------------- */
/* Canvas shapes                                                              */
/* -------------------------------------------------------------------------- */

function sanitizeShape(raw: unknown, docId: string): CanvasShape | null {
  if (!isRecord(raw)) return null;
  const id = toName(raw['id'], '');
  if (!id) return null;

  const width = toFiniteNumber(raw['width']);
  return {
    id,
    docId: toName(raw['docId'], docId),
    pageNumber: toPageNumber(raw['pageNumber']),
    layerId: toName(raw['layerId'], 'layer-main'),
    kind: pickEnum(raw['kind'], SHAPE_KINDS, 'rect'),
    rect: normalizeRect(raw['rect']),
    color: toColor(raw['color']),
    width: width !== null && width > 0 ? width : 2,
    createdAt: toTimestamp(raw['createdAt']),
  };
}

const compareShapes: SortFn<CanvasShape> = (a, b) =>
  a.pageNumber - b.pageNumber || a.createdAt - b.createdAt || a.id.localeCompare(b.id);

/** Every geometric shape of one document. */
export function listCanvasShapes(docId: string): CanvasShape[] {
  if (!docId) return [];
  return loadList(
    shapesKey(docId),
    (raw) => sanitizeShape(raw, docId),
    compareShapes,
  );
}

/** Create or replace one shape (matched by `id`); returns the document's full shape list. */
export function saveCanvasShape(shape: CanvasShape): CanvasShape[] {
  const normalized = sanitizeShape(shape, shape?.docId ?? '');
  if (!normalized || !normalized.docId) return [];

  const docId = normalized.docId;
  const existing = listCanvasShapes(docId).filter((entry) => entry.id !== normalized.id);
  return persistList(shapesKey(docId), [...existing, normalized], compareShapes);
}

/** Delete one shape; returns the remaining shapes. */
export function deleteCanvasShape(docId: string, shapeId: string): CanvasShape[] {
  if (!docId) return [];

  const remaining = listCanvasShapes(docId).filter((shape) => shape.id !== shapeId);
  return persistList(shapesKey(docId), remaining, compareShapes);
}

/**
 * Translate one shape by `(dx, dy)` in normalised space. The rect is kept inside the page
 * box, so a shape dragged past the edge stops at the edge instead of leaving the page.
 */
export function moveCanvasShape(
  docId: string,
  shapeId: string,
  dx: number,
  dy: number,
): CanvasShape[] {
  if (!docId) return [];

  const deltaX = toFiniteNumber(dx) ?? 0;
  const deltaY = toFiniteNumber(dy) ?? 0;

  const next = listCanvasShapes(docId).map((shape) => {
    if (shape.id !== shapeId) return shape;
    return {
      ...shape,
      rect: {
        ...shape.rect,
        x: clampNumber(shape.rect.x + deltaX, 0, Math.max(0, 1 - shape.rect.width)),
        y: clampNumber(shape.rect.y + deltaY, 0, Math.max(0, 1 - shape.rect.height)),
      },
    };
  });
  return persistList(shapesKey(docId), next, compareShapes);
}

/** Recolor one shape; an empty colour keeps the current one. */
export function recolorCanvasShape(docId: string, shapeId: string, color: string): CanvasShape[] {
  if (!docId) return [];

  const next = listCanvasShapes(docId).map((shape) =>
    shape.id === shapeId ? { ...shape, color: toColor(color, shape.color) } : shape,
  );
  return persistList(shapesKey(docId), next, compareShapes);
}

/* -------------------------------------------------------------------------- */
/* Canvas text boxes                                                          */
/* -------------------------------------------------------------------------- */

function sanitizeTextBox(raw: unknown, docId: string): CanvasTextBox | null {
  if (!isRecord(raw)) return null;
  const id = toName(raw['id'], '');
  if (!id) return null;

  const width = toFiniteNumber(raw['width']);
  const fontSize = toFiniteNumber(raw['fontSize']);

  return {
    id,
    docId: toName(raw['docId'], docId),
    pageNumber: toPageNumber(raw['pageNumber']),
    layerId: toName(raw['layerId'], 'layer-main'),
    x: clamp01(raw['x']),
    y: clamp01(raw['y']),
    width: width !== null ? clampNumber(width, 0.05, 1) : 0.32,
    text: toStringValue(raw['text'], ''),
    color: toColor(raw['color']),
    fontSize: fontSize !== null ? clampNumber(fontSize, 6, 96) : 14,
    createdAt: toTimestamp(raw['createdAt']),
    updatedAt: toTimestamp(raw['updatedAt'] ?? raw['createdAt']),
  };
}

const compareTextBoxes: SortFn<CanvasTextBox> = (a, b) =>
  a.pageNumber - b.pageNumber || a.createdAt - b.createdAt || a.id.localeCompare(b.id);

/** Every text box of one document. */
export function listCanvasTextBoxes(docId: string): CanvasTextBox[] {
  if (!docId) return [];
  return loadList(
    textBoxesKey(docId),
    (raw) => sanitizeTextBox(raw, docId),
    compareTextBoxes,
  );
}

/** Create or replace one text box (matched by `id`); returns the document's full list. */
export function saveCanvasTextBox(box: CanvasTextBox): CanvasTextBox[] {
  const normalized = sanitizeTextBox(box, box?.docId ?? '');
  if (!normalized || !normalized.docId) return [];

  const docId = normalized.docId;
  const existing = listCanvasTextBoxes(docId).filter((entry) => entry.id !== normalized.id);
  return persistList(textBoxesKey(docId), [...existing, normalized], compareTextBoxes);
}

/**
 * Patch one text box (text, colour, size, position, ...). `id` / `docId` / `createdAt` are
 * pinned to the stored values and `updatedAt` is bumped. Unknown ids leave the list untouched.
 */
export function updateCanvasTextBox(
  docId: string,
  boxId: string,
  patch: Partial<CanvasTextBox>,
): CanvasTextBox[] {
  if (!docId) return [];

  const boxes = listCanvasTextBoxes(docId);
  let changed = false;

  const next = boxes.map((box) => {
    if (box.id !== boxId) return box;
    changed = true;
    return (
      sanitizeTextBox(
        {
          ...box,
          ...patch,
          id: box.id,
          docId: box.docId,
          createdAt: box.createdAt,
          updatedAt: Date.now(),
        },
        docId,
      ) ?? box
    );
  });

  if (!changed) return boxes;
  return persistList(textBoxesKey(docId), next, compareTextBoxes);
}

/** Delete one text box; returns the remaining boxes. */
export function deleteCanvasTextBox(docId: string, boxId: string): CanvasTextBox[] {
  if (!docId) return [];

  const remaining = listCanvasTextBoxes(docId).filter((box) => box.id !== boxId);
  return persistList(textBoxesKey(docId), remaining, compareTextBoxes);
}

/* -------------------------------------------------------------------------- */
/* Canvas stickers                                                            */
/* -------------------------------------------------------------------------- */

function sanitizeSticker(raw: unknown, docId: string): CanvasSticker | null {
  if (!isRecord(raw)) return null;
  const id = toName(raw['id'], '');
  if (!id) return null;

  const stickerId = toName(raw['stickerId'], id);
  const library = ACADEMIC_STICKERS.find((entry) => entry.id === stickerId);
  const scale = toFiniteNumber(raw['scale']);

  return {
    id,
    docId: toName(raw['docId'], docId),
    pageNumber: toPageNumber(raw['pageNumber']),
    layerId: toName(raw['layerId'], 'layer-main'),
    x: clamp01(raw['x']),
    y: clamp01(raw['y']),
    stickerId,
    emoji: toName(raw['emoji'], library?.emoji ?? '📌'),
    label: toName(raw['label'], library?.label ?? ''),
    scale: scale !== null ? clampNumber(scale, 0.25, 4) : 1,
    createdAt: toTimestamp(raw['createdAt']),
  };
}

const compareStickers: SortFn<CanvasSticker> = (a, b) =>
  a.pageNumber - b.pageNumber || a.createdAt - b.createdAt || a.id.localeCompare(b.id);

/** Every sticker of one document. */
export function listCanvasStickers(docId: string): CanvasSticker[] {
  if (!docId) return [];
  return loadList(
    stickersKey(docId),
    (raw) => sanitizeSticker(raw, docId),
    compareStickers,
  );
}

/** Create or replace one sticker (matched by `id`); returns the document's full list. */
export function saveCanvasSticker(sticker: CanvasSticker): CanvasSticker[] {
  const normalized = sanitizeSticker(sticker, sticker?.docId ?? '');
  if (!normalized || !normalized.docId) return [];

  const docId = normalized.docId;
  const existing = listCanvasStickers(docId).filter((entry) => entry.id !== normalized.id);
  return persistList(stickersKey(docId), [...existing, normalized], compareStickers);
}

/** Move one sticker to an absolute normalised position, clamped into [0..1]. */
export function moveCanvasSticker(
  docId: string,
  stickerId: string,
  x: number,
  y: number,
): CanvasSticker[] {
  if (!docId) return [];

  const nextX = clamp01(x);
  const nextY = clamp01(y);
  const next = listCanvasStickers(docId).map((sticker) =>
    sticker.id === stickerId ? { ...sticker, x: nextX, y: nextY } : sticker,
  );
  return persistList(stickersKey(docId), next, compareStickers);
}

/** Delete one sticker; returns the remaining stickers. */
export function deleteCanvasSticker(docId: string, stickerId: string): CanvasSticker[] {
  if (!docId) return [];

  const remaining = listCanvasStickers(docId).filter((sticker) => sticker.id !== stickerId);
  return persistList(stickersKey(docId), remaining, compareStickers);
}

/* -------------------------------------------------------------------------- */
/* Audio memos                                                                */
/* -------------------------------------------------------------------------- */

function sanitizeAudioMemo(raw: unknown, docId: string): AudioMemo | null {
  if (!isRecord(raw)) return null;
  const id = toName(raw['id'], '');
  if (!id) return null;

  const duration = toFiniteNumber(raw['durationSec']);

  return {
    id,
    docId: toName(raw['docId'], docId),
    pageNumber: toPageNumber(raw['pageNumber']),
    title: toName(raw['title'], '语音笔记'),
    durationSec: duration !== null ? Math.max(0, duration) : 0,
    dataUrl: toStringValue(raw['dataUrl'], ''),
    mimeType: toName(raw['mimeType'], 'audio/webm'),
    createdAt: toTimestamp(raw['createdAt']),
  };
}

const compareAudioMemos: SortFn<AudioMemo> = (a, b) =>
  a.pageNumber - b.pageNumber || a.createdAt - b.createdAt || a.id.localeCompare(b.id);

/** Every voice memo of one document. */
export function listAudioMemos(docId: string): AudioMemo[] {
  if (!docId) return [];
  return loadList(
    audioKey(docId),
    (raw) => sanitizeAudioMemo(raw, docId),
    compareAudioMemos,
  );
}

/** Create or replace one voice memo (matched by `id`); returns the document's full list. */
export function saveAudioMemo(memo: AudioMemo): AudioMemo[] {
  const normalized = sanitizeAudioMemo(memo, memo?.docId ?? '');
  if (!normalized || !normalized.docId) return [];

  const docId = normalized.docId;
  const existing = listAudioMemos(docId).filter((entry) => entry.id !== normalized.id);
  return persistList(audioKey(docId), [...existing, normalized], compareAudioMemos);
}

/** Delete one voice memo; returns the remaining memos. */
export function deleteAudioMemo(docId: string, memoId: string): AudioMemo[] {
  if (!docId) return [];

  const remaining = listAudioMemos(docId).filter((memo) => memo.id !== memoId);
  return persistList(audioKey(docId), remaining, compareAudioMemos);
}

/* -------------------------------------------------------------------------- */
/* Lasso & stroke eraser geometry                                             */
/* -------------------------------------------------------------------------- */

interface OrderedBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** A drag rect may arrive with negative width/height; order it and clamp into [0..1]. */
function orderedBounds(rect: NormalizedRect): OrderedBounds {
  const anchorX = clamp01(rect?.x);
  const anchorY = clamp01(rect?.y);
  const oppositeX = clamp01((toFiniteNumber(rect?.x) ?? 0) + (toFiniteNumber(rect?.width) ?? 0));
  const oppositeY = clamp01((toFiniteNumber(rect?.y) ?? 0) + (toFiniteNumber(rect?.height) ?? 0));
  return {
    left: Math.min(anchorX, oppositeX),
    top: Math.min(anchorY, oppositeY),
    right: Math.max(anchorX, oppositeX),
    bottom: Math.max(anchorY, oppositeY),
  };
}

function isInsideBounds(point: InkPoint, bounds: OrderedBounds): boolean {
  return (
    point.x >= bounds.left &&
    point.x <= bounds.right &&
    point.y >= bounds.top &&
    point.y <= bounds.bottom
  );
}

/**
 * Lasso hit test for a freehand stroke: the stroke is selected when at least one of its
 * points falls inside the (normalised, order-independent) selection rect.
 */
export function isStrokeInRect(stroke: InkStroke, rect: NormalizedRect): boolean {
  if (!stroke || !Array.isArray(stroke.points) || stroke.points.length === 0) return false;

  const bounds = orderedBounds(rect);
  if (bounds.right - bounds.left <= 0 || bounds.bottom - bounds.top <= 0) return false;

  return stroke.points.some((point) => isInsideBounds(point, bounds));
}

/**
 * Lasso hit test for a geometric shape: selected when its bounding rect overlaps the
 * selection rect with a positive area. Edge-touching shapes are not selected.
 */
export function isShapeInRect(shape: CanvasShape, rect: NormalizedRect): boolean {
  if (!shape || !shape.rect) return false;

  const selection = orderedBounds(rect);
  const bounds = orderedBounds(shape.rect);

  const overlapX = Math.min(selection.right, bounds.right) - Math.max(selection.left, bounds.left);
  const overlapY = Math.min(selection.bottom, bounds.bottom) - Math.max(selection.top, bounds.top);
  return overlapX > 0 && overlapY > 0;
}

/** Default eraser radius, in normalised page units (~1.2% of the page). */
export const DEFAULT_ERASER_THRESHOLD = 0.012;

function distanceBetween(a: InkPoint, b: InkPoint): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function distanceToSegment(point: InkPoint, start: InkPoint, end: InkPoint): number {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const lengthSquared = dx * dx + dy * dy;
  if (lengthSquared <= Number.EPSILON) return distanceBetween(point, start);

  const t = clampNumber(
    ((point.x - start.x) * dx + (point.y - start.y) * dy) / lengthSquared,
    0,
    1,
  );
  return Math.hypot(point.x - (start.x + t * dx), point.y - (start.y + t * dy));
}

/**
 * Stroke-eraser hit test: does the eraser point fall within `threshold` of the polyline?
 * A single-point stroke is treated as a dot.
 */
export function isPointNearStroke(
  pt: InkPoint,
  stroke: InkStroke,
  threshold: number = DEFAULT_ERASER_THRESHOLD,
): boolean {
  if (!pt || !stroke || !Array.isArray(stroke.points) || stroke.points.length === 0) return false;

  const raw = toFiniteNumber(threshold);
  const radius = raw !== null && raw >= 0 ? raw : DEFAULT_ERASER_THRESHOLD;

  const points = stroke.points;
  if (points.length === 1) return distanceBetween(pt, points[0]) <= radius;

  for (let index = 1; index < points.length; index += 1) {
    if (distanceToSegment(pt, points[index - 1], points[index]) <= radius) return true;
  }
  return false;
}

/**
 * Translate a stroke by `(dx, dy)` in normalised space. Points are clamped into `[0..1]`, so a
 * stroke dragged past the page edge is flattened against it instead of vanishing.
 */
export function translateInkStroke(stroke: InkStroke, dx: number, dy: number): InkStroke {
  const deltaX = toFiniteNumber(dx) ?? 0;
  const deltaY = toFiniteNumber(dy) ?? 0;
  const points = Array.isArray(stroke?.points) ? stroke.points : [];

  return {
    ...stroke,
    points: points.map((point) => {
      const baseX = clamp01(point?.x);
      const baseY = clamp01(point?.y);
      return {
        x: clampNumber(baseX + deltaX, 0, 1),
        y: clampNumber(baseY + deltaY, 0, 1),
      };
    }),
  };
}

function sanitizeInkStroke(raw: unknown, docId: string): InkStroke | null {
  if (!isRecord(raw)) return null;
  const id = toName(raw['id'], '');
  if (!id) return null;

  const rawPoints = Array.isArray(raw['points']) ? raw['points'] : [];
  const points = rawPoints
    .map((point) => normalizeInkPoint(point))
    .filter((point): point is InkPoint => point !== null);
  if (points.length === 0) return null;

  const width = toFiniteNumber(raw['width']);
  const opacity = toFiniteNumber(raw['opacity']);
  const layerId = toName(raw['layerId'], '');

  const stroke: InkStroke = {
    id,
    docId,
    pageNumber: toPageNumber(raw['pageNumber']),
    color: toColor(raw['color']),
    width: width !== null && width > 0 ? width : 2,
    opacity: opacity !== null ? clampNumber(opacity, 0, 1) : 1,
    points,
    createdAt: toTimestamp(raw['createdAt']),
  };

  const brush = raw['brush'];
  if (typeof brush === 'string' && (BRUSH_KINDS as readonly string[]).includes(brush)) {
    stroke.brush = brush as BrushKind;
  }
  if (layerId) stroke.layerId = layerId;
  return stroke;
}

const compareInkStrokes: SortFn<InkStroke> = (a, b) =>
  a.pageNumber - b.pageNumber || a.createdAt - b.createdAt || a.id.localeCompare(b.id);

/** Every stroke in the StarNote ink working set, ordered by page then creation time. */
export function listStarNoteInkStrokes(docId: string): InkStroke[] {
  if (!docId) return [];
  return loadList(
    inkKey(docId),
    (raw) => sanitizeInkStroke(raw, docId),
    compareInkStrokes,
  );
}

/**
 * Replace the whole StarNote ink working set of one document - the write side of lasso moves
 * and stroke erasing. Degenerate strokes (no valid point) are dropped, points are clamped and
 * every stroke is re-stamped with `docId`, so the store can never straddle two documents.
 *
 * This writes the StarNote ink key only (`veritas-pdf:starnote:ink:<docId>`); the freehand
 * canvas keeps its own slot via `inkClipService`.
 */
export function replaceInkStrokes(docId: string, strokes: InkStroke[]): void {
  if (!docId) return;

  const sanitized: InkStroke[] = [];
  for (const candidate of strokes) {
    const stroke = sanitizeInkStroke(candidate, docId);
    if (stroke) sanitized.push(stroke);
  }
  persistList(inkKey(docId), sanitized, compareInkStrokes);
}
