/**
 * VeritasPDF — 番茄钟专注计时器（工具栏 Pill + 弹出面板）
 *
 * 设计参考：
 * - Forest / Session：工具栏内常驻极简计时胶囊，点开才是完整控制台
 * - Readwise Reader：专注 / 休息两态用冷暖色区分，跑起来才有动效
 *
 * 本组件自持计时状态（`setInterval` 每秒递减），只在「阶段结束」时向上回报：
 * `onPhaseComplete(phase, completedCount)`，由上层决定是否弹通知 / 记统计。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { CheckCircle2, Pause, Play, RotateCcw, Timer } from 'lucide-react';

/* -------------------------------------------------------------------------- */
/* 公共契约                                                                     */
/* -------------------------------------------------------------------------- */

export type PomodoroPhase = 'focus' | 'break';

export interface PomodoroWidgetProps {
  /** 一个阶段（专注或休息）自然走完时触发；`completedCount` 为累计完成的专注轮数 */
  onPhaseComplete?: (phase: 'focus' | 'break', completedCount: number) => void;
}

/* -------------------------------------------------------------------------- */
/* 模式定义                                                                     */
/* -------------------------------------------------------------------------- */

export type PomodoroModeId = 'focus-25' | 'deep-45' | 'break-5';

export interface PomodoroMode {
  id: PomodoroModeId;
  label: string;
  minutes: number;
  phase: PomodoroPhase;
  /** 面板内的强调色，与 pill 的运行态保持一致 */
  tone: 'indigo' | 'amber' | 'emerald';
}

const MODES: Record<PomodoroModeId, PomodoroMode> = {
  'focus-25': { id: 'focus-25', label: '25分 专注', minutes: 25, phase: 'focus', tone: 'indigo' },
  'deep-45': { id: 'deep-45', label: '45分 深度', minutes: 45, phase: 'focus', tone: 'amber' },
  'break-5': { id: 'break-5', label: '5分 休息', minutes: 5, phase: 'break', tone: 'emerald' },
};

const MODE_ORDER: readonly PomodoroModeId[] = ['focus-25', 'deep-45', 'break-5'];

const DEFAULT_MODE_ID: PomodoroModeId = 'focus-25';

/* -------------------------------------------------------------------------- */
/* 纯函数工具                                                                   */
/* -------------------------------------------------------------------------- */

/** 秒数 → `MM:SS`（超过 99 分钟也不截断分钟位）。 */
export function formatClock(totalSeconds: number): string {
  const safe = Number.isFinite(totalSeconds) ? Math.max(0, Math.floor(totalSeconds)) : 0;
  const minutes = Math.floor(safe / 60);
  const seconds = safe % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function totalSecondsOf(modeId: PomodoroModeId): number {
  return MODES[modeId].minutes * 60;
}

/* -------------------------------------------------------------------------- */
/* 样式常量                                                                     */
/* -------------------------------------------------------------------------- */

const PILL_IDLE =
  'border-slate-700/70 bg-slate-900/75 text-slate-300 hover:border-indigo-500/60 hover:bg-slate-800/80 hover:text-slate-100';

const PILL_FOCUS_RUNNING =
  'border-amber-400/45 bg-amber-500/10 text-amber-200 shadow-[0_0_18px_-6px_rgba(251,191,36,0.55)]';

const PILL_BREAK_RUNNING =
  'border-emerald-400/45 bg-emerald-500/10 text-emerald-200 shadow-[0_0_18px_-6px_rgba(52,211,153,0.55)]';

const MODE_TONE_ACTIVE: Record<PomodoroMode['tone'], string> = {
  indigo: 'border-indigo-400/60 bg-indigo-500/20 text-indigo-100',
  amber: 'border-amber-400/60 bg-amber-500/20 text-amber-100',
  emerald: 'border-emerald-400/60 bg-emerald-500/20 text-emerald-100',
};

/* -------------------------------------------------------------------------- */
/* 主组件                                                                       */
/* -------------------------------------------------------------------------- */

export function PomodoroWidget({ onPhaseComplete }: PomodoroWidgetProps): ReactElement {
  const [modeId, setModeId] = useState<PomodoroModeId>(DEFAULT_MODE_ID);
  const [secondsLeft, setSecondsLeft] = useState<number>(() => totalSecondsOf(DEFAULT_MODE_ID));
  const [running, setRunning] = useState(false);
  const [completedCount, setCompletedCount] = useState(0);
  const [open, setOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const completedRef = useRef(0);
  const onPhaseCompleteRef = useRef<PomodoroWidgetProps['onPhaseComplete']>(onPhaseComplete);

  // 回调放进 ref：计时器不因上层重新渲染而重启
  useEffect(() => {
    onPhaseCompleteRef.current = onPhaseComplete;
  }, [onPhaseComplete]);

  const mode = MODES[modeId];
  const totalSeconds = mode.minutes * 60;
  const progress = totalSeconds > 0 ? 1 - secondsLeft / totalSeconds : 0;
  const percent = Math.min(100, Math.max(0, progress * 100));
  const idle = !running && secondsLeft === totalSeconds;

  /* ---------------------------- 每秒递减 ---------------------------- */

  useEffect(() => {
    if (!running) return undefined;
    const timerId = window.setInterval(() => {
      setSecondsLeft((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => window.clearInterval(timerId);
  }, [running]);

  /* ------------------------- 阶段自然结束 --------------------------- */

  useEffect(() => {
    if (!running || secondsLeft > 0) return;

    setRunning(false);

    const finishedPhase = mode.phase;
    const nextCount = finishedPhase === 'focus' ? completedRef.current + 1 : completedRef.current;

    if (finishedPhase === 'focus') {
      completedRef.current = nextCount;
      setCompletedCount(nextCount);
      setNotice(`第 ${nextCount} 个番茄完成，休息 5 分钟吧`);
    } else {
      setNotice('休息结束，回到论文继续啃');
    }

    onPhaseCompleteRef.current?.(finishedPhase, nextCount);
  }, [running, secondsLeft, mode]);

  /* ---------------------------- 提示自动消失 ------------------------- */

  useEffect(() => {
    if (!notice) return undefined;
    const timeoutId = window.setTimeout(() => setNotice(null), 4200);
    return () => window.clearTimeout(timeoutId);
  }, [notice]);

  /* ---------------------------- 点击外部 / Esc 关闭 ------------------- */

  useEffect(() => {
    if (!open) return undefined;

    const handlePointerDown = (event: MouseEvent): void => {
      if (!rootRef.current) return;
      if (event.target instanceof Node && !rootRef.current.contains(event.target)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false);
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  /* ------------------------------- 操作 ----------------------------- */

  const handleSelectMode = useCallback((next: PomodoroModeId) => {
    setModeId(next);
    setSecondsLeft(totalSecondsOf(next));
    setRunning(false);
  }, []);

  const handleStart = useCallback(() => {
    setSecondsLeft((prev) => (prev > 0 ? prev : totalSecondsOf(modeId)));
    setRunning(true);
    setNotice(null);
  }, [modeId]);

  const handlePause = useCallback(() => setRunning(false), []);

  const handleReset = useCallback(() => {
    setRunning(false);
    setSecondsLeft(totalSecondsOf(modeId));
    setNotice(null);
  }, [modeId]);

  /* ------------------------------- 渲染 ----------------------------- */

  const pillTone = running
    ? mode.phase === 'break'
      ? PILL_BREAK_RUNNING
      : PILL_FOCUS_RUNNING
    : PILL_IDLE;

  const clockTone = running
    ? mode.phase === 'break'
      ? 'text-emerald-200'
      : 'text-amber-200'
    : 'text-slate-300';

  const iconTone = running
    ? mode.phase === 'break'
      ? 'text-emerald-300'
      : 'text-amber-300 motion-safe:animate-pulse'
    : 'text-slate-400 group-hover:text-indigo-300';

  return (
    <div ref={rootRef} className="relative inline-flex text-left">
      {/* ---------------------------- 工具栏胶囊 ---------------------------- */}
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`番茄钟，${mode.label}，剩余 ${formatClock(secondsLeft)}${
          running ? '（计时中）' : '（已暂停）'
        }`}
        title={`${mode.label} · 已完成 ${completedCount} 个番茄`}
        className={`group inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12px] font-medium transition-all duration-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-950 ${pillTone}`}
      >
        <Timer
          size={13}
          aria-hidden
          className={`shrink-0 transition-colors duration-200 ${iconTone}`}
        />
        <span
          className={`font-mono text-[12px] leading-none tabular-nums tracking-tight ${clockTone}`}
        >
          {formatClock(secondsLeft)}
        </span>
        {idle ? null : (
          <span
            aria-hidden
            className={`h-1.5 w-1.5 shrink-0 rounded-full ${
              running
                ? mode.phase === 'break'
                  ? 'bg-emerald-300 motion-safe:animate-pulse'
                  : 'bg-amber-300 motion-safe:animate-pulse'
                : 'bg-slate-500'
            }`}
          />
        )}
      </button>

      {/* ------------------------------ 弹出面板 ---------------------------- */}
      {open ? (
        <div
          role="dialog"
          aria-label="番茄钟设置"
          className="absolute right-0 top-full z-50 mt-2 w-[268px] origin-top-right overflow-hidden rounded-xl border border-slate-700/70 bg-slate-900/95 shadow-[0_24px_48px_-20px_rgba(2,6,23,0.9)] backdrop-blur-md"
        >
          {/* 顶部进度线 */}
          <div className="h-0.5 w-full bg-slate-800">
            <div
              className={`h-full transition-[width] duration-500 ease-linear ${
                mode.tone === 'emerald'
                  ? 'bg-emerald-400'
                  : mode.tone === 'amber'
                    ? 'bg-amber-400'
                    : 'bg-indigo-400'
              }`}
              style={{ width: `${percent}%` }}
            />
          </div>

          <div className="space-y-3 p-3">
            {/* 大数字 */}
            <div className="flex items-baseline justify-between gap-2">
              <span
                className={`font-mono text-[26px] font-semibold leading-none tabular-nums ${clockTone}`}
              >
                {formatClock(secondsLeft)}
              </span>
              <span className="text-[10.5px] font-medium uppercase tracking-[0.14em] text-slate-500">
                {mode.phase === 'focus' ? 'Focus' : 'Break'}
              </span>
            </div>

            {/* 模式 */}
            <div role="group" aria-label="计时模式" className="grid grid-cols-3 gap-1.5">
              {MODE_ORDER.map((id) => {
                const option = MODES[id];
                const active = id === modeId;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => handleSelectMode(id)}
                    aria-pressed={active}
                    className={`rounded-lg border px-1 py-1.5 text-[10.5px] font-medium leading-tight transition-colors ${
                      active
                        ? MODE_TONE_ACTIVE[option.tone]
                        : 'border-slate-700/70 bg-slate-800/40 text-slate-400 hover:border-slate-600 hover:text-slate-200'
                    }`}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>

            {/* 控制键 */}
            <div className="flex items-center gap-1.5">
              {running ? (
                <button
                  type="button"
                  onClick={handlePause}
                  className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-slate-700/70 bg-slate-800/70 px-2 py-1.5 text-[11.5px] font-medium text-slate-200 transition-colors hover:border-slate-600 hover:bg-slate-700/70"
                >
                  <Pause size={13} aria-hidden />
                  暂停
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handleStart}
                  className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-indigo-400/60 bg-indigo-500/85 px-2 py-1.5 text-[11.5px] font-semibold text-white transition-colors hover:bg-indigo-500"
                >
                  <Play size={13} aria-hidden />
                  {idle ? '开始' : '继续'}
                </button>
              )}
              <button
                type="button"
                onClick={handleReset}
                aria-label="重置当前计时"
                title="重置"
                className="inline-flex items-center justify-center gap-1 rounded-lg border border-slate-700/70 bg-slate-800/40 px-2 py-1.5 text-[11.5px] font-medium text-slate-400 transition-colors hover:border-slate-600 hover:text-slate-200"
              >
                <RotateCcw size={13} aria-hidden />
                重置
              </button>
            </div>

            {/* 完成计数 */}
            <div className="flex items-center justify-between gap-2 rounded-lg border border-slate-700/60 bg-slate-800/45 px-2 py-1.5">
              <span className="inline-flex items-center gap-1.5 text-[11px] text-slate-400">
                <CheckCircle2
                  size={12}
                  aria-hidden
                  className={completedCount > 0 ? 'text-emerald-400' : 'text-slate-600'}
                />
                已完成
                <strong className="font-mono text-[12px] font-semibold tabular-nums text-slate-200">
                  {completedCount}
                </strong>
                个番茄
                <span className="sr-only">（累计完成的专注轮数）</span>
              </span>
              {completedCount > 0 ? (
                <div className="flex items-center gap-0.5" aria-hidden>
                  {Array.from({ length: Math.min(completedCount, 5) }).map((_, index) => (
                    <span
                      key={index}
                      className="h-1.5 w-1.5 rounded-full bg-rose-400/80 shadow-[0_0_6px_-1px_rgba(251,113,133,0.9)]"
                    />
                  ))}
                  {completedCount > 5 ? (
                    <span className="ml-0.5 font-mono text-[9.5px] text-slate-500">
                      +{completedCount - 5}
                    </span>
                  ) : null}
                </div>
              ) : null}
            </div>

            {/* 阶段结束提示 */}
            <p
              className={`text-[10.5px] leading-snug transition-colors ${
                notice ? 'text-emerald-300' : 'text-slate-500'
              }`}
            >
              {notice ?? '专注 25 分钟 + 休息 5 分钟，一个番茄循环。'}
            </p>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export default PomodoroWidget;
