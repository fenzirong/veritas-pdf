/**
 * VeritasPDF — 图层与 PDF 留白弹层（Layers & Margin Popover）
 *
 * 参考实现：
 * - GoodNotes：多图层管理（显隐 / 锁定 / 删除），当前层高亮
 * - MarginNote / Notability：PDF 页四周留白扩页，配合网格 / 点阵 / 横线纸纹
 *
 * 纯受控组件：图层列表、当前层、留白配置全部由上层持有；
 * 本组件只维护「当前标签页」「新建图层名称」这类纯 UI 状态。
 */

import { useEffect, useMemo, useState } from 'react';
import type { ReactElement } from 'react';
import {
  Check,
  Eye,
  EyeOff,
  FileText,
  Layers,
  Lock,
  LockOpen,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import type { MarginPaperPattern, NoteLayer, PdfMarginConfig } from '../types';
import { MARGIN_PRESETS } from '../services/starnoteService';

/* -------------------------------------------------------------------------- */
/* 公共契约                                                                     */
/* -------------------------------------------------------------------------- */

export interface LayersMarginPopoverProps {
  layers: NoteLayer[];
  activeLayerId: string;
  marginConfig: PdfMarginConfig;
  enableLayers: boolean;
  enableMargin: boolean;
  onSelectLayer: (id: string) => void;
  onAddLayer: (name: string) => void;
  onToggleVisibility: (id: string) => void;
  onToggleLock: (id: string) => void;
  onDeleteLayer: (id: string) => void;
  onChangeMargin: (cfg: PdfMarginConfig) => void;
  onClose: () => void;
}

/* -------------------------------------------------------------------------- */
/* 常量                                                                         */
/* -------------------------------------------------------------------------- */

type PopoverTab = 'layers' | 'margin';

const TABS: ReadonlyArray<{ key: PopoverTab; label: string }> = [
  { key: 'layers', label: '多图层管理' },
  { key: 'margin', label: 'PDF 页面留白' },
];

const SIDES = ['top', 'right', 'bottom', 'left'] as const;

type MarginSide = (typeof SIDES)[number];

const SIDE_LABELS: Record<MarginSide, string> = {
  top: '上',
  right: '右',
  bottom: '下',
  left: '左',
};

const SIDE_ORDER: readonly MarginSide[] = ['top', 'right', 'bottom', 'left'];

const MARGIN_MAX_PERCENT = 60;

interface PatternMeta {
  label: string;
  preview: string;
}

const PATTERN_META: Record<MarginPaperPattern, PatternMeta> = {
  blank: { label: '纯白', preview: '#f8fafc' },
  grid: {
    label: '网格',
    preview:
      'linear-gradient(#cbd5e1 1px, transparent 1px) 0 0 / 8px 8px, linear-gradient(90deg, #cbd5e1 1px, transparent 1px) 0 0 / 8px 8px, #f8fafc',
  },
  dots: {
    label: '点阵',
    preview: 'radial-gradient(#94a3b8 1px, transparent 1px) 0 0 / 7px 7px, #f8fafc',
  },
  ruled: {
    label: '横线',
    preview:
      'repeating-linear-gradient(to bottom, #e2e8f0 0px, #e2e8f0 1px, transparent 1px, transparent 9px), #f8fafc',
  },
};

const PATTERN_ORDER: readonly MarginPaperPattern[] = ['blank', 'grid', 'dots', 'ruled'];

/* -------------------------------------------------------------------------- */
/* 工具函数                                                                     */
/* -------------------------------------------------------------------------- */

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(MARGIN_MAX_PERCENT, Math.max(0, Math.round(value)));
}

function toPercent(ratio: number): number {
  return clampPercent(ratio * 100);
}

function isSameMargin(a: PdfMarginConfig, b: PdfMarginConfig): boolean {
  if (a.pattern !== b.pattern) return false;
  return SIDES.every((side) => Math.abs(a[side] - b[side]) < 0.001);
}

/* -------------------------------------------------------------------------- */
/* 主组件                                                                       */
/* -------------------------------------------------------------------------- */

export function LayersMarginPopover({
  layers,
  activeLayerId,
  marginConfig,
  enableLayers,
  enableMargin,
  onSelectLayer,
  onAddLayer,
  onToggleVisibility,
  onToggleLock,
  onDeleteLayer,
  onChangeMargin,
  onClose,
}: LayersMarginPopoverProps): ReactElement {
  const [tab, setTab] = useState<PopoverTab>(enableLayers || !enableMargin ? 'layers' : 'margin');
  const [newLayerName, setNewLayerName] = useState('');

  /* 能力开关变化时自动纠正到可用标签页 */
  useEffect(() => {
    if (tab === 'layers' && !enableLayers && enableMargin) setTab('margin');
    if (tab === 'margin' && !enableMargin && enableLayers) setTab('layers');
  }, [tab, enableLayers, enableMargin]);

  /* Esc 关闭；外部点击关闭交给上层触发按钮统一 toggle，避免与 toggle 语义打架 */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const sortedLayers = useMemo(() => [...layers].sort((a, b) => a.order - b.order), [layers]);
  const deletable = sortedLayers.length > 1;

  const submitNewLayer = (): void => {
    const trimmed = newLayerName.trim();
    const fallback = `图层 ${sortedLayers.length + 1}`;
    onAddLayer(trimmed.length > 0 ? trimmed : fallback);
    setNewLayerName('');
  };

  const updateSide = (side: MarginSide, percent: number): void => {
    onChangeMargin({ ...marginConfig, [side]: clampPercent(percent) / 100 });
  };

  return (
    <div
      role="dialog"
      aria-modal="false"
      aria-label="图层与 PDF 留白设置"
      className="vp-pop-in fixed bottom-16 left-1/2 z-50 flex max-h-[72vh] w-[min(21.5rem,calc(100vw-1.25rem))] -translate-x-1/2 flex-col overflow-hidden rounded-2xl border border-slate-700/70 bg-slate-900/95 text-slate-200 shadow-2xl backdrop-blur-md sm:left-auto sm:right-3 sm:translate-x-0"
    >
      {/* 头部：标题 + 关闭 */}
      <div className="flex items-center justify-between border-b border-slate-800/80 px-3 py-2">
        <div className="flex items-center gap-1.5 text-[12px] font-semibold text-slate-100">
          <Layers size={14} className="text-indigo-300" aria-hidden />
          <span>图层与留白</span>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="关闭"
          title="关闭"
          className="inline-flex h-6 w-6 items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-slate-800 hover:text-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
        >
          <X size={14} aria-hidden />
        </button>
      </div>

      {/* 标签页 */}
      <div
        role="tablist"
        aria-label="图层与留白"
        className="flex shrink-0 items-center gap-1 border-b border-slate-800/80 px-2 pt-2"
      >
        {TABS.map((item) => {
          const active = item.key === tab;
          const disabled = item.key === 'layers' ? !enableLayers : !enableMargin;
          return (
            <button
              key={item.key}
              type="button"
              role="tab"
              aria-selected={active}
              aria-controls={`starnote-panel-${item.key}`}
              disabled={disabled}
              onClick={() => setTab(item.key)}
              className={`-mb-px rounded-t-lg border-b-2 px-2.5 py-1.5 text-[11.5px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                active
                  ? 'border-indigo-400 text-indigo-200'
                  : 'border-transparent text-slate-400 hover:text-slate-200'
              }`}
            >
              {item.label}
            </button>
          );
        })}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2.5">
        {/* ---------------- 多图层管理 ---------------- */}
        {tab === 'layers' && enableLayers ? (
          <div id="starnote-panel-layers" role="tabpanel" aria-label="多图层管理">
            <ul className="flex flex-col gap-1">
              {sortedLayers.map((layer) => {
                const active = layer.id === activeLayerId;
                return (
                  <li
                    key={layer.id}
                    className={`flex items-center gap-1 rounded-xl border px-1.5 py-1 transition-colors ${
                      active
                        ? 'border-indigo-400/60 bg-indigo-500/10'
                        : 'border-slate-800 bg-slate-800/40 hover:border-slate-700'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => onSelectLayer(layer.id)}
                      aria-pressed={active}
                      title={active ? '当前图层' : '切换到该图层'}
                      className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg px-1 py-0.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
                    >
                      <span
                        className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
                          active
                            ? 'border-indigo-400 bg-indigo-500 text-white'
                            : 'border-slate-600 text-transparent'
                        }`}
                        aria-hidden
                      >
                        <Check size={10} strokeWidth={3} />
                      </span>
                      <span
                        className={`min-w-0 truncate text-[11.5px] ${
                          layer.visible ? 'text-slate-200' : 'text-slate-500 line-through'
                        }`}
                      >
                        {layer.name}
                      </span>
                      {active ? (
                        <span className="shrink-0 rounded bg-indigo-500/25 px-1 text-[9.5px] font-semibold text-indigo-200">
                          当前
                        </span>
                      ) : null}
                      {layer.locked ? (
                        <span className="shrink-0 rounded bg-slate-700/80 px-1 text-[9.5px] text-slate-300">
                          锁定
                        </span>
                      ) : null}
                    </button>

                    <button
                      type="button"
                      onClick={() => onToggleVisibility(layer.id)}
                      aria-pressed={layer.visible}
                      aria-label={layer.visible ? `隐藏图层 ${layer.name}` : `显示图层 ${layer.name}`}
                      title={layer.visible ? '隐藏' : '显示'}
                      className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70 ${
                        layer.visible
                          ? 'text-slate-300 hover:bg-slate-700/70'
                          : 'text-slate-500 hover:bg-slate-700/70'
                      }`}
                    >
                      {layer.visible ? <Eye size={13} aria-hidden /> : <EyeOff size={13} aria-hidden />}
                    </button>

                    <button
                      type="button"
                      onClick={() => onToggleLock(layer.id)}
                      aria-pressed={layer.locked}
                      aria-label={layer.locked ? `解锁图层 ${layer.name}` : `锁定图层 ${layer.name}`}
                      title={layer.locked ? '解锁' : '锁定'}
                      className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70 ${
                        layer.locked
                          ? 'text-amber-300 hover:bg-slate-700/70'
                          : 'text-slate-400 hover:bg-slate-700/70'
                      }`}
                    >
                      {layer.locked ? <Lock size={13} aria-hidden /> : <LockOpen size={13} aria-hidden />}
                    </button>

                    <button
                      type="button"
                      onClick={() => onDeleteLayer(layer.id)}
                      disabled={!deletable}
                      aria-label={`删除图层 ${layer.name}`}
                      title={deletable ? '删除图层' : '至少保留一个图层'}
                      className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-slate-500 transition-colors hover:bg-rose-500/15 hover:text-rose-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70 disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-slate-500"
                    >
                      <Trash2 size={13} aria-hidden />
                    </button>
                  </li>
                );
              })}
            </ul>

            {sortedLayers.length === 0 ? (
              <p className="px-1 py-3 text-center text-[11px] text-slate-500">
                还没有图层，先新建一个再开始手写吧。
              </p>
            ) : null}

            {/* 新建图层 */}
            <div className="mt-2.5 flex items-center gap-1.5">
              <input
                value={newLayerName}
                onChange={(event) => setNewLayerName(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    submitNewLayer();
                  }
                }}
                placeholder="+ 新建图层"
                aria-label="新建图层名称"
                maxLength={24}
                className="h-7 min-w-0 flex-1 rounded-lg border border-slate-700/80 bg-slate-800/70 px-2 text-[11.5px] text-slate-100 placeholder:text-slate-500 focus:border-indigo-400/70 focus:outline-none focus:ring-2 focus:ring-indigo-400/30"
              />
              <button
                type="button"
                onClick={submitNewLayer}
                aria-label="新建图层"
                title="新建图层"
                className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-indigo-400/60 bg-indigo-500/20 px-2 text-[11px] font-medium text-indigo-100 transition-colors hover:bg-indigo-500/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70"
              >
                <Plus size={13} aria-hidden />
                <span>新建</span>
              </button>
            </div>
          </div>
        ) : null}

        {/* ---------------- PDF 页面留白 ---------------- */}
        {tab === 'margin' && enableMargin ? (
          <div id="starnote-panel-margin" role="tabpanel" aria-label="PDF 页面留白">
            {/* 一键预设 */}
            <p className="mb-1.5 flex items-center gap-1 text-[10.5px] font-medium text-slate-400">
              <FileText size={11} aria-hidden />
              一键预设
            </p>
            <div className="grid grid-cols-2 gap-1.5">
              {MARGIN_PRESETS.map((preset) => {
                const active = isSameMargin(preset.config, marginConfig);
                return (
                  <button
                    key={preset.key}
                    type="button"
                    onClick={() => onChangeMargin({ ...preset.config })}
                    aria-pressed={active}
                    title={`${preset.label}：上 ${toPercent(preset.config.top)}% · 右 ${toPercent(
                      preset.config.right,
                    )}% · 下 ${toPercent(preset.config.bottom)}% · 左 ${toPercent(preset.config.left)}%`}
                    className={`flex flex-col items-start gap-0.5 rounded-xl border px-2 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70 ${
                      active
                        ? 'border-indigo-400/70 bg-indigo-500/15'
                        : 'border-slate-800 bg-slate-800/40 hover:border-slate-700'
                    }`}
                  >
                    <span className="text-[11.5px] font-medium text-slate-100">{preset.label}</span>
                    <span className="text-[10px] tabular-nums text-slate-400">
                      {toPercent(preset.config.top)}/{toPercent(preset.config.right)}/
                      {toPercent(preset.config.bottom)}/{toPercent(preset.config.left)} %
                    </span>
                  </button>
                );
              })}
            </div>

            {/* 四边滑杆 */}
            <p className="mt-3 mb-1.5 text-[10.5px] font-medium text-slate-400">手动微调（0%–60%）</p>
            <div className="flex flex-col gap-1.5">
              {SIDE_ORDER.map((side) => {
                const percent = toPercent(marginConfig[side]);
                return (
                  <label
                    key={side}
                    className="flex items-center gap-2 rounded-lg bg-slate-800/40 px-2 py-1"
                  >
                    <span className="w-3 shrink-0 text-[11px] font-medium text-slate-300">
                      {SIDE_LABELS[side]}
                    </span>
                    <input
                      type="range"
                      min={0}
                      max={MARGIN_MAX_PERCENT}
                      step={1}
                      value={percent}
                      aria-label={`${SIDE_LABELS[side]}边留白 ${percent}%`}
                      onChange={(event) => updateSide(side, Number(event.currentTarget.value))}
                      className="h-1 min-w-0 flex-1 cursor-pointer appearance-none rounded-full bg-slate-600 accent-indigo-400"
                    />
                    <span className="w-8 shrink-0 text-right text-[10.5px] tabular-nums text-slate-400">
                      {percent}%
                    </span>
                  </label>
                );
              })}
            </div>

            {/* 纸纹 */}
            <p className="mt-3 mb-1.5 text-[10.5px] font-medium text-slate-400">纸张纹理</p>
            <div className="grid grid-cols-4 gap-1.5">
              {PATTERN_ORDER.map((pattern) => {
                const meta = PATTERN_META[pattern];
                const active = marginConfig.pattern === pattern;
                return (
                  <button
                    key={pattern}
                    type="button"
                    onClick={() => onChangeMargin({ ...marginConfig, pattern })}
                    aria-pressed={active}
                    title={meta.label}
                    className={`flex flex-col items-center gap-1 rounded-lg border px-1 py-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/70 ${
                      active
                        ? 'border-indigo-400/70 bg-indigo-500/15'
                        : 'border-slate-800 bg-slate-800/40 hover:border-slate-700'
                    }`}
                  >
                    <span
                      className="h-7 w-full rounded border border-slate-600/60"
                      style={{ background: meta.preview }}
                      aria-hidden
                    />
                    <span
                      className={`text-[10px] ${
                        active ? 'font-semibold text-indigo-200' : 'text-slate-400'
                      }`}
                    >
                      {meta.label}
                    </span>
                  </button>
                );
              })}
            </div>

            <p className="mt-2.5 text-[10px] leading-relaxed text-slate-500">
              留白区域会作为可书写纸面附着在 PDF 页四周，导出时一并保留。
            </p>
          </div>
        ) : null}

        {/* 两个能力都被关闭时的兜底 */}
        {!enableLayers && !enableMargin ? (
          <p className="px-1 py-6 text-center text-[11px] text-slate-500">
            多图层与 PDF 留白均未在设置中启用。
          </p>
        ) : null}
      </div>
    </div>
  );
}

export default LayersMarginPopover;
