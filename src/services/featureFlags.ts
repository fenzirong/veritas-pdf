/**
 * VeritasPDF - Modular feature registry & presets.
 *
 * Every panel / capability of the reader is gated behind one boolean in `FeatureFlags`.
 * This module is the single source of truth for:
 *   - the human readable catalog (Chinese labels + descriptions) used by the settings UI,
 *   - the three shipping presets (`minimal` / `academic` / `all`),
 *   - the merge helpers used when restoring persisted settings.
 */

import type { FeatureFlags } from '../types';

/* -------------------------------------------------------------------------- */
/* Types                                                                      */
/* -------------------------------------------------------------------------- */

export type FeatureCategory = 'reading' | 'translation' | 'ai-knowledge' | 'study';

export interface FeatureMeta {
  key: keyof FeatureFlags;
  category: FeatureCategory;
  label: string;
  description: string;
}

export interface FeaturePreset {
  label: string;
  description: string;
  flags: FeatureFlags;
}

/* -------------------------------------------------------------------------- */
/* Defaults                                                                   */
/* -------------------------------------------------------------------------- */

/** Full-featured default: every one of the 29 flags is on. */
export const DEFAULT_FEATURE_FLAGS: FeatureFlags = {
  annotations: true,
  wordTranslation: true,
  paragraphTranslation: true,
  fullDocTranslation: true,
  dualStyleCompare: true,
  translationQA: true,
  glossary: true,
  aiPaperAssistant: true,
  mindMap: true,
  citations: true,
  fullTextSearch: true,
  thumbnails: true,
  bookmarksAndStats: true,
  bilingualTts: true,
  eyeCareAndRotation: true,
  readingRuler: true,
  pomodoroTimer: true,
  inkDrawing: true,
  screenshotClip: true,
  cloudSync: true,
  vocabularyBook: true,
  autoScroll: true,
  studyTape: true,
  pdfMarginExpand: true,
  noteLayers: true,
  laserPointer: true,
  lassoAndShapes: true,
  audioNotes: true,
  stickers: true,
};

/* -------------------------------------------------------------------------- */
/* Catalog                                                                    */
/* -------------------------------------------------------------------------- */

export const FEATURE_CATALOG: readonly FeatureMeta[] = [
  {
    key: 'annotations',
    category: 'reading',
    label: '标注与批注',
    description: '高亮、下划线、删除线、区域框选与页边批注。',
  },
  {
    key: 'wordTranslation',
    category: 'translation',
    label: '单词翻译',
    description: '选中单词即查，结合上下文句子给出学术语义与备选译法。',
  },
  {
    key: 'paragraphTranslation',
    category: 'translation',
    label: '段落翻译',
    description: '整段精译，保留公式、引用与链接占位符不被破坏。',
  },
  {
    key: 'fullDocTranslation',
    category: 'translation',
    label: '全文翻译',
    description: '整篇文档并发翻译，支持暂停、续跑与缓存命中。',
  },
  {
    key: 'dualStyleCompare',
    category: 'translation',
    label: '严格/流畅对照',
    description: '同一段落并排展示严格模式与流畅模式两种译文。',
  },
  {
    key: 'translationQA',
    category: 'translation',
    label: '译文质检',
    description: '占位符、数字、术语一致性与长度异常自动校验并打分。',
  },
  {
    key: 'glossary',
    category: 'translation',
    label: '术语表',
    description: '全局与文档级术语锁定，保证专有名词译法统一。',
  },
  {
    key: 'aiPaperAssistant',
    category: 'ai-knowledge',
    label: 'AI 论文助手',
    description: '基于原文构建研究问题、方法、贡献与局限的结构化摘要。',
  },
  {
    key: 'mindMap',
    category: 'ai-knowledge',
    label: '思维导图',
    description: '自动生成章节与术语的层级脑图，支持跳回原文。',
  },
  {
    key: 'citations',
    category: 'ai-knowledge',
    label: '引文提取',
    description: '抽取参考文献并导出 BibTeX、GB/T 7714、APA、IEEE。',
  },
  {
    key: 'fullTextSearch',
    category: 'reading',
    label: '全文检索',
    description: '跨页搜索并高亮命中片段，支持上下文预览。',
  },
  {
    key: 'thumbnails',
    category: 'reading',
    label: '缩略图导航',
    description: '侧栏页面缩略图，快速翻页与定位图表。',
  },
  {
    key: 'bookmarksAndStats',
    category: 'reading',
    label: '书签与统计',
    description: '书签管理、阅读时长与已读页面统计。',
  },
  {
    key: 'bilingualTts',
    category: 'reading',
    label: '双语朗读',
    description: '原文、译文或双语交替朗读，支持逐段跟随。',
  },
  {
    key: 'eyeCareAndRotation',
    category: 'reading',
    label: '护眼与旋转',
    description: '暗色反色、护眼棕褐、高对比滤镜与页面旋转。',
  },
  {
    key: 'readingRuler',
    category: 'study',
    label: '阅读标尺',
    description: '聚焦当前行的横向标尺，降低串行阅读负担。',
  },
  {
    key: 'pomodoroTimer',
    category: 'study',
    label: '番茄钟',
    description: '专注计时与休息提醒，沉淀每日阅读节奏。',
  },
  {
    key: 'inkDrawing',
    category: 'study',
    label: '手写墨迹',
    description: '页面归一化坐标手写批注，支持撤销与按页清除。',
  },
  {
    key: 'noteLayers',
    category: 'study',
    label: '笔记图层',
    description: '主笔记 / 刷题解答 / 背书胶带三层独立显隐与锁定，互相不干扰。',
  },
  {
    key: 'pdfMarginExpand',
    category: 'study',
    label: '留白扩页',
    description: '为 PDF 页边与底部扩出可手写留白，支持康奈尔网格、点阵与横线纸面。',
  },
  {
    key: 'studyTape',
    category: 'study',
    label: '背书胶带',
    description: '用胶带遮住答案区，点按逐条显影，反复自测背诵。',
  },
  {
    key: 'lassoAndShapes',
    category: 'study',
    label: '套索与图形',
    description: '套索整块选中墨迹搬移、笔刷擦除，并支持矩形/椭圆/直线/箭头标注。',
  },
  {
    key: 'laserPointer',
    category: 'study',
    label: '激光笔',
    description: '讲解时以光点指示页面位置，松手自动淡出，不留永久痕迹。',
  },
  {
    key: 'audioNotes',
    category: 'study',
    label: '语音笔记',
    description: '为任意页面录制语音备忘，与手写标注同页归档并按页排序。',
  },
  {
    key: 'stickers',
    category: 'study',
    label: '学术贴纸',
    description: '重点、易错、必考、已掌握等十种学术贴纸随手盖章，复习状态一眼可见。',
  },
  {
    key: 'screenshotClip',
    category: 'study',
    label: '截图剪藏',
    description: '框选页面区域生成图片并附说明，沉淀为图文笔记。',
  },
  {
    key: 'vocabularyBook',
    category: 'study',
    label: '生词本',
    description: '把查过的词收入生词本，按掌握程度复习并统计复习次数。',
  },
  {
    key: 'cloudSync',
    category: 'study',
    label: '云同步',
    description: 'WebDAV 或 FTP 双向同步批注、术语表、生词本与手写墨迹，按 id 无冲突合并。',
  },
  {
    key: 'autoScroll',
    category: 'reading',
    label: '自动滚动',
    description: '按可调速度匀速滚动页面，解放双手连续精读长文。',
  },
];

/* -------------------------------------------------------------------------- */
/* Presets                                                                    */
/* -------------------------------------------------------------------------- */

function withFlags(enabled: readonly (keyof FeatureFlags)[]): FeatureFlags {
  const flags = { ...DEFAULT_FEATURE_FLAGS };
  for (const key of Object.keys(flags) as (keyof FeatureFlags)[]) flags[key] = false;
  for (const key of enabled) flags[key] = true;
  return flags;
}

export const FEATURE_PRESETS: Record<'minimal' | 'academic' | 'all', FeaturePreset> = {
  minimal: {
    label: '极简阅读',
    description: '零干扰阅读器：仅保留检索、缩略图、书签统计与护眼旋转，关闭全部重度面板。',
    flags: withFlags(['fullTextSearch', 'thumbnails', 'bookmarksAndStats', 'eyeCareAndRotation']),
  },
  academic: {
    label: '学术精读',
    description:
      '学术阅读 + 严谨翻译 + StarNote 笔记核心：标注、单词/段落/全文翻译、质检、术语表、引文、截图剪藏，图层、留白扩页、背书胶带与套索图形，以及生词本、云同步与自动滚动。',
    flags: withFlags([
      'annotations',
      'wordTranslation',
      'paragraphTranslation',
      'fullDocTranslation',
      'translationQA',
      'glossary',
      'citations',
      'fullTextSearch',
      'thumbnails',
      'bookmarksAndStats',
      'eyeCareAndRotation',
      'screenshotClip',
      'vocabularyBook',
      'cloudSync',
      'autoScroll',
      'noteLayers',
      'pdfMarginExpand',
      'studyTape',
      'lassoAndShapes',
    ]),
  },
  all: {
    label: '全部功能',
    description:
      '29 项功能全部开启，包含 AI 助手、思维导图、双语朗读、标尺、番茄钟、云同步与整套 StarNote 笔记工具。',
    flags: withFlags(Object.keys(DEFAULT_FEATURE_FLAGS) as (keyof FeatureFlags)[]),
  },
};

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

/** Merge a partial flag set over `DEFAULT_FEATURE_FLAGS`; non-boolean values are ignored. */
export function resolveFeatureFlags(partial?: Partial<FeatureFlags>): FeatureFlags {
  const resolved: FeatureFlags = { ...DEFAULT_FEATURE_FLAGS };
  if (!partial) return resolved;

  for (const key of Object.keys(resolved) as (keyof FeatureFlags)[]) {
    const value = partial[key];
    if (typeof value === 'boolean') resolved[key] = value;
  }
  return resolved;
}

/** Number of enabled flags. */
export function countEnabledFeatures(flags: FeatureFlags): number {
  let enabled = 0;
  for (const key of Object.keys(DEFAULT_FEATURE_FLAGS) as (keyof FeatureFlags)[]) {
    if (flags?.[key] === true) enabled += 1;
  }
  return enabled;
}
