/**
 * crownServices.test.ts — 学术引用引擎 + 思维导图引擎的单元测试
 *
 * 覆盖：
 *   - extractPaperMetadata：标题 / 作者 / 年份 / DOI / arXiv / venue / 参考文献，含全部兜底分支
 *   - formatCitation：bibtex / gbt7714 / apa / ieee 四种样式（期刊 + 会议 + 无作者）
 *   - buildMindMapTree：page / color / tag 三种分组 + 术语表分支 + 稳定性
 *   - exportMindMapToMermaid：语法骨架、ASCII id、label 转义、缩进
 *   - exportMindMapToSvg：独立 svg、尺寸、曲线、颜色、XML 转义、节点计数
 */

import { describe, expect, it } from 'vitest';
import type {
  ExtractedPaperMetadata,
  ExtractedParagraph,
  GlossaryEntry,
  MindMapNode,
  ParagraphKind,
  PdfAnnotation,
} from '../types';
import { extractPaperMetadata, formatCitation } from './citationService';
import {
  buildMindMapTree,
  COLOR_LABELS,
  COLOR_ORDER,
  escapeMermaidLabel,
  exportMindMapToMermaid,
  exportMindMapToSvg,
  MINDMAP_COLOR_HEX,
} from './mindMapService';

/* -------------------------------------------------------------------------- */
/* fixtures                                                                     */
/* -------------------------------------------------------------------------- */

const FIXED_TS = 1_700_000_000_000;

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
    bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.02 },
  };
}

function annotation(overrides: Partial<PdfAnnotation> = {}): PdfAnnotation {
  return {
    id: 'ann-1',
    docId: 'doc-1',
    pageNumber: 1,
    type: 'highlight',
    color: 'yellow',
    rects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.02 }],
    selectedText: '',
    comment: '',
    tags: [],
    createdAt: FIXED_TS,
    updatedAt: FIXED_TS,
    ...overrides,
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
    createdAt: FIXED_TS,
    ...overrides,
  };
}

/** 参考文献段落（页 3） */
function page3Refs(): ExtractedParagraph[] {
  return [
    paragraph('p8', 3, '[1] Smith J. Paper A[J]. Journal of Things, 2020. DOI: 10.1000/a.', 'body', 1),
    paragraph('p9', 3, '[2] Doe J. Paper B[C]. Proceedings of DocEng, 2021.', 'body', 2),
  ];
}

/** 一篇「期刊论文」的典型版面：标题 → 作者 → 机构 → 期刊 → 年份/DOI → 正文 → 参考文献 */
function journalPaperParagraphs(): ExtractedParagraph[] {
  const [ref1, ref2] = page3Refs();
  return [
    paragraph('p1', 1, 'VeritasPDF: A Rigorous PDF Reader with Bilingual Translation', 'heading', 0),
    paragraph('p2', 1, 'John Smith, Jane Doe', 'body', 1),
    paragraph('p3', 1, 'Department of Computer Science, Example University', 'body', 2),
    paragraph('p4', 1, 'Journal of Document Engineering', 'body', 3),
    paragraph('p5', 1, 'Published in 2023. DOI: 10.1145/3571234.3575678', 'body', 4),
    paragraph('p6', 1, 'We present a reader that preserves formula placeholders.', 'body', 5),
    paragraph('p7', 3, 'References', 'heading', 0),
    ref1,
    ref2,
  ];
}

/* -------------------------------------------------------------------------- */
/* extractPaperMetadata                                                         */
/* -------------------------------------------------------------------------- */

describe('extractPaperMetadata', () => {
  it('抽取标题、作者、年份、DOI、venue 与参考文献', () => {
    const meta = extractPaperMetadata('fallback-name.pdf', journalPaperParagraphs());

    expect(meta.title).toBe('VeritasPDF: A Rigorous PDF Reader with Bilingual Translation');
    expect(meta.authors).toEqual(['John Smith', 'Jane Doe']);
    expect(meta.year).toBe('2023');
    expect(meta.doi).toBe('10.1145/3571234.3575678');
    expect(meta.venue).toBe('Journal of Document Engineering');
    expect(meta.references).toHaveLength(2);
    expect(meta.references[0]).toContain('Paper A');
    expect(meta.references[1]).toContain('Paper B');
    expect(meta.arxivId).toBeUndefined();
  });

  it('标题优先取最早 heading，并按页码/页内顺序而非输入顺序', () => {
    const shuffled = [
      paragraph('p2', 2, 'Second Heading', 'heading', 0),
      paragraph('p1', 1, 'First Heading', 'heading', 0),
    ];
    expect(extractPaperMetadata('doc.pdf', shuffled).title).toBe('First Heading');
  });

  it('没有 heading 时退回 docTitle，docTitle 也为空时退回 Untitled Document', () => {
    expect(extractPaperMetadata('my-paper.pdf', [paragraph('p1', 1, 'plain body')]).title).toBe(
      'my-paper.pdf',
    );
    expect(extractPaperMetadata('', [paragraph('p1', 1, 'plain body')]).title).toBe(
      'Untitled Document',
    );
  });

  it('作者为空时兜底为 Unknown Author', () => {
    const meta = extractPaperMetadata('x.pdf', [
      paragraph('p1', 1, 'A Study of Things', 'heading', 0),
      paragraph('p2', 1, 'Department of Physics, Some University', 'body', 1),
      paragraph('p3', 1, 'We propose a new method for measuring things in the lab.', 'body', 2),
    ]);
    expect(meta.authors).toEqual(['Unknown Author']);
  });

  it('吸收多行作者并跳过机构行', () => {
    const meta = extractPaperMetadata('x.pdf', [
      paragraph('p1', 1, 'Title Here', 'heading', 0),
      paragraph('p2', 1, 'John Smith, Jane Doe', 'body', 1),
      paragraph('p3', 1, 'Ludwig van der Berg and Alan Turing', 'body', 2),
      paragraph('p4', 1, 'MIT CSAIL', 'body', 3),
    ]);
    expect(meta.authors).toEqual(['John Smith', 'Jane Doe', 'Ludwig van der Berg', 'Alan Turing']);
  });

  it('识别 arXiv 编号（含版本号）并在无 venue 时以 arXiv preprint 兜底', () => {
    const meta = extractPaperMetadata('x.pdf', [
      paragraph('p1', 1, 'Deep Residual Learning for Reading', 'heading', 0),
      paragraph('p2', 1, 'Kaiming He, Xiangyu Zhang', 'body', 1),
      paragraph('p3', 1, 'arXiv:2101.00042v2', 'body', 2),
    ]);
    expect(meta.arxivId).toBe('arXiv:2101.00042v2');
    expect(meta.venue).toBe('arXiv preprint');
  });

  it('识别会议 venue 并保留 Proceedings 原名', () => {
    const meta = extractPaperMetadata('x.pdf', [
      paragraph('p1', 1, 'Streaming Annotation at Scale', 'heading', 0),
      paragraph('p2', 1, 'Proceedings of the 2023 ACM Conference on Document Engineering', 'body', 1),
      paragraph('p3', 1, 'Received 2023, accepted for publication.', 'body', 2),
    ]);
    expect(meta.venue).toBe('Proceedings of the 2023 ACM Conference on Document Engineering');
    expect(meta.year).toBe('2023');
  });

  it('DOI 末尾的标点与不配对右括号被清理', () => {
    const meta = extractPaperMetadata('x.pdf', [
      paragraph('p1', 1, 'See https://doi.org/10.1000/xyz123).', 'body', 0),
    ]);
    expect(meta.doi).toBe('10.1000/xyz123');
  });

  it('没有年份线索时回退到当前年份', () => {
    const meta = extractPaperMetadata('x.pdf', [
      paragraph('p1', 1, 'No date at all here.', 'body', 0),
    ]);
    expect(meta.year).toBe(String(new Date().getFullYear()));
  });

  it('优先取带 published/DOI 线索行里的年份', () => {
    const meta = extractPaperMetadata('x.pdf', [
      paragraph('p1', 1, 'A Very Old Survey from 1998', 'body', 0),
      paragraph('p2', 1, 'Published 2021 by the Society.', 'body', 1),
    ]);
    expect(meta.year).toBe('2021');
  });

  it('参考文献：支持 [n] 编号、行式编号与无章节兜底', () => {
    const bracketed = extractPaperMetadata('x.pdf', [
      paragraph('p1', 3, 'References', 'heading', 0),
      paragraph('p2', 3, '[1] Alpha work. 2020. [2] Beta work. 2021. [3] Gamma work. 2022.', 'body', 1),
    ]);
    expect(bracketed.references).toEqual([
      'Alpha work. 2020.',
      'Beta work. 2021.',
      'Gamma work. 2022.',
    ]);

    const numbered = extractPaperMetadata('x.pdf', [
      paragraph('p1', 3, 'REFERENCES', 'heading', 0),
      paragraph('p2', 3, '1. Alpha work. Journal A, 2020.', 'body', 1),
      paragraph('p3', 3, '2. Beta work. Journal B, 2021.', 'body', 2),
    ]);
    expect(numbered.references).toEqual([
      'Alpha work. Journal A, 2020.',
      'Beta work. Journal B, 2021.',
    ]);

    const noHeading = extractPaperMetadata('x.pdf', [
      paragraph('p1', 4, '[1] Loose citation line about something. 2019.', 'body', 0),
    ]);
    expect(noHeading.references).toEqual(['Loose citation line about something. 2019.']);
  });

  it('对空输入与脏输入保持稳定，不抛错', () => {
    const empty = extractPaperMetadata('empty.pdf', []);
    expect(empty.authors).toEqual(['Unknown Author']);
    expect(empty.references).toEqual([]);
    expect(empty.doi).toBeUndefined();

    const dirty = extractPaperMetadata('dirty.pdf', [
      null as unknown as ExtractedParagraph,
      paragraph('p1', 1, '   ', 'body', 0),
      paragraph('p2', 1, 'Still a title', 'heading', 1),
    ]);
    expect(dirty.title).toBe('Still a title');
  });
});

/* -------------------------------------------------------------------------- */
/* formatCitation                                                               */
/* -------------------------------------------------------------------------- */

const journalMeta: ExtractedPaperMetadata = {
  title: 'A Rigorous PDF Reader',
  authors: ['John Smith', 'Jane Doe'],
  year: '2023',
  doi: '10.1145/3571234.3575678',
  venue: 'Journal of Document Engineering',
  references: [],
};

const conferenceMeta: ExtractedPaperMetadata = {
  title: 'Streaming Annotation at Scale',
  authors: ['John Smith'],
  year: '2023',
  venue: 'Proceedings of the 2023 ACM Conference on Document Engineering',
  references: [],
};

const unknownMeta: ExtractedPaperMetadata = {
  title: 'An Orphaned Paper',
  authors: ['Unknown Author'],
  year: '2024',
  references: [],
};

describe('formatCitation — bibtex', () => {
  it('生成 @article + 规范 citekey + 完整字段', () => {
    const out = formatCitation(journalMeta, 'bibtex');
    expect(out.startsWith('@article{smith2023,')).toBe(true);
    expect(out).toContain('title = {A Rigorous PDF Reader}');
    expect(out).toContain('author = {Smith, John and Doe, Jane}');
    expect(out).toContain('year = {2023}');
    expect(out).toContain('journal = {Journal of Document Engineering}');
    expect(out).toContain('doi = {10.1145/3571234.3575678}');
    expect(out.trimEnd().endsWith('}')).toBe(true);
    expect(out).not.toContain('undefined');
  });

  it('会议 venue 生成 @inproceedings + booktitle', () => {
    const out = formatCitation(conferenceMeta, 'bibtex');
    expect(out.startsWith('@inproceedings{smith2023,')).toBe(true);
    expect(out).toContain(
      'booktitle = {Proceedings of the 2023 ACM Conference on Document Engineering}',
    );
    expect(out).not.toContain('journal =');
  });

  it('arXiv 论文写 eprint / archivePrefix', () => {
    const out = formatCitation(
      { ...journalMeta, doi: undefined, venue: undefined, arxivId: 'arXiv:2101.00042v2' },
      'bibtex',
    );
    expect(out).toContain('eprint = {2101.00042v2}');
    expect(out).toContain('archivePrefix = {arXiv}');
    expect(out).toContain('journal = {arXiv preprint}');
  });

  it('转义 BibTeX 特殊字符', () => {
    const out = formatCitation({ ...journalMeta, title: 'Cost & Benefit of 100% _Recall_' }, 'bibtex');
    expect(out).toContain('title = {Cost \\& Benefit of 100\\% \\_Recall\\_}');
  });

  it('未知作者使用 unknown 前缀 citekey', () => {
    expect(formatCitation(unknownMeta, 'bibtex').startsWith('@article{unknown2024,')).toBe(true);
  });
});

describe('formatCitation — gbt7714', () => {
  it('输出 GB/T 7714-2015 期刊格式', () => {
    expect(formatCitation(journalMeta, 'gbt7714')).toBe(
      'SMITH J, DOE J. A Rigorous PDF Reader[J]. Journal of Document Engineering, 2023. DOI: 10.1145/3571234.3575678.',
    );
  });

  it('会议文献用 [C] 标识', () => {
    expect(formatCitation(conferenceMeta, 'gbt7714')).toBe(
      'SMITH J. Streaming Annotation at Scale[C]. Proceedings of the 2023 ACM Conference on Document Engineering, 2023.',
    );
  });

  it('超过 3 位作者时追加 et al', () => {
    const out = formatCitation(
      { ...journalMeta, authors: ['John Smith', 'Jane Doe', 'Alan Turing', 'Grace Hopper'] },
      'gbt7714',
    );
    expect(out.startsWith('SMITH J, DOE J, TURING A, et al.')).toBe(true);
  });

  it('中文作者保留原名且未知作者写佚名', () => {
    const cjk = formatCitation({ ...journalMeta, authors: ['张三', '李四'] }, 'gbt7714');
    expect(cjk.startsWith('张三, 李四.')).toBe(true);
    expect(
      formatCitation(unknownMeta, 'gbt7714').startsWith('佚名. An Orphaned Paper[J]. 2024.'),
    ).toBe(true);
  });
});

describe('formatCitation — apa', () => {
  it('输出 APA 7th 格式（含 DOI 链接）', () => {
    expect(formatCitation(journalMeta, 'apa')).toBe(
      'Smith, J., & Doe, J. (2023). A Rigorous PDF Reader. Journal of Document Engineering. https://doi.org/10.1145/3571234.3575678',
    );
  });

  it('三位以上作者使用逗号 + & 收尾', () => {
    const out = formatCitation(
      { ...journalMeta, authors: ['John Smith', 'Jane Doe', 'Alan Turing'] },
      'apa',
    );
    expect(out.startsWith('Smith, J., Doe, J., & Turing, A. (2023).')).toBe(true);
  });

  it('没有 DOI 时 arXiv 链接兜底，未知作者写 Anonymous', () => {
    const arxiv = formatCitation(
      { ...journalMeta, doi: undefined, venue: undefined, arxivId: 'arXiv:2101.00042' },
      'apa',
    );
    expect(arxiv).toContain('https://arxiv.org/abs/2101.00042');
    expect(formatCitation(unknownMeta, 'apa').startsWith('Anonymous (2024).')).toBe(true);
  });
});

describe('formatCitation — ieee', () => {
  it('输出 IEEE 格式', () => {
    expect(formatCitation(journalMeta, 'ieee')).toBe(
      'J. Smith and J. Doe, "A Rigorous PDF Reader," Journal of Document Engineering, 2023, doi: 10.1145/3571234.3575678.',
    );
  });

  it('多位作者按 IEEE 习惯用 ", and" 收尾', () => {
    const out = formatCitation(
      { ...journalMeta, authors: ['John Smith', 'Jane Doe', 'Alan Turing'] },
      'ieee',
    );
    expect(out.startsWith('J. Smith, J. Doe, and A. Turing, "A Rigorous PDF Reader,"')).toBe(true);
  });

  it('无 DOI 时使用 arXiv 号，未知作者写 Anonymous', () => {
    const out = formatCitation(
      { ...journalMeta, doi: undefined, venue: undefined, arxivId: 'arXiv:2101.00042' },
      'ieee',
    );
    expect(out).toContain(', arXiv:2101.00042.');
    expect(formatCitation(unknownMeta, 'ieee').startsWith('Anonymous, "An Orphaned Paper,"')).toBe(
      true,
    );
  });
});

/* -------------------------------------------------------------------------- */
/* buildMindMapTree                                                             */
/* -------------------------------------------------------------------------- */

function mindMapAnnotations(): PdfAnnotation[] {
  return [
    annotation({
      id: 'a1',
      pageNumber: 1,
      color: 'yellow',
      selectedText: 'normalized page-space annotations',
      comment: 'Zotero 风格坐标，便于跨分辨率渲染',
      tags: ['layout'],
    }),
    annotation({
      id: 'a2',
      pageNumber: 1,
      color: 'green',
      selectedText: 'glossary-locked translation',
      comment: '',
      tags: ['translation', 'glossary'],
    }),
    annotation({
      id: 'a3',
      pageNumber: 2,
      color: 'yellow',
      selectedText: '',
      comment: '需要复习的公式推导',
      tags: [],
    }),
    annotation({
      id: 'a4',
      pageNumber: 3,
      color: 'blue',
      selectedText: 'formula placeholder protection',
      comment: 'placeholder {v0} 必须原样保留',
      tags: ['translation'],
    }),
  ];
}

const DOC_TITLE = 'VeritasPDF 标注总览';

describe('buildMindMapTree — page 分组', () => {
  it('根节点 + 按页码升序的分组 + 标注叶子', () => {
    const root = buildMindMapTree({
      docTitle: DOC_TITLE,
      annotations: mindMapAnnotations(),
      glossary: [],
      groupBy: 'page',
    });

    expect(root.kind).toBe('root');
    expect(root.label).toBe(DOC_TITLE);
    expect(root.id).toBe('root');
    expect(root.children.map((child) => child.label)).toEqual(['第 1 页', '第 2 页', '第 3 页']);
    expect(root.children.map((child) => child.kind)).toEqual(['group', 'group', 'group']);
    expect(root.children.map((child) => child.children.length)).toEqual([2, 1, 1]);

    const firstLeaf = root.children[0].children[0];
    expect(firstLeaf.kind).toBe('annotation');
    expect(firstLeaf.pageNumber).toBe(1);
    expect(firstLeaf.color).toBe('yellow');
    expect(firstLeaf.detail).toBe('Zotero 风格坐标，便于跨分辨率渲染');
    expect(firstLeaf.label).toBe('normalized page-space annotations');
  });

  it('叶子无原文时退化：先用批注，再用页码', () => {
    const root = buildMindMapTree({
      docTitle: DOC_TITLE,
      annotations: [
        annotation({ id: 'c1', pageNumber: 2, comment: '只有批注' }),
        annotation({ id: 'c2', pageNumber: 5, selectedText: '  ', comment: '   ' }),
      ],
      glossary: [],
      groupBy: 'page',
    });
    expect(root.children[0].children[0].label).toBe('只有批注');
    expect(root.children[1].children[0].label).toBe('第 5 页标注');
  });

  it('超长原文被截断且不超过 80 字符', () => {
    const longText = 'x'.repeat(200);
    const root = buildMindMapTree({
      docTitle: DOC_TITLE,
      annotations: [annotation({ id: 'long', selectedText: longText })],
      glossary: [],
      groupBy: 'page',
    });
    const label = root.children[0].children[0].label;
    expect(label.length).toBeLessThanOrEqual(80);
    expect(label.endsWith('…')).toBe(true);
  });
});

describe('buildMindMapTree — color 分组', () => {
  it('按固定颜色顺序分组并带计数', () => {
    const root = buildMindMapTree({
      docTitle: DOC_TITLE,
      annotations: mindMapAnnotations(),
      glossary: [],
      groupBy: 'color',
    });

    expect(root.children.map((child) => child.label)).toEqual([
      `${COLOR_LABELS.yellow} (2)`,
      `${COLOR_LABELS.green} (1)`,
      `${COLOR_LABELS.blue} (1)`,
    ]);
    expect(root.children.map((child) => child.children.length)).toEqual([2, 1, 1]);
    expect(COLOR_ORDER).toEqual(['yellow', 'green', 'blue', 'pink', 'purple']);
  });

  it('空标注时只有根节点', () => {
    const root = buildMindMapTree({
      docTitle: DOC_TITLE,
      annotations: [],
      glossary: [],
      groupBy: 'color',
    });
    expect(root.children).toEqual([]);
    expect(root.detail).toContain('0 条标注');
  });
});

describe('buildMindMapTree — tag 分组', () => {
  it('多标签标注出现在每个标签分支，未打标签归入未分类', () => {
    const root = buildMindMapTree({
      docTitle: DOC_TITLE,
      annotations: mindMapAnnotations(),
      glossary: [],
      groupBy: 'tag',
    });

    expect(root.children.map((child) => child.label)).toEqual([
      'glossary',
      'layout',
      'translation',
      '未分类',
    ]);
    expect(root.children.map((child) => child.children.length)).toEqual([1, 1, 2, 1]);
    // 同一条标注 a2 同时属于 glossary 与 translation
    expect(root.children[0].children[0].label).toBe('glossary-locked translation');
    expect(root.children[2].children.map((leaf) => leaf.label)).toEqual([
      'glossary-locked translation',
      'formula placeholder protection',
    ]);
  });

  it('叶子 id 在同一分支内唯一（多标签重复引用不冲突）', () => {
    const root = buildMindMapTree({
      docTitle: DOC_TITLE,
      annotations: mindMapAnnotations(),
      glossary: [],
      groupBy: 'tag',
    });
    for (const group of root.children) {
      const ids = group.children.map((leaf) => leaf.id);
      expect(new Set(ids).size).toBe(ids.length);
    }
  });
});

describe('buildMindMapTree — 术语表分支', () => {
  it('glossary 非空时追加 kind=term 的术语表分支', () => {
    const root = buildMindMapTree({
      docTitle: DOC_TITLE,
      annotations: mindMapAnnotations(),
      glossary: [
        glossaryEntry('标注', 'annotation', { domain: 'HCI' }),
        glossaryEntry('术语表', 'glossary'),
      ],
      groupBy: 'page',
    });

    const branch = root.children[root.children.length - 1];
    expect(branch.label).toBe('术语表');
    expect(branch.kind).toBe('term');
    expect(branch.children).toHaveLength(2);
    expect(branch.children[0].kind).toBe('term');
    expect(branch.children[0].label).toBe('标注');
    expect(branch.children[0].detail).toBe('annotation · HCI');
    expect(branch.children[1].detail).toBe('glossary');
  });

  it('glossary 为空时不出现术语表分支', () => {
    const root = buildMindMapTree({
      docTitle: DOC_TITLE,
      annotations: mindMapAnnotations(),
      glossary: [],
      groupBy: 'page',
    });
    expect(root.children.some((child) => child.label === '术语表')).toBe(false);
  });
});

describe('buildMindMapTree — 稳定性', () => {
  it('相同输入两次构建结果完全一致，且不与输入数组共享可变结构', () => {
    const annotations = mindMapAnnotations();
    const first = buildMindMapTree({
      docTitle: DOC_TITLE,
      annotations,
      glossary: [glossaryEntry('标注', 'annotation')],
      groupBy: 'page',
    });
    const second = buildMindMapTree({
      docTitle: DOC_TITLE,
      annotations: mindMapAnnotations(),
      glossary: [glossaryEntry('标注', 'annotation')],
      groupBy: 'page',
    });
    expect(first).toEqual(second);

    // 修改输入不应影响已构建的树
    annotations[0].selectedText = 'MUTATED';
    expect(first.children[0].children[0].label).toBe('normalized page-space annotations');
  });

  it('docTitle 为空时使用未命名文档', () => {
    const root = buildMindMapTree({
      docTitle: '   ',
      annotations: [],
      glossary: [],
      groupBy: 'page',
    });
    expect(root.label).toBe('未命名文档');
  });
});

/* -------------------------------------------------------------------------- */
/* exportMindMapToMermaid                                                       */
/* -------------------------------------------------------------------------- */

function sampleTree(): MindMapNode {
  return {
    id: 'root',
    label: 'Paper [Draft] & "Notes"',
    kind: 'root',
    children: [
      {
        id: 'group-0',
        label: '第 1 页',
        kind: 'group',
        children: [
          {
            id: 'ann-0-0',
            label: 'a (b) {c} #d',
            detail: '批注',
            kind: 'annotation',
            pageNumber: 1,
            color: 'yellow',
            children: [],
          },
        ],
      },
    ],
  };
}

describe('escapeMermaidLabel', () => {
  it('把破坏语法的字符转成 Mermaid 实体', () => {
    expect(escapeMermaidLabel('a "b" [c] {d} (e) <f> #g')).toBe(
      'a #quot;b#quot; #91;c#93; #123;d#125; #40;e#41; #lt;f#gt; #35;g',
    );
  });

  it('折叠空白，空 label 退化为 untitled', () => {
    expect(escapeMermaidLabel('  a \n  b  ')).toBe('a b');
    expect(escapeMermaidLabel('')).toBe('untitled');
  });
});

describe('exportMindMapToMermaid', () => {
  it('输出合法 mindmap 骨架、ASCII id 与逐层缩进', () => {
    const out = exportMindMapToMermaid(sampleTree());
    const lines = out.trimEnd().split('\n');

    expect(lines[0]).toBe('mindmap');
    expect(lines[1]).toBe('  root["Paper #91;Draft#93; & #quot;Notes#quot;"]');
    expect(lines[2]).toBe('    n0["第 1 页"]');
    expect(lines[3]).toBe('      n1["a #40;b#41; #123;c#125; #35;d"]');
    expect(out.endsWith('\n')).toBe(true);
  });

  it('id 唯一且只含 ASCII 字母数字', () => {
    const root = buildMindMapTree({
      docTitle: DOC_TITLE,
      annotations: mindMapAnnotations(),
      glossary: [glossaryEntry('标注', 'annotation')],
      groupBy: 'tag',
    });
    const out = exportMindMapToMermaid(root);
    const ids = out
      .split('\n')
      .slice(1)
      .map((line) => line.trim().match(/^([A-Za-z0-9]+)\["/))
      .filter((match): match is RegExpMatchArray => match !== null)
      .map((match) => match[1]);

    expect(ids.length).toBeGreaterThan(0);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every((id) => /^[A-Za-z][A-Za-z0-9]*$/.test(id))).toBe(true);
  });

  it('单节点树也能正常导出', () => {
    const out = exportMindMapToMermaid({
      id: 'root',
      label: 'Solo',
      kind: 'root',
      children: [],
    });
    expect(out).toBe('mindmap\n  root["Solo"]\n');
  });
});

/* -------------------------------------------------------------------------- */
/* exportMindMapToSvg                                                           */
/* -------------------------------------------------------------------------- */

describe('exportMindMapToSvg', () => {
  it('输出带命名空间的独立 SVG，宽高与 viewBox 一致', () => {
    const svg = exportMindMapToSvg(sampleTree());
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
    expect(svg.trimEnd().endsWith('</svg>')).toBe(true);

    const width = Number(svg.match(/width="(\d+)"/)?.[1]);
    const height = Number(svg.match(/height="(\d+)"/)?.[1]);
    expect(width).toBeGreaterThan(0);
    expect(height).toBeGreaterThan(0);
    expect(svg).toContain(`viewBox="0 0 ${width} ${height}"`);
    expect(svg).not.toContain('NaN');
    expect(svg).not.toContain('undefined');
  });

  it('每条父子关系一条三次贝塞尔曲线', () => {
    const root = buildMindMapTree({
      docTitle: DOC_TITLE,
      annotations: mindMapAnnotations(),
      glossary: [glossaryEntry('标注', 'annotation')],
      groupBy: 'page',
    });
    const svg = exportMindMapToSvg(root);

    const nodeCount = (svg.match(/<text /g) ?? []).length;
    // page 分组：1 根 + 3 分组 + 4 标注 + 1 术语分支 + 1 术语 = 10 个节点
    expect(nodeCount).toBe(10);

    const paths = svg.match(/<path d="M [\d.]+ [\d.]+ C /g) ?? [];
    expect(paths.length).toBe(nodeCount - 1);
    expect(svg).toContain('<rect x="0" y="0"');
  });

  it('按标注颜色着色，并保留左侧色条', () => {
    const svg = exportMindMapToSvg(sampleTree());
    expect(svg).toContain(MINDMAP_COLOR_HEX.yellow);
    expect(svg).toMatch(/fill-opacity="0\.18"/);
    expect(svg).toMatch(/<rect [^>]*width="4"/);
  });

  it('XML 特殊字符被转义，label 中的标签不会破坏结构', () => {
    const svg = exportMindMapToSvg({
      id: 'root',
      label: 'A & B <script> "x"',
      kind: 'root',
      children: [],
    });
    expect(svg).toContain('A &amp; B &lt;script&gt; &quot;x&quot;');
    expect(svg).not.toContain('<script>');
  });

  it('超长 label 在节点内被像素预算截断', () => {
    const svg = exportMindMapToSvg({
      id: 'root',
      label: 'Root',
      kind: 'root',
      children: [
        {
          id: 'g',
          label: 'G',
          kind: 'group',
          children: [
            {
              id: 'a',
              label:
                '这是一段非常长的中文标注内容用来验证 SVG 文本截断逻辑是否真的生效并且不会溢出节点边界',
              kind: 'annotation',
              pageNumber: 1,
              color: 'green',
              children: [],
            },
          ],
        },
      ],
    });
    expect(svg).toContain('…');
  });

  it('只有根节点时没有连线但仍然合法', () => {
    const svg = exportMindMapToSvg({
      id: 'root',
      label: 'Solo',
      kind: 'root',
      children: [],
    });
    expect(svg).toContain('<text ');
    expect(svg).not.toContain('<path');
  });
});
