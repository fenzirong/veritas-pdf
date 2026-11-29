import { describe, expect, it } from 'vitest';
import type {
  ExtractedParagraph,
  FullDocTranslationProgress,
  GlossaryEntry,
  TranslationConfig,
} from '../types';
import {
  DEFAULT_TRANSLATION_CONFIG,
  translateParagraph,
  translateWord,
  type TranslationCachePort,
} from './translationEngine';
import {
  FullDocTranslator,
  exportBilingualHtml,
  exportBilingualMarkdown,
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
