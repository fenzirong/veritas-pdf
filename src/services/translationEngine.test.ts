import { describe, expect, it } from 'vitest';
import type {
  ExtractedParagraph,
  FullDocTranslationProgress,
  GlossaryEntry,
  ParagraphTranslationResult,
  TranslationConfig,
  TranslationQAReport,
} from '../types';
import {
  DEFAULT_TRANSLATION_CONFIG,
  translateParagraph,
  translateWord,
  type TranslationCachePort,
} from './translationEngine';
import {
  FULL_WIDTH_WIDTH_THRESHOLD,
  FullDocTranslator,
  exportBilingualHtml,
  exportBilingualMarkdown,
  isFullWidthParagraph,
  layoutPageParagraphs,
  pageHasTwoColumns,
} from './fullDocTranslator';

// ---------------------------------------------------------------------------
// 测试脚手架
// ---------------------------------------------------------------------------

class MemoryCache implements TranslationCachePort {
  private store = new Map<string, unknown>();

  computeKey(parts: string[]): string {
    return parts.join('|');
  }

  async get<T>(key: string): Promise<T | null> {
    const value = this.store.get(key);
    return value === undefined ? null : (value as T);
  }

  async set<T>(key: string, value: T): Promise<void> {
    this.store.set(key, value);
  }

  get size(): number {
    return this.store.size;
  }
}

function baseConfig(overrides: Partial<TranslationConfig> = {}): TranslationConfig {
  return { ...DEFAULT_TRANSLATION_CONFIG, ...overrides };
}

function paragraph(
  id: string,
  text: string,
  page = 1,
  indexOnPage = 0,
): ExtractedParagraph {
  return {
    id,
    pageNumber: page,
    indexOnPage,
    column: 0,
    kind: 'body',
    text,
    bbox: { x: 0, y: 0, width: 1, height: 0.1 },
  };
}

function glossaryEntry(sourceTerm: string, targetTerm: string): GlossaryEntry {
  return { id: `g-${sourceTerm}`, docId: null, sourceTerm, targetTerm, createdAt: 0 };
}

function jsonResponse(payload: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => payload,
    text: async () => '',
  } as unknown as Response;
}

// ---------------------------------------------------------------------------
// demo-rigorous
// ---------------------------------------------------------------------------

describe('translateWord / demo-rigorous', () => {
  it('离线返回学术释义并通过 QA', async () => {
    const result = await translateWord({
      word: 'attention',
      contextSentence: 'The attention mechanism is central to the transformer.',
      config: baseConfig({ provider: 'demo-rigorous' }),
      glossary: [],
    });

    expect(result.provider).toBe('demo-rigorous');
    expect(result.contextualMeaning).toContain('注意力');
    expect(result.partOfSpeech).toBeTruthy();
    expect(result.qa.passed).toBe(true);
    expect(result.cached).toBe(false);
  });

  it('术语表优先于内置词库', async () => {
    const result = await translateWord({
      word: 'attention mechanism',
      contextSentence: 'We adopt an attention mechanism.',
      config: baseConfig({ provider: 'demo-rigorous' }),
      glossary: [glossaryEntry('attention mechanism', '注意力机制')],
    });

    expect(result.contextualMeaning).toContain('注意力机制');
    expect(result.qa.passed).toBe(true);
  });

  it('通过缓存端口命中时标记 cached', async () => {
    const cache = new MemoryCache();
    const params = {
      word: 'model',
      contextSentence: 'The model is trained end to end.',
      config: baseConfig({ provider: 'demo-rigorous' }),
      glossary: [],
      cache,
    };

    const first = await translateWord(params);
    const second = await translateWord(params);

    expect(first.cached).toBe(false);
    expect(second.cached).toBe(true);
    expect(cache.size).toBe(1);
  });
});

describe('translateParagraph / demo-rigorous', () => {
  it('保留占位符、数字与术语表，且 QA 通过', async () => {
    const source =
      'We propose a novel attention mechanism for machine translation. Accuracy improves by 12.5% in 2024.';
    const result = await translateParagraph({
      paragraph: paragraph('p1', source),
      config: baseConfig({ provider: 'demo-rigorous' }),
      glossary: [glossaryEntry('attention mechanism', '注意力机制')],
    });

    expect(result.translatedText).toContain('注意力机制');
    expect(result.translatedText).toContain('12.5');
    expect(result.translatedText).toContain('2024');
    expect(result.translatedText).not.toContain('{v');
    expect(result.qa.passed).toBe(true);
    expect(result.provider).toBe('demo-rigorous');
  });

  it('公式占位符原样还原', async () => {
    const result = await translateParagraph({
      paragraph: paragraph('p2', 'The loss is $L = 5$ and it drops.'),
      config: baseConfig({ provider: 'demo-rigorous' }),
      glossary: [],
    });

    expect(result.translatedText).toContain('$L = 5$');
    expect(result.qa.passed).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 严格模式自纠错
// ---------------------------------------------------------------------------

describe('translateParagraph / strictMode 自纠错', () => {
  it('首次丢失占位符时自动重译一次', async () => {
    const replies = ['译文丢失了占位符。', '公式为 {v0}，并且损失下降。'];
    let calls = 0;

    const httpFetcher = async (): Promise<Response> => {
      const content = replies[Math.min(calls, replies.length - 1)];
      calls += 1;
      return jsonResponse({ choices: [{ message: { content } }] });
    };

    const result = await translateParagraph({
      paragraph: paragraph('p3', 'The loss is $L = 5$ and it drops.'),
      config: baseConfig({
        provider: 'openai-compatible',
        apiBaseUrl: 'https://fake.test/v1',
        apiKey: 'test-key',
        model: 'fake-model',
        strictMode: true,
        includeContext: false,
        useNativeProxy: false,
      }),
      glossary: [],
      httpFetcher,
    });

    expect(calls).toBe(2);
    expect(result.translatedText).toContain('$L = 5$');
    expect(result.qa.passed).toBe(true);
    expect(result.notes).toContain('纠错');
  });
});

// ---------------------------------------------------------------------------
// 全文翻译编排
// ---------------------------------------------------------------------------

describe('FullDocTranslator', () => {
  const paragraphs = [
    paragraph('a1', 'We propose a novel attention mechanism for machine translation.'),
    paragraph('a2', 'The model achieves significant improvements on the benchmark dataset.', 1, 1),
    paragraph('a3', 'Accuracy improves by 12.5% in 2024.', 2, 0),
  ];

  it('按并发完成整篇翻译并上报进度', async () => {
    const translator = new FullDocTranslator();
    const progressEvents: FullDocTranslationProgress[] = [];
    const translatedIds: string[] = [];

    const results = await translator.start(paragraphs, {
      config: baseConfig({ provider: 'demo-rigorous', maxConcurrency: 2 }),
      glossary: [],
      onProgress: (p) => progressEvents.push(p),
      onParagraphTranslated: (res) => translatedIds.push(res.paragraphId),
    });

    expect(results.size).toBe(3);
    expect(translatedIds.sort()).toEqual(['a1', 'a2', 'a3']);
    expect(translator.getStatus()).toBe('completed');

    const last = progressEvents[progressEvents.length - 1];
    expect(last.status).toBe('completed');
    expect(last.totalParagraphs).toBe(3);
    expect(last.completedParagraphs).toBe(3);
    expect(last.failedParagraphs).toBe(0);
  });

  it('第二轮复用缓存并统计命中数', async () => {
    const cache = new MemoryCache();
    const translator = new FullDocTranslator();
    const options = {
      config: baseConfig({ provider: 'demo-rigorous' }),
      glossary: [],
      cache,
      onProgress: () => undefined,
      onParagraphTranslated: () => undefined,
    };

    await translator.start(paragraphs, options);

    let cachedHits = 0;
    await translator.start(paragraphs, {
      ...options,
      onProgress: (p) => {
        cachedHits = p.cachedHits;
      },
    });

    expect(cachedHits).toBe(3);
  });

  it('暂停与恢复可用且可取消', async () => {
    const translator = new FullDocTranslator();

    const run = translator.start(paragraphs, {
      config: baseConfig({ provider: 'demo-rigorous', maxConcurrency: 1 }),
      glossary: [],
      onProgress: () => undefined,
      onParagraphTranslated: () => undefined,
    });

    translator.pause();
    expect(['running', 'paused']).toContain(translator.getStatus());
    translator.resume();
    const results = await run;
    expect(results.size).toBe(3);

    translator.cancel();
    expect(translator.getStatus()).toBe('completed');
  });
});

// ---------------------------------------------------------------------------
// 双语导出
// ---------------------------------------------------------------------------

describe('bilingual export', () => {
  it('Markdown 含页分隔、原文与译文', async () => {
    const translator = new FullDocTranslator();
    const paragraphs = [
      paragraph('m1', 'We propose a novel attention mechanism for machine translation.'),
      paragraph('m2', 'Accuracy improves by 12.5% in 2024.', 2, 0),
    ];
    const results = await translator.start(paragraphs, {
      config: baseConfig({ provider: 'demo-rigorous' }),
      glossary: [],
      onProgress: () => undefined,
      onParagraphTranslated: () => undefined,
    });

    const markdown = exportBilingualMarkdown('测试论文', paragraphs, results);

    expect(markdown).toContain('# 测试论文');
    expect(markdown).toContain('双语对照');
    expect(markdown).toContain('## 第 1 页');
    expect(markdown).toContain('## 第 2 页');
    expect(markdown).toContain('**原文**');
    expect(markdown).toContain('**译文**');
    expect(markdown).toContain('注意力机制');
  });

  it('HTML 为打印就绪的左右对照文档并转义特殊字符', async () => {
    const translator = new FullDocTranslator();
    const paragraphs = [paragraph('h1', 'We propose a novel attention mechanism.')];
    const results = await translator.start(paragraphs, {
      config: baseConfig({ provider: 'demo-rigorous' }),
      glossary: [],
      onProgress: () => undefined,
      onParagraphTranslated: () => undefined,
    });

    const html = exportBilingualHtml('测试论文', paragraphs, results);

    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('@media print');
    expect(html).toContain('class="src"');
    expect(html).toContain('class="dst"');
    expect(html).toContain('测试论文');
    expect(html).toContain('注意力机制');

    const escaped = exportBilingualHtml(
      'T',
      [paragraph('x1', 'A < B & C > D')],
      new Map(),
    );
    expect(escaped).toContain('&lt;');
    expect(escaped).toContain('&amp;');
    expect(escaped).toContain('&gt;');
    expect(escaped).toContain('（尚未翻译）');
  });
});

// ---------------------------------------------------------------------------
// 排版保持 · 逐段交错导出
// ---------------------------------------------------------------------------

/** 构造带明确版面信息的段落（bbox 默认落在左栏中段） */
function layoutParagraph(
  id: string,
  text: string,
  overrides: Partial<ExtractedParagraph> = {},
): ExtractedParagraph {
  return {
    id,
    pageNumber: 1,
    indexOnPage: 0,
    column: 0,
    kind: 'body',
    text,
    bbox: { x: 0.07, y: 0.1, width: 0.38, height: 0.12 },
    ...overrides,
  };
}

function translated(
  paragraph: ExtractedParagraph,
  translatedText: string,
  qa: Partial<TranslationQAReport> = {},
): ParagraphTranslationResult {
  return {
    paragraphId: paragraph.id,
    pageNumber: paragraph.pageNumber,
    sourceText: paragraph.text,
    translatedText,
    qa: { passed: true, score: 97, issues: [], ...qa },
    provider: 'demo-rigorous',
    model: 'demo-model',
    cached: false,
    translatedAt: 0,
  };
}

function translationMap(
  entries: Array<[ExtractedParagraph, string]>,
): Map<string, ParagraphTranslationResult> {
  const map = new Map<string, ParagraphTranslationResult>();
  for (const [paragraph, text] of entries) map.set(paragraph.id, translated(paragraph, text));
  return map;
}

describe('exportBilingualHtml / 排版保持', () => {
  it('双栏页输出两栏 grid、通栏标题与逐段显式落位', () => {
    const title = layoutParagraph('p-title', 'Introduction', {
      indexOnPage: 0,
      kind: 'heading',
      bbox: { x: 0.07, y: 0.06, width: 0.86, height: 0.05 },
    });
    const left = layoutParagraph('p-left', 'SAMPLE LEFT SENTENCE.', {
      indexOnPage: 1,
      column: 0,
      bbox: { x: 0.07, y: 0.15, width: 0.38, height: 0.2 },
    });
    const left2 = layoutParagraph('p-left-2', 'SECOND LEFT SENTENCE.', {
      indexOnPage: 2,
      column: 0,
      bbox: { x: 0.07, y: 0.42, width: 0.38, height: 0.2 },
    });
    const right = layoutParagraph('p-right', 'SAMPLE RIGHT SENTENCE.', {
      indexOnPage: 3,
      column: 1,
      bbox: { x: 0.55, y: 0.15, width: 0.38, height: 0.2 },
    });

    const html = exportBilingualHtml(
      '双栏论文',
      [title, left, left2, right],
      translationMap([
        [title, '引言'],
        [left, '左栏第一段译文。'],
        [left2, '左栏第二段译文。'],
        [right, '右栏第一段译文。'],
      ]),
    );

    // 双栏页 → two-col 类 + 两栏 stylesheet
    expect(html).toContain('class="page-body two-col"');
    expect(html).toContain('grid-template-columns: 1fr 1fr');

    // 通栏标题横跨两栏
    expect(html).toContain('class="para-block kind-heading"');
    expect(html).toContain('style="grid-column: 1 / -1;"');

    // 左栏各自向下堆叠，右栏从第 2 行起与左栏首段并排
    expect(html).toContain('style="grid-column: 1; grid-row: 2;"');
    expect(html).toContain('style="grid-column: 1; grid-row: 3;"');
    expect(html).toContain('style="grid-column: 2; grid-row: 2;"');

    // 不再使用老式的左右对照表格
    expect(html).not.toContain('<table');
    expect(html).not.toContain('<td');
  });

  it('译文直接位于原文之后、同一个 .para-block 内', () => {
    const paragraphItem = layoutParagraph('p-order', 'ORIGINAL SENTENCE.');
    const html = exportBilingualHtml(
      '顺序测试',
      [paragraphItem],
      translationMap([[paragraphItem, '译文紧随其后。']]),
    );

    const blockStart = html.indexOf('class="para-block');
    const srcIndex = html.indexOf('class="src"');
    const dstIndex = html.indexOf('class="dst"');
    const originalIndex = html.indexOf('ORIGINAL SENTENCE.');
    const translationIndex = html.indexOf('译文紧随其后。');

    expect(blockStart).toBeGreaterThan(-1);
    expect(srcIndex).toBeGreaterThan(blockStart);
    expect(originalIndex).toBeGreaterThan(srcIndex);
    expect(dstIndex).toBeGreaterThan(originalIndex);
    expect(translationIndex).toBeGreaterThan(dstIndex);

    // 译文块带靛蓝左边线（Reading-order：译文在下一段原文之前）
    expect(html).toContain('.para-block .dst { margin-top: 6px; padding-left: 10px;');
  });

  it('.para-block 带 break-inside: avoid，打印时分页不撕裂', () => {
    const paragraphItem = layoutParagraph('p-print', 'PRINT SENTENCE.');
    const html = exportBilingualHtml('打印测试', [paragraphItem], new Map());

    expect(html).toMatch(/\.para-block \{[^}]*break-inside: avoid/);
    expect(html).toContain('page-break-inside: avoid');

    // 基础样式 + @media print 至少各出现一次
    const occurrences = html.match(/break-inside: avoid/g) ?? [];
    expect(occurrences.length).toBeGreaterThanOrEqual(2);

    // 每页从新的一页开始
    expect(html).toContain('break-after: page');
  });

  it('单栏页保留 ParagraphKind 层次且不注入网格落位', () => {
    const heading = layoutParagraph('k-h', 'Method', {
      indexOnPage: 0,
      kind: 'heading',
      bbox: { x: 0.07, y: 0.4, width: 0.4, height: 0.05 },
    });
    const body = layoutParagraph('k-b', 'BODY TEXT.', { indexOnPage: 1 });
    const list = layoutParagraph('k-l', 'LIST ITEM', { indexOnPage: 2, kind: 'list' });
    const caption = layoutParagraph('k-c', 'CAPTION TEXT', { indexOnPage: 3, kind: 'caption' });
    const formula = layoutParagraph('k-f', 'E = mc^2', { indexOnPage: 4, kind: 'formula' });
    const footnote = layoutParagraph('k-fn', 'FOOTNOTE TEXT', { indexOnPage: 5, kind: 'footnote' });

    const html = exportBilingualHtml(
      '层次测试',
      [heading, body, list, caption, formula, footnote],
      new Map(),
    );

    expect(html).toContain('class="page-body single-col"');
    expect(html).toContain('class="para-block kind-heading"');
    expect(html).toContain('class="para-block kind-body"');
    expect(html).toContain('class="para-block kind-list"');
    expect(html).toContain('class="para-block kind-caption"');
    expect(html).toContain('class="para-block kind-formula"');
    expect(html).toContain('class="para-block kind-footnote"');

    // 单栏页不需要显式落位
    expect(html).not.toContain('grid-row:');

    // 六种 kind 各有独立排版规则
    expect(html).toContain('.kind-heading .src { font-size: 18px; font-weight: 700;');
    expect(html).toContain('.kind-body .src { font-size: 14px;');
    expect(html).toContain('.kind-caption .src { font-size: 12px; font-style: italic;');
    expect(html).toContain('.kind-formula .src');
    expect(html).toContain('.kind-footnote .src { border-top: 1px solid');
    expect(html).toContain('.kind-list .src::before');
  });

  it('质检信息在 HTML 中保留', () => {
    const paragraphItem = layoutParagraph('qa-1', 'QA SENTENCE.');
    const result: ParagraphTranslationResult = {
      ...translated(paragraphItem, '质检译文。'),
      qa: {
        passed: false,
        score: 55,
        issues: [{ code: 'NUMBER_MISMATCH', severity: 'error', message: '数字不一致' }],
      },
    };

    const html = exportBilingualHtml('质检测试', [paragraphItem], new Map([[paragraphItem.id, result]]));

    expect(html).toContain('QA 55');
    expect(html).toContain('class="qa fail"');
    expect(html).toContain('NUMBER_MISMATCH');
  });
});

describe('排版模型 / layoutPageParagraphs', () => {
  it('宽度 > 0.65 或页眉处宽标题判定为通栏', () => {
    const wide = layoutParagraph('w', 'x', {
      bbox: { x: 0, y: 0.5, width: 0.7, height: 0.1 },
    });
    expect(isFullWidthParagraph(wide)).toBe(true);

    const narrowBody = layoutParagraph('nb', 'x', {
      bbox: { x: 0, y: 0.05, width: 0.4, height: 0.1 },
    });
    expect(isFullWidthParagraph(narrowBody)).toBe(false);

    const topHeading = layoutParagraph('th', 'x', {
      kind: 'heading',
      bbox: { x: 0, y: 0.05, width: 0.55, height: 0.05 },
    });
    expect(isFullWidthParagraph(topHeading)).toBe(true);

    // 栏内深处的标题不横跨两栏
    const deepHeading = layoutParagraph('dh', 'x', {
      kind: 'heading',
      bbox: { x: 0.55, y: 0.5, width: 0.55, height: 0.05 },
    });
    expect(isFullWidthParagraph(deepHeading)).toBe(false);

    expect(FULL_WIDTH_WIDTH_THRESHOLD).toBeCloseTo(0.65);
  });

  it('检测双栏并按栏独立累计行号，DOM 顺序即阅读顺序', () => {
    const single = [layoutParagraph('s1', 'a', { indexOnPage: 0 })];
    expect(pageHasTwoColumns(single)).toBe(false);
    expect(layoutPageParagraphs(single).twoColumn).toBe(false);
    expect(layoutPageParagraphs(single).placed[0].fullWidth).toBe(true);

    const twoColumnPage = [
      layoutParagraph('t', 'a', {
        indexOnPage: 0,
        kind: 'heading',
        bbox: { x: 0.05, y: 0.05, width: 0.9, height: 0.05 },
      }),
      layoutParagraph('l1', 'b', { indexOnPage: 1, column: 0 }),
      layoutParagraph('l2', 'c', { indexOnPage: 2, column: 0 }),
      layoutParagraph('r1', 'd', { indexOnPage: 3, column: 1 }),
    ];

    expect(pageHasTwoColumns(twoColumnPage)).toBe(true);

    const layout = layoutPageParagraphs(twoColumnPage);
    expect(layout.twoColumn).toBe(true);
    expect(
      layout.placed.map((item) => [
        item.paragraph.id,
        item.fullWidth,
        item.column,
        item.row,
      ]),
    ).toEqual([
      ['t', true, 0, 1],
      ['l1', false, 0, 2],
      ['l2', false, 0, 3],
      ['r1', false, 1, 2],
    ]);

    expect(layout.placed.map((item) => item.paragraph.id)).toEqual(['t', 'l1', 'l2', 'r1']);
  });
});

describe('exportBilingualMarkdown / 逐段交错', () => {
  it('按 ParagraphKind 排版原文，并用引用块紧随译文', () => {
    const heading = layoutParagraph('md-h', 'Introduction', { indexOnPage: 0, kind: 'heading' });
    const list = layoutParagraph('md-l', 'First bullet', { indexOnPage: 1, kind: 'list' });
    const caption = layoutParagraph('md-c', 'Figure 1: attention heatmap.', {
      indexOnPage: 2,
      kind: 'caption',
    });
    const formula = layoutParagraph('md-f', 'E = mc^2', { indexOnPage: 3, kind: 'formula' });
    const body = layoutParagraph('md-b', 'We propose a method.', { indexOnPage: 4 });

    const markdown = exportBilingualMarkdown(
      '格式测试',
      [heading, list, caption, formula, body],
      translationMap([
        [heading, '引言'],
        [list, '第一条要点'],
        [caption, '图 1：注意力热力图。'],
        [formula, '质能方程'],
        [body, '我们提出一种方法。'],
      ]),
    );

    expect(markdown).toContain('# 格式测试');
    expect(markdown).toContain('## 第 1 页');

    // 原文按 kind 排版
    expect(markdown).toContain('### Introduction');
    expect(markdown).toContain('- First bullet');
    expect(markdown).toContain('*Figure 1: attention heatmap.*');
    expect(markdown).toContain('`E = mc^2`');

    // 译文统一以引用块紧跟原文
    expect(markdown).toContain('> 引言');
    expect(markdown).toContain('> 第一条要点');
    expect(markdown).toContain('> 图 1：注意力热力图。');
    expect(markdown).toContain('> 质能方程');
    expect(markdown).toContain('> 我们提出一种方法。');

    expect(markdown.indexOf('> 引言')).toBeGreaterThan(markdown.indexOf('### Introduction'));
    expect(markdown.indexOf('> 第一条要点')).toBeGreaterThan(markdown.indexOf('- First bullet'));

    // 原文与译文之间只有「**译文**」小标题，不插入其它段落
    expect(markdown).toContain('### Introduction\n\n**译文**');
    expect(markdown).toContain('- First bullet\n\n**译文**');
  });

  it('多行列表走缩进、多行公式走围栏，未翻译段落有占位', () => {
    const list = layoutParagraph('md-ml', 'alpha\nbeta', { indexOnPage: 0, kind: 'list' });
    const formula = layoutParagraph('md-mf', 'a = 1\nb = 2', { indexOnPage: 1, kind: 'formula' });

    const markdown = exportBilingualMarkdown('多行测试', [list, formula], new Map());

    expect(markdown).toContain('- alpha\n  beta');
    expect(markdown).toContain('```\na = 1\nb = 2\n```');
    expect(markdown).toContain('> （尚未翻译）');
  });

  it('质检未通过时在译文块下方标注', () => {
    const paragraphItem = layoutParagraph('md-qa', 'QA SENTENCE.');
    const result: ParagraphTranslationResult = {
      ...translated(paragraphItem, '质检译文。'),
      qa: {
        passed: false,
        score: 55,
        issues: [{ code: 'NUMBER_MISMATCH', severity: 'error', message: '数字不一致' }],
      },
    };

    const markdown = exportBilingualMarkdown(
      '质检测试',
      [paragraphItem],
      new Map([[paragraphItem.id, result]]),
    );

    expect(markdown).toContain('> 质检译文。');
    expect(markdown).toContain('质检未通过（55/100）');
  });
});
