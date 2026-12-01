/**
 * VeritasPDF - Ink (handwriting) & screenshot clip persistence.
 *
 * Both artifact kinds are document-scoped, small and hot-path read, so they live in
 * `localStorage` rather than IndexedDB:
 *   key `veritas-pdf:ink:<docId>`   -> InkStroke[]
 *   key `veritas-pdf:clips:<docId>` -> PdfImageClip[]
 *
 * Every read is sanitised against the shared contract (normalised [0..1] geometry, finite
 * numbers, string ids) so a corrupted or hand-edited payload can never poison the renderer.
 * When `localStorage` is missing or throws (jsdom, private webview, quota), the service keeps
 * a module-level in-memory mirror so the current session still works - it just forgets on reload.
 */

import type { InkPoint, InkStroke, NormalizedRect, PdfImageClip } from '../types';

/* -------------------------------------------------------------------------- */
/* Storage plumbing                                                           */
/* -------------------------------------------------------------------------- */

const INK_PREFIX = 'veritas-pdf:ink:';
const CLIP_PREFIX = 'veritas-pdf:clips:';

/** Session mirror used when `localStorage` is unavailable or write-restricted. */
const memoryInk = new Map<string, InkStroke[]>();
const memoryClips = new Map<string, PdfImageClip[]>();

function storageBackend(): Storage | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const probe = '__veritas_pdf_ink_probe__';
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
    // Quota / private mode: the in-memory mirror below still serves this session.
  }
}

/** Drop every cached stroke/clip. Intended for unit tests and a "reset local data" action. */
export function resetInkClipStateForTests(): void {
  memoryInk.clear();
  memoryClips.clear();
  const backend = storageBackend();
  if (!backend) return;
  try {
    const doomed: string[] = [];
    for (let index = 0; index < backend.length; index += 1) {
      const key = backend.key(index);
      if (key && (key.startsWith(INK_PREFIX) || key.startsWith(CLIP_PREFIX))) doomed.push(key);
    }
    for (const key of doomed) backend.removeItem(key);
  } catch {
    // Ignore: nothing removable.
  }
}

/* -------------------------------------------------------------------------- */
/* Value guards & normalisation                                               */
/* -------------------------------------------------------------------------- */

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

function clamp01(value: unknown): number {
  const numeric = toFiniteNumber(value);
  if (numeric === null) return 0;
  if (numeric < 0) return 0;
  if (numeric > 1) return 1;
  return numeric;
}

function normalizePoint(point: unknown): InkPoint | null {
  if (!isRecord(point)) return null;
  const x = toFiniteNumber(point['x']);
  const y = toFiniteNumber(point['y']);
  if (x === null || y === null) return null;
  return { x: clamp01(x), y: clamp01(y) };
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

function normalizeStroke(candidate: unknown): InkStroke | null {
  if (!isRecord(candidate)) return null;

  const id = typeof candidate['id'] === 'string' ? candidate['id'] : '';
  if (!id) return null;

  const pageNumber = toFiniteNumber(candidate['pageNumber']);
  if (pageNumber === null) return null;

  const rawPoints = Array.isArray(candidate['points']) ? candidate['points'] : [];
  const points = rawPoints
    .map((point) => normalizePoint(point))
    .filter((point): point is InkPoint => point !== null);
  if (points.length === 0) return null;

  const width = toFiniteNumber(candidate['width']);
  const opacity = toFiniteNumber(candidate['opacity']);
  const createdAt = toFiniteNumber(candidate['createdAt']);

  return {
    id,
    docId: typeof candidate['docId'] === 'string' ? candidate['docId'] : '',
    pageNumber: Math.max(1, Math.floor(pageNumber)),
    color:
      typeof candidate['color'] === 'string' && candidate['color'] ? candidate['color'] : '#e5484d',
    width: width !== null && width > 0 ? width : 2,
    opacity: opacity !== null ? clamp01(opacity) : 1,
    points,
    createdAt: createdAt !== null && createdAt > 0 ? createdAt : Date.now(),
  };
}

function normalizeClip(candidate: unknown): PdfImageClip | null {
  if (!isRecord(candidate)) return null;

  const id = typeof candidate['id'] === 'string' ? candidate['id'] : '';
  if (!id) return null;

  const pageNumber = toFiniteNumber(candidate['pageNumber']);
  if (pageNumber === null) return null;

  const createdAt = toFiniteNumber(candidate['createdAt']);

  return {
    id,
    docId: typeof candidate['docId'] === 'string' ? candidate['docId'] : '',
    pageNumber: Math.max(1, Math.floor(pageNumber)),
    rect: normalizeRect(candidate['rect']),
    dataUrl: typeof candidate['dataUrl'] === 'string' ? candidate['dataUrl'] : '',
    caption: typeof candidate['caption'] === 'string' ? candidate['caption'] : '',
    createdAt: createdAt !== null && createdAt > 0 ? createdAt : Date.now(),
  };
}

function sortStrokes(strokes: InkStroke[]): InkStroke[] {
  return [...strokes].sort(
    (a, b) => a.pageNumber - b.pageNumber || a.createdAt - b.createdAt || a.id.localeCompare(b.id),
  );
}

function sortClips(clips: PdfImageClip[]): PdfImageClip[] {
  return [...clips].sort(
    (a, b) => a.pageNumber - b.pageNumber || a.createdAt - b.createdAt || a.id.localeCompare(b.id),
  );
}

/* -------------------------------------------------------------------------- */
/* Ink strokes                                                                */
/* -------------------------------------------------------------------------- */

function loadInk(docId: string): InkStroke[] {
  const stored = readRaw(`${INK_PREFIX}${docId}`);
  if (!Array.isArray(stored)) return sortStrokes(memoryInk.get(docId) ?? []);

  const strokes: InkStroke[] = [];
  for (const candidate of stored) {
    const stroke = normalizeStroke(candidate);
    if (stroke && stroke.docId === docId) strokes.push(stroke);
  }
  const sorted = sortStrokes(strokes);
  memoryInk.set(docId, sorted);
  return [...sorted];
}

function persistInk(docId: string, strokes: InkStroke[]): InkStroke[] {
  const sorted = sortStrokes(strokes);
  memoryInk.set(docId, sorted);
  writeRaw(`${INK_PREFIX}${docId}`, sorted);
  return [...sorted];
}

/** Every stroke of one document, ordered by page then creation time. */
export function listInkStrokes(docId: string): InkStroke[] {
  if (!docId) return [];
  return loadInk(docId);
}

/** Create or replace one stroke (matched by `id`); returns the document's full stroke list. */
export function saveInkStroke(stroke: InkStroke): InkStroke[] {
  const normalized = normalizeStroke(stroke);
  if (!normalized) return [];

  const docId = normalized.docId;
  if (!docId) return [];

  const strokes = loadInk(docId).filter((existing) => existing.id !== normalized.id);
  strokes.push(normalized);
  return persistInk(docId, strokes);
}

/** Remove the most recently created stroke on one page; returns the remaining strokes. */
export function undoLastInkStroke(docId: string, pageNumber: number): InkStroke[] {
  if (!docId) return [];
  const strokes = loadInk(docId);
  const targetPage = Math.max(1, Math.floor(toFiniteNumber(pageNumber) ?? 1));

  let lastIndex = -1;
  for (let index = 0; index < strokes.length; index += 1) {
    const current = strokes[index];
    if (current.pageNumber !== targetPage) continue;
    if (lastIndex === -1) {
      lastIndex = index;
      continue;
    }
    const previous = strokes[lastIndex];
    const isLater =
      current.createdAt > previous.createdAt ||
      (current.createdAt === previous.createdAt && current.id.localeCompare(previous.id) > 0);
    if (isLater) lastIndex = index;
  }

  if (lastIndex === -1) return [...strokes];

  const remaining = strokes.filter((_, index) => index !== lastIndex);
  return persistInk(docId, remaining);
}

/** Wipe every stroke on one page; returns the remaining strokes. */
export function clearPageInkStrokes(docId: string, pageNumber: number): InkStroke[] {
  if (!docId) return [];
  const targetPage = Math.max(1, Math.floor(toFiniteNumber(pageNumber) ?? 1));
  const remaining = loadInk(docId).filter((stroke) => stroke.pageNumber !== targetPage);
  return persistInk(docId, remaining);
}

/* -------------------------------------------------------------------------- */
/* Image clips                                                                */
/* -------------------------------------------------------------------------- */

function loadClips(docId: string): PdfImageClip[] {
  const stored = readRaw(`${CLIP_PREFIX}${docId}`);
  if (!Array.isArray(stored)) return sortClips(memoryClips.get(docId) ?? []);

  const clips: PdfImageClip[] = [];
  for (const candidate of stored) {
    const clip = normalizeClip(candidate);
    if (clip && clip.docId === docId) clips.push(clip);
  }
  const sorted = sortClips(clips);
  memoryClips.set(docId, sorted);
  return [...sorted];
}

function persistClips(docId: string, clips: PdfImageClip[]): PdfImageClip[] {
  const sorted = sortClips(clips);
  memoryClips.set(docId, sorted);
  writeRaw(`${CLIP_PREFIX}${docId}`, sorted);
  return [...sorted];
}

/** Every image clip of one document, ordered by page then creation time. */
export function listImageClips(docId: string): PdfImageClip[] {
  if (!docId) return [];
  return loadClips(docId);
}

/** Create or replace one clip (matched by `id`); returns the document's full clip list. */
export function saveImageClip(clip: PdfImageClip): PdfImageClip[] {
  const normalized = normalizeClip(clip);
  if (!normalized) return [];

  const docId = normalized.docId;
  if (!docId) return [];

  const clips = loadClips(docId).filter((existing) => existing.id !== normalized.id);
  clips.push(normalized);
  return persistClips(docId, clips);
}

/** Retitle one clip; unknown ids leave the list untouched. */
export function updateImageClipCaption(
  docId: string,
  clipId: string,
  caption: string,
): PdfImageClip[] {
  if (!docId) return [];
  const clips = loadClips(docId);
  let changed = false;

  const next = clips.map((clip) => {
    if (clip.id !== clipId) return clip;
    changed = true;
    return { ...clip, caption: typeof caption === 'string' ? caption : '' };
  });

  if (!changed) return [...clips];
  return persistClips(docId, next);
}

/** Delete one clip; returns the remaining clips. */
export function deleteImageClip(docId: string, clipId: string): PdfImageClip[] {
  if (!docId) return [];
  const clips = loadClips(docId).filter((clip) => clip.id !== clipId);
  return persistClips(docId, clips);
}

/* -------------------------------------------------------------------------- */
/* Canvas cropping                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Crop a normalised [0..1] region out of an already-rendered PDF page canvas and return it as
 * a PNG data URL. The rect is clamped to `[0..1]` and then to the pixel bounds of the source
 * canvas, so a selection that runs past the page edge still yields a valid image.
 *
 * Returns `null` when the canvas has no pixels, the rect collapses to zero area, a 2D context
 * is unavailable, or the environment refuses `toDataURL` (jsdom without the canvas package).
 */
export function cropCanvasRegionToDataUrl(
  canvas: HTMLCanvasElement,
  rect: NormalizedRect,
): string | null {
  if (!canvas) return null;

  const sourceWidth = Math.floor(toFiniteNumber(canvas.width) ?? 0);
  const sourceHeight = Math.floor(toFiniteNumber(canvas.height) ?? 0);
  if (sourceWidth <= 0 || sourceHeight <= 0) return null;

  const normalized = normalizeRect(rect);

  const left = Math.min(sourceWidth, Math.round(normalized.x * sourceWidth));
  const top = Math.min(sourceHeight, Math.round(normalized.y * sourceHeight));
  const right = Math.min(sourceWidth, Math.round((normalized.x + normalized.width) * sourceWidth));
  const bottom = Math.min(
    sourceHeight,
    Math.round((normalized.y + normalized.height) * sourceHeight),
  );

  const width = right - left;
  const height = bottom - top;
  if (width <= 0 || height <= 0) return null;

  try {
    const ownerDocument =
      canvas.ownerDocument ?? (typeof document === 'undefined' ? null : document);
    if (!ownerDocument) return null;

    const target = ownerDocument.createElement('canvas');
    target.width = width;
    target.height = height;

    const context = target.getContext('2d');
    if (!context) return null;

    context.drawImage(canvas, left, top, width, height, 0, 0, width, height);
    const dataUrl = target.toDataURL('image/png');
    return typeof dataUrl === 'string' && dataUrl.startsWith('data:image/') ? dataUrl : null;
  } catch {
    return null;
  }
}
