/**
 * VeritasPDF — 课堂录音抽屉（Audio Notes Drawer）
 *
 * 参考实现：
 * - Notability：课堂录音与笔记同页锚定，回听时一键跳回对应页
 * - MarginNote：录音按页归档，形成「页码 → 录音」的可检索索引
 *
 * 采集链路：navigator.mediaDevices.getUserMedia({ audio: true }) → MediaRecorder
 *          → Blob → FileReader.readAsDataURL → AudioMemo（存入上层持久化）。
 *
 * 受控边界：录音列表、删除、跳页全部由上层持有；本组件仅持有「采集状态」这类瞬时 UI 状态。
 * 兼容性：Android WebView / 桌面浏览器需安全上下文（HTTPS 或 localhost），
 * 缺少 MediaRecorder 或 getUserMedia 时给出明确的中文提示，而不是静默失败。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { Circle, Download, Mic, Pause, Play, Square, Trash2, X } from 'lucide-react';
import type { AudioMemo } from '../types';

/* -------------------------------------------------------------------------- */
/* 公共契约                                                                     */
/* -------------------------------------------------------------------------- */

export interface AudioNotesDrawerProps {
  docId: string;
  currentPage: number;
  memos: AudioMemo[];
  onSaveMemo: (memo: AudioMemo) => void;
  onDeleteMemo: (memoId: string) => void;
  onJumpToPage: (pageNumber: number) => void;
  onClose: () => void;
}

/* -------------------------------------------------------------------------- */
/* 工具函数                                                                     */
/* -------------------------------------------------------------------------- */

type RecorderStatus = 'idle' | 'recording' | 'paused' | 'processing';

type MemoFilter = 'current' | 'all';

const MIME_CANDIDATES: readonly string[] = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/ogg;codecs=opus',
  'audio/mp4',
];

/** `75` → `"01:15"`；用于计时器与条目时长。 */
export function formatClock(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const minutes = Math.floor(safe / 60);
  const rest = safe % 60;
  return `${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
}

function pickMimeType(): string {
  if (typeof MediaRecorder === 'undefined') return '';
  if (typeof MediaRecorder.isTypeSupported !== 'function') return '';
  const match = MIME_CANDIDATES.find((candidate) => MediaRecorder.isTypeSupported(candidate));
  return match ?? '';
}

function extensionFor(mimeType: string): string {
  if (mimeType.includes('ogg')) return 'ogg';
  if (mimeType.includes('mp4')) return 'm4a';
  return 'webm';
}

function safeFileSegment(value: string): string {
  const cleaned = value.replace(/[\\/:*?"<>|\s]+/g, '-').replace(/-+/g, '-');
  return cleaned.replace(/^-|-$/g, '') || 'starnote';
}

function describeMicError(error: unknown): string {
  if (error instanceof DOMException) {
    switch (error.name) {
      case 'NotAllowedError':
      case 'PermissionDeniedError':
        return '麦克风权限被拒绝。请在系统或浏览器设置中允许 VeritasPDF 使用麦克风后重试。';
      case 'NotFoundError':
      case 'DevicesNotFoundError':
        return '没有检测到可用的麦克风设备，请接入麦克风后重试。';
      case 'NotReadableError':
      case 'TrackStartError':
        return '麦克风正被其他应用占用，关闭占用程序后再试。';
      case 'SecurityError':
        return '当前页面不是安全上下文（需 HTTPS 或 localhost），无法录音。';
      default:
        return `录音启动失败：${error.message || error.name}`;
    }
  }
  if (error instanceof Error) return `录音启动失败：${error.message}`;
  return '录音启动失败，请稍后重试。';
}

function createMemoId(): string {
  return `memo-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/* -------------------------------------------------------------------------- */
/* 主组件                                                                       */
/* -------------------------------------------------------------------------- */

export function AudioNotesDrawer({
  docId,
  currentPage,
  memos,
  onSaveMemo,
  onDeleteMemo,
  onJumpToPage,
  onClose,
}: AudioNotesDrawerProps): ReactElement {
  const [status, setStatus] = useState<RecorderStatus>('idle');
  const [elapsedMs, setElapsedMs] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<MemoFilter>('current');

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const elapsedRef = useRef(0);

  const mediaRecorderSupported =
    typeof window !== 'undefined' && typeof window.MediaRecorder !== 'undefined';
  const micSupported =
    typeof navigator !== 'undefined' &&
    typeof navigator.mediaDevices !== 'undefined' &&
    typeof navigator.mediaDevices.getUserMedia === 'function';
  const supported = mediaRecorderSupported && micSupported;

  const busy = status === 'recording' || status === 'paused';

  /* 计时器：仅在录制中累加（暂停时不增长） */
  useEffect(() => {
    if (status !== 'recording') return undefined;
    const timer = window.setInterval(() => {
      elapsedRef.current += 200;
      setElapsedMs(elapsedRef.current);
    }, 200);
    return () => window.clearInterval(timer);
  }, [status]);

  const releaseStream = useCallback((): void => {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
  }, []);

  /* 卸载时释放麦克风与录音器，避免话筒常亮 */
  useEffect(
    () => () => {
      const recorder = recorderRef.current;
      if (recorder && recorder.state !== 'inactive') {
        recorder.onstop = null;
        recorder.onerror = null;
        try {
          recorder.stop();
        } catch {
          /* 已释放的录制器直接忽略 */
        }
      }
      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
      recorderRef.current = null;
      chunksRef.current = [];
    },
    [],
  );

  /* Esc 关闭（录制中关闭走静默丢弃，避免残留录制器） */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      const recorder = recorderRef.current;
      if (recorder && recorder.state !== 'inactive') {
        recorder.onstop = null;
        recorder.onerror = null;
        try {
          recorder.stop();
        } catch {
          /* 忽略 */
        }
      }
      releaseStream();
      recorderRef.current = null;
      chunksRef.current = [];
      onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose, releaseStream]);

  const startRecording = async (): Promise<void> => {
    if (!supported) {
      setError(
        !mediaRecorderSupported
          ? '当前 WebView 不支持录音（缺少 MediaRecorder），请使用桌面版或最新版 Chrome / Edge。'
          : '当前环境无法访问麦克风（需要 HTTPS 或 localhost 安全上下文）。',
      );
      return;
    }
    setError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;

      const mimeType = pickMimeType();
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);
      const pageSnapshot = currentPage;

      chunksRef.current = [];
      elapsedRef.current = 0;
      setElapsedMs(0);

      recorder.ondataavailable = (event: BlobEvent): void => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      };

      recorder.onerror = (): void => {
        setError('录音过程中发生错误，本次录音已停止。');
        setStatus('idle');
        elapsedRef.current = 0;
        setElapsedMs(0);
        releaseStream();
        recorderRef.current = null;
      };

      recorder.onstop = (): void => {
        const chunks = chunksRef.current;
        chunksRef.current = [];
        const resolvedType = recorder.mimeType || mimeType || 'audio/webm';
        const durationSec = Math.max(1, Math.round(elapsedRef.current / 1000));
        releaseStream();
        recorderRef.current = null;

        const blob = new Blob(chunks, { type: resolvedType });
        if (blob.size === 0) {
          setError('没有采集到音频数据，请检查麦克风后重试。');
          setStatus('idle');
          return;
        }

        const reader = new FileReader();
        reader.onload = (): void => {
          const dataUrl = typeof reader.result === 'string' ? reader.result : '';
          if (dataUrl.length === 0) {
            setError('录音数据读取失败，请重试。');
            setStatus('idle');
            return;
          }
          onSaveMemo({
            id: createMemoId(),
            docId,
            pageNumber: pageSnapshot,
            title: `第 ${pageSnapshot} 页 · ${formatClock(durationSec)} 课堂录音`,
            durationSec,
            dataUrl,
            mimeType: resolvedType,
            createdAt: Date.now(),
          });
          elapsedRef.current = 0;
          setElapsedMs(0);
          setStatus('idle');
        };
        reader.onerror = (): void => {
          setError('录音数据读取失败，请重试。');
          setStatus('idle');
        };
        reader.readAsDataURL(blob);
      };

      recorder.start();
      recorderRef.current = recorder;
      setStatus('recording');
    } catch (caught: unknown) {
      releaseStream();
      recorderRef.current = null;
      setError(describeMicError(caught));
      setStatus('idle');
    }
  };

  const handlePause = (): void => {
    const recorder = recorderRef.current;
    if (!recorder || recorder.state !== 'recording') return;
    recorder.pause();
    setStatus('paused');
  };

  const handleResume = (): void => {
    const recorder = recorderRef.current;
    if (!recorder || recorder.state !== 'paused') return;
    recorder.resume();
    setStatus('recording');
  };

  const handleStop = (): void => {
    const recorder = recorderRef.current;
    if (!recorder) return;
    setStatus('processing');
    if (recorder.state === 'inactive') {
      /* 录制器已被外部终止（例如轨道中断）：不再等待 onstop，直接回落到空闲态 */
      releaseStream();
      recorderRef.current = null;
      chunksRef.current = [];
      setStatus('idle');
      return;
    }
    recorder.stop();
  };

  const handleClose = (): void => {
    const recorder = recorderRef.current;
    if (recorder && recorder.state !== 'inactive') {
      recorder.onstop = null;
      recorder.onerror = null;
      try {
        recorder.stop();
      } catch {
        /* 忽略 */
      }
    }
    releaseStream();
    recorderRef.current = null;
    chunksRef.current = [];
    onClose();
  };

  const handleDownload = (memo: AudioMemo): void => {
    const anchor = document.createElement('a');
    anchor.href = memo.dataUrl;
    anchor.download = `${safeFileSegment(docId)}-p${memo.pageNumber}-${memo.id}.${extensionFor(
      memo.mimeType,
    )}`;
    anchor.rel = 'noopener';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  };

  const visibleMemos = useMemo(() => {
    const scoped =
      filter === 'current' ? memos.filter((memo) => memo.pageNumber === currentPage) : memos;
    return [...scoped].sort((a, b) => b.createdAt - a.createdAt);
  }, [memos, filter, currentPage]);

  const currentPageCount = useMemo(
    () => memos.filter((memo) => memo.pageNumber === currentPage).length,
    [memos, currentPage],
  );

  const displaySeconds = Math.floor(elapsedMs / 1000);
  const statusLabel =
    status === 'recording'
      ? '正在录音'
      : status === 'paused'
        ? '已暂停'
        : status === 'processing'
          ? '整理音频…'
          : '准备就绪';

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <div
        className="absolute inset-0 bg-slate-950/60 backdrop-blur-[2px]"
        onClick={handleClose}
        aria-hidden
      />

      <aside
        role="dialog"
        aria-modal="true"
        aria-label="课堂录音"
        className="relative z-10 flex h-full w-full max-w-sm flex-col border-l border-slate-700/70 bg-slate-900/95 text-slate-200 shadow-2xl"
      >
        {/* 头部 */}
        <div className="flex shrink-0 items-center justify-between border-b border-slate-800/80 px-3 py-2.5">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-slate-100">
              <Mic size={14} className="text-indigo-300" aria-hidden />
              <span>课堂录音</span>
            </div>
            <p className="mt-0.5 text-[10.5px] text-slate-400">
              当前 P{currentPage} · 已归档 {memos.length} 条
            </p>
          </div>
          <button
            type="button"
            onClick={handleClose}
            aria-label="关闭课堂录音"
            title="关闭"
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-slate-800 hover:text-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
          >
            <X size={15} aria-hidden />
          </button>
        </div>

        {/* 录制区 */}
        <div className="shrink-0 border-b border-slate-800/80 px-3 py-2.5">
          <div className="rounded-2xl border border-slate-800 bg-slate-800/40 p-2.5">
            {!supported ? (
              <div className="flex flex-col gap-1">
                <p className="flex items-center gap-1.5 text-[11.5px] font-medium text-amber-300">
                  <Mic size={13} aria-hidden />
                  当前环境暂不支持录音
                </p>
                <p className="text-[10.5px] leading-relaxed text-slate-400">
                  {!mediaRecorderSupported
                    ? '没有检测到 MediaRecorder。桌面版（Tauri）或新版 Chrome / Edge 支持录制，可直接使用手写笔记替代。'
                    : '麦克风需要安全上下文（HTTPS 或 localhost）。在 Android WebView 中请通过 Tauri 打包运行。'}
                </p>
              </div>
            ) : (
              <>
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5">
                    <span
                      className={`h-2 w-2 rounded-full ${
                        status === 'recording'
                          ? 'animate-pulse bg-rose-400'
                          : status === 'paused'
                            ? 'bg-amber-300'
                            : 'bg-slate-600'
                      }`}
                      aria-hidden
                    />
                    <span className="text-[11px] font-medium text-slate-300">{statusLabel}</span>
                  </div>
                  <span className="font-mono text-[15px] tabular-nums text-slate-100" aria-live="off">
                    {formatClock(displaySeconds)}
                  </span>
                </div>

                <p className="mt-1 text-[10px] text-slate-500">
                  录音会自动归档到 <span className="text-indigo-300">P{currentPage}</span>
                  ，可暂停后继续。
                </p>

                <div className="mt-2 flex items-center gap-1.5">
                  {status === 'idle' ? (
                    <button
                      type="button"
                      onClick={() => {
                        void startRecording();
                      }}
                      className="inline-flex h-8 flex-1 items-center justify-center gap-1.5 rounded-lg bg-indigo-500 text-[11.5px] font-semibold text-white transition-colors hover:bg-indigo-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
                    >
                      <Circle size={12} fill="currentColor" aria-hidden />
                      开始录音
                    </button>
                  ) : null}

                  {status === 'recording' ? (
                    <>
                      <button
                        type="button"
                        onClick={handlePause}
                        className="inline-flex h-8 flex-1 items-center justify-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/80 text-[11.5px] font-medium text-slate-200 transition-colors hover:border-slate-600 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
                      >
                        <Pause size={12} aria-hidden />
                        暂停
                      </button>
                      <button
                        type="button"
                        onClick={handleStop}
                        className="inline-flex h-8 flex-1 items-center justify-center gap-1.5 rounded-lg bg-rose-500/90 text-[11.5px] font-semibold text-white transition-colors hover:bg-rose-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400/70"
                      >
                        <Square size={11} fill="currentColor" aria-hidden />
                        停止并保存
                      </button>
                    </>
                  ) : null}

                  {status === 'paused' ? (
                    <>
                      <button
                        type="button"
                        onClick={handleResume}
                        className="inline-flex h-8 flex-1 items-center justify-center gap-1.5 rounded-lg border border-indigo-400/60 bg-indigo-500/20 text-[11.5px] font-medium text-indigo-100 transition-colors hover:bg-indigo-500/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
                      >
                        <Play size={12} aria-hidden />
                        继续
                      </button>
                      <button
                        type="button"
                        onClick={handleStop}
                        className="inline-flex h-8 flex-1 items-center justify-center gap-1.5 rounded-lg bg-rose-500/90 text-[11.5px] font-semibold text-white transition-colors hover:bg-rose-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400/70"
                      >
                        <Square size={11} fill="currentColor" aria-hidden />
                        停止并保存
                      </button>
                    </>
                  ) : null}

                  {status === 'processing' ? (
                    <button
                      type="button"
                      disabled
                      className="inline-flex h-8 flex-1 items-center justify-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/60 text-[11.5px] font-medium text-slate-400"
                    >
                      <Circle size={12} className="animate-pulse" aria-hidden />
                      正在保存录音…
                    </button>
                  ) : null}
                </div>
              </>
            )}

            {error ? (
              <p
                role="alert"
                className="mt-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2 py-1.5 text-[10.5px] leading-relaxed text-amber-200"
              >
                {error}
              </p>
            ) : null}
          </div>
        </div>

        {/* 过滤 + 列表 */}
        <div className="flex shrink-0 items-center justify-between px-3 pt-2">
          <div
            role="group"
            aria-label="录音范围"
            className="inline-flex items-center gap-0.5 rounded-lg border border-slate-800 bg-slate-800/40 p-0.5"
          >
            {(
              [
                { key: 'current', label: `本页 (${currentPageCount})` },
                { key: 'all', label: `全部 (${memos.length})` },
              ] as const
            ).map((option) => {
              const active = option.key === filter;
              return (
                <button
                  key={option.key}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setFilter(option.key)}
                  className={`rounded-md px-1.5 py-0.5 text-[10.5px] font-medium transition-colors ${
                    active ? 'bg-indigo-500/25 text-indigo-100' : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
          {busy ? <span className="text-[10px] font-medium text-amber-300/80">录音未保存</span> : null}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3 pt-1.5">
          {visibleMemos.length === 0 ? (
            <div className="mt-6 flex flex-col items-center gap-1.5 px-4 text-center">
              <Mic size={20} className="text-slate-600" aria-hidden />
              <p className="text-[11.5px] font-medium text-slate-400">
                {filter === 'current' ? '本页还没有录音' : '还没有任何课堂录音'}
              </p>
              <p className="text-[10px] leading-relaxed text-slate-500">
                点「开始录音」记录课堂讲解，停止后会自动归档到当前页，随时回听、下载或删除。
              </p>
            </div>
          ) : (
            <ul className="flex flex-col gap-1.5">
              {visibleMemos.map((memo) => (
                <li
                  key={memo.id}
                  className="rounded-xl border border-slate-800 bg-slate-800/40 p-2 transition-colors hover:border-slate-700"
                >
                  <div className="flex items-start justify-between gap-1.5">
                    <div className="flex min-w-0 items-start gap-1.5">
                      <button
                        type="button"
                        onClick={() => onJumpToPage(memo.pageNumber)}
                        title={`跳到第 ${memo.pageNumber} 页`}
                        className="shrink-0 rounded bg-indigo-500/20 px-1.5 py-0.5 font-mono text-[10.5px] font-semibold tabular-nums text-indigo-200 transition-colors hover:bg-indigo-500/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
                      >
                        {`[P${memo.pageNumber}]`}
                      </button>
                      <div className="min-w-0">
                        <p
                          className="truncate text-[11.5px] font-medium text-slate-200"
                          title={memo.title}
                        >
                          {memo.title}
                        </p>
                        <p className="mt-0.5 flex items-center gap-1 text-[10px] tabular-nums text-slate-500">
                          <span>{formatClock(memo.durationSec)}</span>
                          <span aria-hidden>·</span>
                          <span>
                            {new Date(memo.createdAt).toLocaleString('zh-CN', { hour12: false })}
                          </span>
                        </p>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        onClick={() => handleDownload(memo)}
                        aria-label={`下载 ${memo.title}`}
                        title={`下载 .${extensionFor(memo.mimeType)}`}
                        className="inline-flex h-6 w-6 items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-slate-700/70 hover:text-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
                      >
                        <Download size={12} aria-hidden />
                      </button>
                      <button
                        type="button"
                        onClick={() => onDeleteMemo(memo.id)}
                        aria-label={`删除 ${memo.title}`}
                        title="删除录音"
                        className="inline-flex h-6 w-6 items-center justify-center rounded-md text-slate-500 transition-colors hover:bg-rose-500/15 hover:text-rose-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
                      >
                        <Trash2 size={12} aria-hidden />
                      </button>
                    </div>
                  </div>

                  <audio
                    controls
                    preload="metadata"
                    src={memo.dataUrl}
                    className="mt-1.5 h-8 w-full"
                    aria-label={memo.title}
                  />
                </li>
              ))}
            </ul>
          )}
        </div>
      </aside>
    </div>
  );
}

export default AudioNotesDrawer;
