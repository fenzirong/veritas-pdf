/**
 * VeritasPDF — 生词本服务（Vocabulary Book）
 *
 * 学术阅读的真正产出是「可复习的词汇资产」：查词时把该词连同它在论文中的
 * 原始语境句一起收进来，之后靠反复抽背把被动认得变成主动掌握。
 *
 * 设计要点：
 * 1. **同步 API**：全部为同步函数，便于在 React 事件回调里直接
 *    `setState(listVocabCards(docId))`，不引入额外的加载态。
 * 2. **localStorage 持久化 + 内存兜底**：单键 JSON（`veritas-pdf:vocab-cards`）。
 *    隐私模式、配额写满、jsdom 无 Storage 时自动降级为模块内内存副本——
 *    功能照常，只是刷新后丢失。
 * 3. **去重语义**：同一作用域（`docId`）内，`word` 不区分大小写唯一。
 *    重复收藏只更新释义 / 语境 / 时间，不重置用户的复习进度。
 * 4. **Anki 导出**：UTF-8 BOM + RFC-4180 CSV，Excel / Anki 打开中文不乱码。
 */

import type { VocabCard, VocabMastery } from '../types';

/* -------------------------------------------------------------------------- */
/* 常量                                                                        */
/* -------------------------------------------------------------------------- */

export const VOCAB_STORAGE_KEY = 'veritas-pdf:vocab-cards';

/** Anki 导入表头（顺序即列顺序，测试与 UI 提示共用） */
export const VOCAB_CSV_HEADER = ['Word', 'Phonetic', 'Meaning', 'Context', 'Mastery'] as const;

/** 掌握度循环顺序：新词 → 熟悉 → 已掌握 → 新词 */
export const MASTERY_ORDER: ReadonlyArray<VocabMastery> = ['new', 'learning', 'mastered'];

const CRLF = '\r\n';
const UTF8_BOM = '\uFEFF';

const MASTERY_VALUES: ReadonlyArray<VocabMastery> = ['new', 'learning', 'mastered'];

/* -------------------------------------------------------------------------- */
/* 存储后端                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * 内存镜像：localStorage 不可用、或某次写入抛错（配额/隐私模式）时的唯一真相。
 * 即使 localStorage 可用也会同步维护，保证同一会话内读到的永远是最新写入。
 */
let memorySnapshot: VocabCard[] = [];
/** 是否已经尝试过从 localStorage 载入（避免每次读都重新解析整包 JSON） */
let hydrated = false;

function storageBackend(): Storage | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const probe = '__veritas_pdf_vocab_probe__';
    localStorage.setItem(probe, '1');
    localStorage.removeItem(probe);
    return localStorage;
  } catch {
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* 规范化                                                                       */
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

function toStringValue(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function toMastery(value: unknown): VocabMastery {
  return typeof value === 'string' && (MASTERY_VALUES as ReadonlyArray<string>).includes(value)
    ? (value as VocabMastery)
    : 'new';
}

/** 生成稳定且唯一的卡片 id；不安全上下文里 crypto.randomUUID 可能缺失 */
export function createVocabCardId(): string {
  const globalCrypto = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  if (globalCrypto && typeof globalCrypto.randomUUID === 'function') {
    return `vc-${globalCrypto.randomUUID()}`;
  }
  return `vc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 去重键：作用域 + 归一化单词 */
function cardKey(docId: string | null, word: string): string {
  return `${docId ?? ''}::${word.trim().toLowerCase()}`;
}

function keyOf(card: VocabCard): string {
  return cardKey(card.docId, card.word);
}

/**
 * 把任意来源（localStorage、Cloud Sync 合并包、导入备份）的数据
 * 收敛成合法的 `VocabCard`。单词为空的条目直接丢弃。
 */
export function normalizeVocabCard(candidate: unknown): VocabCard | null {
  if (!isRecord(candidate)) return null;

  const word = toStringValue(candidate['word']).trim();
  if (!word) return null;

  const now = Date.now();
  const createdAt = toFiniteNumber(candidate['createdAt']) ?? now;
  const updatedAt = toFiniteNumber(candidate['updatedAt']) ?? createdAt;
  const reviewCount = toFiniteNumber(candidate['reviewCount']);
  const pageNumber = toFiniteNumber(candidate['pageNumber']);
  const rawDocId = candidate['docId'];
  const id = toStringValue(candidate['id']).trim();

  const card: VocabCard = {
    id: id || createVocabCardId(),
    docId: typeof rawDocId === 'string' && rawDocId.trim() !== '' ? rawDocId : null,
    word,
    meaning: toStringValue(candidate['meaning']),
    contextSentence: toStringValue(candidate['contextSentence']),
    mastery: toMastery(candidate['mastery']),
    reviewCount: reviewCount !== null && reviewCount >= 0 ? Math.trunc(reviewCount) : 0,
    createdAt,
    updatedAt,
  };

  const phonetic = toStringValue(candidate['phonetic']).trim();
  if (phonetic) card.phonetic = phonetic;

  if (pageNumber !== null && pageNumber >= 1) card.pageNumber = Math.trunc(pageNumber);

  return card;
}

/** 排序：最近更新的在前；同一时间戳按单词字母序，保证输出确定性 */
function sortCards(cards: VocabCard[]): VocabCard[] {
  return cards
    .slice()
    .sort(
      (a, b) => b.updatedAt - a.updatedAt || a.word.localeCompare(b.word) || a.id.localeCompare(b.id),
    );
}

/** 按去重键合并：内容取「更新更晚」的一方，保留更早创建时间与更高复习计数 */
function dedupeCards(cards: VocabCard[]): VocabCard[] {
  const map = new Map<string, VocabCard>();

  for (const card of cards) {
    const key = keyOf(card);
    const existing = map.get(key);
    if (!existing) {
      map.set(key, card);
      continue;
    }

    const newer = card.updatedAt >= existing.updatedAt ? card : existing;
    const older = newer === card ? existing : card;
    map.set(key, {
      ...newer,
      id: older.id || newer.id,
      createdAt: Math.min(existing.createdAt, card.createdAt),
      reviewCount: Math.max(existing.reviewCount, card.reviewCount),
      updatedAt: Math.max(existing.updatedAt, card.updatedAt),
    });
  }

  return [...map.values()];
}

/* -------------------------------------------------------------------------- */
/* 读写                                                                        */
/* -------------------------------------------------------------------------- */

/** 读取全部卡片（已规范化、已去重、已排序）。 */
export function readAllVocabCards(): VocabCard[] {
  if (!hydrated) {
    hydrated = true;
    const backend = storageBackend();
    if (backend) {
      try {
        const raw = backend.getItem(VOCAB_STORAGE_KEY);
        if (raw) {
          const parsed: unknown = JSON.parse(raw);
          if (Array.isArray(parsed)) {
            memorySnapshot = dedupeCards(
              parsed
                .map((item) => normalizeVocabCard(item))
                .filter((item): item is VocabCard => item !== null),
            );
          }
        }
      } catch {
        // 损坏的 JSON：保留内存现状，不把异常抛给 UI。
      }
    }
  }

  return sortCards(memorySnapshot);
}

/** 落盘 + 更新内存镜像。写入失败不影响本会话可用性。 */
function persistCards(cards: VocabCard[]): void {
  memorySnapshot = dedupeCards(cards);
  hydrated = true;

  const backend = storageBackend();
  if (!backend) return;
  try {
    backend.setItem(VOCAB_STORAGE_KEY, JSON.stringify(memorySnapshot));
  } catch {
    // 配额写满 / 隐私模式：内存镜像仍然有效。
  }
}

/* -------------------------------------------------------------------------- */
/* CRUD                                                                        */
/* -------------------------------------------------------------------------- */

/**
 * 列出卡片。
 * - `docId` 省略（`undefined`）→ 全部卡片（导出、合并、统计用）
 * - `docId === null`          → 仅全局卡片（不属于任何文档）
 * - `docId === '<id>'`        → 该文档的卡片 + 全局卡片
 */
export function listVocabCards(docId?: string | null): VocabCard[] {
  const cards = readAllVocabCards();
  if (docId === undefined) return cards;

  const scope = typeof docId === 'string' && docId.trim() !== '' ? docId : null;
  return cards.filter((card) => (card.docId ?? null) === null || card.docId === scope);
}

/**
 * 新增或更新一条卡片。
 * 去重键为「作用域 + 小写 word」：命中则只更新释义 / 语境 / 音标 / 页码 / `updatedAt`，
 * 保留原有 `id`、`createdAt`、`mastery` 与 `reviewCount`（不重置复习进度）。
 */
export function saveVocabCard(card: VocabCard): VocabCard[] {
  const now = Date.now();
  const incoming = normalizeVocabCard({ ...card, updatedAt: now });
  if (!incoming) return readAllVocabCards();

  const cards = readAllVocabCards();
  const index = cards.findIndex((item) => keyOf(item) === keyOf(incoming));

  if (index >= 0) {
    const existing = cards[index] as VocabCard;
    const merged: VocabCard = {
      ...existing,
      word: incoming.word,
      meaning: incoming.meaning || existing.meaning,
      contextSentence: incoming.contextSentence || existing.contextSentence,
      updatedAt: now,
    };

    // 音标 / 页码：新值有就覆盖，没有就保留旧值
    if (incoming.phonetic) merged.phonetic = incoming.phonetic;
    else if (existing.phonetic) merged.phonetic = existing.phonetic;

    if (incoming.pageNumber !== undefined) merged.pageNumber = incoming.pageNumber;
    else if (existing.pageNumber !== undefined) merged.pageNumber = existing.pageNumber;

    cards[index] = merged;
  } else {
    cards.push(incoming);
  }

  persistCards(cards);
  return readAllVocabCards();
}

/** 更新掌握度，同时 `reviewCount + 1` 并刷新 `updatedAt`。 */
export function updateVocabMastery(cardId: string, mastery: VocabMastery): VocabCard[] {
  const cards = readAllVocabCards();
  const index = cards.findIndex((card) => card.id === cardId);
  if (index < 0) return cards;

  const existing = cards[index] as VocabCard;
  cards[index] = {
    ...existing,
    mastery: toMastery(mastery),
    reviewCount: existing.reviewCount + 1,
    updatedAt: Date.now(),
  };

  persistCards(cards);
  return readAllVocabCards();
}

/** 删除一条卡片。 */
export function deleteVocabCard(cardId: string): VocabCard[] {
  const cards = readAllVocabCards().filter((card) => card.id !== cardId);
  persistCards(cards);
  return readAllVocabCards();
}

/**
 * 整体替换（应用 Cloud Sync 合并后的 bundle 时使用）。
 * 入参会先规范化 + 按去重键合并，非法条目丢弃。
 */
export function replaceAllVocabCards(cards: VocabCard[]): void {
  const normalized: VocabCard[] = [];
  for (const candidate of Array.isArray(cards) ? cards : []) {
    const card = normalizeVocabCard(candidate);
    if (card) normalized.push(card);
  }
  persistCards(normalized);
}

/* -------------------------------------------------------------------------- */
/* Anki 导出                                                                    */
/* -------------------------------------------------------------------------- */

/** RFC-4180 字段转义：含 `"` `,` CR LF 或首尾空白时整体加引号，内部 `"` 双写 */
function csvField(value: string | null | undefined): string {
  const text = typeof value === 'string' ? value : '';
  const needsQuoting = /[",\r\n]/.test(text) || text !== text.trim();
  if (!needsQuoting) return text;
  return `"${text.replace(/"/g, '""')}"`;
}

function csvRow(fields: Array<string | null | undefined>): string {
  return fields.map(csvField).join(',');
}

/**
 * 导出 Anki 可直接导入的 CSV：
 * `Word,Phonetic,Meaning,Context,Mastery`，UTF-8 BOM 前置，行尾 CRLF。
 * 纯函数——不读时钟、不读存储，相同输入必然得到相同输出。
 */
export function exportVocabToAnkiCsv(cards: VocabCard[]): string {
  const rows: string[] = [csvRow([...VOCAB_CSV_HEADER])];

  for (const card of Array.isArray(cards) ? cards : []) {
    if (!card) continue;
    const word = (card.word ?? '').trim();
    if (!word) continue;

    rows.push(
      csvRow([
        word,
        (card.phonetic ?? '').trim(),
        (card.meaning ?? '').trim(),
        (card.contextSentence ?? '').trim(),
        toMastery(card.mastery),
      ]),
    );
  }

  return `${UTF8_BOM}${rows.join(CRLF)}${CRLF}`;
}

/* -------------------------------------------------------------------------- */
/* 测试支撑                                                                     */
/* -------------------------------------------------------------------------- */

/** 清空内存镜像与 localStorage 单键。仅供单元测试与「重置本地数据」使用。 */
export function resetVocabStateForTests(): void {
  memorySnapshot = [];
  hydrated = false;

  const backend = storageBackend();
  if (!backend) return;
  try {
    backend.removeItem(VOCAB_STORAGE_KEY);
  } catch {
    // 忽略：无可用存储。
  }
}
