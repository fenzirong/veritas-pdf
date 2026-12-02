/**
 * VeritasPDF — 严谨翻译右栏
 *
 * 六个 Tab：
 *  1. 段落翻译：逐段查看原文 / 译文 / 质检结论，单段翻译、带 QA 反馈的严谨重译，
 *     以及「双风格对照」——同段同时跑严谨直译与学术润色，A/B 并排打分对比。
 *  2. 全篇翻译：启动 / 暂停 / 恢复 / 取消长任务，进度与统计，双语预览与导出。
 *  3. AI精读：结构化精读速览 + 可溯源问答（每条结论都带 [P<n>] 页码引用）。
 *  4. 导图：把批注 / 术语聚合成可缩放、可跳页的思维导图（<MindMapPanel />）。
 *  5. 引用：元数据识别 + 四种引用格式生成 + 文末参考文献检索（<CitationsPanel />）。
 *  6. 严谨校验：全局质检汇总，按问题码定位到具体段落并一键跳转重译。
 *
 * 受控组件：任务编排、缓存与持久化都在上层（App / hooks）完成，这里只负责渲染与回调派发。
 * 配色全部走 index.css 的 --vp-* 设计令牌，因此 dark / light / sepia 三套主题自动跟随；
 * 桌面右栏与移动端底部抽屉共用同一份实现（md 断点以上贴边、以下为可拖拽面板样式）。
 */

import { useMemo, useState } from 'react';
import type { CSSProperties, KeyboardEvent, ReactNode } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeftRight,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  FileCode2,
  FileText,
  Languages,
  Loader2,
  Network,
  Pause,
  Play,
  Quote,
  RotateCcw,
  Rows3,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import type {
  DocumentQAMessage,
  DualTranslationComparison,
  ExtractedParagraph,
  FeatureFlags,
  FullDocJobStatus,
  FullDocTranslationProgress,
  GlossaryEntry,
  PaperDigest,
  ParagraphKind,
  ParagraphTranslationResult,
  PdfAnnotation,
  QAIssue,
  RightPanelTab,
  TranslationConfig,
  TranslationQAReport,
} from '../types';
import { resolveFeatureFlags } from '../services/featureFlags';
import { CitationsPanel } from './CitationsPanel';
import { MindMapPanel } from './MindMapPanel';
import { PaperAssistantPanel } from './PaperAssistantPanel';

/* -------------------------------------------------------------------------- */
/* Props                                                                       */
/* -------------------------------------------------------------------------- */

export interface TranslationPanelProps {
  activeTab: RightPanelTab;
  onTabChange: (tab: RightPanelTab) => void;

  docTitle: string;
  currentPage: number;

  /** 当前页的段落，顺序即阅读顺序 */
  pageParagraphs: ExtractedParagraph[];
  /** 整篇文档的段落，用于全篇进度与 QA 定位 */
  allParagraphs: ExtractedParagraph[];

  /** paragraphId -> 译文结果 */
  translations: Map<string, ParagraphTranslationResult>;
  /** 正在请求中的段落 id（局部 loading） */
  translatingIds: Set<string>;
  selectedParagraphId: string | null;

  fullDocProgress: FullDocTranslationProgress;

  onSelectParagraph: (p: ExtractedParagraph) => void;
  onTranslateParagraph: (p: ExtractedParagraph) => void;
  onRetranslateStrictly: (p: ExtractedParagraph, prev: ParagraphTranslationResult) => void;
  onTranslateCurrentPage: () => void;

  onStartFullDoc: () => void;
  onPauseFullDoc: () => void;
  onResumeFullDoc: () => void;
  onCancelFullDoc: () => void;

  onExportBilingualMarkdown: () => void;
  onExportBilingualHtml: () => void;

  onJumpToPage: (pageNumber: number) => void;

  /* ---- 逐段排版视图（可选：提供后在段落 / 全篇两个 Tab 头部出现入口按钮） ---- */
  /**
   * 打开全宽「逐段排版」阅读视图（`viewMode === 'bilingual-interleaved'`）。
   * 右栏宽度不足以呈现逐段交错版式，因此这里只负责派发跳转，排版由 `<main>` 承担。
   */
  onOpenInterleavedView?: () => void;

  /* ---- AI 精读（可选，缺省时该 Tab 显示配置提示） ---- */
  config?: TranslationConfig;
  digest?: PaperDigest | null;
  onDigestChange?: (digest: PaperDigest | null) => void;
  qaMessages?: DocumentQAMessage[];
  onQaMessagesChange?: (messages: DocumentQAMessage[]) => void;
  onExportStudyNote?: () => void;

  /* ---- 双风格对照（可选） ---- */
  /** paragraphId -> 严谨直译 / 学术润色 的 A/B 结果 */
  comparisons?: Map<string, DualTranslationComparison>;
  /** 正在生成对照的段落 id */
  comparingIds?: Set<string>;
  onCompareParagraph?: (p: ExtractedParagraph) => void;

  /* ---- 导图 / 引用（可选：缺省时两个新 Tab 以空数据渲染，不会崩） ---- */
  /** 全文档批注，喂给 <MindMapPanel /> 聚合成树。 */
  annotations?: PdfAnnotation[];
  /** 术语表条目，喂给 <MindMapPanel /> 作为「术语」节点来源。 */
  glossary?: GlossaryEntry[];

  /* ---- 模块化功能开关（可选：缺省时按满配解析，行为与之前一致） ---- */
  /** 上层持久化的功能开关；缺省 / 缺失字段回落到 `DEFAULT_FEATURE_FLAGS`。 */
  features?: FeatureFlags;
}

/* -------------------------------------------------------------------------- */
/* 设计令牌与常量                                                               */
/* -------------------------------------------------------------------------- */

type Tone = 'ok' | 'warn' | 'danger' | 'accent' | 'muted';

const TONE_VAR: Record<Tone, string> = {
  ok: '--vp-ok',
  warn: '--vp-warn',
  danger: '--vp-danger',
  accent: '--vp-accent',
  muted: '--vp-text-muted',
};

/** 语义色胶囊：底色/描边/文字都从主题令牌派生，随 dark / light / sepia 自动切换 */
function toneStyle(tone: Tone): CSSProperties {
  if (tone === 'muted') {
    return {
      color: 'var(--vp-text-muted)',
      background: 'var(--vp-surface-2)',
      borderColor: 'var(--vp-border)',
    };
  }
  const token = `var(${TONE_VAR[tone]})`;
  return {
    color: token,
    background: `color-mix(in srgb, ${token} 14%, transparent)`,
    borderColor: `color-mix(in srgb, ${token} 36%, transparent)`,
  };
}

const EMPTY_PROGRESS: FullDocTranslationProgress = {
  status: 'idle',
  totalParagraphs: 0,
  completedParagraphs: 0,
  cachedHits: 0,
  failedParagraphs: 0,
  qaWarnings: 0,
  currentPage: 1,
  startedAt: null,
};

/** 可选 props 的稳定空值：避免每次渲染新建引用，破坏 memo / effect 依赖 */
const EMPTY_QA_MESSAGES: readonly DocumentQAMessage[] = [];
const EMPTY_COMPARISONS = new Map<string, DualTranslationComparison>();
const EMPTY_ID_SET = new Set<string>();
/** 导图 Tab 的稳定空数组（只读消费，子面板不会就地改写） */
const EMPTY_ANNOTATIONS: PdfAnnotation[] = [];
const EMPTY_GLOSSARY: GlossaryEntry[] = [];
const noop = (): void => {};
const noopDigestChange = noop;
const noopMessagesChange = noop;

const KIND_LABEL: Record<ParagraphKind, string> = {
  heading: '标题',
  body: '正文',
  caption: '图表说明',
  footnote: '脚注',
  formula: '公式',
  list: '列表',
};

const KIND_TONE: Record<ParagraphKind, Tone> = {
  heading: 'accent',
  body: 'muted',
  caption: 'accent',
  footnote: 'muted',
  formula: 'warn',
  list: 'ok',
};

const STATUS_LABEL: Record<FullDocJobStatus, string> = {
  idle: '待启动',
  running: '翻译中',
  paused: '已暂停',
  completed: '已完成',
  cancelled: '已取消',
  error: '出错',
};

const STATUS_TONE: Record<FullDocJobStatus, Tone> = {
  idle: 'muted',
  running: 'ok',
  paused: 'warn',
  completed: 'ok',
  cancelled: 'muted',
  error: 'danger',
};

const TABS: ReadonlyArray<{ id: RightPanelTab; label: string; icon: ReactNode }> = [
  { id: 'paragraph', label: '段落翻译', icon: <Languages className="size-3.5" aria-hidden /> },
  { id: 'fulldoc', label: '全篇翻译', icon: <FileText className="size-3.5" aria-hidden /> },
  { id: 'assistant', label: 'AI精读', icon: <Sparkles className="size-3.5" aria-hidden /> },
  { id: 'mindmap', label: '导图', icon: <Network className="size-3.5" aria-hidden /> },
  { id: 'citations', label: '引用', icon: <Quote className="size-3.5" aria-hidden /> },
  { id: 'qa', label: '严谨校验', icon: <ShieldCheck className="size-3.5" aria-hidden /> },
];

/** Tab → 功能开关映射：右栏每个 Tab 都由恰好一个 `FeatureFlags` 布尔值控制可见性。 */
const TAB_FLAG: Record<RightPanelTab, keyof FeatureFlags> = {
  paragraph: 'paragraphTranslation',
  fulldoc: 'fullDocTranslation',
  assistant: 'aiPaperAssistant',
  mindmap: 'mindMap',
  citations: 'citations',
  qa: 'translationQA',
};

type QaFilter = 'all' | 'issues';

function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

function percent(completed: number, total: number): number {
  if (total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((completed / total) * 100)));
}

/** 质检结果的视觉分级：通过 = ok，可疑 = warn，严重 = danger */
function qaTone(qa: TranslationQAReport): Tone {
  if (qa.passed) return 'ok';
  return qa.score >= 60 ? 'warn' : 'danger';
}

function hasBlockingIssues(qa: TranslationQAReport): boolean {
  return !qa.passed || qa.issues.length > 0;
}

function severityTone(issue: QAIssue): Tone {
  return issue.severity === 'error' ? 'danger' : 'warn';
}

function paragraphLabel(p: ExtractedParagraph): string {
  return `第 ${p.pageNumber} 页 · 第 ${p.indexOnPage + 1} 段`;
}

function truncate(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/* -------------------------------------------------------------------------- */
/* 原子组件                                                                     */
/* -------------------------------------------------------------------------- */

function Badge({
  children,
  tone = 'muted',
  title,
  className,
  style,
}: {
  children: ReactNode;
  tone?: Tone;
  title?: string;
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <span
      title={title}
      className={cx('vp-chip shrink-0 text-[11px] leading-4', className)}
      style={{ ...toneStyle(tone), ...style }}
    >
      {children}
    </span>
  );
}

function QaBadge({
  qa,
  expanded,
  onToggle,
}: {
  qa: TranslationQAReport;
  expanded: boolean;
  onToggle: () => void;
}) {
  const tone = qaTone(qa);
  return (
    <button
      type="button"
      onClick={(event) => {
        event.stopPropagation();
        onToggle();
      }}
      aria-expanded={expanded}
      aria-label={`${qa.passed ? '严谨通过' : '需复核'}，得分 ${qa.score}，${qa.issues.length} 条问题`}
      title={qa.issues.length > 0 ? '展开 / 收起质检明细' : '无质检问题'}
      className={cx(
        'vp-chip vp-tabular shrink-0 text-[11px] leading-4 font-semibold',
        qa.issues.length === 0 ? 'cursor-default' : 'cursor-pointer',
      )}
      style={toneStyle(tone)}
    >
      {qa.passed ? (
        <ShieldCheck className="size-3" aria-hidden />
      ) : (
        <AlertTriangle className="size-3" aria-hidden />
      )}
      <span>
        {qa.passed ? '严谨通过' : '需复核'} {qa.score}
      </span>
      {qa.issues.length > 0 ? (
        <>
          <span className="opacity-70">· {qa.issues.length}</span>
          <ChevronDown
            className={cx('size-3 transition-transform', expanded && 'rotate-180')}
            aria-hidden
          />
        </>
      ) : null}
    </button>
  );
}

function QaIssueList({ issues }: { issues: QAIssue[] }) {
  if (issues.length === 0) return null;
  return (
    <ul
      className="mt-2 flex flex-col gap-1.5 rounded-lg border p-2"
      style={{ borderColor: 'var(--vp-border-soft)', background: 'var(--vp-bg-soft)' }}
    >
      {issues.map((issue, index) => (
        <li key={`${issue.code}-${index}`} className="flex items-start gap-1.5 text-[11px] leading-relaxed">
          <Badge tone={severityTone(issue)}>{issue.severity === 'error' ? '错误' : '警告'}</Badge>
          <div className="min-w-0">
            <span className="vp-text-muted font-mono text-[10px] tracking-tight">{issue.code}</span>
            <p>{issue.message}</p>
            {issue.detail ? (
              <p className="vp-text-muted mt-0.5 font-mono text-[10px] break-words">{issue.detail}</p>
            ) : null}
          </div>
        </li>
      ))}
    </ul>
  );
}

function StatTile({
  label,
  value,
  tone = 'muted',
  hint,
}: {
  label: string;
  value: ReactNode;
  tone?: Tone;
  hint?: string;
}) {
  const valueColor =
    tone === 'muted'
      ? 'var(--vp-text)'
      : `var(${TONE_VAR[tone]})`;
  return (
    <div
      className="rounded-lg border px-2 py-1.5"
      style={{ borderColor: 'var(--vp-border-soft)', background: 'var(--vp-surface-2)' }}
      title={hint}
    >
      <p className="vp-text-muted text-[10px] font-semibold tracking-wide uppercase">{label}</p>
      <p
        className="vp-tabular mt-0.5 text-[15px] leading-tight font-semibold"
        style={{ color: valueColor }}
      >
        {value}
      </p>
    </div>
  );
}

function ActionButton({
  children,
  onClick,
  variant = 'ghost',
  disabled,
  busy,
  title,
  className,
}: {
  children: ReactNode;
  onClick: () => void;
  variant?: 'primary' | 'ghost' | 'danger';
  disabled?: boolean;
  busy?: boolean;
  title?: string;
  className?: string;
}) {
  const variantClass =
    variant === 'primary'
      ? 'vp-btn-primary'
      : variant === 'danger'
        ? 'vp-btn-danger'
        : 'vp-btn-ghost';
  return (
    <button
      type="button"
      onClick={(event) => {
        event.stopPropagation();
        onClick();
      }}
      disabled={disabled || busy}
      title={title}
      className={cx('vp-btn text-[11.5px]', variantClass, className)}
    >
      {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : null}
      {children}
    </button>
  );
}

/* -------------------------------------------------------------------------- */
/* 逐段排版：原文（保留 ParagraphKind 层级）+ 紧贴其下的译文块                    */
/* -------------------------------------------------------------------------- */

/**
 * 段落类型 → 原文排版。层级必须靠字号 / 字重 / 斜体 / 等宽 / 缩进来表达，
 * 这样右栏里的原文读起来仍像一份文档，而不是一串等值的卡片文本。
 */
const KIND_SOURCE_CLASS: Record<ParagraphKind, string> = {
  heading: 'text-[14.5px] leading-snug font-semibold',
  body: 'text-[12.5px] leading-relaxed',
  caption: 'text-[11.5px] leading-snug italic',
  footnote: 'text-[11px] leading-snug',
  formula: 'text-[12.5px] leading-relaxed font-mono text-center',
  list: 'text-[12.5px] leading-relaxed',
};

/** 段落类型 → 译文排版：与原文同级，但标题略收半档，避免译文比原文更抢眼。 */
const KIND_TARGET_CLASS: Record<ParagraphKind, string> = {
  heading: 'text-[14px] leading-snug font-semibold',
  body: 'text-[12.5px] leading-relaxed',
  caption: 'text-[11.5px] leading-snug italic',
  footnote: 'text-[11px] leading-snug',
  formula: 'text-[12.5px] leading-relaxed font-mono text-center',
  list: 'text-[12.5px] leading-relaxed',
};

/** 原文颜色：标题用正文色，脚注/图表说明偏柔和，与译文形成主次。 */
function sourceTextColor(kind: ParagraphKind): string {
  if (kind === 'heading') return 'var(--vp-text)';
  if (kind === 'footnote' || kind === 'caption') return 'var(--vp-text-muted)';
  return 'var(--vp-text-soft)';
}

/**
 * 渲染单个原段落，并把译文块**直接挂在原段落下方**（`border-l-2 border-indigo-400/75`），
 * 于是「原文 → 译文」按阅读顺序自上而下排列，逐段交错版式在窄栏里也成立。
 */
function ParagraphInterleavedBlock({
  paragraph,
  result,
  busy,
  showHeadingRule,
}: {
  paragraph: ExtractedParagraph;
  result?: ParagraphTranslationResult;
  busy: boolean;
  /** 标题段左侧加一条竖线，强化章节起点 */
  showHeadingRule?: boolean;
}) {
  const kind = paragraph.kind;
  const isList = kind === 'list';
  const isHeading = kind === 'heading';

  return (
    <div className="min-w-0">
      {/* 原文：列表段加圆点并整体缩进，公式段居中，标题段加粗放大 */}
      <div
        className={cx(
          'flex min-w-0 gap-1.5',
          isHeading && showHeadingRule && 'border-l-2 pl-2',
        )}
        style={
          isHeading && showHeadingRule
            ? { borderColor: `color-mix(in srgb, var(--vp-accent) 55%, transparent)` }
            : undefined
        }
      >
        {isList ? (
          <span
            className="mt-[0.45em] size-1.5 shrink-0 rounded-full"
            style={{ background: 'var(--vp-accent)' }}
            aria-hidden
          />
        ) : null}
        <p
          className={cx(
            'min-w-0 flex-1 break-words whitespace-pre-wrap',
            KIND_SOURCE_CLASS[kind],
            isList && 'pl-1',
            !isHeading && 'vp-text-soft',
          )}
          style={{ color: sourceTextColor(kind) }}
        >
          {paragraph.text}
        </p>
      </div>

      {/* 译文：紧贴原段落下方，左侧靛蓝色细条把「译文 ≠ 原文」标出来 */}
      {result ? (
        <div className="mt-1.5 border-l-2 border-indigo-400/75 pl-2.5">
          <p
            className={cx('break-words whitespace-pre-wrap', KIND_TARGET_CLASS[kind])}
            style={{ color: 'var(--vp-text)' }}
          >
            {result.translatedText}
          </p>
          {result.notes ? (
            <p
              className="mt-1 border-l-2 pl-2 text-[10.5px] leading-relaxed"
              style={{ borderColor: 'var(--vp-border)', color: 'var(--vp-text-muted)' }}
            >
              {result.notes}
            </p>
          ) : null}
        </div>
      ) : busy ? (
        <p
          className="mt-1.5 flex items-center gap-1 border-l-2 border-indigo-400/75 pl-2.5 text-[11px]"
          style={{ color: 'var(--vp-accent-text)' }}
        >
          <Loader2 className="size-3 animate-spin" aria-hidden />
          正在翻译该段…
        </p>
      ) : null}
    </div>
  );
}

/** 段落 / 全篇两个 Tab 头部共用的「逐段排版视图」入口。 */
function InterleavedViewButton({ onOpen }: { onOpen: () => void }) {
  return (
    <ActionButton
      variant="ghost"
      onClick={onOpen}
      title="打开全宽逐段排版视图：每段原文下方紧跟译文，保留标题 / 列表 / 公式层级"
      className="gap-1 border-indigo-400/60 text-indigo-300"
    >
      <Rows3 className="size-3.5" aria-hidden />
      逐段排版视图
    </ActionButton>
  );
}

/* -------------------------------------------------------------------------- */
/* AI 精读：未注入配置时的降级态                                                */
/* -------------------------------------------------------------------------- */

function AssistantUnavailable() {
  return (
    <div
      id="translation-panel-assistant"
      role="tabpanel"
      aria-labelledby="translation-tab-assistant"
      className="flex min-h-0 flex-1 flex-col"
    >
      <div className="mt-10 flex flex-col items-center gap-2 px-5 text-center">
        <Sparkles className="size-7" style={{ color: 'var(--vp-accent)', opacity: 0.65 }} aria-hidden />
        <p className="text-xs" style={{ color: 'var(--vp-text-soft)' }}>
          AI 精读尚未接入翻译配置。
        </p>
        <p className="vp-text-muted text-[11px] leading-relaxed">
          打开设置面板填入模型与 API Key 后，这里会生成结构化精读速览（研究问题 / 方法 / 贡献 /
          量化发现 / 局限），并支持带页码溯源的追问。
        </p>
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* 双风格对照：A/B 卡片                                                        */
/* -------------------------------------------------------------------------- */

const COMPARE_VARIANT: ReadonlyArray<{
  key: 'strictResult' | 'fluentResult';
  label: string;
  hint: string;
  tone: Tone;
}> = [
  {
    key: 'strictResult',
    label: '严谨直译',
    hint: '逐字忠实原文，术语锁定、占位符零漂移',
    tone: 'accent',
  },
  {
    key: 'fluentResult',
    label: '学术润色',
    hint: '中文语序重排，可读性优先，仍受术语表约束',
    tone: 'ok',
  },
];

function ComparisonPane({
  variant,
  result,
}: {
  variant: (typeof COMPARE_VARIANT)[number];
  result: ParagraphTranslationResult;
}) {
  const tone = qaTone(result.qa);
  return (
    <div
      className="flex min-w-0 flex-col rounded-lg border p-2"
      style={{
        borderColor: `color-mix(in srgb, var(${TONE_VAR[variant.tone]}) 30%, var(--vp-border))`,
        background: `color-mix(in srgb, var(${TONE_VAR[variant.tone]}) 5%, var(--vp-surface-2))`,
      }}
    >
      <div className="flex items-center gap-1">
        <Badge tone={variant.tone}>{variant.label}</Badge>
        <Badge
          tone={tone}
          className="vp-tabular ml-auto"
          title={`${variant.label} · ${result.qa.passed ? '质检通过' : '需复核'} · 得分 ${result.qa.score}`}
        >
          {result.qa.passed ? (
            <ShieldCheck className="size-3" aria-hidden />
          ) : (
            <AlertTriangle className="size-3" aria-hidden />
          )}
          {result.qa.score}
        </Badge>
      </div>
      <p className="mt-1.5 text-[12.5px] leading-relaxed break-words whitespace-pre-wrap">
        {result.translatedText}
      </p>
      <p className="vp-text-muted mt-1 text-[10px] leading-snug">{variant.hint}</p>
    </div>
  );
}

function ComparisonCard({ comparison }: { comparison: DualTranslationComparison }) {
  const [expanded, setExpanded] = useState(false);
  const strictScore = comparison.strictResult.qa.score;
  const fluentScore = comparison.fluentResult.qa.score;
  const delta = fluentScore - strictScore;

  return (
    <section
      className="mt-2 rounded-lg border p-2"
      style={{ borderColor: 'var(--vp-border)', background: 'var(--vp-bg-soft)' }}
      aria-label="双风格对照结果"
    >
      <div className="flex flex-wrap items-center gap-1">
        <ArrowLeftRight className="size-3.5" style={{ color: 'var(--vp-accent-text)' }} aria-hidden />
        <span className="text-[11px] font-semibold">双风格对照</span>
        <span className="vp-text-muted vp-tabular text-[10px]">
          {delta === 0
            ? '两版质检得分相同'
            : delta > 0
              ? `润色版 +${delta} 分`
              : `直译版 +${Math.abs(delta)} 分`}
        </span>
        <button
          type="button"
          className="vp-btn vp-btn-ghost ml-auto h-5 px-1 text-[10px]"
          onClick={(event) => {
            event.stopPropagation();
            setExpanded((value) => !value);
          }}
        >
          {expanded ? '收起全文' : '展开全文'}
          <ChevronDown
            className={cx('size-3 transition-transform', expanded && 'rotate-180')}
            aria-hidden
          />
        </button>
      </div>

      <div className={cx('mt-1.5 grid gap-1.5 sm:grid-cols-2', !expanded && 'max-h-40 overflow-hidden')}>
        {COMPARE_VARIANT.map((variant) => (
          <ComparisonPane key={variant.key} variant={variant} result={comparison[variant.key]} />
        ))}
      </div>
    </section>
  );
}

/* -------------------------------------------------------------------------- */
/* 主组件                                                                       */
/* -------------------------------------------------------------------------- */

export function TranslationPanel({
  activeTab,
  onTabChange,
  docTitle,
  currentPage,
  pageParagraphs,
  allParagraphs,
  translations,
  translatingIds,
  selectedParagraphId,
  fullDocProgress,
  onSelectParagraph,
  onTranslateParagraph,
  onRetranslateStrictly,
  onTranslateCurrentPage,
  onStartFullDoc,
  onPauseFullDoc,
  onResumeFullDoc,
  onCancelFullDoc,
  onExportBilingualMarkdown,
  onExportBilingualHtml,
  onJumpToPage,
  onOpenInterleavedView,
  config,
  digest,
  onDigestChange,
  qaMessages,
  onQaMessagesChange,
  onExportStudyNote,
  comparisons,
  comparingIds,
  onCompareParagraph,
  annotations,
  glossary,
  features,
}: TranslationPanelProps) {
  const progress = fullDocProgress ?? EMPTY_PROGRESS;

  /** 合并后的功能开关：未注入 / 缺字段一律回落到默认满配。 */
  const flags = useMemo(() => resolveFeatureFlags(features), [features]);

  /** 可见 Tab：按 `TAB_FLAG` 逐个查开关，关掉的功能整块消失。 */
  const visibleTabs = useMemo(() => TABS.filter((tab) => flags[TAB_FLAG[tab.id]]), [flags]);

  /** 内容区同样跟随开关：某个 Tab 被关掉后即便仍是 `activeTab` 也不渲染面板。 */
  const isTabEnabled = useMemo(
    () => (id: RightPanelTab): boolean => flags[TAB_FLAG[id]],
    [flags],
  );

  /** paragraphId -> paragraph，用于 QA 面板反查原文与页码 */
  const paragraphById = useMemo(() => {
    const map = new Map<string, ExtractedParagraph>();
    for (const paragraph of allParagraphs) map.set(paragraph.id, paragraph);
    return map;
  }, [allParagraphs]);

  const translatedResults = useMemo(() => Array.from(translations.values()), [translations]);

  const pageTranslatedCount = useMemo(() => {
    let count = 0;
    for (const paragraph of pageParagraphs) {
      if (translations.has(paragraph.id)) count += 1;
    }
    return count;
  }, [pageParagraphs, translations]);

  /** 按页分组（升序），供全篇预览使用 */
  const pages = useMemo(() => {
    const grouped = new Map<number, ExtractedParagraph[]>();
    for (const paragraph of allParagraphs) {
      const bucket = grouped.get(paragraph.pageNumber);
      if (bucket) bucket.push(paragraph);
      else grouped.set(paragraph.pageNumber, [paragraph]);
    }
    return Array.from(grouped.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([pageNumber, paragraphs]) => ({
        pageNumber,
        paragraphs: paragraphs.slice().sort((a, b) => a.indexOnPage - b.indexOnPage),
      }));
  }, [allParagraphs]);

  const qaSummary = useMemo(() => {
    let passed = 0;
    let scoreSum = 0;
    let errorCount = 0;
    let warningCount = 0;
    for (const result of translatedResults) {
      if (result.qa.passed) passed += 1;
      scoreSum += result.qa.score;
      for (const issue of result.qa.issues) {
        if (issue.severity === 'error') errorCount += 1;
        else warningCount += 1;
      }
    }
    const total = translatedResults.length;
    return {
      total,
      passed,
      passRate: total > 0 ? Math.round((passed / total) * 100) : 0,
      avgScore: total > 0 ? scoreSum / total : 0,
      errorCount,
      warningCount,
      issueCount: errorCount + warningCount,
    };
  }, [translatedResults]);

  const progressPercent = percent(progress.completedParagraphs, progress.totalParagraphs);
  const dueCount = progress.totalParagraphs || allParagraphs.length;
  const canStart = dueCount > 0 && progress.status !== 'running' && progress.status !== 'paused';
  const canPause = progress.status === 'running';
  const canResume = progress.status === 'paused';
  const canCancel = progress.status === 'running' || progress.status === 'paused';
  const hasTranslations = translations.size > 0;

  return (
    <div
      className="vp-surface vp-sheet-panel flex h-full min-h-0 flex-col overflow-hidden rounded-t-2xl border shadow-xl md:rounded-none md:border-0 md:border-l md:shadow-none"
      style={{ borderColor: 'var(--vp-border)' }}
    >
      {/* 移动端底部抽屉把手 */}
      <div
        className="mx-auto mt-1.5 h-1 w-10 shrink-0 rounded-full md:hidden"
        style={{ background: 'var(--vp-border)' }}
        aria-hidden
      />

      {/* 标题 */}
      <header className="shrink-0 px-3 pt-2 pb-1.5 md:px-3.5">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <h2 className="flex items-center gap-1.5 text-[13px] font-semibold">
              <ShieldCheck className="size-4 shrink-0" style={{ color: 'var(--vp-ok)' }} aria-hidden />
              严谨翻译
            </h2>
            <p className="vp-text-muted mt-0.5 truncate text-[11px]" title={docTitle}>
              {docTitle || '未命名文档'} · 第 {currentPage} 页
            </p>
          </div>
          <Badge tone="muted" title="已翻译段落数">
            <span className="vp-tabular">已译 {translations.size}</span>
          </Badge>
        </div>
      </header>

      {/* Tab 栏：窄面板下横向滚动，绝不把 6 个 Tab 挤成省略号 */}
      <div
        role="tablist"
        aria-label="翻译面板"
        className="flex shrink-0 gap-1 overflow-x-auto overscroll-x-contain border-b px-1.5 pt-1 pb-1.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        style={{ borderColor: 'var(--vp-border-soft)' }}
      >
        {visibleTabs.map((tab) => {
          const selected = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              id={`translation-tab-${tab.id}`}
              aria-selected={selected}
              aria-controls={`translation-panel-${tab.id}`}
              onClick={() => onTabChange(tab.id)}
              title={tab.label}
              className="vp-btn vp-btn-ghost relative shrink-0 grow basis-auto gap-1 overflow-hidden whitespace-nowrap px-1.5 py-1.5 text-[11px]"
              style={
                selected
                  ? {
                      background: 'var(--vp-surface-2)',
                      color: 'var(--vp-accent-text)',
                      borderColor: 'var(--vp-border)',
                    }
                  : undefined
              }
            >
              {tab.icon}
              <span className="truncate">{tab.label}</span>
              {tab.id === 'qa' && qaSummary.issueCount > 0 ? (
                <span
                  className="vp-tabular ml-0.5 rounded-full px-1 text-[10px] font-semibold"
                  style={{
                    color: 'var(--vp-danger)',
                    background: 'color-mix(in srgb, var(--vp-danger) 16%, transparent)',
                  }}
                >
                  {qaSummary.issueCount}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>

      {/* Tab 内容 */}
      <div className="flex min-h-0 flex-1 flex-col">
        {activeTab === 'paragraph' && isTabEnabled('paragraph') ? (
          <ParagraphTabView
            pageParagraphs={pageParagraphs}
            translations={translations}
            translatingIds={translatingIds}
            selectedParagraphId={selectedParagraphId}
            currentPage={currentPage}
            pageTranslatedCount={pageTranslatedCount}
            onSelectParagraph={onSelectParagraph}
            onTranslateParagraph={onTranslateParagraph}
            onRetranslateStrictly={onRetranslateStrictly}
            onTranslateCurrentPage={onTranslateCurrentPage}
            onOpenInterleavedView={onOpenInterleavedView}
            comparisons={comparisons}
            comparingIds={comparingIds}
            onCompareParagraph={onCompareParagraph}
            enableDualStyleCompare={flags.dualStyleCompare}
            enableQa={flags.translationQA}
          />
        ) : null}

        {activeTab === 'fulldoc' && isTabEnabled('fulldoc') ? (
          <FullDocTabView
            progress={progress}
            progressPercent={progressPercent}
            dueCount={dueCount}
            pages={pages}
            translations={translations}
            hasTranslations={hasTranslations}
            canStart={canStart}
            canPause={canPause}
            canResume={canResume}
            canCancel={canCancel}
            onStartFullDoc={onStartFullDoc}
            onPauseFullDoc={onPauseFullDoc}
            onResumeFullDoc={onResumeFullDoc}
            onCancelFullDoc={onCancelFullDoc}
            onExportBilingualMarkdown={onExportBilingualMarkdown}
            onExportBilingualHtml={onExportBilingualHtml}
            onJumpToPage={onJumpToPage}
            onSelectParagraph={onSelectParagraph}
            onOpenInterleavedView={onOpenInterleavedView}
          />
        ) : null}

        {activeTab === 'assistant' && isTabEnabled('assistant') ? (
          config ? (
            <div id="translation-panel-assistant" role="tabpanel" aria-labelledby="translation-tab-assistant" className="flex min-h-0 flex-1 flex-col">
              <PaperAssistantPanel
                docTitle={docTitle}
                paragraphs={allParagraphs}
                config={config}
                digest={digest ?? null}
                onDigestChange={onDigestChange ?? noopDigestChange}
                messages={qaMessages ? qaMessages.slice() : EMPTY_QA_MESSAGES.slice()}
                onMessagesChange={onQaMessagesChange ?? noopMessagesChange}
                onJumpToPage={onJumpToPage}
                onExportStudyNote={onExportStudyNote ?? noop}
              />
            </div>
          ) : (
            <AssistantUnavailable />
          )
        ) : null}

        {activeTab === 'mindmap' && isTabEnabled('mindmap') ? (
          <div
            id="translation-panel-mindmap"
            role="tabpanel"
            aria-labelledby="translation-tab-mindmap"
            className="flex min-h-0 flex-1 flex-col overflow-hidden"
          >
            <MindMapPanel
              docTitle={docTitle}
              annotations={annotations ?? EMPTY_ANNOTATIONS}
              glossary={glossary ?? EMPTY_GLOSSARY}
              onJumpToPage={onJumpToPage}
            />
          </div>
        ) : null}

        {activeTab === 'citations' && isTabEnabled('citations') ? (
          <div
            id="translation-panel-citations"
            role="tabpanel"
            aria-labelledby="translation-tab-citations"
            className="flex min-h-0 flex-1 flex-col overflow-hidden"
          >
            <CitationsPanel docTitle={docTitle} paragraphs={allParagraphs} />
          </div>
        ) : null}

        {activeTab === 'qa' && isTabEnabled('qa') ? (
          <QaTabView
            summary={qaSummary}
            results={translatedResults}
            paragraphById={paragraphById}
            onJumpToPage={onJumpToPage}
            onSelectParagraph={onSelectParagraph}
            onRetranslateStrictly={onRetranslateStrictly}
          />
        ) : null}
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Tab 1：段落翻译                                                              */
/* -------------------------------------------------------------------------- */

interface ParagraphTabProps {
  pageParagraphs: ExtractedParagraph[];
  translations: Map<string, ParagraphTranslationResult>;
  translatingIds: Set<string>;
  selectedParagraphId: string | null;
  currentPage: number;
  pageTranslatedCount: number;
  onSelectParagraph: (p: ExtractedParagraph) => void;
  onTranslateParagraph: (p: ExtractedParagraph) => void;
  onRetranslateStrictly: (p: ExtractedParagraph, prev: ParagraphTranslationResult) => void;
  onTranslateCurrentPage: () => void;
  /** 提供时在页头渲染「逐段排版视图」入口。 */
  onOpenInterleavedView?: () => void;
  comparisons?: Map<string, DualTranslationComparison>;
  comparingIds?: Set<string>;
  onCompareParagraph?: (p: ExtractedParagraph) => void;
  /** `flags.dualStyleCompare`：关掉时隐藏「双风格对照」按钮与已生成的 A/B 卡片。 */
  enableDualStyleCompare: boolean;
  /** `flags.translationQA`：关掉时隐藏质检徽章、质检明细与「严谨重试」入口。 */
  enableQa: boolean;
}

function ParagraphTabView({
  pageParagraphs,
  translations,
  translatingIds,
  selectedParagraphId,
  currentPage,
  pageTranslatedCount,
  onSelectParagraph,
  onTranslateParagraph,
  onRetranslateStrictly,
  onTranslateCurrentPage,
  onOpenInterleavedView,
  comparisons,
  comparingIds,
  onCompareParagraph,
  enableDualStyleCompare,
  enableQa,
}: ParagraphTabProps) {
  const [expandedQa, setExpandedQa] = useState<Record<string, boolean>>({});

  const pageBusy = useMemo(
    () => pageParagraphs.some((paragraph) => translatingIds.has(paragraph.id)),
    [pageParagraphs, translatingIds],
  );

  const toggleQa = (id: string) => setExpandedQa((prev) => ({ ...prev, [id]: !prev[id] }));

  return (
    <div
      id="translation-panel-paragraph"
      role="tabpanel"
      aria-labelledby="translation-tab-paragraph"
      className="flex min-h-0 flex-1 flex-col"
    >
      {/* 页头：段落统计 + 批量翻译 */}
      <div
        className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b px-2.5 py-1.5"
        style={{ borderColor: 'var(--vp-border-soft)' }}
      >
        <p className="vp-text-muted text-[11px] leading-tight">
          第 <span className="vp-tabular font-semibold" style={{ color: 'var(--vp-text)' }}>{currentPage}</span> 页 · 共{' '}
          <span className="vp-tabular font-semibold" style={{ color: 'var(--vp-text)' }}>{pageParagraphs.length}</span> 段 · 已译{' '}
          <span className="vp-tabular font-semibold" style={{ color: 'var(--vp-ok)' }}>{pageTranslatedCount}</span>
        </p>
        <div className="flex flex-wrap items-center gap-1.5">
          {onOpenInterleavedView ? (
            <InterleavedViewButton onOpen={onOpenInterleavedView} />
          ) : null}
          <ActionButton
            variant="primary"
            onClick={onTranslateCurrentPage}
            disabled={pageParagraphs.length === 0}
            busy={pageBusy}
            title="按阅读顺序翻译当前页所有段落（已缓存的段落不会重复请求）"
          >
            <Languages className="size-3.5" aria-hidden />
            翻译当前页全部段落
          </ActionButton>
        </div>
      </div>

      <div className="vp-scroll min-h-0 flex-1 overflow-y-auto px-2 py-2">
        {pageParagraphs.length === 0 ? (
          <p className="vp-text-muted mt-10 px-4 text-center text-xs leading-relaxed">
            当前页没有可翻译的段落。换页后再试，或用选择工具手动框选段落。
          </p>
        ) : (
          <ul className="flex flex-col gap-2">
            {pageParagraphs.map((paragraph) => {
              const result = translations.get(paragraph.id);
              const busy = translatingIds.has(paragraph.id);
              const selected = selectedParagraphId === paragraph.id;
              const qaExpanded = Boolean(expandedQa[paragraph.id]);
              // 质检关闭时既不显示「需复核」徽章，也不提供带 QA 反馈的严谨重试
              const needsStrictRetry = enableQa && result ? hasBlockingIssues(result.qa) : false;
              const comparison = (comparisons ?? EMPTY_COMPARISONS).get(paragraph.id);
              const comparing = (comparingIds ?? EMPTY_ID_SET).has(paragraph.id);
              const canCompare = enableDualStyleCompare && Boolean(onCompareParagraph);

              const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  onSelectParagraph(paragraph);
                }
              };

              return (
                <li key={paragraph.id}>
                  <article
                    tabIndex={0}
                    aria-current={selected ? 'true' : undefined}
                    aria-label={`${paragraphLabel(paragraph)}，${KIND_LABEL[paragraph.kind]}`}
                    onClick={() => onSelectParagraph(paragraph)}
                    onKeyDown={handleKeyDown}
                    className={cx(
                      'cursor-pointer rounded-xl border p-2.5 transition-colors',
                      selected ? 'vp-border vp-surface-2' : 'vp-border-soft vp-surface',
                    )}
                    style={
                      selected
                        ? {
                            borderColor: 'var(--vp-accent)',
                            boxShadow: '0 0 0 1px var(--vp-accent)',
                          }
                        : undefined
                    }
                  >
                    {/* 元信息 */}
                    <div className="flex flex-wrap items-center gap-1">
                      <Badge tone={KIND_TONE[paragraph.kind]}>{KIND_LABEL[paragraph.kind]}</Badge>
                      <span className="vp-text-muted vp-tabular font-mono text-[10px]">
                        P{paragraph.pageNumber}-{paragraph.indexOnPage + 1}
                      </span>
                      {paragraph.column > 0 ? (
                        <span className="vp-text-muted text-[10px]">第 {paragraph.column + 1} 栏</span>
                      ) : null}
                      <div className="ml-auto flex items-center gap-1">
                        {result ? (
                          enableQa ? (
                            <QaBadge
                              qa={result.qa}
                              expanded={qaExpanded}
                              onToggle={() => toggleQa(paragraph.id)}
                            />
                          ) : null
                        ) : busy ? (
                          <Badge tone="accent">
                            <Loader2 className="size-3 animate-spin" aria-hidden />
                            翻译中
                          </Badge>
                        ) : (
                          <Badge tone="muted">未翻译</Badge>
                        )}
                      </div>
                    </div>

                    {/* 原文 → 译文：按阅读顺序自上而下，译文紧贴原段落下方 */}
                    <div className="mt-1.5">
                      <ParagraphInterleavedBlock
                        paragraph={paragraph}
                        result={result}
                        busy={busy}
                        showHeadingRule
                      />
                    </div>

                    {/* 译文来源与时间戳（版式信息之外的最小元数据） */}
                    {result ? (
                      <p className="vp-text-muted mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px]">
                        <span className="inline-flex items-center gap-0.5">
                          <Check className="size-2.5" aria-hidden />
                          {result.provider}
                        </span>
                        <span className="truncate">{result.model}</span>
                        {result.cached ? (
                          <span style={{ color: 'var(--vp-accent-text)' }}>缓存命中</span>
                        ) : null}
                        <span className="vp-tabular">
                          {new Date(result.translatedAt).toLocaleTimeString('zh-CN')}
                        </span>
                      </p>
                    ) : null}
                    <QaIssueList issues={enableQa && result && qaExpanded ? result.qa.issues : []} />

                    {/* 操作 */}
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      <ActionButton
                        variant={result ? 'ghost' : 'primary'}
                        busy={busy}
                        onClick={() => onTranslateParagraph(paragraph)}
                        title={result ? '用同一配置重新翻译该段' : '翻译该段'}
                      >
                        {result ? (
                          <>
                            <RotateCcw className="size-3.5" aria-hidden />
                            重译
                          </>
                        ) : (
                          <>
                            <Languages className="size-3.5" aria-hidden />
                            翻译
                          </>
                        )}
                      </ActionButton>

                      {result && needsStrictRetry ? (
                        <ActionButton
                          variant="ghost"
                          busy={busy}
                          onClick={() => onRetranslateStrictly(paragraph, result)}
                          title="把质检问题当作重译指令，强制模型自纠错"
                          className="text-[11px]"
                        >
                          <ShieldCheck className="size-3.5" aria-hidden />
                          严谨重试 (带QA反馈)
                        </ActionButton>
                      ) : null}

                      {canCompare ? (
                        <ActionButton
                          variant="ghost"
                          busy={comparing}
                          onClick={() => onCompareParagraph?.(paragraph)}
                          title="同段并行生成两版译文：严谨直译 vs 学术润色，并对两版分别打分"
                          className="text-[11px]"
                        >
                          <ArrowLeftRight className="size-3.5" aria-hidden />
                          {comparison ? '重新对照' : '双风格对照 (严谨 vs 流畅)'}
                        </ActionButton>
                      ) : null}
                    </div>

                    {comparison && enableDualStyleCompare ? (
                      <ComparisonCard comparison={comparison} />
                    ) : null}
                  </article>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Tab 2：全篇翻译                                                              */
/* -------------------------------------------------------------------------- */

interface FullDocTabProps {
  progress: FullDocTranslationProgress;
  progressPercent: number;
  dueCount: number;
  pages: Array<{ pageNumber: number; paragraphs: ExtractedParagraph[] }>;
  translations: Map<string, ParagraphTranslationResult>;
  hasTranslations: boolean;
  canStart: boolean;
  canPause: boolean;
  canResume: boolean;
  canCancel: boolean;
  onStartFullDoc: () => void;
  onPauseFullDoc: () => void;
  onResumeFullDoc: () => void;
  onCancelFullDoc: () => void;
  onExportBilingualMarkdown: () => void;
  onExportBilingualHtml: () => void;
  onJumpToPage: (pageNumber: number) => void;
  onSelectParagraph: (p: ExtractedParagraph) => void;
  /** 提供时在页头渲染「逐段排版视图」入口。 */
  onOpenInterleavedView?: () => void;
}

function FullDocTabView({
  progress,
  progressPercent,
  dueCount,
  pages,
  translations,
  hasTranslations,
  canStart,
  canPause,
  canResume,
  canCancel,
  onStartFullDoc,
  onPauseFullDoc,
  onResumeFullDoc,
  onCancelFullDoc,
  onExportBilingualMarkdown,
  onExportBilingualHtml,
  onJumpToPage,
  onSelectParagraph,
  onOpenInterleavedView,
}: FullDocTabProps) {
  const barFill =
    progress.status === 'error'
      ? 'var(--vp-danger)'
      : progress.status === 'paused'
        ? 'var(--vp-warn)'
        : 'linear-gradient(90deg, var(--vp-accent), color-mix(in srgb, var(--vp-accent) 55%, var(--vp-ok)))';

  return (
    <div
      id="translation-panel-fulldoc"
      role="tabpanel"
      aria-labelledby="translation-tab-fulldoc"
      className="flex min-h-0 flex-1 flex-col"
    >
      <div
        className="flex shrink-0 flex-col gap-2 border-b px-2.5 py-2"
        style={{ borderColor: 'var(--vp-border-soft)' }}
      >
        {/* 页头：逐段排版入口 + 任务状态 */}
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <p className="vp-text-muted text-[10px] font-semibold tracking-wide uppercase">全篇任务</p>
          {onOpenInterleavedView ? (
            <InterleavedViewButton onOpen={onOpenInterleavedView} />
          ) : null}
        </div>

        {/* 任务控制 */}
        <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
          <ActionButton
            variant="primary"
            onClick={onStartFullDoc}
            disabled={!canStart}
            title="从头开始整篇翻译（已缓存段落不会重复请求）"
          >
            <Play className="size-3.5" aria-hidden />
            开始
          </ActionButton>
          <ActionButton
            variant="ghost"
            onClick={onPauseFullDoc}
            disabled={!canPause}
            title="暂停调度，已发出的请求会自然结束"
          >
            <Pause className="size-3.5" aria-hidden />
            暂停
          </ActionButton>
          <ActionButton
            variant="ghost"
            onClick={onResumeFullDoc}
            disabled={!canResume}
            title="继续被暂停的任务"
          >
            <Play className="size-3.5" aria-hidden />
            恢复
          </ActionButton>
          <ActionButton
            variant="danger"
            onClick={onCancelFullDoc}
            disabled={!canCancel}
            title="取消任务，保留已完成的译文"
          >
            <X className="size-3.5" aria-hidden />
            取消
          </ActionButton>
        </div>

        {/* 进度 */}
        <div>
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span className="flex min-w-0 items-center gap-1.5">
              <Badge tone={STATUS_TONE[progress.status]}>{STATUS_LABEL[progress.status]}</Badge>
              {progress.status === 'running' && progress.currentPage > 0 ? (
                <span className="vp-text-muted truncate">第 {progress.currentPage} 页</span>
              ) : null}
            </span>
            <span className="vp-text-muted vp-tabular shrink-0">
              {progress.completedParagraphs}/{progress.totalParagraphs || dueCount} · {progressPercent}%
            </span>
          </div>
          <div
            className="mt-1.5 h-2 w-full overflow-hidden rounded-full"
            style={{ background: 'var(--vp-surface-3)' }}
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={progressPercent}
            aria-label="全篇翻译进度"
          >
            <div
              className="h-full rounded-full transition-[width] duration-300 ease-out"
              style={{ width: `${progressPercent}%`, background: barFill }}
            />
          </div>
        </div>

        {/* 统计 */}
        <div className="grid grid-cols-3 gap-1.5">
          <StatTile
            label="缓存命中"
            value={progress.cachedHits}
            tone={progress.cachedHits > 0 ? 'ok' : 'muted'}
            hint="命中本地缓存、未消耗 API 额度的段落数"
          />
          <StatTile
            label="QA 警告"
            value={progress.qaWarnings}
            tone={progress.qaWarnings > 0 ? 'warn' : 'muted'}
          />
          <StatTile
            label="失败"
            value={progress.failedParagraphs}
            tone={progress.failedParagraphs > 0 ? 'danger' : 'muted'}
          />
        </div>

        {progress.errorMessage ? (
          <p
            className="flex items-start gap-1.5 rounded-lg border p-2 text-[11px] leading-relaxed"
            style={{
              borderColor: 'color-mix(in srgb, var(--vp-danger) 40%, transparent)',
              background: 'color-mix(in srgb, var(--vp-danger) 10%, transparent)',
              color: 'var(--vp-danger)',
            }}
          >
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            <span className="break-words">{progress.errorMessage}</span>
          </p>
        ) : null}

        {/* 导出 */}
        <div className="grid grid-cols-2 gap-1.5">
          <ActionButton
            variant="ghost"
            onClick={onExportBilingualMarkdown}
            disabled={!hasTranslations}
            title="导出 Markdown：原文与译文交错，可直接粘贴进笔记软件"
          >
            <Download className="size-3.5" aria-hidden />
            导出双语 Markdown
          </ActionButton>
          <ActionButton
            variant="ghost"
            onClick={onExportBilingualHtml}
            disabled={!hasTranslations}
            title="导出独立 HTML：双栏对照、自带样式，可直接打印"
          >
            <FileCode2 className="size-3.5" aria-hidden />
            导出双语排版 HTML
          </ActionButton>
        </div>
      </div>

      {/* 双语预览 */}
      <div className="vp-scroll min-h-0 flex-1 overflow-y-auto px-2 py-2">
        <div className="mb-1.5 flex items-center justify-between px-0.5">
          <p className="vp-text-muted text-[10px] font-semibold tracking-wide uppercase">双语预览</p>
          <p className="vp-text-muted vp-tabular text-[10px]">{pages.length} 页</p>
        </div>

        {pages.length === 0 ? (
          <p className="vp-text-muted mt-8 px-4 text-center text-xs leading-relaxed">
            还没有解析出段落。打开文档后会自动结构化排版。
          </p>
        ) : (
          <div className="flex flex-col gap-2.5">
            {pages.map(({ pageNumber, paragraphs }) => {
              const translated = paragraphs.filter((p) => translations.has(p.id)).length;
              return (
                <section
                  key={pageNumber}
                  className="overflow-hidden rounded-xl border"
                  style={{ borderColor: 'var(--vp-border-soft)', background: 'var(--vp-surface)' }}
                >
                  <div
                    className="flex items-center justify-between gap-2 border-b px-2.5 py-1.5"
                    style={{ borderColor: 'var(--vp-border-soft)' }}
                  >
                    <button
                      type="button"
                      onClick={() => onJumpToPage(pageNumber)}
                      className="vp-btn vp-btn-ghost group gap-1 px-1 py-0.5 text-[11px] font-semibold"
                      title={`跳转到第 ${pageNumber} 页`}
                    >
                      第 {pageNumber} 页
                      <ArrowRight
                        className="size-3 opacity-50 transition-transform group-hover:translate-x-0.5 group-hover:opacity-100"
                        aria-hidden
                      />
                    </button>
                    <span className="vp-text-muted vp-tabular font-mono text-[10px]">
                      {translated}/{paragraphs.length}
                    </span>
                  </div>
                  <ul>
                    {paragraphs.map((paragraph) => {
                      const result = translations.get(paragraph.id);
                      return (
                        <li
                          key={paragraph.id}
                          className="border-b last:border-b-0"
                          style={{ borderColor: 'var(--vp-border-soft)' }}
                        >
                          {/* 整段作为可点击区域，但内部保留块级排版（原文 → 译文） */}
                          <div
                            role="button"
                            tabIndex={0}
                            aria-label={`${paragraphLabel(paragraph)}，${KIND_LABEL[paragraph.kind]}${
                              result ? '' : '，未翻译'
                            }`}
                            onClick={() => {
                              onSelectParagraph(paragraph);
                              onJumpToPage(paragraph.pageNumber);
                            }}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter' || event.key === ' ') {
                                event.preventDefault();
                                onSelectParagraph(paragraph);
                                onJumpToPage(paragraph.pageNumber);
                              }
                            }}
                            className="flex w-full cursor-pointer items-start gap-2 px-2.5 py-1.5 text-left transition-colors hover:bg-[var(--vp-surface-2)]"
                          >
                            <span className="vp-text-muted vp-tabular mt-0.5 w-4 shrink-0 font-mono text-[10px]">
                              {paragraph.indexOnPage + 1}
                            </span>
                            <div className="min-w-0 flex-1">
                              <ParagraphInterleavedBlock
                                paragraph={paragraph}
                                result={result}
                                busy={false}
                              />
                              {!result ? (
                                <p className="vp-text-muted mt-0.5 text-[10.5px] leading-snug italic">
                                  未翻译 · 点击跳转到该页
                                </p>
                              ) : null}
                            </div>
                            {result ? (
                              <span
                                className="vp-chip vp-tabular mt-0.5 shrink-0 px-1 text-[10px] font-semibold"
                                style={toneStyle(qaTone(result.qa))}
                              >
                                {result.qa.score}
                              </span>
                            ) : null}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Tab 3：严谨校验                                                              */
/* -------------------------------------------------------------------------- */

interface QaSummaryShape {
  total: number;
  passed: number;
  passRate: number;
  avgScore: number;
  errorCount: number;
  warningCount: number;
  issueCount: number;
}

interface QaTabProps {
  summary: QaSummaryShape;
  results: ParagraphTranslationResult[];
  paragraphById: Map<string, ExtractedParagraph>;
  onJumpToPage: (pageNumber: number) => void;
  onSelectParagraph: (p: ExtractedParagraph) => void;
  onRetranslateStrictly: (p: ExtractedParagraph, prev: ParagraphTranslationResult) => void;
}

function QaTabView({
  summary,
  results,
  paragraphById,
  onJumpToPage,
  onSelectParagraph,
  onRetranslateStrictly,
}: QaTabProps) {
  const [filter, setFilter] = useState<QaFilter>('all');

  const filtered = useMemo(() => {
    const rows = results.slice().sort((a, b) => {
      // 未通过在前，其次低分在前，最后按页码
      const passDelta = Number(b.qa.passed) - Number(a.qa.passed);
      if (passDelta !== 0) return passDelta;
      if (a.qa.score !== b.qa.score) return a.qa.score - b.qa.score;
      return a.pageNumber - b.pageNumber;
    });
    return filter === 'issues' ? rows.filter((result) => hasBlockingIssues(result.qa)) : rows;
  }, [results, filter]);

  return (
    <div
      id="translation-panel-qa"
      role="tabpanel"
      aria-labelledby="translation-tab-qa"
      className="flex min-h-0 flex-1 flex-col"
    >
      <div
        className="flex shrink-0 flex-col gap-2 border-b px-2.5 py-2"
        style={{ borderColor: 'var(--vp-border-soft)' }}
      >
        <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
          <StatTile label="已译段落" value={summary.total} />
          <StatTile
            label="通过率"
            value={`${summary.passRate}%`}
            tone={summary.passRate >= 90 ? 'ok' : summary.passRate >= 60 ? 'warn' : 'danger'}
            hint={`${summary.passed}/${summary.total} 段通过自动质检`}
          />
          <StatTile
            label="平均分"
            value={summary.total > 0 ? summary.avgScore.toFixed(1) : '—'}
            tone={summary.avgScore >= 90 ? 'ok' : summary.avgScore >= 60 ? 'warn' : 'danger'}
          />
          <StatTile
            label="问题"
            value={
              <span className="inline-flex items-baseline gap-1">
                {summary.issueCount}
                <span className="vp-text-muted text-[10px] font-normal">
                  {summary.errorCount}错/{summary.warningCount}警
                </span>
              </span>
            }
            tone={summary.issueCount > 0 ? 'danger' : 'ok'}
          />
        </div>

        <div className="flex flex-wrap items-center gap-1" role="group" aria-label="质检筛选">
          {(
            [
              { id: 'all', label: '全部', count: results.length },
              { id: 'issues', label: '仅问题段落', count: undefined },
            ] as ReadonlyArray<{ id: QaFilter; label: string; count: number | undefined }>
          ).map((chip) => {
            const active = filter === chip.id;
            return (
              <button
                key={chip.id}
                type="button"
                onClick={() => setFilter(chip.id)}
                aria-pressed={active}
                className="vp-chip cursor-pointer text-[11px]"
                style={
                  active
                    ? {
                        color: 'var(--vp-accent-text)',
                        background: 'color-mix(in srgb, var(--vp-accent) 16%, transparent)',
                        borderColor: 'color-mix(in srgb, var(--vp-accent) 42%, transparent)',
                      }
                    : undefined
                }
              >
                {chip.label}
                {chip.count !== undefined ? (
                  <span className="vp-tabular opacity-70">{chip.count}</span>
                ) : null}
              </button>
            );
          })}
          <span className="vp-text-muted vp-tabular ml-auto text-[10px]">
            共 {filtered.length} 段
          </span>
        </div>
      </div>

      <div className="vp-scroll min-h-0 flex-1 overflow-y-auto px-2 py-2">
        {filtered.length === 0 ? (
          <div className="mt-10 flex flex-col items-center gap-2 px-4 text-center">
            <ShieldCheck className="size-7" style={{ color: 'var(--vp-ok)', opacity: 0.6 }} aria-hidden />
            <p className="text-xs" style={{ color: 'var(--vp-text-soft)' }}>
              {results.length === 0 ? '还没有译文可供校验。' : '没有命中当前筛选的问题段落。'}
            </p>
            <p className="vp-text-muted text-[11px] leading-relaxed">
              校验覆盖占位符完整性、数字一致性、术语表约束、译文长度与漏译。
            </p>
          </div>
        ) : (
          <ul className="flex flex-col gap-2">
            {filtered.map((result) => {
              const paragraph = paragraphById.get(result.paragraphId) ?? null;
              const issues = result.qa.issues;
              const clean = issues.length === 0 && result.qa.passed;
              const tone = qaTone(result.qa);

              return (
                <li
                  key={result.paragraphId}
                  className="rounded-xl border p-2.5"
                  style={{
                    borderColor: clean
                      ? 'var(--vp-border-soft)'
                      : `color-mix(in srgb, var(${TONE_VAR[tone]}) 38%, transparent)`,
                    background: clean
                      ? 'var(--vp-surface)'
                      : `color-mix(in srgb, var(${TONE_VAR[tone]}) 6%, var(--vp-surface))`,
                  }}
                >
                  <div className="flex flex-wrap items-center gap-1">
                    <Badge tone={tone}>
                      {result.qa.passed ? (
                        <ShieldCheck className="size-3" aria-hidden />
                      ) : (
                        <AlertTriangle className="size-3" aria-hidden />
                      )}
                      <span className="vp-tabular">
                        {result.qa.passed ? '严谨通过' : '需复核'} {result.qa.score}
                      </span>
                    </Badge>
                    <span className="vp-text-muted vp-tabular font-mono text-[10px]">
                      第 {result.pageNumber} 页
                    </span>
                    <span className="vp-text-muted vp-tabular ml-auto text-[10px]">
                      {issues.length} 条问题
                    </span>
                  </div>

                  <p className="vp-text-muted mt-1.5 text-[11px] leading-snug">
                    {truncate(result.sourceText, 110)}
                  </p>
                  <p className="mt-0.5 text-[12px] leading-snug">
                    {truncate(result.translatedText, 140)}
                  </p>

                  {clean ? (
                    <p
                      className="mt-1.5 inline-flex items-center gap-1 text-[11px]"
                      style={{ color: 'var(--vp-ok)' }}
                    >
                      <Check className="size-3" aria-hidden />
                      未发现问题
                    </p>
                  ) : (
                    <QaIssueList issues={issues} />
                  )}

                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    <ActionButton
                      variant="ghost"
                      disabled={!paragraph}
                      title={paragraph ? '跳转到该段落所在页' : '该段落已不在当前文档结构中'}
                      onClick={() => {
                        if (!paragraph) return;
                        onSelectParagraph(paragraph);
                        onJumpToPage(paragraph.pageNumber);
                      }}
                    >
                      <ChevronRight className="size-3.5" aria-hidden />
                      跳转
                    </ActionButton>
                    <ActionButton
                      variant="ghost"
                      disabled={!paragraph}
                      title="带着这份 QA 报告重译该段"
                      onClick={() => {
                        if (!paragraph) return;
                        onRetranslateStrictly(paragraph, result);
                      }}
                    >
                      <RotateCcw className="size-3.5" aria-hidden />
                      严谨重译
                    </ActionButton>
                    {paragraph ? (
                      <span className="vp-text-muted ml-auto truncate text-[10px]">
                        {paragraphLabel(paragraph)}
                      </span>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}

export default TranslationPanel;
