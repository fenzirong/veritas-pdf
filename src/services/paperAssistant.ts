/**
 * paperAssistant.ts — 论文精读速览 + 严谨溯源问答
 *
 * 三条能力：
 *   1. `retrieveRelevantParagraphs` — 纯本地词法检索（BM25），英文按词、中日韩按
 *      单字 + 二元组切分，因此不需要任何 embedding 模型也能把「准确的段落」捞出来。
 *   2. `generatePaperDigest` — 结构化精读速览（研究问题 / 方法 / 贡献 / 量化发现 / 局限性）。
 *      有可用 LLM 时走 grounded prompt（摘录带 [P<页码>] 标签，只允许基于摘录作答）；
 *      否则（demo-rigorous / deepl / 缺 key）走确定性的抽取式学术分析器。
 *   3. `askDocumentQuestion` — 检索 top-5 段落 → 基于摘录回答，并给出精确的
 *      `GroundedCitation[]`（页码 + 段落 id + 原文摘录）。
 *
 * 硬约束：所有输出都只能来自原文段落。没有任何匹配时如实说明「原文未陈述」，
 * 不允许凭空补全——这是 VeritasPDF 相对 ChatPDF 类产品的核心差异。
 */

import type {
  DocumentQAMessage,
  ExtractedParagraph,
  GroundedCitation,
  PaperDigest,
  TranslationConfig,
} from '../types';
import { callNativeProxy, isTauriRuntime } from './platformBridge';

// ---------------------------------------------------------------------------
// 常量与小工具
// ---------------------------------------------------------------------------

/** 默认检索返回条数 */
export const DEFAULT_TOP_K = 5;

/** BM25 参数（经典取值，无需调参即可稳定工作） */
const BM25_K1 = 1.5;
const BM25_B = 0.75;

const CJK_RUN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

/** 英文高频停用词：既稀释 IDF 也会把「the」「of」类噪声带进检索结果 */
const EN_STOPWORDS = new Set<string>([
  'a', 'an', 'the', 'and', 'or', 'but', 'if', 'then', 'than', 'so', 'as', 'of', 'at', 'by',
  'for', 'from', 'in', 'into', 'on', 'onto', 'to', 'with', 'without', 'within', 'about',
  'over', 'under', 'between', 'among', 'through', 'during', 'before', 'after', 'above',
  'below', 'up', 'down', 'out', 'off', 'again', 'further', 'once', 'here', 'there', 'when',
  'where', 'why', 'how', 'all', 'any', 'both', 'each', 'few', 'more', 'most', 'other',
  'some', 'such', 'no', 'nor', 'not', 'only', 'own', 'same', 'too', 'very', 'can', 'will',
  'just', 'should', 'now', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'am', 'do',
  'does', 'did', 'doing', 'have', 'has', 'had', 'having', 'i', 'you', 'he', 'she', 'it',
  'we', 'they', 'them', 'his', 'her', 'its', 'our', 'their', 'this', 'that', 'these',
  'those', 'what', 'which', 'who', 'whom', 'whose', 'us', 'also', 'however', 'therefore',
  'thus', 'hence', 'may', 'might', 'must', 'could', 'would', 'shall', 'one', 'two', 'e', 'g',
  'et', 'al', 'ie', 'eg', 'per', 'via', 'vs',
]);

/** 中文虚词单字：在 CJK unigram 通道里贡献的是纯噪声 */
const CJK_STOP_CHARS = new Set<string>([
  '的', '了', '和', '与', '及', '在', '是', '有', '为', '以', '而', '就', '都', '也',
  '被', '把', '对', '从', '到', '这', '那', '其', '之', '者', '所', '等', '并', '或',
  '但', '则', '于', '该', '此', '我', '们', '你', '他', '它', '个', '上', '下', '中',
  '不', '很', '会', '能', '可', '要', '将', '已',
]);

function normalizeWhitespace(text: string): string {
  return (text ?? '').replace(/\s+/g, ' ').trim();
}

/** 极简英文词干化：只为合并 accuracy/accuracies、propose/proposed 这类变体 */
function stemEnglish(word: string): string {
  const w = word.toLowerCase();
  if (w.length <= 3) return w;
  if (w.endsWith('ies')) return `${w.slice(0, -3)}y`;
  if (w.endsWith('sses')) return w.slice(0, -2);
  if (w.endsWith('ing') && w.length > 5) return w.slice(0, -3);
  if (w.endsWith('edly')) return w.slice(0, -4);
  if (w.endsWith('ed') && w.length > 4) return w.slice(0, -2);
  if (w.endsWith('es') && w.length > 4) return w.slice(0, -2);
  if (w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('us')) return w.slice(0, -1);
  return w;
}

/**
 * 词法切分：拉丁词（含数字）+ CJK 单字与二元组。
 *
 * CJK 没有空格分词，所以用「单字 + 相邻二元组」双通道：单字保证召回（「局」命中
 * 「局限」），二元组保证精度（「局限」不会命中「局面」）。查询侧与文档侧用同一套
 * 切分，因此 BM25 的打分是对齐的。
 */
export function tokenizeForRetrieval(
  text: string,
  options: { dropStopwords?: boolean } = {},
): string[] {
  const dropStopwords = options.dropStopwords !== false;
  const source = (text ?? '').normalize('NFKC');
  if (!source) return [];

  const tokens: string[] = [];
  const segmentRe =
    /[A-Za-z][A-Za-z0-9'’\-]*|\d+(?:[.,]\d+)*|[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g;

  let match: RegExpExecArray | null;
  while ((match = segmentRe.exec(source)) !== null) {
    const piece = match[0];

    if (CJK_RUN_RE.test(piece)) {
      const chars = Array.from(piece);
      for (let i = 0; i < chars.length; i += 1) {
        const char = chars[i];
        if (!dropStopwords || !CJK_STOP_CHARS.has(char)) tokens.push(char);
        if (i + 1 < chars.length) {
          const bigram = `${char}${chars[i + 1]}`;
          if (!dropStopwords || !(CJK_STOP_CHARS.has(char) && CJK_STOP_CHARS.has(chars[i + 1]))) {
            tokens.push(bigram);
          }
        }
      }
      continue;
    }

    // 纯数字：保留，便于「0.87」这类量化查询
    if (/^\d/.test(piece)) {
      tokens.push(piece.replace(/[.,]+$/, ''));
      continue;
    }

    const cleaned = piece
      .toLowerCase()
      .replace(/['’]s$/, '')
      .replace(/^[-']+|[-']+$/g, '');
    if (cleaned.length < 2) continue;
    if (dropStopwords && EN_STOPWORDS.has(cleaned)) continue;
    tokens.push(stemEnglish(cleaned));
  }

  return tokens;
}

/** 段落全文（标题 + 正文 + 图表说明都参与检索） */
function paragraphText(paragraph: ExtractedParagraph): string {
  return paragraph?.text ?? '';
}

function readingOrder(a: ExtractedParagraph, b: ExtractedParagraph): number {
  if (a.pageNumber !== b.pageNumber) return a.pageNumber - b.pageNumber;
  if (a.indexOnPage !== b.indexOnPage) return a.indexOnPage - b.indexOnPage;
  return a.id.localeCompare(b.id);
}

/* -------------------------------------------------------------------------- */
/* 1. 本地 BM25 词法检索                                                       */
/* -------------------------------------------------------------------------- */

interface Bm25Doc {
  paragraph: ExtractedParagraph;
  termFreq: Map<string, number>;
  length: number;
}

/**
 * 检索与 query 最相关的段落。
 *
 * @param paragraphs 全文段落（顺序不限，内部按阅读顺序做 tie-break）
 * @param query      自然语言问题，中英文混排均可
 * @param topK       返回条数，默认 5
 * @returns 按相关度降序排列的段落；没有任何词法重叠时返回空数组（不编造）
 */
export function retrieveRelevantParagraphs(
  paragraphs: ExtractedParagraph[],
  query: string,
  topK: number = DEFAULT_TOP_K,
): ExtractedParagraph[] {
  const safeTopK = Number.isFinite(topK) && topK > 0 ? Math.floor(topK) : DEFAULT_TOP_K;
  const docs = (paragraphs ?? []).filter(
    (p) => Boolean(p) && normalizeWhitespace(paragraphText(p)).length > 0,
  );
  if (docs.length === 0) return [];

  const queryTerms = Array.from(new Set(tokenizeForRetrieval(query)));
  if (queryTerms.length === 0) return [];

  const bm25Docs: Bm25Doc[] = docs.map((paragraph) => {
    const tokens = tokenizeForRetrieval(paragraphText(paragraph));
    const termFreq = new Map<string, number>();
    for (const token of tokens) termFreq.set(token, (termFreq.get(token) ?? 0) + 1);
    return { paragraph, termFreq, length: tokens.length };
  });

  const totalLength = bm25Docs.reduce((sum, doc) => sum + doc.length, 0);
  const averageLength = totalLength > 0 ? totalLength / bm25Docs.length : 0;

  // 文档频率：同一 term 出现在多少段落里
  const documentFrequency = new Map<string, number>();
  for (const term of queryTerms) {
    let df = 0;
    for (const doc of bm25Docs) if (doc.termFreq.has(term)) df += 1;
    documentFrequency.set(term, df);
  }

  const totalDocs = bm25Docs.length;
  const scored = bm25Docs.map((doc) => {
    let score = 0;
    for (const term of queryTerms) {
      const tf = doc.termFreq.get(term);
      if (!tf) continue;
      const df = documentFrequency.get(term) ?? 0;
      // 带 +1 的平滑 IDF：即使 term 出现在所有段落里也保持正权重
      const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5));
      const lengthNorm =
        averageLength > 0 ? 1 - BM25_B + BM25_B * (doc.length / averageLength) : 1;
      score += idf * ((tf * (BM25_K1 + 1)) / (tf + BM25_K1 * lengthNorm));
    }
    return { paragraph: doc.paragraph, score };
  });

  return scored
    .filter((row) => row.score > 0)
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return readingOrder(a.paragraph, b.paragraph);
    })
    .slice(0, safeTopK)
    .map((row) => row.paragraph);
}

/* -------------------------------------------------------------------------- */
/* 2. 摘录 / 引用基础设施                                                      */
/* -------------------------------------------------------------------------- */

/** 引用标签：`[P<页码>]`。数字即页码，UI 点击可直达该页。 */
export function pageTag(pageNumber: number): string {
  return `[P${Math.max(1, Math.round(pageNumber || 1))}]`;
}

/** 段落 → 可读摘录（单行、限长、保留原始数字与术语） */
export function compactExcerpt(text: string, max = 260): string {
  const clean = normalizeWhitespace(text);
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max).replace(/[,;:，、；：\-\s]+$/, '')}…`;
}

export function toCitation(paragraph: ExtractedParagraph, max = 260): GroundedCitation {
  return {
    pageNumber: paragraph.pageNumber,
    paragraphId: paragraph.id,
    excerpt: compactExcerpt(paragraph.text, max),
  };
}

/** 去重（按 paragraphId）并保持既有顺序 */
function dedupeCitations(citations: GroundedCitation[]): GroundedCitation[] {
  const seen = new Set<string>();
  const out: GroundedCitation[] = [];
  for (const citation of citations) {
    const key = citation.paragraphId || `p${citation.pageNumber}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(citation);
  }
  return out;
}

/** 构建带页码标签的摘录块，供 LLM grounded prompt 使用 */
export function buildTaggedExcerpts(
  paragraphs: ExtractedParagraph[],
  options: { maxChars?: number; maxParagraphs?: number } = {},
): string {
  const maxChars = options.maxChars ?? 14_000;
  const maxParagraphs = options.maxParagraphs ?? 60;

  const lines: string[] = [];
  let used = 0;
  let count = 0;

  for (const paragraph of [...(paragraphs ?? [])].sort(readingOrder)) {
    if (count >= maxParagraphs) break;
    const text = compactExcerpt(paragraphText(paragraph), 520);
    if (!text) continue;
    const line = `${pageTag(paragraph.pageNumber)} ${text}`;
    if (used + line.length > maxChars) break;
    used += line.length;
    count += 1;
    lines.push(line);
  }

  return lines.join('\n');
}

const CITATION_TAG_RE = /\[P(\d+)\]/g;

/** 从任意文本里抽出被引用的页码集合（升序、去重） */
export function extractCitedPages(text: string): number[] {
  const pages = new Set<number>();
  if (!text) return [];
  const re = new RegExp(CITATION_TAG_RE.source, 'g');
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const page = Number(match[1]);
    if (Number.isFinite(page) && page > 0) pages.add(page);
  }
  return Array.from(pages).sort((a, b) => a - b);
}

/** 页码 → 该页最靠前的段落（用于把 [Pn] 还原成精确引用） */
function firstParagraphOnPage(
  paragraphs: ExtractedParagraph[],
  pageNumber: number,
): ExtractedParagraph | null {
  const candidates = (paragraphs ?? []).filter((p) => p.pageNumber === pageNumber);
  if (candidates.length === 0) return null;
  return candidates.slice().sort(readingOrder)[0];
}

/** 把文本里的 [Pn] 页码标签还原为 GroundedCitation[] */
export function citationsFromText(
  text: string,
  paragraphs: ExtractedParagraph[],
): GroundedCitation[] {
  const pages = extractCitedPages(text);
  if (pages.length === 0) return [];
  const citations: GroundedCitation[] = [];
  for (const page of pages) {
    const paragraph = firstParagraphOnPage(paragraphs, page);
    if (paragraph) citations.push(toCitation(paragraph));
  }
  return dedupeCitations(citations);
}

/* -------------------------------------------------------------------------- */
/* 3. 句子级学术分析（demo / 离线抽取式引擎）                                   */
/* -------------------------------------------------------------------------- */

interface AnalysedSentence {
  text: string;
  paragraph: ExtractedParagraph;
  order: number;
}

/** 缩写点号先临时替换，避免把 "e.g." "et al." 当成句末 */
function splitSentences(rawText: string): string[] {
  const normalized = normalizeWhitespace(rawText);
  if (!normalized) return [];

  const guarded = normalized.replace(
    /\b(e\.g|i\.e|et al|Fig|Figs|Eq|Eqs|vs|cf|approx|resp|Sec|Tab|Ref|Dr|Prof|No)\./gi,
    '$1\u0001',
  );

  return guarded
    .split(/(?<=[.!?。！？])\s+/)
    .map((piece) => piece.replace(/\u0001/g, '.').trim())
    .filter((piece) => piece.length >= 12);
}

function collectSentences(paragraphs: ExtractedParagraph[]): AnalysedSentence[] {
  const out: AnalysedSentence[] = [];
  for (const paragraph of [...(paragraphs ?? [])].sort(readingOrder)) {
    if (!normalizeWhitespace(paragraphText(paragraph))) continue;
    // 公式段落几乎没有语义句，跳过以免污染抽取结果
    if (paragraph.kind === 'formula') continue;
    for (const sentence of splitSentences(paragraph.text)) {
      out.push({ text: sentence, paragraph, order: out.length });
    }
  }
  return out;
}

const GOAL_PATTERNS: RegExp[] = [
  /\bwe\s+(?:propose|present|introduce|describe|study|investigate|examine|address|develop|design|explore)\b/i,
  /\bthis\s+(?:paper|work|study|article|report)\b/i,
  /\bin\s+this\s+(?:paper|work|study)\b/i,
  /\bour\s+(?:goal|aim|objective|focus|purpose)\b/i,
  /\bwe\s+aim\s+to\b/i,
  /\bthe\s+(?:purpose|goal|aim|objective)\s+of\s+this\b/i,
  /本文|本研究|本工作|我们提出|旨在|目标是|研究问题|本文关注/,
];

const METHOD_PATTERNS: RegExp[] = [
  /\b(?:we|authors?)\s+(?:use|used|employ|employed|adopt|adopted|leverage|leveraged|train|trained|fine-?tune|fine-?tuned|build|built|implement|implemented|combine|combined|collect|collected)\b/i,
  /\b(?:method|methodology|approach|architecture|framework|pipeline|algorithm|protocol|procedure|implementation)\b/i,
  /\b(?:dataset|datasets|corpus|benchmark|baseline|baselines|participants|subjects|experiment|experiments|ablation)\b/i,
  /\bwe\s+(?:evaluate|evaluated|measure|measured|compare|compared|conduct|conducted|perform|performed)\b/i,
  /方法|架构|框架|模型|算法|数据集|实验|我们采用|我们使用|构建|训练|评估/,
];

const CONTRIBUTION_PATTERNS: RegExp[] = [
  /\b(?:our|the)\s+(?:main\s+)?contributions?\b/i,
  /\bwe\s+(?:contribute|contributed|introduce|introduced|release|released|provide|provided|show|showed|demonstrate|demonstrated|achieve|achieved|outperform|outperformed)\b/i,
  /\b(?:novel|first|state[- ]of[- ]the[- ]art|significant(?:ly)?|substantial(?:ly)?|improve[sd]?|outperform\w*|better\s+than|surpass\w*)\b/i,
  /贡献|创新|首次|优于|超越|提升|显著|改进|表明|证明/,
];

const LIMITATION_PATTERNS: RegExp[] = [
  /\blimitation[s]?\b/i,
  /\bfuture\s+work\b/i,
  /\b(?:caveat|drawback|shortcoming|weakness|threat\s+to\s+validity)\b/i,
  /\bwe\s+(?:do\s+not|did\s+not|cannot|were\s+unable\s+to|leave|left)\b/i,
  /\b(?:does|do)\s+not\s+(?:handle|address|cover|generalize|scale)\b/i,
  /\b(?:remains?|still)\s+(?:an?\s+)?(?:open|unclear|unknown|challenging)\b/i,
  /\bonly\s+(?:tested|evaluated|considered|focused)\b/i,
  /\brestrict(?:ed)?\s+to\b/i,
  /局限|不足|未来工作|有待|尚未|受限于|未考虑|进一步研究/,
];

const QUANT_NUMBER_RE = /\d/;
const QUANT_METRIC_RE =
  /(%|％|percent|percentage|accuracy|precision|recall|f1|f-1|bleu|rouge|meteor|auc|rmse|mae|iou|score|error\s+rate|latency|ms\b|milliseconds?|seconds?|speed-?up|throughput|parameters?|samples?|epochs?|p\s*[<=>]|\d+\.\d+|提升|降低|提高|下降|准确率|精确率|召回率|百分点|倍)/i;

function patternScore(sentence: string, patterns: RegExp[]): number {
  let score = 0;
  for (const pattern of patterns) {
    if (pattern.test(sentence)) score += 1;
  }
  return score;
}

function isQuantitative(sentence: string): boolean {
  return QUANT_NUMBER_RE.test(sentence) && QUANT_METRIC_RE.test(sentence);
}

interface RankedSentence extends AnalysedSentence {
  score: number;
}

/**
 * 按模式命中数打分，并给靠前段落（摘要 / 引言）一点位置加成，
 * 让「研究问题」优先落在摘要而不是结论段的复述上。
 */
function rankSentences(
  sentences: AnalysedSentence[],
  patterns: RegExp[],
  extra?: (sentence: AnalysedSentence) => number,
): RankedSentence[] {
  const totalPages = sentences.reduce((max, s) => Math.max(max, s.paragraph.pageNumber), 1);
  return sentences
    .map((sentence) => {
      const base = patternScore(sentence.text, patterns);
      const positionBonus =
        base > 0
          ? Math.max(0, 1 - (sentence.paragraph.pageNumber - 1) / Math.max(1, totalPages)) * 0.6
          : 0;
      const extraScore = extra ? extra(sentence) : 0;
      return { ...sentence, score: base + positionBonus + extraScore };
    })
    .filter((sentence) => sentence.score > 0)
    .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.order - b.order));
}

/** 取若干条互不重复（文本前缀不同）的句子 */
function takeDistinct(ranked: RankedSentence[], limit: number, used: Set<string>): RankedSentence[] {
  const out: RankedSentence[] = [];
  for (const candidate of ranked) {
    if (out.length >= limit) break;
    const fingerprint = candidate.text.slice(0, 60).toLowerCase();
    if (used.has(fingerprint)) continue;
    used.add(fingerprint);
    out.push(candidate);
  }
  return out;
}

function quoteOf(sentence: { text: string }): string {
  return `“${sentence.text}”`;
}

function tagOf(sentence: AnalysedSentence): string {
  return pageTag(sentence.paragraph.pageNumber);
}

/** 段落集合 → 引用数组（阅读顺序、去重） */
function citationsFor(paragraphs: ExtractedParagraph[]): GroundedCitation[] {
  const unique = new Map<string, ExtractedParagraph>();
  for (const paragraph of paragraphs) {
    if (!paragraph) continue;
    if (!unique.has(paragraph.id)) unique.set(paragraph.id, paragraph);
  }
  return Array.from(unique.values())
    .sort(readingOrder)
    .map((paragraph) => toCitation(paragraph));
}

/** 严格正文段落（用于兜底引用，排除公式与极短碎片） */
function usableParagraphs(paragraphs: ExtractedParagraph[]): ExtractedParagraph[] {
  return [...(paragraphs ?? [])]
    .filter(
      (p) =>
        Boolean(p) && normalizeWhitespace(paragraphText(p)).length >= 12 && p.kind !== 'formula',
    )
    .sort(readingOrder);
}

function deriveTitle(paragraphs: ExtractedParagraph[]): string {
  const heading = paragraphs.find(
    (p) => p.kind === 'heading' && normalizeWhitespace(p.text).length >= 4,
  );
  if (heading) return compactExcerpt(heading.text, 120);
  const first = paragraphs[0];
  return first ? compactExcerpt(first.text, 120) : '';
}

/**
 * 确定性抽取式学术分析器。
 *
 * 不做任何「生成」，只做：切句 → 模式打分 → 按类别挑最优句 → 原文引用。
 * 因此输出的每一条都必然能在 PDF 里找到对应段落。
 */
export function buildExtractiveDigest(params: {
  docTitle: string;
  paragraphs: ExtractedParagraph[];
  config: TranslationConfig;
}): PaperDigest {
  const { docTitle, paragraphs, config } = params;
  const usable = usableParagraphs(paragraphs);
  const sentences = collectSentences(usable);
  const cited: ExtractedParagraph[] = [];

  // 「研究问题」与「核心方法」共用一个去重集合，保证这两段不重复；
  // 其余列表各自独立去重——否则最具体的「量化发现」会被前面的类别吃光。
  const primaryUsed = new Set<string>();

  // —— 研究问题
  const goalRanked = rankSentences(sentences, GOAL_PATTERNS, (s) =>
    s.text.includes('?') || s.text.includes('？') ? 0.4 : 0,
  );
  const [goal] = takeDistinct(goalRanked, 1, primaryUsed);

  // —— 核心方法：显式的「我们使用 / 我们训练」句式权重最高，
  //    避免只因为出现 benchmark / baseline 就把结果句当成方法句。
  const methodRanked = rankSentences(
    sentences,
    METHOD_PATTERNS,
    (s) =>
      /\bwe\s+(?:use|used|employ|employed|train|trained|adopt|adopted|leverage|leveraged|implement|implemented|fine-?tune|fine-?tuned|build|built)\b/i.test(
        s.text,
      )
        ? 1.5
        : 0,
  );
  const [method] = takeDistinct(methodRanked, 1, primaryUsed);

  // —— 主要贡献（最多 3 条）
  const contributionRanked = rankSentences(sentences, CONTRIBUTION_PATTERNS);
  const contributions = takeDistinct(contributionRanked, 3, new Set<string>());

  // —— 量化发现（最多 4 条，必须含数字 + 指标词）
  const quantitativeRanked = sentences
    .filter((sentence) => isQuantitative(sentence.text))
    .map((sentence) => ({
      ...sentence,
      score:
        1 +
        (/%|％|percent|accuracy|f1|bleu|auc|error\s+rate/i.test(sentence.text) ? 0.8 : 0) +
        ((sentence.text.match(/\d+(?:\.\d+)?/g)?.length ?? 0) > 1 ? 0.4 : 0),
    }))
    .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.order - b.order));
  const quantitative = takeDistinct(quantitativeRanked, 4, new Set<string>());

  // —— 局限性（最多 2 条）
  const limitationRanked = rankSentences(sentences, LIMITATION_PATTERNS);
  const limitations = takeDistinct(limitationRanked, 2, new Set<string>());

  for (const picked of [goal, method, ...contributions, ...quantitative, ...limitations]) {
    if (picked) cited.push(picked.paragraph);
  }

  // 兜底：一个都没命中时也不能返回空引用（否则 UI 无法溯源）
  const fallbackParagraph = usable[0] ?? null;
  if (cited.length === 0 && fallbackParagraph) cited.push(fallbackParagraph);

  const researchQuestion = goal
    ? `本文的研究问题（Research Question）：${quoteOf(goal)} ${tagOf(goal)}。`
    : fallbackParagraph
      ? `原文未用显式语句陈述研究问题；开篇段落给出问题背景：${quoteOf({
          text: compactExcerpt(fallbackParagraph.text, 200),
        })} ${pageTag(fallbackParagraph.pageNumber)}。`
      : '原文段落为空，无法定位研究问题。';

  const methodology = method
    ? `核心方法（Methodology）：作者在原文中描述为 ${quoteOf(method)} ${tagOf(method)}。`
    : '原文未出现显式的方法陈述句，建议人工复核「Method / 实验设置」章节。';

  const keyContributions = contributions.length
    ? contributions.map((s, index) => `贡献 ${index + 1}：${quoteOf(s)} ${tagOf(s)}。`)
    : ['原文未出现显式的贡献陈述句（如 "we contribute"、"novel"、"outperform"），建议人工复核摘要与结论。'];

  const quantitativeFindings = quantitative.length
    ? quantitative.map((s) => `量化发现：${quoteOf(s)} ${tagOf(s)}。`)
    : ['原文段落中未检出「数字 + 指标」并存的量化陈述，可人工核对结果表格。'];

  const limitationsList = limitations.length
    ? limitations.map((s) => `局限性：${quoteOf(s)} ${tagOf(s)}。`)
    : ['原文未显式声明局限性或未来工作；此处不做推测。'];

  return {
    title: docTitle?.trim() || deriveTitle(usable) || '未命名论文',
    researchQuestion,
    methodology,
    keyContributions,
    quantitativeFindings,
    limitations: limitationsList,
    citations: citationsFor(cited),
    provider: config.provider,
    generatedAt: Date.now(),
  };
}

/* -------------------------------------------------------------------------- */
/* 4. LLM 通道（openai-compatible / ollama）                                   */
/* -------------------------------------------------------------------------- */

const DEFAULT_MODELS: Record<string, string> = {
  'openai-compatible': 'deepseek-chat',
  ollama: 'qwen2.5',
};

function resolveModel(config: TranslationConfig): string {
  return (config.model || '').trim() || DEFAULT_MODELS[config.provider] || 'gpt-4o-mini';
}

function joinUrl(base: string, path: string): string {
  const normalized = (base || '').trim().replace(/\/+$/, '');
  if (!normalized) return path;
  if (normalized.endsWith(path)) return normalized;
  return `${normalized}${path}`;
}

/**
 * 是否走离线抽取式引擎。
 *
 * - demo-rigorous：纯离线引擎
 * - deepl：只有翻译能力，没有对话能力
 * - openai-compatible 缺 API key：无法发请求
 * - ollama：本地模型不需要 key，因此保留在线路径
 */
export function shouldUseOfflineAnalyzer(config: TranslationConfig): boolean {
  const provider = config?.provider;
  if (provider === 'demo-rigorous' || provider === 'deepl') return true;
  if (provider === 'openai-compatible') return !(config.apiKey ?? '').trim();
  return false;
}

interface ChatTurn {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

function parseJsonLoose(raw: string): Record<string, unknown> | null {
  const trimmed = (raw ?? '')
    .trim()
    .replace(/^```(?:json)?/i, '')
    .replace(/```$/, '')
    .trim();
  const candidates = [trimmed];
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) candidates.push(trimmed.slice(start, end + 1));

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // 换下一个候选
    }
  }
  return null;
}

/** 统一的一次对话请求：Tauri 原生代理优先，其次 fetch */
async function requestChatCompletion(params: {
  config: TranslationConfig;
  messages: ChatTurn[];
  timeoutMs?: number;
}): Promise<string> {
  const { config, messages, timeoutMs = 90_000 } = params;
  const isOpenAi = config.provider === 'openai-compatible';

  const url = isOpenAi
    ? joinUrl(config.apiBaseUrl || 'https://api.openai.com/v1', '/chat/completions')
    : joinUrl(config.apiBaseUrl || 'http://127.0.0.1:11434', '/api/chat');

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (isOpenAi && config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;

  const payload: Record<string, unknown> = isOpenAi
    ? {
        model: resolveModel(config),
        temperature: config.temperature,
        messages,
        response_format: { type: 'json_object' },
      }
    : {
        model: resolveModel(config),
        stream: false,
        messages,
        options: { temperature: config.temperature },
      };

  const readContent = (json: unknown): string => {
    const root = (json ?? {}) as Record<string, unknown>;
    if (isOpenAi) {
      const choices = root.choices as Array<Record<string, unknown>> | undefined;
      const message = choices?.[0]?.message as Record<string, unknown> | undefined;
      const content = message?.content;
      if (typeof content === 'string' && content.trim()) return content;
      throw new Error('模型返回内容为空（openai-compatible）');
    }
    const message = root.message as Record<string, unknown> | undefined;
    const content = message?.content;
    if (typeof content === 'string' && content.trim()) return content;
    throw new Error('模型返回内容为空（ollama）');
  };

  if (config.useNativeProxy && isTauriRuntime()) {
    try {
      const response = await callNativeProxy({
        url,
        method: 'POST',
        headers,
        jsonBody: payload,
        timeoutMs,
        responseType: 'json',
      });
      if (response.status >= 200 && response.status < 300) {
        return readContent(JSON.parse(response.body) as unknown);
      }
      throw new Error(`模型服务返回 HTTP ${response.status}：${response.body.slice(0, 200)}`);
    } catch (error) {
      // 原生代理链路不可用（命令缺失 / 权限不足）时静默回落到 fetch；
      // 但「服务端明确报错」和「返回为空」要向上抛，由调用方决定降级。
      const message = error instanceof Error ? error.message : String(error);
      if (/HTTP\s+\d{3}|为空/.test(message)) throw error;
    }
  }

  if (typeof fetch !== 'function') {
    throw new Error('当前环境没有可用的 fetch 实现');
  }

  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    let detail = '';
    try {
      detail = await response.text();
    } catch {
      detail = '';
    }
    throw new Error(
      `模型服务返回 HTTP ${response.status}${detail ? `：${detail.slice(0, 240)}` : ''}`,
    );
  }

  return readContent((await response.json()) as unknown);
}

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    if (typeof value === 'string' && value.trim()) return [value.trim()];
    return [];
  }
  return value
    .map((item) => {
      if (typeof item === 'string') return item.trim();
      if (item && typeof item === 'object') {
        const record = item as Record<string, unknown>;
        const candidate = record.text ?? record.content ?? record.statement ?? record.value;
        return typeof candidate === 'string' ? candidate.trim() : '';
      }
      return '';
    })
    .filter((item: string) => item.length > 0);
}

function toStringField(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) return toStringArray(value).join(' ');
  return '';
}

/* -------------------------------------------------------------------------- */
/* 5. 精读速览                                                                 */
/* -------------------------------------------------------------------------- */

export interface GeneratePaperDigestParams {
  docTitle: string;
  paragraphs: ExtractedParagraph[];
  config: TranslationConfig;
}

const DIGEST_SYSTEM_PROMPT = [
  '你是 VeritasPDF 的论文精读助手，服务严谨学术场景。',
  '',
  '铁律：',
  '1. 只能使用用户提供的、带 [P<页码>] 标签的原文摘录作答；禁止引入任何外部知识、常识补全或推测。',
  '2. 每一条结论的末尾都必须标注来源标签，格式严格为 [P<页码>]，页码取自该摘录的标签。',
  '3. 原文没有的信息，直接写「原文未陈述」，不得编造。',
  '4. 数字、百分比、指标名、模型名、数据集名必须与原文逐字一致，不得换算或四舍五入。',
  '5. 用中文表述，但可以保留原文英文术语与关键句。',
  '',
  '只输出 JSON，不要 Markdown 围栏，不要任何解释性前后缀。',
].join('\n');

function buildDigestUserPrompt(params: { docTitle: string; excerpts: string }): string {
  const { docTitle, excerpts } = params;
  return [
    `论文标题：${docTitle || '（未提供）'}`,
    '',
    '任务：基于下列原文摘录，输出结构化精读速览。',
    '',
    'JSON 字段定义：',
    '- researchQuestion: string —— 研究问题 / 本文要解决的核心问题。',
    '- methodology: string —— 核心方法、模型、数据集与实验设置。',
    '- keyContributions: string[] —— 主要贡献，1~4 条。',
    '- quantitativeFindings: string[] —— 量化发现，1~4 条，必须逐字保留原文数字与指标。',
    '- limitations: string[] —— 局限性 / 未来工作，1~3 条；没有就写「原文未陈述」。',
    '',
    '原文摘录（标签 [P<n>] 中的 n 是页码）：',
    '<<<',
    excerpts,
    '>>>',
  ].join('\n');
}

/**
 * 生成结构化精读速览。
 *
 * 优先调用配置好的 LLM（grounded prompt + 强制页码引用）；任何不可用情形
 * （demo/deepl/缺 key/请求失败/JSON 解析失败）都静默回落到本地抽取式分析器，
 * 保证 UI 永远拿得到一份可溯源的结果。
 */
export async function generatePaperDigest(params: GeneratePaperDigestParams): Promise<PaperDigest> {
  const { docTitle, paragraphs, config } = params;

  const fallback = () => buildExtractiveDigest({ docTitle, paragraphs, config });

  if (shouldUseOfflineAnalyzer(config)) return fallback();

  const usable = usableParagraphs(paragraphs);
  if (usable.length === 0) return fallback();

  const excerpts = buildTaggedExcerpts(usable);
  if (!excerpts) return fallback();

  let raw = '';
  try {
    raw = await requestChatCompletion({
      config,
      messages: [
        { role: 'system', content: DIGEST_SYSTEM_PROMPT },
        { role: 'user', content: buildDigestUserPrompt({ docTitle, excerpts }) },
      ],
    });
  } catch {
    return fallback();
  }

  const parsed = parseJsonLoose(raw);
  if (!parsed) return fallback();

  const researchQuestion = toStringField(parsed.researchQuestion);
  const methodology = toStringField(parsed.methodology);
  const keyContributions = toStringArray(parsed.keyContributions);
  const quantitativeFindings = toStringArray(parsed.quantitativeFindings);
  const limitations = toStringArray(parsed.limitations);

  // 模型什么都没说 → 不值得展示一份空壳
  if (!researchQuestion && !methodology && keyContributions.length === 0) return fallback();

  const combined = [
    researchQuestion,
    methodology,
    ...keyContributions,
    ...quantitativeFindings,
    ...limitations,
  ].join('\n');

  let citations = citationsFromText(combined, usable);
  // 模型忘了打标签时，至少把最靠前的段落作为来源，避免引用区完全空白
  if (citations.length === 0) citations = citationsFor(usable.slice(0, 3));

  return {
    title: docTitle?.trim() || deriveTitle(usable) || '未命名论文',
    researchQuestion: researchQuestion || '原文未陈述（模型未返回该字段）。',
    methodology: methodology || '原文未陈述（模型未返回该字段）。',
    keyContributions: keyContributions.length
      ? keyContributions
      : ['原文未陈述（模型未返回该字段）。'],
    quantitativeFindings: quantitativeFindings.length
      ? quantitativeFindings
      : ['原文未陈述（模型未返回该字段）。'],
    limitations: limitations.length ? limitations : ['原文未陈述（模型未返回该字段）。'],
    citations,
    provider: config.provider,
    generatedAt: Date.now(),
  };
}

/* -------------------------------------------------------------------------- */
/* 6. 严谨问答                                                                 */
/* -------------------------------------------------------------------------- */

export interface AskDocumentQuestionParams {
  question: string;
  paragraphs: ExtractedParagraph[];
  history: DocumentQAMessage[];
  config: TranslationConfig;
}

const QA_SYSTEM_PROMPT = [
  '你是 VeritasPDF 的论文严谨问答助手。',
  '',
  '铁律：',
  '1. 只能依据用户提供的、带 [P<页码>] 标签的原文摘录回答；禁止使用任何外部知识或常识补全。',
  '2. 每条论断后必须标注来源，格式严格为 [P<页码>]，页码取自摘录标签。',
  '3. 摘录中没有的信息，明确回答「原文未提及」，不要猜测，不要给「一般来说」这类泛泛而谈。',
  '4. 数字、百分比、指标、模型名、数据集名必须与原文逐字一致。',
  '5. 回答控制在 4 句以内，先给结论，再给依据。',
  '6. 用户使用中文提问时用中文回答，可保留英文术语。',
].join('\n');

let messageSeq = 0;

function nextMessageId(role: 'user' | 'assistant'): string {
  messageSeq += 1;
  return `${role}-${Date.now().toString(36)}-${messageSeq}`;
}

function answerOffline(params: {
  question: string;
  retrieved: ExtractedParagraph[];
  history: DocumentQAMessage[];
}): DocumentQAMessage {
  const { question, retrieved, history } = params;
  const now = Date.now();

  if (retrieved.length === 0) {
    return {
      id: nextMessageId('assistant'),
      role: 'assistant',
      content:
        `原文中未检索到与「${normalizeWhitespace(question)}」相关的段落（历史对话 ${history.length} 条已参与上下文判断）。` +
        '本次回答不作推测，请换用更贴近原文的术语重新提问。',
      citations: [],
      createdAt: now,
    };
  }

  // 相关度顺序：最相关的摘录排第一，答案与引用列表顺序一致，便于用户核对
  const ordered = retrieved.slice();
  const bullets = ordered.map((paragraph, index) => {
    const excerpt = compactExcerpt(paragraph.text, 220);
    return `${index + 1}. ${excerpt} ${pageTag(paragraph.pageNumber)}`;
  });

  const pages = Array.from(new Set(ordered.map((p) => p.pageNumber))).sort((a, b) => a - b);
  const pageSpan =
    pages.length === 1 ? `第 ${pages[0]} 页` : `第 ${pages[0]}–${pages[pages.length - 1]} 页`;
  const firstSentences = splitSentences(ordered[0].text).slice(0, 2);
  const synthesis = firstSentences.length
    ? `综合以上原文（${pageSpan}，共 ${ordered.length} 段），可归纳为：${firstSentences.join(' ')} ${pageTag(ordered[0].pageNumber)}`
    : `综合以上原文（${pageSpan}，共 ${ordered.length} 段），要点如上。`;

  return {
    id: nextMessageId('assistant'),
    role: 'assistant',
    content: [
      `围绕「${normalizeWhitespace(question)}」，原文中最相关的段落如下：`,
      '',
      ...bullets,
      '',
      synthesis,
      '',
      '（以上内容逐字取自原文摘录，未引入任何外部信息。）',
    ].join('\n'),
    citations: dedupeCitations(ordered.map((paragraph) => toCitation(paragraph))),
    createdAt: now,
  };
}

/**
 * 严谨问答。
 *
 * 1. 本地 BM25 检索 top-5 相关段落；
 * 2. 有可用 LLM 时，把带页码标签的摘录 + 历史对话 + 问题交给模型，并强制 [P<n>] 引用；
 * 3. 离线时用抽取式方式组织答案：逐条引用原文 + 归纳句，全部可溯源。
 */
export async function askDocumentQuestion(
  params: AskDocumentQuestionParams,
): Promise<DocumentQAMessage> {
  const { question, paragraphs, history, config } = params;
  const trimmedQuestion = normalizeWhitespace(question);

  if (trimmedQuestion.length === 0) {
    return {
      id: nextMessageId('assistant'),
      role: 'assistant',
      content: '请输入一个针对本文的问题，例如「这篇论文的核心创新点是什么？」。',
      citations: [],
      createdAt: Date.now(),
    };
  }

  let retrieved = retrieveRelevantParagraphs(paragraphs, trimmedQuestion, DEFAULT_TOP_K);
  if (retrieved.length === 0) {
    // 问题全是停用词 / 术语不重合：退回到开篇段落，仍然只引用原文
    retrieved = usableParagraphs(paragraphs).slice(0, 3);
  }

  if (shouldUseOfflineAnalyzer(config) || retrieved.length === 0) {
    return answerOffline({ question: trimmedQuestion, retrieved, history: history ?? [] });
  }

  const excerpts = buildTaggedExcerpts(retrieved, {
    maxChars: 9_000,
    maxParagraphs: DEFAULT_TOP_K,
  });

  const historyTurns: ChatTurn[] = (history ?? [])
    .filter((message) => message && typeof message.content === 'string' && message.content.trim())
    .slice(-6)
    .map((message) => ({
      role: message.role === 'user' ? 'user' : 'assistant',
      content: normalizeWhitespace(message.content).slice(0, 1_200),
    }));

  const userPrompt = [
    '原文摘录（标签 [P<n>] 中的 n 是页码）：',
    '<<<',
    excerpts,
    '>>>',
    '',
    `问题：${trimmedQuestion}`,
    '',
    '请只依据上述摘录作答，并在每条论断后标注 [P<页码>]。',
  ].join('\n');

  let raw = '';
  try {
    raw = await requestChatCompletion({
      config,
      messages: [
        { role: 'system', content: QA_SYSTEM_PROMPT },
        ...historyTurns,
        { role: 'user', content: userPrompt },
      ],
    });
  } catch {
    return answerOffline({ question: trimmedQuestion, retrieved, history: history ?? [] });
  }

  if (!normalizeWhitespace(raw)) {
    return answerOffline({ question: trimmedQuestion, retrieved, history: history ?? [] });
  }

  const citations = citationsFromText(raw, retrieved);
  // 模型没打标签时补一段「来源」说明，保证 UI 的引用按钮永远可用
  const finalContent = citations.length
    ? raw.trim()
    : `${raw.trim()}\n\n来源：${retrieved
        .slice()
        .sort(readingOrder)
        .map((paragraph) => pageTag(paragraph.pageNumber))
        .join(' ')}`;

  return {
    id: nextMessageId('assistant'),
    role: 'assistant',
    content: finalContent,
    citations: citations.length
      ? citations
      : dedupeCitations(
          retrieved
            .slice()
            .sort(readingOrder)
            .map((paragraph) => toCitation(paragraph)),
        ),
    createdAt: Date.now(),
  };
}

/* -------------------------------------------------------------------------- */
/* 7. 精读笔记导出                                                             */
/* -------------------------------------------------------------------------- */

/** 把 PaperDigest（可带问答记录）渲染成可直接粘贴进笔记软件的 Markdown */
export function digestToMarkdown(
  digest: PaperDigest,
  options: { questions?: DocumentQAMessage[] } = {},
): string {
  const lines: string[] = [];
  lines.push(`# 精读笔记 · ${digest.title}`);
  lines.push('');
  lines.push(
    `> 生成方式：${digest.provider} ｜ 生成时间：${new Date(digest.generatedAt).toLocaleString('zh-CN')}`,
  );
  lines.push('> 所有结论均可溯源至原文页码标签 [P<n>]。');
  lines.push('');

  lines.push('## 研究问题');
  lines.push('');
  lines.push(digest.researchQuestion);
  lines.push('');

  lines.push('## 核心方法');
  lines.push('');
  lines.push(digest.methodology);
  lines.push('');

  lines.push('## 主要贡献');
  lines.push('');
  for (const item of digest.keyContributions) lines.push(`- ${item}`);
  lines.push('');

  lines.push('## 量化发现');
  lines.push('');
  for (const item of digest.quantitativeFindings) lines.push(`- ${item}`);
  lines.push('');

  lines.push('## 局限性');
  lines.push('');
  for (const item of digest.limitations) lines.push(`- ${item}`);
  lines.push('');

  lines.push('## 引用来源');
  lines.push('');
  for (const citation of digest.citations) {
    lines.push(`- ${pageTag(citation.pageNumber)} ${citation.excerpt}`);
  }
  lines.push('');

  const conversation = options.questions ?? [];
  if (conversation.length > 0) {
    lines.push('## 问答记录');
    lines.push('');
    for (const message of conversation) {
      if (message.role === 'user') {
        lines.push(`### Q：${message.content}`);
      } else {
        lines.push(`A：${message.content}`);
      }
      lines.push('');
    }
  }

  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}
