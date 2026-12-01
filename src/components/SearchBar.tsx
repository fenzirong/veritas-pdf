/**
 * SearchBar — floating Ctrl/⌘+F full-text search overlay.
 *
 * Design notes (PDF Expert / Acrobat Find bar):
 *  - Fully controlled: query text, case sensitivity, match list and the active index all live
 *    in the document controller; this component only renders and forwards intent.
 *  - Sleek dark card. Desktop docks to the top-right corner; on narrow screens it becomes a
 *    full-width bar pinned to the top edge.
 *  - The input auto-focuses on mount and its content is selected, so re-opening Find over an
 *    old query is a single keystroke away.
 *  - Keyboard contract: `Enter` → next hit, `Shift+Enter` → previous hit, `Escape` → close.
 *    Key events stop propagating so the reader's global shortcuts never double-handle them.
 *  - The snippet list shows at most `MAX_VISIBLE_SNIPPETS` rows and *windows* around the active
 *    match, so navigating to hit #1200 still shows its neighbours instead of an empty list.
 */

import { useEffect, useMemo, useRef } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactElement } from 'react';
import { ChevronDown, ChevronUp, Loader2, Search, X } from 'lucide-react';

import type { SearchMatch } from '../types';

/* -------------------------------------------------------------------------- */
/* Public contract                                                            */
/* -------------------------------------------------------------------------- */

export interface SearchBarProps {
  query: string;
  onQueryChange: (q: string) => void;
  caseSensitive: boolean;
  onToggleCaseSensitive: () => void;
  matches: SearchMatch[];
  activeIndex: number;
  onSelectMatch: (index: number) => void;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
  isIndexing?: boolean;
}

/* -------------------------------------------------------------------------- */
/* Tunables                                                                   */
/* -------------------------------------------------------------------------- */

/** Hard cap on rendered snippet rows (spec: up to 40). */
const MAX_VISIBLE_SNIPPETS = 40;

/** Keep the active row roughly centred inside the window. */
const WINDOW_LEAD = 20;

interface WindowedMatch {
  match: SearchMatch;
  /** Index in the *full* `matches` array — never the window offset. */
  index: number;
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function countLabel(activeIndex: number, total: number): string {
  if (total <= 0) return '0 / 0';
  const position = Math.min(Math.max(activeIndex, 0), total - 1) + 1;
  return `${position} / ${total}`;
}

function buildWindow(matches: SearchMatch[], activeIndex: number): WindowedMatch[] {
  if (matches.length === 0) return [];

  const total = matches.length;
  if (total <= MAX_VISIBLE_SNIPPETS) {
    return matches.map((match, index) => ({ match, index }));
  }

  const anchor = Math.min(Math.max(activeIndex, 0), total - 1);
  const start = Math.min(Math.max(anchor - WINDOW_LEAD, 0), total - MAX_VISIBLE_SNIPPETS);

  return matches
    .slice(start, start + MAX_VISIBLE_SNIPPETS)
    .map((match, offset) => ({ match, index: start + offset }));
}

/* -------------------------------------------------------------------------- */
/* Component                                                                  */
/* -------------------------------------------------------------------------- */

export function SearchBar({
  query,
  onQueryChange,
  caseSensitive,
  onToggleCaseSensitive,
  matches,
  activeIndex,
  onSelectMatch,
  onPrev,
  onNext,
  onClose,
  isIndexing = false,
}: SearchBarProps): ReactElement {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const visibleMatches = useMemo(
    () => buildWindow(matches, activeIndex),
    [matches, activeIndex],
  );

  const hasMatches = matches.length > 0;
  const isActiveMatchWindowed = visibleMatches.some((entry) => entry.index === activeIndex);

  /* ------------------------------- autofocus ------------------------------ */

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus({ preventScroll: true });
    // Re-opening Find on an existing query should be replaceable in one keystroke.
    try {
      input.setSelectionRange(0, input.value.length);
    } catch {
      // `setSelectionRange` throws on some input types / WebViews; focusing is enough.
    }
  }, []);

  /* --------------------------- keep active visible ------------------------ */

  useEffect(() => {
    const list = listRef.current;
    if (!list || activeIndex < 0) return;
    const node = list.querySelector<HTMLElement>(`[data-match-index="${activeIndex}"]`);
    if (!node) return;
    node.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, visibleMatches]);

  /* -------------------------------- keyboard ------------------------------ */

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      if (event.shiftKey) {
        onPrev();
      } else {
        onNext();
      }
      return;
    }

    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }

    // Everything else (typing, caret movement) belongs to the input; keep the reader's
    // global handlers out of the way while Find is focused.
    event.stopPropagation();
  };

  const handleCardKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    onClose();
  };

  /* -------------------------------- render -------------------------------- */

  return (
    <div
      role="search"
      aria-label="全文搜索"
      onKeyDown={handleCardKeyDown}
      className={[
        'fixed z-50 flex flex-col overflow-hidden rounded-2xl border border-white/10',
        'bg-slate-900/95 text-slate-100 shadow-[0_18px_48px_-12px_rgba(2,6,23,0.75)] backdrop-blur-xl',
        // `.vp-pop-in` in index.css already honours `prefers-reduced-motion`.
        'vp-pop-in',
        // Mobile: full-width bar pinned to the top edge. Desktop: floating card, top-right.
        'inset-x-2 top-2 sm:inset-x-auto sm:top-4 sm:right-4 sm:w-[26rem]',
      ].join(' ')}
    >
      {/* ------------------------------ input row ------------------------------ */}
      <div className="flex items-center gap-1.5 px-2.5 py-2">
        <Search className="h-4 w-4 shrink-0 text-slate-400" aria-hidden="true" />

        <input
          ref={inputRef}
          type="text"
          value={query}
          inputMode="search"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          placeholder="在文档中查找…"
          aria-label="搜索关键词"
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={handleInputKeyDown}
          className="min-w-0 flex-1 bg-transparent text-[13px] leading-6 text-slate-100 placeholder:text-slate-500 focus:outline-none"
        />

        {isIndexing ? (
          <Loader2
            className="h-3.5 w-3.5 shrink-0 animate-spin text-sky-400"
            aria-label="正在建立搜索索引"
          />
        ) : null}

        <span
          className="vp-tabular shrink-0 px-1 text-[11px] font-medium text-slate-400"
          aria-live="polite"
        >
          {countLabel(activeIndex, matches.length)}
        </span>

        <button
          type="button"
          onClick={onToggleCaseSensitive}
          aria-pressed={caseSensitive}
          aria-label="区分大小写"
          title={caseSensitive ? '区分大小写：开' : '区分大小写：关'}
          className={[
            'flex h-6 shrink-0 items-center justify-center rounded px-1.5 text-[11px] font-semibold transition-colors',
            caseSensitive
              ? 'bg-indigo-500/90 text-white shadow-sm'
              : 'text-slate-400 hover:bg-white/10 hover:text-slate-200',
          ].join(' ')}
        >
          Aa
        </button>

        <div className="flex shrink-0 items-center">
          <button
            type="button"
            onClick={onPrev}
            disabled={!hasMatches}
            aria-label="上一个匹配"
            title="上一个匹配 (Shift+Enter)"
            className="flex h-6 w-6 items-center justify-center rounded text-slate-400 transition-colors hover:bg-white/10 hover:text-slate-100 disabled:cursor-default disabled:opacity-35 disabled:hover:bg-transparent"
          >
            <ChevronUp className="h-4 w-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={onNext}
            disabled={!hasMatches}
            aria-label="下一个匹配"
            title="下一个匹配 (Enter)"
            className="flex h-6 w-6 items-center justify-center rounded text-slate-400 transition-colors hover:bg-white/10 hover:text-slate-100 disabled:cursor-default disabled:opacity-35 disabled:hover:bg-transparent"
          >
            <ChevronDown className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <button
          type="button"
          onClick={onClose}
          aria-label="关闭搜索"
          title="关闭 (Esc)"
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-slate-400 transition-colors hover:bg-white/10 hover:text-slate-100"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>

      {/* ------------------------------- snippets ------------------------------ */}
      {hasMatches ? (
        <div className="border-t border-white/10">
          <div ref={listRef} className="vp-scroll max-h-[min(52vh,22rem)] overflow-y-auto py-1">
            <ul className="flex flex-col">
              {visibleMatches.map(({ match, index }) => {
                const isActive = index === activeIndex;
                return (
                  <li key={match.id || `${match.pageNumber}-${index}`}>
                    <button
                      type="button"
                      data-match-index={index}
                      onClick={() => onSelectMatch(index)}
                      className={[
                        'flex w-full items-start gap-2 px-2.5 py-1.5 text-left text-[12px] leading-snug transition-colors',
                        isActive
                          ? 'bg-indigo-500/25 text-slate-50'
                          : 'text-slate-300 hover:bg-white/[0.07]',
                      ].join(' ')}
                    >
                      <span
                        className={[
                          'vp-tabular mt-px shrink-0 rounded px-1 py-px text-[10px] font-semibold ring-1',
                          isActive
                            ? 'bg-indigo-400/30 text-indigo-100 ring-indigo-300/40'
                            : 'bg-white/10 text-slate-300 ring-white/10',
                        ].join(' ')}
                      >
                        [P{match.pageNumber}]
                      </span>
                      <span className="min-w-0 flex-1 break-words">
                        {match.snippetBefore}
                        <mark className="rounded-sm bg-amber-300 px-0.5 font-semibold text-slate-900">
                          {match.matchText}
                        </mark>
                        {match.snippetAfter}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>

            {matches.length > MAX_VISIBLE_SNIPPETS ? (
              <p className="px-2.5 pt-1 pb-0.5 text-[10px] text-slate-500">
                {isActiveMatchWindowed
                  ? `显示第 ${visibleMatches[0].index + 1}–${visibleMatches[visibleMatches.length - 1].index + 1} 条，共 ${matches.length} 条匹配`
                  : `共 ${matches.length} 条匹配`}
              </p>
            ) : null}
          </div>
        </div>
      ) : (
        <div className="border-t border-white/10 px-2.5 py-2 text-[11px] text-slate-400">
          {isIndexing
            ? '正在建立全文索引…'
            : query.trim()
              ? '无匹配结果。'
              : '输入关键词开始全文搜索；Enter 下一个，Shift+Enter 上一个，Esc 关闭。'}
        </div>
      )}
    </div>
  );
}

export default SearchBar;
