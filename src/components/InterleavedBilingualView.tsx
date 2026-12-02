/**
 * VeritasPDF — 排版保持的交错双语视图（InterleavedBilingualView）
 *
 * 设计目标：把 PDF 的**版面结构**搬到网页与打印稿上，而不是退化成「原文一段 / 译文一段」
 * 的对话流水。每一页渲染成一张学术论文纸卡，原文按 `ParagraphKind`（标题 / 正文 / 列表 /
 * 图表说明 / 公式 / 脚注）还原字体层次，**译文紧贴在该段原文正下方**（靛蓝左边线 + 缩进），
 * 读者视线不需要在左右两栏之间来回横跳。
 *
 * 版面还原规则（与 `fullDocTranslator.exportBilingualHtml` 共用同一套判定）：
 *  - 页内出现 `column === 1` 的段落 → 该页按双栏排版；
 *  - `bbox.width > 0.65`，或贴近页眉且宽度过半的 `heading` → 通栏（`md:col-span-full`），
 *    把上下两个双栏区自然切开；
 *  - 其余段落落回左右栏，`grid-cols-1 md:grid-cols-2 gap-x-7 gap-y-4`，移动端自动退化为单列；
 *  - DOM 顺序严格等于 PDF 阅读顺序（栏内自上而下、左栏读完再读右栏），复制 / 朗读不串栏。
 *
 * 组件是受控的：翻译任务编排、缓存与持久化都在上层（App / hooks），这里只负责渲染与回调派发。
 * 配色由 `theme` 显式驱动（dark / light / sepia 三套纸面调色板），不依赖全局 `data-theme`，
 * 因此可以在一处叠加式阅读器里独立换肤。
 */

import { useMemo, useState } from 'react';
import type { CSSProperties, KeyboardEvent, ReactNode } from 'react';
import { FileText, Languages, Loader2, ShieldAlert, ShieldCheck } from 'lucide-react';
import type {
  ExtractedParagraph,
  ParagraphKind,
  ParagraphTranslationResult,
  TranslationQAReport,
} from '../types';
import { groupParagraphsByPage, layoutPageParagraphs } from '../services/fullDocTranslator';
import type { PlacedParagraph } from '../services/fullDocTranslator';

/* -------------------------------------------------------------------------- */
/* Props                                                                      */
/* -------------------------------------------------------------------------- */

export interface InterleavedBilingualViewProps {
  docTitle: string;
  /** 当前 PDF 页码（1 起始） */
  currentPage: number;
  totalPages: number;

  /** 当前页段落，顺序即阅读顺序 */
  pageParagraphs: ExtractedParagraph[];
  /** 整篇文档段落，供「全篇连续排版」范围使用 */
  allParagraphs: ExtractedParagraph[];

  /** paragraphId → 译文结果 */
  translations: Map<string, ParagraphTranslationResult>;
  /** 正在请求中的段落 id（局部 loading） */
  translatingIds: Set<string>;
  selectedParagraphId: string | null;

  theme: 'dark' | 'light' | 'sepia';
  /** 是否显示 QA 严谨度徽章，默认 true */
  showQA?: boolean;

  onSelectParagraph: (p: ExtractedParagraph) => void;
  onTranslateParagraph: (p: ExtractedParagraph) => void;
  onRetranslateStrictly: (p: ExtractedParagraph, prev: ParagraphTranslationResult) => void;
  onTranslateCurrentPage: () => void;
  onStartFullDoc: () => void;
  onJumpToPage: (pageNumber: number) => void;
}

/* -------------------------------------------------------------------------- */
/* 纸面调色板（dark / light / sepia）                                           */
/* -------------------------------------------------------------------------- */

type ThemeKind = InterleavedBilingualViewProps['theme'];

interface PaperPalette {
  /** 视图外壳底色（纸卡之间的工作台） */
  shell: string;
  /** 纸卡本身 */
  paper: string;
  /** 纸卡页眉 / 工具条 */
  paperSoft: string;
  /** 正文文字 */
  ink: string;
  /** 次级文字（译文、说明） */
  inkSoft: string;
  /** 弱化文字（页码、计数） */
  inkMuted: string;
  /** 分隔线 */
  rule: string;
  /** 更浅的分隔线 */
  ruleSoft: string;
  /** 公式底色 */
  formula: string;
  accent: string;
  accentInk: string;
  ok: string;
  warn: string;
  danger: string;
  shadow: string;
}

const PAPER_PALETTES: Record<ThemeKind, PaperPalette> = {
  dark: {
    shell: '#080d18',
    paper: '#111a2b',
    paperSoft: '#0d1524',
    ink: '#e8eef8',
    inkSoft: '#c9d4e6',
    inkMuted: '#8493aa',
    rule: '#24324b',
    ruleSoft: '#1b253a',
    formula: '#16223a',
    accent: '#818cf8',
    accentInk: '#0b1020',
    ok: '#4ade80',
    warn: '#fbbf24',
    danger: '#f87171',
    shadow: '0 20px 46px -30px rgb(0 0 0 / 0.9)',
  },
  light: {
    shell: '#eef1f6',
    paper: '#ffffff',
    paperSoft: '#f7f9fc',
    ink: '#16202f',
    inkSoft: '#33425a',
    inkMuted: '#7b8798',
    rule: '#dfe5ee',
    ruleSoft: '#edf1f7',
    formula: '#f5f6fa',
    accent: '#4f46e5',
    accentInk: '#ffffff',
    ok: '#158f63',
    warn: '#a8760d',
    danger: '#d92b4b',
    shadow: '0 18px 40px -30px rgb(16 26 44 / 0.45)',
  },
  sepia: {
    shell: '#241c13',
    paper: '#f7efdd',
    paperSoft: '#efe4cd',
    ink: '#3a2f22',
    inkSoft: '#5a4a35',
    inkMuted: '#8d7a5f',
    rule: '#ddcdb0',
    ruleSoft: '#e9dcc4',
    formula: '#efe4cd',
    accent: '#a9713a',
    accentInk: '#fffaf0',
    ok: '#5c7f2f',
    warn: '#a8760d',
    danger: '#b8443a',
    shadow: '0 18px 40px -30px rgb(0 0 0 / 0.55)',
  },
};

/* -------------------------------------------------------------------------- */
/* 排版常量                                                                     */
/* -------------------------------------------------------------------------- */

type InterleavedScope = 'page' | 'document';

const SCOPE_LABEL: Record<InterleavedScope, string> = {
  page: '仅看当前页',
  document: '全篇连续排版',
};

const KIND_LABEL: Record<ParagraphKind, string> = {
  heading: '标题',
  body: '正文',
  caption: '图表说明',
  footnote: '脚注',
  formula: '公式',
  list: '列表',
};

/** 原文：按 ParagraphKind 还原论文字体层次 */
const SOURCE_CLASS: Record<ParagraphKind, string> = {
  heading: 'text-base leading-snug font-bold sm:text-lg',
  body: 'text-[13.5px] leading-relaxed',
  list: 'pl-4 text-[13.5px] leading-relaxed',
  caption: 'text-xs leading-snug italic',
  formula: 'rounded px-3 py-1.5 text-center font-mono text-[12.5px] leading-relaxed',
  footnote: 'border-t pt-1.5 text-[11.5px] leading-relaxed',
};

/** 译文：跟随原文层次，但整体略小一号，保证「原文为主、译文为辅」的阅读优先级 */
const TRANSLATION_CLASS: Record<ParagraphKind, string> = {
  heading: 'text-[15px] leading-snug font-bold sm:text-[16.5px]',
  body: 'text-[13px] leading-relaxed',
  list: 'pl-4 text-[13px] leading-relaxed',
  caption: 'text-[11.5px] leading-snug italic',
  formula: 'text-center font-mono text-[12px] leading-relaxed',
  footnote: 'text-[11px] leading-relaxed',
};

/** 双栏页内的显式落位：只在 md 断点以上生效，移动端自动退化为单列堆叠 */
const GRID_PLACEMENT_CLASS = 'md:[grid-column:var(--vp-col)] md:[grid-row:var(--vp-row)]';

type GridVars = CSSProperties & Record<`--${string}`, string | number>;

function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

function placementStyle(placed: PlacedParagraph, twoColumn: boolean): GridVars {
  if (!twoColumn) return {};
  if (placed.fullWidth) return { gridColumn: '1 / -1' };
  return { '--vp-col': placed.column + 1, '--vp-row': placed.row };
}

function paragraphLabel(paragraph: ExtractedParagraph): string {
  return `第 ${paragraph.pageNumber} 页 · 第 ${paragraph.indexOnPage + 1} 段 · ${
    KIND_LABEL[paragraph.kind]
  }`;
}

/* -------------------------------------------------------------------------- */
/* 原子组件                                                                     */
/* -------------------------------------------------------------------------- */

function QaRigorBadge({ qa, palette }: { qa: TranslationQAReport; palette: PaperPalette }) {
  const ok = qa.passed;
  const tone = ok ? palette.ok : qa.score >= 60 ? palette.warn : palette.danger;
  return (
    <span
      className="vp-tabular inline-flex items-center gap-1 rounded-full border px-1.5 py-px text-[10px] font-semibold"
      style={{
        color: tone,
        background: `color-mix(in srgb, ${tone} 16%, transparent)`,
        borderColor: `color-mix(in srgb, ${tone} 34%, transparent)`,
      }}
      title={
        qa.issues.length === 0
          ? `严谨度 ${qa.score} · 无质检问题`
          : `严谨度 ${qa.score} · ${qa.issues.map((issue) => issue.code).join('、')}`
      }
    >
      {ok ? (
        <ShieldCheck className="size-2.5" aria-hidden />
      ) : (
        <ShieldAlert className="size-2.5" aria-hidden />
      )}
      {ok ? '严谨' : '复核'} {qa.score}
    </span>
  );
}

function ActionChip({
  children,
  onClick,
  palette,
  title,
  busy,
}: {
  children: ReactNode;
  onClick: () => void;
  palette: PaperPalette;
  title?: string;
  busy?: boolean;
}) {
  return (
    <button
      type="button"
      title={title}
      onClick={(event) => {
        event.stopPropagation();
        onClick();
      }}
      className="inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10.5px] font-medium transition-colors hover:brightness-110"
      style={{ borderColor: palette.rule, background: palette.paperSoft, color: palette.inkSoft }}
    >
      {busy ? <Loader2 className="size-3 animate-spin" aria-hidden /> : null}
      {children}
    </button>
  );
}

/* -------------------------------------------------------------------------- */
/* 单段交错块                                                                   */
/* -------------------------------------------------------------------------- */

interface ParagraphBlockProps {
  placed: PlacedParagraph;
  twoColumn: boolean;
  result: ParagraphTranslationResult | undefined;
  busy: boolean;
  selected: boolean;
  palette: PaperPalette;
  showQA: boolean;
  onSelectParagraph: (p: ExtractedParagraph) => void;
  onTranslateParagraph: (p: ExtractedParagraph) => void;
  onRetranslateStrictly: (p: ExtractedParagraph, prev: ParagraphTranslationResult) => void;
}

function ParagraphBlock({
  placed,
  twoColumn,
  result,
  busy,
  selected,
  palette,
  showQA,
  onSelectParagraph,
  onTranslateParagraph,
  onRetranslateStrictly,
}: ParagraphBlockProps) {
  const paragraph = placed.paragraph;
  const kind = paragraph.kind;

  const sourceStyle: CSSProperties = {
    color: palette.ink,
    ...(kind === 'formula' ? { background: palette.formula } : null),
    ...(kind === 'footnote' ? { borderColor: palette.ruleSoft } : null),
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onSelectParagraph(paragraph);
    }
  };

  return (
    <article
      tabIndex={0}
      aria-current={selected ? 'true' : undefined}
      aria-label={paragraphLabel(paragraph)}
      onClick={() => onSelectParagraph(paragraph)}
      onKeyDown={handleKeyDown}
      className={cx(
        'group relative cursor-pointer rounded-md px-1.5 py-1 transition-colors',
        twoColumn && (placed.fullWidth ? 'md:col-span-full' : GRID_PLACEMENT_CLASS),
      )}
      style={{
        ...placementStyle(placed, twoColumn),
        background: selected
          ? `color-mix(in srgb, ${palette.accent} 8%, transparent)`
          : 'transparent',
        boxShadow: selected ? `inset 0 0 0 1px ${palette.accent}` : undefined,
      }}
    >
      {/* 原文档位：按 ParagraphKind 还原层次 */}
      <div
        className={cx('break-words whitespace-pre-wrap', SOURCE_CLASS[kind])}
        style={sourceStyle}
      >
        {kind === 'list' ? (
          <>
            <span aria-hidden style={{ color: palette.inkMuted }}>
              ·{' '}
            </span>
            {paragraph.text}
          </>
        ) : (
          paragraph.text
        )}
      </div>

      {/* 译文：紧贴原文正下方 */}
      <div className="mt-1.5 border-l-2 border-indigo-400/80 pl-3">
        {result ? (
          <>
            <p
              className={cx('break-words whitespace-pre-wrap', TRANSLATION_CLASS[kind])}
              style={{ color: palette.inkSoft }}
            >
              {result.translatedText}
            </p>

            {showQA || result.notes ? (
              <div className="mt-1 flex flex-wrap items-center gap-1.5">
                {showQA ? <QaRigorBadge qa={result.qa} palette={palette} /> : null}
                {result.cached ? (
                  <span className="text-[10px]" style={{ color: palette.inkMuted }}>
                    缓存命中
                  </span>
                ) : null}
                {result.notes ? (
                  <span
                    className="max-w-full truncate text-[10px]"
                    style={{ color: palette.inkMuted }}
                    title={result.notes}
                  >
                    {result.notes}
                  </span>
                ) : null}
              </div>
            ) : null}
          </>
        ) : busy ? (
          <p
            className="flex items-center gap-1.5 text-[11.5px] leading-relaxed"
            style={{ color: palette.inkMuted }}
          >
            <Loader2 className="size-3 animate-spin" aria-hidden />
            正在翻译本段…
          </p>
        ) : (
          <p className="text-[11.5px] leading-relaxed italic" style={{ color: palette.inkMuted }}>
            尚未翻译 · 悬停或点击可直接翻译本段
          </p>
        )}
      </div>

      {/* 悬停 / 选中态动作 */}
      <div
        className={cx(
          'mt-1 flex flex-wrap items-center gap-1 transition-opacity',
          'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100',
          (selected || busy || !result) && 'opacity-100',
        )}
      >
        <ActionChip
          palette={palette}
          busy={busy}
          title={result ? '用同一配置重新翻译本段' : '按阅读顺序翻译本段'}
          onClick={() => onTranslateParagraph(paragraph)}
        >
          <Languages className="size-3" aria-hidden />
          翻译本段
        </ActionChip>

        {result ? (
          <ActionChip
            palette={palette}
            busy={busy}
            title="把质检问题当作重译指令，强制模型自纠错"
            onClick={() => onRetranslateStrictly(paragraph, result)}
          >
            <ShieldCheck className="size-3" aria-hidden />
            严谨重译
          </ActionChip>
        ) : null}
      </div>
    </article>
  );
}

/* -------------------------------------------------------------------------- */
/* 单页纸卡                                                                     */
/* -------------------------------------------------------------------------- */

interface PageCardProps {
  pageNumber: number;
  totalPages: number;
  paragraphs: ExtractedParagraph[];
  translations: Map<string, ParagraphTranslationResult>;
  translatingIds: Set<string>;
  selectedParagraphId: string | null;
  palette: PaperPalette;
  showQA: boolean;
  onSelectParagraph: (p: ExtractedParagraph) => void;
  onTranslateParagraph: (p: ExtractedParagraph) => void;
  onRetranslateStrictly: (p: ExtractedParagraph, prev: ParagraphTranslationResult) => void;
  onJumpToPage: (pageNumber: number) => void;
}

function PageCard({
  pageNumber,
  totalPages,
  paragraphs,
  translations,
  translatingIds,
  selectedParagraphId,
  palette,
  showQA,
  onSelectParagraph,
  onTranslateParagraph,
  onRetranslateStrictly,
  onJumpToPage,
}: PageCardProps) {
  const layout = useMemo(() => layoutPageParagraphs(paragraphs), [paragraphs]);

  let translated = 0;
  for (const paragraph of paragraphs) {
    if (translations.has(paragraph.id)) translated += 1;
  }

  return (
    <section
      className="mx-auto w-full max-w-[900px] overflow-hidden rounded-xl border"
      style={{
        background: palette.paper,
        borderColor: palette.rule,
        boxShadow: palette.shadow,
      }}
      aria-label={`第 ${pageNumber} 页双语排版`}
    >
      {/* 页眉：页码 + 版面标注 + 本页进度 */}
      <div
        className="flex items-center justify-between gap-2 border-b px-3.5 py-1.5"
        style={{ borderColor: palette.ruleSoft, background: palette.paperSoft }}
      >
        <button
          type="button"
          onClick={() => onJumpToPage(pageNumber)}
          title={`在 PDF 中跳转到第 ${pageNumber} 页`}
          className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-[11px] font-semibold transition-colors hover:brightness-110"
          style={{ color: palette.ink }}
        >
          <FileText className="size-3" aria-hidden />
          第 {pageNumber} 页
          <span className="vp-tabular font-normal" style={{ color: palette.inkMuted }}>
            / {totalPages}
          </span>
        </button>

        <div className="flex items-center gap-1.5">
          <span
            className="rounded-full px-1.5 py-px text-[10px] font-medium"
            style={{
              color: palette.inkMuted,
              background: `color-mix(in srgb, ${palette.inkMuted} 12%, transparent)`,
            }}
            title={layout.twoColumn ? '该页按双栏论文版式还原' : '该页按单栏版式还原'}
          >
            {layout.twoColumn ? '双栏' : '单栏'}
          </span>
          <span className="vp-tabular text-[10px]" style={{ color: palette.inkMuted }}>
            {translated}/{paragraphs.length} 段
          </span>
        </div>
      </div>

      {/* 版心：双栏页走 grid，单栏页流式堆叠 */}
      <div
        className={
          layout.twoColumn
            ? 'grid grid-cols-1 gap-x-7 gap-y-4 px-3.5 py-3.5 md:grid-cols-2'
            : 'flex flex-col gap-4 px-3.5 py-3.5'
        }
      >
        {layout.placed.map((placed) => (
          <ParagraphBlock
            key={placed.paragraph.id}
            placed={placed}
            twoColumn={layout.twoColumn}
            result={translations.get(placed.paragraph.id)}
            busy={translatingIds.has(placed.paragraph.id)}
            selected={selectedParagraphId === placed.paragraph.id}
            palette={palette}
            showQA={showQA}
            onSelectParagraph={onSelectParagraph}
            onTranslateParagraph={onTranslateParagraph}
            onRetranslateStrictly={onRetranslateStrictly}
          />
        ))}
      </div>
    </section>
  );
}

/* -------------------------------------------------------------------------- */
/* 主组件                                                                       */
/* -------------------------------------------------------------------------- */

export function InterleavedBilingualView({
  docTitle,
  currentPage,
  totalPages,
  pageParagraphs,
  allParagraphs,
  translations,
  translatingIds,
  selectedParagraphId,
  theme,
  showQA = true,
  onSelectParagraph,
  onTranslateParagraph,
  onRetranslateStrictly,
  onTranslateCurrentPage,
  onStartFullDoc,
  onJumpToPage,
}: InterleavedBilingualViewProps) {
  const [scope, setScope] = useState<InterleavedScope>('page');
  const palette = PAPER_PALETTES[theme] ?? PAPER_PALETTES.light;

  const scopeParagraphs = scope === 'page' ? pageParagraphs : allParagraphs;

  const pages = useMemo(() => groupParagraphsByPage(scopeParagraphs), [scopeParagraphs]);

  const scopeStats = useMemo(() => {
    let translated = 0;
    for (const paragraph of scopeParagraphs) {
      if (translations.has(paragraph.id)) translated += 1;
    }
    return { translated, total: scopeParagraphs.length };
  }, [scopeParagraphs, translations]);

  const pageBusy = useMemo(
    () => pageParagraphs.some((paragraph) => translatingIds.has(paragraph.id)),
    [pageParagraphs, translatingIds],
  );

  const docBusy = useMemo(
    () => allParagraphs.some((paragraph) => translatingIds.has(paragraph.id)),
    [allParagraphs, translatingIds],
  );

  return (
    <div className="flex h-full min-h-0 flex-col" style={{ background: palette.shell }}>
      {/* 纸面上的顶栏：范围切换 + 两个批量动作 + 已译计数 */}
      <header
        className="sticky top-0 z-20 shrink-0 border-b px-3 py-2 sm:px-4"
        style={{ borderColor: palette.rule, background: palette.paperSoft }}
      >
        <div className="mx-auto flex max-w-[900px] flex-wrap items-start gap-2">
          <div className="min-w-0 flex-1">
            <p className="truncate text-[12.5px] font-semibold" style={{ color: palette.ink }}>
              {docTitle || '未命名文档'}
            </p>
            <p className="vp-tabular truncate text-[10.5px]" style={{ color: palette.inkMuted }}>
              第 {currentPage} 页 / 共 {totalPages} 页 · 排版保持 · 逐段交错对照
            </p>
          </div>

          <span
            className="vp-tabular shrink-0 rounded-full border px-2 py-0.5 text-[10.5px] font-semibold"
            style={{
              color: palette.accent,
              background: `color-mix(in srgb, ${palette.accent} 14%, transparent)`,
              borderColor: `color-mix(in srgb, ${palette.accent} 32%, transparent)`,
            }}
            title="当前范围内已翻译的段落数 / 总段落数"
          >
            已译 {scopeStats.translated} / {scopeStats.total} 段
          </span>
        </div>

        <div className="mx-auto mt-2 flex max-w-[900px] flex-wrap items-center gap-1.5">
          {/* 范围切换 */}
          <div
            role="group"
            aria-label="对照范围"
            className="flex items-center gap-0.5 rounded-lg border p-0.5"
            style={{ borderColor: palette.rule, background: palette.paper }}
          >
            {(['page', 'document'] as const).map((value) => {
              const active = scope === value;
              return (
                <button
                  key={value}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setScope(value)}
                  title={
                    value === 'page'
                      ? '只渲染当前页，适合逐页精读'
                      : '按页码顺序连续渲染整篇，适合通读与打印前校对'
                  }
                  className={cx(
                    'rounded-md px-2 py-1 text-[11px] font-medium transition-colors',
                    !active && 'hover:brightness-110',
                  )}
                  style={
                    active
                      ? { background: palette.ruleSoft, color: palette.ink }
                      : { color: palette.inkMuted }
                  }
                >
                  {SCOPE_LABEL[value]}
                </button>
              );
            })}
          </div>

          <button
            type="button"
            onClick={onTranslateCurrentPage}
            disabled={pageParagraphs.length === 0 || pageBusy}
            title="按阅读顺序翻译当前页所有段落（已缓存的段落不会重复请求）"
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-semibold transition-colors hover:brightness-110 disabled:opacity-45"
            style={{ background: palette.accent, color: palette.accentInk }}
          >
            {pageBusy ? (
              <Loader2 className="size-3.5 animate-spin" aria-hidden />
            ) : (
              <Languages className="size-3.5" aria-hidden />
            )}
            翻译当前页
          </button>

          <button
            type="button"
            onClick={onStartFullDoc}
            disabled={allParagraphs.length === 0 || docBusy}
            title="从第一页开始逐段翻译整篇文档，完成后可一键导出双语 PDF / Markdown"
            className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-semibold transition-colors hover:brightness-110 disabled:opacity-45"
            style={{
              borderColor: palette.rule,
              background: palette.paper,
              color: palette.inkSoft,
            }}
          >
            {docBusy ? (
              <Loader2 className="size-3.5 animate-spin" aria-hidden />
            ) : (
              <FileText className="size-3.5" aria-hidden />
            )}
            全篇逐段翻译
          </button>
        </div>
      </header>

      {/* 纸卡列表 */}
      <div className="vp-scroll min-h-0 flex-1 overflow-y-auto px-3 py-3 sm:px-5">
        {pages.length === 0 ? (
          <div className="mx-auto mt-16 max-w-[440px] text-center">
            <p className="text-[12.5px] leading-relaxed" style={{ color: palette.inkMuted }}>
              {scope === 'page'
                ? '当前页没有可翻译的段落。换页后再试，或用选择工具手动框选段落。'
                : '还没有解析出段落。打开文档后会自动结构化排版。'}
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {pages.map(([pageNumber, paragraphs]) => (
              <PageCard
                key={pageNumber}
                pageNumber={pageNumber}
                totalPages={totalPages}
                paragraphs={paragraphs}
                translations={translations}
                translatingIds={translatingIds}
                selectedParagraphId={selectedParagraphId}
                palette={palette}
                showQA={showQA}
                onSelectParagraph={onSelectParagraph}
                onTranslateParagraph={onTranslateParagraph}
                onRetranslateStrictly={onRetranslateStrictly}
                onJumpToPage={onJumpToPage}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export default InterleavedBilingualView;
