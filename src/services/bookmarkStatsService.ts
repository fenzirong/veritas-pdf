/**
 * VeritasPDF - 书签与阅读统计服务
 *
 * 参考实现：
 * - Kindle / 微信读书：按页打书签，书签带可编辑便签名
 * - Readest：阅读时长累计 + 已读页集合，用于「剩余阅读时间」估算
 *
 * 持久化策略：`localStorage` 双键 JSON 存储（书签 / 阅读统计各一键），
 * 读写全部包在 try/catch 中；隐私模式、配额写满、jsdom 无 Storage 时
 * 自动降级到模块内 `Map` 内存副本 —— 功能照常，只是刷新后丢失。
 */

import type { PdfBookmark, ReadingStats } from '../types';

/* -------------------------------------------------------------------------- */
/* 常量                                                                        */
/* -------------------------------------------------------------------------- */

export const BOOKMARKS_STORAGE_KEY = 'veritas-pdf:bookmarks';
export const READING_STATS_STORAGE_KEY = 'veritas-pdf:reading-stats';

/** 学术 PDF 单页平均词量（英文单词 / 中文词混合经验值）。 */
export const DEFAULT_WORDS_PER_PAGE = 350;
/** 朗读/默读平均速度（词/分钟）。 */
export const DEFAULT_WORDS_PER_MINUTE = 220;

/* -------------------------------------------------------------------------- */
/* 存储后端                                                                     */
/* -------------------------------------------------------------------------- */

type BookmarkRecord = Record<string, PdfBookmark[]>;
type StatsRecord = Record<string, ReadingStats>;

/** 内存兜底副本：localStorage 不可用或写入失败时作为唯一真相。 */
const memoryBookmarks = new Map<string, PdfBookmark[]>();
const memoryStats = new Map<string, ReadingStats>();

/** 是否有文档已经从 localStorage 载入过（避免每次调用都解析整包 JSON）。 */
const hydratedBookmarks = new Set<string>();
const hydratedStats = new Set<string>();

function storageBackend(): Storage | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const probe = '__veritas_pdf_bm_probe__';
    localStorage.setItem(probe, '1');
    localStorage.removeItem(probe);
    return localStorage;
  } catch {
    return null;
  }
}

function readRecord(key: string): Record<string, unknown> {
  const backend = storageBackend();
  if (!backend) return {};
  try {
    const raw = backend.getItem(key);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    return parsed as Record<string, unknown>;
  } catch {
    return {};
  }
}

function writeRecord(key: string, value: Record<string, unknown>): void {
  const backend = storageBackend();
  if (!backend) return;
  try {
    backend.setItem(key, JSON.stringify(value));
  } catch {
    // 配额写满 / 隐私模式：内存副本仍然有效。
  }
}

/* -------------------------------------------------------------------------- */
/* 规范化                                                                       */
/* -------------------------------------------------------------------------- */

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function defaultBookmarkLabel(pageNumber: number): string {
  return `第 ${pageNumber} 页`;
}

function normalizeBookmark(candidate: unknown, docId: string): PdfBookmark | null {
  if (typeof candidate !== 'object' || candidate === null) return null;
  const raw = candidate as Record<string, unknown>;

  const pageNumber = toFiniteNumber(raw['pageNumber']);
  if (pageNumber === null || pageNumber < 1) return null;

  const id = typeof raw['id'] === 'string' && raw['id'] ? raw['id'] : `bm_${pageNumber}`;
  const createdAt = toFiniteNumber(raw['createdAt']) ?? Date.now();
  const label =
    typeof raw['label'] === 'string' && raw['label'].trim()
      ? raw['label'].trim()
      : defaultBookmarkLabel(Math.trunc(pageNumber));

  return {
    id,
    docId: typeof raw['docId'] === 'string' && raw['docId'] ? raw['docId'] : docId,
    pageNumber: Math.trunc(pageNumber),
    label,
    createdAt,
  };
}

function emptyStats(docId: string): ReadingStats {
  return { docId, totalSeconds: 0, visitedPages: [], lastActiveAt: 0 };
}

function normalizeStats(candidate: unknown, docId: string): ReadingStats | null {
  if (typeof candidate !== 'object' || candidate === null) return null;
  const raw = candidate as Record<string, unknown>;

  const totalSeconds = Math.max(0, toFiniteNumber(raw['totalSeconds']) ?? 0);
  const lastActiveAt = Math.max(0, toFiniteNumber(raw['lastActiveAt']) ?? 0);
  const pages = Array.isArray(raw['visitedPages']) ? (raw['visitedPages'] as unknown[]) : [];
  const visitedPages: number[] = [];
  for (const entry of pages) {
    const page = toFiniteNumber(entry);
    if (page === null || page < 1) continue;
    const normalized = Math.trunc(page);
    if (!visitedPages.includes(normalized)) visitedPages.push(normalized);
  }

  return {
    docId: typeof raw['docId'] === 'string' && raw['docId'] ? raw['docId'] : docId,
    totalSeconds,
    visitedPages: visitedPages.sort((a, b) => a - b),
    lastActiveAt,
  };
}

function sortBookmarks(bookmarks: PdfBookmark[]): PdfBookmark[] {
  return [...bookmarks].sort(
    (a, b) => a.pageNumber - b.pageNumber || a.createdAt - b.createdAt || a.id.localeCompare(b.id),
  );
}

let bookmarkSeq = 0;

function createBookmarkId(pageNumber: number): string {
  bookmarkSeq += 1;
  const stamp = Date.now().toString(36);
  const random = Math.random().toString(36).slice(2, 6);
  return `bm_${stamp}${bookmarkSeq.toString(36)}_${pageNumber}_${random}`;
}

/* -------------------------------------------------------------------------- */
/* 水合与落盘                                                                   */
/* -------------------------------------------------------------------------- */

function hydrateBookmarks(docId: string): PdfBookmark[] {
  if (hydratedBookmarks.has(docId)) return memoryBookmarks.get(docId) ?? [];

  const raw = readRecord(BOOKMARKS_STORAGE_KEY)[docId];
  const list = Array.isArray(raw) ? raw : [];
  const bookmarks: PdfBookmark[] = [];
  const seen = new Set<string>();

  for (const candidate of list) {
    const bookmark = normalizeBookmark(candidate, docId);
    if (!bookmark) continue;
    if (seen.has(bookmark.id)) continue;
    seen.add(bookmark.id);
    bookmarks.push(bookmark);
  }

  memoryBookmarks.set(docId, bookmarks);
  hydratedBookmarks.add(docId);
  return bookmarks;
}

function persistBookmarks(docId: string): void {
  const record = readRecord(BOOKMARKS_STORAGE_KEY) as BookmarkRecord;
  record[docId] = memoryBookmarks.get(docId) ?? [];
  writeRecord(BOOKMARKS_STORAGE_KEY, record);
}

function hydrateStats(docId: string): ReadingStats {
  if (hydratedStats.has(docId)) return memoryStats.get(docId) ?? emptyStats(docId);

  const stats = normalizeStats(readRecord(READING_STATS_STORAGE_KEY)[docId], docId);
  const resolved = stats ?? emptyStats(docId);
  memoryStats.set(docId, resolved);
  hydratedStats.add(docId);
  return resolved;
}

function persistStats(docId: string): void {
  const record = readRecord(READING_STATS_STORAGE_KEY) as StatsRecord;
  record[docId] = memoryStats.get(docId) ?? emptyStats(docId);
  writeRecord(READING_STATS_STORAGE_KEY, record);
}

/** 清空内存副本与持久化数据（单测与「重置本地数据」使用）。 */
export function resetBookmarkStatsForTests(): void {
  memoryBookmarks.clear();
  memoryStats.clear();
  hydratedBookmarks.clear();
  hydratedStats.clear();
  bookmarkSeq = 0;

  const backend = storageBackend();
  if (!backend) return;
  try {
    backend.removeItem(BOOKMARKS_STORAGE_KEY);
    backend.removeItem(READING_STATS_STORAGE_KEY);
  } catch {
    // 忽略：无可写存储。
  }
}

/* -------------------------------------------------------------------------- */
/* 书签                                                                         */
/* -------------------------------------------------------------------------- */

/** 某文档的全部书签，按页码升序（同页按创建时间）。 */
export function listBookmarks(docId: string): PdfBookmark[] {
  if (!docId) return [];
  return sortBookmarks(hydrateBookmarks(docId));
}

/**
 * 切换某页书签：已存在则删除（`added: false`），否则新建（`added: true`）。
 * 返回最新完整书签列表，方便调用方直接 setState。
 */
export function toggleBookmark(
  docId: string,
  pageNumber: number,
  defaultLabel?: string,
): { bookmarks: PdfBookmark[]; added: boolean } {
  if (!docId) return { bookmarks: [], added: false };

  const page = Number.isFinite(pageNumber) ? Math.trunc(pageNumber) : 0;
  if (page < 1) return { bookmarks: listBookmarks(docId), added: false };

  const current = hydrateBookmarks(docId);
  const existingIndex = current.findIndex((bookmark) => bookmark.pageNumber === page);

  if (existingIndex >= 0) {
    const next = current.filter((_, index) => index !== existingIndex);
    memoryBookmarks.set(docId, next);
    persistBookmarks(docId);
    return { bookmarks: sortBookmarks(next), added: false };
  }

  const label = (defaultLabel ?? '').trim() || defaultBookmarkLabel(page);
  const created: PdfBookmark = {
    id: createBookmarkId(page),
    docId,
    pageNumber: page,
    label,
    createdAt: Date.now(),
  };
  const next = [...current, created];
  memoryBookmarks.set(docId, next);
  persistBookmarks(docId);

  return { bookmarks: sortBookmarks(next), added: true };
}

/** 重命名书签；空标签会回退为「第 N 页」，找不到书签时原样返回。 */
export function updateBookmarkLabel(
  docId: string,
  bookmarkId: string,
  label: string,
): PdfBookmark[] {
  if (!docId || !bookmarkId) return listBookmarks(docId);

  const current = hydrateBookmarks(docId);
  const index = current.findIndex((bookmark) => bookmark.id === bookmarkId);
  if (index < 0) return sortBookmarks(current);

  const trimmed = (label ?? '').trim();
  const next = [...current];
  next[index] = {
    ...current[index],
    label: trimmed || defaultBookmarkLabel(current[index].pageNumber),
  };

  memoryBookmarks.set(docId, next);
  persistBookmarks(docId);
  return sortBookmarks(next);
}

/** 删除书签；幂等，找不到时原样返回。 */
export function deleteBookmark(docId: string, bookmarkId: string): PdfBookmark[] {
  if (!docId || !bookmarkId) return listBookmarks(docId);

  const current = hydrateBookmarks(docId);
  const next = current.filter((bookmark) => bookmark.id !== bookmarkId);
  if (next.length === current.length) return sortBookmarks(current);

  memoryBookmarks.set(docId, next);
  persistBookmarks(docId);
  return sortBookmarks(next);
}

/* -------------------------------------------------------------------------- */
/* 阅读统计                                                                     */
/* -------------------------------------------------------------------------- */

/** 某文档的阅读统计；无记录时返回零值对象（不落盘）。 */
export function loadReadingStats(docId: string): ReadingStats {
  if (!docId) return emptyStats('');
  const stats = hydrateStats(docId);
  return { ...stats, visitedPages: [...stats.visitedPages] };
}

/**
 * 累加一次阅读心跳。
 * `deltaSeconds` 非法/为负时按 0 处理；页码合法则并入 `visitedPages`（去重升序）。
 * 返回累加后的最新统计。
 */
export function recordReadingTick(
  docId: string,
  pageNumber: number,
  deltaSeconds: number,
): ReadingStats {
  if (!docId) return emptyStats('');

  const stats = hydrateStats(docId);
  const delta = Number.isFinite(deltaSeconds) ? Math.max(0, deltaSeconds) : 0;
  const page = Number.isFinite(pageNumber) ? Math.trunc(pageNumber) : 0;

  const visitedPages = [...stats.visitedPages];
  if (page >= 1 && !visitedPages.includes(page)) {
    visitedPages.push(page);
    visitedPages.sort((a, b) => a - b);
  }

  const next: ReadingStats = {
    docId,
    totalSeconds: Math.max(0, stats.totalSeconds + delta),
    visitedPages,
    lastActiveAt: Date.now(),
  };

  memoryStats.set(docId, next);
  persistStats(docId);
  return { ...next, visitedPages: [...next.visitedPages] };
}

/* -------------------------------------------------------------------------- */
/* 纯计算                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * 人类可读的阅读时长。
 * - `< 60s`  → `45 秒`
 * - `< 1h`   → `12 分钟` / `1 分钟`
 * - `>= 1h`  → `1 小时 5 分` / `2 小时`
 */
export function formatReadingDuration(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) return '0 秒';

  const seconds = Math.round(totalSeconds);
  if (seconds < 60) return `${Math.max(1, seconds)} 秒`;

  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟`;

  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  return restMinutes > 0 ? `${hours} 小时 ${restMinutes} 分` : `${hours} 小时`;
}

/**
 * 估算剩余阅读时间（分钟）。
 * 剩余页数 × 每页词量 ÷ 阅读速度；已读完返回 0。
 * `visitedCount` 大于 `totalPages` 时按 0 页剩余处理。
 */
export function estimateRemainingMinutes(
  totalPages: number,
  visitedCount: number,
  wordsPerPage: number = DEFAULT_WORDS_PER_PAGE,
): number {
  const total = Number.isFinite(totalPages) ? Math.max(0, Math.trunc(totalPages)) : 0;
  const visited = Number.isFinite(visitedCount) ? Math.max(0, Math.trunc(visitedCount)) : 0;
  const words =
    Number.isFinite(wordsPerPage) && wordsPerPage > 0 ? wordsPerPage : DEFAULT_WORDS_PER_PAGE;

  const remainingPages = Math.max(0, total - visited);
  if (remainingPages === 0) return 0;

  return Math.ceil((remainingPages * words) / DEFAULT_WORDS_PER_MINUTE);
}
