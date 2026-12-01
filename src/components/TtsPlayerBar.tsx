/**
 * VeritasPDF — 朗读播放条（TTS Player Bar）
 *
 * 参考实现：
 * - Speechify：底部悬浮迷你播控，随时可折叠
 * - Readest / 微信读书：原文 / 译文 / 双语切换，倍速循环，当前段文本预览
 *
 * 纯受控组件：播放状态、模式、倍速全部由上层持有，本组件只负责渲染与回调。
 */

import type { ReactElement } from 'react';
import { Pause, Play, SkipBack, SkipForward, Square, Volume2, X } from 'lucide-react';
import type { TtsMode } from '../types';
import { TTS_MODE_LABELS, TTS_RATE_STEPS } from '../services/ttsService';

/* -------------------------------------------------------------------------- */
/* 公共契约                                                                     */
/* -------------------------------------------------------------------------- */

export interface TtsPlayerBarProps {
  isPlaying: boolean;
  isPaused: boolean;
  mode: TtsMode;
  rate: number;
  currentIndex: number;
  totalItems: number;
  currentText: string;
  supported: boolean;
  onPlayPause: () => void;
  onStop: () => void;
  onPrev: () => void;
  onNext: () => void;
  onModeChange: (mode: TtsMode) => void;
  onRateChange: (rate: number) => void;
  onClose: () => void;
}

/* -------------------------------------------------------------------------- */
/* 常量                                                                         */
/* -------------------------------------------------------------------------- */

const MODE_ORDER: readonly TtsMode[] = ['source', 'translated', 'bilingual'];

/** `0.8 → "0.8x"`，`1 → "1.0x"`，`1.25 → "1.25x"`。 */
export function formatTtsRate(rate: number): string {
  const safe = Number.isFinite(rate) ? rate : 1;
  return `${Number.isInteger(safe) ? safe.toFixed(1) : safe}x`;
}

/** 跳到倍速档位的下一格，到末尾回到 0.8x。 */
export function nextTtsRate(rate: number): number {
  const index = TTS_RATE_STEPS.findIndex((step) => Math.abs(step - rate) < 0.001);
  const nextIndex = index < 0 ? 1 : (index + 1) % TTS_RATE_STEPS.length;
  return TTS_RATE_STEPS[nextIndex] ?? 1;
}

/* -------------------------------------------------------------------------- */
/* 主组件                                                                       */
/* -------------------------------------------------------------------------- */

export function TtsPlayerBar({
  isPlaying,
  isPaused,
  mode,
  rate,
  currentIndex,
  totalItems,
  currentText,
  supported,
  onPlayPause,
  onStop,
  onPrev,
  onNext,
  onModeChange,
  onRateChange,
  onClose,
}: TtsPlayerBarProps): ReactElement {
  const safeTotal = Math.max(0, Math.trunc(totalItems) || 0);
  const position = currentIndex >= 0 ? Math.min(currentIndex + 1, safeTotal) : 0;
  const progress = safeTotal > 0 ? Math.min(100, Math.max(0, (position / safeTotal) * 100)) : 0;

  const playing = isPlaying && !isPaused;
  const disabled = !supported;
  const preview = currentText.trim();

  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-0 z-40 flex justify-center px-2 pb-2 sm:px-4 sm:pb-4">
      <div
        role="region"
        aria-label="朗读播放条"
        className="vp-surface vp-fade-in vp-bottom-dock pointer-events-auto relative flex w-full max-w-3xl items-center gap-1 overflow-hidden rounded-2xl border px-2 py-1.5 shadow-2xl sm:gap-2 sm:px-3"
        style={{ borderColor: 'var(--vp-border)' }}
      >
        {/* 顶部进度线 */}
        <div
          className="absolute inset-x-0 top-0 h-0.5"
          style={{ background: 'var(--vp-border-soft)' }}
        >
          <div
            className="h-full transition-[width] duration-300"
            style={{ width: `${progress}%`, background: 'var(--vp-accent)' }}
          />
        </div>

        {/* 标识 + 当前条目 */}
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full"
            style={{ background: 'color-mix(in srgb, var(--vp-accent) 16%, transparent)' }}
            aria-hidden
          >
            <Volume2 size={14} style={{ color: 'var(--vp-accent-text)' }} />
          </span>
          <div className="min-w-0 flex-1">
            <p
              className="vp-text-soft truncate text-[11.5px] leading-tight"
              title={preview || undefined}
            >
              {preview || (supported ? '准备朗读全文…' : '当前环境不支持语音合成')}
            </p>
            <p className="vp-text-muted vp-tabular mt-0.5 flex items-center gap-1 text-[10px] leading-tight">
              <span>{TTS_MODE_LABELS[mode]}</span>
              <span aria-hidden>·</span>
              <span>
                {position} / {safeTotal}
              </span>
              <span aria-hidden>·</span>
              <span>{formatTtsRate(rate)}</span>
              {isPaused && isPlaying ? <span className="vp-accent-text ml-1">已暂停</span> : null}
            </p>
          </div>
        </div>

        {/* 模式 pill：原文 / 译文 / 双语 */}
        <div
          className="hidden shrink-0 items-center gap-0.5 rounded-full border p-0.5 sm:flex"
          role="group"
          aria-label="朗读模式"
          style={{ borderColor: 'var(--vp-border-soft)', background: 'var(--vp-surface-2)' }}
        >
          {MODE_ORDER.map((option) => {
            const active = option === mode;
            return (
              <button
                key={option}
                type="button"
                className="rounded-full px-2 py-0.5 text-[10.5px] font-medium transition-colors disabled:opacity-40"
                aria-pressed={active}
                disabled={disabled}
                onClick={() => onModeChange(option)}
                style={
                  active
                    ? {
                        background: 'var(--vp-accent)',
                        color: '#fff',
                      }
                    : { color: 'var(--vp-text-muted)' }
                }
              >
                {TTS_MODE_LABELS[option]}
              </button>
            );
          })}
        </div>

        {/* 移动端：单键循环模式 */}
        <button
          type="button"
          className="vp-btn shrink-0 px-2 py-1 text-[10.5px] sm:hidden"
          disabled={disabled}
          aria-label={`切换朗读模式，当前${TTS_MODE_LABELS[mode]}`}
          onClick={() => {
            const index = MODE_ORDER.indexOf(mode);
            onModeChange(MODE_ORDER[(index + 1) % MODE_ORDER.length] ?? 'source');
          }}
        >
          {TTS_MODE_LABELS[mode]}
        </button>

        {/* 倍速循环 */}
        <button
          type="button"
          className="vp-btn vp-tabular shrink-0 px-1.5 py-1 text-[10.5px]"
          disabled={disabled}
          aria-label={`切换朗读倍速，当前 ${formatTtsRate(rate)}`}
          title="倍速：0.8x → 1.0x → 1.25x → 1.5x"
          onClick={() => onRateChange(nextTtsRate(rate))}
        >
          {formatTtsRate(rate)}
        </button>

        {/* 播控 */}
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            className="vp-btn vp-btn-ghost vp-btn-icon"
            disabled={disabled}
            aria-label="上一段"
            title="上一段"
            onClick={onPrev}
          >
            <SkipBack size={14} aria-hidden />
          </button>

          <button
            type="button"
            className="vp-btn vp-btn-primary vp-btn-icon"
            disabled={disabled}
            aria-label={playing ? '暂停朗读' : '开始朗读'}
            title={playing ? '暂停' : '播放'}
            onClick={onPlayPause}
          >
            {playing ? <Pause size={14} aria-hidden /> : <Play size={14} aria-hidden />}
          </button>

          <button
            type="button"
            className="vp-btn vp-btn-ghost vp-btn-icon"
            disabled={disabled}
            aria-label="下一段"
            title="下一段"
            onClick={onNext}
          >
            <SkipForward size={14} aria-hidden />
          </button>

          <button
            type="button"
            className="vp-btn vp-btn-ghost vp-btn-icon"
            disabled={disabled}
            aria-label="停止朗读"
            title="停止"
            onClick={onStop}
          >
            <Square size={13} aria-hidden />
          </button>
        </div>

        {/* 关闭 */}
        <button
          type="button"
          className="vp-btn vp-btn-ghost vp-btn-icon vp-text-muted shrink-0"
          aria-label="关闭朗读播放条"
          title="关闭"
          onClick={onClose}
        >
          <X size={14} aria-hidden />
        </button>
      </div>
    </div>
  );
}

export default TtsPlayerBar;
