/**
 * VeritasPDF - Local persistence.
 *
 * Primary backend: IndexedDB database `veritas-pdf-db` (v1) with five stores:
 *   documents | documentBlobs | annotations | glossary | translationCache
 *
 * Everything degrades to an in-memory `Map` backend when `indexedDB` is missing (jsdom unit
 * tests, private webviews) so the whole reader keeps working - it just forgets on reload.
 * Every store is keyed by `id` (translationCache uses the cache key as `id`), which keeps the
 * IndexedDB and memory backends structurally identical.
 */

import type {
  AppSettings,
  GlossaryEntry,
  NormalizedRect,
  PdfAnnotation,
  PdfDocumentMeta,
} from '../types';

/* -------------------------------------------------------------------------- */
/* Constants                                                                  */
/* -------------------------------------------------------------------------- */

const DB_NAME = 'veritas-pdf-db';
const DB_VERSION = 1;
const SETTINGS_STORAGE_KEY = 'veritas-pdf:settings';

export const STORE_NAMES = [
  'documents',
  'documentBlobs',
  'annotations',
  'glossary',
  'translationCache',
] as const;

export type StoreName = (typeof STORE_NAMES)[number];

/** Shape stored in `documentBlobs`. */
interface DocumentBlobRecord {
  id: string;
  docId: string;
  bytes: Uint8Array;
  savedAt: number;
}

/** Shape stored in `translationCache`. */
interface TranslationCacheRecord<T = unknown> {
  id: string;
  value: T;
  createdAt: number;
}

interface StoredRecord {
  id: string;
}

/* -------------------------------------------------------------------------- */
/* Backend plumbing                                                           */
/* -------------------------------------------------------------------------- */

const memoryStores = new Map<StoreName, Map<string, unknown>>();
for (const name of STORE_NAMES) memoryStores.set(name, new Map<string, unknown>());

let dbPromise: Promise<IDBDatabase | null> | null = null;
let memoryOnly = false;
let settingsFallback: AppSettings | null = null;

function memoryStore(name: StoreName): Map<string, unknown> {
  const store = memoryStores.get(name);
  if (store) return store;
  const created = new Map<string, unknown>();
  memoryStores.set(name, created);
  return created;
}

function indexedDbFactory(): IDBFactory | null {
  try {
    if (typeof indexedDB === 'undefined') return null;
    return indexedDB;
  } catch {
    return null;
  }
}

function openDb(): Promise<IDBDatabase | null> {
  if (memoryOnly) return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  if (typeof window === 'undefined' && typeof self === 'undefined') {
    memoryOnly = true;
    return Promise.resolve(null);
  }

  const factory = indexedDbFactory();
  if (!factory) {
    memoryOnly = true;
    return Promise.resolve(null);
  }

  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    let request: IDBOpenDBRequest;
    try {
      request = factory.open(DB_NAME, DB_VERSION);
    } catch {
      memoryOnly = true;
      resolve(null);
      return;
    }

    request.onupgradeneeded = () => {
      const database = request.result;
      for (const name of STORE_NAMES) {
        if (!database.objectStoreNames.contains(name)) {
          database.createObjectStore(name, { keyPath: 'id' });
        }
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      memoryOnly = true;
      resolve(null);
    };
    request.onblocked = () => {
      memoryOnly = true;
      resolve(null);
    };
  });

  return dbPromise;
}

async function putRecord(name: StoreName, record: StoredRecord): Promise<void> {
  const database = await openDb();
  if (!database) {
    memoryStore(name).set(record.id, record);
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction(name, 'readwrite');
    transaction.objectStore(name).put(record);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB write failed.'));
    transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB write aborted.'));
  });
}

async function getRecord<T>(name: StoreName, id: string): Promise<T | null> {
  const database = await openDb();
  if (!database) {
    const record = memoryStore(name).get(id);
    return record === undefined ? null : (record as T);
  }

  return new Promise<T | null>((resolve, reject) => {
    const transaction = database.transaction(name, 'readonly');
    const request = transaction.objectStore(name).get(id);
    request.onsuccess = () => resolve((request.result as T | undefined) ?? null);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB read failed.'));
  });
}

async function getAllRecords<T>(name: StoreName): Promise<T[]> {
  const database = await openDb();
  if (!database) {
    return [...memoryStore(name).values()] as T[];
  }

  return new Promise<T[]>((resolve, reject) => {
    const transaction = database.transaction(name, 'readonly');
    const request = transaction.objectStore(name).getAll();
    request.onsuccess = () => resolve((request.result as T[] | undefined) ?? []);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB read failed.'));
  });
}

async function deleteRecord(name: StoreName, id: string): Promise<void> {
  const database = await openDb();
  if (!database) {
    memoryStore(name).delete(id);
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction(name, 'readwrite');
    transaction.objectStore(name).delete(id);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB delete failed.'));
    transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB delete aborted.'));
  });
}

async function clearStore(name: StoreName): Promise<void> {
  const database = await openDb();
  if (!database) {
    memoryStore(name).clear();
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction(name, 'readwrite');
    transaction.objectStore(name).clear();
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB clear failed.'));
    transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB clear aborted.'));
  });
}

/**
 * Wipe every in-memory store, the cached connection flag and the persisted settings.
 * Intended for unit tests and for a "reset local data" action.
 */
export function resetLocalStateForTests(): void {
  for (const name of STORE_NAMES) memoryStore(name).clear();
  settingsFallback = null;
  try {
    storageBackend()?.removeItem(SETTINGS_STORAGE_KEY);
  } catch {
    // Ignore: no storage available.
  }
}

/* -------------------------------------------------------------------------- */
/* Documents                                                                  */
/* -------------------------------------------------------------------------- */

/** Persist document metadata together with its raw bytes. */
export async function saveDocument(
  meta: PdfDocumentMeta,
  bytes: Uint8Array,
): Promise<PdfDocumentMeta> {
  const stored: PdfDocumentMeta = { ...meta };
  const blob: DocumentBlobRecord = {
    id: stored.id,
    docId: stored.id,
    bytes: new Uint8Array(bytes),
    savedAt: Date.now(),
  };

  await putRecord('documents', stored);
  await putRecord('documentBlobs', blob);

  return stored;
}

/** All documents, most recently opened first. */
export async function listDocuments(): Promise<PdfDocumentMeta[]> {
  const documents = await getAllRecords<PdfDocumentMeta>('documents');
  return documents.sort(
    (a, b) => (b.lastOpenedAt ?? 0) - (a.lastOpenedAt ?? 0) || (b.addedAt ?? 0) - (a.addedAt ?? 0),
  );
}

/** Raw bytes for a document, or `null` when unknown. Returns a defensive copy. */
export async function getDocumentBytes(docId: string): Promise<Uint8Array | null> {
  const record = await getRecord<DocumentBlobRecord>('documentBlobs', docId);
  if (!record || !record.bytes) return null;

  // IndexedDB hands back a real Uint8Array; structured-clone edge cases may give an ArrayBuffer.
  const raw = record.bytes as Uint8Array | ArrayBuffer;
  if (raw instanceof Uint8Array) return new Uint8Array(raw);
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  return null;
}

/** Update metadata only (reading position, page count, title...). */
export async function updateDocumentMeta(meta: PdfDocumentMeta): Promise<PdfDocumentMeta> {
  const stored: PdfDocumentMeta = { ...meta };
  await putRecord('documents', stored);
  return stored;
}

/** Delete a document, its bytes, and all of its annotations. */
export async function deleteDocument(docId: string): Promise<void> {
  await deleteRecord('documents', docId);
  await deleteRecord('documentBlobs', docId);

  const annotations = await getAllRecords<PdfAnnotation>('annotations');
  for (const annotation of annotations) {
    if (annotation.docId === docId) await deleteRecord('annotations', annotation.id);
  }
}

/* -------------------------------------------------------------------------- */
/* Annotations                                                                */
/* -------------------------------------------------------------------------- */

const ANNOTATION_TYPES = ['highlight', 'underline', 'strikethrough', 'area', 'note'] as const;
const ANNOTATION_COLORS = ['yellow', 'green', 'blue', 'pink', 'purple'] as const;
const THEMES = ['dark', 'light', 'sepia'] as const;
const PROVIDERS = ['openai-compatible', 'deepl', 'ollama', 'demo-rigorous'] as const;
const DOMAINS = ['academic', 'computer-science', 'medicine', 'law', 'finance', 'general'] as const;

function clamp01(value: unknown): number {
  const numeric = typeof value === 'number' && Number.isFinite(value) ? value : 0;
  if (numeric < 0) return 0;
  if (numeric > 1) return 1;
  return numeric;
}

function normalizeRect(rect: Partial<NormalizedRect> | null | undefined): NormalizedRect {
  return {
    x: clamp01(rect?.x),
    y: clamp01(rect?.y),
    width: clamp01(rect?.width),
    height: clamp01(rect?.height),
  };
}

/** Annotations of one document, in reading order (page, then creation time). */
export async function listAnnotations(docId: string): Promise<PdfAnnotation[]> {
  const annotations = await getAllRecords<PdfAnnotation>('annotations');
  return annotations
    .filter((annotation) => annotation.docId === docId)
    .sort(
      (a, b) => (a.pageNumber ?? 0) - (b.pageNumber ?? 0) || (a.createdAt ?? 0) - (b.createdAt ?? 0),
    );
}

/** Create or update one annotation. `updatedAt` is stamped on every save. */
export async function saveAnnotation(annotation: PdfAnnotation): Promise<PdfAnnotation> {
  const now = Date.now();
  const stored: PdfAnnotation = {
    ...annotation,
    rects: (annotation.rects ?? []).map((rect) => normalizeRect(rect)),
    selectedText: annotation.selectedText ?? '',
    comment: annotation.comment ?? '',
    tags: annotation.tags ?? [],
    createdAt:
      Number.isFinite(annotation.createdAt) && annotation.createdAt > 0
        ? annotation.createdAt
        : now,
    updatedAt: now,
  };

  await putRecord('annotations', stored);
  return stored;
}

export async function deleteAnnotation(id: string): Promise<void> {
  await deleteRecord('annotations', id);
}

/** Human readable Markdown export (Obsidian / Zotero-ish layout). */
export function exportAnnotationsToMarkdown(
  docTitle: string,
  annotations: PdfAnnotation[],
): string {
  const sorted = [...annotations].sort(
    (a, b) => (a.pageNumber ?? 0) - (b.pageNumber ?? 0) || (a.createdAt ?? 0) - (b.createdAt ?? 0),
  );
  const pageCount = new Set(sorted.map((annotation) => annotation.pageNumber)).size;

  const lines: string[] = [
    `# Annotations: ${docTitle}`,
    '',
    `> ${sorted.length} annotation${sorted.length === 1 ? '' : 's'} across ${pageCount} page${
      pageCount === 1 ? '' : 's'
    } - VeritasPDF`,
    '',
  ];

  for (const annotation of sorted) {
    lines.push(`## Page ${annotation.pageNumber} - ${annotation.type} - ${annotation.color}`);

    const selected = (annotation.selectedText ?? '').trim();
    if (selected) {
      for (const line of selected.split(/\r?\n/)) lines.push(`> ${line}`);
      lines.push('');
    }

    const comment = (annotation.comment ?? '').trim();
    if (comment) {
      lines.push(comment, '');
    }

    if (annotation.tags && annotation.tags.length > 0) {
      lines.push(`Tags: ${annotation.tags.map((tag) => `\`${tag}\``).join(', ')}`, '');
    }

    lines.push(`- id: \`${annotation.id}\``, '');
  }

  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}

/** Machine readable JSON export. */
export function exportAnnotationsToJson(annotations: PdfAnnotation[]): string {
  return JSON.stringify(
    {
      app: 'VeritasPDF',
      format: 'veritaspdf.annotations',
      version: 1,
      annotations,
    },
    null,
    2,
  );
}

/**
 * Parse an annotations JSON document. Accepts both the object envelope produced by
 * `exportAnnotationsToJson` and a bare array of annotations.
 */
export function parseAnnotationsFromJson(json: string): PdfAnnotation[] {
  if (!json || json.trim().length === 0) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new Error('Annotations JSON is not valid JSON.');
  }

  const list = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed['annotations'])
      ? (parsed['annotations'] as unknown[])
      : null;

  if (!list) {
    throw new Error('Annotations JSON does not contain an annotations array.');
  }

  const result: PdfAnnotation[] = [];
  for (const candidate of list) {
    const annotation = normalizeImportedAnnotation(candidate);
    if (annotation) result.push(annotation);
  }
  return result;
}

function normalizeImportedAnnotation(candidate: unknown): PdfAnnotation | null {
  if (!isRecord(candidate)) return null;

  const id = typeof candidate['id'] === 'string' ? candidate['id'] : '';
  if (!id) return null;

  const pageNumber = toFiniteNumber(candidate['pageNumber']);
  if (pageNumber === null) return null;

  const rawRects = Array.isArray(candidate['rects']) ? (candidate['rects'] as unknown[]) : [];
  const rects = rawRects
    .filter(isRecord)
    .map((rect) => normalizeRect(rect as Partial<NormalizedRect>));

  const createdAt = toFiniteNumber(candidate['createdAt']) ?? Date.now();
  const updatedAt = toFiniteNumber(candidate['updatedAt']) ?? createdAt;

  return {
    id,
    docId: typeof candidate['docId'] === 'string' ? candidate['docId'] : '',
    pageNumber,
    type: isOneOf(candidate['type'], ANNOTATION_TYPES) ? candidate['type'] : 'highlight',
    color: isOneOf(candidate['color'], ANNOTATION_COLORS) ? candidate['color'] : 'yellow',
    rects,
    selectedText: typeof candidate['selectedText'] === 'string' ? candidate['selectedText'] : '',
    comment: typeof candidate['comment'] === 'string' ? candidate['comment'] : '',
    tags: Array.isArray(candidate['tags'])
      ? (candidate['tags'] as unknown[]).filter((tag): tag is string => typeof tag === 'string')
      : [],
    createdAt,
    updatedAt,
  };
}

/* -------------------------------------------------------------------------- */
/* Glossary                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Glossary entries.
 * - `docId === undefined` -> every entry (global + all document scopes)
 * - `docId === null`      -> global entries only
 * - `docId === '<id>'`    -> entries scoped to that document
 */
export async function listGlossary(docId?: string | null): Promise<GlossaryEntry[]> {
  const entries = await getAllRecords<GlossaryEntry>('glossary');
  const filtered =
    docId === undefined
      ? entries
      : entries.filter((entry) => (entry.docId ?? null) === (docId ?? null));

  return filtered.sort(
    (a, b) => a.sourceTerm.localeCompare(b.sourceTerm) || a.id.localeCompare(b.id),
  );
}

export async function saveGlossaryEntry(entry: GlossaryEntry): Promise<GlossaryEntry> {
  const stored: GlossaryEntry = {
    ...entry,
    docId: entry.docId ?? null,
    sourceTerm: entry.sourceTerm ?? '',
    targetTerm: entry.targetTerm ?? '',
    createdAt:
      Number.isFinite(entry.createdAt) && entry.createdAt > 0 ? entry.createdAt : Date.now(),
  };

  await putRecord('glossary', stored);
  return stored;
}

export async function deleteGlossaryEntry(id: string): Promise<void> {
  await deleteRecord('glossary', id);
}

/**
 * Merged glossary for a document: global entries first, then document-scoped entries,
 * where a document entry overrides a global entry with the same source term.
 * Matching is case-insensitive unless the entry opts into `caseSensitive`.
 */
export async function getEffectiveGlossary(docId: string): Promise<GlossaryEntry[]> {
  const entries = await getAllRecords<GlossaryEntry>('glossary');

  const keyOf = (entry: GlossaryEntry): string =>
    entry.caseSensitive ? `s:${entry.sourceTerm}` : `i:${(entry.sourceTerm ?? '').toLowerCase()}`;

  const merged = new Map<string, GlossaryEntry>();
  for (const entry of entries) {
    if ((entry.docId ?? null) === null) merged.set(keyOf(entry), entry);
  }
  for (const entry of entries) {
    if (entry.docId === docId) merged.set(keyOf(entry), entry);
  }

  return [...merged.values()].sort(
    (a, b) => a.sourceTerm.localeCompare(b.sourceTerm) || a.id.localeCompare(b.id),
  );
}

/* -------------------------------------------------------------------------- */
/* Translation cache                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Deterministic cache key: FNV-1a 32-bit applied twice with different mixing constants,
 * joined into 16 hex characters. Parts are length-prefixed so `['ab','c']` and `['a','bc']`
 * never collide.
 */
export function computeCacheKey(parts: string[]): string {
  const payload = parts.map((part) => `${part.length}:${part}`).join('\u0000');

  let hashA = 0x811c9dc5;
  let hashB = 0x9e3779b9;

  for (let i = 0; i < payload.length; i += 1) {
    const code = payload.charCodeAt(i);
    hashA ^= code;
    hashA = Math.imul(hashA, 0x01000193) >>> 0;
    hashB ^= code + i;
    hashB = Math.imul(hashB, 0x85ebca6b) >>> 0;
  }

  // Avalanche pass so a one-character change flips many output bits.
  hashA ^= hashA >>> 16;
  hashA = Math.imul(hashA, 0x2545f491) >>> 0;
  hashA ^= hashA >>> 13;
  hashB ^= hashB >>> 15;
  hashB = Math.imul(hashB, 0x27220a95) >>> 0;
  hashB ^= hashB >>> 16;

  const hex = (value: number): string => (value >>> 0).toString(16).padStart(8, '0');
  return `${hex(hashA)}${hex(hashB)}`;
}

export async function getCachedTranslation<T>(key: string): Promise<T | null> {
  const record = await getRecord<TranslationCacheRecord<T>>('translationCache', key);
  if (!record) return null;
  return (record.value ?? null) as T | null;
}

export async function setCachedTranslation<T>(key: string, value: T): Promise<void> {
  const record: TranslationCacheRecord<T> = {
    id: key,
    value,
    createdAt: Date.now(),
  };
  await putRecord('translationCache', record);
}

export async function clearTranslationCache(): Promise<void> {
  await clearStore('translationCache');
}

/* -------------------------------------------------------------------------- */
/* Settings                                                                   */
/* -------------------------------------------------------------------------- */

export const DEFAULT_SETTINGS: AppSettings = {
  theme: 'dark',
  defaultScale: 1.25,
  defaultAnnotationColor: 'yellow',
  showInlineTranslationOverlay: true,
  translation: {
    provider: 'demo-rigorous',
    apiBaseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    model: 'gpt-4o-mini',
    sourceLang: 'en',
    targetLang: 'zh-CN',
    domain: 'academic',
    temperature: 0.2,
    strictMode: true,
    maxConcurrency: 4,
    includeContext: true,
    useNativeProxy: false,
  },
};

function storageBackend(): Storage | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const probe = '__veritas_pdf_probe__';
    localStorage.setItem(probe, '1');
    localStorage.removeItem(probe);
    return localStorage;
  } catch {
    return null;
  }
}

function cloneSettings(settings: AppSettings): AppSettings {
  return { ...settings, translation: { ...settings.translation } };
}

/** Read settings from `localStorage`, falling back to defaults and to a session cache. */
export function loadSettings(): AppSettings {
  const backend = storageBackend();
  if (!backend) return cloneSettings(settingsFallback ?? DEFAULT_SETTINGS);

  try {
    const raw = backend.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return cloneSettings(settingsFallback ?? DEFAULT_SETTINGS);
    const parsed: unknown = JSON.parse(raw);
    const settings = sanitizeSettings(parsed);
    settingsFallback = settings;
    return cloneSettings(settings);
  } catch {
    return cloneSettings(settingsFallback ?? DEFAULT_SETTINGS);
  }
}

/** Persist settings to `localStorage`; always keeps an in-memory copy for this session. */
export function saveSettings(settings: AppSettings): void {
  const sanitized = sanitizeSettings(settings);
  settingsFallback = sanitized;

  const backend = storageBackend();
  if (!backend) return;
  try {
    backend.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(sanitized));
  } catch {
    // Quota / private mode: the in-memory copy above still serves this session.
  }
}

/** Validate untrusted settings (localStorage, imports) against the shared contract. */
function sanitizeSettings(input: unknown): AppSettings {
  const base = cloneSettings(DEFAULT_SETTINGS);
  if (!isRecord(input)) return base;

  if (isOneOf(input['theme'], THEMES)) base.theme = input['theme'];

  const scale = toFiniteNumber(input['defaultScale']);
  if (scale !== null && scale >= 0.25 && scale <= 8) base.defaultScale = scale;

  if (isOneOf(input['defaultAnnotationColor'], ANNOTATION_COLORS)) {
    base.defaultAnnotationColor = input['defaultAnnotationColor'];
  }

  if (typeof input['showInlineTranslationOverlay'] === 'boolean') {
    base.showInlineTranslationOverlay = input['showInlineTranslationOverlay'];
  }

  const translation = input['translation'];
  if (isRecord(translation)) {
    const target = base.translation;

    if (isOneOf(translation['provider'], PROVIDERS)) target.provider = translation['provider'];
    if (isOneOf(translation['domain'], DOMAINS)) target.domain = translation['domain'];

    if (typeof translation['apiBaseUrl'] === 'string') target.apiBaseUrl = translation['apiBaseUrl'];
    if (typeof translation['apiKey'] === 'string') target.apiKey = translation['apiKey'];
    if (typeof translation['model'] === 'string') target.model = translation['model'];
    if (typeof translation['sourceLang'] === 'string') target.sourceLang = translation['sourceLang'];
    if (typeof translation['targetLang'] === 'string') target.targetLang = translation['targetLang'];
    if (typeof translation['strictMode'] === 'boolean') target.strictMode = translation['strictMode'];
    if (typeof translation['includeContext'] === 'boolean') {
      target.includeContext = translation['includeContext'];
    }
    if (typeof translation['useNativeProxy'] === 'boolean') {
      target.useNativeProxy = translation['useNativeProxy'];
    }

    const temperature = toFiniteNumber(translation['temperature']);
    if (temperature !== null && temperature >= 0 && temperature <= 2) {
      target.temperature = temperature;
    }

    const concurrency = toFiniteNumber(translation['maxConcurrency']);
    if (concurrency !== null && concurrency >= 1 && concurrency <= 32) {
      target.maxConcurrency = Math.floor(concurrency);
    }
  }

  return base;
}

/* -------------------------------------------------------------------------- */
/* Small type guards                                                          */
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

function isOneOf<T extends readonly string[]>(value: unknown, allowed: T): value is T[number] {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value);
}
