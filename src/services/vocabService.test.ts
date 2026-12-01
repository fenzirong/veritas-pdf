import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  VOCAB_CSV_HEADER,
  VOCAB_STORAGE_KEY,
  deleteVocabCard,
  exportVocabToAnkiCsv,
  listVocabCards,
  replaceAllVocabCards,
  resetVocabStateForTests,
  saveVocabCard,
  updateVocabMastery,
} from './vocabService';
import type { VocabCard } from '../types';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const CREATED_AT = 1_739_600_000_000;

function makeCard(overrides: Partial<VocabCard> = {}): VocabCard {
  return {
    id: 'vc-1',
    docId: 'doc-a',
    word: 'ablation',
    phonetic: '/əˈbleɪʃ(ə)n/',
    meaning: '消融实验',
    contextSentence: 'We ran an ablation study on the encoder.',
    pageNumber: 3,
    mastery: 'new',
    reviewCount: 0,
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    ...overrides,
  };
}

/** 按单词取回唯一卡片，找不到直接让测试失败（而不是静默 undefined） */
function byWord(word: string): VocabCard {
  const card = listVocabCards().find((item) => item.word.toLowerCase() === word.toLowerCase());
  if (!card) throw new Error(`card "${word}" not found`);
  return card;
}

beforeEach(() => {
  resetVocabStateForTests();
  localStorage.clear();
  vi.useRealTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/* -------------------------------------------------------------------------- */
/* CRUD                                                                       */
/* -------------------------------------------------------------------------- */

describe('vocab CRUD', () => {
  it('starts empty, then saves and lists a card', () => {
    expect(listVocabCards()).toEqual([]);

    saveVocabCard(makeCard());

    const all = listVocabCards();
    expect(all).toHaveLength(1);
    expect(all[0]?.word).toBe('ablation');
    expect(all[0]?.meaning).toBe('消融实验');
    expect(all[0]?.mastery).toBe('new');
    expect(all[0]?.reviewCount).toBe(0);
  });

  it('persists cards under the documented localStorage key', () => {
    saveVocabCard(makeCard());

    const raw = localStorage.getItem(VOCAB_STORAGE_KEY);
    expect(raw).toBeTruthy();

    const parsed = JSON.parse(raw ?? '[]') as VocabCard[];
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.word).toBe('ablation');
    expect(parsed[0]?.docId).toBe('doc-a');
  });

  it('rehydrates from localStorage after the in-memory mirror is dropped', () => {
    saveVocabCard(makeCard());
    const persisted = localStorage.getItem(VOCAB_STORAGE_KEY);

    // 模拟冷启动：清空内存镜像，但保留已落盘的 JSON
    resetVocabStateForTests();
    localStorage.setItem(VOCAB_STORAGE_KEY, persisted ?? '[]');

    const cards = listVocabCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]?.word).toBe('ablation');
    expect(cards[0]?.reviewCount).toBe(0);
  });

  it('falls back to the in-memory copy when localStorage writes throw', () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });

    saveVocabCard(makeCard());

    expect(listVocabCards()).toHaveLength(1);
    expect(byWord('ablation').meaning).toBe('消融实验');

    spy.mockRestore();
  });

  it('tolerates corrupted persisted JSON instead of throwing', () => {
    localStorage.setItem(VOCAB_STORAGE_KEY, '{not json');
    expect(listVocabCards()).toEqual([]);
  });

  it('deletes a card by id', () => {
    saveVocabCard(makeCard());
    saveVocabCard(makeCard({ id: 'vc-2', word: 'tokenizer', meaning: '分词器' }));

    const remaining = deleteVocabCard('vc-1');

    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.word).toBe('tokenizer');
    expect(listVocabCards().find((card) => card.id === 'vc-1')).toBeUndefined();
  });

  it('ignores deletion of an unknown id', () => {
    saveVocabCard(makeCard());
    expect(deleteVocabCard('nope')).toHaveLength(1);
  });
});

/* -------------------------------------------------------------------------- */
/* 作用域过滤                                                                   */
/* -------------------------------------------------------------------------- */

describe('listVocabCards scoping', () => {
  beforeEach(() => {
    saveVocabCard(makeCard({ id: 'vc-a', docId: 'doc-a', word: 'ablation' }));
    saveVocabCard(makeCard({ id: 'vc-b', docId: 'doc-b', word: 'throughput' }));
    saveVocabCard(makeCard({ id: 'vc-g', docId: null, word: 'entropy' }));
  });

  it('returns every card when docId is omitted', () => {
    expect(listVocabCards()).toHaveLength(3);
  });

  it('returns document cards plus global cards for a document scope', () => {
    const words = listVocabCards('doc-a')
      .map((card) => card.word)
      .sort();

    expect(words).toEqual(['ablation', 'entropy']);
  });

  it("does not leak another document's cards", () => {
    expect(listVocabCards('doc-a').map((card) => card.word)).not.toContain('throughput');
  });

  it('returns only global cards for a null scope', () => {
    expect(listVocabCards(null).map((card) => card.word)).toEqual(['entropy']);
  });
});

/* -------------------------------------------------------------------------- */
/* 去重                                                                        */
/* -------------------------------------------------------------------------- */

describe('saveVocabCard deduplication', () => {
  it('merges a case-insensitive duplicate word within the same scope', () => {
    saveVocabCard(makeCard({ meaning: '消融实验（旧）' }));
    saveVocabCard(makeCard({ id: 'vc-other', word: 'Ablation', meaning: '消融实验（新）' }));

    const cards = listVocabCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]?.word).toBe('Ablation');
    expect(cards[0]?.meaning).toBe('消融实验（新）');
    // 原有 id 与创建时间被保留：重复收藏不会伪造新卡片
    expect(cards[0]?.id).toBe('vc-1');
    expect(cards[0]?.createdAt).toBe(CREATED_AT);
  });

  it('keeps the same word as separate cards when the scope differs', () => {
    saveVocabCard(makeCard({ id: 'vc-a', docId: 'doc-a', word: 'entropy' }));
    saveVocabCard(makeCard({ id: 'vc-b', docId: 'doc-b', word: 'entropy' }));
    saveVocabCard(makeCard({ id: 'vc-g', docId: null, word: 'entropy' }));

    expect(listVocabCards()).toHaveLength(3);
  });

  it('merges the global scope separately from document scopes', () => {
    saveVocabCard(makeCard({ id: 'vc-doc', docId: 'doc-a', word: 'entropy', meaning: '熵（文档）' }));
    saveVocabCard(makeCard({ id: 'vc-glb', docId: null, word: 'ENTROPY', meaning: '熵（全局）' }));

    expect(listVocabCards()).toHaveLength(2);
    expect(listVocabCards('doc-a').find((card) => card.docId === null)?.meaning).toBe('熵（全局）');
  });

  it('preserves mastery and review progress when re-saving a duplicate', () => {
    saveVocabCard(makeCard());
    const cardId = byWord('ablation').id;
    updateVocabMastery(cardId, 'mastered');

    saveVocabCard(makeCard({ meaning: '消融实验（补充说明）' }));

    const card = byWord('ablation');
    expect(card.id).toBe(cardId);
    expect(card.mastery).toBe('mastered');
    expect(card.reviewCount).toBe(1);
    expect(card.meaning).toBe('消融实验（补充说明）');
  });

  it('stamps a fresh updatedAt on the merged card', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    saveVocabCard(makeCard());

    vi.setSystemTime(new Date('2026-01-02T00:00:00Z'));
    saveVocabCard(makeCard({ meaning: '消融实验 v2' }));

    expect(byWord('ablation').updatedAt).toBe(new Date('2026-01-02T00:00:00Z').getTime());
  });

  it('keeps the previous meaning when the duplicate carries an empty one', () => {
    saveVocabCard(makeCard({ meaning: '消融实验' }));
    saveVocabCard(makeCard({ meaning: '' }));

    expect(byWord('ablation').meaning).toBe('消融实验');
  });

  it('drops cards without a word', () => {
    saveVocabCard(makeCard({ word: '   ' }));
    expect(listVocabCards()).toHaveLength(0);
  });
});

/* -------------------------------------------------------------------------- */
/* 掌握度                                                                      */
/* -------------------------------------------------------------------------- */

describe('updateVocabMastery', () => {
  it('sets mastery, increments reviewCount and refreshes updatedAt', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-02-01T08:00:00Z'));
    saveVocabCard(makeCard());
    const cardId = byWord('ablation').id;

    vi.setSystemTime(new Date('2026-02-01T09:30:00Z'));
    const afterFirst = updateVocabMastery(cardId, 'learning');

    const card = afterFirst[0];
    expect(card?.mastery).toBe('learning');
    expect(card?.reviewCount).toBe(1);
    expect(card?.updatedAt).toBe(new Date('2026-02-01T09:30:00Z').getTime());

    const afterSecond = updateVocabMastery(cardId, 'mastered');
    expect(afterSecond[0]?.mastery).toBe('mastered');
    expect(afterSecond[0]?.reviewCount).toBe(2);
  });

  it('can cycle back to new while still counting the review', () => {
    saveVocabCard(makeCard());
    const cardId = byWord('ablation').id;

    updateVocabMastery(cardId, 'mastered');
    updateVocabMastery(cardId, 'new');

    expect(byWord('ablation').mastery).toBe('new');
    expect(byWord('ablation').reviewCount).toBe(2);
  });

  it('persists the mastery change to localStorage', () => {
    saveVocabCard(makeCard());
    updateVocabMastery(byWord('ablation').id, 'learning');

    const parsed = JSON.parse(localStorage.getItem(VOCAB_STORAGE_KEY) ?? '[]') as VocabCard[];
    expect(parsed[0]?.mastery).toBe('learning');
    expect(parsed[0]?.reviewCount).toBe(1);
  });

  it('is a no-op for an unknown card id', () => {
    saveVocabCard(makeCard());
    const result = updateVocabMastery('missing-id', 'mastered');

    expect(result).toHaveLength(1);
    expect(result[0]?.reviewCount).toBe(0);
  });

  it('falls back to new for an unknown mastery value', () => {
    saveVocabCard(makeCard());
    const cardId = byWord('ablation').id;

    updateVocabMastery(cardId, 'legendary' as never);
    expect(byWord('ablation').mastery).toBe('new');
  });
});

/* -------------------------------------------------------------------------- */
/* 整体替换（Cloud Sync 合并结果落地）                                           */
/* -------------------------------------------------------------------------- */

describe('replaceAllVocabCards', () => {
  it('replaces the whole store', () => {
    saveVocabCard(makeCard({ id: 'vc-old', word: 'legacy' }));

    replaceAllVocabCards([
      makeCard({ id: 'vc-new-1', word: 'attention' }),
      makeCard({ id: 'vc-new-2', word: 'transformer' }),
    ]);

    const words = listVocabCards()
      .map((card) => card.word)
      .sort();
    expect(words).toEqual(['attention', 'transformer']);
  });

  it('dedupes the merged bundle and keeps the fresher meaning', () => {
    replaceAllVocabCards([
      makeCard({ id: 'vc-1', docId: 'doc-a', word: 'entropy', meaning: '熵（旧）', updatedAt: 1_000 }),
      makeCard({ id: 'vc-1', docId: 'doc-a', word: 'Entropy', meaning: '熵（新）', updatedAt: 2_000 }),
    ]);

    const cards = listVocabCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]?.meaning).toBe('熵（新）');
    expect(cards[0]?.reviewCount).toBe(0);
  });

  it('drops malformed entries and accepts an empty array', () => {
    replaceAllVocabCards([
      makeCard({ word: 'entropy' }),
      { word: '' } as VocabCard,
      { bogus: true } as unknown as VocabCard,
      null as unknown as VocabCard,
    ]);
    expect(listVocabCards()).toHaveLength(1);

    replaceAllVocabCards([]);
    expect(listVocabCards()).toEqual([]);
    expect(localStorage.getItem(VOCAB_STORAGE_KEY)).toBe('[]');
  });
});

/* -------------------------------------------------------------------------- */
/* Anki CSV 导出                                                               */
/* -------------------------------------------------------------------------- */

describe('exportVocabToAnkiCsv', () => {
  it('emits a UTF-8 BOM, the documented header and CRLF line endings', () => {
    const csv = exportVocabToAnkiCsv([]);

    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toBe(`\uFEFF${VOCAB_CSV_HEADER.join(',')}\r\n`);
    expect(VOCAB_CSV_HEADER).toEqual(['Word', 'Phonetic', 'Meaning', 'Context', 'Mastery']);
  });

  it('writes one RFC-4180 row per card, in the given order', () => {
    const csv = exportVocabToAnkiCsv([
      makeCard({ word: 'ablation', meaning: '消融实验' }),
      makeCard({ id: 'vc-2', word: 'entropy', phonetic: '', meaning: '熵', mastery: 'mastered' }),
    ]);

    const lines = csv.slice(1).split('\r\n').filter(Boolean);
    expect(lines[0]).toBe('Word,Phonetic,Meaning,Context,Mastery');
    expect(lines[1]).toBe(
      'ablation,/əˈbleɪʃ(ə)n/,消融实验,We ran an ablation study on the encoder.,new',
    );
    expect(lines[2]).toBe('entropy,,熵,We ran an ablation study on the encoder.,mastered');
    expect(lines).toHaveLength(3);
  });

  it('quotes fields containing commas, quotes and newlines', () => {
    const csv = exportVocabToAnkiCsv([
      makeCard({
        word: 'quote',
        meaning: '含逗号, 与"引号"',
        contextSentence: 'Line one.\nLine two.',
        phonetic: '',
      }),
    ]);

    const row = csv.slice(1).split('\r\n')[1] ?? '';
    expect(row).toContain('"含逗号, 与""引号"""');
    expect(row).toContain('"Line one.\nLine two."');
  });

  it('trims surrounding whitespace in exported fields', () => {
    const csv = exportVocabToAnkiCsv([makeCard({ word: ' entropy ', meaning: ' 熵 ' })]);

    const row = csv.slice(1).split('\r\n')[1] ?? '';
    expect(row.startsWith('entropy,')).toBe(true);
    expect(row).toContain(',熵,');
    expect(row).not.toContain('"');
  });

  it('skips empty and nullish entries', () => {
    const csv = exportVocabToAnkiCsv([
      makeCard({ word: 'entropy' }),
      null as unknown as VocabCard,
      makeCard({ word: '   ' }),
    ]);

    expect(csv.slice(1).split('\r\n').filter(Boolean)).toHaveLength(2);
  });

  it('is a pure function of its input', () => {
    const cards = [makeCard()];
    expect(exportVocabToAnkiCsv(cards)).toBe(exportVocabToAnkiCsv(cards));
  });
});
