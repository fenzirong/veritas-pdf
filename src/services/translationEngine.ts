/**
 * translationEngine.ts — 严谨学术翻译引擎
 *
 * 组成：
 *   - 系统提示词构造（信达雅，准确优先；占位符/数字/术语表硬约束）
 *   - 自纠错反馈提示词（把 QA 报告原样喂回模型）
 *   - 四家 provider：openai-compatible / ollama / deepl / demo-rigorous
 *   - 单词与段落两个入口，统一的「遮罩 → 翻译 → 还原 → QA」管线
 *
 * 关于 Tauri：不静态依赖 platformBridge.ts。运行时检测 `__TAURI_INTERNALS__`，
 * 直接调用 `invoke('proxy_translate_request', ...)`，失败则静默回落到 fetch。
 */

import type {
  ExtractedParagraph,
  GlossaryEntry,
  ParagraphTranslationResult,
  ProtectedToken,
  QAIssue,
  TranslationConfig,
  TranslationProviderKind,
  TranslationQAReport,
  WordTranslationResult,
} from '../types';
import { maskProtectedSpans, restoreProtectedSpans } from './textProtection';
import { verifyTranslationRigorousness } from './translationQA';

// ---------------------------------------------------------------------------
// 端口定义
// ---------------------------------------------------------------------------

/** 缓存端口：与 storageService 解耦，调用方可用 IndexedDB / 内存 / Tauri store 实现 */
export interface TranslationCachePort {
  computeKey(parts: string[]): string;
  get<T>(key: string): Promise<T | null>;
  set<T>(key: string, value: T): Promise<void>;
}

/** 可注入的 fetch 实现（便于测试与自定义代理） */
export type HttpFetcher = (url: string, init: RequestInit) => Promise<Response>;

export interface TranslateWordParams {
  word: string;
  contextSentence: string;
  config: TranslationConfig;
  glossary: GlossaryEntry[];
  cache?: TranslationCachePort;
  httpFetcher?: HttpFetcher;
}

export interface TranslateParagraphParams {
  paragraph: ExtractedParagraph;
  prevContext?: string;
  nextContext?: string;
  config: TranslationConfig;
  glossary: GlossaryEntry[];
  retryFeedback?: { previousOutput: string; qa: TranslationQAReport };
  cache?: TranslationCachePort;
  httpFetcher?: HttpFetcher;
}

// ---------------------------------------------------------------------------
// 提示词
// ---------------------------------------------------------------------------

/**
 * 构建严谨学术翻译系统提示词。
 *
 * 「信达雅」中，本引擎把「信（准确）」放在绝对优先级：宁可译文略生硬，
 * 也不允许漏译、增译、改写公式/数字/术语。
 */
export function buildRigorousSystemPrompt(
  config: TranslationConfig,
  glossary: GlossaryEntry[],
): string {
  const glossaryLines =
    glossary && glossary.length > 0
      ? glossary
          .filter((g) => g.sourceTerm && g.targetTerm)
          .map((g) => `  - "${g.sourceTerm}" ⇒ "${g.targetTerm}"`)
      : ['  （本段无强制术语约束）'];

  return [
    '你是 VeritasPDF 的学术翻译引擎，专门翻译学术论文与技术文档。',
    `目标语言：${config.targetLang}`,
    `源语言：${config.sourceLang}`,
    `学科领域：${config.domain}`,
    '',
    '翻译准则（信、达、雅，其中「信」绝对优先）：',
    '1. 准确性第一：完整传达原文的命题、限定条件、因果与逻辑关系；不得为了通顺而模糊、弱化或改写学术论断。',
    '2. 零漏译：原文的每一句、每一个从句、每一个限定语都必须有对应表达；不得省略、合并或概括。',
    '3. 零增译：不得添加原文没有的解释、结论、举例、评价或补充说明。',
    '4. 占位符硬约束：原文中的 {v0}、{v1}、{v2} … 是受保护的公式/代码/链接/引文，必须原样逐字保留；不得翻译、改写、拆分、合并、删除，或在花括号内部插入任何空格。',
    '5. 数字与单位：数字、年份、百分比、样本量、指标值、单位符号、模型名称、变量名必须逐字保留，不得换算、四舍五入或本地化改写。',
    '6. 术语一致性：下方术语表是强制约束，出现对应源术语时必须使用规定译法，不得自行替换为同义词。',
    '7. 文体：使用规范的学术书面语，避免口语化、网络用语与第一人称抒情；保留原文段落结构与标点层级。',
    '8. 输出格式：只输出译文正文本身，不要输出解释、前缀、Markdown 代码块围栏或“以下是译文”之类的说明。',
    '',
    '强制术语表（源术语 ⇒ 目标译法）：',
    ...glossaryLines,
    '',
    config.strictMode
      ? '严格模式已开启：任何占位符丢失、数字缺失或术语偏离都会被自动质检判为不合格并要求重译。'
      : '请尽最大努力一次通过自动质检。',
  ].join('\n');
}

/**
 * 把 QA 报告变成模型能直接执行的自纠错指令。
 */
export function buildRetryFeedbackPrompt(
  previousOutput: string,
  qa: TranslationQAReport,
): string {
  const issueLines =
    qa.issues.length > 0
      ? qa.issues.map((issue: QAIssue) => {
          const detail = issue.detail ? `（${issue.detail}）` : '';
          return `- [${issue.code}][${issue.severity}] ${issue.message}${detail}`;
        })
      : ['- （无具体条目，但整体质量未达标）'];

  return [
    '上一次译文未通过自动质量校验，请针对下列问题完整重译，而不是局部修补。',
    `质检得分：${qa.score}/100；是否通过：${qa.passed ? '通过' : '未通过'}`,
    '问题清单：',
    ...issueLines,
    '',
    '重译硬性要求：',
    '- 所有 {vN} 占位符必须原样出现在译文中，编号与数量一致，不得增删或加空格；',
    '- 原文中的数字、百分比、年份、单位必须逐字保留；',
    '- 术语表译法必须严格遵守；',
    '- 只输出重译后的译文正文。',
    '',
    '上一次输出（仅供对照，不要照抄其错误）：',
    '<<<',
    previousOutput,
    '>>>',
  ].join('\n');
}

function buildUserPrompt(params: {
  maskedText: string;
  prevContext?: string;
  nextContext?: string;
  config: TranslationConfig;
}): string {
  const { maskedText, prevContext, nextContext, config } = params;
  const lines: string[] = [];

  if (config.includeContext && prevContext) {
    lines.push(`上一段（仅用于理解语境，不要翻译）：${prevContext.slice(0, 800)}`, '');
  }
  if (config.includeContext && nextContext) {
    lines.push(`下一段（仅用于理解语境，不要翻译）：${nextContext.slice(0, 800)}`, '');
  }

  lines.push(
    `请将下列文本翻译为 ${config.targetLang}，严格保留所有 {vN} 占位符、数字与单位，只输出译文：`,
    '<<<',
    maskedText,
    '>>>',
  );

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// HTTP / Tauri 通道
// ---------------------------------------------------------------------------

function isTauriRuntime(): boolean {
  if (typeof window === 'undefined') return false;
  const candidate = window as unknown as Record<string, unknown>;
  return typeof candidate.__TAURI_INTERNALS__ !== 'undefined';
}

function resolveFetcher(fetcher?: HttpFetcher): HttpFetcher {
  if (fetcher) return fetcher;
  if (typeof fetch === 'function') {
    return (url, init) => fetch(url, init);
  }
  throw new Error('当前运行环境没有可用的 fetch 实现，请通过 httpFetcher 注入');
}

async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string>,
  config: TranslationConfig,
  fetcher?: HttpFetcher,
): Promise<unknown> {
  const payload = JSON.stringify(body);

  if (config.useNativeProxy && isTauriRuntime()) {
    try {
      const core = await import('@tauri-apps/api/core');
      const result = await core.invoke<unknown>('proxy_translate_request', {
        url,
        method: 'POST',
        headers,
        body: payload,
      });
      if (typeof result === 'string') {
        try {
          return JSON.parse(result);
        } catch {
          return result;
        }
      }
      return result;
    } catch {
      // 原生通道不可用（未注册命令 / 权限缺失 / 代理异常）时，静默回落到 fetch。
    }
  }

  const doFetch = resolveFetcher(fetcher);
  const response = await doFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: payload,
  });

  if (!response.ok) {
    let text = '';
    try {
      text = await response.text();
    } catch {
      text = '';
    }
    throw new Error(
      `翻译服务返回 HTTP ${response.status}${text ? `：${text.slice(0, 240)}` : ''}`,
    );
  }

  return await response.json();
}

function joinUrl(base: string, path: string): string {
  const normalizedBase = (base || '').trim().replace(/\/+$/, '');
  if (normalizedBase.endsWith(path)) return normalizedBase;
  return `${normalizedBase}${path}`;
}

function pickPath(source: unknown, path: Array<string | number>): unknown {
  let current: unknown = source;
  for (const key of path) {
    if (typeof key === 'number') {
      if (!Array.isArray(current)) return undefined;
      current = current[key];
    } else {
      if (current === null || typeof current !== 'object') return undefined;
      current = (current as Record<string, unknown>)[key];
    }
    if (current === undefined) return undefined;
  }
  return current;
}

function requireString(value: unknown, provider: TranslationProviderKind): string {
  if (typeof value === 'string' && value.trim().length > 0) return value;
  throw new Error(`${provider} 返回内容为空或格式不符合预期`);
}

const DEFAULT_MODELS: Record<TranslationProviderKind, string> = {
  'openai-compatible': 'deepseek-chat',
  ollama: 'qwen2.5',
  deepl: 'deepl',
  'demo-rigorous': 'veritas-demo-rigorous-v1',
};

function resolveModel(config: TranslationConfig): string {
  return (config.model || '').trim() || DEFAULT_MODELS[config.provider];
}

function mapDeepLTargetLang(targetLang: string): string {
  const table: Record<string, string> = {
    'zh-CN': 'ZH',
    'zh-TW': 'ZH',
    zh: 'ZH',
    'en-US': 'EN-US',
    'en-GB': 'EN-GB',
    en: 'EN-US',
    ja: 'JA',
    de: 'DE',
    fr: 'FR',
  };
  return table[targetLang] ?? targetLang.toUpperCase().split('-')[0];
}

async function requestTranslation(params: {
  config: TranslationConfig;
  system: string;
  user: string;
  maskedText: string;
  glossary: GlossaryEntry[];
  fetcher?: HttpFetcher;
}): Promise<string> {
  const { config, system, user, maskedText, glossary, fetcher } = params;

  switch (config.provider) {
    case 'demo-rigorous':
      return demoTranslate(maskedText, config, glossary);

    case 'openai-compatible': {
      const url = joinUrl(config.apiBaseUrl || 'https://api.openai.com/v1', '/chat/completions');
      const headers: Record<string, string> = {};
      if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
      const json = await postJson(
        url,
        {
          model: resolveModel(config),
          temperature: config.temperature,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
        },
        headers,
        config,
        fetcher,
      );
      return requireString(pickPath(json, ['choices', 0, 'message', 'content']), config.provider);
    }

    case 'ollama': {
      const url = joinUrl(config.apiBaseUrl || 'http://127.0.0.1:11434', '/api/chat');
      const json = await postJson(
        url,
        {
          model: resolveModel(config),
          stream: false,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
          options: { temperature: config.temperature },
        },
        {},
        config,
        fetcher,
      );
      return requireString(pickPath(json, ['message', 'content']), config.provider);
    }

    case 'deepl': {
      const url = joinUrl(config.apiBaseUrl || 'https://api-free.deepl.com', '/v2/translate');
      const headers: Record<string, string> = {};
      if (config.apiKey) headers.Authorization = `DeepL-Auth-Key ${config.apiKey}`;
      const body: Record<string, unknown> = {
        text: [maskedText],
        target_lang: mapDeepLTargetLang(config.targetLang),
        preserve_formatting: true,
      };
      if (config.sourceLang && config.sourceLang !== 'auto') {
        body.source_lang = config.sourceLang.toUpperCase().split('-')[0];
      }
      const json = await postJson(url, body, headers, config, fetcher);
      return requireString(pickPath(json, ['translations', 0, 'text']), config.provider);
    }

    default:
      throw new Error(`未知翻译 provider：${String(config.provider)}`);
  }
}

function glossaryFingerprint(glossary: GlossaryEntry[]): string {
  if (!glossary || glossary.length === 0) return '∅';
  return glossary.map((g) => `${g.sourceTerm}=>${g.targetTerm}`).join('|');
}

// ---------------------------------------------------------------------------
// demo-rigorous：离线严谨学术翻译器
// ---------------------------------------------------------------------------

const DEMO_MAX_PHRASE_WORDS = 4;
const DEMO_TOKEN_RE =
  /\u0000\d+\u0000|\{v\d+\}|[A-Za-z][A-Za-z0-9'’\-]*|\d+(?:[.,]\d+)*(?:\s?[%％])?|\s+|[^\s]/g;

/** 多词术语（长词优先匹配） */
const DEMO_PHRASE_TABLE: Record<string, string> = {
  'machine learning': '机器学习',
  'deep learning': '深度学习',
  'machine translation': '机器翻译',
  'natural language processing': '自然语言处理',
  'large language model': '大语言模型',
  'large language models': '大语言模型',
  'neural network': '神经网络',
  'neural networks': '神经网络',
  'attention mechanism': '注意力机制',
  'self attention': '自注意力',
  'self-attention': '自注意力',
  'reinforcement learning': '强化学习',
  'gradient descent': '梯度下降',
  'convolutional neural network': '卷积神经网络',
  'recurrent neural network': '循环神经网络',
  'state of the art': '最先进的',
  'in this paper': '本文',
  'this paper': '本文',
  'we propose': '我们提出',
  'we present': '我们提出',
  'our method': '我们的方法',
  'our approach': '我们的方法',
  'our model': '我们的模型',
  'results show that': '结果表明',
  'experiments show that': '实验表明',
  'compared with': '相比',
  'compared to': '相比',
  'based on': '基于',
  'as well as': '以及',
  'in order to': '为了',
  'f1 score': 'F1 分数',
  'error rate': '错误率',
  'learning rate': '学习率',
  'training data': '训练数据',
  'training set': '训练集',
  'test set': '测试集',
  'validation set': '验证集',
  'case study': '案例研究',
  'data set': '数据集',
};

/** 单词术语库 */
const DEMO_WORD_TABLE: Record<string, string> = {
  // 功能词
  the: '',
  a: '',
  an: '',
  of: '的',
  and: '与',
  or: '或',
  but: '但',
  for: '用于',
  with: '采用',
  without: '无需',
  in: '在',
  on: '在',
  at: '在',
  by: '通过',
  to: '到',
  from: '从',
  as: '作为',
  into: '进入',
  over: '超过',
  under: '低于',
  between: '之间',
  among: '之中',
  is: '是',
  are: '是',
  was: '是',
  were: '是',
  be: '是',
  been: '已经',
  being: '正在',
  has: '具有',
  have: '具有',
  had: '具有',
  can: '能够',
  could: '能够',
  may: '可能',
  might: '可能',
  must: '必须',
  should: '应当',
  will: '将',
  would: '将',
  not: '不',
  no: '无',
  all: '所有',
  each: '每个',
  every: '每个',
  both: '两者',
  more: '更多',
  most: '大多数',
  less: '更少',
  we: '我们',
  our: '我们的',
  us: '我们',
  i: '我',
  you: '你',
  they: '他们',
  it: '它',
  this: '该',
  these: '这些',
  those: '那些',
  that: '该',
  which: '其',
  who: '其',
  when: '当',
  where: '其中',
  while: '而',
  however: '然而',
  therefore: '因此',
  thus: '因此',
  hence: '因此',
  also: '同时',
  only: '仅',
  first: '首先',
  second: '其次',
  finally: '最后',

  // 学术名词
  model: '模型',
  models: '模型',
  method: '方法',
  methods: '方法',
  approach: '方法',
  approaches: '方法',
  algorithm: '算法',
  algorithms: '算法',
  data: '数据',
  dataset: '数据集',
  datasets: '数据集',
  training: '训练',
  inference: '推理',
  parameter: '参数',
  parameters: '参数',
  performance: '性能',
  accuracy: '准确率',
  precision: '精确率',
  recall: '召回率',
  result: '结果',
  results: '结果',
  experiment: '实验',
  experiments: '实验',
  baseline: '基线',
  baselines: '基线',
  benchmark: '基准',
  benchmarks: '基准',
  framework: '框架',
  architecture: '架构',
  network: '网络',
  networks: '网络',
  layer: '层',
  layers: '层',
  attention: '注意力',
  transformer: 'Transformer',
  transformers: 'Transformer',
  embedding: '嵌入',
  embeddings: '嵌入',
  token: '词元',
  tokens: '词元',
  feature: '特征',
  features: '特征',
  loss: '损失',
  gradient: '梯度',
  optimization: '优化',
  task: '任务',
  tasks: '任务',
  domain: '领域',
  corpus: '语料库',
  annotation: '标注',
  evaluation: '评估',
  metric: '指标',
  metrics: '指标',
  sequence: '序列',
  sentence: '句子',
  paragraph: '段落',
  text: '文本',
  document: '文档',
  paper: '论文',
  work: '工作',
  study: '研究',
  research: '研究',
  section: '小节',
  table: '表格',
  figure: '图',
  appendix: '附录',
  noise: '噪声',
  bias: '偏差',
  variance: '方差',
  robustness: '鲁棒性',
  generalization: '泛化能力',
  convergence: '收敛',
  efficiency: '效率',
  complexity: '复杂度',
  scale: '规模',
  quality: '质量',
  human: '人工',
  automatic: '自动',

  // 学术动词 / 形容词
  propose: '提出',
  proposed: '提出的',
  present: '介绍',
  introduces: '引入',
  introduce: '引入',
  develop: '开发',
  develops: '开发',
  show: '表明',
  shows: '表明',
  shown: '表明',
  demonstrate: '证明',
  demonstrates: '证明',
  indicate: '表明',
  indicates: '表明',
  suggest: '表明',
  suggests: '表明',
  improve: '改进',
  improves: '改进',
  improved: '改进',
  improving: '改进',
  improvement: '改进',
  improvements: '改进',
  outperform: '优于',
  outperforms: '优于',
  achieve: '实现',
  achieves: '实现',
  achieved: '实现',
  obtain: '获得',
  obtained: '获得',
  compare: '比较',
  compared: '相比',
  train: '训练',
  trained: '训练',
  evaluate: '评估',
  evaluated: '评估',
  reduce: '降低',
  reduces: '降低',
  reduced: '降低',
  increase: '提升',
  increases: '提升',
  increased: '提升',
  decrease: '下降',
  remains: '仍然',
  remain: '仍然',
  require: '需要',
  requires: '需要',
  allow: '允许',
  allows: '允许',
  enable: '使能',
  enables: '使能',
  provide: '提供',
  provides: '提供',
  consider: '考虑',
  considered: '被视为',
  assume: '假设',
  assumes: '假设',
  observe: '观察到',
  observed: '观察到',
  significant: '显著的',
  significantly: '显著地',
  substantial: '大幅的',
  substantially: '大幅地',
  slight: '略微的',
  slightly: '略微地',
  novel: '新颖的',
  effective: '有效的',
  efficiently: '高效地',
  efficient: '高效的',
  robust: '鲁棒的',
  accurate: '准确的',
  large: '大型',
  small: '小型',
  deep: '深度',
  neural: '神经',
  machine: '机器',
  learning: '学习',
  translation: '翻译',
  language: '语言',
  languages: '语言',
  processing: '处理',
  recognition: '识别',
  generation: '生成',
  detection: '检测',
  classification: '分类',
  regression: '回归',
  segmentation: '分割',
  probabilistic: '概率的',
  statistical: '统计的',
  empirical: '实证的',
  theoretical: '理论的',
  experimental: '实验的',
  quantitative: '定量的',
  qualitative: '定性的',
  challenging: '具有挑战性的',
  promising: '有前景的',
};

interface DemoToken {
  type: 'placeholder' | 'sentinel' | 'word' | 'number' | 'space' | 'punct';
  text: string;
}

function classifyDemoToken(text: string): DemoToken['type'] {
  if (/^\u0000\d+\u0000$/.test(text)) return 'sentinel';
  if (/^\{v\d+\}$/.test(text)) return 'placeholder';
  if (/^[A-Za-z]/.test(text)) return 'word';
  if (/^\d/.test(text)) return 'number';
  if (/^\s+$/.test(text)) return 'space';
  return 'punct';
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function tokenizeForDemo(
  sourceText: string,
  glossary: GlossaryEntry[],
): { tokens: DemoToken[]; sentinelTargets: Map<string, string> } {
  const sentinelTargets = new Map<string, string>();
  let working = sourceText;
  let sentinelIndex = 0;

  const entries = [...(glossary ?? [])]
    .filter((entry) => entry.sourceTerm && entry.targetTerm)
    .sort((a, b) => b.sourceTerm.length - a.sourceTerm.length);

  for (const entry of entries) {
    const re = new RegExp(escapeRegExp(entry.sourceTerm), entry.caseSensitive ? 'g' : 'gi');
    working = working.replace(re, () => {
      const key = `\u0000${sentinelIndex++}\u0000`;
      sentinelTargets.set(key, entry.targetTerm);
      return key;
    });
  }

  const rawTokens = working.match(DEMO_TOKEN_RE) ?? [];
  return {
    tokens: rawTokens.map((text) => ({ type: classifyDemoToken(text), text })),
    sentinelTargets,
  };
}

function matchDemoPhrase(
  tokens: DemoToken[],
  start: number,
): { translation: string; nextIndex: number } | null {
  const words: string[] = [];
  const afterWordIndexes: number[] = [];
  let i = start;

  while (i < tokens.length && words.length < DEMO_MAX_PHRASE_WORDS) {
    const token = tokens[i];
    if (token.type === 'word') {
      words.push(token.text.toLowerCase());
      i += 1;
      afterWordIndexes.push(i);
      continue;
    }
    if (token.type === 'space') {
      i += 1;
      continue;
    }
    break;
  }

  for (let n = words.length; n >= 2; n -= 1) {
    const key = words.slice(0, n).join(' ');
    const translation = DEMO_PHRASE_TABLE[key];
    if (translation) {
      return { translation, nextIndex: afterWordIndexes[n - 1] };
    }
  }

  return null;
}

function demoTokensToChinese(
  tokens: DemoToken[],
  sentinelTargets: Map<string, string>,
): string {
  const pieces: string[] = [];
  let i = 0;

  while (i < tokens.length) {
    const token = tokens[i];

    if (token.type === 'sentinel') {
      pieces.push(sentinelTargets.get(token.text) ?? '');
      i += 1;
      continue;
    }

    if (token.type !== 'word') {
      pieces.push(token.text);
      i += 1;
      continue;
    }

    const phrase = matchDemoPhrase(tokens, i);
    if (phrase) {
      pieces.push(phrase.translation);
      i = phrase.nextIndex;
      continue;
    }

    const lower = token.text.toLowerCase();
    const translated = DEMO_WORD_TABLE[lower];
    pieces.push(translated !== undefined ? translated : token.text);
    i += 1;
  }

  return pieces.join('');
}

/** 中文排版收尾：全角标点、去除 CJK 之间的空格、压缩空白 */
function finalizeDemoZh(text: string): string {
  let out = text.replace(/[ \t]+/g, ' ');

  out = out.replace(/,(\s|$)/g, '，');
  out = out.replace(/;(\s|$)/g, '；');
  out = out.replace(/:(\s|$)/g, '：');
  out = out.replace(/\.(\s|$)/g, '。');
  out = out.replace(/\?(\s|$)/g, '？');
  out = out.replace(/!(\s|$)/g, '！');
  out = out.replace(/\(/g, '（');
  out = out.replace(/\)/g, '）');

  out = out.replace(/([\u4e00-\u9fff])\s+/g, '$1');
  out = out.replace(/\s+([\u4e00-\u9fff])/g, '$1');
  out = out.replace(/([\u4e00-\u9fff])\s*([，。；：？！、）])/g, '$1$2');
  out = out.replace(/([（])\s*/g, '$1');
  out = out.replace(/\s{2,}/g, ' ');

  return out.trim();
}

function demoTranslate(
  maskedText: string,
  config: TranslationConfig,
  glossary: GlossaryEntry[],
): string {
  if (!config.targetLang.toLowerCase().startsWith('zh')) {
    // demo 引擎仅内置英译中严谨词库；其他目标语言原样返回，交由上层 provider 处理。
    return maskedText;
  }

  const { tokens, sentinelTargets } = tokenizeForDemo(maskedText, glossary);
  const chinese = demoTokensToChinese(tokens, sentinelTargets);
  return finalizeDemoZh(chinese);
}

function guessPartOfSpeech(word: string): string {
  const lower = word.toLowerCase();
  if (lower.endsWith('ly')) return 'adv.';
  if (lower.endsWith('ing') || lower.endsWith('ed')) return 'v.';
  if (lower.endsWith('tion') || lower.endsWith('sion') || lower.endsWith('ness'))
    return 'n.';
  if (lower.endsWith('ous') || lower.endsWith('ive') || lower.endsWith('al'))
    return 'adj.';
  return 'n.';
}

interface DemoWordMeaning {
  contextualMeaning: string;
  literalMeaning: string;
  partOfSpeech: string;
}

function demoWordMeaning(word: string, glossary: GlossaryEntry[]): DemoWordMeaning {
  const normalized = word.trim().toLowerCase();
  const glossaryEntry = (glossary ?? []).find(
    (entry) =>
      entry.sourceTerm &&
      normalized.includes(entry.sourceTerm.toLowerCase()) &&
      entry.targetTerm,
  );

  const dict = DEMO_PHRASE_TABLE[normalized] ?? DEMO_WORD_TABLE[normalized] ?? undefined;
  const literal = dict && dict.length > 0 ? dict : glossaryEntry?.targetTerm;
  const contextual =
    glossaryEntry?.targetTerm ?? (dict && dict.length > 0 ? dict : undefined);

  return {
    contextualMeaning: contextual ?? word,
    literalMeaning: literal ?? word,
    partOfSpeech: guessPartOfSpeech(word),
  };
}

function extractJson(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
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
      // 继续尝试下一个候选
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// 单词翻译
// ---------------------------------------------------------------------------

export async function translateWord(params: TranslateWordParams): Promise<WordTranslationResult> {
  const { word, contextSentence, config, glossary, cache, httpFetcher } = params;
  const provider = config.provider;
  const model = resolveModel(config);

  const cacheKey = cache?.computeKey([
    'word',
    provider,
    model,
    config.targetLang,
    config.domain,
    word,
    contextSentence,
    glossaryFingerprint(glossary),
  ]);

  if (cache && cacheKey) {
    const hit = await cache.get<WordTranslationResult>(cacheKey);
    if (hit) return { ...hit, cached: true };
  }

  let phonetic: string | undefined;
  let partOfSpeech: string | undefined;
  let contextualMeaning: string;
  let literalMeaning: string | undefined;
  let domainNotes: string | undefined;
  let alternatives: string[] = [];

  if (provider === 'demo-rigorous') {
    const demo = demoWordMeaning(word, glossary);
    contextualMeaning = demo.contextualMeaning;
    literalMeaning = demo.literalMeaning;
    partOfSpeech = demo.partOfSpeech;
    domainNotes = `离线严谨词库（领域：${config.domain}）`;
  } else {
    const system = buildRigorousSystemPrompt(config, glossary);
    const user = [
      `请给出单词在下列学术语境中的严谨释义，目标语言：${config.targetLang}；领域：${config.domain}。`,
      `上下文句子：${contextSentence || '（无）'}`,
      `待译单词：${word}`,
      '严格以 JSON 返回，字段：phonetic, partOfSpeech, contextualMeaning, literalMeaning, domainNotes, alternatives（字符串数组）。',
      '只输出 JSON，不要任何额外说明。',
    ].join('\n');

    const raw = await requestTranslation({
      config,
      system,
      user,
      maskedText: word,
      glossary,
      fetcher: httpFetcher,
    });

    const parsed = extractJson(raw);
    if (parsed) {
      if (typeof parsed.phonetic === 'string') phonetic = parsed.phonetic;
      if (typeof parsed.partOfSpeech === 'string') partOfSpeech = parsed.partOfSpeech;
      if (typeof parsed.literalMeaning === 'string') literalMeaning = parsed.literalMeaning;
      if (typeof parsed.domainNotes === 'string') domainNotes = parsed.domainNotes;
      if (Array.isArray(parsed.alternatives)) {
        alternatives = parsed.alternatives.filter(
          (item): item is string => typeof item === 'string',
        );
      }
      contextualMeaning =
        typeof parsed.contextualMeaning === 'string' && parsed.contextualMeaning.trim()
          ? parsed.contextualMeaning
          : raw.trim();
    } else {
      contextualMeaning = raw.trim();
    }
  }

  const qa = verifyTranslationRigorousness({
    sourceText: word,
    maskedSource: word,
    rawTranslated: contextualMeaning,
    restoredTranslated: contextualMeaning,
    tokens: [],
    glossary,
    targetLang: config.targetLang,
  });

  const result: WordTranslationResult = {
    word,
    contextSentence,
    phonetic,
    partOfSpeech,
    contextualMeaning,
    literalMeaning,
    domainNotes,
    alternatives,
    qa,
    provider,
    cached: false,
  };

  if (cache && cacheKey) await cache.set(cacheKey, result);
  return result;
}

// ---------------------------------------------------------------------------
// 段落翻译
// ---------------------------------------------------------------------------

export async function translateParagraph(
  params: TranslateParagraphParams,
): Promise<ParagraphTranslationResult> {
  const {
    paragraph,
    prevContext,
    nextContext,
    config,
    glossary,
    retryFeedback,
    cache,
    httpFetcher,
  } = params;

  const provider = config.provider;
  const model = resolveModel(config);

  const { maskedText, tokens } = maskProtectedSpans(paragraph.text);

  const cacheKey = cache?.computeKey([
    'paragraph',
    provider,
    model,
    config.targetLang,
    config.domain,
    String(config.strictMode),
    config.includeContext ? prevContext ?? '' : '',
    config.includeContext ? nextContext ?? '' : '',
    maskedText,
    glossaryFingerprint(glossary),
  ]);

  // 已经处于「重译」流程时跳过缓存读取，避免拿回同一份不合格结果。
  if (!retryFeedback && cache && cacheKey) {
    const hit = await cache.get<ParagraphTranslationResult>(cacheKey);
    if (hit) return { ...hit, cached: true };
  }

  const system = buildRigorousSystemPrompt(config, glossary);
  const baseUser = buildUserPrompt({ maskedText, prevContext, nextContext, config });

  const runOnce = async (
    feedback?: string,
  ): Promise<{ raw: string; restored: string; qa: TranslationQAReport }> => {
    const user = feedback ? `${baseUser}\n\n${feedback}` : baseUser;
    const raw = await requestTranslation({
      config,
      system,
      user,
      maskedText,
      glossary,
      fetcher: httpFetcher,
    });
    const restored = restoreProtectedSpans(raw, tokens);
    const qa = verifyTranslationRigorousness({
      sourceText: paragraph.text,
      maskedSource: maskedText,
      rawTranslated: raw,
      restoredTranslated: restored,
      tokens: tokens as ProtectedToken[],
      glossary,
      targetLang: config.targetLang,
    });
    return { raw, restored, qa };
  };

  let attempt = retryFeedback
    ? await runOnce(buildRetryFeedbackPrompt(retryFeedback.previousOutput, retryFeedback.qa))
    : await runOnce();

  let notes: string | undefined = retryFeedback ? '已根据上一轮 QA 反馈重译' : undefined;

  if (
    config.strictMode &&
    !attempt.qa.passed &&
    provider !== 'demo-rigorous' &&
    !retryFeedback
  ) {
    const retry = await runOnce(buildRetryFeedbackPrompt(attempt.raw, attempt.qa));
    if (retry.qa.score >= attempt.qa.score) {
      attempt = retry;
      notes = '严格模式已自动纠错一轮';
    }
  }

  const result: ParagraphTranslationResult = {
    paragraphId: paragraph.id,
    pageNumber: paragraph.pageNumber,
    sourceText: paragraph.text,
    translatedText: attempt.restored,
    notes,
    qa: attempt.qa,
    provider,
    model,
    cached: false,
    translatedAt: Date.now(),
  };

  if (!retryFeedback && cache && cacheKey) {
    await cache.set(cacheKey, result);
  }

  return result;
}

/** 供上层复用的默认配置片段（避免调用方漏字段） */
export const DEFAULT_TRANSLATION_CONFIG: TranslationConfig = {
  provider: 'demo-rigorous',
  apiBaseUrl: '',
  apiKey: '',
  model: '',
  sourceLang: 'en',
  targetLang: 'zh-CN',
  domain: 'academic',
  temperature: 0.2,
  strictMode: true,
  maxConcurrency: 3,
  includeContext: true,
  useNativeProxy: false,
};
