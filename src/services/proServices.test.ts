import { describe, expect, it } from 'vitest';
import type {
  ExtractedParagraph,
  ExtractedTermCandidate,
  GlossaryEntry,
  PaperDigest,
  ParagraphKind,
  PdfAnnotation,
} from '../types';
import { searchParagraphs } from './searchService';
import { extractGlossaryCandidates } from './termExtractor';
import { exportAnkiCsv, exportStudyNoteMarkdown } from './studyExportService';

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

function paragraph(
  id: string,
  pageNumber: number,
  text: string,
  kind: ParagraphKind = 'body',
  indexOnPage = 0,
): ExtractedParagraph {
  return {
    id,
    pageNumber,
    indexOnPage,
    column: 0,
    kind,
    text,
    bbox: { x: 0, y: 0, width: 1, height: 1 },
  };
}

function glossaryEntry(
  sourceTerm: string,
  targetTerm: string,
  overrides: Partial<GlossaryEntry> = {},
): GlossaryEntry {
  return {
    id: `g-${sourceTerm}`,
    docId: null,
    sourceTerm,
    targetTerm,
    createdAt: 0,
    ...overrides,
  };
}

function annotation(overrides: Partial<PdfAnnotation> = {}): PdfAnnotation {
  return {
    id: 'a-1',
    docId: 'doc-1',
    pageNumber: 1,
    type: 'highlight',
    color: 'yellow',
    rects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.02 }],
    selectedText: '',
    comment: '',
    tags: [],
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

function digest(overrides: Partial<PaperDigest> = {}): PaperDigest {
  return {
    title: 'Rigorous NMT with Formula Preservation',
    researchQuestion: 'How can placeholders survive translation?',
    methodology: 'We mask formulas and restore them afterwards.',
    keyContributions: ['Placeholder protection', 'QA scoring'],
    quantitativeFindings: ['BLEU +1.8 on WMT22'],
    limitations: ['Only English to Chinese'],
    citations: [{ pageNumber: 3, paragraphId: 'p-3-1', excerpt: 'We protect formulas.' }],
    provider: 'demo-rigorous',
    generatedAt: 0,
    ...overrides,
  };
}

/** 定位候选；找不到时给出可读失败信息 */
function candidate(terms: ExtractedTermCandidate[], sourceTerm: string): ExtractedTermCandidate {
  const found = terms.find((term) => term.sourceTerm.toLowerCase() === sourceTerm.toLowerCase());
  expect(
    found,
    `expected candidate "${sourceTerm}" in ${JSON.stringify(terms.map((term) => term.sourceTerm))}`,
  ).toBeDefined();
  return found as ExtractedTermCandidate;
}

// ---------------------------------------------------------------------------
// searchParagraphs
// ---------------------------------------------------------------------------

describe('searchParagraphs', () => {
  const paragraphs = [
    paragraph('p-1-1', 1, 'Neural Machine Translation has improved dramatically.'),
    paragraph(
      'p-2-1',
      2,
      'The attention mechanism drives most of the gain, and the attention weights are inspectable.',
    ),
  ];

  it('默认大小写不敏感地匹配并返回原始大小写文本', () => {
    const matches = searchParagraphs(paragraphs, 'neural machine translation');

    expect(matches).toHaveLength(1);
    expect(matches[0].matchText).toBe('Neural Machine Translation');
    expect(matches[0].pageNumber).toBe(1);
    expect(matches[0].paragraphId).toBe('p-1-1');
  });

  it('同一段落内的多次出现全部命中（小写 attention 命中 2 次）', () => {
    expect(searchParagraphs(paragraphs, 'attention')).toHaveLength(2);
    expect(searchParagraphs(paragraphs, 'attention', { caseSensitive: true })).toHaveLength(2);
  });

  it('caseSensitive=true 时区分大小写', () => {
    const lowercaseMiss = searchParagraphs(paragraphs, 'neural machine translation', {
      caseSensitive: true,
    });
    expect(lowercaseMiss).toHaveLength(0);

    const exact = searchParagraphs(paragraphs, 'Neural Machine Translation', { caseSensitive: true });
    expect(exact).toHaveLength(1);
    expect(exact[0].paragraphId).toBe('p-1-1');

    // 大写开头但在原文中不存在该写法的查询不会误命中
    expect(searchParagraphs(paragraphs, 'Attention', { caseSensitive: true })).toHaveLength(0);
  });

  it('生成确定性 id：match-${pageNumber}-${paragraphId}-${offset}', () => {
    const source = [paragraph('p-7-2', 7, 'alpha beta target gamma')];
    const [match] = searchParagraphs(source, 'target');

    // 'alpha beta ' 长度 11 → offset 11
    expect(match.id).toBe('match-7-p-7-2-11');
    // 同一输入重复检索结果完全一致
    expect(searchParagraphs(source, 'target')).toEqual([match]);
  });

  it('wholeWord=true 排除词内命中，wholeWord=false 包含', () => {
    const text = paragraph('p-1-1', 1, 'cat cats cat.');

    const loose = searchParagraphs([text], 'cat');
    expect(loose).toHaveLength(3);

    const strict = searchParagraphs([text], 'cat', { wholeWord: true });
    expect(strict).toHaveLength(2);
    expect(strict.every((match) => match.matchText === 'cat')).toBe(true);
  });

  it('截取 ~36 字符前缀与 ~48 字符后缀', () => {
    const prefix = 'a'.repeat(100);
    const suffix = 'b'.repeat(100);
    const [match] = searchParagraphs([paragraph('p-1-1', 1, `${prefix}TARGET${suffix}`)], 'target');

    expect(match.matchText).toBe('TARGET');
    expect(match.snippetBefore).toBe('a'.repeat(36));
    expect(match.snippetAfter).toBe('b'.repeat(48));
    expect(match.snippetBefore).toHaveLength(36);
    expect(match.snippetAfter).toHaveLength(48);
  });

  it('段落开头命中时 snippetBefore 为空，不会出现负向切片', () => {
    const [match] = searchParagraphs([paragraph('p-1-1', 1, 'Target at start of paragraph.')], 'target');

    expect(match.snippetBefore).toBe('');
    expect(match.snippetAfter).toBe(' at start of paragraph.');
  });

  it('折叠查询与文本中的换行/多余空白后再匹配', () => {
    const text = paragraph('p-3-1', 3, 'neural\nmachine   translation\nmatters');

    const matches = searchParagraphs([text], 'neural machine translation');
    expect(matches).toHaveLength(1);
    expect(matches[0].matchText).toBe('neural machine translation');
    expect(matches[0].snippetAfter).toBe(' matters');
  });

  it('转义正则元字符，查询 C++ / (2024) 不抛错', () => {
    const text = paragraph('p-1-1', 1, 'We use C++ and (2024) results.');

    expect(searchParagraphs([text], 'C++')).toHaveLength(1);
    expect(searchParagraphs([text], '(2024)')).toHaveLength(1);
    expect(searchParagraphs([text], 'C+')).toHaveLength(1);
  });

  it('maxMatches 截断结果且按段落顺序返回', () => {
    const many = [paragraph('p-1-1', 1, 'term term term'), paragraph('p-2-1', 2, 'term term')];

    expect(searchParagraphs(many, 'term')).toHaveLength(5);

    const capped = searchParagraphs(many, 'term', { maxMatches: 2 });
    expect(capped).toHaveLength(2);
    expect(capped.map((match) => match.id)).toEqual(['match-1-p-1-1-0', 'match-1-p-1-1-5']);
  });

  it('空查询、空段落集合与全空白段落返回空数组', () => {
    expect(searchParagraphs(paragraphs, '')).toEqual([]);
    expect(searchParagraphs(paragraphs, '   ')).toEqual([]);
    expect(searchParagraphs([], 'attention')).toEqual([]);
    expect(searchParagraphs([paragraph('p-1-1', 1, '   ')], 'attention')).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// extractGlossaryCandidates
// ---------------------------------------------------------------------------

describe('extractGlossaryCandidates', () => {
  it('识别缩略语并统计跨段落频次', () => {
    const paragraphs = [
      paragraph('p-1-1', 1, 'We evaluate LLM and NMT systems with BLEU and OCR pipelines.'),
      paragraph('p-2-1', 2, 'The LLM baseline is strong, and the LLM ablation confirms it.'),
    ];

    const candidates = extractGlossaryCandidates(paragraphs, []);
    const llm = candidate(candidates, 'LLM');

    expect(llm.kind).toBe('acronym');
    expect(llm.frequency).toBe(3);
    expect(llm.suggestedTarget).toBe('大语言模型');

    expect(candidate(candidates, 'NMT').suggestedTarget).toBe('神经机器翻译');
    expect(candidate(candidates, 'BLEU').suggestedTarget).toBe('BLEU 评分');
    expect(candidate(candidates, 'OCR').suggestedTarget).toBe('光学字符识别');
  });

  it('识别学术短语（含连字符变体）并给出建议译名', () => {
    const paragraphs = [
      paragraph(
        'p-1-1',
        1,
        'We apply neural machine translation with an attention mechanism. Our ablation study confirms that formula preservation matters.',
      ),
      paragraph('p-2-1', 2, 'Placeholder protection is implemented as a self attention layer over spans.'),
    ];

    const candidates = extractGlossaryCandidates(paragraphs, []);
    const terms = candidates.map((entry) => entry.sourceTerm.toLowerCase());

    expect(terms).toEqual(
      expect.arrayContaining([
        'neural machine translation',
        'machine translation',
        'attention mechanism',
        'ablation study',
        'formula preservation',
        'placeholder protection',
        'self-attention',
      ]),
    );

    expect(candidate(candidates, 'attention mechanism').suggestedTarget).toBe('注意力机制');
    expect(candidate(candidates, 'formula preservation').suggestedTarget).toBe('公式保持');
    expect(candidate(candidates, 'ablation study').kind).toBe('phrase');
  });

  it('排除停用词与引用噪音，不把普通行文当术语', () => {
    const paragraphs = [
      paragraph('p-1-1', 1, 'This is the result of the model and we are using it. See Fig. 2 and Eq. 3.'),
    ];

    const candidates = extractGlossaryCandidates(paragraphs, []);
    const terms = candidates.map((entry) => entry.sourceTerm.toLowerCase());

    for (const noise of ['the', 'this', 'and', 'fig', 'eq', 'we', 'is']) {
      expect(terms).not.toContain(noise);
    }
  });

  it('按大小写不敏感方式对已有术语表去重', () => {
    const paragraphs = [
      paragraph('p-1-1', 1, 'Neural Machine Translation improves BLEU. The ablation study is exhaustive.'),
    ];
    const existing = [
      glossaryEntry('Neural Machine Translation', '神经机器翻译'),
      glossaryEntry('BLEU', 'BLEU 评分'),
    ];

    const candidates = extractGlossaryCandidates(paragraphs, existing);
    const terms = candidates.map((entry) => entry.sourceTerm.toLowerCase());

    expect(terms).not.toContain('neural machine translation');
    expect(terms).not.toContain('bleu');
    // 未在术语表中的短语仍然会被建议
    expect(terms).toContain('ablation study');
  });

  it('连字符技术复合词作为 technical 候选，未知术语的建议译名为空串', () => {
    const paragraphs = [
      paragraph('p-1-1', 1, 'Our cross-lingual pipeline beats the end-to-end baseline.'),
    ];

    const candidates = extractGlossaryCandidates(paragraphs, []);
    const crossLingual = candidate(candidates, 'cross-lingual');

    expect(crossLingual.kind).toBe('technical');
    expect(crossLingual.suggestedTarget).toBe('');

    // 普通行文连字符词被过滤
    expect(candidates.map((entry) => entry.sourceTerm.toLowerCase())).not.toContain('end-to-end');
  });

  it('默认最多返回 15 条，maxResults 可收紧', () => {
    const acronyms = Array.from({ length: 24 }, (_, index) => `XX${String.fromCharCode(65 + index)}A`);
    const paragraphs = [paragraph('p-1-1', 1, `Terms: ${acronyms.join(' ')}.`)];

    expect(extractGlossaryCandidates(paragraphs, [])).toHaveLength(15);
    expect(extractGlossaryCandidates(paragraphs, [], 3)).toHaveLength(3);
    expect(extractGlossaryCandidates(paragraphs, [], 0)).toEqual([]);
  });

  it('sampleContext 返回命中所在的句子', () => {
    const paragraphs = [
      paragraph(
        'p-1-1',
        1,
        'Prior work is limited. We adopt the attention mechanism in every decoder layer.',
      ),
    ];

    const attention = candidate(extractGlossaryCandidates(paragraphs, []), 'attention mechanism');

    expect(attention.sampleContext).toContain('attention mechanism');
    expect(attention.sampleContext.length).toBeLessThanOrEqual(200);
  });

  it('结果确定性排序：相同输入两次调用完全一致', () => {
    const paragraphs = [
      paragraph('p-1-1', 1, 'LLM systems use attention mechanism and neural machine translation.'),
    ];

    expect(extractGlossaryCandidates(paragraphs, [])).toEqual(extractGlossaryCandidates(paragraphs, []));
  });

  it('空输入返回空数组', () => {
    expect(extractGlossaryCandidates([], [])).toEqual([]);
    expect(extractGlossaryCandidates([paragraph('p-1-1', 1, '   ')], [])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// exportAnkiCsv
// ---------------------------------------------------------------------------

describe('exportAnkiCsv', () => {
  function csvRows(csv: string): string[] {
    const body = csv.startsWith('\uFEFF') ? csv.slice(1) : csv;
    return body.split('\r\n').filter((line) => line.length > 0);
  }

  it('以 UTF-8 BOM 开头并输出固定表头', () => {
    const csv = exportAnkiCsv([], []);

    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csvRows(csv)[0]).toBe('Front,Back,Context,Tags');
    expect(csv.endsWith('\r\n')).toBe(true);
  });

  it('术语表行包含译名、备注与领域/文档标签', () => {
    const csv = exportAnkiCsv(
      [
        glossaryEntry('attention mechanism', '注意力机制', {
          domain: 'nlp',
          docId: 'doc-1',
          notes: 'Self-attention over encoder states',
        }),
      ],
      [],
    );

    const line = csvRows(csv)[1];
    expect(line).toContain('attention mechanism,注意力机制,Self-attention over encoder states');
    expect(line).toContain('glossary');
    expect(line).toContain('domain::nlp');
    expect(line).toContain('doc::doc-1');
  });

  it('按 RFC-4180 对逗号/引号/换行字段加双引号并双写内部引号', () => {
    const csv = exportAnkiCsv([glossaryEntry('a, b', 'Say "hi"', { notes: 'line1\nline2' })], []);

    const line = csvRows(csv).slice(1).join('\r\n');
    expect(line).toContain('"a, b"');
    expect(line).toContain('"Say ""hi"""');
    expect(line).toContain('"line1\nline2"');
  });

  it('把标注做成卡片并清洗标签中的空格', () => {
    const csv = exportAnkiCsv(
      [],
      [
        annotation({
          pageNumber: 4,
          color: 'green',
          selectedText: 'Formula preservation is mandatory.',
          comment: '核心论点：公式不能被改写',
          tags: ['deep learning', 'core'],
        }),
      ],
    );

    // Context 字段不含逗号/引号/换行，故按 RFC-4180 无需加引号
    expect(csvRows(csv)[1]).toBe(
      'Formula preservation is mandatory.,核心论点：公式不能被改写,p.4 · green,annotation green deep_learning core',
    );
  });

  it('仅有批注的 note 标注退化为单面卡片，空标注被跳过', () => {
    const csv = exportAnkiCsv(
      [],
      [
        annotation({ id: 'a-note', type: 'note', color: 'blue', selectedText: '', comment: '待查文献' }),
        annotation({ id: 'a-empty', selectedText: '', comment: '   ' }),
      ],
    );

    const lines = csvRows(csv);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('待查文献');
    expect(lines[1]).toContain('p.1 · blue');
  });

  it('每行字段数恒为 4（逗号字段已正确转义）', () => {
    const csv = exportAnkiCsv(
      [glossaryEntry('a, b', 'c, d', { notes: 'x, y' })],
      [annotation({ selectedText: 'p, q', comment: 'r, s' })],
    );

    const lines = csvRows(csv).slice(1);
    expect(lines).toHaveLength(2);

    for (const line of lines) {
      const fields: string[] = [];
      let current = '';
      let inQuotes = false;
      for (let i = 0; i < line.length; i += 1) {
        const char = line[i];
        if (char === '"') {
          if (inQuotes && line[i + 1] === '"') {
            current += '"';
            i += 1;
          } else {
            inQuotes = !inQuotes;
          }
          continue;
        }
        if (char === ',' && !inQuotes) {
          fields.push(current);
          current = '';
          continue;
        }
        current += char;
      }
      fields.push(current);
      expect(fields).toHaveLength(4);
    }
  });
});

// ---------------------------------------------------------------------------
// exportStudyNoteMarkdown
// ---------------------------------------------------------------------------

describe('exportStudyNoteMarkdown', () => {
  const annotations = [
    annotation({
      id: 'a-1',
      pageNumber: 5,
      color: 'pink',
      selectedText: 'Later finding on decoding speed.',
      comment: '与第 2 页结论对照',
      tags: ['speed'],
    }),
    annotation({
      id: 'a-2',
      pageNumber: 2,
      color: 'yellow',
      selectedText: 'Attention weights are inspectable.',
      comment: '',
      tags: [],
    }),
  ];

  it('渲染标题、计数元信息与按页分组的标注', () => {
    const markdown = exportStudyNoteMarkdown({
      docTitle: 'Rigorous NMT',
      annotations,
      glossary: [glossaryEntry('attention mechanism', '注意力机制', { domain: 'nlp' })],
    });

    expect(markdown.startsWith('# Rigorous NMT\n')).toBe(true);
    expect(markdown).toContain('VeritasPDF 阅读笔记 · 标注 2 条 · 术语 1 条');
    expect(markdown).toContain('## Annotations / 标注（按页）');

    // 页码升序：Page 2 在 Page 5 之前
    expect(markdown.indexOf('### Page 2')).toBeLessThan(markdown.indexOf('### Page 5'));
    expect(markdown).toContain('- **[yellow · highlight]**');
    expect(markdown).toContain('> Attention weights are inspectable.');
    expect(markdown).toContain('- **[pink · highlight]**');
    expect(markdown).toContain('- 批注：与第 2 页结论对照');
    expect(markdown).toContain('- 标签：`speed`');
  });

  it('无 digest 时不含 Paper Digest 段落；含 digest 时渲染全部小节与引用锚点', () => {
    const withoutDigest = exportStudyNoteMarkdown({
      docTitle: 'No Digest',
      annotations,
      glossary: [],
    });
    expect(withoutDigest).not.toContain('Paper Digest');

    const withDigest = exportStudyNoteMarkdown({
      docTitle: 'With Digest',
      annotations,
      glossary: [],
      digest: digest(),
    });

    expect(withDigest).toContain('## Paper Digest / 论文速读');
    expect(withDigest).toContain('How can placeholders survive translation?');
    expect(withDigest).toContain('We mask formulas and restore them afterwards.');
    expect(withDigest).toContain('### 主要贡献 / Key Contributions');
    expect(withDigest).toContain('- Placeholder protection');
    expect(withDigest).toContain('### 量化发现 / Quantitative Findings');
    expect(withDigest).toContain('- BLEU +1.8 on WMT22');
    expect(withDigest).toContain('### 局限 / Limitations');
    expect(withDigest).toContain('### 引用锚点 / Grounded Citations');
    expect(withDigest).toContain('p.3 ¶p-3-1');
    expect(withDigest).toContain('We protect formulas.');
    // 元信息行标记「含论文速读」
    expect(withDigest).toContain('含论文速读');
  });

  it('术语表渲染为 Markdown 表格并转义竖线、空值占位', () => {
    const markdown = exportStudyNoteMarkdown({
      docTitle: 'Table',
      annotations: [],
      glossary: [
        glossaryEntry('attention mechanism', '注意力机制', { domain: 'nlp', notes: 'a|b' }),
        glossaryEntry('placeholder', '占位符'),
      ],
    });

    expect(markdown).toContain('## Terminology Table / 术语表');
    expect(markdown).toContain('| Source Term | Target Term | Domain | Notes |');
    expect(markdown).toContain('| --- | --- | --- | --- |');
    expect(markdown).toContain('| attention mechanism | 注意力机制 | nlp | a\\|b |');
    expect(markdown).toContain('| placeholder | 占位符 | — | — |');
  });

  it('无标注无术语时输出占位文案而不是崩溃', () => {
    const markdown = exportStudyNoteMarkdown({ docTitle: 'Empty', annotations: [], glossary: [] });

    expect(markdown).toContain('_（暂无标注）_');
    expect(markdown).toContain('_（暂无术语）_');
    expect(markdown.endsWith('\n')).toBe(true);
  });

  it('digest 为 null 与未传入等价，且输出对相同输入确定', () => {
    const params = { docTitle: 'Deterministic', annotations, glossary: [], digest: null };

    expect(exportStudyNoteMarkdown(params)).toBe(exportStudyNoteMarkdown(params));
    expect(exportStudyNoteMarkdown({ ...params, digest: null })).not.toContain('Paper Digest');
  });
});
