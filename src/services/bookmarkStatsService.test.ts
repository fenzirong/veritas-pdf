import { beforeEach, describe, expect, it } from 'vitest';
import {
  BOOKMARKS_STORAGE_KEY,
  DEFAULT_WORDS_PER_MINUTE,
  DEFAULT_WORDS_PER_PAGE,
  READING_STATS_STORAGE_KEY,
  deleteBookmark,
  estimateRemainingMinutes,
  formatReadingDuration,
  listBookmarks,
  loadReadingStats,
  recordReadingTick,
  resetBookmarkStatsForTests,
  toggleBookmark,
  updateBookmarkLabel,
} from './bookmarkStatsService';
import { TTS_SOURCE_LANG, TTS_TRANSLATED_LANG, buildTtsQueue, isTtsSupported } from './ttsService';
import type { ExtractedParagraph, ParagraphTranslationResult } from '../types';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

function makeParagraph(overrides: Partial<ExtractedParagraph> = {}): ExtractedParagraph {
  return {
    id: 'p-1',
    pageNumber: 1,
    indexOnPage: 0,
    column: 0,
    kind: 'body',
    text: 'We propose a rigorous neural document translation pipeline.',
    bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.05 },
    ...overrides,
  };
}

function makeTranslation(
  paragraphId: string,
  translatedText: string,
  overrides: Partial<ParagraphTranslationResult> = {},
): ParagraphTranslationResult {
  return {
    paragraphId,
    pageNumber: 1,
    sourceText: 'source',
    translatedText,
    qa: { passed: true, score: 100, issues: [] },
    provider: 'demo-rigorous',
    model: 'demo-rigorous',
    cached: false,
    translatedAt: 1739600000000,
    ...overrides,
  };
}

function seedBookmarks(docId: string, payload: unknown): void {
  localStorage.setItem(BOOKMARKS_STORAGE_KEY, JSON.stringify({ [docId]: payload }));
}

beforeEach(() => {
  resetBookmarkStatsForTests();
});

/* -------------------------------------------------------------------------- */
/* Bookmarks                                                                  */
/* -------------------------------------------------------------------------- */

describe('bookmarks', () => {
  it('toggles a bookmark on and off for a page', () => {
    const added = toggleBookmark('doc-1', 3);
    expect(added.added).toBe(true);
    expect(added.bookmarks).toHaveLength(1);
    expect(added.bookmarks[0].pageNumber).toBe(3);
    expect(added.bookmarks[0].label).toBe('第 3 页');
    expect(added.bookmarks[0].docId).toBe('doc-1');
    expect(added.bookmarks[0].id.length).toBeGreaterThan(0);

    const removed = toggleBookmark('doc-1', 3);
    expect(removed.added).toBe(false);
    expect(removed.bookmarks).toEqual([]);
  });

  it('honours a custom default label and keeps the list ordered by page', () => {
    toggleBookmark('doc-1', 7, '  方法论  ');
    toggleBookmark('doc-1', 2);

    const bookmarks = listBookmarks('doc-1');
    expect(bookmarks.map((bookmark) => bookmark.pageNumber)).toEqual([2, 7]);
    expect(bookmarks[1].label).toBe('方法论');
  });

  it('ignores invalid page numbers', () => {
    expect(toggleBookmark('doc-1', 0).added).toBe(false);
    expect(toggleBookmark('doc-1', Number.NaN).added).toBe(false);
    expect(listBookmarks('doc-1')).toEqual([]);
  });

  it('updates a label and falls back to the default page label', () => {
    const created = toggleBookmark('doc-1', 5);
    const id = created.bookmarks[0].id;

    const renamed = updateBookmarkLabel('doc-1', id, '公式推导');
    expect(renamed[0].label).toBe('公式推导');

    const cleared = updateBookmarkLabel('doc-1', id, '   ');
    expect(cleared[0].label).toBe('第 5 页');

    // 未知 bookmarkId 不产生副作用。
    expect(updateBookmarkLabel('doc-1', 'missing', 'x')).toEqual(cleared);
  });

  it('deletes a bookmark idempotently', () => {
    const first = toggleBookmark('doc-1', 4);
    const second = toggleBookmark('doc-1', 9);
    expect(second.bookmarks).toHaveLength(2);

    const afterDelete = deleteBookmark('doc-1', first.bookmarks[0].id);
    expect(afterDelete.map((bookmark) => bookmark.pageNumber)).toEqual([9]);

    expect(deleteBookmark('doc-1', first.bookmarks[0].id)).toEqual(afterDelete);
  });

  it('keeps documents isolated and persists to localStorage', () => {
    toggleBookmark('doc-1', 1);
    toggleBookmark('doc-2', 8);

    expect(listBookmarks('doc-1').map((bookmark) => bookmark.pageNumber)).toEqual([1]);
    expect(listBookmarks('doc-2').map((bookmark) => bookmark.pageNumber)).toEqual([8]);
    expect(listBookmarks('doc-unknown')).toEqual([]);

    const stored = JSON.parse(localStorage.getItem(BOOKMARKS_STORAGE_KEY) ?? '{}') as Record<
      string,
      unknown[]
    >;
    expect(Object.keys(stored).sort()).toEqual(['doc-1', 'doc-2']);
    expect(stored['doc-2']).toHaveLength(1);
  });

  it('hydrates sanitized records from localStorage and survives garbage', () => {
    seedBookmarks('doc-seed', [
      { id: 'bm_seed', docId: 'doc-seed', pageNumber: 4, label: '第 4 页', createdAt: 1739600000000 },
      { id: 'bm_bad', pageNumber: 0, createdAt: 1 },
      { id: 'bm_seed', pageNumber: 6, createdAt: 2 },
    ]);

    const bookmarks = listBookmarks('doc-seed');
    // 非法页码被丢弃，重复 id 去重。
    expect(bookmarks).toHaveLength(1);
    expect(bookmarks[0].pageNumber).toBe(4);
    expect(bookmarks[0].createdAt).toBe(1739600000000);

    // 垃圾 JSON 必须安静返回空列表，而不是抛错。
    localStorage.setItem(BOOKMARKS_STORAGE_KEY, '{not json');
    resetBookmarkStatsForTests();
    localStorage.setItem(BOOKMARKS_STORAGE_KEY, '{not json');
    expect(listBookmarks('doc-seed')).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* Reading stats                                                              */
/* -------------------------------------------------------------------------- */

describe('reading stats', () => {
  it('returns zeroed defaults for an unknown document', () => {
    expect(loadReadingStats('doc-1')).toEqual({
      docId: 'doc-1',
      totalSeconds: 0,
      visitedPages: [],
      lastActiveAt: 0,
    });
  });

  it('accumulates seconds and dedupes visited pages', () => {
    recordReadingTick('doc-1', 3, 30);
    recordReadingTick('doc-1', 1, 15.5);
    const stats = recordReadingTick('doc-1', 3, 4.5);

    expect(stats.totalSeconds).toBe(50);
    expect(stats.visitedPages).toEqual([1, 3]);
    expect(stats.lastActiveAt).toBeGreaterThan(0);

    // 负数 / 非法增量按 0 处理，非法页码不入集合。
    const after = recordReadingTick('doc-1', 0, Number.NaN);
    expect(after.totalSeconds).toBe(50);
    expect(after.visitedPages).toEqual([1, 3]);
  });

  it('persists to localStorage with the shared schema', () => {
    recordReadingTick('doc-1', 2, 12);

    const stored = JSON.parse(localStorage.getItem(READING_STATS_STORAGE_KEY) ?? '{}') as Record<
      string,
      { totalSeconds: number; visitedPages: number[]; lastActiveAt: number }
    >;

    expect(stored['doc-1'].totalSeconds).toBe(12);
    expect(stored['doc-1'].visitedPages).toEqual([2]);
    expect(typeof stored['doc-1'].lastActiveAt).toBe('number');
  });

  it('formats durations in Chinese', () => {
    expect(formatReadingDuration(0)).toBe('0 秒');
    expect(formatReadingDuration(-30)).toBe('0 秒');
    expect(formatReadingDuration(Number.NaN)).toBe('0 秒');
    expect(formatReadingDuration(0.4)).toBe('1 秒');
    expect(formatReadingDuration(45)).toBe('45 秒');
    expect(formatReadingDuration(720)).toBe('12 分钟');
    expect(formatReadingDuration(3600)).toBe('1 小时');
    expect(formatReadingDuration(3900)).toBe('1 小时 5 分');
    expect(formatReadingDuration(7320)).toBe('2 小时 2 分');
  });

  it('estimates remaining minutes from unread pages', () => {
    expect(estimateRemainingMinutes(101, 1)).toBe(
      Math.ceil((100 * DEFAULT_WORDS_PER_PAGE) / DEFAULT_WORDS_PER_MINUTE),
    );
    expect(estimateRemainingMinutes(10, 10)).toBe(0);
    expect(estimateRemainingMinutes(10, 99)).toBe(0);
    expect(estimateRemainingMinutes(5, 0, 220)).toBe(5);
    // 非法输入不产生负值。
    expect(estimateRemainingMinutes(Number.NaN, 3)).toBe(0);
    expect(estimateRemainingMinutes(6, -2)).toBe(
      Math.ceil((6 * DEFAULT_WORDS_PER_PAGE) / DEFAULT_WORDS_PER_MINUTE),
    );
  });
});

/* -------------------------------------------------------------------------- */
/* TTS queue                                                                  */
/* -------------------------------------------------------------------------- */

describe('buildTtsQueue', () => {
  const paragraphs: ExtractedParagraph[] = [
    makeParagraph({
      id: 'p-2',
      pageNumber: 1,
      indexOnPage: 1,
      text: 'Second   paragraph\nspans lines.',
    }),
    makeParagraph({ id: 'p-1', pageNumber: 1, indexOnPage: 0, text: 'First paragraph.' }),
    makeParagraph({ id: 'p-blank', pageNumber: 1, indexOnPage: 2, text: '   \n  ' }),
    makeParagraph({ id: 'p-3', pageNumber: 2, indexOnPage: 0, text: 'Third paragraph.' }),
  ];

  const translations = new Map<string, ParagraphTranslationResult>([
    ['p-1', makeTranslation('p-1', '第一段。')],
    ['p-2', makeTranslation('p-2', '第二段。')],
    // p-3 故意漏译
  ]);

  it('builds the source queue in reading order with en-US', () => {
    const queue = buildTtsQueue(paragraphs, translations, 'source');

    expect(queue.map((item) => item.paragraphId)).toEqual(['p-1', 'p-2', 'p-3']);
    expect(queue.every((item) => item.lang === TTS_SOURCE_LANG)).toBe(true);
    expect(queue[1].text).toBe('Second paragraph spans lines.');
    expect(queue.every((item) => item.label === '原文')).toBe(true);
  });

  it('builds the translated queue with zh-CN and skips untranslated paragraphs', () => {
    const queue = buildTtsQueue(paragraphs, translations, 'translated');

    expect(queue.map((item) => item.paragraphId)).toEqual(['p-1', 'p-2']);
    expect(queue.map((item) => item.text)).toEqual(['第一段。', '第二段。']);
    expect(queue.every((item) => item.lang === TTS_TRANSLATED_LANG)).toBe(true);
    expect(queue.every((item) => item.label === '译文')).toBe(true);
  });

  it('alternates source and translated items per paragraph in bilingual mode', () => {
    const queue = buildTtsQueue(paragraphs, translations, 'bilingual');

    expect(queue.map((item) => [item.paragraphId, item.lang])).toEqual([
      ['p-1', TTS_SOURCE_LANG],
      ['p-1', TTS_TRANSLATED_LANG],
      ['p-2', TTS_SOURCE_LANG],
      ['p-2', TTS_TRANSLATED_LANG],
      // p-3 无译文 → 只保留原文条目
      ['p-3', TTS_SOURCE_LANG],
    ]);
    expect(queue.map((item) => item.text)).toEqual([
      'First paragraph.',
      '第一段。',
      'Second paragraph spans lines.',
      '第二段。',
      'Third paragraph.',
    ]);
  });

  it('returns an empty queue when there is nothing to read', () => {
    expect(buildTtsQueue([], new Map(), 'source')).toEqual([]);

    const onlyBlank = [makeParagraph({ id: 'blank', text: ' \n\t ' })];
    expect(buildTtsQueue(onlyBlank, new Map(), 'source')).toEqual([]);
    expect(buildTtsQueue(onlyBlank, new Map(), 'bilingual')).toEqual([]);
  });

  it('detects speech synthesis support without throwing', () => {
    expect(typeof isTtsSupported()).toBe('boolean');
  });
});
