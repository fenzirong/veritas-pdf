/**
 * VeritasPDF — 图像摘录画廊（公式 / 图表裁剪卡片）
 *
 * 场景：读论文时把关键公式、架构图、结果曲线框选保存成 PNG，
 * 之后在这里一眼扫完，点 `[P12]` 跳回原文，改个说明就是自己的速查表。
 *
 * 纯受控组件：clips 由上层持有，本组件只负责渲染、内联编辑草稿与回调派发；
 * 不触碰 localStorage / 文件系统（下载走 `<a download>` + dataUrl）。
 */

import { useCallback, useMemo, useState } from 'react';
import type { ChangeEvent, KeyboardEvent, ReactElement } from 'react';
import { Download, ImageOff, Images, MoveRight, Trash2 } from 'lucide-react';
import type { PdfImageClip } from '../types';

/* -------------------------------------------------------------------------- */
/* 公共契约                                                                     */
/* -------------------------------------------------------------------------- */

export interface ImageClipsSectionProps {
  clips: PdfImageClip[];
  onJumpToPage: (pageNumber: number) => void;
  onUpdateCaption: (clipId: string, caption: string) => void;
  onDeleteClip: (clipId: string) => void;
}

/* -------------------------------------------------------------------------- */
/* 纯函数工具                                                                   */
/* -------------------------------------------------------------------------- */

/** 说明 → 安全的下载文件名；非法字符全部折叠成 `-`。 */
export function buildClipFileName(clip: PdfImageClip): string {
  const slug = clip.caption
    .trim()
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const suffix = `p${clip.pageNumber}-${clip.id.slice(0, 6)}`;
  return slug.length > 0 ? `${slug}-${suffix}.png` : `pdf-clip-${suffix}.png`;
}

/** epoch 毫秒 → `MM-DD`；非法值返回空串，避免卡片出现 NaN。 */
export function formatClipDate(createdAt: number): string {
  if (!Number.isFinite(createdAt) || createdAt <= 0) return '';
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) return '';
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${month}-${day}`;
}

/* -------------------------------------------------------------------------- */
/* 主组件                                                                       */
/* -------------------------------------------------------------------------- */

export function ImageClipsSection({
  clips,
  onJumpToPage,
  onUpdateCaption,
  onDeleteClip,
}: ImageClipsSectionProps): ReactElement {
  /** 正在输入的说明草稿：`clipId → 文本`，提交后即删除，避免脏读旧 props */
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  /** 加载失败的缩略图 id */
  const [brokenIds, setBrokenIds] = useState<Record<string, true>>({});

  // 先按页码、再按创建时间排序：读论文是「顺序翻阅」的直觉
  const orderedClips = useMemo(() => {
    return [...clips].sort((a, b) => {
      if (a.pageNumber !== b.pageNumber) return a.pageNumber - b.pageNumber;
      return a.createdAt - b.createdAt;
    });
  }, [clips]);

  const commitCaption = useCallback(
    (clip: PdfImageClip) => {
      const draft = drafts[clip.id];
      if (draft === undefined) return;

      const nextCaption = draft.trim();
      if (nextCaption !== clip.caption) onUpdateCaption(clip.id, nextCaption);

      setDrafts((prev) => {
        if (!(clip.id in prev)) return prev;
        const next = { ...prev };
        delete next[clip.id];
        return next;
      });
    },
    [drafts, onUpdateCaption],
  );

  const handleCaptionChange = useCallback((clipId: string, event: ChangeEvent<HTMLInputElement>) => {
    const { value } = event.target;
    setDrafts((prev) => ({ ...prev, [clipId]: value }));
  }, []);

  const handleCaptionKeyDown = useCallback(
    (clip: PdfImageClip, event: KeyboardEvent<HTMLInputElement>) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        commitCaption(clip);
        event.currentTarget.blur();
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setDrafts((prev) => {
          if (!(clip.id in prev)) return prev;
          const next = { ...prev };
          delete next[clip.id];
          return next;
        });
        event.currentTarget.blur();
      }
    },
    [commitCaption],
  );

  /* ------------------------------- 空状态 ---------------------------- */

  if (clips.length === 0) {
    return (
      <section
        aria-label="图像摘录"
        className="rounded-xl border border-dashed border-slate-700/70 bg-slate-900/40 p-6 text-center"
      >
        <div className="mx-auto mb-2 flex h-9 w-9 items-center justify-center rounded-full border border-slate-700/70 bg-slate-800/60">
          <Images size={16} aria-hidden className="text-slate-500" />
        </div>
        <p className="text-[12.5px] font-medium text-slate-300">还没有图像摘录</p>
        <p className="mt-1 text-[11px] leading-relaxed text-slate-500">
          在页面上框选公式或图表，选择「截图保存」，裁剪结果会自动出现在这里。
        </p>
      </section>
    );
  }

  /* -------------------------------- 列表 ----------------------------- */

  return (
    <section aria-label="图像摘录" className="flex flex-col gap-2.5">
      {/* 段落头 */}
      <header className="flex items-center justify-between gap-2">
        <h3 className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-slate-200">
          <Images size={13} aria-hidden className="text-indigo-400" />
          图像摘录
          <span className="rounded-full border border-slate-700/70 bg-slate-800/60 px-1.5 py-px font-mono text-[10px] font-medium tabular-nums text-slate-400">
            {clips.length}
          </span>
        </h3>
        <span className="text-[10.5px] text-slate-500">点说明可直接编辑</span>
      </header>

      <ul className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 2xl:grid-cols-3">
        {orderedClips.map((clip) => {
          const broken = brokenIds[clip.id] === true;
          const draft = drafts[clip.id];
          const caption = draft ?? clip.caption;
          const edited = draft !== undefined && draft.trim() !== clip.caption;
          const date = formatClipDate(clip.createdAt);

          return (
            <li
              key={clip.id}
              className="group relative flex flex-col overflow-hidden rounded-xl border border-slate-700/60 bg-slate-900/70 shadow-sm transition-colors duration-200 hover:border-indigo-500/50 hover:bg-slate-900"
            >
              {/* 卡头：页码跳转 + 日期 + 删除 */}
              <div className="flex items-center gap-1.5 border-b border-slate-700/50 bg-slate-900/80 px-1.5 py-1">
                <button
                  type="button"
                  onClick={() => onJumpToPage(clip.pageNumber)}
                  title={`跳到第 ${clip.pageNumber} 页`}
                  className="inline-flex shrink-0 items-center gap-0.5 rounded-md border border-indigo-500/40 bg-indigo-500/15 px-1.5 py-0.5 font-mono text-[10.5px] font-semibold tabular-nums text-indigo-200 transition-colors hover:border-indigo-400/70 hover:bg-indigo-500/25 hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
                >
                  [P{clip.pageNumber}]
                </button>
                <span className="flex-1 truncate font-mono text-[10px] tabular-nums text-slate-500">
                  {date}
                </span>
                {edited ? (
                  <span
                    className="shrink-0 rounded-full bg-amber-400/15 px-1.5 py-px text-[9.5px] font-medium text-amber-300"
                    aria-hidden
                  >
                    未保存
                  </span>
                ) : null}
                <button
                  type="button"
                  onClick={() => onDeleteClip(clip.id)}
                  aria-label={`删除第 ${clip.pageNumber} 页的图像摘录`}
                  title="删除"
                  className="shrink-0 rounded-md p-1 text-slate-500 transition-colors hover:bg-rose-500/15 hover:text-rose-300 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-400/70"
                >
                  <Trash2 size={12} aria-hidden />
                </button>
              </div>

              {/* 缩略图 */}
              <div
                className="relative flex h-[124px] items-center justify-center overflow-hidden bg-slate-950/55 px-1.5 py-1.5"
                style={{
                  backgroundImage:
                    'radial-gradient(circle at 1px 1px, rgba(148, 163, 184, 0.13) 1px, transparent 0)',
                  backgroundSize: '12px 12px',
                }}
              >
                {broken ? (
                  <div className="flex flex-col items-center gap-1 text-slate-600">
                    <ImageOff size={18} aria-hidden />
                    <span className="text-[10.5px]">图像数据不可用</span>
                  </div>
                ) : (
                  <img
                    src={clip.dataUrl}
                    alt={clip.caption.trim() || `第 ${clip.pageNumber} 页的图像摘录`}
                    loading="lazy"
                    decoding="async"
                    className="max-h-full max-w-full rounded-[3px] bg-white object-contain shadow-[0_2px_10px_-4px_rgba(0,0,0,0.8)] ring-1 ring-slate-700/40"
                    onError={() =>
                      setBrokenIds((prev) => (prev[clip.id] ? prev : { ...prev, [clip.id]: true }))
                    }
                  />
                )}
              </div>

              {/* 说明 + 下载 */}
              <div className="flex flex-col gap-1.5 border-t border-slate-700/50 p-1.5">
                <label className="sr-only" htmlFor={`clip-caption-${clip.id}`}>
                  图像摘录说明
                </label>
                <input
                  id={`clip-caption-${clip.id}`}
                  type="text"
                  value={caption}
                  placeholder="给这条摘录写个说明…"
                  onChange={(event) => handleCaptionChange(clip.id, event)}
                  onBlur={() => commitCaption(clip)}
                  onKeyDown={(event) => handleCaptionKeyDown(clip, event)}
                  className="w-full rounded-md border border-transparent bg-slate-800/50 px-1.5 py-1 text-[11.5px] leading-snug text-slate-200 placeholder:text-slate-600 transition-colors hover:bg-slate-800/75 focus:border-indigo-500/70 focus:bg-slate-800 focus:text-slate-100 focus:outline-none"
                />
                <div className="flex items-center justify-between gap-1.5">
                  <a
                    href={clip.dataUrl}
                    download={buildClipFileName(clip)}
                    className="inline-flex items-center gap-1 rounded-md px-1 py-0.5 text-[10.5px] font-medium text-indigo-300 transition-colors hover:bg-indigo-500/10 hover:text-indigo-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
                  >
                    <Download size={11} aria-hidden />
                    下载 PNG
                  </a>
                  <button
                    type="button"
                    onClick={() => onJumpToPage(clip.pageNumber)}
                    className="inline-flex items-center gap-0.5 rounded-md px-1 py-0.5 text-[10.5px] text-slate-500 transition-colors hover:text-slate-300 focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-500/70"
                  >
                    原文
                    <MoveRight size={11} aria-hidden />
                  </button>
                </div>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export default ImageClipsSection;
