/**
 * VeritasPDF — 交互式批注思维导图
 *
 * 参照 MarginNote 4 / LiquidText 的「把阅读痕迹变成知识结构」范式：
 *  - 数据层完全交给 `mindMapService.buildMindMapTree`（按页码 / 颜色 / 标签聚合成树），
 *    本组件不做任何业务归并，只负责「布局 + 绘制 + 交互 + 导出」。
 *  - 布局采用自实现的水平紧凑树（左→右分栏，叶子按游标递增 y，父节点居中于首末子节点），
 *    因此节点位置完全确定、无第三方图库依赖。
 *  - 连接线使用三次贝塞尔曲线，颜色继承子节点主题色，视觉上能一眼区分「论点 / 证据 / 疑问」。
 *  - 交互：鼠标拖拽平移（Pointer Events + setPointerCapture，触屏同样生效）、
 *    按钮缩放（以视口中心为锚点，避免放大后内容飞出屏幕）、重置视图一键适配内容。
 *  - 页码徽章 `[P12]` 直接回调 `onJumpToPage`，把导图变成可跳转的阅读索引。
 *  - 导出走 `exportMindMapToMermaid` / `exportMindMapToSvg` + `downloadTextFile`，
 *    在浏览器 / WebView2 / Android WebView 三种宿主上行为一致。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent, ReactElement } from 'react';
import { Download, Maximize2, Minus, Network, Plus } from 'lucide-react';
import type { AnnotationColor, GlossaryEntry, MindMapNode, PdfAnnotation } from '../types';
import {
  MINDMAP_COLOR_HEX,
  buildMindMapTree,
  exportMindMapToMermaid,
  exportMindMapToSvg,
} from '../services/mindMapService';
import type { MindMapGroupBy } from '../services/mindMapService';
import { downloadTextFile } from '../services/platformBridge';

/* -------------------------------------------------------------------------- */
/* Props                                                                      */
/* -------------------------------------------------------------------------- */

export interface MindMapPanelProps {
  docTitle: string;
  annotations: PdfAnnotation[];
  glossary: GlossaryEntry[];
  onJumpToPage: (pageNumber: number) => void;
}

/* -------------------------------------------------------------------------- */
/* 常量                                                                       */
/* -------------------------------------------------------------------------- */

const GROUP_OPTIONS: ReadonlyArray<{ id: MindMapGroupBy; label: string; hint: string }> = [
  { id: 'page', label: '按页码', hint: '沿论证推进顺序展开，适合复盘行文脉络' },
  { id: 'color', label: '按颜色', hint: '按高亮色分层，区分论点 / 证据 / 疑问' },
  { id: 'tag', label: '按标签', hint: '按主题标签聚合，跨页收集同一议题' },
];

/** 水平间距：节点右沿到子节点左沿 */
const H_GAP = 68;
/** 垂直间距：同层兄弟节点之间 */
const V_GAP = 14;
const NODE_H = 34;
const NODE_H_DETAIL = 46;
const NODE_MIN_W = 128;
const NODE_MAX_W = 300;
const LABEL_MAX_CHARS = 26;
const DETAIL_MAX_CHARS = 36;

const MIN_SCALE = 0.25;
const MAX_SCALE = 3;
const ZOOM_STEP = 1.2;

/* -------------------------------------------------------------------------- */
/* 主题                                                                       */
/* -------------------------------------------------------------------------- */

interface NodeTheme {
  fill: string;
  stroke: string;
  text: string;
}

/** #rrggbb → rgba()，用于把不透明主色降为半透明底色 */
function hexToRgba(hex: string, alpha: number): string {
  const normalized = hex.replace('#', '');
  const value =
    normalized.length === 3
      ? normalized
          .split('')
          .map((char) => `${char}${char}`)
          .join('')
      : normalized;
  const r = Number.parseInt(value.slice(0, 2), 16);
  const g = Number.parseInt(value.slice(2, 4), 16);
  const b = Number.parseInt(value.slice(4, 6), 16);
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
    return `rgba(148,163,184,${alpha})`;
  }
  return `rgba(${r},${g},${b},${alpha})`;
}

/**
 * 批注色 → 节点主题。
 *
 * 主色直接取 `MINDMAP_COLOR_HEX`，确保面板里看到的颜色与「导出 SVG」里的颜色逐像素一致，
 * 用户拿导出的矢量图去插图时不会出现「下载的图跟屏幕上不是一个色」的割裂感。
 */
const ANNOTATION_THEME: Record<AnnotationColor, NodeTheme> = {
  yellow: {
    fill: hexToRgba(MINDMAP_COLOR_HEX.yellow, 0.22),
    stroke: MINDMAP_COLOR_HEX.yellow,
    text: '#fef3c7',
  },
  green: {
    fill: hexToRgba(MINDMAP_COLOR_HEX.green, 0.22),
    stroke: MINDMAP_COLOR_HEX.green,
    text: '#dcfce7',
  },
  blue: {
    fill: hexToRgba(MINDMAP_COLOR_HEX.blue, 0.22),
    stroke: MINDMAP_COLOR_HEX.blue,
    text: '#e0f2fe',
  },
  pink: {
    fill: hexToRgba(MINDMAP_COLOR_HEX.pink, 0.22),
    stroke: MINDMAP_COLOR_HEX.pink,
    text: '#fce7f3',
  },
  purple: {
    fill: hexToRgba(MINDMAP_COLOR_HEX.purple, 0.22),
    stroke: MINDMAP_COLOR_HEX.purple,
    text: '#ede9fe',
  },
};

const ROOT_THEME: NodeTheme = {
  fill: 'rgba(79,70,229,0.28)',
  stroke: '#818cf8',
  text: '#eef2ff',
};

const GROUP_THEME: NodeTheme = {
  fill: 'rgba(30,41,59,0.92)',
  stroke: '#64748b',
  text: '#e2e8f0',
};

const TERM_THEME: NodeTheme = {
  fill: 'rgba(16,185,129,0.16)',
  stroke: '#34d399',
  text: '#d1fae5',
};

function nodeTheme(node: MindMapNode): NodeTheme {
  if (node.color) return ANNOTATION_THEME[node.color];
  if (node.kind === 'root') return ROOT_THEME;
  if (node.kind === 'term') return TERM_THEME;
  return GROUP_THEME;
}

/* -------------------------------------------------------------------------- */
/* 布局                                                                       */
/* -------------------------------------------------------------------------- */

interface LaidOutNode {
  id: string;
  node: MindMapNode;
  x: number;
  y: number;
  width: number;
  height: number;
  depth: number;
  parentId: string | null;
}

interface LaidOutEdge {
  id: string;
  parent: LaidOutNode;
  child: LaidOutNode;
}

interface MindMapLayout {
  nodes: LaidOutNode[];
  edges: LaidOutEdge[];
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
}

interface ViewTransform {
  scale: number;
  tx: number;
  ty: number;
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function truncateText(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1))}…`;
}

function measureNodeWidth(node: MindMapNode): number {
  const labelChars = Math.min(node.label.replace(/\s+/g, ' ').trim().length, LABEL_MAX_CHARS);
  const badgeWidth = node.pageNumber === undefined ? 0 : 44;
  return Math.round(clampNumber(30 + labelChars * 7 + badgeWidth, NODE_MIN_W, NODE_MAX_W));
}

/**
 * 水平紧凑树布局。
 *
 * 递归返回自身中心 y：叶子占用一个纵向槽位并推进游标，父节点取首末子节点的中线。
 * 因为没有回边，单趟深度优先即可得到稳定结果（同输入必得同布局，便于导出比对）。
 */
function layoutMindMap(root: MindMapNode): MindMapLayout {
  const nodes: LaidOutNode[] = [];
  let cursorY = 0;

  const place = (
    node: MindMapNode,
    depth: number,
    originX: number,
    parentId: string | null,
  ): LaidOutNode => {
    const width = measureNodeWidth(node);
    const height = node.detail ? NODE_H_DETAIL : NODE_H;
    const childOriginX = originX + width + H_GAP;
    const placedChildren = node.children.map((child) =>
      place(child, depth + 1, childOriginX, node.id),
    );

    let y: number;
    if (placedChildren.length === 0) {
      y = cursorY;
      cursorY += height + V_GAP;
    } else {
      const first = placedChildren[0];
      const last = placedChildren[placedChildren.length - 1];
      y = (first.y + last.y) / 2;
    }

    const self: LaidOutNode = { id: node.id, node, x: originX, y, width, height, depth, parentId };
    nodes.push(self);
    return self;
  };

  place(root, 0, 0, null);

  const byId = new Map<string, LaidOutNode>();
  for (const item of nodes) byId.set(item.id, item);

  const edges: LaidOutEdge[] = [];
  for (const item of nodes) {
    if (!item.parentId) continue;
    const parent = byId.get(item.parentId);
    if (!parent) continue;
    edges.push({ id: `${parent.id}~${item.id}`, parent, child: item });
  }

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (const item of nodes) {
    minX = Math.min(minX, item.x);
    minY = Math.min(minY, item.y);
    maxX = Math.max(maxX, item.x + item.width);
    maxY = Math.max(maxY, item.y + item.height);
  }

  if (!Number.isFinite(minX) || !Number.isFinite(minY)) {
    return { nodes, edges, bounds: { minX: 0, minY: 0, maxX: 1, maxY: 1 } };
  }

  return { nodes, edges, bounds: { minX, minY, maxX, maxY } };
}

/** 父节点右沿中点 → 子节点左沿中点的三次贝塞尔 */
function buildEdgePath(parent: LaidOutNode, child: LaidOutNode): string {
  const x1 = parent.x + parent.width;
  const y1 = parent.y + parent.height / 2;
  const x2 = child.x;
  const y2 = child.y + child.height / 2;
  const curve = Math.max(26, (x2 - x1) / 2);
  return `M ${x1} ${y1} C ${x1 + curve} ${y1}, ${x2 - curve} ${y2}, ${x2} ${y2}`;
}

/* -------------------------------------------------------------------------- */
/* 工具                                                                       */
/* -------------------------------------------------------------------------- */

function slugifyTitle(title: string, fallback: string): string {
  const base = title
    .trim()
    .replace(/[\\/:*?"<>|]+/g, '')
    .replace(/\s+/g, '-')
    .slice(0, 60);
  return base.length > 0 ? base : fallback;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/* -------------------------------------------------------------------------- */
/* 原子组件                                                                   */
/* -------------------------------------------------------------------------- */

interface IconButtonProps {
  label: string;
  title: string;
  onClick: () => void;
  disabled?: boolean;
  children: ReactElement;
}

function IconButton({ label, title, onClick, disabled, children }: IconButtonProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={title}
      className="inline-flex h-6 w-6 items-center justify-center text-slate-300 transition-colors hover:bg-slate-800 hover:text-white disabled:cursor-not-allowed disabled:text-slate-600 disabled:hover:bg-transparent"
    >
      {children}
    </button>
  );
}

/* -------------------------------------------------------------------------- */
/* 主组件                                                                     */
/* -------------------------------------------------------------------------- */

export function MindMapPanel({
  docTitle,
  annotations,
  glossary,
  onJumpToPage,
}: MindMapPanelProps): ReactElement {
  const [groupBy, setGroupBy] = useState<MindMapGroupBy>('page');
  const [transform, setTransform] = useState<ViewTransform>({ scale: 1, tx: 24, ty: 24 });
  const [viewport, setViewport] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });
  const [dragging, setDragging] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const noticeTimer = useRef<number | null>(null);
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;

  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originTx: number;
    originTy: number;
  } | null>(null);

  /** 本次按下是否已构成拖拽；用于吞掉拖动画布结束时误触的页码跳转 */
  const draggedRef = useRef(false);

  /* --------------------------- 构建树与布局 ---------------------------- */

  const tree = useMemo<MindMapNode | null>(() => {
    try {
      return buildMindMapTree({ docTitle, annotations, glossary, groupBy });
    } catch {
      return null;
    }
  }, [docTitle, annotations, glossary, groupBy]);

  const layout = useMemo<MindMapLayout | null>(() => {
    if (!tree) return null;
    try {
      return layoutMindMap(tree);
    } catch {
      return null;
    }
  }, [tree]);

  const isEmpty = annotations.length === 0 && glossary.length === 0;

  /* ------------------------------ 播报 -------------------------------- */

  const announce = useCallback((message: string) => {
    setNotice(message);
    if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setNotice(null), 3_200);
  }, []);

  useEffect(
    () => () => {
      if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
    },
    [],
  );

  /* ---------------------------- 视口测量 ------------------------------ */

  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;

    const sync = () => {
      setViewport({ width: element.clientWidth, height: element.clientHeight });
    };
    sync();

    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(sync);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  /* ---------------------------- 适配视图 ------------------------------ */

  const fitToContent = useCallback(() => {
    if (!layout) return;

    const { minX, minY, maxX, maxY } = layout.bounds;
    const contentWidth = Math.max(1, maxX - minX);
    const contentHeight = Math.max(1, maxY - minY);

    const { width, height } = viewportRef.current;
    const viewWidth = width > 0 ? width : 720;
    const viewHeight = height > 0 ? height : 520;

    const scale = clampNumber(
      Math.min((viewWidth - 48) / contentWidth, (viewHeight - 48) / contentHeight),
      MIN_SCALE,
      1.6,
    );

    setTransform({
      scale,
      tx: (viewWidth - contentWidth * scale) / 2 - minX * scale,
      ty: (viewHeight - contentHeight * scale) / 2 - minY * scale,
    });
  }, [layout]);

  /** 树 / 分组变化后重新适配 */
  useEffect(() => {
    fitToContent();
  }, [fitToContent]);

  /** 首次拿到真实尺寸（或从隐藏面板切回来）时补一次适配 */
  const previousViewportRef = useRef({ width: 0, height: 0 });
  useEffect(() => {
    const previous = previousViewportRef.current;
    const wasUnmeasured = previous.width === 0 || previous.height === 0;
    const measuredNow = viewport.width > 0 && viewport.height > 0;
    previousViewportRef.current = viewport;
    if (wasUnmeasured && measuredNow) fitToContent();
  }, [viewport, fitToContent]);

  /* ------------------------------ 缩放 -------------------------------- */

  const zoomBy = useCallback((factor: number) => {
    setTransform((previous) => {
      const nextScale = clampNumber(previous.scale * factor, MIN_SCALE, MAX_SCALE);
      const ratio = nextScale / previous.scale;
      const { width, height } = viewportRef.current;
      const cx = (width > 0 ? width : 720) / 2;
      const cy = (height > 0 ? height : 520) / 2;
      return {
        scale: nextScale,
        tx: cx - (cx - previous.tx) * ratio,
        ty: cy - (cy - previous.ty) * ratio,
      };
    });
  }, []);

  /* ------------------------------ 拖拽 -------------------------------- */

  const handlePointerDown = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    draggedRef.current = false;
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originTx: transform.tx,
      originTy: transform.ty,
    };
    setDragging(true);
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      /* 某些 WebView 不支持指针捕获，退化为普通拖拽 */
    }
  };

  const handlePointerMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    /** 超过阈值即判定为「拖动画布」，松手后不再把这次点击转成页码跳转 */
    if (!draggedRef.current && (Math.abs(dx) > 4 || Math.abs(dy) > 4)) {
      draggedRef.current = true;
    }
    setTransform((previous) => ({ ...previous, tx: drag.originTx + dx, ty: drag.originTy + dy }));
  };

  const handlePointerUp = (event: ReactPointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      /* 捕获可能已自动释放 */
    }
  };

  /* ------------------------------ 导出 -------------------------------- */

  const handleJump = useCallback(
    (pageNumber: number) => {
      // 拖动画布松手时浏览器仍会派发 click，这里按拖拽阈值过滤掉误触
      if (draggedRef.current) return;
      onJumpToPage(pageNumber);
    },
    [onJumpToPage],
  );

  const handleExportMermaid = () => {
    if (!tree) return;
    try {
      const source = exportMindMapToMermaid(tree);
      downloadTextFile(
        `${slugifyTitle(docTitle, 'veritas-doc')}-mindmap.mmd`,
        source,
        'text/plain;charset=utf-8',
      );
      announce('已导出 Mermaid 源文件（可粘贴到 Markmap / Obsidian 渲染）');
    } catch (err) {
      announce(`导出失败：${errorMessage(err)}`);
    }
  };

  const handleExportSvg = () => {
    if (!tree) return;
    try {
      const source = exportMindMapToSvg(tree);
      downloadTextFile(
        `${slugifyTitle(docTitle, 'veritas-doc')}-mindmap.svg`,
        source,
        'image/svg+xml;charset=utf-8',
      );
      announce('已导出 SVG 矢量图（可直接插入论文或 PPT）');
    } catch (err) {
      announce(`导出失败：${errorMessage(err)}`);
    }
  };

  /* ----------------------------- 渲染 -------------------------------- */

  const activeGroupHint = GROUP_OPTIONS.find((option) => option.id === groupBy)?.hint ?? '';
  const nodeCount = layout?.nodes.length ?? 0;
  const scalePercent = Math.round(transform.scale * 100);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-slate-950/30">
      {/* 顶栏 */}
      <header className="shrink-0 border-b border-slate-800/80 bg-slate-900/70 px-3 py-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <Network className="size-4 shrink-0 text-indigo-400" aria-hidden />
            <div className="min-w-0">
              <h2 className="truncate text-xs font-semibold text-slate-100">批注思维导图</h2>
              <p className="truncate text-[10px] text-slate-500">
                {annotations.length} 条批注 · {glossary.length} 条术语 · {nodeCount} 个节点
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={handleExportMermaid}
              disabled={!tree}
              title="导出 Mermaid / Markmap 可直接渲染的 mindmap 源码"
              className="inline-flex min-h-7 items-center gap-1 rounded-md border border-slate-700/80 bg-slate-800/80 px-2 text-[11px] font-medium text-slate-200 transition-colors hover:border-indigo-500/50 hover:bg-slate-700 disabled:opacity-40"
            >
              <Download className="size-3" aria-hidden />
              导出 Mermaid
            </button>
            <button
              type="button"
              onClick={handleExportSvg}
              disabled={!tree}
              title="导出带贝塞尔曲线与配色节点的 SVG 矢量图"
              className="inline-flex min-h-7 items-center gap-1 rounded-md bg-indigo-600 px-2 text-[11px] font-medium text-white transition-colors hover:bg-indigo-500 disabled:opacity-40"
            >
              <Download className="size-3" aria-hidden />
              导出 SVG
            </button>
          </div>
        </div>

        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <div
            role="radiogroup"
            aria-label="思维导图分组方式"
            className="inline-flex overflow-hidden rounded-lg border border-slate-700/80 bg-slate-950/70"
          >
            {GROUP_OPTIONS.map((option) => {
              const active = groupBy === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => setGroupBy(option.id)}
                  title={option.hint}
                  className={`inline-flex min-h-7 items-center px-2.5 text-[11px] font-medium transition-colors ${
                    active
                      ? 'bg-indigo-500/20 text-indigo-200'
                      : 'text-slate-400 hover:bg-slate-800/70 hover:text-slate-200'
                  }`}
                >
                  {option.label}
                </button>
              );
            })}
          </div>

          <span className="mx-0.5 h-4 w-px bg-slate-700/70" aria-hidden />

          <div className="inline-flex items-center overflow-hidden rounded-lg border border-slate-700/80 bg-slate-950/70">
            <IconButton
              label="缩小"
              title="缩小（以视口中心为锚点）"
              onClick={() => zoomBy(1 / ZOOM_STEP)}
              disabled={transform.scale <= MIN_SCALE + 0.001}
            >
              <Minus className="size-3.5" aria-hidden />
            </IconButton>
            <span
              className="min-w-11 border-x border-slate-700/70 px-1 py-1 text-center text-[11px] tabular-nums text-slate-300"
              title="当前缩放比例"
            >
              {scalePercent}%
            </span>
            <IconButton
              label="放大"
              title="放大（以视口中心为锚点）"
              onClick={() => zoomBy(ZOOM_STEP)}
              disabled={transform.scale >= MAX_SCALE - 0.001}
            >
              <Plus className="size-3.5" aria-hidden />
            </IconButton>
          </div>

          <button
            type="button"
            onClick={fitToContent}
            disabled={!layout}
            title="重置视图：自动缩放并居中全部节点"
            className="inline-flex min-h-7 items-center gap-1 rounded-lg border border-slate-700/80 bg-slate-950/70 px-2 text-[11px] text-slate-300 transition-colors hover:border-indigo-500/50 hover:text-white disabled:opacity-40"
          >
            <Maximize2 className="size-3" aria-hidden />
            重置视图
          </button>

          <span className="ml-auto hidden truncate text-[10px] text-slate-500 sm:block">
            {activeGroupHint}
          </span>
        </div>

        {notice && (
          <p role="status" className="mt-1.5 text-[10px] text-indigo-300/90">
            {notice}
          </p>
        )}
      </header>

      {/* 画布 */}
      <div
        ref={containerRef}
        className="relative min-h-0 flex-1 overflow-hidden"
        style={{
          backgroundImage:
            'radial-gradient(circle at 1px 1px, rgba(99,102,241,0.16) 1px, transparent 0)',
          backgroundSize: '22px 22px',
        }}
      >
        {isEmpty ? (
          <div className="flex h-full flex-col items-center justify-center gap-2.5 px-6 text-center">
            <div className="flex size-12 items-center justify-center rounded-2xl border border-indigo-500/30 bg-indigo-500/10">
              <Network className="size-6 text-indigo-400" aria-hidden />
            </div>
            <p className="text-xs font-medium text-slate-200">还没有可映射的知识点</p>
            <p className="max-w-sm text-[11px] leading-relaxed text-slate-400">
              在 PDF 中划词高亮或添加批注，它们会自动汇聚成知识网络；也可以在「术语库」里加入核心术语，
              导图会把术语作为独立分支挂到根节点。
            </p>
            <ul className="mt-1 space-y-1 text-left text-[10.5px] leading-relaxed text-slate-500">
              <li>· 按页码：沿着论证推进顺序复盘行文脉络</li>
              <li>· 按颜色：用高亮色区分论点 / 证据 / 疑问</li>
              <li>· 按标签：跨页聚合同一议题的所有摘录</li>
            </ul>
          </div>
        ) : !tree || !layout ? (
          <div className="flex h-full flex-col items-center justify-center gap-1.5 px-6 text-center">
            <p className="text-xs text-slate-300">思维导图构建失败</p>
            <p className="text-[11px] text-slate-500">
              当前批注数据无法聚合，请检查批注记录后重试。
            </p>
          </div>
        ) : (
          <svg
            className={`h-full w-full touch-none select-none ${
              dragging ? 'cursor-grabbing' : 'cursor-grab'
            }`}
            role="img"
            aria-label={`${docTitle} 的批注思维导图`}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
          >
            <defs>
              <filter id="mindmap-node-shadow" x="-30%" y="-30%" width="160%" height="160%">
                <feDropShadow
                  dx="0"
                  dy="1"
                  stdDeviation="2.2"
                  floodColor="#020617"
                  floodOpacity="0.55"
                />
              </filter>
            </defs>

            <g transform={`translate(${transform.tx} ${transform.ty}) scale(${transform.scale})`}>
              {/* 连接线：颜色继承子节点，形成从根到叶的色带 */}
              <g className="pointer-events-none">
                {layout.edges.map((edge) => (
                  <path
                    key={edge.id}
                    d={buildEdgePath(edge.parent, edge.child)}
                    fill="none"
                    stroke={nodeTheme(edge.child.node).stroke}
                    strokeOpacity={0.55}
                    strokeWidth={1.6}
                    strokeLinecap="round"
                  />
                ))}
              </g>

              {/* 节点 */}
              {layout.nodes.map((item) => {
                const theme = nodeTheme(item.node);
                const pageNumber = item.node.pageNumber;
                const hasBadge = pageNumber !== undefined;
                const labelLimit = hasBadge ? LABEL_MAX_CHARS - 4 : LABEL_MAX_CHARS;
                const label = truncateText(item.node.label, labelLimit) || '（空）';
                const detail = item.node.detail
                  ? truncateText(item.node.detail, DETAIL_MAX_CHARS)
                  : '';
                const labelBaseline = detail ? 17 : item.height / 2 + 4;
                const isRoot = item.node.kind === 'root';

                return (
                  <g key={item.id} transform={`translate(${item.x} ${item.y})`}>
                    <rect
                      width={item.width}
                      height={item.height}
                      rx={12}
                      fill={theme.fill}
                      stroke={theme.stroke}
                      strokeOpacity={isRoot ? 0.9 : item.node.color ? 0.85 : 0.55}
                      strokeWidth={isRoot ? 1.8 : 1.2}
                      filter="url(#mindmap-node-shadow)"
                    />

                    <text
                      x={12}
                      y={labelBaseline}
                      fill={theme.text}
                      fontSize={isRoot ? 12.5 : 12}
                      fontWeight={isRoot || item.node.kind === 'group' ? 600 : 500}
                    >
                      {label}
                    </text>

                    {detail && (
                      <text
                        x={12}
                        y={item.height - 9}
                        fill={theme.stroke}
                        fontSize={10}
                        opacity={0.8}
                      >
                        {detail}
                      </text>
                    )}

                    {hasBadge && (
                      <g
                        role="button"
                        tabIndex={0}
                        aria-label={`跳转到第 ${pageNumber} 页`}
                        onClick={() => handleJump(pageNumber)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            handleJump(pageNumber);
                          }
                        }}
                        className="cursor-pointer transition-opacity hover:opacity-80"
                      >
                        <rect
                          x={item.width - 44}
                          y={item.height / 2 - 10}
                          width={36}
                          height={20}
                          rx={6}
                          fill="rgba(2,6,23,0.75)"
                          stroke={theme.stroke}
                          strokeOpacity={0.5}
                        />
                        <text
                          x={item.width - 26}
                          y={item.height / 2 + 4}
                          textAnchor="middle"
                          fontSize={9.5}
                          fontWeight={600}
                          fill={theme.stroke}
                        >
                          [P{pageNumber}]
                        </text>
                      </g>
                    )}
                  </g>
                );
              })}
            </g>
          </svg>
        )}
      </div>
    </div>
  );
}

export default MindMapPanel;
