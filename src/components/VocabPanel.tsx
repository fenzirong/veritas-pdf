/**
 * VeritasPDF — 生词本面板（含内置闪卡抽背）
 *
 * 两种模式：
 *  1. **生词列表**：搜索 + 掌握度筛选 + 逐条查看音标 / 释义 / 原文语境，
 *     可直接跳到该词出现的页码、循环切换掌握度、删除、导出 Anki CSV。
 *  2. **闪卡抽背**：点卡片翻面看释义与语境，然后用三档自评
 *     （不认识 → `new`、有点模糊 → `learning`、已掌握 → `mastered`）推进，
 *     顶部常驻 `3 / 12` 进度。
 *
 * 本组件是**受控组件**：持久化完全交给上层（`vocabService`），这里只负责
 * 交互与展示，所以可以直接喂任意卡片数组做测试或预览。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  ArrowRight,
  BookOpen,
  Check,
  ChevronRight,
  Download,
  Eye,
  GraduationCap,
  Layers,
  RotateCcw,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type { VocabCard, VocabMastery } from '../types';

/* -------------------------------------------------------------------------- */
/* Props                                                                       */
/* -------------------------------------------------------------------------- */

export interface VocabPanelProps {
  /** 当前文档可见的卡片（通常是 `listVocabCards(docId)` 的结果） */
  cards: VocabCard[];
  onUpdateMastery: (cardId: string, mastery: VocabMastery) => void;
  onDeleteCard: (cardId: string) => void;
  /** 提供后，`[P<n>]` 徽标可点击跳回原文页；缺省时徽标只作展示 */
  onJumpToPage?: (pageNumber: number) => void;
  /** 导出 Anki CSV；文件生成与下载由上层负责 */
  onExportAnkiCsv: () => void;
}

/* -------------------------------------------------------------------------- */
/* 常量                                                                        */
/* -------------------------------------------------------------------------- */

type PanelMode = 'list' | 'quiz';
type MasteryFilter = 'all' | VocabMastery;

const MASTERY_CYCLE: ReadonlyArray<VocabMastery> = ['new', 'learning', 'mastered'];

const MASTERY_LABEL: Record<VocabMastery, string> = {
  new: '新词',
  learning: '熟悉',
  mastered: '已掌握',
};

const MASTERY_BADGE: Record<VocabMastery, string> = {
  new: 'bg-sky-500/15 text-sky-300 ring-sky-500/30',
  learning: 'bg-amber-500/15 text-amber-300 ring-amber-500/30',
  mastered: 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/30',
};

const RATING_BUTTONS: ReadonlyArray<{
  mastery: VocabMastery;
  label: string;
  hint: string;
  className: string;
}> = [
  {
    mastery: 'new',
    label: '不认识',
    hint: '下轮继续抽',
    className: 'border-rose-500/40 bg-rose-500/10 text-rose-200 hover:bg-rose-500/20',
  },
  {
    mastery: 'learning',
    label: '有点模糊',
    hint: '再看几轮',
    className: 'border-amber-500/40 bg-amber-500/10 text-amber-200 hover:bg-amber-500/20',
  },
  {
    mastery: 'mastered',
    label: '已掌握',
    hint: '本轮达标',
    className: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200 hover:bg-emerald-500/20',
  },
];

const FILTER_CHIPS: ReadonlyArray<{ id: MasteryFilter; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'new', label: '新词' },
  { id: 'learning', label: '熟悉' },
  { id: 'mastered', label: '已掌握' },
];

/* -------------------------------------------------------------------------- */
/* 工具                                                                        */
/* -------------------------------------------------------------------------- */

function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

function nextMastery(current: VocabMastery): VocabMastery {
  const index = MASTERY_CYCLE.indexOf(current);
  return MASTERY_CYCLE[(index + 1) % MASTERY_CYCLE.length] ?? 'new';
}

const inputClass =
  'w-full rounded-lg border border-zinc-800 bg-zinc-900/80 px-2.5 py-1.5 text-[12.5px] text-zinc-100 ' +
  'placeholder:text-zinc-600 focus:border-emerald-500/60 focus:outline-none focus:ring-2 focus:ring-emerald-500/30';

/* -------------------------------------------------------------------------- */
/* 原子组件                                                                     */
/* -------------------------------------------------------------------------- */

function Badge({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <span
      className={cx(
        'inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset',
        className,
      )}
    >
      {children}
    </span>
  );
}

/* -------------------------------------------------------------------------- */
/* 主组件                                                                       */
/* -------------------------------------------------------------------------- */

export function VocabPanel({
  cards,
  onUpdateMastery,
  onDeleteCard,
  onJumpToPage,
  onExportAnkiCsv,
}: VocabPanelProps) {
  const [mode, setMode] = useState<PanelMode>('list');
  const [query, setQuery] = useState('');
  const [masteryFilter, setMasteryFilter] = useState<MasteryFilter>('all');

  /** 抽背队列通过 id 冻结：掌握度变化导致列表重排时不会打乱当前进度 */
  const [deckIds, setDeckIds] = useState<string[]>([]);
  const [quizIndex, setQuizIndex] = useState(0);
  const [revealed, setRevealed] = useState(false);

  const flipRef = useRef<HTMLButtonElement | null>(null);

  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    return cards.filter((card) => {
      if (masteryFilter !== 'all' && card.mastery !== masteryFilter) return false;
      if (!keyword) return true;
      const haystack = [card.word, card.meaning, card.contextSentence, card.phonetic]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return haystack.includes(keyword);
    });
  }, [cards, masteryFilter, query]);

  /** 队列里仍然存在的卡片（被删除的自动跳过） */
  const deckCards = useMemo(() => {
    const byId = new Map(cards.map((card) => [card.id, card]));
    return deckIds
      .map((id) => byId.get(id))
      .filter((card): card is VocabCard => card !== undefined);
  }, [cards, deckIds]);

  /** 当前抽背卡片；`undefined` 表示本轮已结束 */
  const activeCard = deckCards[quizIndex];
  const quizFinished = deckIds.length > 0 && quizIndex >= deckCards.length;

  const counts = useMemo(() => {
    const result: Record<VocabMastery, number> = { new: 0, learning: 0, mastered: 0 };
    for (const card of cards) result[card.mastery] += 1;
    return result;
  }, [cards]);

  /* -------------------------------- 抽背控制 ------------------------------- */

  const startQuiz = useCallback(() => {
    setDeckIds(filtered.map((card) => card.id));
    setQuizIndex(0);
    setRevealed(false);
    setMode('quiz');
  }, [filtered]);

  const backToList = useCallback(() => {
    setMode('list');
    setRevealed(false);
  }, []);

  const handleRate = useCallback(
    (mastery: VocabMastery) => {
      if (!activeCard) return;
      onUpdateMastery(activeCard.id, mastery);
      setRevealed(false);
      setQuizIndex((index) => index + 1);
    },
    [activeCard, onUpdateMastery],
  );

  /** 键盘：空格/回车翻面，1/2/3 评价（仅抽背模式） */
  useEffect(() => {
    if (mode !== 'quiz') return;

    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;

      if (event.key === ' ' || event.key === 'Enter') {
        event.preventDefault();
        if (activeCard) setRevealed((open) => !open);
        return;
      }

      if (!revealed) return;
      if (event.key === '1') handleRate('new');
      else if (event.key === '2') handleRate('learning');
      else if (event.key === '3') handleRate('mastered');
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeCard, handleRate, mode, revealed]);

  /** 翻回正面时把焦点交还卡片，键盘连打不断链 */
  useEffect(() => {
    if (mode === 'quiz' && activeCard && !revealed) flipRef.current?.focus();
  }, [activeCard, mode, revealed]);

  /* -------------------------------- 渲染 ---------------------------------- */

  const total = cards.length;

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-t-2xl border border-zinc-800 bg-zinc-950/95 text-zinc-200 shadow-2xl shadow-black/40 backdrop-blur md:rounded-none md:border-0 md:shadow-none">
      {/* 移动端底部抽屉把手 */}
      <div
        className="mx-auto mt-1.5 h-1 w-10 shrink-0 rounded-full bg-zinc-700 md:hidden"
        aria-hidden
      />

      {/* 标题 + 模式切换 */}
      <header className="shrink-0 px-3 pb-2 pt-2 md:px-4 md:pt-3">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <h2 className="flex items-center gap-1.5 text-sm font-semibold text-zinc-100">
              <BookOpen className="size-4 text-emerald-400" aria-hidden />
              生词本
            </h2>
            <p className="mt-0.5 text-[11px] text-zinc-500">
              共 <span className="tabular-nums text-zinc-300">{total}</span> 词 · 新词{' '}
              <span className="tabular-nums text-zinc-300">{counts.new}</span> · 熟悉{' '}
              <span className="tabular-nums text-zinc-300">{counts.learning}</span> · 已掌握{' '}
              <span className="tabular-nums text-zinc-300">{counts.mastered}</span>
            </p>
          </div>

          <div
            role="radiogroup"
            aria-label="生词本模式"
            className="inline-flex shrink-0 overflow-hidden rounded-lg border border-zinc-800 bg-zinc-900/70"
          >
            {(
              [
                {
                  id: 'list' as PanelMode,
                  label: '生词列表',
                  icon: <Layers className="size-3" aria-hidden />,
                },
                {
                  id: 'quiz' as PanelMode,
                  label: '闪卡抽背',
                  icon: <GraduationCap className="size-3" aria-hidden />,
                },
              ] as ReadonlyArray<{ id: PanelMode; label: string; icon: ReactNode }>
            ).map((option) => {
              const active = mode === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => (option.id === 'quiz' ? startQuiz() : backToList())}
                  className={cx(
                    'inline-flex min-h-7 items-center gap-1 px-2.5 text-[11px] font-medium transition-colors',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/60',
                    active
                      ? 'bg-emerald-500/15 text-emerald-300'
                      : 'text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-200',
                  )}
                >
                  {option.icon}
                  {option.label}
                </button>
              );
            })}
          </div>
        </div>
      </header>

      {mode === 'list' ? (
        <>
          {/* 搜索 + 导出 */}
          <div className="shrink-0 space-y-1.5 border-b border-zinc-800/80 px-3 py-2 md:px-4">
            <div className="flex items-center gap-1.5">
              <div className="relative min-w-0 flex-1">
                <Search
                  className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-zinc-500"
                  aria-hidden
                />
                <input
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="搜索单词、释义或语境句"
                  spellCheck={false}
                  autoComplete="off"
                  aria-label="搜索生词"
                  className={cx(inputClass, 'pl-8 pr-8')}
                />
                {query ? (
                  <button
                    type="button"
                    onClick={() => setQuery('')}
                    aria-label="清空搜索"
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-1 text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
                  >
                    <X className="size-3" aria-hidden />
                  </button>
                ) : null}
              </div>

              <button
                type="button"
                onClick={onExportAnkiCsv}
                disabled={total === 0}
                title="导出全部生词为 Anki 可直接导入的 CSV（UTF-8 BOM）"
                className="inline-flex min-h-8 shrink-0 items-center gap-1 rounded-lg border border-zinc-700 px-2 text-[11px] font-medium text-zinc-300 transition-colors hover:border-emerald-500/50 hover:text-emerald-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/60 disabled:cursor-not-allowed disabled:border-zinc-800 disabled:text-zinc-600"
              >
                <Download className="size-3" aria-hidden />
                导出 Anki CSV
              </button>
            </div>

            <div
              className="flex flex-wrap items-center gap-1.5"
              role="group"
              aria-label="按掌握度筛选"
            >
              {FILTER_CHIPS.map((chip) => {
                const active = masteryFilter === chip.id;
                const count = chip.id === 'all' ? total : counts[chip.id];
                return (
                  <button
                    key={chip.id}
                    type="button"
                    onClick={() => setMasteryFilter(chip.id)}
                    aria-pressed={active}
                    className={cx(
                      'inline-flex min-h-7 items-center gap-1 rounded-full px-2.5 text-[11px] font-medium ring-1 ring-inset transition-colors',
                      'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/60',
                      active
                        ? 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/40'
                        : 'bg-zinc-900 text-zinc-400 ring-zinc-700 hover:text-zinc-200',
                    )}
                  >
                    {chip.label}
                    <span className="tabular-nums text-[10px] opacity-70">{count}</span>
                  </button>
                );
              })}
              <span className="ml-auto text-[10px] tabular-nums text-zinc-600">
                {filtered.length}/{total}
              </span>
            </div>
          </div>

          {/* 列表 */}
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-6 md:px-3">
            {filtered.length === 0 ? (
              <div className="mt-8 flex flex-col items-center gap-2 px-4 text-center">
                <Sparkles className="size-7 text-zinc-600" aria-hidden />
                <p className="text-xs text-zinc-400">
                  {total === 0 ? '生词本还是空的。' : '没有匹配的生词。'}
                </p>
                <p className="text-[11px] leading-relaxed text-zinc-600">
                  {total === 0
                    ? '阅读时选中单词点「收藏」，连同原文语境一起记录，之后用闪卡抽背巩固。'
                    : '换个关键词，或把掌握度筛选切回「全部」。'}
                </p>
              </div>
            ) : (
              <ul className="space-y-1.5">
                {filtered.map((card) => {
                  const jumpable = Boolean(onJumpToPage) && typeof card.pageNumber === 'number';
                  return (
                    <li
                      key={card.id}
                      className="rounded-xl border border-zinc-800 bg-zinc-900/50 px-2.5 py-2 transition-colors hover:border-zinc-700"
                    >
                      <div className="flex items-start gap-2">
                        <div className="min-w-0 flex-1">
                          <p className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
                            <span className="break-words text-[13px] font-semibold text-zinc-100">
                              {card.word}
                            </span>
                            {card.phonetic ? (
                              <span className="text-[11px] text-zinc-500">{card.phonetic}</span>
                            ) : null}
                          </p>

                          <p className="mt-0.5 break-words text-[12px] leading-relaxed text-emerald-300">
                            {card.meaning || '（暂无释义）'}
                          </p>

                          {card.contextSentence ? (
                            <p className="mt-1 border-l-2 border-zinc-800 pl-2 text-[11px] leading-relaxed text-zinc-500">
                              {card.contextSentence}
                            </p>
                          ) : null}

                          <div className="mt-1.5 flex flex-wrap items-center gap-1">
                            <Badge className={MASTERY_BADGE[card.mastery]}>
                              {MASTERY_LABEL[card.mastery]}
                            </Badge>

                            {typeof card.pageNumber === 'number' ? (
                              jumpable ? (
                                <button
                                  type="button"
                                  onClick={() => onJumpToPage?.(card.pageNumber as number)}
                                  title={`跳回第 ${card.pageNumber} 页`}
                                  className="inline-flex items-center gap-0.5 rounded-full bg-zinc-800 px-2 py-0.5 text-[11px] font-medium tabular-nums text-zinc-300 ring-1 ring-inset ring-zinc-700 transition-colors hover:bg-emerald-500/15 hover:text-emerald-300 hover:ring-emerald-500/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/60"
                                >
                                  [P{card.pageNumber}]
                                </button>
                              ) : (
                                <Badge className="bg-zinc-800 tabular-nums text-zinc-400 ring-zinc-700">
                                  [P{card.pageNumber}]
                                </Badge>
                              )
                            ) : null}

                            {card.reviewCount > 0 ? (
                              <span className="text-[10px] tabular-nums text-zinc-600">
                                复习 {card.reviewCount} 次
                              </span>
                            ) : null}
                          </div>
                        </div>

                        <div className="flex shrink-0 flex-col items-end gap-1">
                          <button
                            type="button"
                            onClick={() => onUpdateMastery(card.id, nextMastery(card.mastery))}
                            title={`当前「${MASTERY_LABEL[card.mastery]}」，点击切到「${
                              MASTERY_LABEL[nextMastery(card.mastery)]
                            }」`}
                            aria-label={`切换 ${card.word} 的掌握度`}
                            className="inline-flex min-h-7 items-center gap-1 rounded-lg border border-zinc-700 px-2 text-[11px] font-medium text-zinc-300 transition-colors hover:border-emerald-500/50 hover:text-emerald-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/60"
                          >
                            <RotateCcw className="size-3" aria-hidden />
                            {MASTERY_LABEL[nextMastery(card.mastery)]}
                          </button>

                          <button
                            type="button"
                            onClick={() => onDeleteCard(card.id)}
                            aria-label={`删除生词 ${card.word}`}
                            title="删除该生词"
                            className="inline-flex min-h-7 min-w-7 items-center justify-center rounded-lg border border-zinc-800 text-zinc-500 transition-colors hover:border-rose-500/40 hover:text-rose-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400/60"
                          >
                            <Trash2 className="size-3.5" aria-hidden />
                          </button>
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </>
      ) : (
        /* ---------------------------- 闪卡抽背 ---------------------------- */
        <div className="flex min-h-0 flex-1 flex-col px-3 pb-4 md:px-4">
          <div className="flex shrink-0 items-center gap-2 py-2">
            <GraduationCap className="size-3.5 text-emerald-400" aria-hidden />
            <span className="text-[11px] font-medium text-zinc-400">闪卡抽背</span>
            <span
              className="ml-auto inline-flex items-center gap-1 rounded-full bg-zinc-900 px-2 py-0.5 text-[11px] font-medium tabular-nums text-zinc-300 ring-1 ring-inset ring-zinc-700"
              aria-live="polite"
            >
              {deckCards.length === 0
                ? '0 / 0'
                : `${Math.min(quizIndex + 1, deckCards.length)} / ${deckCards.length}`}
            </span>
            <button
              type="button"
              onClick={startQuiz}
              disabled={filtered.length === 0}
              title="按当前筛选重新开始一轮"
              className="inline-flex min-h-7 items-center gap-1 rounded-lg border border-zinc-800 px-2 text-[11px] text-zinc-400 transition-colors hover:border-zinc-700 hover:text-zinc-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/60 disabled:cursor-not-allowed disabled:text-zinc-600"
            >
              <RotateCcw className="size-3" aria-hidden />
              重新开始
            </button>
          </div>

          {/* 进度条 */}
          <div className="h-1 shrink-0 overflow-hidden rounded-full bg-zinc-800">
            <div
              className="h-full rounded-full bg-emerald-500 transition-[width] duration-300"
              style={{
                width:
                  deckCards.length === 0
                    ? '0%'
                    : `${Math.min(100, (quizIndex / deckCards.length) * 100)}%`,
              }}
            />
          </div>

          {deckCards.length === 0 ? (
            <div className="mt-8 flex flex-col items-center gap-2 px-4 text-center">
              <GraduationCap className="size-7 text-zinc-600" aria-hidden />
              <p className="text-xs text-zinc-400">
                {total === 0 ? '还没有可背的单词。' : '当前筛选下没有可背的单词。'}
              </p>
              <button
                type="button"
                onClick={backToList}
                className="mt-1 inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-zinc-700 px-3 text-xs font-medium text-zinc-300 transition-colors hover:border-emerald-500/50 hover:text-emerald-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/60"
              >
                回到生词列表
                <ArrowRight className="size-3.5" aria-hidden />
              </button>
            </div>
          ) : quizFinished || !activeCard ? (
            <div className="mt-8 flex flex-col items-center gap-2 px-4 text-center">
              <Check className="size-8 text-emerald-400" aria-hidden />
              <p className="text-xs text-zinc-300">
                本轮完成：共复习 <span className="tabular-nums">{deckCards.length}</span> 个单词。
              </p>
              <p className="text-[11px] leading-relaxed text-zinc-600">
                「不认识」的单词建议再抽一轮；也可以先回列表调整筛选。
              </p>
              <div className="mt-1 flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={startQuiz}
                  className="inline-flex min-h-8 items-center gap-1.5 rounded-lg bg-emerald-600 px-3 text-xs font-medium text-white transition-colors hover:bg-emerald-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/60"
                >
                  <RotateCcw className="size-3.5" aria-hidden />
                  再来一轮
                </button>
                <button
                  type="button"
                  onClick={backToList}
                  className="inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-zinc-700 px-3 text-xs font-medium text-zinc-300 transition-colors hover:border-zinc-600 hover:text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/60"
                >
                  回到生词列表
                </button>
              </div>
            </div>
          ) : (
            <>
              {/* 卡片本体：点击翻面 */}
              <button
                type="button"
                ref={flipRef}
                onClick={() => setRevealed((open) => !open)}
                aria-expanded={revealed}
                aria-label={revealed ? '收起释义' : `查看 ${activeCard.word} 的释义`}
                className={cx(
                  'mt-2 flex min-h-44 w-full flex-col items-center justify-center gap-2 rounded-2xl border px-4 py-5 text-center transition-colors',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/60',
                  revealed
                    ? 'border-emerald-500/30 bg-emerald-500/[0.04]'
                    : 'border-zinc-800 bg-zinc-900/60 hover:border-zinc-700',
                )}
              >
                <span className="break-words text-lg font-semibold text-zinc-50">
                  {activeCard.word}
                </span>

                {activeCard.phonetic ? (
                  <span className="text-[11.5px] text-zinc-500">{activeCard.phonetic}</span>
                ) : null}

                {revealed ? (
                  <>
                    <span className="mt-1 break-words text-[13px] leading-relaxed text-emerald-300">
                      {activeCard.meaning || '（暂无释义）'}
                    </span>
                    {activeCard.contextSentence ? (
                      <span className="mt-1 max-w-prose break-words border-l-2 border-zinc-700 pl-2 text-left text-[11px] leading-relaxed text-zinc-500">
                        {activeCard.contextSentence}
                      </span>
                    ) : null}
                    <span className="mt-1 inline-flex items-center gap-1 text-[10px] tabular-nums text-zinc-600">
                      {MASTERY_LABEL[activeCard.mastery]}
                      {typeof activeCard.pageNumber === 'number'
                        ? ` · [P${activeCard.pageNumber}]`
                        : ''}
                      {activeCard.reviewCount > 0 ? ` · 已复习 ${activeCard.reviewCount} 次` : ''}
                    </span>
                  </>
                ) : (
                  <span className="mt-2 inline-flex items-center gap-1 text-[11px] text-zinc-500">
                    <Eye className="size-3.5" aria-hidden />
                    点击卡片查看释义与语境
                  </span>
                )}
              </button>

              {/* 三档自评 */}
              <div className="mt-2 grid grid-cols-3 gap-1.5">
                {RATING_BUTTONS.map((rating) => (
                  <button
                    key={rating.mastery}
                    type="button"
                    onClick={() => handleRate(rating.mastery)}
                    disabled={!revealed}
                    title={revealed ? rating.hint : '先翻面看释义，再自评'}
                    className={cx(
                      'inline-flex min-h-9 flex-col items-center justify-center gap-0.5 rounded-xl border px-2 py-1 text-[11.5px] font-medium transition-colors',
                      'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/60',
                      rating.className,
                      !revealed && 'cursor-not-allowed opacity-40 hover:bg-transparent',
                    )}
                  >
                    <span>{rating.label}</span>
                    <span className="text-[9.5px] font-normal opacity-70">{rating.hint}</span>
                  </button>
                ))}
              </div>

              <p className="mt-1.5 flex items-center justify-center gap-1 text-[10px] text-zinc-600">
                <ChevronRight className="size-3" aria-hidden />
                空格翻面 · 1 不认识 · 2 有点模糊 · 3 已掌握
              </p>
            </>
          )}
        </div>
      )}
    </div>
  );
}

export default VocabPanel;
