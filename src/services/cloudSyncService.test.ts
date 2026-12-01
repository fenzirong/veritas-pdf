/**
 * cloudSyncService 单元测试 —— 纯逻辑 + 传输层，全部网络走 fetch 桩。
 *
 * 覆盖三块契约：
 *   1. `mergeSyncBundles`：按 id「取较新」的确定性合并（不产生冲突副本），
 *      六类实体做并集，`readingStats` 走累加语义（时长取最大、已读页取并集）。
 *   2. `parseWebDavPropfindXml`：正则扫描 multistatus，解目录/文件、解 URL 编码、
 *      兼容带/不带命名空间前缀，并暴露基目录自引用条目供调用方剔除。
 *   3. WebDAV 的 `testSyncConnection` / `twoWaySync` / 上传下载，以及在浏览器
 *      环境里 FTP 必须给出可读中文错误而不是静默失败。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_SYNC_CONFIG,
  FTP_REQUIRES_NATIVE_MESSAGE,
  SYNC_BUNDLE_FILENAME,
  WEBDAV_PROPFIND_BODY,
  downloadPdfFromRemote,
  listRemoteSyncFiles,
  mergeSyncBundles,
  parseWebDavPropfindXml,
  pullSyncBundle,
  pushSyncBundle,
  testSyncConnection,
  twoWaySync,
  uploadPdfToRemote,
} from './cloudSyncService';
import type {
  GlossaryEntry,
  InkStroke,
  PdfAnnotation,
  PdfBookmark,
  PdfImageClip,
  ReadingStats,
  SyncConfig,
  VeritasSyncBundle,
  VocabCard,
} from '../types';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const BASE_CONFIG: SyncConfig = {
  ...DEFAULT_SYNC_CONFIG,
  protocol: 'webdav',
  endpoint: 'https://dav.example.com/dav/',
  username: 'alice',
  password: 'app-password',
  remotePath: '/veritas-pdf',
};

const DIRECTORY_URL = 'https://dav.example.com/dav/veritas-pdf/';
const FILE_URL = `${DIRECTORY_URL}${SYNC_BUNDLE_FILENAME}`;
/** 远端目录的 URL path，用于识别 PROPFIND 里的自引用条目。 */
const DIRECTORY_PATH = '/dav/veritas-pdf';

function emptyBundle(overrides: Partial<VeritasSyncBundle> = {}): VeritasSyncBundle {
  return {
    schemaVersion: 1,
    exportedAt: 1_000,
    deviceName: 'device-local',
    annotations: [],
    glossary: [],
    bookmarks: [],
    readingStats: [],
    inkStrokes: [],
    imageClips: [],
    vocabCards: [],
    ...overrides,
  };
}

function makeAnnotation(overrides: Partial<PdfAnnotation> = {}): PdfAnnotation {
  return {
    id: 'ann-1',
    docId: 'doc-1',
    pageNumber: 2,
    type: 'highlight',
    color: 'yellow',
    rects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.02 }],
    selectedText: 'O(n log n)',
    comment: '复杂度记号',
    tags: ['notation'],
    createdAt: 100,
    updatedAt: 100,
    ...overrides,
  };
}

function makeGlossary(overrides: Partial<GlossaryEntry> = {}): GlossaryEntry {
  return {
    id: 'glo-1',
    docId: null,
    sourceTerm: 'attention head',
    targetTerm: '注意力头',
    domain: 'computer-science',
    createdAt: 100,
    ...overrides,
  };
}

function makeBookmark(overrides: Partial<PdfBookmark> = {}): PdfBookmark {
  return {
    id: 'bm-1',
    docId: 'doc-1',
    pageNumber: 3,
    label: '方法',
    createdAt: 100,
    ...overrides,
  };
}

function makeInkStroke(overrides: Partial<InkStroke> = {}): InkStroke {
  return {
    id: 'ink-1',
    docId: 'doc-1',
    pageNumber: 1,
    color: '#f59e0b',
    width: 2,
    opacity: 1,
    points: [
      { x: 0.1, y: 0.1 },
      { x: 0.2, y: 0.15 },
    ],
    createdAt: 100,
    ...overrides,
  };
}

function makeImageClip(overrides: Partial<PdfImageClip> = {}): PdfImageClip {
  return {
    id: 'img-1',
    docId: 'doc-1',
    pageNumber: 4,
    rect: { x: 0.05, y: 0.05, width: 0.5, height: 0.3 },
    dataUrl: 'data:image/png;base64,AAAA',
    caption: '图 1 架构',
    createdAt: 100,
    ...overrides,
  };
}

function makeVocabCard(overrides: Partial<VocabCard> = {}): VocabCard {
  return {
    id: 'voc-1',
    docId: 'doc-1',
    word: 'attention',
    phonetic: 'əˈtenʃn',
    meaning: '注意力机制',
    contextSentence: 'The attention head projects queries and keys.',
    pageNumber: 2,
    mastery: 'new',
    reviewCount: 0,
    createdAt: 100,
    updatedAt: 100,
    ...overrides,
  };
}

function makeStats(overrides: Partial<ReadingStats> = {}): ReadingStats {
  return {
    docId: 'doc-1',
    totalSeconds: 60,
    visitedPages: [1, 2],
    lastActiveAt: 1_739_600_000_000,
    ...overrides,
  };
}

/* -------------------------------------------------------------------------- */
/* fetch 桩                                                                   */
/* -------------------------------------------------------------------------- */

interface MockResponseInit {
  status?: number;
  body?: string;
  bytes?: Uint8Array;
}

/** 只实现服务层实际用到的三个成员：status / text() / arrayBuffer()。 */
function mockResponse({ status = 200, body = '', bytes }: MockResponseInit = {}): Response {
  const payload = bytes ?? new TextEncoder().encode(body);
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => body,
    arrayBuffer: async () =>
      payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength),
  } as unknown as Response;
}

type FetchHandler = (url: string, init?: RequestInit) => Promise<Response>;

function stubFetch(handler: FetchHandler) {
  const fetchMock = vi.fn(handler);
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
  return fetchMock;
}

function headersOf(init?: RequestInit): Record<string, string> {
  return (init?.headers ?? {}) as Record<string, string>;
}

/** PROPFIND 响应体生成器：`d:` 前缀版与无前缀版共用同一份条目描述。 */
interface EntrySpec {
  href: string;
  collection?: boolean;
  size?: number;
  modified?: string;
  displayName?: string;
}

function responseBlock(entry: EntrySpec, prefix = 'd:'): string {
  const props: string[] = [];

  props.push(
    entry.collection
      ? `<${prefix}resourcetype><${prefix}collection/></${prefix}resourcetype>`
      : `<${prefix}resourcetype/>`,
  );
  if (typeof entry.size === 'number') {
    props.push(`<${prefix}getcontentlength>${entry.size}</${prefix}getcontentlength>`);
  }
  if (entry.modified) {
    props.push(`<${prefix}getlastmodified>${entry.modified}</${prefix}getlastmodified>`);
  }
  if (entry.displayName) {
    props.push(`<${prefix}displayname>${entry.displayName}</${prefix}displayname>`);
  }

  return [
    `<${prefix}response>`,
    `<${prefix}href>${entry.href}</${prefix}href>`,
    `<${prefix}propstat><${prefix}prop>`,
    ...props,
    `</${prefix}prop></${prefix}propstat>`,
    `</${prefix}response>`,
  ].join('');
}

function multistatus(entries: EntrySpec[], prefix = 'd:'): string {
  const open = prefix
    ? `<${prefix}multistatus xmlns:${prefix.slice(0, -1)}="DAV:">`
    : '<multistatus>';
  const close = prefix ? `</${prefix}multistatus>` : '</multistatus>';

  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    open,
    ...entries.map((entry) => responseBlock(entry, prefix)),
    close,
  ].join('');
}

/** 一份包含「目录自身 + 文件 + 子目录」的典型 Depth:1 响应。 */
const ROOT_ENTRIES: EntrySpec[] = [
  {
    href: `${DIRECTORY_PATH}/`,
    collection: true,
    modified: 'Wed, 21 Oct 2015 07:28:00 GMT',
    displayName: 'veritas-pdf',
  },
  {
    href: `${DIRECTORY_PATH}/${SYNC_BUNDLE_FILENAME}`,
    size: 2048,
    modified: 'Thu, 22 Oct 2015 07:28:00 GMT',
  },
  { href: `${DIRECTORY_PATH}/sub/`, collection: true },
];

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/* -------------------------------------------------------------------------- */
/* mergeSyncBundles                                                           */
/* -------------------------------------------------------------------------- */

describe('mergeSyncBundles —— 按 id 取较新', () => {
  it('updatedAt 较新的远端记录胜出，且同一 id 只保留一条', () => {
    const local = emptyBundle({
      annotations: [makeAnnotation({ id: 'ann-1', updatedAt: 100, comment: '旧批注' })],
    });
    const remote = emptyBundle({
      annotations: [makeAnnotation({ id: 'ann-1', updatedAt: 200, comment: '新批注' })],
    });

    const merged = mergeSyncBundles(local, remote);

    expect(merged.annotations).toHaveLength(1);
    expect(merged.annotations[0].id).toBe('ann-1');
    expect(merged.annotations[0].comment).toBe('新批注');
    expect(merged.annotations[0].updatedAt).toBe(200);
  });

  it('本地更新的记录不会被远端旧版本覆盖', () => {
    const local = emptyBundle({
      annotations: [makeAnnotation({ id: 'ann-1', updatedAt: 900, comment: '本地最新' })],
    });
    const remote = emptyBundle({
      annotations: [makeAnnotation({ id: 'ann-1', updatedAt: 500, comment: '远端较旧' })],
    });

    expect(mergeSyncBundles(local, remote).annotations[0].comment).toBe('本地最新');
  });

  it('时间戳完全相同时保留本地版本（确定性、不抖动）', () => {
    const local = emptyBundle({
      annotations: [makeAnnotation({ id: 'ann-1', updatedAt: 700, comment: '本地' })],
    });
    const remote = emptyBundle({
      annotations: [makeAnnotation({ id: 'ann-1', updatedAt: 700, comment: '远端' })],
    });

    expect(mergeSyncBundles(local, remote).annotations[0].comment).toBe('本地');
    // 反向调用同样稳定：胜出条件只看时间戳严格更大。
    expect(mergeSyncBundles(remote, local).annotations[0].comment).toBe('远端');
  });

  it('比较的是 max(createdAt, updatedAt)：仅 createdAt 更新也能胜出', () => {
    const local = emptyBundle({
      glossary: [makeGlossary({ id: 'glo-1', createdAt: 100, targetTerm: '旧译名' })],
    });
    const remote = emptyBundle({
      glossary: [makeGlossary({ id: 'glo-1', createdAt: 400, targetTerm: '新译名' })],
    });

    expect(mergeSyncBundles(local, remote).glossary[0].targetTerm).toBe('新译名');
  });

  it('六类集合都是并集，并按 id 升序输出', () => {
    const local = emptyBundle({
      annotations: [makeAnnotation({ id: 'z-ann', updatedAt: 10 })],
      glossary: [makeGlossary({ id: 'z-glo', createdAt: 10 })],
      bookmarks: [makeBookmark({ id: 'z-bm', createdAt: 10 })],
      inkStrokes: [makeInkStroke({ id: 'z-ink', createdAt: 10 })],
      imageClips: [makeImageClip({ id: 'z-img', createdAt: 10 })],
      vocabCards: [makeVocabCard({ id: 'z-voc', updatedAt: 10 })],
    });
    const remote = emptyBundle({
      annotations: [makeAnnotation({ id: 'a-ann', updatedAt: 10 })],
      glossary: [makeGlossary({ id: 'a-glo', createdAt: 10 })],
      bookmarks: [makeBookmark({ id: 'a-bm', createdAt: 10 })],
      inkStrokes: [makeInkStroke({ id: 'a-ink', createdAt: 10 })],
      imageClips: [makeImageClip({ id: 'a-img', createdAt: 10 })],
      vocabCards: [makeVocabCard({ id: 'a-voc', updatedAt: 10 })],
    });

    const merged = mergeSyncBundles(local, remote);

    expect(merged.annotations.map((item) => item.id)).toEqual(['a-ann', 'z-ann']);
    expect(merged.glossary.map((item) => item.id)).toEqual(['a-glo', 'z-glo']);
    expect(merged.bookmarks.map((item) => item.id)).toEqual(['a-bm', 'z-bm']);
    expect(merged.inkStrokes.map((item) => item.id)).toEqual(['a-ink', 'z-ink']);
    expect(merged.imageClips.map((item) => item.id)).toEqual(['a-img', 'z-img']);
    expect(merged.vocabCards.map((item) => item.id)).toEqual(['a-voc', 'z-voc']);
  });

  it('readingStats 走累加语义：时长取最大、已读页取并集并排序、最后活跃取最大', () => {
    const local = emptyBundle({
      readingStats: [
        makeStats({ docId: 'doc-b', totalSeconds: 60, visitedPages: [3, 1], lastActiveAt: 10 }),
      ],
    });
    const remote = emptyBundle({
      readingStats: [
        makeStats({ docId: 'doc-b', totalSeconds: 120, visitedPages: [2, 3], lastActiveAt: 99 }),
        makeStats({ docId: 'doc-a', totalSeconds: 5, visitedPages: [9], lastActiveAt: 1 }),
      ],
    });

    const merged = mergeSyncBundles(local, remote);

    expect(merged.readingStats.map((item) => item.docId)).toEqual(['doc-a', 'doc-b']);

    const docB = merged.readingStats[1];
    expect(docB.totalSeconds).toBe(120);
    expect(docB.visitedPages).toEqual([1, 2, 3]);
    expect(docB.lastActiveAt).toBe(99);

    expect(merged.readingStats[0].visitedPages).toEqual([9]);
  });

  it('readingStats 合并时去重并保留排序', () => {
    const local = emptyBundle({
      readingStats: [makeStats({ docId: 'doc-1', totalSeconds: 3, visitedPages: [1, 1, 2] })],
    });
    const remote = emptyBundle({
      readingStats: [makeStats({ docId: 'doc-1', totalSeconds: 4, visitedPages: [2, 2, 5] })],
    });

    expect(mergeSyncBundles(local, remote).readingStats[0].visitedPages).toEqual([1, 2, 5]);
  });

  it('exportedAt 取较大值，deviceName 优先本地、缺失时回落', () => {
    const local = emptyBundle({ exportedAt: 500, deviceName: '台式机' });
    const remote = emptyBundle({ exportedAt: 900, deviceName: '手机' });

    const merged = mergeSyncBundles(local, remote);
    expect(merged.exportedAt).toBe(900);
    expect(merged.deviceName).toBe('台式机');
    expect(merged.schemaVersion).toBe(1);

    expect(mergeSyncBundles(emptyBundle({ deviceName: '' }), remote).deviceName).toBe('手机');
    expect(
      mergeSyncBundles(emptyBundle({ deviceName: '' }), emptyBundle({ deviceName: '' })).deviceName,
    ).toBe('unknown');
  });

  it('入参数组缺失时按空数组处理，不抛错', () => {
    const sparseLocal = { exportedAt: 1 } as unknown as VeritasSyncBundle;
    const sparseRemote = { deviceName: '手机' } as unknown as VeritasSyncBundle;

    const merged = mergeSyncBundles(sparseLocal, sparseRemote);

    expect(merged.annotations).toEqual([]);
    expect(merged.glossary).toEqual([]);
    expect(merged.bookmarks).toEqual([]);
    expect(merged.readingStats).toEqual([]);
    expect(merged.inkStrokes).toEqual([]);
    expect(merged.imageClips).toEqual([]);
    expect(merged.vocabCards).toEqual([]);
    expect(merged.deviceName).toBe('手机');
  });

  it('是纯函数：不修改入参', () => {
    const local = emptyBundle({
      annotations: [makeAnnotation({ id: 'ann-1', updatedAt: 100, comment: '本地' })],
      readingStats: [makeStats({ docId: 'doc-1', visitedPages: [2, 1] })],
    });
    const remote = emptyBundle({
      annotations: [makeAnnotation({ id: 'ann-2', updatedAt: 200 })],
      readingStats: [makeStats({ docId: 'doc-1', totalSeconds: 999, visitedPages: [7] })],
    });
    const localSnapshot = structuredClone(local);
    const remoteSnapshot = structuredClone(remote);

    mergeSyncBundles(local, remote);

    expect(local).toEqual(localSnapshot);
    expect(remote).toEqual(remoteSnapshot);
  });
});

/* -------------------------------------------------------------------------- */
/* parseWebDavPropfindXml                                                     */
/* -------------------------------------------------------------------------- */

describe('parseWebDavPropfindXml', () => {
  it('解析目录与文件，带出大小与修改时间', () => {
    const entries = parseWebDavPropfindXml(multistatus(ROOT_ENTRIES), DIRECTORY_PATH);

    expect(entries).toHaveLength(3);

    const [, file, dir] = entries;
    expect(file.name).toBe(SYNC_BUNDLE_FILENAME);
    expect(file.path).toBe(`${DIRECTORY_PATH}/${SYNC_BUNDLE_FILENAME}`);
    expect(file.isDir).toBe(false);
    expect(file.size).toBe(2048);
    expect(file.modifiedAt).toBe('Thu, 22 Oct 2015 07:28:00 GMT');

    expect(dir.name).toBe('sub');
    expect(dir.isDir).toBe(true);
    expect(dir.size).toBeUndefined();
  });

  it('解码 URL 编码的文件名（中文与空格）', () => {
    const xml = multistatus([
      { href: `${DIRECTORY_PATH}/%E4%B8%AD%E6%96%87%20%E8%AE%BA%E6%96%87.pdf`, size: 10 },
    ]);

    const [entry] = parseWebDavPropfindXml(xml, DIRECTORY_PATH);

    expect(entry.name).toBe('中文 论文.pdf');
    expect(entry.path).toBe(`${DIRECTORY_PATH}/中文 论文.pdf`);
    expect(entry.size).toBe(10);
  });

  it('基目录自引用条目被解析出来，且路径与目录路径一致（供调用方剔除）', () => {
    const [self] = parseWebDavPropfindXml(multistatus(ROOT_ENTRIES), DIRECTORY_PATH);
    const normalized = (value: string) => value.replace(/\/+$/, '');

    expect(self.name).toBe('veritas-pdf');
    expect(self.isDir).toBe(true);
    expect(normalized(self.path)).toBe(DIRECTORY_PATH);
  });

  it('兼容不带命名空间前缀的响应', () => {
    const xml = [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<multistatus xmlns="DAV:">',
      '<response><href>/dav/veritas-pdf/a.pdf</href>',
      '<propstat><prop><resourcetype/><getcontentlength>7</getcontentlength></prop></propstat>',
      '</response>',
      '<response><href>/dav/veritas-pdf/dir/</href>',
      '<propstat><prop><resourcetype><collection/></resourcetype></prop></propstat>',
      '</response>',
      '</multistatus>',
    ].join('');

    const entries = parseWebDavPropfindXml(xml, DIRECTORY_PATH);

    expect(entries.map((entry) => entry.name)).toEqual(['a.pdf', 'dir']);
    expect(entries.map((entry) => entry.isDir)).toEqual([false, true]);
    expect(entries[0].size).toBe(7);
  });

  it('绝对 URL href 只取 pathname', () => {
    const xml = multistatus([
      { href: `https://dav.example.com${DIRECTORY_PATH}/abs.pdf`, size: 3 },
    ]);

    const [entry] = parseWebDavPropfindXml(xml, DIRECTORY_PATH);

    expect(entry.path).toBe(`${DIRECTORY_PATH}/abs.pdf`);
    expect(entry.name).toBe('abs.pdf');
  });

  it('相对 href 相对 basePath 解析', () => {
    const xml = multistatus([
      { href: 'note%201.pdf', size: 1 },
      { href: './nested/file.pdf', size: 2 },
    ]);

    const entries = parseWebDavPropfindXml(xml, '/dav/veritas-pdf');

    expect(entries[0].path).toBe('/dav/veritas-pdf/note 1.pdf');
    expect(entries[1].path).toBe('/dav/veritas-pdf/nested/file.pdf');
  });

  it('解码 XML 实体与 CDATA 包裹的 href', () => {
    const xml =
      '<d:multistatus xmlns:d="DAV:">' +
      '<d:response><d:href><![CDATA[/dav/veritas-pdf/a&amp;b.pdf]]></d:href>' +
      '<d:propstat><d:prop><d:resourcetype/>' +
      '<d:getcontentlength>0</d:getcontentlength>' +
      '</d:prop></d:propstat></d:response>' +
      '</d:multistatus>';

    const [entry] = parseWebDavPropfindXml(xml, DIRECTORY_PATH);

    expect(entry.name).toBe('a&b.pdf');
    // 0 字节是合法大小，不能被当成「缺失」。
    expect(entry.size).toBe(0);
  });

  it('无 href 的 response 块、空输入与非字符串输入都被安全跳过', () => {
    const xml =
      '<d:multistatus xmlns:d="DAV:">' +
      '<d:response><d:propstat><d:prop><d:resourcetype/></d:prop></d:propstat></d:response>' +
      '</d:multistatus>';

    expect(parseWebDavPropfindXml(xml, DIRECTORY_PATH)).toEqual([]);
    expect(parseWebDavPropfindXml('', DIRECTORY_PATH)).toEqual([]);
    expect(parseWebDavPropfindXml('   ', DIRECTORY_PATH)).toEqual([]);
    expect(parseWebDavPropfindXml(undefined as unknown as string, DIRECTORY_PATH)).toEqual([]);
  });

  it('非法 getcontentlength 不产生 size 字段', () => {
    const xml = multistatus([
      { href: `${DIRECTORY_PATH}/plain.pdf` },
      { href: `${DIRECTORY_PATH}/weird.pdf` },
    ]).replace(
      '</d:propstat>',
      '<d:getcontentlength>-1</d:getcontentlength></d:propstat>',
    );

    const entries = parseWebDavPropfindXml(xml, DIRECTORY_PATH);

    expect(entries).toHaveLength(2);
    for (const entry of entries) expect(entry.size).toBeUndefined();
  });
});

/* -------------------------------------------------------------------------- */
/* WebDAV：testSyncConnection                                                 */
/* -------------------------------------------------------------------------- */

describe('testSyncConnection（WebDAV，mock fetch）', () => {
  it('未填写服务器地址时直接返回中文提示，且不发请求', async () => {
    const fetchMock = stubFetch(async () => mockResponse());

    const result = await testSyncConnection({ ...BASE_CONFIG, endpoint: '   ' });

    expect(result.ok).toBe(false);
    expect(result.message).toContain('请先填写服务器地址');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('PROPFIND 成功：统计文件与子目录，并剔除基目录自身', async () => {
    const fetchMock = stubFetch(async () =>
      mockResponse({ status: 207, body: multistatus(ROOT_ENTRIES) }),
    );

    const result = await testSyncConnection(BASE_CONFIG);

    expect(result.ok).toBe(true);
    expect(result.fileCount).toBe(1);
    expect(result.message).toContain('WebDAV 连接成功');
    expect(result.message).toContain('1 个文件');
    expect(result.message).toContain('1 个子目录');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(DIRECTORY_URL);
    expect(init?.method).toBe('PROPFIND');
    expect(headersOf(init).Depth).toBe('1');
    expect(headersOf(init)['Content-Type']).toContain('application/xml');
    expect(init?.body).toBe(WEBDAV_PROPFIND_BODY);
  });

  it('401 返回认证失败文案（提示应用密码）', async () => {
    stubFetch(async () => mockResponse({ status: 401 }));

    const result = await testSyncConnection(BASE_CONFIG);

    expect(result.ok).toBe(false);
    expect(result.message).toContain('认证失败');
    expect(result.message).toContain('应用密码');
  });

  it('404 提示远程目录不存在', async () => {
    stubFetch(async () => mockResponse({ status: 404 }));

    const result = await testSyncConnection(BASE_CONFIG);

    expect(result.ok).toBe(false);
    expect(result.message).toContain('远程路径不存在');
  });

  it('405 提示该地址可能不是 WebDAV 端点', async () => {
    stubFetch(async () => mockResponse({ status: 405 }));

    const result = await testSyncConnection(BASE_CONFIG);

    expect(result.ok).toBe(false);
    expect(result.message).toContain('不支持该方法');
  });

  it('其他 HTTP 错误统一回传状态码', async () => {
    stubFetch(async () => mockResponse({ status: 500 }));

    const result = await testSyncConnection(BASE_CONFIG);

    expect(result.ok).toBe(false);
    expect(result.message).toContain('HTTP 500');
  });

  it('网络异常被包进「连接失败：」前缀', async () => {
    stubFetch(async () => {
      throw new Error('boom');
    });

    const result = await testSyncConnection(BASE_CONFIG);

    expect(result.ok).toBe(false);
    expect(result.message).toBe('连接失败：boom');
  });

  it('端点缺少协议头时自动补 https://', async () => {
    const fetchMock = stubFetch(async () => mockResponse({ status: 207, body: multistatus([]) }));

    await testSyncConnection({
      ...BASE_CONFIG,
      endpoint: 'dav.example.com/dav',
      remotePath: 'veritas-pdf',
    });

    expect(fetchMock.mock.calls[0][0]).toBe('https://dav.example.com/dav/veritas-pdf/');
  });
});

/* -------------------------------------------------------------------------- */
/* WebDAV：listRemoteSyncFiles / push / pull                                  */
/* -------------------------------------------------------------------------- */

describe('WebDAV 列目录与同步包读写（mock fetch）', () => {
  it('listRemoteSyncFiles 剔除基目录自身条目', async () => {
    stubFetch(async () => mockResponse({ status: 207, body: multistatus(ROOT_ENTRIES) }));

    const entries = await listRemoteSyncFiles(BASE_CONFIG);

    expect(entries.map((entry) => entry.name)).toEqual([SYNC_BUNDLE_FILENAME, 'sub']);
  });

  it('listRemoteSyncFiles 在 4xx 时抛出中文错误', async () => {
    stubFetch(async () => mockResponse({ status: 403 }));

    await expect(listRemoteSyncFiles(BASE_CONFIG)).rejects.toThrow(/认证失败/);
  });

  it('pushSyncBundle 以 PUT 上传整包 JSON', async () => {
    const fetchMock = stubFetch(async () => mockResponse({ status: 201 }));
    const bundle = emptyBundle({ annotations: [makeAnnotation()] });

    const result = await pushSyncBundle(BASE_CONFIG, bundle);

    expect(result.ok).toBe(true);
    expect(result.message).toContain('已上传同步包');

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(FILE_URL);
    expect(init?.method).toBe('PUT');
    expect(headersOf(init)['Content-Type']).toContain('application/json');
    expect(JSON.parse(String(init?.body))).toEqual(bundle);
  });

  it('pushSyncBundle 失败时回传可读错误', async () => {
    stubFetch(async () => mockResponse({ status: 401 }));

    const result = await pushSyncBundle(BASE_CONFIG, emptyBundle());

    expect(result.ok).toBe(false);
    expect(result.message).toContain('认证失败');
  });

  it('pullSyncBundle 解析远端包；非法 JSON、错误状态、非同步包结构都返回 null', async () => {
    const remote = emptyBundle({ deviceName: '远端手机', annotations: [makeAnnotation()] });

    stubFetch(async () => mockResponse({ status: 200, body: JSON.stringify(remote) }));
    const pulled = await pullSyncBundle(BASE_CONFIG);
    expect(pulled?.deviceName).toBe('远端手机');
    expect(pulled?.annotations).toHaveLength(1);

    stubFetch(async () => mockResponse({ status: 200, body: 'not-json' }));
    expect(await pullSyncBundle(BASE_CONFIG)).toBeNull();

    stubFetch(async () => mockResponse({ status: 404 }));
    expect(await pullSyncBundle(BASE_CONFIG)).toBeNull();

    stubFetch(async () => mockResponse({ status: 200, body: JSON.stringify({ foo: 'bar' }) }));
    expect(await pullSyncBundle(BASE_CONFIG)).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* WebDAV：twoWaySync                                                         */
/* -------------------------------------------------------------------------- */

describe('twoWaySync（WebDAV，mock fetch）', () => {
  it('远端为空时上传本地包，报告 hadRemote=false', async () => {
    const fetchMock = stubFetch(async (_url, init) =>
      (init?.method ?? 'GET') === 'GET'
        ? mockResponse({ status: 404 })
        : mockResponse({ status: 201 }),
    );
    const local = emptyBundle({
      deviceName: '本地',
      annotations: [makeAnnotation({ id: 'ann-local' })],
      vocabCards: [makeVocabCard({ id: 'voc-local' })],
    });

    const result = await twoWaySync(BASE_CONFIG, local);

    expect(result.hadRemote).toBe(false);
    expect(result.merged).toEqual(local);
    expect(result.summary).toContain('远程暂无同步包');
    expect(result.summary).toContain('已上传本地数据');

    const methods = fetchMock.mock.calls.map(([, init]) => init?.method);
    expect(methods).toEqual(['GET', 'PUT']);
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toEqual(local);
  });

  it('远端有包时合并（较新胜出 + 并集）并回写', async () => {
    const remote = emptyBundle({
      deviceName: '远端',
      annotations: [
        makeAnnotation({ id: 'ann-both', updatedAt: 300, comment: '远端较新' }),
        makeAnnotation({ id: 'ann-remote', updatedAt: 250 }),
      ],
      readingStats: [makeStats({ docId: 'doc-1', totalSeconds: 500, visitedPages: [4] })],
    });
    const local = emptyBundle({
      deviceName: '本地',
      annotations: [
        makeAnnotation({ id: 'ann-both', updatedAt: 100, comment: '本地较旧' }),
        makeAnnotation({ id: 'ann-local', updatedAt: 150 }),
      ],
      readingStats: [makeStats({ docId: 'doc-1', totalSeconds: 90, visitedPages: [1, 2] })],
    });

    const fetchMock = stubFetch(async (_url, init) =>
      (init?.method ?? 'GET') === 'GET'
        ? mockResponse({ status: 200, body: JSON.stringify(remote) })
        : mockResponse({ status: 204 }),
    );

    const result = await twoWaySync(BASE_CONFIG, local);

    expect(result.hadRemote).toBe(true);
    expect(result.merged.annotations.map((item) => item.id)).toEqual([
      'ann-both',
      'ann-local',
      'ann-remote',
    ]);
    expect(result.merged.annotations[0].comment).toBe('远端较新');
    expect(result.merged.readingStats[0].totalSeconds).toBe(500);
    expect(result.merged.readingStats[0].visitedPages).toEqual([1, 2, 4]);
    expect(result.summary).toContain('已合并本地与远程数据');
    expect(result.summary).toContain('并回写同步包');

    const putCall = fetchMock.mock.calls[1];
    expect(putCall[1]?.method).toBe('PUT');
    const pushed = JSON.parse(String(putCall[1]?.body)) as VeritasSyncBundle;
    expect(pushed.annotations).toHaveLength(3);
    expect(pushed.readingStats[0].visitedPages).toEqual([1, 2, 4]);
  });

  it('回写失败时仍返回合并结果，并在摘要里说明', async () => {
    const remote = emptyBundle({ annotations: [makeAnnotation({ id: 'ann-remote' })] });
    stubFetch(async (_url, init) =>
      (init?.method ?? 'GET') === 'GET'
        ? mockResponse({ status: 200, body: JSON.stringify(remote) })
        : mockResponse({ status: 500 }),
    );

    const result = await twoWaySync(BASE_CONFIG, emptyBundle());

    expect(result.hadRemote).toBe(true);
    expect(result.merged.annotations.map((item) => item.id)).toEqual(['ann-remote']);
    expect(result.summary).toContain('回写失败');
    expect(result.summary).toContain('HTTP 500');
  });

  it('远端包损坏时按「远端为空」处理，不污染本地数据', async () => {
    stubFetch(async (_url, init) =>
      (init?.method ?? 'GET') === 'GET'
        ? mockResponse({ status: 200, body: '{ broken json' })
        : mockResponse({ status: 201 }),
    );
    const local = emptyBundle({ annotations: [makeAnnotation({ id: 'ann-local' })] });

    const result = await twoWaySync(BASE_CONFIG, local);

    expect(result.hadRemote).toBe(false);
    expect(result.merged).toEqual(local);
  });
});

/* -------------------------------------------------------------------------- */
/* WebDAV：PDF 二进制上传 / 下载                                              */
/* -------------------------------------------------------------------------- */

describe('WebDAV PDF 二进制传输（mock fetch）', () => {
  it('uploadPdfToRemote 以 PUT 发送二进制体（ArrayBuffer）', async () => {
    const fetchMock = stubFetch(async () => mockResponse({ status: 201 }));
    // 6 字节（3 的倍数）让 base64 无填充，专注验证二进制体本身被原样搬运。
    const bytes = Uint8Array.from([0, 1, 2, 255, 3, 4]);

    await uploadPdfToRemote(BASE_CONFIG, '论文:2024?.pdf', bytes);

    const [url, init] = fetchMock.mock.calls[0];
    // 非法文件名字符被替换为下划线，路径被 URL 编码。
    expect(url).toBe(`${DIRECTORY_URL}${encodeURIComponent('论文_2024_.pdf')}`);
    expect(init?.method).toBe('PUT');
    expect(headersOf(init)['Content-Type']).toBe('application/pdf');
    expect(init?.body).toBeInstanceOf(ArrayBuffer);
    expect(Array.from(new Uint8Array(init?.body as ArrayBuffer))).toEqual([0, 1, 2, 255, 3, 4]);
  });

  it('uploadPdfToRemote 在非 2xx 时抛出中文错误', async () => {
    stubFetch(async () => mockResponse({ status: 404 }));

    await expect(uploadPdfToRemote(BASE_CONFIG, 'a.pdf', new Uint8Array([1]))).rejects.toThrow(
      /远程路径不存在/,
    );
  });

  it('downloadPdfFromRemote 解 base64 还原原始字节', async () => {
    const fetchMock = stubFetch(async () =>
      mockResponse({ status: 200, bytes: Uint8Array.from([1, 2, 3]) }),
    );

    const bytes = await downloadPdfFromRemote(BASE_CONFIG, 'a.pdf');

    expect(Array.from(bytes)).toEqual([1, 2, 3]);
    expect(fetchMock.mock.calls[0][0]).toBe(`${DIRECTORY_URL}a.pdf`);
    expect(fetchMock.mock.calls[0][1]?.method).toBe('GET');
  });
});

/* -------------------------------------------------------------------------- */
/* 浏览器环境下的 FTP                                                         */
/* -------------------------------------------------------------------------- */

describe('FTP 在非 Tauri 浏览器环境', () => {
  const ftpConfig: SyncConfig = {
    ...DEFAULT_SYNC_CONFIG,
    protocol: 'ftp',
    endpoint: '192.168.1.10',
    port: 21,
    username: 'ftp-user',
    password: 'ftp-pass',
    remotePath: '/veritas-pdf',
  };

  it('FTP 错误文案面向用户、说明原因与替代方案', () => {
    expect(FTP_REQUIRES_NATIVE_MESSAGE).toContain('浏览器无法直接建立 FTP 连接');
    expect(FTP_REQUIRES_NATIVE_MESSAGE).toContain('Windows 或 Android 原生客户端');
    expect(FTP_REQUIRES_NATIVE_MESSAGE).toContain('WebDAV');
  });

  it('testSyncConnection 返回 ok=false 与中文说明，且不碰 fetch', async () => {
    const fetchMock = stubFetch(async () => mockResponse());

    const result = await testSyncConnection(ftpConfig);

    expect(result.ok).toBe(false);
    expect(result.message).toBe(FTP_REQUIRES_NATIVE_MESSAGE);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('twoWaySync 原样返回本地包并给出同一说明', async () => {
    const fetchMock = stubFetch(async () => mockResponse());
    const local = emptyBundle({ annotations: [makeAnnotation()] });

    const result = await twoWaySync(ftpConfig, local);

    expect(result.merged).toBe(local);
    expect(result.hadRemote).toBe(false);
    expect(result.summary).toBe(FTP_REQUIRES_NATIVE_MESSAGE);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('listRemoteSyncFiles 直接抛出该中文错误', async () => {
    stubFetch(async () => mockResponse());

    await expect(listRemoteSyncFiles(ftpConfig)).rejects.toThrow(FTP_REQUIRES_NATIVE_MESSAGE);
  });

  it('pushSyncBundle / pullSyncBundle 降级为可读失败而不是崩溃', async () => {
    stubFetch(async () => mockResponse());

    const push = await pushSyncBundle(ftpConfig, emptyBundle());
    expect(push.ok).toBe(false);
    expect(push.message).toBe(FTP_REQUIRES_NATIVE_MESSAGE);

    expect(await pullSyncBundle(ftpConfig)).toBeNull();
  });

  it('PDF 上传 / 下载 以中文错误拒绝', async () => {
    stubFetch(async () => mockResponse());

    await expect(uploadPdfToRemote(ftpConfig, 'a.pdf', new Uint8Array([1, 2]))).rejects.toThrow(
      FTP_REQUIRES_NATIVE_MESSAGE,
    );
    await expect(downloadPdfFromRemote(ftpConfig, 'a.pdf')).rejects.toThrow(
      FTP_REQUIRES_NATIVE_MESSAGE,
    );
  });
});
