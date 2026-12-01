import { describe, expect, it } from 'vitest';
import type { DocumentQAMessage, ExtractedParagraph, TranslationConfig } from '../types';
import { DEFAULT_TRANSLATION_CONFIG } from './translationEngine';
import {
  askDocumentQuestion,
  buildTaggedExcerpts,
  extractCitedPages,
  generatePaperDigest,
  pageTag,
  retrieveRelevantParagraphs,
  shouldUseOfflineAnalyzer,
} from './paperAssistant';

// ---------------------------------------------------------------------------
// 测试脚手架：一个跨 3 页、中英混排的合成论文
// ---------------------------------------------------------------------------

function paragraph(
  id: string,
  text: string,
  pageNumber = 1,
  indexOnPage = 0,
  kind: ExtractedParagraph['kind'] = 'body',
): ExtractedParagraph {
  return {
    id,
    pageNumber,
    indexOnPage,
    column: 0,
    kind,
    text,
    bbox: { x: 0.1, y: 0.1 + indexOnPage * 0.1, width: 0.8, height: 0.08 },
  };
}

const PARAGRAPHS: ExtractedParagraph[] = [
  paragraph('p1', 'Grounded Retrieval for Scientific Question Answering', 1, 0, 'heading'),
  paragraph(
    'p2',
    'We propose a grounded retrieval framework for scientific question answering. This paper investigates how lexical retrieval can support citation-grounded answers without embedding models. Unsupported claims remain a serious problem in existing document assistants.',
    1,
    1,
  ),
  paragraph(
    'p3',
    'We employ a BM25 retriever over page-tagged paragraphs and we train a compact reranker on 12,000 annotated query-paragraph pairs collected from open-access papers.',
    1,
    2,
  ),
  paragraph(
    'p4',
    'Our method achieves 87.4% answer accuracy and reduces unsupported claims by 42.1% compared with the baseline on the SciQA benchmark.',
    2,
    0,
  ),
  paragraph(
    'p5',
    'Our main contribution is a deterministic grounding checker that validates every cited sentence against its source paragraph before the answer is shown.',
    2,
    1,
  ),
  paragraph(
    'p6',
    'A limitation of this study is that we only tested English papers, and future work will extend the pipeline to other languages.',
    3,
    0,
  ),
  paragraph(
    'p7',
    '本文提出一种基于页级标签的检索框架，在 SciQA 数据集上准确率达到 87.4%，显著优于基线模型。',
    3,
    1,
  ),
  paragraph('p8', '本文的局限在于仅使用英文论文进行评测，未来工作将扩展到中文与日文文献。', 3, 2),
];

/** demo-rigorous：纯离线抽取式路径 */
function offlineConfig(overrides: Partial<TranslationConfig> = {}): TranslationConfig {
  return { ...DEFAULT_TRANSLATION_CONFIG, provider: 'demo-rigorous', ...overrides };
}

const ALL_TEXTS = PARAGRAPHS.map((p) => p.text);

/** 断言：引用摘录确实来自原文，而不是模型编的 */
function expectGrounded(excerpt: string): void {
  expect(excerpt.length).toBeGreaterThan(0);
  const head = excerpt.replace(/…$/, '').slice(0, 40);
  const hit = ALL_TEXTS.some((text) => text.includes(head));
  expect(hit, `引用摘录未出现在原文中：${head}`).toBe(true);
}

// ---------------------------------------------------------------------------
// retrieveRelevantParagraphs
// ---------------------------------------------------------------------------

describe('retrieveRelevantParagraphs', () => {
  it('按英文词法命中相关段落，并把最相关的排在首位', () => {
    const hits = retrieveRelevantParagraphs(
      PARAGRAPHS,
      'what answer accuracy does the method achieve on the benchmark',
    );

    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].id).toBe('p4');
    // 每段只能出现一次
    expect(new Set(hits.map((p) => p.id)).size).toBe(hits.length);

    // 换一组词法特征，命中方法段落
    const methodHits = retrieveRelevantParagraphs(PARAGRAPHS, 'retriever reranker annotated pairs');
    expect(methodHits[0].id).toBe('p3');
  });

  it('支持中文查询：整词二元组让「准确率」直接命中中文段落', () => {
    const hits = retrieveRelevantParagraphs(PARAGRAPHS, '准确率是多少');

    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].id).toBe('p7');
  });

  it('中文「局限性」能命中中文局限段落，而不是英文 limitation 段落', () => {
    const hits = retrieveRelevantParagraphs(PARAGRAPHS, '这篇论文的局限性是什么');

    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].id).toBe('p8');
  });

  it('尊重 topK 上限，并保持结果稳定（同样输入同样顺序）', () => {
    const first = retrieveRelevantParagraphs(PARAGRAPHS, 'grounded retrieval framework', 2);
    const second = retrieveRelevantParagraphs(PARAGRAPHS, 'grounded retrieval framework', 2);

    expect(first.length).toBeLessThanOrEqual(2);
    expect(first.map((p) => p.id)).toEqual(second.map((p) => p.id));
  });

  it('没有任何词法重叠时返回空数组，不编造结果', () => {
    expect(retrieveRelevantParagraphs(PARAGRAPHS, 'quantum chromodynamics lattice')).toEqual([]);
    expect(retrieveRelevantParagraphs(PARAGRAPHS, '   ')).toEqual([]);
    expect(retrieveRelevantParagraphs([], 'anything')).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 摘录与标签
// ---------------------------------------------------------------------------

describe('excerpt tagging', () => {
  it('按页码生成 [P<n>] 标签', () => {
    expect(pageTag(3)).toBe('[P3]');
    expect(extractCitedPages('答案见 [P2] 与 [P5]，另见 [P2]')).toEqual([2, 5]);
  });

  it('buildTaggedExcerpts 输出的每一行都以页码标签开头', () => {
    const block = buildTaggedExcerpts(PARAGRAPHS, { maxChars: 4_000 });
    const lines = block.split('\n').filter(Boolean);

    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      const tagged =
        line.startsWith('[P1] ') || line.startsWith('[P2] ') || line.startsWith('[P3] ');
      expect(tagged, `缺少页码标签：${line.slice(0, 24)}`).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// generatePaperDigest（离线抽取式）
// ---------------------------------------------------------------------------

describe('generatePaperDigest (offline demo-rigorous)', () => {
  it('返回全部结构化字段', async () => {
    const digest = await generatePaperDigest({
      docTitle: 'Grounded Retrieval for Scientific Question Answering',
      paragraphs: PARAGRAPHS,
      config: offlineConfig(),
    });

    expect(digest.title).toBe('Grounded Retrieval for Scientific Question Answering');
    expect(digest.provider).toBe('demo-rigorous');
    expect(typeof digest.generatedAt).toBe('number');

    expect(digest.researchQuestion.length).toBeGreaterThan(0);
    expect(digest.methodology.length).toBeGreaterThan(0);
    expect(digest.keyContributions.length).toBeGreaterThan(0);
    expect(digest.quantitativeFindings.length).toBeGreaterThan(0);
    expect(digest.limitations.length).toBeGreaterThan(0);

    // 中文框架 + 英文原文引用
    expect(digest.researchQuestion).toContain('研究问题');
    expect(digest.methodology).toContain('核心方法');
  });

  it('量化发现逐字保留原文数字与百分比', async () => {
    const digest = await generatePaperDigest({
      docTitle: 'Grounded Retrieval',
      paragraphs: PARAGRAPHS,
      config: offlineConfig(),
    });

    const findings = digest.quantitativeFindings.join('\n');
    expect(findings).toContain('87.4%');
    expect(findings).toMatch(/\[P\d+\]/);
  });

  it('每一条结论都带 [P<页码>] 溯源标签，并给出精确 GroundedCitation', async () => {
    const digest = await generatePaperDigest({
      docTitle: 'Grounded Retrieval',
      paragraphs: PARAGRAPHS,
      config: offlineConfig(),
    });

    expect(digest.researchQuestion).toMatch(/\[P\d+\]/);
    expect(digest.methodology).toMatch(/\[P\d+\]/);

    expect(digest.citations.length).toBeGreaterThan(0);
    for (const citation of digest.citations) {
      expect(citation.pageNumber).toBeGreaterThanOrEqual(1);
      expect(citation.pageNumber).toBeLessThanOrEqual(3);
      expect(citation.paragraphId.length).toBeGreaterThan(0);
      expectGrounded(citation.excerpt);
    }

    const pages = digest.citations.map((c) => c.pageNumber);
    expect(pages.length).toBeGreaterThan(0);
  });

  it('能够识别局限性段落', async () => {
    const digest = await generatePaperDigest({
      docTitle: 'Grounded Retrieval',
      paragraphs: PARAGRAPHS,
      config: offlineConfig(),
    });

    const limitations = digest.limitations.join('\n');
    expect(limitations).toContain('局限');
    expect(limitations.toLowerCase()).toContain('limitation');
  });

  it('openai-compatible 缺 API key 时降级到离线分析器，仍然给出引用', async () => {
    const config: TranslationConfig = {
      ...DEFAULT_TRANSLATION_CONFIG,
      provider: 'openai-compatible',
      apiBaseUrl: 'http://127.0.0.1:9/v1',
      apiKey: '',
      model: 'deepseek-chat',
    };
    expect(shouldUseOfflineAnalyzer(config)).toBe(true);

    const digest = await generatePaperDigest({
      docTitle: 'Grounded Retrieval',
      paragraphs: PARAGRAPHS,
      config,
    });

    expect(digest.provider).toBe('openai-compatible');
    expect(digest.citations.length).toBeGreaterThan(0);
    expect(digest.keyContributions.length).toBeGreaterThan(0);
  });

  it('段落为空时也不抛错，返回可展示的空壳', async () => {
    const digest = await generatePaperDigest({
      docTitle: '空文档',
      paragraphs: [],
      config: offlineConfig(),
    });

    expect(digest.title).toBe('空文档');
    expect(digest.citations).toEqual([]);
    expect(digest.researchQuestion).toContain('无法定位研究问题');
  });
});

// ---------------------------------------------------------------------------
// askDocumentQuestion（离线抽取式）
// ---------------------------------------------------------------------------

describe('askDocumentQuestion (offline demo-rigorous)', () => {
  it('返回带 [P<n>] 引用的 assistant 消息', async () => {
    const message = await askDocumentQuestion({
      question: 'What answer accuracy does the method achieve?',
      paragraphs: PARAGRAPHS,
      history: [],
      config: offlineConfig(),
    });

    expect(message.role).toBe('assistant');
    expect(message.content).toContain('87.4%');
    expect(message.content).toMatch(/\[P\d+\]/);
    expect(message.citations.length).toBeGreaterThan(0);
    expect(message.id.length).toBeGreaterThan(0);
    expect(message.createdAt).toBeGreaterThan(0);

    for (const citation of message.citations) expectGrounded(citation.excerpt);
  });

  it('中文提问命中中文局限段落', async () => {
    const message = await askDocumentQuestion({
      question: '本文的局限性是什么？',
      paragraphs: PARAGRAPHS,
      history: [],
      config: offlineConfig(),
    });

    expect(message.citations[0].paragraphId).toBe('p8');
    expect(message.citations[0].pageNumber).toBe(3);
    expect(message.content).toContain('[P3]');
  });

  it('最多引用 5 个段落，且引用不重复', async () => {
    const message = await askDocumentQuestion({
      question: 'grounded retrieval framework accuracy limitation paragraph',
      paragraphs: PARAGRAPHS,
      history: [],
      config: offlineConfig(),
    });

    expect(message.citations.length).toBeLessThanOrEqual(5);
    const ids = message.citations.map((c) => c.paragraphId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('把历史消息作为上下文传入而不影响溯源结果', async () => {
    const history: DocumentQAMessage[] = [
      {
        id: 'user-1',
        role: 'user',
        content: '这篇论文做了什么？',
        citations: [],
        createdAt: Date.now() - 2_000,
      },
      {
        id: 'assistant-1',
        role: 'assistant',
        content: '原文提出了一种基于页级标签的检索框架 [P1]。',
        citations: [],
        createdAt: Date.now() - 1_000,
      },
    ];

    const message = await askDocumentQuestion({
      question: '它的核心贡献是什么？',
      paragraphs: PARAGRAPHS,
      history,
      config: offlineConfig(),
    });

    expect(message.role).toBe('assistant');
    expect(message.citations.length).toBeGreaterThan(0);
    for (const citation of message.citations) expectGrounded(citation.excerpt);
  });

  it('空问题直接返回提示，不产生引用', async () => {
    const message = await askDocumentQuestion({
      question: '   ',
      paragraphs: PARAGRAPHS,
      history: [],
      config: offlineConfig(),
    });

    expect(message.citations).toEqual([]);
    expect(message.content).toContain('请输入');
  });
});
