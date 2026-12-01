/**
 * VeritasPDF — 云同步服务（WebDAV / FTP，无冲突双向合并）
 *
 * 设计要点：
 *   - 数据面只有一份文件：`veritas-sync-bundle.json`（整包），避免逐实体同步的状态爆炸。
 *   - 合并是「按 id 取最新」的确定性合并，绝不产生冲突副本：同一 id 只有一条胜出记录，
 *     胜出条件是 `max(createdAt, updatedAt)` 更大；时间戳相同时保留本地版本。
 *   - `readingStats` 没有 id（主键是 docId），因此走「累加语义」：时长取最大、已读页取并集。
 *   - 传输层双宿主：Tauri（Windows / Android）走 Rust 的 `webdav_request` / `ftp_sync_action`，
 *     纯浏览器只能走 `fetch`（受 CORS 约束，但 WebDAV + Basic Auth 在多数服务端可通）；
 *     浏览器无法建立原生 FTP 连接，因此 FTP 在 Web 端给出中文可读错误而不是静默失败。
 *
 * 本模块不读写本地磁盘，不做任何模块级副作用，可在 jsdom / Node 下直接测试。
 */

import type {
  GlossaryEntry,
  InkStroke,
  PdfAnnotation,
  PdfBookmark,
  PdfImageClip,
  ReadingStats,
  RemoteFileEntry,
  SyncConfig,
  VeritasSyncBundle,
  VocabCard,
} from '../types';
import { isTauriRuntime } from './platformBridge';

/* -------------------------------------------------------------------------- */
/* 常量                                                                       */
/* -------------------------------------------------------------------------- */

/** 同步包在远端目录中的固定文件名。 */
export const SYNC_BUNDLE_FILENAME = 'veritas-sync-bundle.json';

/** PROPFIND 请求体：只索取目录列表需要的四个属性。 */
export const WEBDAV_PROPFIND_BODY = [
  '<?xml version="1.0" encoding="utf-8"?>',
  '<d:propfind xmlns:d="DAV:">',
  '<d:prop>',
  '<d:resourcetype/>',
  '<d:getcontentlength/>',
  '<d:getlastmodified/>',
  '<d:displayname/>',
  '</d:prop>',
  '</d:propfind>',
].join('');

/** 浏览器环境下的 FTP 说明（中文，直接面向用户展示）。 */
export const FTP_REQUIRES_NATIVE_MESSAGE =
  'FTP 同步需要 VeritasPDF 的 Windows 或 Android 原生客户端（Tauri）：浏览器无法直接建立 FTP 连接。' +
  '请改用 WebDAV（坚果云 / Nextcloud / Alist 等均支持），WebDAV 在 Web 与原生端都可正常同步。';

const DEFAULT_TIMEOUT_MS = 20_000;

const JSON_MIME = 'application/json; charset=utf-8';
const PROPFIND_MIME = 'application/xml; charset=utf-8';

/** 全功能默认配置：指向坚果云官方 WebDAV 端点。 */
export const DEFAULT_SYNC_CONFIG: SyncConfig = {
  enabled: false,
  protocol: 'webdav',
  endpoint: 'https://dav.jianguoyun.com/dav/',
  // WebDAV 走标准 HTTP(S) 端口，此字段仅 FTP 生效。
  port: 21,
  username: '',
  password: '',
  remotePath: '/veritas-pdf',
  syncPdfFiles: false,
  autoSyncOnStart: false,
  lastSyncedAt: null,
};

export interface SyncPreset {
  id: 'nutstore' | 'nextcloud' | 'alist' | 'ftp';
  label: string;
  description: string;
  config: SyncConfig;
}

/** 预置服务商配置，供设置页一键填写。 */
export const SYNC_PRESETS: readonly SyncPreset[] = [
  {
    id: 'nutstore',
    label: '坚果云 WebDAV',
    description: '坚果云官方端点；用户名填注册邮箱，密码需在「账户信息 / 安全选项」里生成「应用密码」。',
    config: {
      ...DEFAULT_SYNC_CONFIG,
      protocol: 'webdav',
      endpoint: 'https://dav.jianguoyun.com/dav/',
      remotePath: '/veritas-pdf',
    },
  },
  {
    id: 'nextcloud',
    label: 'Nextcloud WebDAV',
    description: '把 endpoint 换成自己的实例地址，USERNAME 替换为登录名；远程目录需先在网页端创建。',
    config: {
      ...DEFAULT_SYNC_CONFIG,
      protocol: 'webdav',
      endpoint: 'https://cloud.example.com/remote.php/dav/files/USERNAME',
      remotePath: '/veritas-pdf',
    },
  },
  {
    id: 'alist',
    label: 'Alist WebDAV',
    description: 'Alist 默认在 5244 端口暴露 /dav；挂载网盘后可用它把同步包放进任意云盘。',
    config: {
      ...DEFAULT_SYNC_CONFIG,
      protocol: 'webdav',
      endpoint: 'http://127.0.0.1:5244/dav',
      remotePath: '/veritas-pdf',
    },
  },
  {
    id: 'ftp',
    label: 'FTP 服务器',
    description: '自建或 NAS 的 FTP 服务（仅 Windows / Android 原生客户端支持；Web 端请改用 WebDAV）。',
    config: {
      ...DEFAULT_SYNC_CONFIG,
      protocol: 'ftp',
      endpoint: '192.168.1.10',
      port: 21,
      remotePath: '/veritas-pdf',
    },
  },
];

/* -------------------------------------------------------------------------- */
/* 编码工具（不依赖 Buffer / btoa，jsdom、Node、WebView 行为一致）             */
/* -------------------------------------------------------------------------- */

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function utf8Bytes(input: string): Uint8Array {
  const bytes: number[] = [];

  for (let index = 0; index < input.length; index += 1) {
    let code = input.charCodeAt(index);

    // 合并 UTF-16 代理对，避免 emoji / 生僻字被劈成两个码点。
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < input.length) {
      const next = input.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        index += 1;
      }
    }

    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }

  return Uint8Array.from(bytes);
}

function utf8Decode(bytes: Uint8Array): string {
  let out = '';
  let index = 0;

  while (index < bytes.length) {
    const byte = bytes[index];
    index += 1;

    if (byte < 0x80) {
      out += String.fromCharCode(byte);
    } else if (byte >= 0xc0 && byte < 0xe0) {
      out += String.fromCharCode(((byte & 0x1f) << 6) | (bytes[index] & 0x3f));
      index += 1;
    } else if (byte >= 0xe0 && byte < 0xf0) {
      out += String.fromCharCode(
        ((byte & 0x0f) << 12) | ((bytes[index] & 0x3f) << 6) | (bytes[index + 1] & 0x3f),
      );
      index += 2;
    } else {
      const codePoint =
        ((byte & 0x07) << 18) |
        ((bytes[index] & 0x3f) << 12) |
        ((bytes[index + 1] & 0x3f) << 6) |
        (bytes[index + 2] & 0x3f);
      out += String.fromCodePoint(codePoint);
      index += 3;
    }
  }

  return out;
}

function base64Encode(bytes: Uint8Array): string {
  let out = '';

  for (let index = 0; index < bytes.length; index += 3) {
    const b0 = bytes[index];
    const b1 = index + 1 < bytes.length ? bytes[index + 1] : 0;
    const b2 = index + 2 < bytes.length ? bytes[index + 2] : 0;

    out += BASE64_ALPHABET[b0 >> 2];
    out += BASE64_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)];
    out += index + 1 < bytes.length ? BASE64_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)] : '=';
    out += index + 2 < bytes.length ? BASE64_ALPHABET[b2 & 0x3f] : '=';
  }

  return out;
}

function base64Decode(value: string): Uint8Array {
  const clean = (value ?? '').replace(/[^A-Za-z0-9+/]/g, '');
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let pointer = 0;

  for (let index = 0; index < clean.length; index += 4) {
    const c0 = BASE64_ALPHABET.indexOf(clean[index] ?? 'A');
    const c1 = BASE64_ALPHABET.indexOf(clean[index + 1] ?? 'A');
    const c2 = BASE64_ALPHABET.indexOf(clean[index + 2] ?? 'A');
    const c3 = BASE64_ALPHABET.indexOf(clean[index + 3] ?? 'A');

    const chunk =
      ((c0 < 0 ? 0 : c0) << 18) |
      ((c1 < 0 ? 0 : c1) << 12) |
      ((c2 < 0 ? 0 : c2) << 6) |
      (c3 < 0 ? 0 : c3);

    if (pointer < out.length) out[pointer++] = (chunk >> 16) & 0xff;
    if (pointer < out.length) out[pointer++] = (chunk >> 8) & 0xff;
    if (pointer < out.length) out[pointer++] = chunk & 0xff;
  }

  return out.slice(0, pointer);
}

function basicAuthHeader(username: string, password: string): string {
  return `Basic ${base64Encode(utf8Bytes(`${username ?? ''}:${password ?? ''}`))}`;
}

/** 把 Uint8Array 转成可赋给 `RequestInit.body` 的 ArrayBuffer。 */
function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy.buffer;
}

/* -------------------------------------------------------------------------- */
/* URL 构造                                                                   */
/* -------------------------------------------------------------------------- */

function trimSlashes(value: string): string {
  return value.replace(/^\/+/, '').replace(/\/+$/, '');
}

function normalizeWebDavEndpoint(endpoint: string): string {
  const raw = (endpoint ?? '').trim();
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw.replace(/^\/+/, '')}`;
  return withScheme.endsWith('/') ? withScheme : `${withScheme}/`;
}

function encodeUrlPath(path: string): string {
  return path
    .split('/')
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function sanitizeFileName(fileName: string): string {
  const last = (fileName ?? '').split(/[\\/]/).filter((part) => part.length > 0).pop() ?? '';
  const cleaned = last
    .trim()
    .replace(/[\u0000-\u001f<>:"|?*]/g, '_');
  return cleaned || SYNC_BUNDLE_FILENAME;
}

/** 远端同步目录（以 `/` 结尾，可直接用于 PROPFIND）。 */
function webdavDirectoryUrl(config: SyncConfig): string {
  const endpoint = normalizeWebDavEndpoint(config.endpoint);
  const remotePath = encodeUrlPath(config.remotePath ?? '');
  return remotePath ? `${endpoint}${remotePath}/` : endpoint;
}

function webdavFileUrl(config: SyncConfig, fileName: string): string {
  return `${webdavDirectoryUrl(config)}${encodeURIComponent(sanitizeFileName(fileName))}`;
}

/** 远端目录的 URL path 部分（用于识别 PROPFIND 返回的自引用条目）。 */
function webdavDirectoryPath(config: SyncConfig): string {
  try {
    return decodeURIComponent(new URL(webdavDirectoryUrl(config)).pathname).replace(/\/+$/, '');
  } catch {
    return trimSlashes(`/${config.remotePath ?? ''}`);
  }
}

function samePath(left: string, right: string): boolean {
  return (left ?? '').replace(/\/+$/, '') === (right ?? '').replace(/\/+$/, '');
}

/* -------------------------------------------------------------------------- */
/* 传输层                                                                     */
/* -------------------------------------------------------------------------- */

interface TransportRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string | null;
  bodyBase64?: string | null;
  responseBase64?: boolean;
  timeoutMs?: number;
}

interface TransportResponse {
  status: number;
  bodyText: string;
  bodyBase64?: string;
}

function resolveFetch(): typeof fetch {
  const candidate = (globalThis as { fetch?: typeof fetch }).fetch;
  if (typeof candidate === 'function') return candidate;
  throw new Error('当前运行环境缺少 fetch()，无法发起 WebDAV 请求。');
}

/**
 * 一次 WebDAV 往返。
 *
 * Tauri 宿主交给 Rust（`webdav_request`，绕过 WebView 的 CORS 与证书限制），
 * 浏览器宿主回落到 `fetch` + Basic Auth。非 2xx 不抛错，交给调用方判定。
 */
async function webdavRequest(request: TransportRequest): Promise<TransportResponse> {
  if (isTauriRuntime()) {
    const { invoke } = await import('@tauri-apps/api/core');
    const result = await invoke<{
      status?: number;
      body?: string;
      bodyBase64?: string;
    }>('webdav_request', {
      request: {
        url: request.url,
        method: request.method,
        headers: request.headers,
        body: request.body ?? null,
        bodyBase64: request.bodyBase64 ?? null,
        responseBase64: Boolean(request.responseBase64),
        timeoutMs: request.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      },
    });

    return {
      status: result?.status ?? 0,
      bodyText: result?.body ?? '',
      bodyBase64: result?.bodyBase64,
    };
  }

  const doFetch = resolveFetch();
  const init: RequestInit = { method: request.method, headers: request.headers };

  if (request.bodyBase64) {
    init.body = toArrayBuffer(base64Decode(request.bodyBase64));
  } else if (typeof request.body === 'string') {
    init.body = request.body;
  }

  const response = await doFetch(request.url, init);

  if (request.responseBase64) {
    const buffer = await response.arrayBuffer();
    return {
      status: response.status,
      bodyText: '',
      bodyBase64: base64Encode(new Uint8Array(buffer)),
    };
  }

  return { status: response.status, bodyText: await response.text() };
}

interface FtpActionRequest {
  host: string;
  port: number;
  username: string;
  password: string;
  remotePath: string;
  action: 'test' | 'list' | 'upload' | 'download';
  fileName?: string | null;
  contentBase64?: string | null;
}

interface FtpActionResult {
  ok: boolean;
  message: string;
  entries: RemoteFileEntry[];
  contentBase64?: string;
}

type FtpAction = Pick<FtpActionRequest, 'action' | 'fileName' | 'contentBase64'>;

function ftpPayload(config: SyncConfig, extra: FtpAction): FtpActionRequest {
  return {
    host: (config.endpoint ?? '').replace(/^ftp:\/\//i, '').replace(/\/+$/, ''),
    port: Number(config.port) > 0 ? Number(config.port) : 21,
    username: config.username ?? '',
    password: config.password ?? '',
    remotePath: trimSlashes(config.remotePath ?? ''),
    ...extra,
  };
}

/**
 * 一次 FTP 动作。
 *
 * FTP 是二进制长连接协议，WebView 的 `fetch` 无法承载，所以这里只有原生分支；
 * 浏览器里直接抛出面向用户的中文说明，由上层转成 `{ ok: false, message }`。
 */
async function ftpSyncAction(payload: FtpActionRequest): Promise<FtpActionResult> {
  if (!isTauriRuntime()) throw new Error(FTP_REQUIRES_NATIVE_MESSAGE);

  const { invoke } = await import('@tauri-apps/api/core');
  const result = await invoke<{
    ok?: boolean;
    message?: string;
    entries?: RemoteFileEntry[];
    contentBase64?: string;
  }>('ftp_sync_action', { request: payload });

  return {
    ok: Boolean(result?.ok),
    message: result?.message ?? '',
    entries: Array.isArray(result?.entries) ? result.entries : [],
    contentBase64: result?.contentBase64,
  };
}

/* -------------------------------------------------------------------------- */
/* 错误文案                                                                   */
/* -------------------------------------------------------------------------- */

function describeSyncError(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error.trim().length > 0) return error;
  return '未知错误';
}

function describeHttpStatus(status: number): string {
  if (status === 0) return '连接失败：无法访问服务器，请检查地址与网络。';
  if (status === 401 || status === 403) {
    return '认证失败：请检查用户名与密码（坚果云需使用「应用密码」而非登录密码）。';
  }
  if (status === 404) return '远程路径不存在：请先在服务端创建该目录（或修正远程目录）。';
  if (status === 405) return '服务端不支持该方法（PROPFIND / PUT / GET），请确认这是 WebDAV 端点。';
  return `服务端返回 HTTP ${status}。`;
}

/* -------------------------------------------------------------------------- */
/* 合并                                                                       */
/* -------------------------------------------------------------------------- */

interface Timestamped {
  id: string;
  createdAt?: number;
  updatedAt?: number;
}

function timestampOf(record: Timestamped): number {
  const created = typeof record.createdAt === 'number' ? record.createdAt : 0;
  const updated = typeof record.updatedAt === 'number' ? record.updatedAt : 0;
  return Math.max(created, updated);
}

/**
 * 按 `id` 合并两组记录：同一 id 只留一条，取时间戳更新的一方；时间戳相同保留本地。
 * 输出按 id 升序排列，保证同一输入永远得到同一结果（便于测试与 diff）。
 */
function mergeById<T extends Timestamped>(local: readonly T[], remote: readonly T[]): T[] {
  const merged = new Map<string, T>();

  for (const record of local ?? []) {
    if (record && typeof record.id === 'string' && record.id) merged.set(record.id, record);
  }

  for (const record of remote ?? []) {
    if (!record || typeof record.id !== 'string' || !record.id) continue;

    const existing = merged.get(record.id);
    if (!existing || timestampOf(record) > timestampOf(existing)) merged.set(record.id, record);
  }

  return Array.from(merged.values()).sort((left, right) =>
    left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
  );
}

function uniqueSortedPages(pages: readonly number[] | undefined): number[] {
  const unique = new Set<number>();
  for (const page of pages ?? []) {
    if (typeof page === 'number' && Number.isFinite(page)) unique.add(page);
  }
  return Array.from(unique).sort((left, right) => left - right);
}

/**
 * 阅读统计没有 id，主键是 docId，语义是「累加」而非「取最新」：
 * 时长取最大值（两台设备不会同时读同一篇，取最大即真实累计上限），
 * 已读页取并集，最后活跃时间取最大。
 */
function mergeReadingStats(
  local: readonly ReadingStats[],
  remote: readonly ReadingStats[],
): ReadingStats[] {
  const byDoc = new Map<string, ReadingStats>();

  for (const stats of [...(local ?? []), ...(remote ?? [])]) {
    if (!stats || typeof stats.docId !== 'string' || !stats.docId) continue;

    const existing = byDoc.get(stats.docId);
    if (!existing) {
      byDoc.set(stats.docId, {
        docId: stats.docId,
        totalSeconds: Math.max(0, stats.totalSeconds ?? 0),
        visitedPages: uniqueSortedPages(stats.visitedPages),
        lastActiveAt: stats.lastActiveAt ?? 0,
      });
      continue;
    }

    byDoc.set(stats.docId, {
      docId: stats.docId,
      totalSeconds: Math.max(existing.totalSeconds, stats.totalSeconds ?? 0),
      visitedPages: uniqueSortedPages([...existing.visitedPages, ...(stats.visitedPages ?? [])]),
      lastActiveAt: Math.max(existing.lastActiveAt, stats.lastActiveAt ?? 0),
    });
  }

  return Array.from(byDoc.values()).sort((left, right) =>
    left.docId < right.docId ? -1 : left.docId > right.docId ? 1 : 0,
  );
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

/**
 * 双向无冲突合并。
 *
 * 六类按 id 索引的实体（annotations / glossary / bookmarks / inkStrokes / imageClips / vocabCards）
 * 都按「同 id 取较新」合并；`readingStats` 按 docId 做累加合并。纯函数，不修改入参。
 */
export function mergeSyncBundles(
  local: VeritasSyncBundle,
  remote: VeritasSyncBundle,
): VeritasSyncBundle {
  const exportedAt = Math.max(local?.exportedAt ?? 0, remote?.exportedAt ?? 0);

  return {
    schemaVersion: 1,
    exportedAt: exportedAt > 0 ? exportedAt : Date.now(),
    deviceName: local?.deviceName || remote?.deviceName || 'unknown',
    annotations: mergeById<PdfAnnotation>(asArray(local?.annotations), asArray(remote?.annotations)),
    glossary: mergeById<GlossaryEntry>(asArray(local?.glossary), asArray(remote?.glossary)),
    bookmarks: mergeById<PdfBookmark>(asArray(local?.bookmarks), asArray(remote?.bookmarks)),
    readingStats: mergeReadingStats(
      asArray(local?.readingStats),
      asArray(remote?.readingStats),
    ),
    inkStrokes: mergeById<InkStroke>(asArray(local?.inkStrokes), asArray(remote?.inkStrokes)),
    imageClips: mergeById<PdfImageClip>(asArray(local?.imageClips), asArray(remote?.imageClips)),
    vocabCards: mergeById<VocabCard>(asArray(local?.vocabCards), asArray(remote?.vocabCards)),
  };
}

/* -------------------------------------------------------------------------- */
/* PROPFIND 解析                                                              */
/* -------------------------------------------------------------------------- */

const RESPONSE_BLOCK_RE =
  /<(?:[A-Za-z0-9_.-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_.-]+:)?response>/gi;

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&amp;/g, '&');
}

function stripCdata(value: string): string {
  return value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
}

function readTag(block: string, tag: string): string | null {
  const pattern = new RegExp(
    `<(?:[A-Za-z0-9_.-]+:)?${tag}\\b[^>]*>([\\s\\S]*?)<\\/(?:[A-Za-z0-9_.-]+:)?${tag}>`,
    'i',
  );
  const match = pattern.exec(block);
  if (!match) return null;
  return decodeXmlEntities(stripCdata(match[1] ?? '')).trim();
}

function safeDecodeUri(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function hrefToPath(href: string, basePath: string): string {
  const trimmed = href.trim();
  if (trimmed === '') return '';

  // 部分服务端（如某些 Nextcloud 反代配置）返回绝对 URL，只取 pathname。
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      return safeDecodeUri(new URL(trimmed).pathname);
    } catch {
      return safeDecodeUri(trimmed);
    }
  }

  const decoded = safeDecodeUri(trimmed);
  if (decoded.startsWith('/')) return decoded;
  if (!basePath) return `/${decoded.replace(/^\.\//, '')}`;

  const base = basePath.endsWith('/') ? basePath : `${basePath}/`;
  return `${base}${decoded.replace(/^\.\//, '')}`;
}

function nameFromPath(path: string): string {
  const segments = path.split('/').filter((segment) => segment.length > 0);
  return segments.length > 0 ? segments[segments.length - 1] : path;
}

/**
 * 解析 WebDAV `PROPFIND` 响应。
 *
 * 刻意不用 `DOMParser` / `XMLSerializer`：jsdom、Node（无 DOM）以及 Android WebView 的
 * 可用性各不相同，正则扫描 `<d:response>` 块在所有宿主上行为一致。同时兼容带 / 不带
 * `d:` 命名空间前缀的两种服务端输出。
 */
export function parseWebDavPropfindXml(xml: string, basePath?: string): RemoteFileEntry[] {
  if (typeof xml !== 'string' || xml.trim().length === 0) return [];

  const base = basePath ? safeDecodeUri(basePath).replace(/\/+$/, '') : '';
  const entries: RemoteFileEntry[] = [];
  const pattern = new RegExp(RESPONSE_BLOCK_RE.source, 'gi');

  let match: RegExpExecArray | null = pattern.exec(xml);
  while (match !== null) {
    const block = match[1] ?? '';
    const rawHref = readTag(block, 'href');

    if (rawHref) {
      const path = hrefToPath(rawHref, base);

      if (path) {
        const isDir =
          /<(?:[A-Za-z0-9_.-]+:)?collection\b/i.test(block) || /\/$/.test(rawHref.trim());

        const sizeText = readTag(block, 'getcontentlength');
        const size = sizeText !== null && sizeText !== '' ? Number(sizeText) : Number.NaN;
        const modifiedAt = readTag(block, 'getlastmodified');

        entries.push({
          name: nameFromPath(path.replace(/\/+$/, '') || path),
          path,
          size: Number.isFinite(size) && size >= 0 ? size : undefined,
          isDir,
          modifiedAt: modifiedAt && modifiedAt.length > 0 ? modifiedAt : undefined,
        });
      }
    }

    match = pattern.exec(xml);
  }

  return entries;
}

/* -------------------------------------------------------------------------- */
/* 同步包                                                                     */
/* -------------------------------------------------------------------------- */

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function normalizeBundle(raw: unknown): VeritasSyncBundle | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

  const source = raw as Partial<VeritasSyncBundle> & Record<string, unknown>;

  // 至少要长得像同步包，否则宁可当作「远端没有」，也不要污染本地数据。
  const looksLikeBundle =
    source.schemaVersion === 1 ||
    [
      'annotations',
      'glossary',
      'bookmarks',
      'readingStats',
      'inkStrokes',
      'imageClips',
      'vocabCards',
    ].some((key) => Array.isArray(source[key]));

  if (!looksLikeBundle) return null;

  return {
    schemaVersion: 1,
    exportedAt: typeof source.exportedAt === 'number' ? source.exportedAt : Date.now(),
    deviceName: typeof source.deviceName === 'string' ? source.deviceName : 'unknown',
    annotations: asArray<PdfAnnotation>(source.annotations),
    glossary: asArray<GlossaryEntry>(source.glossary),
    bookmarks: asArray<PdfBookmark>(source.bookmarks),
    readingStats: asArray<ReadingStats>(source.readingStats),
    inkStrokes: asArray<InkStroke>(source.inkStrokes),
    imageClips: asArray<PdfImageClip>(source.imageClips),
    vocabCards: asArray<VocabCard>(source.vocabCards),
  };
}

function describeBundleCounts(bundle: VeritasSyncBundle): string {
  return [
    `批注 ${bundle.annotations.length}`,
    `术语 ${bundle.glossary.length}`,
    `书签 ${bundle.bookmarks.length}`,
    `阅读统计 ${bundle.readingStats.length}`,
    `墨迹 ${bundle.inkStrokes.length}`,
    `截图 ${bundle.imageClips.length}`,
    `生词 ${bundle.vocabCards.length}`,
  ].join('、');
}

/* -------------------------------------------------------------------------- */
/* 公开 API                                                                   */
/* -------------------------------------------------------------------------- */

/** 探测服务器连通性与账号权限；返回可直接展示的中文消息。 */
export async function testSyncConnection(
  config: SyncConfig,
): Promise<{ ok: boolean; message: string; fileCount?: number }> {
  if (!config || !(config.endpoint ?? '').trim()) {
    return { ok: false, message: '请先填写服务器地址（WebDAV 端点或 FTP 主机）。' };
  }

  if (config.protocol === 'ftp') {
    try {
      const result = await ftpSyncAction(ftpPayload(config, { action: 'test' }));
      if (!result.ok) {
        return {
          ok: false,
          message: result.message || 'FTP 连接失败：请检查主机、端口与账号密码。',
        };
      }
      return {
        ok: true,
        message: result.message || `FTP 连接成功（${config.endpoint}）。`,
        fileCount: result.entries.length,
      };
    } catch (error) {
      return { ok: false, message: describeSyncError(error) };
    }
  }

  const directoryUrl = webdavDirectoryUrl(config);

  try {
    const response = await webdavRequest({
      url: directoryUrl,
      method: 'PROPFIND',
      headers: { Depth: '1', 'Content-Type': PROPFIND_MIME },
      body: WEBDAV_PROPFIND_BODY,
    });

    if (response.status === 0 || response.status >= 400) {
      return { ok: false, message: describeHttpStatus(response.status) };
    }

    const directoryPath = webdavDirectoryPath(config);
    const entries = parseWebDavPropfindXml(response.bodyText, directoryUrl).filter(
      (entry) => !samePath(entry.path, directoryPath),
    );
    const fileCount = entries.filter((entry) => !entry.isDir).length;

    return {
      ok: true,
      message: `WebDAV 连接成功：远程目录可读，当前 ${fileCount} 个文件、${entries.length - fileCount} 个子目录。`,
      fileCount,
    };
  } catch (error) {
    return { ok: false, message: `连接失败：${describeSyncError(error)}` };
  }
}

/** 列出远端同步目录内容（WebDAV PROPFIND Depth:1 / FTP LIST）。 */
export async function listRemoteSyncFiles(config: SyncConfig): Promise<RemoteFileEntry[]> {
  if (config.protocol === 'ftp') {
    const result = await ftpSyncAction(ftpPayload(config, { action: 'list' }));
    if (!result.ok) throw new Error(result.message || 'FTP 列目录失败。');
    return result.entries;
  }

  const directoryUrl = webdavDirectoryUrl(config);
  const response = await webdavRequest({
    url: directoryUrl,
    method: 'PROPFIND',
    headers: { Depth: '1', 'Content-Type': PROPFIND_MIME },
    body: WEBDAV_PROPFIND_BODY,
  });

  if (response.status === 0 || response.status >= 400) {
    throw new Error(describeHttpStatus(response.status));
  }

  const directoryPath = webdavDirectoryPath(config);
  return parseWebDavPropfindXml(response.bodyText, directoryUrl).filter(
    (entry) => !samePath(entry.path, directoryPath),
  );
}

/** 上传（覆盖）整包同步文件。 */
export async function pushSyncBundle(
  config: SyncConfig,
  bundle: VeritasSyncBundle,
): Promise<{ ok: boolean; message: string }> {
  const content = JSON.stringify(bundle, null, 2);

  if (config.protocol === 'ftp') {
    try {
      const result = await ftpSyncAction(
        ftpPayload(config, {
          action: 'upload',
          fileName: SYNC_BUNDLE_FILENAME,
          contentBase64: base64Encode(utf8Bytes(content)),
        }),
      );
      return result.ok
        ? { ok: true, message: result.message || `已上传同步包（${content.length} 字节）。` }
        : { ok: false, message: result.message || 'FTP 上传失败。' };
    } catch (error) {
      return { ok: false, message: describeSyncError(error) };
    }
  }

  try {
    const response = await webdavRequest({
      url: webdavFileUrl(config, SYNC_BUNDLE_FILENAME),
      method: 'PUT',
      headers: { 'Content-Type': JSON_MIME },
      body: content,
    });

    if (response.status >= 200 && response.status < 300) {
      return { ok: true, message: `已上传同步包（${content.length} 字节）。` };
    }
    return { ok: false, message: describeHttpStatus(response.status) };
  } catch (error) {
    return { ok: false, message: `上传失败：${describeSyncError(error)}` };
  }
}

/** 拉取远端同步包；远端不存在或内容不可解析时返回 `null`。 */
export async function pullSyncBundle(config: SyncConfig): Promise<VeritasSyncBundle | null> {
  try {
    if (config.protocol === 'ftp') {
      const result = await ftpSyncAction(
        ftpPayload(config, { action: 'download', fileName: SYNC_BUNDLE_FILENAME }),
      );
      if (!result.ok || !result.contentBase64) return null;
      return normalizeBundle(parseJson(utf8Decode(base64Decode(result.contentBase64))));
    }

    const response = await webdavRequest({
      url: webdavFileUrl(config, SYNC_BUNDLE_FILENAME),
      method: 'GET',
      headers: {},
    });

    if (response.status === 0 || response.status >= 400) return null;
    return normalizeBundle(parseJson(response.bodyText));
  } catch {
    return null;
  }
}

/**
 * 双向同步：拉取 → 无冲突合并 → 回写。
 *
 * 远端为空时直接把本地包推上去（首次同步）；合并后总是回写，保证两端收敛到同一份数据。
 */
export async function twoWaySync(
  config: SyncConfig,
  localBundle: VeritasSyncBundle,
): Promise<{ merged: VeritasSyncBundle; hadRemote: boolean; summary: string }> {
  if (config.protocol === 'ftp' && !isTauriRuntime()) {
    return { merged: localBundle, hadRemote: false, summary: FTP_REQUIRES_NATIVE_MESSAGE };
  }

  const remote = await pullSyncBundle(config);

  if (!remote) {
    const push = await pushSyncBundle(config, localBundle);
    return {
      merged: localBundle,
      hadRemote: false,
      summary: push.ok
        ? `远程暂无同步包，已上传本地数据（${describeBundleCounts(localBundle)}）。`
        : `远程暂无同步包，上传失败：${push.message}`,
    };
  }

  const merged = mergeSyncBundles(localBundle, remote);
  const push = await pushSyncBundle(config, merged);

  return {
    merged,
    hadRemote: true,
    summary: push.ok
      ? `已合并本地与远程数据（${describeBundleCounts(merged)}），并回写同步包。`
      : `已合并本地与远程数据（${describeBundleCounts(merged)}），回写失败：${push.message}`,
  };
}

/** 把 PDF 二进制上传到远端目录（文件名保持原样，路径分隔符与非法字符会被清理）。 */
export async function uploadPdfToRemote(
  config: SyncConfig,
  fileName: string,
  bytes: Uint8Array,
): Promise<void> {
  const safeName = sanitizeFileName(fileName);
  const payload = bytes ?? new Uint8Array(0);

  if (config.protocol === 'ftp') {
    const result = await ftpSyncAction(
      ftpPayload(config, {
        action: 'upload',
        fileName: safeName,
        contentBase64: base64Encode(payload),
      }),
    );
    if (!result.ok) throw new Error(result.message || `FTP 上传失败：${safeName}`);
    return;
  }

  const response = await webdavRequest({
    url: webdavFileUrl(config, safeName),
    method: 'PUT',
    headers: { 'Content-Type': 'application/pdf' },
    bodyBase64: base64Encode(payload),
  });

  if (response.status < 200 || response.status >= 300) {
    throw new Error(describeHttpStatus(response.status));
  }
}

/** 从远端目录下载 PDF 二进制。 */
export async function downloadPdfFromRemote(
  config: SyncConfig,
  fileName: string,
): Promise<Uint8Array> {
  const safeName = sanitizeFileName(fileName);

  if (config.protocol === 'ftp') {
    const result = await ftpSyncAction(
      ftpPayload(config, { action: 'download', fileName: safeName }),
    );
    if (!result.ok || !result.contentBase64) {
      throw new Error(result.message || `FTP 下载失败：${safeName}`);
    }
    return base64Decode(result.contentBase64);
  }

  const response = await webdavRequest({
    url: webdavFileUrl(config, safeName),
    method: 'GET',
    headers: {},
    responseBase64: true,
  });

  if (response.status < 200 || response.status >= 300 || !response.bodyBase64) {
    throw new Error(describeHttpStatus(response.status));
  }

  return base64Decode(response.bodyBase64);
}
