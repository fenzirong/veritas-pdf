/**
 * termExtractor.ts — 学术术语候选抽取（术语表冷启动）
 *
 * 目标：用户打开一篇英文学术论文时，应立刻看到「值得记进术语表」的词，
 * 而不是面对空白术语面板逐条手敲。这里做四件事：
 *
 *   1. 缩略语识别：`LLM` / `NMT` / `BLEU` / `RLHF` / `OCR` / `QA` 等 2–8 位大写串。
 *   2. 学术短语识别：内置英文学术短语词库（`neural machine translation`、
 *      `attention mechanism`、`ablation study`、`formula preservation` …），
 *      容忍空格/连字符变体（`self-attention` 与 `self attention` 同等命中）。
 *   3. 连字符科学复合词（`cross-lingual`、`byte-pair`）。
 *   4. 重复出现的首字母大写技术名词短语（`Transformer architecture`）。
 *
 * 过滤：英文停用词、句首功能词、罗马数字与引用缩写（`et al.`、`Fig.` 之类），
 * 以及 `existingGlossary` 中已有的术语（大小写不敏感）。
 *
 * 排序：技术信号基础分 + 出现频次 + 词库命中加成；同分时按频次、再按字典序，
 * 保证同一篇文档反复调用得到完全相同的候选列表（可测试、可缓存）。
 *
 * `suggestedTarget` 来自内置英中术语词库；词库未覆盖时返回空字符串，
 * 让用户在 UI 里干净地手填，而不是塞进一条机器乱猜的译文。
 */

import type { ExtractedParagraph, ExtractedTermCandidate, GlossaryEntry } from '../types';

type CandidateKind = ExtractedTermCandidate['kind'];

/** 候选最大长度，避免把整句当术语 */
const MAX_TERM_LENGTH = 64;
/** sampleContext 截断长度 */
const MAX_CONTEXT_LENGTH = 160;

/**
 * 内置英中学术术语词库（小写英文 → 中文建议译名）。
 * 覆盖 NLP / ML / 通用科研写作三个高频面；未收录的术语返回空建议。
 */
const TERM_LEXICON: Record<string, string> = {
  // —— 缩略语 ——
  llm: '大语言模型',
  llms: '大语言模型',
  nmt: '神经机器翻译',
  smt: '统计机器翻译',
  mt: '机器翻译',
  bleu: 'BLEU 评分',
  rouge: 'ROUGE 评分',
  meteor: 'METEOR 评分',
  ter: '翻译编辑率',
  rlhf: '基于人类反馈的强化学习',
  ocr: '光学字符识别',
  qa: '问答',
  nlp: '自然语言处理',
  nlg: '自然语言生成',
  nlu: '自然语言理解',
  ner: '命名实体识别',
  pos: '词性标注',
  cnn: '卷积神经网络',
  rnn: '循环神经网络',
  lstm: '长短期记忆网络',
  gru: '门控循环单元',
  gpt: '生成式预训练变换器',
  bert: '双向编码器表示',
  rag: '检索增强生成',
  ml: '机器学习',
  dl: '深度学习',
  rl: '强化学习',
  sgd: '随机梯度下降',
  adam: 'Adam 优化器',
  api: '应用程序接口',
  gpu: '图形处理器',
  cpu: '中央处理器',
  tts: '语音合成',
  asr: '语音识别',
  ir: '信息检索',
  hci: '人机交互',
  wer: '词错率',
  oov: '未登录词',
  bpe: '字节对编码',
  mlm: '掩码语言建模',
  sota: '当前最优',
  f1: 'F1 值',
  acl: '国际计算语言学协会',

  // —— 学术短语 ——
  'neural machine translation': '神经机器翻译',
  'statistical machine translation': '统计机器翻译',
  'machine translation': '机器翻译',
  'attention mechanism': '注意力机制',
  'self-attention': '自注意力',
  'cross-attention': '交叉注意力',
  'multi-head attention': '多头注意力',
  'formula preservation': '公式保持',
  'placeholder protection': '占位符保护',
  'ablation study': '消融实验',
  'ablation experiments': '消融实验',
  'large language model': '大语言模型',
  'language model': '语言模型',
  'training data': '训练数据',
  'training set': '训练集',
  'test set': '测试集',
  'validation set': '验证集',
  'development set': '开发集',
  'baseline model': '基线模型',
  'research question': '研究问题',
  'literature review': '文献综述',
  'state-of-the-art': '当前最优',
  'fine-tuning': '微调',
  'pre-training': '预训练',
  'zero-shot': '零样本',
  'few-shot': '少样本',
  'low-resource languages': '低资源语言',
  'low-resource language': '低资源语言',
  'domain adaptation': '领域自适应',
  'data augmentation': '数据增强',
  'named entity recognition': '命名实体识别',
  'part-of-speech tagging': '词性标注',
  'text summarization': '文本摘要',
  'question answering': '问答',
  'information retrieval': '信息检索',
  'knowledge graph': '知识图谱',
  'prompt engineering': '提示工程',
  'reinforcement learning': '强化学习',
  'human evaluation': '人工评估',
  'automatic evaluation': '自动评估',
  'manual evaluation': '人工评估',
  'word alignment': '词对齐',
  'beam search': '束搜索',
  'greedy decoding': '贪心解码',
  'loss function': '损失函数',
  'learning rate': '学习率',
  'batch size': '批大小',
  'cross-validation': '交叉验证',
  'statistical significance': '统计显著性',
  'confidence interval': '置信区间',
  'error analysis': '错误分析',
  'case study': '案例研究',
  'experimental setup': '实验设置',
  'evaluation metric': '评测指标',
  'evaluation metrics': '评测指标',
  'source language': '源语言',
  'target language': '目标语言',
  'sequence-to-sequence': '序列到序列',
  'encoder-decoder': '编码器-解码器',
  'transformer architecture': 'Transformer 架构',
  'computational complexity': '计算复杂度',
  'inference speed': '推理速度',
  'model performance': '模型性能',
  'generalization ability': '泛化能力',
  'byte-pair encoding': '字节对编码',
  'named-entity recognition': '命名实体识别',
  'cross-lingual transfer': '跨语言迁移',
  'contrastive learning': '对比学习',
  'knowledge distillation': '知识蒸馏',
  'chain-of-thought': '思维链',
  'retrieval-augmented generation': '检索增强生成',
  'grammatical error correction': '语法纠错',
  'speech recognition': '语音识别',
  'text classification': '文本分类',
  'sentiment analysis': '情感分析',
  'topic modeling': '主题建模',
};

/** 英文停用词 / 功能词：作为术语毫无信息量，直接排除 */
const STOPWORDS = new Set<string>([
  'a', 'an', 'the', 'and', 'or', 'but', 'if', 'then', 'than', 'that', 'this', 'these', 'those',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'am', 'do', 'does', 'did', 'done',
  'have', 'has', 'had', 'having', 'will', 'would', 'shall', 'should', 'can', 'could', 'may',
  'might', 'must', 'of', 'in', 'on', 'at', 'to', 'for', 'from', 'by', 'with', 'without',
  'about', 'into', 'over', 'under', 'between', 'among', 'through', 'during', 'after', 'before',
  'as', 'so', 'such', 'not', 'no', 'nor', 'only', 'also', 'very', 'more', 'most', 'much',
  'many', 'some', 'any', 'all', 'both', 'each', 'every', 'other', 'another', 'same', 'own',
  'it', 'its', 'they', 'them', 'their', 'we', 'our', 'us', 'you', 'your', 'he', 'she', 'his',
  'her', 'i', 'me', 'my', 'who', 'whom', 'whose', 'which', 'what', 'when', 'where', 'why',
  'how', 'here', 'there', 'now', 'thus', 'hence', 'therefore', 'however', 'moreover',
  'furthermore', 'nevertheless', 'although', 'though', 'while', 'whereas', 'because', 'since',
  'per', 'via', 'upon', 'within', 'toward', 'towards', 'across', 'along', 'against', 'yet',
  'still', 'just', 'even', 'well', 'one', 'two', 'three',
]);

/** 形似缩略语、实为引用/排版噪音的词 */
const ACRONYM_BLOCKLIST = new Set<string>([
  'a', 'i', 'an', 'ii', 'iii', 'iv', 'vi', 'vii', 'viii', 'ix', 'xi', 'xii',
  'et', 'al', 'eg', 'ie', 'vs', 'cf', 'fig', 'figs', 'tab', 'tabs', 'eq', 'eqs',
  'ref', 'refs', 'sec', 'secs', 'pp', 'vol', 'no', 'nr', 'mr', 'ms', 'dr', 'prof',
  'pdf', 'doi', 'url', 'http', 'https', 'html', 'xml', 'json', 'csv', 'utf', 'ascii',
  'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec',
  'ok', 'pm', 'am', 'id', 'ids', 'yes', 'not', 'all', 'and', 'the', 'for', 'you',
]);

/** 常见普通行文连字符词，不是技术复合词 */
const HYPHEN_BLOCKLIST = new Set<string>([
  'state-of-the-art', 'end-to-end', 'up-to-date', 'well-known', 'long-term', 'short-term',
  'real-world', 'high-quality', 'low-quality', 'high-level', 'low-level', 'first-hand',
  'second-hand', 'self-contained', 'in-depth', 'on-line', 'off-line', 'step-by-step',
  'one-shot', 'two-stage', 'three-stage', 'in-house', 'mid-sized', 'large-sized',
]);

/** 句首功能词：以其开头的「大写短语」基本是句子而不是术语 */
const SENTENCE_START_BLOCKLIST = new Set<string>([
  'we', 'the', 'this', 'these', 'those', 'our', 'in', 'as', 'it', 'they', 'their', 'however',
  'moreover', 'furthermore', 'therefore', 'thus', 'results', 'result', 'table', 'figure',
  'section', 'chapter', 'for', 'to', 'on', 'of', 'and', 'but', 'note', 'both', 'each', 'such',
  'here', 'there', 'then', 'finally', 'first', 'second', 'third', 'next', 'also', 'although',
  'while', 'since', 'given', 'based', 'using', 'compared', 'unlike', 'despite', 'because',
  'overall', 'notably', 'specifically', 'similarly', 'consequently', 'additionally',
]);

/** 缩略语：2–8 位大写字母/数字，首字符为大写字母 */
const RE_ACRONYM = /\b[A-Z][A-Z0-9]{1,7}\b/g;
/** 连字符复合词：至少两段，全为字母数字 */
const RE_HYPHEN_COMPOUND = /\b[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z][A-Za-z0-9]*)+\b/g;
/** 首字母大写技术名词短语：首词大写、后接 1–2 个小写词 */
const RE_CAPITALIZED_PHRASE = /\b[A-Z][a-z]{2,}(?:\s+[a-z][a-z]{2,}){1,2}\b/g;

/** 各类候选的技术信号基础分 */
const KIND_BASE_SCORE: Record<CandidateKind, number> = {
  acronym: 30,
  phrase: 24,
  technical: 12,
};
/** 每次出现追加的分值 */
const FREQUENCY_WEIGHT = 6;
/** 词库命中（有中文建议译名）的加成 */
const LEXICON_BONUS = 8;

interface CandidateBucket {
  sourceTerm: string;
  kind: CandidateKind;
  frequency: number;
  sampleContext: string;
  score: number;
}

function collapseWhitespace(input: string): string {
  return input.replace(/\s+/g, ' ').trim();
}

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 术语归一化键：折叠空白 + 小写，用于去重与词库查找 */
function termKey(term: string): string {
  return collapseWhitespace(term).toLowerCase();
}

/**
 * 生成短语匹配正则体：空格与连字符互为变体，
 * 使 `self-attention` 兼容 `self attention`、`multi-head` 兼容 `multi head`。
 */
function phrasePattern(term: string): string {
  return term
    .split(/\s+/)
    .map((part) => part.split('-').map(escapeRegExp).join('[- ]'))
    .join('[\\s-]+');
}

/** 取命中处的完整句子作为示例上下文，过长时围绕命中点裁剪 */
function surroundingSentence(text: string, index: number, length: number): string {
  let start = 0;
  for (const marker of ['. ', '! ', '? ', '\n']) {
    const found = text.lastIndexOf(marker, Math.max(0, index - 1));
    if (found !== -1) start = Math.max(start, found + marker.length);
  }

  let end = text.length;
  for (const marker of ['. ', '! ', '? ', '\n']) {
    const found = text.indexOf(marker, index + length);
    if (found !== -1) end = Math.min(end, found + 1);
  }

  const sentence = text.slice(start, end).trim();
  if (sentence.length <= MAX_CONTEXT_LENGTH) return sentence;

  const matchOffset = Math.max(0, index - start);
  const from = Math.max(
    0,
    Math.min(sentence.length - MAX_CONTEXT_LENGTH, matchOffset - Math.floor(MAX_CONTEXT_LENGTH / 2)),
  );
  const head = from > 0 ? '…' : '';
  const tail = from + MAX_CONTEXT_LENGTH < sentence.length ? '…' : '';
  return `${head}${sentence.slice(from, from + MAX_CONTEXT_LENGTH)}${tail}`;
}

/** 判断大写短语是否像技术术语（而非句子开头碎片） */
function isPlausibleCapitalizedPhrase(phrase: string): boolean {
  const key = termKey(phrase);
  if (key.length === 0 || phrase.length > MAX_TERM_LENGTH) return false;

  const words = key.split(' ');
  if (words.length < 2) return false;
  if (SENTENCE_START_BLOCKLIST.has(words[0])) return false;
  if (words.some((word) => STOPWORDS.has(word) || SENTENCE_START_BLOCKLIST.has(word))) return false;

  return true;
}

/** 判断连字符复合词是否像技术术语 */
function isPlausibleHyphenCompound(compound: string): boolean {
  if (compound.length < 6 || compound.length > MAX_TERM_LENGTH) return false;
  // 含数字的多为模型名/编号（GPT-4、COVID-19），不属于通用术语
  if (/\d/.test(compound)) return false;

  const key = termKey(compound);
  if (HYPHEN_BLOCKLIST.has(key)) return false;

  const segments = key.split('-');
  if (segments.length < 2) return false;
  if (segments.some((segment) => segment.length < 2 || STOPWORDS.has(segment))) return false;

  return true;
}

/**
 * 从句段中抽取术语候选。
 *
 * @param paragraphs 已抽取的段落（按阅读顺序）
 * @param existingGlossary 现有术语表，命中项（大小写不敏感）不再建议
 * @param maxResults 返回上限，默认 15
 */
export function extractGlossaryCandidates(
  paragraphs: ExtractedParagraph[],
  existingGlossary: GlossaryEntry[],
  maxResults = 15,
): ExtractedTermCandidate[] {
  const limit =
    typeof maxResults === 'number' && Number.isFinite(maxResults)
      ? Math.max(0, Math.floor(maxResults))
      : 15;
  if (limit === 0) return [];
  if (!Array.isArray(paragraphs) || paragraphs.length === 0) return [];

  const existingKeys = new Set<string>(
    (Array.isArray(existingGlossary) ? existingGlossary : [])
      .map((entry) => termKey(entry?.sourceTerm ?? ''))
      .filter((key) => key.length > 0),
  );

  const units = paragraphs
    .filter((paragraph) => paragraph && typeof paragraph.text === 'string')
    .map((paragraph) => ({ text: collapseWhitespace(paragraph.text) }))
    .filter((unit) => unit.text.length > 0);

  if (units.length === 0) return [];

  const buckets = new Map<string, CandidateBucket>();

  const addCandidate = (rawTerm: string, kind: CandidateKind, index: number, text: string): void => {
    const sourceTerm = collapseWhitespace(rawTerm);
    if (sourceTerm.length < 2 || sourceTerm.length > MAX_TERM_LENGTH) return;

    const key = termKey(sourceTerm);
    if (key.length === 0) return;
    if (STOPWORDS.has(key)) return;
    if (existingKeys.has(key)) return;

    const existing = buckets.get(key);
    if (existing) {
      existing.frequency += 1;
      existing.score += FREQUENCY_WEIGHT;
      return;
    }

    buckets.set(key, {
      sourceTerm,
      kind,
      frequency: 1,
      sampleContext: surroundingSentence(text, index, sourceTerm.length),
      score: KIND_BASE_SCORE[kind] + FREQUENCY_WEIGHT,
    });
  };

  // —— 1. 缩略语 ——
  for (const unit of units) {
    RE_ACRONYM.lastIndex = 0;
    let hit: RegExpExecArray | null;
    while ((hit = RE_ACRONYM.exec(unit.text)) !== null) {
      const token = hit[0];
      const key = token.toLowerCase();
      if (ACRONYM_BLOCKLIST.has(key)) continue;
      if (STOPWORDS.has(key)) continue;
      addCandidate(token, 'acronym', hit.index, unit.text);
    }
  }

  // —— 2. 词库学术短语（含连字符/空格变体） ——
  for (const key of Object.keys(TERM_LEXICON)) {
    if (!/[\s-]/.test(key)) continue; // 单词条只用于建议译名，不单独触发检测

    let matcher: RegExp;
    try {
      matcher = new RegExp(`(?<![A-Za-z0-9])${phrasePattern(key)}(?![A-Za-z0-9])`, 'gi');
    } catch {
      continue;
    }

    for (const unit of units) {
      let hit: RegExpExecArray | null;
      while ((hit = matcher.exec(unit.text)) !== null) {
        if (hit[0].length === 0) {
          matcher.lastIndex += 1;
          continue;
        }
        // 展示用规范拼写取词库键（小写），中文建议译名在最后统一补齐
        addCandidate(key, 'phrase', hit.index, unit.text);
      }
    }
  }

  // —— 3. 连字符科学复合词 ——
  for (const unit of units) {
    RE_HYPHEN_COMPOUND.lastIndex = 0;
    let hit: RegExpExecArray | null;
    while ((hit = RE_HYPHEN_COMPOUND.exec(unit.text)) !== null) {
      const compound = hit[0];
      if (!isPlausibleHyphenCompound(compound)) continue;
      addCandidate(compound, 'technical', hit.index, unit.text);
    }
  }

  // —— 4. 重复出现（≥2 次）的首字母大写技术名词短语 ——
  const capitalizedCounts = new Map<string, number>();
  for (const unit of units) {
    RE_CAPITALIZED_PHRASE.lastIndex = 0;
    let hit: RegExpExecArray | null;
    while ((hit = RE_CAPITALIZED_PHRASE.exec(unit.text)) !== null) {
      const phrase = collapseWhitespace(hit[0]);
      if (!isPlausibleCapitalizedPhrase(phrase)) continue;

      const key = termKey(phrase);
      const seen = (capitalizedCounts.get(key) ?? 0) + 1;
      capitalizedCounts.set(key, seen);

      if (seen >= 2) {
        addCandidate(phrase, 'technical', hit.index, unit.text);
      }
    }
  }

  // —— 汇总、加权、排序 ——
  const ranked = Array.from(buckets.values()).map((bucket) => {
    const suggestion = TERM_LEXICON[termKey(bucket.sourceTerm)] ?? '';
    return {
      bucket,
      suggestedTarget: suggestion,
      totalScore: bucket.score + (suggestion ? LEXICON_BONUS : 0),
    };
  });

  ranked.sort((left, right) => {
    if (right.totalScore !== left.totalScore) return right.totalScore - left.totalScore;
    if (right.bucket.frequency !== left.bucket.frequency) {
      return right.bucket.frequency - left.bucket.frequency;
    }
    return left.bucket.sourceTerm.localeCompare(right.bucket.sourceTerm);
  });

  return ranked.slice(0, limit).map(({ bucket, suggestedTarget }) => ({
    sourceTerm: bucket.sourceTerm,
    suggestedTarget,
    frequency: bucket.frequency,
    kind: bucket.kind,
    sampleContext: bucket.sampleContext,
  }));
}
