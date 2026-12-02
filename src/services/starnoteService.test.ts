/**
 * Unit tests for the StarNote persistence & geometry service.
 * Runner: `pnpm vitest run src/services/starnoteService.test.ts` (jsdom environment).
 */

import { beforeEach, describe, expect, it } from 'vitest';

import type {
  AudioMemo,
  CanvasShape,
  CanvasSticker,
  CanvasTextBox,
  InkStroke,
  StudyTape,
} from '../types';
import {
  ACADEMIC_STICKERS,
  DEFAULT_ERASER_THRESHOLD,
  DEFAULT_MARGIN_CONFIG,
  DEFAULT_NOTE_LAYERS,
  DEFAULT_PEN_BOX,
  MARGIN_PRESETS,
  addNoteLayer,
  deleteAudioMemo,
  deleteCanvasShape,
  deleteCanvasSticker,
  deleteCanvasTextBox,
  deleteNoteLayer,
  deleteStudyTape,
  isPointNearStroke,
  isShapeInRect,
  isStrokeInRect,
  listAudioMemos,
  listCanvasShapes,
  listCanvasStickers,
  listCanvasTextBoxes,
  listNoteLayers,
  listPenPresets,
  listStarNoteInkStrokes,
  listStudyTapes,
  loadMarginConfig,
  moveCanvasShape,
  moveCanvasSticker,
  recolorCanvasShape,
  replaceInkStrokes,
  resetStarNoteStateForTests,
  resetStudyTapeReveals,
  saveAudioMemo,
  saveCanvasShape,
  saveCanvasSticker,
  saveCanvasTextBox,
  saveMarginConfig,
  saveNoteLayers,
  savePenPresets,
  saveStudyTape,
  setAllTapesRevealed,
  toggleLayerLock,
  toggleLayerVisibility,
  toggleStudyTapeReveal,
  translateInkStroke,
  updateCanvasTextBox,
} from './starnoteService';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const DOC = 'doc_star';
const OTHER_DOC = 'doc_other';
const BASE_TIME = 1735660800000;

function makeTape(overrides: Partial<StudyTape> = {}): StudyTape {
  return {
    id: 'tape_1',
    docId: DOC,
    pageNumber: 1,
    layerId: 'layer-tape',
    rect: { x: 0.2, y: 0.2, width: 0.4, height: 0.06 },
    style: 'grid-blue',
    revealed: false,
    createdAt: BASE_TIME,
    ...overrides,
  };
}

function makeShape(overrides: Partial<CanvasShape> = {}): CanvasShape {
  return {
    id: 'shape_1',
    docId: DOC,
    pageNumber: 1,
    layerId: 'layer-main',
    kind: 'rect',
    rect: { x: 0.1, y: 0.2, width: 0.3, height: 0.2 },
    color: '#dc2626',
    width: 2,
    createdAt: BASE_TIME,
    ...overrides,
  };
}

function makeTextBox(overrides: Partial<CanvasTextBox> = {}): CanvasTextBox {
  return {
    id: 'box_1',
    docId: DOC,
    pageNumber: 1,
    layerId: 'layer-main',
    x: 0.2,
    y: 0.3,
    width: 0.4,
    text: '结论：方法有效',
    color: '#1e293b',
    fontSize: 14,
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
    ...overrides,
  };
}

function makeSticker(overrides: Partial<CanvasSticker> = {}): CanvasSticker {
  return {
    id: 'sticker_instance_1',
    docId: DOC,
    pageNumber: 1,
    layerId: 'layer-main',
    x: 0.5,
    y: 0.6,
    stickerId: 'sticker-key-point',
    emoji: '⭐',
    label: '重点',
    scale: 1,
    createdAt: BASE_TIME,
    ...overrides,
  };
}

function makeMemo(overrides: Partial<AudioMemo> = {}): AudioMemo {
  return {
    id: 'memo_1',
    docId: DOC,
    pageNumber: 1,
    title: '第三章讲解',
    durationSec: 42.5,
    dataUrl: 'data:audio/webm;base64,AAAA',
    mimeType: 'audio/webm',
    createdAt: BASE_TIME,
    ...overrides,
  };
}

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
    createdAt: BASE_TIME,
    ...overrides,
  };
}

beforeEach(() => {
  resetStarNoteStateForTests();
});

/* -------------------------------------------------------------------------- */
/* Constants & presets                                                        */
/* -------------------------------------------------------------------------- */

describe('StarNote constants', () => {
  it('ships the three canonical note layers in order', () => {
    expect(DEFAULT_NOTE_LAYERS.map((layer) => layer.id)).toEqual([
      'layer-main',
      'layer-exercise',
      'layer-tape',
    ]);
    expect(DEFAULT_NOTE_LAYERS.map((layer) => layer.name)).toEqual([
      '主笔记层',
      '刷题解答层',
      '背书胶带层',
    ]);
    expect(DEFAULT_NOTE_LAYERS.map((layer) => layer.order)).toEqual([0, 1, 2]);
    expect(DEFAULT_NOTE_LAYERS.every((layer) => layer.visible && !layer.locked)).toBe(true);
  });

  it('ships the five pen-box presets with the documented colours and widths', () => {
    expect(DEFAULT_PEN_BOX).toHaveLength(5);

    const byName = new Map(DEFAULT_PEN_BOX.map((pen) => [pen.name, pen]));
    expect(byName.get('钢笔黑')).toMatchObject({
      color: '#1e293b',
      width: 2.4,
      brush: 'fountain',
    });
    expect(byName.get('圆珠笔蓝')).toMatchObject({
      color: '#2563eb',
      width: 2.2,
      brush: 'ballpoint',
    });
    expect(byName.get('虚线红')).toMatchObject({
      color: '#dc2626',
      width: 2.2,
      brush: 'dashed',
    });
    expect(byName.get('荧光黄')).toMatchObject({
      color: '#facc15',
      width: 14,
      opacity: 0.38,
      brush: 'highlighter',
    });
    expect(byName.get('荧光绿')).toMatchObject({
      color: '#34d399',
      width: 14,
      opacity: 0.38,
      brush: 'highlighter',
    });

    expect(new Set(DEFAULT_PEN_BOX.map((pen) => pen.id)).size).toBe(5);
  });

  it('defaults the PDF margin to no extra surface', () => {
    expect(DEFAULT_MARGIN_CONFIG).toEqual({
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
      pattern: 'blank',
    });
  });

  it('offers the four margin presets with distinct keys, labels and patterns', () => {
    expect(MARGIN_PRESETS).toHaveLength(4);
    expect(MARGIN_PRESETS.map((preset) => preset.label)).toEqual([
      '无留白',
      '康奈尔右侧40%网格',
      '四周20%点阵',
      '底部35%横线',
    ]);
    expect(MARGIN_PRESETS.map((preset) => preset.config.pattern)).toEqual([
      'blank',
      'grid',
      'dots',
      'ruled',
    ]);
    expect(new Set(MARGIN_PRESETS.map((preset) => preset.key)).size).toBe(4);

    const cornell = MARGIN_PRESETS.find((preset) => preset.key === 'cornell-right-grid');
    expect(cornell?.config).toEqual({ top: 0, right: 0.4, bottom: 0, left: 0, pattern: 'grid' });

    const dots = MARGIN_PRESETS.find((preset) => preset.key === 'dots-all-around');
    expect(dots?.config).toEqual({ top: 0.2, right: 0.2, bottom: 0.2, left: 0.2, pattern: 'dots' });

    const ruled = MARGIN_PRESETS.find((preset) => preset.key === 'ruled-bottom');
    expect(ruled?.config).toEqual({ top: 0, right: 0, bottom: 0.35, left: 0, pattern: 'ruled' });

    // No preset may exceed the 60% per-side clamp.
    for (const preset of MARGIN_PRESETS) {
      for (const ratio of [
        preset.config.top,
        preset.config.right,
        preset.config.bottom,
        preset.config.left,
      ]) {
        expect(ratio).toBeGreaterThanOrEqual(0);
        expect(ratio).toBeLessThanOrEqual(0.6);
      }
    }
  });

  it('ships the ten academic stickers with unique ids and emojis', () => {
    expect(ACADEMIC_STICKERS).toHaveLength(10);
    expect(ACADEMIC_STICKERS.map((sticker) => sticker.label)).toEqual([
      '重点',
      '易错',
      '灵感',
      '已掌握',
      '存疑',
      '必考',
      '待复盘',
      '公式',
      '图表',
      '结论',
    ]);
    expect(new Set(ACADEMIC_STICKERS.map((sticker) => sticker.id)).size).toBe(10);
    for (const sticker of ACADEMIC_STICKERS) {
      expect(sticker.emoji.trim().length).toBeGreaterThan(0);
      expect(sticker.id.startsWith('sticker-')).toBe(true);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Note layers                                                                */
/* -------------------------------------------------------------------------- */

describe('note layers', () => {
  it('seeds the three defaults on first read and persists them', () => {
    expect(listNoteLayers(DOC)).toEqual(DEFAULT_NOTE_LAYERS);

    const raw = globalThis.localStorage.getItem(`veritas-pdf:starnote:layers:${DOC}`);
    expect(raw).toBeTruthy();
    expect(JSON.parse(raw as string)).toHaveLength(3);
  });

  it('keeps layers isolated per document and rejects an empty docId', () => {
    listNoteLayers(DOC);
    toggleLayerVisibility(DOC, 'layer-main');

    expect(listNoteLayers(DOC).find((layer) => layer.id === 'layer-main')?.visible).toBe(false);
    expect(listNoteLayers(OTHER_DOC).find((layer) => layer.id === 'layer-main')?.visible).toBe(
      true,
    );
    expect(listNoteLayers('')).toEqual([]);
  });

  it('appends new layers on top of the stack with unique ids', () => {
    const layers = addNoteLayer(DOC, '  课后习题  ');

    expect(layers).toHaveLength(4);
    const added = layers[3];
    expect(added.name).toBe('课后习题');
    expect(added.order).toBe(3);
    expect(added.visible).toBe(true);
    expect(added.locked).toBe(false);

    const twice = addNoteLayer(DOC, '课后习题');
    expect(twice).toHaveLength(5);
    expect(new Set(twice.map((layer) => layer.id)).size).toBe(5);
    expect(twice[4].order).toBe(4);
  });

  it('falls back to a placeholder name for a blank layer name', () => {
    const layers = addNoteLayer(DOC, '   ');
    expect(layers[layers.length - 1].name).toBe('新图层');
  });

  it('toggles visibility and lock, ignoring unknown ids', () => {
    const hidden = toggleLayerVisibility(DOC, 'layer-exercise');
    expect(hidden.find((layer) => layer.id === 'layer-exercise')?.visible).toBe(false);

    const shownAgain = toggleLayerVisibility(DOC, 'layer-exercise');
    expect(shownAgain.find((layer) => layer.id === 'layer-exercise')?.visible).toBe(true);

    const locked = toggleLayerLock(DOC, 'layer-tape');
    expect(locked.find((layer) => layer.id === 'layer-tape')?.locked).toBe(true);

    const unlocked = toggleLayerLock(DOC, 'layer-tape');
    expect(unlocked.find((layer) => layer.id === 'layer-tape')?.locked).toBe(false);

    // Unknown ids leave every layer untouched.
    expect(toggleLayerLock(DOC, 'layer-missing')).toEqual(unlocked);
    expect(toggleLayerVisibility(DOC, 'layer-missing')).toEqual(unlocked);
  });

  it('removes a layer and re-indexes the remaining order', () => {
    const remaining = deleteNoteLayer(DOC, 'layer-exercise');

    expect(remaining.map((layer) => layer.id)).toEqual(['layer-main', 'layer-tape']);
    expect(remaining.map((layer) => layer.order)).toEqual([0, 1]);
    expect(listNoteLayers(DOC).map((layer) => layer.id)).toEqual(['layer-main', 'layer-tape']);

    // Unknown id is a no-op.
    expect(deleteNoteLayer(DOC, 'layer-missing')).toEqual(remaining);
  });

  it('never deletes the last remaining layer', () => {
    deleteNoteLayer(DOC, 'layer-main');
    deleteNoteLayer(DOC, 'layer-exercise');

    const last = listNoteLayers(DOC);
    expect(last.map((layer) => layer.id)).toEqual(['layer-tape']);

    const stillThere = deleteNoteLayer(DOC, 'layer-tape');
    expect(stillThere).toHaveLength(1);
    expect(stillThere[0].id).toBe('layer-tape');
    expect(listNoteLayers(DOC)).toHaveLength(1);
  });

  it('de-duplicates ids and re-indexes order when saving a whole stack', () => {
    const saved = saveNoteLayers(DOC, [
      { id: 'layer-b', name: 'B', visible: true, locked: false, order: 9 },
      { id: 'layer-a', name: 'A', visible: false, locked: true, order: 4 },
      { id: 'layer-b', name: 'B 重复', visible: true, locked: false, order: 9 },
    ]);

    expect(saved.map((layer) => layer.id)).toEqual(['layer-a', 'layer-b']);
    expect(saved.map((layer) => layer.order)).toEqual([0, 1]);
    expect(saved[0].visible).toBe(false);
    expect(saved[0].locked).toBe(true);
  });

  it('restores the defaults when an empty stack is saved', () => {
    expect(saveNoteLayers(DOC, []).map((layer) => layer.id)).toEqual([
      'layer-main',
      'layer-exercise',
      'layer-tape',
    ]);
  });

  it('recovers from a corrupted layer payload', () => {
    globalThis.localStorage.setItem(`veritas-pdf:starnote:layers:${DOC}`, '{not json');
    expect(listNoteLayers(DOC)).toHaveLength(3);
  });
});

/* -------------------------------------------------------------------------- */
/* PDF margin                                                                 */
/* -------------------------------------------------------------------------- */

describe('pdf margin config', () => {
  it('defaults to no extra surface for an unknown document', () => {
    expect(loadMarginConfig(DOC)).toEqual(DEFAULT_MARGIN_CONFIG);
    expect(loadMarginConfig('')).toEqual(DEFAULT_MARGIN_CONFIG);
  });

  it('round-trips a margin preset', () => {
    const cornell = MARGIN_PRESETS.find((preset) => preset.key === 'cornell-right-grid');
    expect(cornell).toBeTruthy();

    const saved = saveMarginConfig(DOC, cornell!.config);
    expect(saved).toEqual(cornell!.config);
    expect(loadMarginConfig(DOC)).toEqual(cornell!.config);
  });

  it('clamps every ratio into [0, 0.6]', () => {
    expect(
      saveMarginConfig(DOC, { top: 2, right: -1, bottom: 0.6, left: 0.61, pattern: 'grid' }),
    ).toEqual({ top: 0.6, right: 0, bottom: 0.6, left: 0.6, pattern: 'grid' });
  });

  it('falls back to the blank pattern for unknown values', () => {
    const saved = saveMarginConfig(DOC, {
      top: 0.1,
      right: 0,
      bottom: 0,
      left: 0,
      pattern: 'zigzag' as never,
    });
    expect(saved.pattern).toBe('blank');
  });

  it('keeps documents isolated and survives corruption', () => {
    saveMarginConfig(DOC, { top: 0.2, right: 0, bottom: 0, left: 0, pattern: 'dots' });

    expect(loadMarginConfig(OTHER_DOC)).toEqual(DEFAULT_MARGIN_CONFIG);

    globalThis.localStorage.setItem(`veritas-pdf:starnote:margin:${OTHER_DOC}`, '<<broken>>');
    expect(loadMarginConfig(OTHER_DOC)).toEqual(DEFAULT_MARGIN_CONFIG);
  });
});

/* -------------------------------------------------------------------------- */
/* Pen box                                                                    */
/* -------------------------------------------------------------------------- */

describe('pen box', () => {
  it('lists the five defaults until something is saved', () => {
    expect(listPenPresets()).toEqual(DEFAULT_PEN_BOX);
  });

  it('replaces and persists the pen box', () => {
    const saved = savePenPresets([
      {
        id: 'pen-custom',
        name: '自定义绿',
        brush: 'dotted',
        color: '#22c55e',
        width: 3,
        opacity: 0.9,
      },
    ]);

    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ id: 'pen-custom', brush: 'dotted', color: '#22c55e' });
    expect(listPenPresets()).toEqual(saved);

    const raw = globalThis.localStorage.getItem('veritas-pdf:starnote:pens');
    expect(raw).toBeTruthy();
    expect(JSON.parse(raw as string)).toHaveLength(1);
  });

  it('falls back to the defaults when saving an empty box', () => {
    expect(savePenPresets([])).toHaveLength(5);
    expect(listPenPresets()).toHaveLength(5);
  });

  it('de-duplicates ids and clamps width / opacity', () => {
    const saved = savePenPresets([
      {
        id: 'pen-a',
        name: 'A',
        brush: 'fountain',
        color: '#000000',
        width: -3,
        opacity: 4,
      },
      {
        id: 'pen-a',
        name: 'A 重复',
        brush: 'fountain',
        color: '#ffffff',
        width: 5,
        opacity: 0.5,
      },
      {
        // Invalid brush + missing colour must fall back to sensible values.
        id: 'pen-b',
        name: '',
        brush: 'rainbow' as never,
        color: '',
        width: 2,
        opacity: 1,
      },
    ]);

    expect(saved.map((pen) => pen.id)).toEqual(['pen-a', 'pen-b']);
    expect(saved[0].width).toBe(2);
    expect(saved[0].opacity).toBe(1);
    expect(saved[1].brush).toBe('ballpoint');
    expect(saved[1].color).toBe('#1e293b');
    expect(saved[1].name).toBe('画笔');
  });
});

/* -------------------------------------------------------------------------- */
/* Study tapes                                                                */
/* -------------------------------------------------------------------------- */

describe('study tapes', () => {
  it('starts empty, saves tapes and orders them by page then time', () => {
    expect(listStudyTapes(DOC)).toEqual([]);

    saveStudyTape(makeTape({ id: 'tape_p2', pageNumber: 2, createdAt: BASE_TIME }));
    saveStudyTape(makeTape({ id: 'tape_p1_late', pageNumber: 1, createdAt: BASE_TIME + 1000 }));
    saveStudyTape(makeTape({ id: 'tape_p1_early', pageNumber: 1, createdAt: BASE_TIME }));

    expect(listStudyTapes(DOC).map((tape) => tape.id)).toEqual([
      'tape_p1_early',
      'tape_p1_late',
      'tape_p2',
    ]);
    expect(listStudyTapes(OTHER_DOC)).toEqual([]);
    expect(listStudyTapes('')).toEqual([]);
  });

  it('upserts a tape by id and clamps its rect', () => {
    saveStudyTape(makeTape());
    saveStudyTape(makeTape({ label: '覆盖版' }));
    expect(listStudyTapes(DOC)).toHaveLength(1);
    expect(listStudyTapes(DOC)[0].label).toBe('覆盖版');

    saveStudyTape(makeTape({ id: 'tape_clamped', rect: { x: -1, y: 2, width: 5, height: 0.2 } }));
    expect(listStudyTapes(DOC).find((tape) => tape.id === 'tape_clamped')?.rect).toEqual({
      x: 0,
      y: 1,
      width: 1,
      height: 0.2,
    });
  });

  it('rejects a tape without a document id', () => {
    expect(saveStudyTape(makeTape({ docId: '' }))).toEqual([]);
    expect(listStudyTapes(DOC)).toEqual([]);
  });

  it('toggles one tape reveal and ignores unknown ids', () => {
    saveStudyTape(makeTape({ id: 'tape_a' }));

    const revealed = toggleStudyTapeReveal(DOC, 'tape_a');
    expect(revealed[0].revealed).toBe(true);

    const masked = toggleStudyTapeReveal(DOC, 'tape_a');
    expect(masked[0].revealed).toBe(false);

    expect(toggleStudyTapeReveal(DOC, 'tape_missing')).toEqual(masked);
  });

  it('reveals every tape on one page only', () => {
    saveStudyTape(makeTape({ id: 'p1_a', pageNumber: 1, createdAt: BASE_TIME }));
    saveStudyTape(makeTape({ id: 'p1_b', pageNumber: 1, createdAt: BASE_TIME + 1 }));
    saveStudyTape(makeTape({ id: 'p2_a', pageNumber: 2, createdAt: BASE_TIME }));

    const afterReveal = setAllTapesRevealed(DOC, 1, true);
    expect(
      afterReveal.filter((tape) => tape.pageNumber === 1).every((tape) => tape.revealed),
    ).toBe(true);
    expect(afterReveal.find((tape) => tape.id === 'p2_a')?.revealed).toBe(false);

    const afterMask = setAllTapesRevealed(DOC, 1, false);
    expect(afterMask.some((tape) => tape.revealed)).toBe(false);

    // No tape on page 7: nothing changes.
    expect(setAllTapesRevealed(DOC, 7, true)).toEqual(afterMask);
  });

  it('re-masks a whole document', () => {
    saveStudyTape(makeTape({ id: 'p1_a', revealed: true }));
    saveStudyTape(makeTape({ id: 'p2_a', pageNumber: 2, revealed: true }));

    const reset = resetStudyTapeReveals(DOC);
    expect(reset).toHaveLength(2);
    expect(reset.every((tape) => tape.revealed === false)).toBe(true);
  });

  it('deletes one tape and keeps the rest', () => {
    saveStudyTape(makeTape({ id: 'tape_a', createdAt: BASE_TIME }));
    saveStudyTape(makeTape({ id: 'tape_b', createdAt: BASE_TIME + 1 }));

    const remaining = deleteStudyTape(DOC, 'tape_a');
    expect(remaining.map((tape) => tape.id)).toEqual(['tape_b']);
    expect(deleteStudyTape(DOC, 'tape_missing')).toEqual(remaining);
  });

  it('survives a corrupted tape payload', () => {
    globalThis.localStorage.setItem(`veritas-pdf:starnote:tapes:${DOC}`, '{broken');
    expect(listStudyTapes(DOC)).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* Canvas shapes                                                              */
/* -------------------------------------------------------------------------- */

describe('canvas shapes', () => {
  it('saves, lists and upserts shapes', () => {
    expect(listCanvasShapes(DOC)).toEqual([]);

    saveCanvasShape(makeShape({ id: 'shape_a', createdAt: BASE_TIME }));
    saveCanvasShape(makeShape({ id: 'shape_b', pageNumber: 2, createdAt: BASE_TIME + 1 }));

    expect(listCanvasShapes(DOC).map((shape) => shape.id)).toEqual(['shape_a', 'shape_b']);

    saveCanvasShape(makeShape({ id: 'shape_a', color: '#2563eb', createdAt: BASE_TIME }));
    const shapes = listCanvasShapes(DOC);
    expect(shapes).toHaveLength(2);
    expect(shapes.find((shape) => shape.id === 'shape_a')?.color).toBe('#2563eb');

    expect(listCanvasShapes(OTHER_DOC)).toEqual([]);
    expect(listCanvasShapes('')).toEqual([]);
  });

  it('moves a shape and keeps it inside the page box', () => {
    saveCanvasShape(makeShape());

    const moved = moveCanvasShape(DOC, 'shape_1', 0.1, 0.05);
    expect(moved[0].rect.x).toBeCloseTo(0.2, 10);
    expect(moved[0].rect.y).toBeCloseTo(0.25, 10);

    // A drag far past the edge stops at the page border (x + width <= 1).
    const clamped = moveCanvasShape(DOC, 'shape_1', 5, 5);
    expect(clamped[0].rect.x).toBeCloseTo(0.7, 10);
    expect(clamped[0].rect.y).toBeCloseTo(0.8, 10);

    // Negative drag is clamped at the origin.
    const backHome = moveCanvasShape(DOC, 'shape_1', -10, -10);
    expect(backHome[0].rect.x).toBe(0);
    expect(backHome[0].rect.y).toBe(0);

    // Unknown ids leave the list untouched.
    expect(moveCanvasShape(DOC, 'shape_missing', 0.2, 0.2)).toEqual(backHome);
  });

  it('recolors a shape and ignores an empty colour', () => {
    saveCanvasShape(makeShape());

    const recolored = recolorCanvasShape(DOC, 'shape_1', '#22c55e');
    expect(recolored[0].color).toBe('#22c55e');

    const unchanged = recolorCanvasShape(DOC, 'shape_1', '  ');
    expect(unchanged[0].color).toBe('#22c55e');
  });

  it('deletes one shape and keeps the rest', () => {
    saveCanvasShape(makeShape({ id: 'shape_a', createdAt: BASE_TIME }));
    saveCanvasShape(makeShape({ id: 'shape_b', createdAt: BASE_TIME + 1 }));

    const remaining = deleteCanvasShape(DOC, 'shape_a');
    expect(remaining.map((shape) => shape.id)).toEqual(['shape_b']);
    expect(deleteCanvasShape(DOC, 'shape_missing')).toEqual(remaining);
  });

  it('survives a corrupted shape payload', () => {
    globalThis.localStorage.setItem(`veritas-pdf:starnote:shapes:${DOC}`, 'not-json');
    expect(listCanvasShapes(DOC)).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* Canvas text boxes                                                          */
/* -------------------------------------------------------------------------- */

describe('canvas text boxes', () => {
  it('saves, lists and upserts text boxes', () => {
    expect(listCanvasTextBoxes(DOC)).toEqual([]);

    saveCanvasTextBox(makeTextBox());
    const boxes = listCanvasTextBoxes(DOC);
    expect(boxes).toHaveLength(1);
    expect(boxes[0].text).toBe('结论：方法有效');

    saveCanvasTextBox(makeTextBox({ text: '重写正文' }));
    expect(listCanvasTextBoxes(DOC)).toHaveLength(1);
    expect(listCanvasTextBoxes(DOC)[0].text).toBe('重写正文');
  });

  it('patches a text box, pins identity fields and bumps updatedAt', () => {
    saveCanvasTextBox(makeTextBox());

    const patched = updateCanvasTextBox(DOC, 'box_1', {
      text: '新结论：仍需复现',
      fontSize: 200,
      color: '#dc2626',
    });

    const box = patched[0];
    expect(box.text).toBe('新结论：仍需复现');
    expect(box.fontSize).toBe(96);
    expect(box.color).toBe('#dc2626');
    expect(box.id).toBe('box_1');
    expect(box.docId).toBe(DOC);
    expect(box.createdAt).toBe(BASE_TIME);
    expect(box.updatedAt).toBeGreaterThan(BASE_TIME);
  });

  it('ignores an id smuggled into the patch', () => {
    saveCanvasTextBox(makeTextBox());

    const patched = updateCanvasTextBox(DOC, 'box_1', {
      id: 'box_hijack',
      text: '被改动',
    });

    expect(patched).toHaveLength(1);
    expect(patched[0].id).toBe('box_1');
    expect(patched[0].text).toBe('被改动');
  });

  it('leaves the list untouched for an unknown id', () => {
    saveCanvasTextBox(makeTextBox());
    const before = listCanvasTextBoxes(DOC);

    expect(updateCanvasTextBox(DOC, 'box_missing', { text: 'x' })).toEqual(before);
  });

  it('clamps position and width on save', () => {
    saveCanvasTextBox(
      makeTextBox({
        id: 'box_clamped',
        x: -0.4,
        y: 1.4,
        width: 9,
        fontSize: 2,
      }),
    );

    const box = listCanvasTextBoxes(DOC).find((entry) => entry.id === 'box_clamped');
    expect(box?.x).toBe(0);
    expect(box?.y).toBe(1);
    expect(box?.width).toBe(1);
    expect(box?.fontSize).toBe(6);
  });

  it('deletes one text box and keeps the rest', () => {
    saveCanvasTextBox(makeTextBox({ id: 'box_a', createdAt: BASE_TIME }));
    saveCanvasTextBox(makeTextBox({ id: 'box_b', createdAt: BASE_TIME + 1 }));

    const remaining = deleteCanvasTextBox(DOC, 'box_a');
    expect(remaining.map((box) => box.id)).toEqual(['box_b']);
    expect(deleteCanvasTextBox(DOC, 'box_missing')).toEqual(remaining);
  });
});

/* -------------------------------------------------------------------------- */
/* Canvas stickers                                                            */
/* -------------------------------------------------------------------------- */

describe('canvas stickers', () => {
  it('saves, lists and upserts stickers', () => {
    expect(listCanvasStickers(DOC)).toEqual([]);

    saveCanvasSticker(makeSticker());
    expect(listCanvasStickers(DOC)).toHaveLength(1);
    expect(listCanvasStickers(DOC)[0]).toMatchObject({ emoji: '⭐', label: '重点' });

    saveCanvasSticker(makeSticker({ scale: 2 }));
    const stickers = listCanvasStickers(DOC);
    expect(stickers).toHaveLength(1);
    expect(stickers[0].scale).toBe(2);
  });

  it('resolves emoji and label from the academic library when missing', () => {
    saveCanvasSticker(
      makeSticker({
        id: 'sticker_instance_2',
        stickerId: 'sticker-must-test',
        emoji: '  ',
        label: '',
      }),
    );

    const sticker = listCanvasStickers(DOC).find((entry) => entry.id === 'sticker_instance_2');
    expect(sticker?.emoji).toBe('🔥');
    expect(sticker?.label).toBe('必考');
  });

  it('moves a sticker with clamped coordinates', () => {
    saveCanvasSticker(makeSticker());

    const moved = moveCanvasSticker(DOC, makeSticker().id, 0.25, 0.75);
    expect(moved[0].x).toBeCloseTo(0.25, 10);
    expect(moved[0].y).toBeCloseTo(0.75, 10);

    const clamped = moveCanvasSticker(DOC, makeSticker().id, 4, -2);
    expect(clamped[0].x).toBe(1);
    expect(clamped[0].y).toBe(0);

    expect(moveCanvasSticker(DOC, 'sticker_missing', 0.1, 0.1)).toEqual(clamped);
  });

  it('deletes one sticker and keeps the rest', () => {
    saveCanvasSticker(makeSticker({ id: 'sticker_a', createdAt: BASE_TIME }));
    saveCanvasSticker(
      makeSticker({ id: 'sticker_b', createdAt: BASE_TIME + 1, stickerId: 'sticker-doubtful' }),
    );

    const remaining = deleteCanvasSticker(DOC, 'sticker_a');
    expect(remaining.map((sticker) => sticker.id)).toEqual(['sticker_b']);
    expect(deleteCanvasSticker(DOC, 'sticker_missing')).toEqual(remaining);
  });
});

/* -------------------------------------------------------------------------- */
/* Audio memos                                                                */
/* -------------------------------------------------------------------------- */

describe('audio memos', () => {
  it('saves, lists and orders memos by page', () => {
    expect(listAudioMemos(DOC)).toEqual([]);

    saveAudioMemo(makeMemo({ id: 'memo_p2', pageNumber: 2, createdAt: BASE_TIME + 1 }));
    saveAudioMemo(makeMemo({ id: 'memo_p1', pageNumber: 1, createdAt: BASE_TIME }));

    expect(listAudioMemos(DOC).map((memo) => memo.id)).toEqual(['memo_p1', 'memo_p2']);
    expect(listAudioMemos(OTHER_DOC)).toEqual([]);
  });

  it('upserts by id and clamps a negative duration to zero', () => {
    saveAudioMemo(makeMemo());
    saveAudioMemo(makeMemo({ title: '重录版', durationSec: -12 }));

    const memos = listAudioMemos(DOC);
    expect(memos).toHaveLength(1);
    expect(memos[0].title).toBe('重录版');
    expect(memos[0].durationSec).toBe(0);
  });

  it('keeps the default mime type and title for sparse payloads', () => {
    saveAudioMemo(
      makeMemo({
        id: 'memo_sparse',
        title: '   ',
      }),
    );

    const memo = listAudioMemos(DOC).find((entry) => entry.id === 'memo_sparse');
    expect(memo?.title).toBe('语音笔记');
    expect(memo?.mimeType).toBe('audio/webm');
  });

  it('deletes one memo and keeps the rest', () => {
    saveAudioMemo(makeMemo({ id: 'memo_a', createdAt: BASE_TIME }));
    saveAudioMemo(makeMemo({ id: 'memo_b', createdAt: BASE_TIME + 1 }));

    const remaining = deleteAudioMemo(DOC, 'memo_a');
    expect(remaining.map((memo) => memo.id)).toEqual(['memo_b']);
    expect(deleteAudioMemo(DOC, 'memo_missing')).toEqual(remaining);
  });
});

/* -------------------------------------------------------------------------- */
/* Lasso geometry                                                             */
/* -------------------------------------------------------------------------- */

describe('lasso geometry', () => {
  it('selects a stroke when any of its points falls inside the rect', () => {
    const stroke = makeStroke();
    expect(isStrokeInRect(stroke, { x: 0.1, y: 0.3, width: 0.2, height: 0.2 })).toBe(true);
    expect(isStrokeInRect(stroke, { x: 0.5, y: 0.5, width: 0.2, height: 0.2 })).toBe(false);

    // One point inside is enough.
    expect(isStrokeInRect(stroke, { x: 0.19, y: 0.39, width: 0.02, height: 0.02 })).toBe(true);
  });

  it('handles drag rects built from any corner', () => {
    const stroke = makeStroke();
    // Dragging up-left produces a negative width/height.
    expect(isStrokeInRect(stroke, { x: 0.3, y: 0.5, width: -0.2, height: -0.2 })).toBe(true);
  });

  it('rejects degenerate rects and empty strokes', () => {
    expect(isStrokeInRect(makeStroke(), { x: 0.1, y: 0.1, width: 0, height: 0.5 })).toBe(false);
    expect(isStrokeInRect(makeStroke({ points: [] }), { x: 0, y: 0, width: 1, height: 1 })).toBe(
      false,
    );
  });

  it('selects a shape only on positive-area overlap', () => {
    const shape = makeShape();

    expect(isShapeInRect(shape, { x: 0.3, y: 0.3, width: 0.3, height: 0.3 })).toBe(true);
    // Edge touching: zero-area overlap.
    expect(isShapeInRect(shape, { x: 0.4, y: 0.4, width: 0.2, height: 0.2 })).toBe(false);
    expect(isShapeInRect(shape, { x: 0.6, y: 0.6, width: 0.1, height: 0.1 })).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* Stroke eraser geometry                                                     */
/* -------------------------------------------------------------------------- */

describe('stroke eraser geometry', () => {
  it('exposes a sensible default radius', () => {
    expect(DEFAULT_ERASER_THRESHOLD).toBeGreaterThan(0);
    expect(DEFAULT_ERASER_THRESHOLD).toBeLessThan(0.05);
  });

  it('hits the stroke body, not just its endpoints', () => {
    const stroke = makeStroke();

    // Mid-segment point ~0.006 away from the line.
    expect(isPointNearStroke({ x: 0.15, y: 0.37 }, stroke)).toBe(true);
    expect(isPointNearStroke({ x: 0.12, y: 0.34 }, stroke)).toBe(true);
    expect(isPointNearStroke({ x: 0.6, y: 0.2 }, stroke)).toBe(false);
  });

  it('honours an explicit threshold', () => {
    const stroke = makeStroke();
    const probe = { x: 0.15, y: 0.37 };

    expect(isPointNearStroke(probe, stroke, 0.001)).toBe(false);
    expect(isPointNearStroke(probe, stroke, 0.01)).toBe(true);
    // Garbage thresholds fall back to the default instead of throwing.
    expect(isPointNearStroke(probe, stroke, Number.NaN)).toBe(true);
  });

  it('treats a single-point stroke as a dot', () => {
    const dot = makeStroke({ points: [{ x: 0.5, y: 0.5 }] });

    expect(isPointNearStroke({ x: 0.505, y: 0.5 }, dot, 0.01)).toBe(true);
    expect(isPointNearStroke({ x: 0.6, y: 0.5 }, dot, 0.01)).toBe(false);
  });

  it('never hits a stroke without points', () => {
    expect(isPointNearStroke({ x: 0.5, y: 0.5 }, makeStroke({ points: [] }))).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* Stroke translation & the StarNote ink working set                          */
/* -------------------------------------------------------------------------- */

describe('translateInkStroke', () => {
  it('shifts every point and clamps into [0..1]', () => {
    const stroke = makeStroke({
      points: [
        { x: 0.1, y: 0.2 },
        { x: 0.9, y: 0.95 },
      ],
    });

    const moved = translateInkStroke(stroke, 0.5, -0.5);
    expect(moved.points[0].x).toBeCloseTo(0.6, 10);
    expect(moved.points[0].y).toBeCloseTo(0, 10);
    expect(moved.points[1].x).toBe(1);
    expect(moved.points[1].y).toBeCloseTo(0.45, 10);
  });

  it('is immutable and preserves stroke metadata', () => {
    const stroke = makeStroke({ brush: 'fountain', layerId: 'layer-main', opacity: 0.8 });
    const moved = translateInkStroke(stroke, 0.1, 0.1);

    expect(stroke.points[0]).toEqual({ x: 0.12, y: 0.34 });
    expect(moved.id).toBe(stroke.id);
    expect(moved.brush).toBe('fountain');
    expect(moved.layerId).toBe('layer-main');
    expect(moved.opacity).toBe(0.8);
    expect(moved.color).toBe(stroke.color);
  });

  it('treats a non-finite delta as no movement', () => {
    const stroke = makeStroke();
    const moved = translateInkStroke(stroke, Number.NaN, Number.POSITIVE_INFINITY);
    expect(moved.points).toEqual(stroke.points);
  });
});

describe('replaceInkStrokes', () => {
  it('replaces the whole working set and persists it under the StarNote ink key', () => {
    replaceInkStrokes(DOC, [
      makeStroke({ id: 'stroke_p2', pageNumber: 2, createdAt: BASE_TIME + 1 }),
      makeStroke({ id: 'stroke_p1', pageNumber: 1, createdAt: BASE_TIME }),
    ]);

    expect(listStarNoteInkStrokes(DOC).map((stroke) => stroke.id)).toEqual([
      'stroke_p1',
      'stroke_p2',
    ]);

    const raw = globalThis.localStorage.getItem(`veritas-pdf:starnote:ink:${DOC}`);
    expect(raw).toBeTruthy();
    expect(JSON.parse(raw as string)).toHaveLength(2);

    // A second replace does not append.
    replaceInkStrokes(DOC, [makeStroke({ id: 'stroke_only' })]);
    expect(listStarNoteInkStrokes(DOC).map((stroke) => stroke.id)).toEqual(['stroke_only']);
  });

  it('drops degenerate strokes, clamps points and re-stamps the docId', () => {
    replaceInkStrokes(DOC, [
      makeStroke({ id: 'keep', points: [{ x: 2, y: -1 }] }),
      makeStroke({ id: 'drop', points: [] }),
      makeStroke({ id: 'foreign', docId: OTHER_DOC }),
    ]);

    const strokes = listStarNoteInkStrokes(DOC);
    expect(strokes.map((stroke) => stroke.id).sort()).toEqual(['foreign', 'keep']);
    expect(strokes.every((stroke) => stroke.docId === DOC)).toBe(true);
    expect(strokes.find((stroke) => stroke.id === 'keep')?.points).toEqual([{ x: 1, y: 0 }]);
    expect(listStarNoteInkStrokes(OTHER_DOC)).toEqual([]);
  });

  it('is a no-op without a document id', () => {
    replaceInkStrokes('', [makeStroke()]);
    expect(listStarNoteInkStrokes('')).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* Test isolation                                                             */
/* -------------------------------------------------------------------------- */

describe('resetStarNoteStateForTests', () => {
  it('clears every StarNote key and the in-memory mirror', () => {
    listNoteLayers(DOC);
    saveMarginConfig(DOC, { top: 0.1, right: 0, bottom: 0, left: 0, pattern: 'dots' });
    saveStudyTape(makeTape());
    saveCanvasShape(makeShape());
    saveCanvasTextBox(makeTextBox());
    saveCanvasSticker(makeSticker());
    saveAudioMemo(makeMemo());
    savePenPresets([
      { id: 'pen-x', name: 'X', brush: 'fountain', color: '#000000', width: 2, opacity: 1 },
    ]);

    resetStarNoteStateForTests();

    expect(listNoteLayers(DOC)).toHaveLength(3);
    expect(loadMarginConfig(DOC)).toEqual(DEFAULT_MARGIN_CONFIG);
    expect(listStudyTapes(DOC)).toEqual([]);
    expect(listCanvasShapes(DOC)).toEqual([]);
    expect(listCanvasTextBoxes(DOC)).toEqual([]);
    expect(listCanvasStickers(DOC)).toEqual([]);
    expect(listAudioMemos(DOC)).toEqual([]);
    expect(listPenPresets()).toEqual(DEFAULT_PEN_BOX);
  });
});
