/**
 * Unit tests for the modular feature registry and the ink / screenshot-clip persistence service.
 * Runner: `pnpm vitest run src/services/modularFeatures.test.ts` (jsdom environment).
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FeatureFlags, InkStroke, PdfImageClip } from '../types';
import {
  countEnabledFeatures,
  DEFAULT_FEATURE_FLAGS,
  FEATURE_CATALOG,
  FEATURE_PRESETS,
  resolveFeatureFlags,
} from './featureFlags';
import {
  clearPageInkStrokes,
  cropCanvasRegionToDataUrl,
  deleteImageClip,
  listImageClips,
  listInkStrokes,
  resetInkClipStateForTests,
  saveImageClip,
  saveInkStroke,
  undoLastInkStroke,
  updateImageClipCaption,
} from './inkClipService';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const DOC = 'doc_demo';
const OTHER_DOC = 'doc_other';

const FLAG_KEYS = Object.keys(DEFAULT_FEATURE_FLAGS) as (keyof FeatureFlags)[];

/** The seven StarNote switches added on top of the original 22 modules. */
const STARMOTE_FLAG_KEYS = [
  'studyTape',
  'pdfMarginExpand',
  'noteLayers',
  'laserPointer',
  'lassoAndShapes',
  'audioNotes',
  'stickers',
] as (keyof FeatureFlags)[];

function makeStroke(overrides: Partial<InkStroke> = {}): InkStroke {
  return {
    id: 'stroke_1',
    docId: DOC,
    pageNumber: 1,
    color: '#e5484d',
    width: 2,
    opacity: 1,
    points: [
      { x: 0.12, y: 0.34 },
      { x: 0.2, y: 0.4 },
    ],
    createdAt: 1735660800000,
    ...overrides,
  };
}

function makeClip(overrides: Partial<PdfImageClip> = {}): PdfImageClip {
  return {
    id: 'clip_1',
    docId: DOC,
    pageNumber: 1,
    rect: { x: 0.1, y: 0.2, width: 0.3, height: 0.2 },
    dataUrl: 'data:image/png;base64,AAAA',
    caption: '图 1 示意',
    createdAt: 1735660800000,
    ...overrides,
  };
}

beforeEach(() => {
  resetInkClipStateForTests();
});

/* -------------------------------------------------------------------------- */
/* Feature registry                                                           */
/* -------------------------------------------------------------------------- */

describe('featureFlags', () => {
  it('exposes all 29 flags in DEFAULT_FEATURE_FLAGS, all enabled', () => {
    expect(FLAG_KEYS).toHaveLength(29);
    for (const key of FLAG_KEYS) {
      expect(DEFAULT_FEATURE_FLAGS[key]).toBe(true);
    }
    expect(countEnabledFeatures(DEFAULT_FEATURE_FLAGS)).toBe(29);
  });

  it('registers the cloud sync / vocabulary book / auto scroll trio', () => {
    for (const key of ['cloudSync', 'vocabularyBook', 'autoScroll'] as (keyof FeatureFlags)[]) {
      expect(FLAG_KEYS).toContain(key);
      expect(DEFAULT_FEATURE_FLAGS[key]).toBe(true);
      expect(FEATURE_CATALOG.filter((meta) => meta.key === key)).toHaveLength(1);

      const [meta] = FEATURE_CATALOG.filter((entry) => entry.key === key);
      expect(meta.label.trim().length).toBeGreaterThan(0);
      expect(meta.description.trim().length).toBeGreaterThan(0);

      // The settings modal renders flags per category, so the trio must land in
      // an existing bucket instead of a new (unrendered) one.
      expect(['reading', 'translation', 'ai-knowledge', 'study']).toContain(meta.category);

      expect(FEATURE_PRESETS.all.flags[key]).toBe(true);
    }
  });

  it('registers the seven StarNote switches under the study category', () => {
    expect(STARMOTE_FLAG_KEYS).toHaveLength(7);

    for (const key of STARMOTE_FLAG_KEYS) {
      expect(FLAG_KEYS).toContain(key);
      expect(DEFAULT_FEATURE_FLAGS[key]).toBe(true);

      const matches = FEATURE_CATALOG.filter((meta) => meta.key === key);
      expect(matches).toHaveLength(1);

      const [meta] = matches;
      expect(meta.category).toBe('study');
      expect(meta.label.trim().length).toBeGreaterThan(0);
      expect(meta.description.trim().length).toBeGreaterThan(0);
      expect(meta.label).toMatch(/[\u4e00-\u9fa5]/u);

      expect(FEATURE_PRESETS.all.flags[key]).toBe(true);
      expect(FEATURE_PRESETS.minimal.flags[key]).toBe(false);
    }
  });

  it('gives every StarNote switch a distinct descriptive label', () => {
    const labels = STARMOTE_FLAG_KEYS.map(
      (key) => FEATURE_CATALOG.find((meta) => meta.key === key)?.label ?? '',
    );

    expect(new Set(labels).size).toBe(STARMOTE_FLAG_KEYS.length);
    for (const label of labels) {
      expect(label.length).toBeGreaterThanOrEqual(2);
      expect(label).not.toBe('功能');
    }
  });

  it('covers every DEFAULT_FEATURE_FLAGS key in FEATURE_CATALOG exactly once', () => {
    const catalogKeys = FEATURE_CATALOG.map((meta) => meta.key);

    for (const key of FLAG_KEYS) {
      expect(catalogKeys).toContain(key);
    }
    expect(new Set(catalogKeys).size).toBe(catalogKeys.length);
    expect(catalogKeys).toHaveLength(29);
  });

  it('gives every catalog entry a non-empty Chinese label and description', () => {
    const categories = new Set(['reading', 'translation', 'ai-knowledge', 'study']);

    for (const meta of FEATURE_CATALOG) {
      expect(categories.has(meta.category)).toBe(true);
      expect(meta.label.trim().length).toBeGreaterThan(0);
      expect(meta.description.trim().length).toBeGreaterThan(0);
      expect(meta.label).toMatch(/[\u4e00-\u9fa5]/u);
    }
  });

  it('orders presets by enabled count: minimal < academic < all', () => {
    const minimal = countEnabledFeatures(FEATURE_PRESETS.minimal.flags);
    const academic = countEnabledFeatures(FEATURE_PRESETS.academic.flags);
    const all = countEnabledFeatures(FEATURE_PRESETS.all.flags);

    expect(minimal).toBeLessThan(academic);
    expect(academic).toBeLessThan(all);
    expect(minimal).toBe(4);
    expect(all).toBe(29);
  });

  it('keeps the minimal preset to the four distraction-free flags', () => {
    const enabled = FLAG_KEYS.filter((key) => FEATURE_PRESETS.minimal.flags[key]);

    expect(enabled.sort()).toEqual(
      ['bookmarksAndStats', 'eyeCareAndRotation', 'fullTextSearch', 'thumbnails'].sort(),
    );

    for (const heavy of [
      'annotations',
      'wordTranslation',
      'paragraphTranslation',
      'fullDocTranslation',
      'dualStyleCompare',
      'translationQA',
      'glossary',
      'aiPaperAssistant',
      'mindMap',
      'citations',
      'bilingualTts',
      'readingRuler',
      'pomodoroTimer',
      'inkDrawing',
      'screenshotClip',
      'cloudSync',
      'vocabularyBook',
      'autoScroll',
      ...STARMOTE_FLAG_KEYS,
    ] as (keyof FeatureFlags)[]) {
      expect(FEATURE_PRESETS.minimal.flags[heavy]).toBe(false);
    }
  });

  it('enables the rigorous academic translation stack in the academic preset', () => {
    for (const key of [
      'annotations',
      'wordTranslation',
      'paragraphTranslation',
      'fullDocTranslation',
      'translationQA',
      'glossary',
      'citations',
      'fullTextSearch',
      'thumbnails',
      'bookmarksAndStats',
      'eyeCareAndRotation',
      'screenshotClip',
      'vocabularyBook',
      'cloudSync',
      'autoScroll',
    ] as (keyof FeatureFlags)[]) {
      expect(FEATURE_PRESETS.academic.flags[key]).toBe(true);
    }

    expect(FEATURE_PRESETS.academic.flags.aiPaperAssistant).toBe(false);
    expect(FEATURE_PRESETS.academic.flags.mindMap).toBe(false);
    expect(FEATURE_PRESETS.academic.flags.pomodoroTimer).toBe(false);
    expect(FEATURE_PRESETS.academic.flags.inkDrawing).toBe(false);
    expect(FEATURE_PRESETS.academic.flags.dualStyleCompare).toBe(false);
    expect(FEATURE_PRESETS.academic.flags.bilingualTts).toBe(false);
  });

  it('ships the StarNote note-taking core inside the academic preset', () => {
    for (const key of [
      'noteLayers',
      'pdfMarginExpand',
      'studyTape',
      'lassoAndShapes',
    ] as (keyof FeatureFlags)[]) {
      expect(FEATURE_PRESETS.academic.flags[key]).toBe(true);
    }

    // Presentation / capture extras stay out of the focused reading preset.
    for (const key of ['laserPointer', 'audioNotes', 'stickers'] as (keyof FeatureFlags)[]) {
      expect(FEATURE_PRESETS.academic.flags[key]).toBe(false);
    }
  });

  it('describes every preset with a label and description', () => {
    for (const key of ['minimal', 'academic', 'all'] as const) {
      expect(FEATURE_PRESETS[key].label.trim().length).toBeGreaterThan(0);
      expect(FEATURE_PRESETS[key].description.trim().length).toBeGreaterThan(0);
      expect(Object.keys(FEATURE_PRESETS[key].flags)).toHaveLength(29);
    }
  });

  it('resolves missing partials to the all-on defaults', () => {
    expect(resolveFeatureFlags()).toEqual(DEFAULT_FEATURE_FLAGS);
    expect(resolveFeatureFlags(undefined)).toEqual(DEFAULT_FEATURE_FLAGS);
    expect(resolveFeatureFlags({})).toEqual(DEFAULT_FEATURE_FLAGS);
  });

  it('merges a partial over the defaults without dropping other keys', () => {
    const resolved = resolveFeatureFlags({ mindMap: false, inkDrawing: false });

    expect(resolved.mindMap).toBe(false);
    expect(resolved.inkDrawing).toBe(false);
    expect(resolved.annotations).toBe(true);
    expect(resolved.screenshotClip).toBe(true);
    expect(countEnabledFeatures(resolved)).toBe(27);

    // The defaults object itself must stay untouched.
    expect(DEFAULT_FEATURE_FLAGS.mindMap).toBe(true);
  });

  it('re-applies preset flags over a previously resolved set', () => {
    const resolved = resolveFeatureFlags({ ...FEATURE_PRESETS.minimal.flags, annotations: true });

    expect(resolved.annotations).toBe(true);
    expect(resolved.mindMap).toBe(false);
    expect(resolved.studyTape).toBe(false);
  });

  it('ignores non-boolean values smuggled in from persisted settings', () => {
    const polluted = { mindMap: 'yes', pomodoroTimer: 0 } as unknown as Partial<FeatureFlags>;
    const resolved = resolveFeatureFlags(polluted);

    expect(resolved.mindMap).toBe(true);
    expect(resolved.pomodoroTimer).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* Ink strokes                                                                */
/* -------------------------------------------------------------------------- */

describe('ink strokes', () => {
  it('starts empty and stays isolated per document', () => {
    expect(listInkStrokes(DOC)).toEqual([]);

    saveInkStroke(makeStroke());
    saveInkStroke(makeStroke({ id: 'stroke_2', docId: OTHER_DOC }));

    expect(listInkStrokes(DOC).map((stroke) => stroke.id)).toEqual(['stroke_1']);
    expect(listInkStrokes(OTHER_DOC).map((stroke) => stroke.id)).toEqual(['stroke_2']);
    expect(listInkStrokes('')).toEqual([]);
  });

  it('saves, lists and upserts strokes by id', () => {
    saveInkStroke(makeStroke({ id: 'stroke_a', createdAt: 1000 }));
    saveInkStroke(makeStroke({ id: 'stroke_b', pageNumber: 2, createdAt: 2000 }));

    let strokes = listInkStrokes(DOC);
    expect(strokes).toHaveLength(2);
    expect(strokes.map((stroke) => stroke.id)).toEqual(['stroke_a', 'stroke_b']);

    // Same id twice must replace, not duplicate.
    saveInkStroke(makeStroke({ id: 'stroke_a', color: '#2563eb', createdAt: 1000 }));
    strokes = listInkStrokes(DOC);
    expect(strokes).toHaveLength(2);
    expect(strokes.find((stroke) => stroke.id === 'stroke_a')?.color).toBe('#2563eb');
  });

  it('sorts strokes by page then creation time', () => {
    saveInkStroke(makeStroke({ id: 'p2_late', pageNumber: 2, createdAt: 5000 }));
    saveInkStroke(makeStroke({ id: 'p1_late', pageNumber: 1, createdAt: 4000 }));
    saveInkStroke(makeStroke({ id: 'p1_early', pageNumber: 1, createdAt: 1000 }));

    expect(listInkStrokes(DOC).map((stroke) => stroke.id)).toEqual([
      'p1_early',
      'p1_late',
      'p2_late',
    ]);
  });

  it('persists strokes in localStorage', () => {
    saveInkStroke(makeStroke({ id: 'persisted' }));

    const raw = globalThis.localStorage.getItem(`veritas-pdf:ink:${DOC}`);
    expect(raw).toBeTruthy();
    expect(JSON.parse(raw as string)).toHaveLength(1);
    expect(listInkStrokes(DOC).map((stroke) => stroke.id)).toEqual(['persisted']);
  });

  it('clamps out-of-range points and rejects degenerate strokes', () => {
    saveInkStroke(
      makeStroke({
        id: 'clamped',
        points: [
          { x: 1.8, y: -0.4 },
          { x: 0.5, y: 0.5 },
        ],
      }),
    );
    const [clamped] = listInkStrokes(DOC);
    expect(clamped.points).toEqual([
      { x: 1, y: 0 },
      { x: 0.5, y: 0.5 },
    ]);

    expect(saveInkStroke(makeStroke({ id: 'no_points', points: [] }))).toEqual([]);
    expect(listInkStrokes(DOC)).toHaveLength(1);
  });

  it('undoes only the newest stroke on the requested page', () => {
    saveInkStroke(makeStroke({ id: 'p1_old', pageNumber: 1, createdAt: 1000 }));
    saveInkStroke(makeStroke({ id: 'p1_new', pageNumber: 1, createdAt: 3000 }));
    saveInkStroke(makeStroke({ id: 'p2_only', pageNumber: 2, createdAt: 2000 }));

    const afterUndo = undoLastInkStroke(DOC, 1);
    expect(afterUndo.map((stroke) => stroke.id)).toEqual(['p1_old', 'p2_only']);
    expect(afterUndo.some((stroke) => stroke.id === 'p1_new')).toBe(false);
    expect(listInkStrokes(DOC).map((stroke) => stroke.id)).toEqual(['p1_old', 'p2_only']);

    // Undo on an empty page is a no-op.
    expect(undoLastInkStroke(DOC, 9)).toHaveLength(2);
  });

  it('clears one page and keeps the other pages intact', () => {
    saveInkStroke(makeStroke({ id: 'p1_a', pageNumber: 1 }));
    saveInkStroke(makeStroke({ id: 'p1_b', pageNumber: 1 }));
    saveInkStroke(makeStroke({ id: 'p3_a', pageNumber: 3 }));

    const remaining = clearPageInkStrokes(DOC, 1);
    expect(remaining.map((stroke) => stroke.id)).toEqual(['p3_a']);
    expect(listInkStrokes(DOC).map((stroke) => stroke.id)).toEqual(['p3_a']);

    expect(clearPageInkStrokes(DOC, 42)).toHaveLength(1);
  });

  it('survives a corrupted localStorage payload', () => {
    globalThis.localStorage.setItem(`veritas-pdf:ink:${DOC}`, '{not json');
    expect(listInkStrokes(DOC)).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* Image clips                                                                */
/* -------------------------------------------------------------------------- */

describe('image clips', () => {
  it('saves, lists and updates captions', () => {
    expect(listImageClips(DOC)).toEqual([]);

    saveImageClip(makeClip({ id: 'clip_a', createdAt: 1000 }));
    saveImageClip(makeClip({ id: 'clip_b', pageNumber: 2, createdAt: 2000 }));

    expect(listImageClips(DOC).map((clip) => clip.id)).toEqual(['clip_a', 'clip_b']);

    const updated = updateImageClipCaption(DOC, 'clip_b', '图 2 实验结果');
    expect(updated.find((clip) => clip.id === 'clip_b')?.caption).toBe('图 2 实验结果');
    expect(updated.find((clip) => clip.id === 'clip_a')?.caption).toBe('图 1 示意');

    // Unknown ids leave the list untouched.
    expect(updateImageClipCaption(DOC, 'missing', 'x')).toEqual(updated);
  });

  it('upserts clips by id and keeps documents isolated', () => {
    saveImageClip(makeClip({ id: 'clip_a', caption: '第一版' }));
    saveImageClip(makeClip({ id: 'clip_a', caption: '第二版' }));
    saveImageClip(makeClip({ id: 'clip_other', docId: OTHER_DOC }));

    const clips = listImageClips(DOC);
    expect(clips).toHaveLength(1);
    expect(clips[0].caption).toBe('第二版');
    expect(listImageClips(OTHER_DOC).map((clip) => clip.id)).toEqual(['clip_other']);
    expect(listImageClips('')).toEqual([]);
  });

  it('deletes one clip and leaves the rest', () => {
    saveImageClip(makeClip({ id: 'clip_a', createdAt: 1000 }));
    saveImageClip(makeClip({ id: 'clip_b', createdAt: 2000 }));

    const remaining = deleteImageClip(DOC, 'clip_a');
    expect(remaining.map((clip) => clip.id)).toEqual(['clip_b']);
    expect(listImageClips(DOC).map((clip) => clip.id)).toEqual(['clip_b']);

    expect(deleteImageClip(DOC, 'nope').map((clip) => clip.id)).toEqual(['clip_b']);
  });

  it('clamps clip rects into [0..1] on save', () => {
    saveImageClip(makeClip({ id: 'clamped', rect: { x: -0.5, y: 0.4, width: 3, height: 0.1 } }));

    expect(listImageClips(DOC)[0].rect).toEqual({ x: 0, y: 0.4, width: 1, height: 0.1 });
  });
});

/* -------------------------------------------------------------------------- */
/* Canvas cropping                                                            */
/* -------------------------------------------------------------------------- */

describe('cropCanvasRegionToDataUrl', () => {
  const prototype = HTMLCanvasElement.prototype as unknown as {
    getContext: (...args: unknown[]) => unknown;
    toDataURL: (...args: unknown[]) => string;
  };
  const originalGetContext = prototype.getContext;
  const originalToDataUrl = prototype.toDataURL;

  const drawImage = vi.fn();

  beforeEach(() => {
    drawImage.mockClear();
    prototype.getContext = () => ({ drawImage }) as unknown;
    prototype.toDataURL = () => 'data:image/png;base64,STUB';
  });

  afterAll(() => {
    prototype.getContext = originalGetContext;
    prototype.toDataURL = originalToDataUrl;
  });

  function makeCanvas(width: number, height: number): HTMLCanvasElement {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }

  it('crops the normalised rect into a PNG data URL', () => {
    const canvas = makeCanvas(200, 100);
    const dataUrl = cropCanvasRegionToDataUrl(canvas, {
      x: 0.1,
      y: 0.2,
      width: 0.25,
      height: 0.5,
    });

    expect(dataUrl).toBe('data:image/png;base64,STUB');
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(drawImage).toHaveBeenCalledWith(canvas, 20, 20, 50, 50, 0, 0, 50, 50);
  });

  it('clamps a rect that overflows the canvas bounds', () => {
    const canvas = makeCanvas(200, 100);
    const dataUrl = cropCanvasRegionToDataUrl(canvas, {
      x: 0.9,
      y: 0.9,
      width: 0.5,
      height: 0.5,
    });

    expect(dataUrl).toBe('data:image/png;base64,STUB');
    expect(drawImage).toHaveBeenCalledWith(canvas, 180, 90, 20, 10, 0, 0, 20, 10);
  });

  it('returns null for empty canvases and zero-area rects', () => {
    expect(
      cropCanvasRegionToDataUrl(makeCanvas(0, 0), { x: 0, y: 0, width: 1, height: 1 }),
    ).toBeNull();
    expect(
      cropCanvasRegionToDataUrl(makeCanvas(100, 100), { x: 0.5, y: 0.5, width: 0, height: 0 }),
    ).toBeNull();
  });

  it('returns null instead of throwing when the 2D context is unavailable', () => {
    prototype.getContext = () => null;

    expect(
      cropCanvasRegionToDataUrl(makeCanvas(100, 100), { x: 0, y: 0, width: 1, height: 1 }),
    ).toBeNull();
  });
});
