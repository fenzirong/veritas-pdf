/**
 * VeritasPDF — 阅读尺遮罩（横向高亮引导带）
 *
 * 参考实现：
 * - beeline reader / 各类「阅读尺」浏览器插件：用一条高亮带把当前行锁在视线中央
 * - Readwise Reader 的 focus mode：上下压暗，中间留光
 *
 * 用法：挂进 PDF 页面框容器（`PdfPageCanvas` 内 `<div className="relative">`，需 `relative`）。
 * 覆盖层自身 `pointer-events-none`，不会吞掉文本选择、标注或滚动事件；
 * 层级取 `z-[25]`：压住页面位图与压暗层，但低于墨迹 / 弹层（z-30、z-50）。
 * `yPercent` 由上层根据指针位置换算成 0–100 的容器内百分比。
 */

import type { ReactElement } from 'react';

/* -------------------------------------------------------------------------- */
/* 公共契约                                                                     */
/* -------------------------------------------------------------------------- */

export interface ReadingRulerOverlayProps {
  /** 关闭时整体不渲染，避免无意义的合成层 */
  active: boolean;
  /** 高亮带中心位置，容器内百分比 0–100（越界会被夹取） */
  yPercent: number;
  /** 高亮带高度，默认 64px；会收敛到 [12, 400] 区间避免溢出 */
  heightPx?: number;
}

/* -------------------------------------------------------------------------- */
/* 常量                                                                         */
/* -------------------------------------------------------------------------- */

const DEFAULT_HEIGHT_PX = 64;
const MIN_HEIGHT_PX = 12;
const MAX_HEIGHT_PX = 400;

/** 深色主题下的压暗浓度：太深像模态框，太浅又失去指向性 */
const DIM_TOP = 'rgba(2, 6, 23, 0.46)';
const DIM_BOTTOM = 'rgba(2, 6, 23, 0.42)';

/* -------------------------------------------------------------------------- */
/* 工具                                                                         */
/* -------------------------------------------------------------------------- */

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/* -------------------------------------------------------------------------- */
/* 主组件                                                                       */
/* -------------------------------------------------------------------------- */

export function ReadingRulerOverlay({
  active,
  yPercent,
  heightPx = DEFAULT_HEIGHT_PX,
}: ReadingRulerOverlayProps): ReactElement | null {
  if (!active) return null;

  const center = clamp(yPercent, 0, 100);
  const band = clamp(heightPx, MIN_HEIGHT_PX, MAX_HEIGHT_PX);
  const half = band / 2;

  // 顶部压暗带收边：中心落到 0% 附近时高度自然压到 0
  const topDimHeight = `max(0px, calc(${center}% - ${half}px))`;
  const bottomDimTop = `min(100%, calc(${center}% + ${half}px))`;

  return (
    <div
      aria-hidden
      className="pointer-events-none absolute inset-0 z-[25] overflow-hidden select-none"
      data-reading-ruler="true"
      data-ruler-y={center.toFixed(2)}
    >
      {/* 上压暗带 */}
      <div
        className="absolute inset-x-0 top-0 transition-[height] duration-150 ease-out"
        style={{
          height: topDimHeight,
          background: `linear-gradient(to bottom, ${DIM_TOP} 0%, ${DIM_TOP} 72%, rgba(2, 6, 23, 0) 100%)`,
        }}
      />

      {/* 下压暗带 */}
      <div
        className="absolute inset-x-0 bottom-0 transition-[top] duration-150 ease-out"
        style={{
          top: bottomDimTop,
          background: `linear-gradient(to top, ${DIM_BOTTOM} 0%, ${DIM_BOTTOM} 72%, rgba(2, 6, 23, 0) 100%)`,
        }}
      />

      {/* 柔光高亮带 */}
      <div
        className="absolute inset-x-0 -translate-y-1/2 transition-[top] duration-150 ease-out"
        style={{ top: `${center}%`, height: band }}
      >
        {/* 外发光：让高亮带边缘不是硬切 */}
        <div
          className="absolute -inset-x-2 -inset-y-3 rounded-[999px] blur-md"
          style={{
            background:
              'radial-gradient(ellipse at center, rgba(129, 140, 248, 0.28) 0%, rgba(99, 102, 241, 0.12) 45%, rgba(99, 102, 241, 0) 78%)',
          }}
        />

        {/* 带体：中间最亮，向上下两端衰减 */}
        <div
          className="absolute inset-0"
          style={{
            background:
              'linear-gradient(to bottom, rgba(99, 102, 241, 0) 0%, rgba(129, 140, 248, 0.10) 18%, rgba(165, 180, 252, 0.16) 50%, rgba(129, 140, 248, 0.10) 82%, rgba(99, 102, 241, 0) 100%)',
            boxShadow: 'inset 0 0 32px -8px rgba(129, 140, 248, 0.35)',
          }}
        />

        {/* 上下两条引导线 */}
        <div
          className="absolute inset-x-0 top-0 h-px"
          style={{
            background:
              'linear-gradient(to right, rgba(129, 140, 248, 0) 0%, rgba(165, 180, 252, 0.55) 22%, rgba(199, 210, 254, 0.75) 50%, rgba(165, 180, 252, 0.55) 78%, rgba(129, 140, 248, 0) 100%)',
          }}
        />
        <div
          className="absolute inset-x-0 bottom-0 h-px"
          style={{
            background:
              'linear-gradient(to right, rgba(129, 140, 248, 0) 0%, rgba(165, 180, 252, 0.45) 22%, rgba(199, 210, 254, 0.62) 50%, rgba(165, 180, 252, 0.45) 78%, rgba(129, 140, 248, 0) 100%)',
          }}
        />

        {/* 左右锚点刻度：给眼睛一个固定落点 */}
        <div className="absolute inset-y-0 left-0 flex w-1.5 flex-col items-center justify-center gap-1">
          <span className="h-1 w-1 rounded-full bg-indigo-300/80" />
          <span className="h-3 w-0.5 rounded-full bg-indigo-300/60" />
          <span className="h-1 w-1 rounded-full bg-indigo-300/80" />
        </div>
        <div className="absolute inset-y-0 right-0 flex w-1.5 flex-col items-center justify-center gap-1">
          <span className="h-1 w-1 rounded-full bg-indigo-300/80" />
          <span className="h-3 w-0.5 rounded-full bg-indigo-300/60" />
          <span className="h-1 w-1 rounded-full bg-indigo-300/80" />
        </div>
      </div>
    </div>
  );
}

export default ReadingRulerOverlay;
