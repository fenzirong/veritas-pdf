/**
 * VeritasPDF — StarNote 工具栏（StarNote Toolbar）
 *
 * 参考实现：
 * - GoodNotes / Notability：常驻的笔盒 + 橡皮 + 套索，工具切换零跳转
 * - MarginNote：图层 / 留白入口与笔记工具同栏，避免多层浮窗
 *
 * 纯受控组件：当前工具、笔盒、胶带样式、形状种类、贴纸、图层名全部由 `App` 持有；
 * 本组件只负责「把能力开关翻译成可点的按钮」，不保存任何业务状态。
 *
 * 可见性约定：
 * - 工具按钮只在对应功能开关打开时出现（`gates.*`），因此工具栏本身永远不会
 *   暴露一个被设置关掉的工具。
 * - 笔盒只在手写或套索图形任一开启时出现；胶带 / 形状 / 贴纸三种「属性选择条」
 *   只在当前工具真正需要它们时展开，其余时间让工具栏保持窄条。
 */

import type { ReactElement } from 'react';
import {
  Eraser,
  Lasso,
  Layers,
  Mic,
  PenTool,
  Shapes,
  SquareDashed,
  Star,
  Type,
  Undo2,
  Zap,
} from 'lucide-react';
import type { PenPreset, ShapeKind, StudyTapeStyle } from '../types';
import type { PdfPageTool } from './PdfPageCanvas';

/* -------------------------------------------------------------------------- */
/* 公共契约                                                                     */
/* -------------------------------------------------------------------------- */

/** 学术贴纸目录项；与 `ACADEMIC_STICKERS` 同构，便于直接透传给画布。 */
export interface AcademicSticker {
  id: string;
  emoji: string;
  label: string;
}

/** 工具栏只关心这 8 个 StarNote 开关。 */
export interface StarNoteFeatureGates {
  inkDrawing: boolean;
  lassoAndShapes: boolean;
  studyTape: boolean;
  stickers: boolean;
  laserPointer: boolean;
  noteLayers: boolean;
  pdfMarginExpand: boolean;
  audioNotes: boolean;
}

export interface StarNoteToolbarProps {
  /** 功能开关（直接传 `App` 里解析好的 `features`） */
  gates: StarNoteFeatureGates;
  /** 没有打开 PDF 时整条工具栏禁用，但保持可见（用户能看到有哪些工具）。 */
  disabled?: boolean;

  activeTool: PdfPageTool;
  onSelectTool: (tool: PdfPageTool) => void;

  /** 笔盒与笔宽 */
  penPresets: readonly PenPreset[];
  activePenId: string;
  onSelectPen: (penId: string) => void;
  activePenWidth: number;
  onChangePenWidth: (width: number) => void;

  /** 背书胶带样式 */
  activeTapeStyle: StudyTapeStyle;
  onChangeTapeStyle: (style: StudyTapeStyle) => void;

  /** 图形种类 */
  activeShapeKind: ShapeKind;
  onChangeShapeKind: (kind: ShapeKind) => void;

  /** 学术贴纸 */
  stickerLibrary: readonly AcademicSticker[];
  activeSticker: AcademicSticker;
  onChangeSticker: (sticker: AcademicSticker) => void;

  /** 当前图层名（图层弹层的入口提示） */
  activeLayerName: string;
  showLayersMargin: boolean;
  onToggleLayersMargin: () => void;

  /** 课堂录音抽屉 */
  showAudioDrawer: boolean;
  onToggleAudioDrawer: () => void;
  audioMemoCount: number;

  /** 手写撤销 */
  onUndoInk: () => void;
  canUndoInk: boolean;
}

/* -------------------------------------------------------------------------- */
/* 常量                                                                         */
/* -------------------------------------------------------------------------- */

const TAPE_STYLES: ReadonlyArray<{ key: StudyTapeStyle; label: string; swatch: string }> = [
  { key: 'grid-blue', label: '蓝格', swatch: '#dbeafe' },
  { key: 'warm-yellow', label: '暖黄', swatch: '#fde68a' },
  { key: 'sage-green', label: '鼠尾草', swatch: '#cfe6cf' },
  { key: 'slate-mask', label: '石板遮罩', swatch: '#64748b' },
];

const SHAPE_KINDS: ReadonlyArray<{ key: ShapeKind; label: string }> = [
  { key: 'rect', label: '矩形' },
  { key: 'ellipse', label: '椭圆' },
  { key: 'line', label: '直线' },
  { key: 'arrow', label: '箭头' },
];

const PEN_WIDTH_MIN = 0.8;
const PEN_WIDTH_MAX = 24;

/* -------------------------------------------------------------------------- */
/* 样式片段                                                                     */
/* -------------------------------------------------------------------------- */

const GROUP_CLASS =
  'flex shrink-0 items-center gap-0.5 rounded-lg border border-slate-800 bg-slate-950/60 p-0.5';

function toolButtonClass(active: boolean): string {
  return `inline-flex h-7 w-7 items-center justify-center rounded-md transition ${
    active ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:bg-slate-800 hover:text-slate-100'
  }`;
}

function chipClass(active: boolean): string {
  return `rounded-md px-1.5 py-0.5 text-[10.5px] font-medium transition ${
    active ? 'bg-indigo-500/25 text-indigo-100' : 'text-slate-400 hover:text-slate-200'
  }`;
}

/* -------------------------------------------------------------------------- */
/* 主组件                                                                       */
/* -------------------------------------------------------------------------- */

export function StarNoteToolbar({
  gates,
  disabled = false,
  activeTool,
  onSelectTool,
  penPresets,
  activePenId,
  onSelectPen,
  activePenWidth,
  onChangePenWidth,
  activeTapeStyle,
  onChangeTapeStyle,
  activeShapeKind,
  onChangeShapeKind,
  stickerLibrary,
  activeSticker,
  onChangeSticker,
  activeLayerName,
  showLayersMargin,
  onToggleLayersMargin,
  showAudioDrawer,
  onToggleAudioDrawer,
  audioMemoCount,
  onUndoInk,
  canUndoInk,
}: StarNoteToolbarProps): ReactElement {
  const penAvailable = gates.inkDrawing || gates.lassoAndShapes;
  const layerMarginAvailable = gates.noteLayers || gates.pdfMarginExpand;

  const tools: ReadonlyArray<{
    tool: PdfPageTool;
    Icon: typeof PenTool;
    label: string;
    visible: boolean;
  }> = [
    { tool: 'ink', Icon: PenTool, label: '手写墨迹', visible: gates.inkDrawing },
    { tool: 'eraser', Icon: Eraser, label: '笔擦：擦掉整笔', visible: gates.inkDrawing },
    { tool: 'lasso', Icon: Lasso, label: '套索：整块搬移 / 改色', visible: gates.lassoAndShapes },
    { tool: 'shape', Icon: Shapes, label: '几何图形', visible: gates.lassoAndShapes },
    { tool: 'textbox', Icon: Type, label: '浮动文本框', visible: gates.lassoAndShapes },
    {
      tool: 'tape',
      Icon: SquareDashed,
      label: '背书胶带：遮住答案再点开',
      visible: gates.studyTape,
    },
    { tool: 'sticker', Icon: Star, label: '学术贴纸', visible: gates.stickers },
    { tool: 'laser', Icon: Zap, label: '激光笔（松手淡出）', visible: gates.laserPointer },
  ];

  const visibleTools = tools.filter((entry) => entry.visible);

  return (
    <div
      role="toolbar"
      aria-label="StarNote 笔记工具"
      className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-slate-800/70 bg-slate-900/80 px-2 py-1 text-slate-200 backdrop-blur"
    >
      {/* ---------------- 工具组 ---------------- */}
      <div className={GROUP_CLASS} role="group" aria-label="笔记工具">
        {visibleTools.map(({ tool, Icon, label }) => (
          <button
            key={tool}
            type="button"
            onClick={() => onSelectTool(tool)}
            disabled={disabled}
            aria-pressed={activeTool === tool}
            title={label}
            aria-label={label}
            className={toolButtonClass(activeTool === tool)}
          >
            <Icon className="h-3.5 w-3.5" aria-hidden />
          </button>
        ))}

        <button
          type="button"
          onClick={onUndoInk}
          disabled={disabled || !canUndoInk}
          title="撤销上一笔手写"
          aria-label="撤销上一笔手写"
          className="inline-flex h-7 w-7 items-center justify-center rounded-md text-slate-400 transition hover:bg-slate-800 hover:text-slate-100 disabled:opacity-30 disabled:hover:bg-transparent"
        >
          <Undo2 className="h-3.5 w-3.5" aria-hidden />
        </button>
      </div>

      {/* ---------------- 笔盒 ---------------- */}
      {penAvailable ? (
        <div className={GROUP_CLASS} role="group" aria-label="笔盒">
          {penPresets.map((pen) => {
            const active = pen.id === activePenId;
            return (
              <button
                key={pen.id}
                type="button"
                onClick={() => onSelectPen(pen.id)}
                disabled={disabled}
                aria-pressed={active}
                title={`${pen.name} · ${pen.width}px`}
                aria-label={pen.name}
                className={`inline-flex h-7 w-7 items-center justify-center rounded-md transition ${
                  active ? 'bg-slate-700 ring-1 ring-indigo-400/70' : 'hover:bg-slate-800'
                }`}
              >
                <span
                  className="h-3.5 w-3.5 rounded-full border border-slate-500/60"
                  style={{ backgroundColor: pen.color, opacity: pen.opacity }}
                  aria-hidden
                />
              </button>
            );
          })}

          <label className="ml-1 flex items-center gap-1 px-0.5" title="笔宽">
            <input
              type="range"
              min={PEN_WIDTH_MIN}
              max={PEN_WIDTH_MAX}
              step={0.2}
              value={activePenWidth}
              disabled={disabled}
              aria-label="笔宽"
              onChange={(event) => onChangePenWidth(Number(event.currentTarget.value))}
              className="h-1 w-14 cursor-pointer appearance-none rounded-full bg-slate-600 accent-indigo-400"
            />
            <span className="w-9 shrink-0 text-right text-[10px] tabular-nums text-slate-400">
              {activePenWidth.toFixed(1)}
            </span>
          </label>
        </div>
      ) : null}

      {/* ---------------- 胶带样式（仅胶带工具） ---------------- */}
      {gates.studyTape && activeTool === 'tape' ? (
        <div className={GROUP_CLASS} role="group" aria-label="胶带样式">
          {TAPE_STYLES.map((style) => {
            const active = style.key === activeTapeStyle;
            return (
              <button
                key={style.key}
                type="button"
                onClick={() => onChangeTapeStyle(style.key)}
                disabled={disabled}
                aria-pressed={active}
                title={`胶带样式：${style.label}`}
                className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] transition ${
                  active ? 'bg-indigo-500/25 text-indigo-100' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <span
                  className="h-2.5 w-2.5 rounded-[2px] border border-slate-500/60"
                  style={{ backgroundColor: style.swatch }}
                  aria-hidden
                />
                {style.label}
              </button>
            );
          })}
        </div>
      ) : null}

      {/* ---------------- 形状种类（仅形状工具） ---------------- */}
      {gates.lassoAndShapes && activeTool === 'shape' ? (
        <div className={GROUP_CLASS} role="group" aria-label="图形种类">
          {SHAPE_KINDS.map((kind) => (
            <button
              key={kind.key}
              type="button"
              onClick={() => onChangeShapeKind(kind.key)}
              disabled={disabled}
              aria-pressed={activeShapeKind === kind.key}
              className={chipClass(activeShapeKind === kind.key)}
            >
              {kind.label}
            </button>
          ))}
        </div>
      ) : null}

      {/* ---------------- 贴纸目录（仅贴纸工具） ---------------- */}
      {gates.stickers && activeTool === 'sticker' ? (
        <div className={GROUP_CLASS} role="group" aria-label="学术贴纸">
          {stickerLibrary.map((sticker) => {
            const active = sticker.id === activeSticker.id;
            return (
              <button
                key={sticker.id}
                type="button"
                onClick={() => onChangeSticker(sticker)}
                disabled={disabled}
                aria-pressed={active}
                title={sticker.label}
                aria-label={sticker.label}
                className={`inline-flex h-7 w-7 items-center justify-center rounded-md text-[13px] transition ${
                  active ? 'bg-slate-700 ring-1 ring-indigo-400/70' : 'hover:bg-slate-800'
                }`}
              >
                <span aria-hidden>{sticker.emoji}</span>
              </button>
            );
          })}
        </div>
      ) : null}

      {/* ---------------- 图层 / 留白 / 录音 ---------------- */}
      <div className={`${GROUP_CLASS} ml-auto`} role="group" aria-label="图层与录音">
        {layerMarginAvailable ? (
          <button
            type="button"
            onClick={onToggleLayersMargin}
            disabled={disabled}
            aria-pressed={showLayersMargin}
            title={`图层与 PDF 留白（当前图层：${activeLayerName || '未命名'}）`}
            className={`inline-flex h-7 items-center gap-1 rounded-md px-1.5 text-[10.5px] font-medium transition ${
              showLayersMargin
                ? 'bg-indigo-600 text-white'
                : 'text-slate-300 hover:bg-slate-800 hover:text-white'
            }`}
          >
            <Layers className="h-3.5 w-3.5" aria-hidden />
            <span className="max-w-[7rem] truncate">{activeLayerName || '图层'}</span>
          </button>
        ) : null}

        {gates.audioNotes ? (
          <button
            type="button"
            onClick={onToggleAudioDrawer}
            disabled={disabled}
            aria-pressed={showAudioDrawer}
            title={`课堂录音（已归档 ${audioMemoCount} 条）`}
            className={`inline-flex h-7 items-center gap-1 rounded-md px-1.5 text-[10.5px] font-medium transition ${
              showAudioDrawer
                ? 'bg-indigo-600 text-white'
                : 'text-slate-300 hover:bg-slate-800 hover:text-white'
            }`}
          >
            <Mic className="h-3.5 w-3.5" aria-hidden />
            <span className="tabular-nums">{audioMemoCount}</span>
          </button>
        ) : null}
      </div>
    </div>
  );
}

export default StarNoteToolbar;
