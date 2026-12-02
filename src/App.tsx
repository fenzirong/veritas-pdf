import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, KeyboardEvent as ReactKeyboardEvent, ReactElement } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import {
  Bookmark,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  ChevronsDown,
  CircleHelp,
  Cloud,
  Columns2,
  Contrast,
  FileUp,
  Focus,
  Highlighter,
  Languages,
  Layers,
  Maximize2,
  Menu,
  MousePointer2,
  PanelRight,
  Pause,
  PenTool,
  RefreshCw,
  RotateCw,
  Rows3,
  ScanLine,
  Scissors,
  Search,
  Settings,
  SquareDashed,
  StickyNote,
  Trash2,
  Underline,
  Undo2,
  Volume2,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type {
  AnnotationColor,
  AnnotationType,
  AppSettings,
  AudioMemo,
  CanvasShape,
  CanvasSticker,
  CanvasTextBox,
  DocumentQAMessage,
  DualTranslationComparison,
  ExtractedParagraph,
  FeatureFlags,
  FullDocTranslationProgress,
  GlossaryEntry,
  InkStroke,
  NormalizedRect,
  NoteLayer,
  OutlineItem,
  PageLayoutMode,
  PaperDigest,
  ParagraphTranslationResult,
  PdfAnnotation,
  PdfBookmark,
  PdfCanvasFilter,
  PdfDocumentMeta,
  PdfImageClip,
  PdfMarginConfig,
  PenPreset,
  ReaderViewMode,
  ReadingStats,
  RightPanelTab,
  SearchMatch,
  ShapeKind,
  SidebarTab,
  StudyTape,
  StudyTapeStyle,
  SyncConfig,
  TextSelectionInfo,
  TranslationConfig,
  TtsMode,
  VeritasSyncBundle,
  VocabCard,
  VocabMastery,
} from './types';
import { extractOutline, extractPageTextItems, loadPdfDocument } from './services/pdfService';
import { reconstructParagraphs } from './services/paragraphExtractor';
import { searchParagraphs } from './services/searchService';
import {
  deleteBookmark,
  listBookmarks,
  loadReadingStats,
  recordReadingTick,
  toggleBookmark as togglePageBookmark,
  updateBookmarkLabel,
} from './services/bookmarkStatsService';
import {
  buildTtsQueue,
  isTtsSupported,
  TtsController,
  type TtsQueueItem,
} from './services/ttsService';
import { exportAnkiCsv, exportStudyNoteMarkdown } from './services/studyExportService';
import {
  clearTranslationCache,
  computeCacheKey,
  deleteAnnotation,
  deleteDocument,
  deleteGlossaryEntry,
  exportAnnotationsToJson,
  exportAnnotationsToMarkdown,
  getCachedTranslation,
  getDocumentBytes,
  getEffectiveGlossary,
  listAnnotations,
  listDocuments,
  listGlossary,
  loadSettings,
  parseAnnotationsFromJson,
  saveAnnotation,
  saveDocument,
  saveGlossaryEntry,
  saveSettings,
  setCachedTranslation,
  updateDocumentMeta,
} from './services/storageService';
import { createSampleAcademicPdf } from './services/samplePdfGenerator';
import { resolveFeatureFlags } from './services/featureFlags';
import {
  ACADEMIC_STICKERS,
  DEFAULT_MARGIN_CONFIG,
  addNoteLayer,
  deleteAudioMemo,
  deleteCanvasShape,
  deleteCanvasSticker,
  deleteCanvasTextBox,
  deleteNoteLayer,
  deleteStudyTape,
  listAudioMemos,
  listCanvasShapes,
  listCanvasStickers,
  listCanvasTextBoxes,
  listNoteLayers,
  listPenPresets,
  listStudyTapes,
  loadMarginConfig,
  moveCanvasShape,
  moveCanvasSticker,
  saveAudioMemo,
  saveCanvasShape,
  saveCanvasSticker,
  saveCanvasTextBox,
  saveMarginConfig,
  saveStudyTape,
  toggleLayerLock,
  toggleLayerVisibility,
  toggleStudyTapeReveal,
  updateCanvasTextBox,
} from './services/starnoteService';
import {
  clearPageInkStrokes,
  deleteImageClip,
  listImageClips,
  listInkStrokes,
  saveImageClip,
  saveInkStroke,
  undoLastInkStroke,
  updateImageClipCaption,
} from './services/inkClipService';
import { translateParagraph, type TranslationCachePort } from './services/translationEngine';
import {
  exportBilingualHtml,
  exportBilingualMarkdown,
  FullDocTranslator,
} from './services/fullDocTranslator';
import {
  downloadTextFile,
  getPlatformInfo,
  isMobileViewport,
  type PlatformInfoSnapshot,
} from './services/platformBridge';
import {
  DEFAULT_SYNC_CONFIG,
  downloadPdfFromRemote,
  mergeSyncBundles,
  pullSyncBundle,
  pushSyncBundle,
  twoWaySync,
} from './services/cloudSyncService';
import {
  deleteVocabCard,
  exportVocabToAnkiCsv,
  listVocabCards,
  replaceAllVocabCards,
  saveVocabCard,
  updateVocabMastery,
} from './services/vocabService';
import { PdfPageCanvas } from './components/PdfPageCanvas';
import type { InkStrokeDraft, PdfPageTool } from './components/PdfPageCanvas';
import { SearchBar } from './components/SearchBar';
import { SelectionPopover } from './components/SelectionPopover';
import { SidebarPanel } from './components/SidebarPanel';
import { TranslationPanel } from './components/TranslationPanel';
import { InterleavedBilingualView } from './components/InterleavedBilingualView';
import { SettingsModal } from './components/SettingsModal';
import { TtsPlayerBar } from './components/TtsPlayerBar';
import { ShortcutsModal } from './components/ShortcutsModal';
import { PomodoroWidget } from './components/PomodoroWidget';
import { StarNoteToolbar } from './components/StarNoteToolbar';
import type { AcademicSticker } from './components/StarNoteToolbar';
import { LayersMarginPopover } from './components/LayersMarginPopover';
import { AudioNotesDrawer } from './components/AudioNotesDrawer';

/** 画布工具：与 `PdfPageCanvas` 的 `PdfPageTool` 共享同一份联合类型。 */
type ReaderTool = PdfPageTool;
type MobileSheet = 'none' | 'sidebar' | 'translation';

const INITIAL_FULLDOC_PROGRESS: FullDocTranslationProgress = {
  status: 'idle',
  totalParagraphs: 0,
  completedParagraphs: 0,
  cachedHits: 0,
  failedParagraphs: 0,
  qaWarnings: 0,
  currentPage: 1,
  startedAt: null,
};

const ANNOTATION_COLORS: readonly AnnotationColor[] = ['yellow', 'green', 'blue', 'pink', 'purple'];

const COLOR_DOT: Record<AnnotationColor, string> = {
  yellow: 'bg-amber-300',
  green: 'bg-emerald-400',
  blue: 'bg-sky-400',
  pink: 'bg-pink-400',
  purple: 'bg-violet-400',
};

const CACHE_PORT: TranslationCachePort = {
  computeKey: computeCacheKey,
  get: getCachedTranslation,
  set: setCachedTranslation,
};

/* -------------------------------------------------------------------------- */
/* 功能开关 → UI 分区映射                                                      */
/* -------------------------------------------------------------------------- */

/**
 * 侧栏 Tab 归属的功能开关；`null` 表示阅读器骨架，恒可见。
 * `annotations` 页同时承载图像摘录，`screenshotClip` 也能撑起它。
 */
const SIDEBAR_TAB_FEATURE: Record<SidebarTab, keyof FeatureFlags | null> = {
  library: null,
  thumbnails: 'thumbnails',
  outline: null,
  bookmarks: 'bookmarksAndStats',
  annotations: 'annotations',
  glossary: 'glossary',
  vocab: 'vocabularyBook',
};

/** 右侧面板 Tab 与开关的一一对应（顺序即回退时的优先级）。 */
const RIGHT_TAB_FEATURE: Record<RightPanelTab, keyof FeatureFlags> = {
  paragraph: 'paragraphTranslation',
  fulldoc: 'fullDocTranslation',
  assistant: 'aiPaperAssistant',
  mindmap: 'mindMap',
  citations: 'citations',
  qa: 'translationQA',
};

const RIGHT_TAB_ORDER: readonly RightPanelTab[] = [
  'paragraph',
  'fulldoc',
  'assistant',
  'mindmap',
  'citations',
  'qa',
];

/** 画布工具 → 功能开关；`select` 是兜底工具，永不被关掉。 */
const TOOL_FEATURE: Record<ReaderTool, keyof FeatureFlags | null> = {
  select: null,
  highlight: 'annotations',
  underline: 'annotations',
  area: 'annotations',
  note: 'annotations',
  ink: 'inkDrawing',
  eraser: 'inkDrawing',
  lasso: 'lassoAndShapes',
  tape: 'studyTape',
  shape: 'lassoAndShapes',
  textbox: 'lassoAndShapes',
  sticker: 'stickers',
  laser: 'laserPointer',
  clip: 'screenshotClip',
};

/** StarNote 工具栏整条显示的开关集合：任一开启且非专注模式就渲染。 */
const STARNOTE_FEATURE_KEYS: readonly (keyof FeatureFlags)[] = [
  'inkDrawing',
  'lassoAndShapes',
  'studyTape',
  'stickers',
  'laserPointer',
  'noteLayers',
  'pdfMarginExpand',
  'audioNotes',
];

/** 激光笔轨迹淡出时长（ms）；画布侧缺省值与此一致。 */
const STARNOTE_LASER_DURATION_MS = 1500;
/** 默认背书胶带样式：蓝格胶带，与 `StudyTapeStyle` 的缺省值一致。 */
const STARNOTE_DEFAULT_TAPE_STYLE: StudyTapeStyle = 'grid-blue';
/** 默认图形种类：矩形。 */
const STARNOTE_DEFAULT_SHAPE_KIND: ShapeKind = 'rect';
/** 默认学术贴纸：重点 ⭐。 */
const STARNOTE_DEFAULT_STICKER: AcademicSticker = { ...ACADEMIC_STICKERS[0] };

/** 手写笔迹默认画笔属性（与标注色同名，画布侧负责映射成可绘制色值）。 */
const INK_DEFAULT_WIDTH = 2;
const INK_DEFAULT_OPACITY = 1;

/** 画布工具条：顺序即渲染顺序，`TOOL_FEATURE` 决定各自的可见性。 */
interface ToolButtonMeta {
  tool: ReaderTool;
  Icon: typeof MousePointer2;
  label: string;
}

const TOOL_BUTTONS: readonly ToolButtonMeta[] = [
  { tool: 'select', Icon: MousePointer2, label: '选择文本 / 选词翻译' },
  { tool: 'highlight', Icon: Highlighter, label: '高亮' },
  { tool: 'underline', Icon: Underline, label: '下划线' },
  { tool: 'area', Icon: SquareDashed, label: '区域框选标注' },
  { tool: 'note', Icon: StickyNote, label: '便签批注' },
  { tool: 'ink', Icon: PenTool, label: '手写墨迹（钢笔）' },
  { tool: 'clip', Icon: Scissors, label: '区域截图摘录公式/图表' },
];

/** A4 纵向宽度（pt）——「适应宽度」按它把可用像素换算成缩放比。 */
const PAGE_WIDTH_PT = 612;

/** 适应宽度的缩放区间。 */
const FIT_WIDTH_MIN = 0.6;
const FIT_WIDTH_MAX = 2.2;

/** 工具栏护眼滤镜的循环序列（高对比度只在设置里单选）。 */
const PDF_FILTER_CYCLE: readonly PdfCanvasFilter[] = ['none', 'dark-invert', 'sepia'];

const PDF_FILTER_LABEL: Record<PdfCanvasFilter, string> = {
  none: '原色',
  'dark-invert': '夜间反色护眼',
  sepia: '羊皮纸护眼',
  'high-contrast': '高对比度',
};

/** 旋转循环：0 → 90 → 180 → 270 → 0 */
const ROTATION_CYCLE: readonly number[] = [0, 90, 180, 270];

/* -------------------------------------------------------------------------- */
/* 阅读视图 4 模式                                                              */
/* -------------------------------------------------------------------------- */

/** 顺序即工具栏循环顺序：逐段排版 → 双语对照 → 页内译文 → 单页阅读 → 回到起点。 */
const VIEW_MODE_ORDER: readonly ReaderViewMode[] = [
  'bilingual-interleaved',
  'bilingual-side',
  'bilingual-overlay',
  'single',
];

const VIEW_MODE_LABEL: Record<ReaderViewMode, string> = {
  'bilingual-interleaved': '逐段排版',
  'bilingual-side': '双语对照',
  'bilingual-overlay': '页内译文',
  single: '单页阅读',
};

const VIEW_MODE_HINT: Record<ReaderViewMode, string> = {
  'bilingual-interleaved':
    '逐段排版：原文段落按标题 / 列表 / 公式 / 脚注层级排布，译文紧贴每段原文正下方，单栏与双栏 PDF 都能逐段对照',
  'bilingual-side': '双语对照：PDF 原图 + 右侧严谨翻译栏并排阅读',
  'bilingual-overlay': '页内译文：保留 PDF 原图，译文锚定在画布中各段之下',
  single: '单页阅读：只看原文画布，不叠加任何译文',
};

/** 循环到下一个视图模式（永不返回 undefined）。 */
function nextViewMode(mode: ReaderViewMode): ReaderViewMode {
  const index = VIEW_MODE_ORDER.indexOf(mode);
  const next = VIEW_MODE_ORDER[(index + 1) % VIEW_MODE_ORDER.length];
  return next ?? VIEW_MODE_ORDER[0] ?? 'bilingual-side';
}

/** 视图模式 → 工具栏图标。 */
function ViewModeIcon({ mode }: { mode: ReaderViewMode }): ReactElement {
  if (mode === 'bilingual-interleaved') {
    return <Rows3 className="h-3.5 w-3.5 text-indigo-300" />;
  }
  if (mode === 'bilingual-overlay') {
    return <Layers className="h-3.5 w-3.5 text-emerald-400" />;
  }
  if (mode === 'bilingual-side') {
    return <Columns2 className="h-3.5 w-3.5 text-indigo-400" />;
  }
  return <BookOpen className="h-3.5 w-3.5 text-slate-300" />;
}

/** 全文检索输入防抖，避免逐字符重建整篇索引。 */
const SEARCH_DEBOUNCE_MS = 220;

/** 阅读统计心跳间隔（秒）：每 10 秒累计一次阅读时长。 */
const READING_TICK_SECONDS = 10;

/** 朗读默认倍速。 */
const TTS_DEFAULT_RATE = 1.0;

/** A/B 对比的两套路线：严谨直译 vs 学术流畅变体。 */
const STRICT_COMPARE_OVERRIDES: Pick<TranslationConfig, 'temperature' | 'strictMode'> = {
  temperature: 0.1,
  strictMode: true,
};

const FLUENT_COMPARE_OVERRIDES: Pick<TranslationConfig, 'temperature' | 'strictMode'> = {
  temperature: 0.35,
  strictMode: false,
};

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function makeId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

/* -------------------------------------------------------------------------- */
/* 自动滚屏                                                                    */
/* -------------------------------------------------------------------------- */

/** 三档滚屏速度：1x / 2x / 3x。 */
type AutoScrollSpeed = 1 | 2 | 3;

/** 各档位对应的每秒滚动像素（约 22 / 42 / 72 px/s），换算成 px/ms 后按帧累加。 */
const AUTO_SCROLL_PX_PER_SEC: Record<AutoScrollSpeed, number> = {
  1: 22,
  2: 42,
  3: 72,
};

/** 点击速度胶囊时的循环顺序。 */
const AUTO_SCROLL_SPEED_CYCLE: readonly AutoScrollSpeed[] = [1, 2, 3];

/** 单帧最多累计的时长：标签页休眠回来时不会一次性跳跃几屏。 */
const AUTO_SCROLL_MAX_FRAME_MS = 64;

/* -------------------------------------------------------------------------- */
/* 同步包 / 备份解析                                                            */
/* -------------------------------------------------------------------------- */

/** 统一把未知异常转成人类可读文案，避免 `String(undefined)` 之类的噪声。 */
function describeError(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error.trim().length > 0) return error;
  return '未知错误';
}

/** `YYYYMMDD`（本地时区），用于备份 / 导出文件名。 */
function formatBackupStamp(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}${month}${day}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 宽松取数组：非数组一律当空集合，避免脏数据炸掉整次导入。 */
function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

const BUNDLE_ARRAY_KEYS = [
  'annotations',
  'glossary',
  'bookmarks',
  'readingStats',
  'inkStrokes',
  'imageClips',
  'vocabCards',
] as const;

/**
 * 把导入的 JSON 收敛成同步包。
 *
 * 只做结构层面的校验（schemaVersion 或任一数据数组存在），具体字段的合法性交给
 * 下游各存储服务自身的规范化逻辑——它们已经处理了缺字段 / 越界值。
 */
function parseSyncBundle(raw: unknown): VeritasSyncBundle | null {
  if (!isRecord(raw)) return null;

  const looksLikeBundle =
    raw['schemaVersion'] === 1 || BUNDLE_ARRAY_KEYS.some((key) => Array.isArray(raw[key]));
  if (!looksLikeBundle) return null;

  return {
    schemaVersion: 1,
    exportedAt: asNumber(raw['exportedAt'], Date.now()),
    deviceName: typeof raw['deviceName'] === 'string' ? raw['deviceName'] : 'imported-backup',
    annotations: asArray<PdfAnnotation>(raw['annotations']),
    glossary: asArray<GlossaryEntry>(raw['glossary']),
    bookmarks: asArray<PdfBookmark>(raw['bookmarks']),
    readingStats: asArray<ReadingStats>(raw['readingStats']),
    inkStrokes: asArray<InkStroke>(raw['inkStrokes']),
    imageClips: asArray<PdfImageClip>(raw['imageClips']),
    vocabCards: asArray<VocabCard>(raw['vocabCards']),
  };
}

export default function App(): ReactElement {
  /* Settings & platform */
  const [settings, setSettings] = useState<AppSettings>(() => loadSettings());
  const [platform, setPlatform] = useState<PlatformInfoSnapshot | null>(null);
  const [isMobile, setIsMobile] = useState<boolean>(() => isMobileViewport());
  const [showSettings, setShowSettings] = useState(false);

  /**
   * 19 项功能开关的唯一解析入口：设置里缺字段 / 旧版本持久化数据一律补满配，
   * 之后所有工具栏、面板、快捷键都只看这一个 `features`。
   */
  const features = useMemo(() => resolveFeatureFlags(settings.features), [settings.features]);

  /**
   * 云同步配置：设置里没写入的字段一律用服务端默认值补齐，
   * 这样旧版本持久化数据（无 `sync` 字段）也能直接进同步流程。
   */
  const syncConfig = useMemo<SyncConfig>(
    () => ({ ...DEFAULT_SYNC_CONFIG, ...(settings.sync ?? {}) }),
    [settings.sync],
  );

  /** 端点是否已配置：决定工具栏按钮是「直接同步」还是「先打开设置」。 */
  const syncEndpointReady = syncConfig.endpoint.trim().length > 0;

  /* Layout state */
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [rightPanelOpen, setRightPanelOpen] = useState(true);
  const [sidebarTab, setSidebarTab] = useState<SidebarTab>('library');
  const [rightTab, setRightTab] = useState<RightPanelTab>('paragraph');
  const [mobileSheet, setMobileSheet] = useState<MobileSheet>('none');
  const [viewMode, setViewMode] = useState<ReaderViewMode>('bilingual-side');
  /** 专注 / 禅模式：两侧栏同时收起，只留画布。 */
  const [zenMode, setZenMode] = useState(false);

  /* Document & PDF state */
  const [documents, setDocuments] = useState<PdfDocumentMeta[]>([]);
  const [activeDoc, setActiveDoc] = useState<PdfDocumentMeta | null>(null);
  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [outline, setOutline] = useState<OutlineItem[]>([]);
  const [currentPage, setCurrentPage] = useState(1);
  const [pageInput, setPageInput] = useState('1');
  const [scale, setScale] = useState<number>(() => loadSettings().defaultScale || 1.2);
  const [rotation, setRotation] = useState(0);
  const [loadingPdf, setLoadingPdf] = useState(false);
  const [statusToast, setStatusToast] = useState<string | null>(null);

  /* Paragraphs, annotations, glossary */
  const [paragraphsByPage, setParagraphsByPage] = useState<Map<number, ExtractedParagraph[]>>(
    () => new Map(),
  );
  const [selectedParagraphId, setSelectedParagraphId] = useState<string | null>(null);
  const [annotations, setAnnotations] = useState<PdfAnnotation[]>([]);
  const [selectedAnnotationId, setSelectedAnnotationId] = useState<string | null>(null);
  const [glossaryEntries, setGlossaryEntries] = useState<GlossaryEntry[]>([]);
  const [effectiveGlossary, setEffectiveGlossary] = useState<GlossaryEntry[]>([]);

  /* Reader tools & text selection */
  const [activeTool, setActiveTool] = useState<ReaderTool>('select');
  const [activeColor, setActiveColor] = useState<AnnotationColor>(
    () => loadSettings().defaultAnnotationColor,
  );
  const [selection, setSelection] = useState<TextSelectionInfo | null>(null);

  /* 手写墨迹 / 截图剪藏 / 阅读标尺（均为文档级本地数据） */
  const [inkStrokes, setInkStrokes] = useState<InkStroke[]>([]);
  const [imageClips, setImageClips] = useState<PdfImageClip[]>([]);
  const [readingRulerActive, setReadingRulerActive] = useState(false);

  /* 生词本（`features.vocabularyBook`） */
  const [vocabCards, setVocabCards] = useState<VocabCard[]>([]);

  /* 云同步（`features.cloudSync`） */
  const [isSyncing, setIsSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState<string | null>(null);

  /* 自动滚屏（`features.autoScroll`） */
  const [autoScrollActive, setAutoScrollActive] = useState(false);
  const [autoScrollSpeed, setAutoScrollSpeed] = useState<AutoScrollSpeed>(1);

  /* ---------------------------------------------------------------------- */
  /* StarNote 签名笔记栈（全部按文档持久化，见 `starnoteService`）              */
  /* ---------------------------------------------------------------------- */

  /** 多图层笔记栈（`features.noteLayers`） */
  const [noteLayers, setNoteLayers] = useState<NoteLayer[]>([]);
  const [activeLayerId, setActiveLayerId] = useState('');
  /** PDF 页边留白扩页（`features.pdfMarginExpand`） */
  const [marginConfig, setMarginConfig] = useState<PdfMarginConfig>(DEFAULT_MARGIN_CONFIG);
  /** 笔盒（全局共享，非按文档） */
  const [penPresets, setPenPresets] = useState<PenPreset[]>([]);
  const [activePenId, setActivePenId] = useState('');
  const [activePenWidth, setActivePenWidth] = useState<number>(INK_DEFAULT_WIDTH);
  /** 背书胶带（`features.studyTape`） */
  const [studyTapes, setStudyTapes] = useState<StudyTape[]>([]);
  const [activeTapeStyle, setActiveTapeStyle] =
    useState<StudyTapeStyle>(STARNOTE_DEFAULT_TAPE_STYLE);
  /** 几何图形 / 文本框 / 贴纸（`features.lassoAndShapes` / `features.stickers`） */
  const [canvasShapes, setCanvasShapes] = useState<CanvasShape[]>([]);
  const [activeShapeKind, setActiveShapeKind] = useState<ShapeKind>(STARNOTE_DEFAULT_SHAPE_KIND);
  const [canvasTextBoxes, setCanvasTextBoxes] = useState<CanvasTextBox[]>([]);
  const [canvasStickers, setCanvasStickers] = useState<CanvasSticker[]>([]);
  const [activeSticker, setActiveSticker] = useState<AcademicSticker>(STARNOTE_DEFAULT_STICKER);
  /** 课堂录音（`features.audioNotes`） */
  const [audioMemos, setAudioMemos] = useState<AudioMemo[]>([]);
  /** 激光笔淡出时长（`features.laserPointer`） */
  const [laserDurationMs] = useState<number>(STARNOTE_LASER_DURATION_MS);
  /** 浮层开关：图层 / 留白弹层与录音抽屉 */
  const [showLayersMargin, setShowLayersMargin] = useState(false);
  const [showAudioDrawer, setShowAudioDrawer] = useState(false);

  /* ---------------------------------------------------------------------- */
  /* 功能开关派生视图 & 关闭后的自动回退                                        */
  /* ---------------------------------------------------------------------- */

  /** 侧栏 Tab 在当前开关组合下是否可见（`annotations` 页由标注或截图剪藏撑起）。 */
  const isSidebarTabEnabled = useCallback(
    (tab: SidebarTab): boolean => {
      if (tab === 'annotations') return features.annotations || features.screenshotClip;
      const key = SIDEBAR_TAB_FEATURE[tab];
      return key === null ? true : features[key];
    },
    [features],
  );

  /** 已启用的右侧面板 Tab（顺序即默认回退顺序）。 */
  const enabledRightTabs = useMemo<RightPanelTab[]>(
    () => RIGHT_TAB_ORDER.filter((tab) => features[RIGHT_TAB_FEATURE[tab]]),
    [features],
  );

  const rightPanelAvailable = enabledRightTabs.length > 0;

  const isToolEnabled = useCallback(
    (tool: ReaderTool): boolean => {
      const key = TOOL_FEATURE[tool];
      return key === null ? true : features[key];
    },
    [features],
  );

  /* 侧栏：当前 Tab 被关掉 → 退回书库（阅读器骨架恒可见） */
  useEffect(() => {
    if (!isSidebarTabEnabled(sidebarTab)) setSidebarTab('library');
  }, [sidebarTab, isSidebarTabEnabled]);

  /* 右栏：当前 Tab 被关掉 → 落到第一个可用 Tab；一个都不剩就整块收起 */
  useEffect(() => {
    if (!rightPanelAvailable) {
      setRightPanelOpen(false);
      setMobileSheet((sheet) => (sheet === 'translation' ? 'none' : sheet));
      return;
    }
    if (!features[RIGHT_TAB_FEATURE[rightTab]]) {
      const first = enabledRightTabs[0];
      if (first) setRightTab(first);
    }
  }, [rightPanelAvailable, enabledRightTabs, rightTab, features]);

  /* 画布工具：ink / clip / 标注工具被关掉时回到选择工具 */
  useEffect(() => {
    if (!isToolEnabled(activeTool)) setActiveTool('select');
  }, [activeTool, isToolEnabled]);

  /* 生词本：开关打开时从本地存储水合；关掉时清空内存副本（存储本身不动）。 */
  useEffect(() => {
    setVocabCards(features.vocabularyBook ? listVocabCards() : []);
  }, [features.vocabularyBook]);

  /* 自动滚屏：功能被关掉时立刻停住，避免开关关掉后画布还在偷偷滚。 */
  useEffect(() => {
    if (!features.autoScroll) setAutoScrollActive(false);
  }, [features.autoScroll]);

  /* StarNote 浮层：对应能力被关掉时立刻收起，避免留下一个空弹层。 */
  useEffect(() => {
    if (!features.noteLayers && !features.pdfMarginExpand) setShowLayersMargin(false);
  }, [features.noteLayers, features.pdfMarginExpand]);

  useEffect(() => {
    if (!features.audioNotes) setShowAudioDrawer(false);
  }, [features.audioNotes]);

  /** 至少一个 StarNote 能力开启 → 在顶栏下面常驻工具栏（专注 / 禅模式让位给画布）。 */
  const starNoteToolbarVisible = useMemo(
    () => STARNOTE_FEATURE_KEYS.some((key) => features[key]) && !zenMode,
    [features, zenMode],
  );

  /** 打开侧栏并切到指定页（桌面推侧栏，移动端拉开抽屉）。 */
  const openSidebarOn = useCallback(
    (tab: SidebarTab) => {
      setSidebarTab(isSidebarTabEnabled(tab) ? tab : 'library');
      if (isMobile) setMobileSheet('sidebar');
      else setSidebarOpen(true);
    },
    [isMobile, isSidebarTabEnabled],
  );

  /**
   * 打开右侧翻译面板并切到指定页。
   * 目标页被开关关掉时落到第一个可用页；一页都没有就保持面板关闭。
   */
  const openRightPanelOn = useCallback(
    (tab: RightPanelTab) => {
      const target = features[RIGHT_TAB_FEATURE[tab]] ? tab : enabledRightTabs[0];
      if (!target) return;
      setRightTab(target);
      if (isMobile) setMobileSheet('translation');
      else setRightPanelOpen(true);
    },
    [features, enabledRightTabs, isMobile],
  );

  /* Translations */
  const [translations, setTranslations] = useState<Map<string, ParagraphTranslationResult>>(
    () => new Map(),
  );
  const [translatingIds, setTranslatingIds] = useState<Set<string>>(() => new Set());
  const [fullDocProgress, setFullDocProgress] =
    useState<FullDocTranslationProgress>(INITIAL_FULLDOC_PROGRESS);

  /* AI 速读 / 问答 / A-B 对比 */
  const [digest, setDigest] = useState<PaperDigest | null>(null);
  const [qaMessages, setQaMessages] = useState<DocumentQAMessage[]>([]);
  const [comparisons, setComparisons] = useState<Map<string, DualTranslationComparison>>(
    () => new Map(),
  );
  const [comparingIds, setComparingIds] = useState<Set<string>>(() => new Set());

  /* 全文检索 */
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchCaseSensitive, setSearchCaseSensitive] = useState(false);
  const [searchMatches, setSearchMatches] = useState<SearchMatch[]>([]);
  const [activeMatchIndex, setActiveMatchIndex] = useState(0);
  const [indexingSearch, setIndexingSearch] = useState(false);

  /* 书签 & 阅读统计 */
  const [bookmarks, setBookmarks] = useState<PdfBookmark[]>([]);
  const [readingStats, setReadingStats] = useState<ReadingStats | null>(null);

  /* 页面版式（桌面双页对开） */
  const [pageLayoutMode, setPageLayoutMode] = useState<PageLayoutMode>('single-page');

  /* 双语朗读（TTS） */
  const [showTtsBar, setShowTtsBar] = useState(false);
  const [ttsMode, setTtsMode] = useState<TtsMode>('bilingual');
  const [ttsRate, setTtsRate] = useState<number>(TTS_DEFAULT_RATE);
  const [ttsPlaying, setTtsPlaying] = useState(false);
  const [ttsPaused, setTtsPaused] = useState(false);
  const [ttsIndex, setTtsIndex] = useState(-1);
  const [ttsQueue, setTtsQueue] = useState<TtsQueueItem[]>([]);

  /* 快捷键速查弹层 */
  const [showShortcuts, setShowShortcuts] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const fullDocRef = useRef<FullDocTranslator | null>(null);
  const pdfDocRef = useRef<PDFDocumentProxy | null>(null);
  const canvasHostRef = useRef<HTMLElement | null>(null);
  /** `<main>` 滚动容器：自动滚屏按帧改写它的 `scrollTop`。 */
  const readerScrollRef = useRef<HTMLElement | null>(null);
  const lastSearchSignatureRef = useRef('');
  /** 朗读引擎：整页共用一个受控实例，按需惰性构造。 */
  const ttsRef = useRef<TtsController | null>(null);

  /** `<main>` 同时被两处引用：适应宽度量宽度、自动滚屏控制滚动。 */
  const attachReaderScroll = useCallback((node: HTMLElement | null) => {
    canvasHostRef.current = node;
    readerScrollRef.current = node;
  }, []);

  const showToast = useCallback((msg: string) => {
    setStatusToast(msg);
    window.setTimeout(() => {
      setStatusToast((curr) => (curr === msg ? null : curr));
    }, 3200);
  }, []);

  /* ---------------------------------------------------------------------- */
  /* 书签 & 阅读统计                                                          */
  /* ---------------------------------------------------------------------- */

  const activeDocId = activeDoc?.id ?? null;

  /** 当前页是否已打书签（工具栏图标据此填充琥珀色）。 */
  const currentPageBookmarked = useMemo(
    () => bookmarks.some((bookmark) => bookmark.pageNumber === currentPage),
    [bookmarks, currentPage],
  );

  /* 换文档：重新水合该书签与阅读统计 */
  useEffect(() => {
    if (!activeDocId) {
      setBookmarks([]);
      setReadingStats(null);
      return;
    }
    setBookmarks(listBookmarks(activeDocId));
    setReadingStats(loadReadingStats(activeDocId));
  }, [activeDocId]);

  /* ---------------------------------------------------------------------- */
  /* 手写墨迹 & 图像摘录                                                      */
  /* ---------------------------------------------------------------------- */

  /* 换文档：重新水合该书的手写笔迹与截图摘录 */
  useEffect(() => {
    if (!activeDocId) {
      setInkStrokes([]);
      setImageClips([]);
      return;
    }
    setInkStrokes(listInkStrokes(activeDocId));
    setImageClips(listImageClips(activeDocId));
  }, [activeDocId]);

  /* ---------------------------------------------------------------------- */
  /* StarNote：按文档水合                                                     */
  /* ---------------------------------------------------------------------- */

  /* 换文档：重新水合该书的图层 / 留白 / 笔盒 / 胶带 / 图形 / 文本框 / 贴纸 / 录音 */
  useEffect(() => {
    if (!activeDocId) {
      setNoteLayers([]);
      setActiveLayerId('');
      setMarginConfig({ ...DEFAULT_MARGIN_CONFIG });
      setStudyTapes([]);
      setCanvasShapes([]);
      setCanvasTextBoxes([]);
      setCanvasStickers([]);
      setAudioMemos([]);
      setShowLayersMargin(false);
      setShowAudioDrawer(false);
      return;
    }

    const layers = listNoteLayers(activeDocId);
    setNoteLayers(layers);
    setActiveLayerId((current) =>
      layers.some((layer) => layer.id === current) ? current : (layers[0]?.id ?? ''),
    );

    setMarginConfig(loadMarginConfig(activeDocId));

    /* 笔盒是全局的：默认选中第一支笔，并把笔宽对齐到该笔的出厂值 */
    const pens = listPenPresets();
    setPenPresets(pens);
    const firstPen = pens[0];
    setActivePenId(firstPen?.id ?? '');
    setActivePenWidth(firstPen?.width ?? INK_DEFAULT_WIDTH);

    setStudyTapes(listStudyTapes(activeDocId));
    setCanvasShapes(listCanvasShapes(activeDocId));
    setCanvasTextBoxes(listCanvasTextBoxes(activeDocId));
    setCanvasStickers(listCanvasStickers(activeDocId));
    setAudioMemos(listAudioMemos(activeDocId));
  }, [activeDocId]);

  /* 当前笔：笔宽单独可调，其余属性跟随选中预设 */
  const activePen = useMemo<PenPreset | null>(
    () => penPresets.find((pen) => pen.id === activePenId) ?? penPresets[0] ?? null,
    [penPresets, activePenId],
  );
  const activeBrush = activePen?.brush ?? 'ballpoint';
  const activePenColor = activePen?.color ?? '#1e293b';
  const activePenOpacity = activePen?.opacity ?? 1;

  const activeLayerName = useMemo(
    () => noteLayers.find((layer) => layer.id === activeLayerId)?.name ?? '',
    [noteLayers, activeLayerId],
  );

  /** 当前图层 id：新元素（胶带 / 图形 / 文本框 / 贴纸）一律落到这一层。 */
  const currentLayerId = activeLayerId || noteLayers[0]?.id || 'layer-main';

  const handleSelectPen = useCallback(
    (penId: string) => {
      setActivePenId(penId);
      const pen = penPresets.find((entry) => entry.id === penId);
      if (pen) setActivePenWidth(pen.width);
    },
    [penPresets],
  );

  /* ---------------------------- 图层 ---------------------------- */

  const handleSelectLayer = useCallback((layerId: string) => setActiveLayerId(layerId), []);

  const handleAddLayer = useCallback(
    (name: string) => {
      if (!activeDocId) return;
      const previousIds = new Set(noteLayers.map((layer) => layer.id));
      const next = addNoteLayer(activeDocId, name);
      setNoteLayers(next);
      const created = next.find((layer) => !previousIds.has(layer.id));
      if (created) setActiveLayerId(created.id);
    },
    [activeDocId, noteLayers],
  );

  const handleToggleLayerVisibility = useCallback(
    (layerId: string) => {
      if (!activeDocId) return;
      setNoteLayers(toggleLayerVisibility(activeDocId, layerId));
    },
    [activeDocId],
  );

  const handleToggleLayerLock = useCallback(
    (layerId: string) => {
      if (!activeDocId) return;
      setNoteLayers(toggleLayerLock(activeDocId, layerId));
    },
    [activeDocId],
  );

  const handleDeleteLayer = useCallback(
    (layerId: string) => {
      if (!activeDocId) return;
      const next = deleteNoteLayer(activeDocId, layerId);
      setNoteLayers(next);
      setActiveLayerId((current) =>
        next.some((layer) => layer.id === current) ? current : (next[0]?.id ?? ''),
      );
    },
    [activeDocId],
  );

  /* ------------------------- 留白扩页 -------------------------- */

  const handleChangeMarginConfig = useCallback(
    (config: PdfMarginConfig) => {
      if (!activeDocId) {
        setMarginConfig(config);
        return;
      }
      setMarginConfig(saveMarginConfig(activeDocId, config));
    },
    [activeDocId],
  );

  /* --------------------------- 胶带 ---------------------------- */

  const handleAddStudyTape = useCallback(
    (rect: NormalizedRect, pageNumber: number) => {
      if (!activeDocId) return;
      const next = saveStudyTape({
        id: makeId('tape'),
        docId: activeDocId,
        pageNumber,
        layerId: currentLayerId,
        rect,
        style: activeTapeStyle,
        revealed: false,
        createdAt: Date.now(),
      });
      if (next.length === 0) {
        showToast('胶带保存失败：矩形为空');
        return;
      }
      setStudyTapes(next);
    },
    [activeDocId, currentLayerId, activeTapeStyle, showToast],
  );

  const handleToggleStudyTape = useCallback(
    (tapeId: string) => {
      if (!activeDocId) return;
      setStudyTapes(toggleStudyTapeReveal(activeDocId, tapeId));
    },
    [activeDocId],
  );

  const handleDeleteStudyTape = useCallback(
    (tapeId: string) => {
      if (!activeDocId) return;
      setStudyTapes(deleteStudyTape(activeDocId, tapeId));
    },
    [activeDocId],
  );

  /* ------------------------ 图形 / 文本框 ------------------------ */

  const handleAddShape = useCallback(
    (rect: NormalizedRect, kind: ShapeKind, pageNumber: number) => {
      if (!activeDocId) return;
      const next = saveCanvasShape({
        id: makeId('shape'),
        docId: activeDocId,
        pageNumber,
        layerId: currentLayerId,
        kind,
        rect,
        color: activePenColor,
        width: Math.max(1, Math.min(8, activePenWidth)),
        createdAt: Date.now(),
      });
      if (next.length === 0) {
        showToast('图形保存失败：矩形为空');
        return;
      }
      setCanvasShapes(next);
    },
    [activeDocId, currentLayerId, activePenColor, activePenWidth, showToast],
  );

  const handleDeleteShape = useCallback(
    (shapeId: string) => {
      if (!activeDocId) return;
      setCanvasShapes(deleteCanvasShape(activeDocId, shapeId));
    },
    [activeDocId],
  );

  /** 套索搬移 / 改色：逐条写回（`saveCanvasShape` 按 id 覆盖），再把全量列表回灌状态。 */
  const handleBatchUpdateShapes = useCallback(
    (updates: CanvasShape[]) => {
      if (!activeDocId || updates.length === 0) return;
      let next: CanvasShape[] = [];
      for (const shape of updates) next = saveCanvasShape(shape);
      if (next.length > 0) setCanvasShapes(next);
    },
    [activeDocId],
  );

  /** 套索搬移后把形状按位移量落盘（供未来「拖动整块」入口复用）。 */
  const handleMoveShape = useCallback(
    (shapeId: string, dx: number, dy: number) => {
      if (!activeDocId) return;
      setCanvasShapes(moveCanvasShape(activeDocId, shapeId, dx, dy));
    },
    [activeDocId],
  );

  const handleAddTextBox = useCallback(
    (x: number, y: number, pageNumber: number) => {
      if (!activeDocId) return;
      const now = Date.now();
      const next = saveCanvasTextBox({
        id: makeId('box'),
        docId: activeDocId,
        pageNumber,
        layerId: currentLayerId,
        x,
        y,
        width: 0.32,
        text: '',
        color: activePenColor,
        fontSize: 14,
        createdAt: now,
        updatedAt: now,
      });
      if (next.length === 0) {
        showToast('文本框创建失败');
        return;
      }
      setCanvasTextBoxes(next);
    },
    [activeDocId, currentLayerId, activePenColor, showToast],
  );

  const handleUpdateTextBox = useCallback(
    (id: string, patch: Partial<CanvasTextBox>) => {
      if (!activeDocId) return;
      setCanvasTextBoxes(updateCanvasTextBox(activeDocId, id, patch));
    },
    [activeDocId],
  );

  const handleDeleteTextBox = useCallback(
    (id: string) => {
      if (!activeDocId) return;
      setCanvasTextBoxes(deleteCanvasTextBox(activeDocId, id));
    },
    [activeDocId],
  );

  /* --------------------------- 贴纸 ---------------------------- */

  const handleAddSticker = useCallback(
    (x: number, y: number, pageNumber: number) => {
      if (!activeDocId) return;
      const next = saveCanvasSticker({
        id: makeId('sticker'),
        docId: activeDocId,
        pageNumber,
        layerId: currentLayerId,
        x,
        y,
        stickerId: activeSticker.id,
        emoji: activeSticker.emoji,
        label: activeSticker.label,
        scale: 1,
        createdAt: Date.now(),
      });
      if (next.length === 0) {
        showToast('贴纸保存失败');
        return;
      }
      setCanvasStickers(next);
    },
    [activeDocId, currentLayerId, activeSticker, showToast],
  );

  const handleMoveSticker = useCallback(
    (id: string, x: number, y: number) => {
      if (!activeDocId) return;
      setCanvasStickers(moveCanvasSticker(activeDocId, id, x, y));
    },
    [activeDocId],
  );

  const handleDeleteSticker = useCallback(
    (id: string) => {
      if (!activeDocId) return;
      setCanvasStickers(deleteCanvasSticker(activeDocId, id));
    },
    [activeDocId],
  );

  /* ------------------------- 语音笔记 -------------------------- */

  const handleSaveAudioMemo = useCallback(
    (memo: AudioMemo) => {
      if (!activeDocId) return;
      const next = saveAudioMemo(memo);
      if (next.length === 0) {
        showToast('录音保存失败');
        return;
      }
      setAudioMemos(next);
    },
    [activeDocId, showToast],
  );

  const handleDeleteAudioMemo = useCallback(
    (memoId: string) => {
      if (!activeDocId) return;
      setAudioMemos(deleteAudioMemo(activeDocId, memoId));
    },
    [activeDocId],
  );

  /* ---------------------- 墨迹：擦除 / 批量 ---------------------- */

  /**
   * `inkClipService` 只导出「按页清空」与「按 id 保存单笔」，
   * 因此整表替换 = 先清掉该页，再按顺序重放存活笔迹。
   */
  const replacePageInkStrokes = useCallback(
    (docId: string, pageNumber: number, pageStrokes: InkStroke[]): InkStroke[] => {
      let next = clearPageInkStrokes(docId, pageNumber);
      for (const stroke of pageStrokes) next = saveInkStroke(stroke);
      return next;
    },
    [],
  );

  /** 笔擦：按 id 删掉单笔并落盘（保留同页其他笔迹）。 */
  const handleDeleteInkStroke = useCallback(
    (strokeId: string) => {
      if (!activeDocId) return;
      const target = inkStrokes.find((stroke) => stroke.id === strokeId);
      if (!target) return;
      const survivors = inkStrokes.filter(
        (stroke) => stroke.id !== strokeId && stroke.pageNumber === target.pageNumber,
      );
      setInkStrokes(replacePageInkStrokes(activeDocId, target.pageNumber, survivors));
    },
    [activeDocId, inkStrokes, replacePageInkStrokes],
  );

  /** 套索搬移 / 改色：把命中笔迹的新几何按页整表写回。 */
  const handleBatchUpdateInkStrokes = useCallback(
    (updates: InkStroke[]) => {
      if (!activeDocId || updates.length === 0) return;
      const pages = new Set(updates.map((stroke) => stroke.pageNumber));
      let next = inkStrokes;
      for (const page of pages) {
        const merged = next
          .filter((stroke) => stroke.pageNumber === page)
          .map((stroke) => updates.find((entry) => entry.id === stroke.id) ?? stroke);
        next = replacePageInkStrokes(activeDocId, page, merged);
      }
      setInkStrokes(next);
    },
    [activeDocId, inkStrokes, replacePageInkStrokes],
  );

  /** 画布只接收本页笔画；其他页的笔迹留在状态里等翻回去。 */
  const pageInkStrokes = useMemo(
    () => inkStrokes.filter((stroke) => stroke.pageNumber === currentPage),
    [inkStrokes, currentPage],
  );

  /** 画布提交一笔手写：补 id / 文档 / 页码后落盘，并把新的全量列表回灌状态。 */
  const handleAddInkStroke = useCallback(
    (draft: InkStrokeDraft, pageNumber: number) => {
      if (!activeDocId) {
        showToast('请先打开一份 PDF 再手写批注');
        return;
      }
      const next = saveInkStroke({
        id: makeId('ink'),
        docId: activeDocId,
        pageNumber,
        color: draft.color,
        width: Number.isFinite(draft.width) && draft.width > 0 ? draft.width : INK_DEFAULT_WIDTH,
        opacity: Number.isFinite(draft.opacity) ? draft.opacity : INK_DEFAULT_OPACITY,
        points: draft.points,
        /* 画笔种类与目标图层由 StarNote 工具栏决定；旧调用方不给时由画布自行兜底 */
        ...(draft.brush ? { brush: draft.brush } : {}),
        layerId: draft.layerId ?? currentLayerId,
        createdAt: Date.now(),
      });
      if (next.length === 0) {
        showToast('笔迹保存失败：点序列为空');
        return;
      }
      setInkStrokes(next);
    },
    [activeDocId, currentLayerId, showToast],
  );

  const handleUndoInkStroke = useCallback(() => {
    if (!activeDocId) return;
    const remaining = undoLastInkStroke(activeDocId, currentPage);
    setInkStrokes(remaining);
    showToast(
      remaining.some((stroke) => stroke.pageNumber === currentPage)
        ? '已撤销上一笔手写'
        : '本页手写已全部撤销',
    );
  }, [activeDocId, currentPage, showToast]);

  const handleClearPageInk = useCallback(() => {
    if (!activeDocId) return;
    if (!inkStrokes.some((stroke) => stroke.pageNumber === currentPage)) {
      showToast('本页没有手写笔迹');
      return;
    }
    setInkStrokes(clearPageInkStrokes(activeDocId, currentPage));
    showToast(`已清除第 ${currentPage} 页的手写笔迹`);
  }, [activeDocId, currentPage, inkStrokes, showToast]);

  /** 画布框选完成 → 落盘一条图像摘录。 */
  const handleCreateImageClip = useCallback(
    (rect: NormalizedRect, dataUrl: string, pageNumber: number) => {
      if (!activeDocId) {
        showToast('请先打开一份 PDF 再截图摘录');
        return;
      }
      const next = saveImageClip({
        id: makeId('clip'),
        docId: activeDocId,
        pageNumber,
        rect,
        dataUrl,
        caption: '',
        createdAt: Date.now(),
      });
      if (next.length === 0) {
        showToast('截图保存失败：图像数据不可用');
        return;
      }
      setImageClips(next);
      showToast(`已保存第 ${pageNumber} 页截图摘录（批注页可查看）`);
    },
    [activeDocId, showToast],
  );

  const handleUpdateClipCaption = useCallback(
    (clipId: string, caption: string) => {
      if (!activeDocId) return;
      setImageClips(updateImageClipCaption(activeDocId, clipId, caption));
    },
    [activeDocId],
  );

  const handleDeleteClip = useCallback(
    (clipId: string) => {
      if (!activeDocId) return;
      setImageClips(deleteImageClip(activeDocId, clipId));
      showToast('已删除图像摘录');
    },
    [activeDocId, showToast],
  );

  /* 阅读心跳：activeDoc + pdfDoc 就绪后每 10 秒累计一次时长（换页重启，保证页码最新） */
  useEffect(() => {
    if (!activeDocId || !pdfDoc) return;
    const timer = window.setInterval(() => {
      setReadingStats(recordReadingTick(activeDocId, currentPage, READING_TICK_SECONDS));
    }, READING_TICK_SECONDS * 1000);
    return () => window.clearInterval(timer);
  }, [activeDocId, pdfDoc, currentPage]);

  /** 添加 / 取消当前页书签（工具栏按钮与快捷键 B 共用）。 */
  const toggleBookmark = useCallback(() => {
    if (!activeDocId || !pdfDoc) {
      showToast('请先打开一份 PDF 再打书签');
      return;
    }
    const { bookmarks: next, added } = togglePageBookmark(activeDocId, currentPage);
    setBookmarks(next);
    showToast(added ? `已添加第 ${currentPage} 页书签` : `已取消第 ${currentPage} 页书签`);
  }, [activeDocId, pdfDoc, currentPage, showToast]);

  const handleRenameBookmark = useCallback(
    (bookmarkId: string, label: string) => {
      if (!activeDocId) return;
      setBookmarks(updateBookmarkLabel(activeDocId, bookmarkId, label));
    },
    [activeDocId],
  );

  const handleDeleteBookmark = useCallback(
    (bookmarkId: string) => {
      if (!activeDocId) return;
      setBookmarks(deleteBookmark(activeDocId, bookmarkId));
      showToast('已删除书签');
    },
    [activeDocId, showToast],
  );

  /* ---------------------------------------------------------------------- */
  /* 双语朗读（TTS）                                                          */
  /* ---------------------------------------------------------------------- */

  /** 惰性构造朗读引擎，避免每次渲染都 new 一个控制器。 */
  const getTtsController = useCallback((): TtsController => {
    if (!ttsRef.current) ttsRef.current = new TtsController();
    return ttsRef.current;
  }, []);

  const stopTts = useCallback(() => {
    ttsRef.current?.stop();
    setTtsPlaying(false);
    setTtsPaused(false);
    setTtsIndex(-1);
  }, []);


  /* Viewport & platform detection */
  useEffect(() => {
    void getPlatformInfo().then(setPlatform);
    const onResize = () => setIsMobile(isMobileViewport());
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  /* Persist settings */
  const handleSettingsChange = useCallback((next: AppSettings) => {
    setSettings(next);
    saveSettings(next);
    setActiveColor(next.defaultAnnotationColor);
  }, []);

  const handleClearCache = useCallback(async () => {
    await clearTranslationCache();
    showToast('已清空本地翻译缓存');
  }, [showToast]);

  /* PDF 画布护眼滤镜（与 settings.pdfCanvasFilter 双向同步） */
  const pdfCanvasFilter: PdfCanvasFilter = settings.pdfCanvasFilter ?? 'none';

  const handleCyclePdfCanvasFilter = useCallback(() => {
    const index = PDF_FILTER_CYCLE.indexOf(pdfCanvasFilter);
    const next =
      index === -1 ? PDF_FILTER_CYCLE[0] : PDF_FILTER_CYCLE[(index + 1) % PDF_FILTER_CYCLE.length];
    handleSettingsChange({ ...settings, pdfCanvasFilter: next });
    showToast(`画布滤镜：${PDF_FILTER_LABEL[next]}`);
  }, [pdfCanvasFilter, handleSettingsChange, settings, showToast]);

  /* 页面旋转 */
  const handleRotatePage = useCallback(() => {
    setRotation((prev) => {
      const index = ROTATION_CYCLE.indexOf(prev);
      return ROTATION_CYCLE[(index + 1) % ROTATION_CYCLE.length];
    });
  }, []);

  /* 适应宽度：容器可用像素 / A4 纵向 612pt，夹在 0.6 ~ 2.2 */
  const handleFitWidth = useCallback(() => {
    const host = canvasHostRef.current;
    const hostWidth = host ? host.clientWidth : 0;
    if (!Number.isFinite(hostWidth) || hostWidth <= 0) {
      showToast('暂时读不到画布宽度，稍后再试');
      return;
    }
    // 去掉 main 的左右内边距与滚动条余量
    const usable = hostWidth - 32;
    if (usable <= 0) {
      showToast('画布可用宽度过窄，无法适应宽度');
      return;
    }
    const next = clampNumber(usable / PAGE_WIDTH_PT, FIT_WIDTH_MIN, FIT_WIDTH_MAX);
    setScale(Number(next.toFixed(2)));
  }, [showToast]);

  /* 直输页码跳转 */
  useEffect(() => {
    setPageInput(String(currentPage));
  }, [currentPage]);

  const commitPageInput = useCallback(() => {
    if (!pdfDoc) {
      setPageInput(String(currentPage));
      return;
    }
    const parsed = Number.parseInt(pageInput, 10);
    if (!Number.isFinite(parsed)) {
      setPageInput(String(currentPage));
      return;
    }
    const target = clampNumber(Math.round(parsed), 1, pdfDoc.numPages);
    setCurrentPage(target);
    setPageInput(String(target));
  }, [pageInput, currentPage, pdfDoc]);

  const handlePageInputChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    // 只接受数字，避免用户把字母敲进页码框
    setPageInput(event.target.value.replace(/[^\d]/g, '').slice(0, 6));
  }, []);

  const handlePageInputKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        commitPageInput();
        event.currentTarget.blur();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setPageInput(String(currentPage));
        event.currentTarget.blur();
      }
    },
    [commitPageInput, currentPage],
  );

  /* 专注 / 禅模式 */
  const toggleZenMode = useCallback(() => {
    setZenMode((prev) => {
      const next = !prev;
      if (next) {
        setSidebarOpen(false);
        setRightPanelOpen(false);
        setMobileSheet('none');
      } else {
        setSidebarOpen(true);
        setRightPanelOpen(true);
      }
      return next;
    });
  }, []);

  /* Refresh glossary */
  const refreshGlossary = useCallback(async (docId: string | null) => {
    const all = await listGlossary();
    setGlossaryEntries(all);
    if (docId) {
      const eff = await getEffectiveGlossary(docId);
      setEffectiveGlossary(eff);
    } else {
      setEffectiveGlossary(all.filter((e) => e.docId === null));
    }
  }, []);

  /* Extract paragraphs for a single page on demand */
  const ensurePageParagraphs = useCallback(
    async (doc: PDFDocumentProxy, pageNum: number): Promise<ExtractedParagraph[]> => {
      const page = await doc.getPage(pageNum);
      const rawItems = await extractPageTextItems(page);
      const paras = reconstructParagraphs(rawItems, pageNum);
      setParagraphsByPage((prev) => {
        const next = new Map(prev);
        next.set(pageNum, paras);
        return next;
      });
      return paras;
    },
    [],
  );

  /* Open PDF bytes & register metadata */
  const openPdfFromMetaAndBytes = useCallback(
    async (meta: PdfDocumentMeta, bytes: Uint8Array) => {
      setLoadingPdf(true);
      setSelection(null);
      fullDocRef.current?.cancel();
      setFullDocProgress(INITIAL_FULLDOC_PROGRESS);
      setTranslations(new Map());
      setParagraphsByPage(new Map());
      setSelectedParagraphId(null);
      /* 换文档即清空「AI 速读 / 问答 / A-B 对比」，避免把上一篇文章的结论带过来 */
      setDigest(null);
      setQaMessages([]);
      setComparisons(new Map());
      setComparingIds(new Set());
      /* 检索结果属于旧文档，一并清掉 */
      setSearchMatches([]);
      setActiveMatchIndex(0);
      lastSearchSignatureRef.current = '';

      try {
        if (pdfDocRef.current) {
          void pdfDocRef.current.destroy();
        }
        const loaded = await loadPdfDocument(bytes);
        pdfDocRef.current = loaded;
        setPdfDoc(loaded);

        const updatedMeta: PdfDocumentMeta = {
          ...meta,
          pageCount: loaded.numPages,
          lastOpenedAt: Date.now(),
        };
        await updateDocumentMeta(updatedMeta);
        setActiveDoc(updatedMeta);
        setDocuments(await listDocuments());

        const startPage = Math.max(1, Math.min(updatedMeta.lastPage || 1, loaded.numPages));
        setCurrentPage(startPage);

        const [docOutline, docAnns] = await Promise.all([
          extractOutline(loaded),
          listAnnotations(updatedMeta.id),
        ]);
        setOutline(docOutline);
        setAnnotations(docAnns);
        await refreshGlossary(updatedMeta.id);
        await ensurePageParagraphs(loaded, startPage);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        showToast(`打开 PDF 失败：${message}`);
      } finally {
        setLoadingPdf(false);
      }
    },
    [ensurePageParagraphs, refreshGlossary, showToast],
  );

  /* Load built-in sample academic PDF */
  const handleLoadSample = useCallback(async () => {
    const bytes = createSampleAcademicPdf();
    const id = 'sample-rigorous-neural-translation';
    const meta: PdfDocumentMeta = {
      id,
      title: 'Rigorous Neural Document Translation with Formula Preservation',
      fileName: 'sample-academic-paper.pdf',
      fileSize: bytes.byteLength,
      pageCount: 2,
      lastPage: 1,
      addedAt: Date.now(),
      lastOpenedAt: Date.now(),
    };
    await saveDocument(meta, bytes);
    await openPdfFromMetaAndBytes(meta, bytes);
    showToast('已载入内置学术示例论文（支持批注与三级严谨翻译）');
  }, [openPdfFromMetaAndBytes, showToast]);

  /* ---------------------------------------------------------------------- */
  /* 云同步（WebDAV / FTP + 本地全量备份）                                     */
  /* ---------------------------------------------------------------------- */

  /** 本机标识：写进同步包，便于两端看清数据来源。 */
  const syncDeviceName = useMemo<string>(() => {
    if (platform) return `VeritasPDF · ${platform.runtime === 'tauri' ? 'Tauri' : 'Web'} · ${platform.os}`;
    return isMobile ? 'VeritasPDF · Mobile' : 'VeritasPDF · Desktop';
  }, [isMobile, platform]);

  /**
   * 汇总本地全部可同步数据为一个同步包。
   *
   * 批注 / 书签 / 阅读统计 / 墨迹 / 截图都是**文档级**存储，所以按书库里的每份文档
   * 逐项取；术语表与生词本是全局的，直接整体取。空统计（零秒、零页）不入包，
   * 避免每次同步都带上一堆占位记录。
   */
  const buildLocalSyncBundle = useCallback(async (): Promise<VeritasSyncBundle> => {
    const docs = await listDocuments();
    const perDoc = await Promise.all(
      docs.map(async (doc) => ({
        annotations: await listAnnotations(doc.id),
        bookmarks: listBookmarks(doc.id),
        stats: loadReadingStats(doc.id),
        inkStrokes: listInkStrokes(doc.id),
        imageClips: listImageClips(doc.id),
      })),
    );

    return {
      schemaVersion: 1,
      exportedAt: Date.now(),
      deviceName: syncDeviceName,
      annotations: perDoc.flatMap((entry) => entry.annotations),
      glossary: await listGlossary(),
      bookmarks: perDoc.flatMap((entry) => entry.bookmarks),
      readingStats: perDoc
        .map((entry) => entry.stats)
        .filter(
          (stats) =>
            stats.docId.length > 0 && (stats.totalSeconds > 0 || stats.visitedPages.length > 0),
        ),
      inkStrokes: perDoc.flatMap((entry) => entry.inkStrokes),
      imageClips: perDoc.flatMap((entry) => entry.imageClips),
      vocabCards: listVocabCards(),
    };
  }, [syncDeviceName]);

  /**
   * 把（已合并的）同步包写回本地各存储，并刷新 React 状态。
   *
   * 落库策略按存储能力分三种：
   *   1. 可 upsert 的（批注 / 术语 / 墨迹 / 截图 / 生词）→ 逐条写入；
   *   2. 书签只有「按页切换」入口 → 先判重（同 id 或同页）再补缺，不覆盖本地标签；
   *   3. 阅读统计没有覆盖写入口 → 用「补差额时长 + 补齐缺失已读页」逼近合并结果。
   */
  const applySyncBundle = useCallback(
    async (bundle: VeritasSyncBundle): Promise<void> => {
      for (const annotation of bundle.annotations) await saveAnnotation(annotation);
      for (const entry of bundle.glossary) await saveGlossaryEntry(entry);
      for (const stroke of bundle.inkStrokes) saveInkStroke(stroke);
      for (const clip of bundle.imageClips) saveImageClip(clip);
      replaceAllVocabCards(bundle.vocabCards);

      for (const bookmark of bundle.bookmarks) {
        const existing = listBookmarks(bookmark.docId);
        const known = existing.some(
          (item) => item.id === bookmark.id || item.pageNumber === bookmark.pageNumber,
        );
        if (!known) togglePageBookmark(bookmark.docId, bookmark.pageNumber, bookmark.label);
      }

      for (const stats of bundle.readingStats) {
        const local = loadReadingStats(stats.docId);
        for (const page of stats.visitedPages) {
          if (!local.visitedPages.includes(page)) recordReadingTick(stats.docId, page, 0);
        }
        const delta = Math.round(stats.totalSeconds - local.totalSeconds);
        if (delta > 0) {
          const anchor = stats.visitedPages[stats.visitedPages.length - 1] ?? 1;
          recordReadingTick(stats.docId, anchor, delta);
        }
      }

      /* 状态回灌：书库、术语、生词，以及当前文档的全部文档级数据 */
      setDocuments(await listDocuments());
      setVocabCards(listVocabCards());
      await refreshGlossary(activeDocId);

      if (activeDocId) {
        setAnnotations(await listAnnotations(activeDocId));
        setBookmarks(listBookmarks(activeDocId));
        setReadingStats(loadReadingStats(activeDocId));
        setInkStrokes(listInkStrokes(activeDocId));
        setImageClips(listImageClips(activeDocId));
      }
    },
    [activeDocId, refreshGlossary],
  );

  /**
   * 同步动作的统一外壳：未配置端点先引导到设置页，其余交给 `task` 返回结果文案。
   * 所有异常都转成中文提示，绝不让失败静默。
   */
  const runSyncAction = useCallback(
    async (label: string, task: () => Promise<string>): Promise<void> => {
      if (!syncEndpointReady) {
        const message = '请先在设置 → 云同步里填写 WebDAV 端点或 FTP 主机。';
        setSyncMessage(message);
        showToast(message);
        setShowSettings(true);
        return;
      }

      setIsSyncing(true);
      setSyncMessage(`${label}中…`);
      try {
        const summary = await task();
        setSyncMessage(summary);
        showToast(summary);
      } catch (error) {
        const message = `${label}失败：${describeError(error)}`;
        setSyncMessage(message);
        showToast(message);
      } finally {
        setIsSyncing(false);
      }
    },
    [showToast, syncEndpointReady],
  );

  /** 双向同步：拉取 → 无冲突合并 → 回写远端 → 应用合并结果到本地。 */
  const handleTwoWaySync = useCallback(async () => {
    await runSyncAction('双向同步', async () => {
      const local = await buildLocalSyncBundle();
      const result = await twoWaySync(syncConfig, local);
      await applySyncBundle(result.merged);
      return result.summary;
    });
  }, [applySyncBundle, buildLocalSyncBundle, runSyncAction, syncConfig]);

  /** 单向上传：只把本地现状推上去，不合并远端。 */
  const handlePushSync = useCallback(async () => {
    await runSyncAction('上传同步包', async () => {
      const local = await buildLocalSyncBundle();
      const result = await pushSyncBundle(syncConfig, local);
      if (!result.ok) throw new Error(result.message);
      return result.message || '已上传本地数据到远端。';
    });
  }, [buildLocalSyncBundle, runSyncAction, syncConfig]);

  /** 单向拉取：只把远端合并进本地，不回写远端。 */
  const handlePullSync = useCallback(async () => {
    await runSyncAction('拉取同步包', async () => {
      const local = await buildLocalSyncBundle();
      const remote = await pullSyncBundle(syncConfig);
      if (!remote) return '远端暂无同步包，本地数据保持不变。';

      const merged = mergeSyncBundles(local, remote);
      await applySyncBundle(merged);
      return `已合并远端数据（批注 ${merged.annotations.length}、术语 ${merged.glossary.length}、生词 ${merged.vocabCards.length}）。`;
    });
  }, [applySyncBundle, buildLocalSyncBundle, runSyncAction, syncConfig]);

  /** 下载远端某个 PDF → 进书库 → 立刻打开。 */
  const handleDownloadRemotePdf = useCallback(
    async (fileName: string) => {
      await runSyncAction('下载云端 PDF', async () => {
        const bytes = await downloadPdfFromRemote(syncConfig, fileName);
        if (bytes.byteLength === 0) throw new Error('远端返回的 PDF 内容为空。');

        const meta: PdfDocumentMeta = {
          id: makeId('doc'),
          title: fileName.replace(/\.pdf$/i, ''),
          fileName,
          fileSize: bytes.byteLength,
          pageCount: 1,
          lastPage: 1,
          addedAt: Date.now(),
          lastOpenedAt: Date.now(),
        };

        await saveDocument(meta, bytes);
        setDocuments(await listDocuments());
        await openPdfFromMetaAndBytes(meta, bytes);
        setShowSettings(false);
        return `已下载并打开：${fileName}`;
      });
    },
    [openPdfFromMetaAndBytes, runSyncAction, syncConfig],
  );

  /** 本地全量备份：与同步包同构，文件名带当天日期。 */
  const handleExportFullBackup = useCallback(async () => {
    try {
      const bundle = await buildLocalSyncBundle();
      const stamp = formatBackupStamp(new Date());
      downloadTextFile(
        `veritas-backup-${stamp}.json`,
        JSON.stringify(bundle, null, 2),
        'application/json;charset=utf-8',
      );
      const message = `已导出全量备份（批注 ${bundle.annotations.length}、术语 ${bundle.glossary.length}、生词 ${bundle.vocabCards.length}）。`;
      setSyncMessage(message);
      showToast(message);
    } catch (error) {
      const message = `导出备份失败：${describeError(error)}`;
      setSyncMessage(message);
      showToast(message);
    }
  }, [buildLocalSyncBundle, showToast]);

  /** 导入全量备份：解析 → 与本地无冲突合并 → 应用。 */
  const handleImportFullBackup = useCallback(
    async (json: string) => {
      setIsSyncing(true);
      setSyncMessage('正在导入备份…');
      try {
        const parsed: unknown = JSON.parse(json);
        const imported = parseSyncBundle(parsed);
        if (!imported) throw new Error('备份文件格式不正确：缺少 schemaVersion 或数据数组。');

        const local = await buildLocalSyncBundle();
        const merged = mergeSyncBundles(local, imported);
        await applySyncBundle(merged);

        const message = `已导入备份并合并（批注 ${merged.annotations.length}、术语 ${merged.glossary.length}、生词 ${merged.vocabCards.length}）。`;
        setSyncMessage(message);
        showToast(message);
      } catch (error) {
        const message = `导入备份失败：${describeError(error)}`;
        setSyncMessage(message);
        showToast(message);
      } finally {
        setIsSyncing(false);
      }
    },
    [applySyncBundle, buildLocalSyncBundle, showToast],
  );

  /** 工具栏「云同步」：端点已配置就双向同步，否则直接把人带到设置页。 */
  const handleToolbarCloudSync = useCallback(() => {
    if (!syncEndpointReady) {
      setShowSettings(true);
      showToast('请先在设置 → 云同步里配置 WebDAV / FTP 端点');
      return;
    }
    void handleTwoWaySync();
  }, [handleTwoWaySync, showToast, syncEndpointReady]);

  /* ---------------------------------------------------------------------- */
  /* 生词本                                                                    */
  /* ---------------------------------------------------------------------- */

  /** 选词浮层的「收藏」：把严谨释义连同原文语境一起存成生词卡。 */
  const handleAddVocabFromPopover = useCallback(
    (draft: {
      word: string;
      phonetic?: string;
      meaning: string;
      contextSentence: string;
      pageNumber: number;
    }) => {
      if (!features.vocabularyBook) {
        showToast('生词本功能已关闭，请在设置中开启');
        return;
      }

      const now = Date.now();
      const card: VocabCard = {
        id: makeId('vocab'),
        docId: activeDocId,
        word: draft.word.trim(),
        meaning: draft.meaning.trim(),
        contextSentence: draft.contextSentence.trim(),
        mastery: 'new',
        reviewCount: 0,
        createdAt: now,
        updatedAt: now,
      };
      if (draft.phonetic && draft.phonetic.trim().length > 0) card.phonetic = draft.phonetic.trim();
      if (Number.isFinite(draft.pageNumber) && draft.pageNumber >= 1) {
        card.pageNumber = Math.trunc(draft.pageNumber);
      }

      setVocabCards(saveVocabCard(card));
      showToast(`已加入生词本：${card.word}`);
    },
    [activeDocId, features.vocabularyBook, showToast],
  );

  const handleUpdateVocabMastery = useCallback((cardId: string, mastery: VocabMastery) => {
    setVocabCards(updateVocabMastery(cardId, mastery));
  }, []);

  const handleDeleteVocabCard = useCallback(
    (cardId: string) => {
      setVocabCards(deleteVocabCard(cardId));
      showToast('已从生词本删除');
    },
    [showToast],
  );

  /** 导出全部生词为 Anki 可直接导入的 CSV（UTF-8 BOM，中文不乱码）。 */
  const handleExportVocabAnkiCsv = useCallback(() => {
    const cards = listVocabCards();
    if (cards.length === 0) {
      showToast('生词本还是空的：选中单词点「收藏」即可入库');
      return;
    }
    downloadTextFile(
      `veritas-vocab-${formatBackupStamp(new Date())}.csv`,
      exportVocabToAnkiCsv(cards),
      'text/csv;charset=utf-8',
    );
    showToast(`已导出 ${cards.length} 张生词卡（Anki CSV · UTF-8 BOM）`);
  }, [showToast]);

  /* Bootstrap library on mount */
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const docs = await listDocuments();
      if (cancelled) return;
      if (docs.length > 0) {
        setDocuments(docs);
        const latest = [...docs].sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)[0];
        const bytes = await getDocumentBytes(latest.id);
        if (!cancelled && bytes) {
          await openPdfFromMetaAndBytes(latest, bytes);
          return;
        }
      }
      if (!cancelled) {
        await handleLoadSample();
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* Extract paragraphs when page changes */
  useEffect(() => {
    if (!pdfDoc || currentPage < 1 || currentPage > pdfDoc.numPages) return;
    if (!paragraphsByPage.has(currentPage)) {
      void ensurePageParagraphs(pdfDoc, currentPage);
    }
    if (activeDoc && activeDoc.lastPage !== currentPage) {
      const nextMeta = { ...activeDoc, lastPage: currentPage, lastOpenedAt: Date.now() };
      setActiveDoc(nextMeta);
      void updateDocumentMeta(nextMeta);
    }
  }, [pdfDoc, currentPage, paragraphsByPage, ensurePageParagraphs, activeDoc]);

  /* Paragraph & Full-Document Translation */
  const pageParagraphs = useMemo(
    () => paragraphsByPage.get(currentPage) ?? [],
    [paragraphsByPage, currentPage],
  );

  const allParagraphs = useMemo(() => {
    const pages = [...paragraphsByPage.keys()].sort((a, b) => a - b);
    return pages.flatMap((p) => paragraphsByPage.get(p) ?? []);
  }, [paragraphsByPage]);

  const pageAnnotations = useMemo(
    () => annotations.filter((a) => a.pageNumber === currentPage),
    [annotations, currentPage],
  );

  /* ---------------------------------------------------------------------- */
  /* 双页对开（桌面）                                                         */
  /* ---------------------------------------------------------------------- */

  /** 仅桌面可用：移动端屏幕不足以并排两页。 */
  const spreadActive = !isMobile && pageLayoutMode === 'two-page-spread' && pdfDoc !== null;

  /** 右半页页码：最后一页没有对开页时为 null。 */
  const nextSpreadPage = useMemo<number | null>(() => {
    if (!pdfDoc || !spreadActive) return null;
    const candidate = currentPage + 1;
    return candidate <= pdfDoc.numPages ? candidate : null;
  }, [pdfDoc, spreadActive, currentPage]);

  /** 双页模式下翻页步长为 2。 */
  const pageStep = spreadActive ? 2 : 1;

  const goPrevPage = useCallback(() => {
    setCurrentPage((p) => Math.max(1, p - pageStep));
  }, [pageStep]);

  const goNextPage = useCallback(() => {
    if (!pdfDoc) return;
    setCurrentPage((p) => Math.min(pdfDoc.numPages, p + pageStep));
  }, [pdfDoc, pageStep]);

  /* 对开右半页的段落同样按需抽取 */
  useEffect(() => {
    if (!pdfDoc || nextSpreadPage === null) return;
    if (!paragraphsByPage.has(nextSpreadPage)) {
      void ensurePageParagraphs(pdfDoc, nextSpreadPage);
    }
  }, [pdfDoc, nextSpreadPage, paragraphsByPage, ensurePageParagraphs]);

  const nextPageParagraphs = useMemo(
    () => (nextSpreadPage === null ? [] : paragraphsByPage.get(nextSpreadPage) ?? []),
    [nextSpreadPage, paragraphsByPage],
  );

  const nextPageAnnotations = useMemo(
    () =>
      nextSpreadPage === null
        ? []
        : annotations.filter((a) => a.pageNumber === nextSpreadPage),
    [annotations, nextSpreadPage],
  );

  /* ---------------------------------------------------------------------- */
  /* StarNote：按页切片（单页 / 对开右页各一份，避免整册数据灌进画布）          */
  /* ---------------------------------------------------------------------- */

  /** 左半页（单页模式即唯一一页）：只喂本页的墨迹 / 胶带 / 图形 / 文本框 / 贴纸。 */
  const pageStarNotes = useMemo(
    () => ({
      inkStrokes: pageInkStrokes,
      studyTapes: studyTapes.filter((tape) => tape.pageNumber === currentPage),
      shapes: canvasShapes.filter((shape) => shape.pageNumber === currentPage),
      textBoxes: canvasTextBoxes.filter((box) => box.pageNumber === currentPage),
      stickers: canvasStickers.filter((sticker) => sticker.pageNumber === currentPage),
    }),
    [pageInkStrokes, studyTapes, canvasShapes, canvasTextBoxes, canvasStickers, currentPage],
  );

  /** 对开右半页：页码为 null 时全部为空，保证右页不串味。 */
  const nextPageStarNotes = useMemo(
    () =>
      nextSpreadPage === null
        ? { inkStrokes: [], studyTapes: [], shapes: [], textBoxes: [], stickers: [] }
        : {
            inkStrokes: inkStrokes.filter((stroke) => stroke.pageNumber === nextSpreadPage),
            studyTapes: studyTapes.filter((tape) => tape.pageNumber === nextSpreadPage),
            shapes: canvasShapes.filter((shape) => shape.pageNumber === nextSpreadPage),
            textBoxes: canvasTextBoxes.filter((box) => box.pageNumber === nextSpreadPage),
            stickers: canvasStickers.filter((sticker) => sticker.pageNumber === nextSpreadPage),
          },
    [
      nextSpreadPage,
      inkStrokes,
      studyTapes,
      canvasShapes,
      canvasTextBoxes,
      canvasStickers,
    ],
  );

  /** 朗读语料：双页模式下按阅读顺序拼上右半页段落。 */
  const ttsSourceParagraphs = useMemo(
    () => (nextSpreadPage === null ? pageParagraphs : [...pageParagraphs, ...nextPageParagraphs]),
    [nextSpreadPage, pageParagraphs, nextPageParagraphs],
  );

  /* ---------------------------------------------------------------------- */
  /* 双语朗读（TTS）控制                                                       */
  /* ---------------------------------------------------------------------- */

  const startTts = useCallback(
    (mode: TtsMode) => {
      const queue = buildTtsQueue(ttsSourceParagraphs, translations, mode);
      setTtsQueue(queue);
      setShowTtsBar(true);

      if (queue.length === 0) {
        showToast('当前页暂无可朗读段落（双语模式需先翻译正文）');
        return;
      }
      if (!isTtsSupported()) {
        showToast('当前环境不支持语音合成（speechSynthesis 不可用）');
        return;
      }

      setTtsPlaying(true);
      setTtsPaused(false);
      getTtsController().play(queue, 0, ttsRate, {
        onStartItem: (item, index) => {
          setTtsIndex(index);
          /* 正在朗读的段落实时高亮 */
          setSelectedParagraphId(item.paragraphId);
        },
        onEndAll: () => {
          setTtsPlaying(false);
          setTtsPaused(false);
          setTtsIndex(-1);
        },
        onError: (message) => {
          showToast(message);
          setTtsPlaying(false);
          setTtsPaused(false);
        },
      });
    },
    [ttsSourceParagraphs, translations, ttsRate, getTtsController, showToast],
  );

  const handleTtsPlayPause = useCallback(() => {
    if (!ttsPlaying) {
      startTts(ttsMode);
      return;
    }
    const controller = getTtsController();
    if (ttsPaused) {
      controller.resume();
      setTtsPaused(false);
    } else {
      controller.pause();
      setTtsPaused(true);
    }
  }, [ttsPlaying, ttsMode, ttsPaused, startTts, getTtsController]);

  const handleTtsModeChange = useCallback(
    (mode: TtsMode) => {
      setTtsMode(mode);
      /* 播放中切模式：按新模式从当前段重排队列 */
      if (ttsPlaying) startTts(mode);
      else setTtsQueue(buildTtsQueue(ttsSourceParagraphs, translations, mode));
    },
    [ttsPlaying, startTts, ttsSourceParagraphs, translations],
  );

  const handleTtsRateChange = useCallback((rate: number) => {
    setTtsRate(rate);
    ttsRef.current?.setRate(rate);
  }, []);

  const handleTtsPrev = useCallback(() => {
    ttsRef.current?.prev();
  }, []);

  const handleTtsNext = useCallback(() => {
    ttsRef.current?.next();
  }, []);

  const handleCloseTts = useCallback(() => {
    stopTts();
    setShowTtsBar(false);
  }, [stopTts]);

  /** 切页 / 换文档即停朗读，避免念到别的页面内容。 */
  useEffect(() => {
    stopTts();
  }, [currentPage, activeDocId, stopTts]);

  /** 卸载时彻底释放语音合成。 */
  useEffect(
    () => () => {
      ttsRef.current?.stop();
      ttsRef.current = null;
    },
    [],
  );

  const ttsCurrentText =
    ttsIndex >= 0 && ttsIndex < ttsQueue.length ? ttsQueue[ttsIndex]?.text ?? '' : '';


  /** 已有译文的页码集合，供侧栏缩略图 / 大纲打「已译」角标。 */
  const translatedPages = useMemo(() => {
    const pages = new Set<number>();
    for (const result of translations.values()) {
      if (result && Number.isFinite(result.pageNumber)) pages.add(result.pageNumber);
    }
    return pages;
  }, [translations]);

  /* ---------------------------------------------------------------------- */
  /* 全文检索：懒索引 + 匹配 + 跳转                                            */
  /* ---------------------------------------------------------------------- */

  /** 确保整篇段落都进了内存（懒索引），返回可直接检索的语料。 */
  const buildSearchCorpus = useCallback(async (): Promise<ExtractedParagraph[]> => {
    if (!pdfDoc) return [];

    const missing: number[] = [];
    for (let page = 1; page <= pdfDoc.numPages; page += 1) {
      if (!paragraphsByPage.has(page)) missing.push(page);
    }
    if (missing.length === 0) return allParagraphs;

    setIndexingSearch(true);
    try {
      const extracted: ExtractedParagraph[] = [];
      for (const page of missing) {
        extracted.push(...(await ensurePageParagraphs(pdfDoc, page)));
      }
      const merged = [...allParagraphs, ...extracted];
      merged.sort((a, b) => a.pageNumber - b.pageNumber || a.indexOnPage - b.indexOnPage);
      return merged;
    } catch (err) {
      showToast(`建立全文索引失败：${err instanceof Error ? err.message : String(err)}`);
      return allParagraphs;
    } finally {
      setIndexingSearch(false);
    }
  }, [pdfDoc, paragraphsByPage, allParagraphs, ensurePageParagraphs, showToast]);

  const handleOpenSearch = useCallback(() => {
    if (!pdfDoc) {
      showToast('请先打开一份 PDF 再使用全文搜索');
      return;
    }
    setSearchOpen(true);
  }, [pdfDoc, showToast]);

  const handleCloseSearch = useCallback(() => {
    setSearchOpen(false);
    lastSearchSignatureRef.current = '';
  }, []);

  /* 查询变化 → 防抖索引 + 检索 */
  useEffect(() => {
    if (!searchOpen) return;

    const trimmed = searchQuery.trim();
    if (trimmed.length === 0) {
      setSearchMatches([]);
      setActiveMatchIndex(0);
      lastSearchSignatureRef.current = '';
      return;
    }

    let cancelled = false;
    const timer = window.setTimeout(() => {
      void (async () => {
        const corpus = await buildSearchCorpus();
        if (cancelled) return;

        const found = searchParagraphs(corpus, trimmed, { caseSensitive: searchCaseSensitive });
        const signature = `${searchCaseSensitive ? 'cs' : 'ci'}::${trimmed}`;

        setSearchMatches(found);
        if (lastSearchSignatureRef.current !== signature) {
          lastSearchSignatureRef.current = signature;
          setActiveMatchIndex(0);
          if (found.length > 0) setCurrentPage(found[0].pageNumber);
        } else if (found.length > 0) {
          setActiveMatchIndex((prev) => (prev >= found.length ? 0 : prev));
        }
      })();
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [searchOpen, searchQuery, searchCaseSensitive, buildSearchCorpus]);

  const gotoMatch = useCallback(
    (index: number) => {
      if (searchMatches.length === 0) return;
      const total = searchMatches.length;
      const bounded = ((index % total) + total) % total;
      setActiveMatchIndex(bounded);
      setCurrentPage(searchMatches[bounded].pageNumber);
    },
    [searchMatches],
  );

  const handleSearchPrev = useCallback(() => {
    gotoMatch(activeMatchIndex - 1);
  }, [gotoMatch, activeMatchIndex]);

  const handleSearchNext = useCallback(() => {
    gotoMatch(activeMatchIndex + 1);
  }, [gotoMatch, activeMatchIndex]);

  const handleToggleCaseSensitive = useCallback(() => {
    setSearchCaseSensitive((prev) => !prev);
  }, []);

  /** 交给 PdfPageCanvas 做命中高亮；仅在搜索面板打开时生效。 */
  const highlightQuery = useMemo(() => {
    if (!searchOpen) return undefined;
    const active = searchMatches[activeMatchIndex];
    const text = (active?.matchText ?? searchQuery).trim();
    return text.length > 0 ? text : undefined;
  }, [searchOpen, searchMatches, activeMatchIndex, searchQuery]);

  /* ---------------------------------------------------------------------- */
  /* 自动滚屏：requestAnimationFrame 匀速推进 <main> 的 scrollTop              */
  /* ---------------------------------------------------------------------- */

  useEffect(() => {
    if (!features.autoScroll || !autoScrollActive) return;

    const host = readerScrollRef.current;
    if (!host) return;

    const pxPerMs = AUTO_SCROLL_PX_PER_SEC[autoScrollSpeed] / 1000;
    let frame = 0;
    let lastTime = performance.now();
    /** 亚像素余量：按帧累加，攒满 1px 才真正写进 scrollTop，避免取整丢速度。 */
    let carried = 0;

    const step = (now: number) => {
      const element = readerScrollRef.current;
      if (!element) return;

      const elapsed = Math.min(AUTO_SCROLL_MAX_FRAME_MS, Math.max(0, now - lastTime));
      lastTime = now;
      carried += pxPerMs * elapsed;

      const maxScrollTop = Math.max(0, element.scrollHeight - element.clientHeight);
      if (maxScrollTop <= 0) {
        frame = requestAnimationFrame(step);
        return;
      }

      /* 到底：自动暂停，把控制权还给人 */
      if (element.scrollTop >= maxScrollTop - 1) {
        element.scrollTop = maxScrollTop;
        setAutoScrollActive(false);
        return;
      }

      const whole = Math.floor(carried);
      if (whole > 0) {
        carried -= whole;
        element.scrollTop = Math.min(maxScrollTop, element.scrollTop + whole);
      }

      frame = requestAnimationFrame(step);
    };

    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [features.autoScroll, autoScrollActive, autoScrollSpeed]);

  /* Desktop keyboard shortcuts */
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inInput =
        target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
      if (inInput) return;

      /* Ctrl/⌘ + F：全文搜索（仅在 fullTextSearch 开启时接管） */
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        if (!features.fullTextSearch) return;
        e.preventDefault();
        handleOpenSearch();
        return;
      }

      if (e.key === 'Escape') {
        if (searchOpen) {
          handleCloseSearch();
          return;
        }
        if (showShortcuts) {
          setShowShortcuts(false);
          return;
        }
        setSelection(null);
        setShowSettings(false);
      } else if (e.key === '?') {
        e.preventDefault();
        setShowShortcuts((prev) => !prev);
      } else if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === 'b') {
        /* 书签快捷键只在 bookmarksAndStats 开启时生效 */
        if (!features.bookmarksAndStats) return;
        e.preventDefault();
        toggleBookmark();
      } else if (e.key === 'ArrowRight' && pdfDoc) {
        goNextPage();
      } else if (e.key === 'ArrowLeft') {
        goPrevPage();
      } else if ((e.ctrlKey || e.metaKey) && (e.key === '=' || e.key === '+')) {
        e.preventDefault();
        setScale((s) => Math.min(2.6, Number((s + 0.15).toFixed(2))));
      } else if ((e.ctrlKey || e.metaKey) && e.key === '-') {
        e.preventDefault();
        setScale((s) => Math.max(0.5, Number((s - 0.15).toFixed(2))));
      } else if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        toggleZenMode();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    pdfDoc,
    searchOpen,
    showShortcuts,
    features.fullTextSearch,
    features.bookmarksAndStats,
    handleOpenSearch,
    handleCloseSearch,
    toggleZenMode,
    toggleBookmark,
    goPrevPage,
    goNextPage,
  ]);

  /* File upload handler */
  const handleFileChange = useCallback(
    async (e: ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file) return;
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      const id = makeId('doc');
      const meta: PdfDocumentMeta = {
        id,
        title: file.name.replace(/\.pdf$/i, ''),
        fileName: file.name,
        fileSize: bytes.byteLength,
        pageCount: 1,
        lastPage: 1,
        addedAt: Date.now(),
        lastOpenedAt: Date.now(),
      };
      await saveDocument(meta, bytes);
      await openPdfFromMetaAndBytes(meta, bytes);
      setMobileSheet('none');
    },
    [openPdfFromMetaAndBytes],
  );

  const handleOpenDocument = useCallback(
    async (docId: string) => {
      const meta = documents.find((d) => d.id === docId);
      if (!meta) return;
      const bytes = await getDocumentBytes(docId);
      if (!bytes) {
        showToast('找不到该文档的本地缓存数据');
        return;
      }
      await openPdfFromMetaAndBytes(meta, bytes);
      setMobileSheet('none');
    },
    [documents, openPdfFromMetaAndBytes, showToast],
  );

  const handleDeleteDocument = useCallback(
    async (docId: string) => {
      await deleteDocument(docId);
      const remaining = await listDocuments();
      setDocuments(remaining);
      if (activeDoc?.id === docId) {
        setActiveDoc(null);
        setPdfDoc(null);
        setAnnotations([]);
        setOutline([]);
        setParagraphsByPage(new Map());
        setTranslations(new Map());
        setDigest(null);
        setQaMessages([]);
        setComparisons(new Map());
        setComparingIds(new Set());
        setSearchMatches([]);
        setActiveMatchIndex(0);
        lastSearchSignatureRef.current = '';
      }
      showToast('已从书库删除文档');
    },
    [activeDoc, showToast],
  );

  /* Annotations CRUD */
  const handleCreateSelectionAnnotation = useCallback(
    async (type: AnnotationType, color: AnnotationColor, comment = '') => {
      if (!activeDoc || !selection) return;
      const now = Date.now();
      const ann: PdfAnnotation = {
        id: makeId('ann'),
        docId: activeDoc.id,
        pageNumber: selection.pageNumber,
        type,
        color,
        rects: selection.rects,
        selectedText: selection.text,
        comment,
        tags: [],
        createdAt: now,
        updatedAt: now,
      };
      await saveAnnotation(ann);
      setAnnotations(await listAnnotations(activeDoc.id));
      setSelectedAnnotationId(ann.id);
      setSelection(null);
      showToast('已保存批注');
    },
    [activeDoc, selection, showToast],
  );

  const handleCreateAreaAnnotation = useCallback(
    async (rect: NormalizedRect, type: 'area' | 'note', pageNumber: number = currentPage) => {
      if (!activeDoc) return;
      const now = Date.now();
      const ann: PdfAnnotation = {
        id: makeId('ann'),
        docId: activeDoc.id,
        pageNumber,
        type,
        color: activeColor,
        rects: [rect],
        selectedText: type === 'area' ? '[区域标注]' : '[便签批注]',
        comment: '',
        tags: [],
        createdAt: now,
        updatedAt: now,
      };
      await saveAnnotation(ann);
      setAnnotations(await listAnnotations(activeDoc.id));
      setSelectedAnnotationId(ann.id);
      setSidebarTab('annotations');
      if (isMobile) setMobileSheet('sidebar');
      else setSidebarOpen(true);
    },
    [activeDoc, currentPage, activeColor, isMobile],
  );

  const handleChangeAnnotationComment = useCallback(
    async (annotationId: string, comment: string) => {
      const target = annotations.find((a) => a.id === annotationId);
      if (!target || !activeDoc) return;
      await saveAnnotation({ ...target, comment, updatedAt: Date.now() });
      setAnnotations(await listAnnotations(activeDoc.id));
    },
    [annotations, activeDoc],
  );

  const handleChangeAnnotationColor = useCallback(
    async (annotationId: string, color: AnnotationColor) => {
      const target = annotations.find((a) => a.id === annotationId);
      if (!target || !activeDoc) return;
      await saveAnnotation({ ...target, color, updatedAt: Date.now() });
      setAnnotations(await listAnnotations(activeDoc.id));
    },
    [annotations, activeDoc],
  );

  /** 批注标签：整组覆盖写回，供 Anki / 笔记导出按标签筛选。 */
  const handleChangeAnnotationTags = useCallback(
    async (annotationId: string, tags: string[]) => {
      const target = annotations.find((a) => a.id === annotationId);
      if (!target || !activeDoc) return;
      const normalized = Array.from(
        new Set(tags.map((tag) => tag.trim()).filter((tag) => tag.length > 0)),
      );
      await saveAnnotation({ ...target, tags: normalized, updatedAt: Date.now() });
      setAnnotations(await listAnnotations(activeDoc.id));
    },
    [annotations, activeDoc],
  );

  const handleDeleteAnnotation = useCallback(
    async (annotationId: string) => {
      if (!activeDoc) return;
      await deleteAnnotation(annotationId);
      setAnnotations(await listAnnotations(activeDoc.id));
      if (selectedAnnotationId === annotationId) setSelectedAnnotationId(null);
    },
    [activeDoc, selectedAnnotationId],
  );

  const handleExportAnnotationsMarkdown = useCallback(() => {
    const title = activeDoc?.title || 'VeritasPDF';
    const md = exportAnnotationsToMarkdown(title, annotations);
    downloadTextFile(`${title}-annotations.md`, md, 'text/markdown;charset=utf-8');
  }, [activeDoc, annotations]);

  const handleExportAnnotationsJson = useCallback(() => {
    const title = activeDoc?.title || 'VeritasPDF';
    const json = exportAnnotationsToJson(annotations);
    downloadTextFile(`${title}-annotations.json`, json, 'application/json;charset=utf-8');
  }, [activeDoc, annotations]);

  const handleImportAnnotations = useCallback(
    async (json: string) => {
      if (!activeDoc) return;
      try {
        const imported = parseAnnotationsFromJson(json);
        for (const ann of imported) {
          await saveAnnotation({ ...ann, docId: activeDoc.id });
        }
        setAnnotations(await listAnnotations(activeDoc.id));
        showToast(`成功导入 ${imported.length} 条批注`);
      } catch (err) {
        showToast(`导入失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [activeDoc, showToast],
  );

  /* Glossary CRUD */
  const handleSaveGlossaryEntry = useCallback(
    async (entry: GlossaryEntry) => {
      await saveGlossaryEntry(entry);
      await refreshGlossary(activeDoc?.id ?? null);
      showToast(`已保存术语：${entry.sourceTerm} → ${entry.targetTerm}`);
    },
    [activeDoc, refreshGlossary, showToast],
  );

  const handleDeleteGlossaryEntry = useCallback(
    async (id: string) => {
      await deleteGlossaryEntry(id);
      await refreshGlossary(activeDoc?.id ?? null);
    },
    [activeDoc, refreshGlossary],
  );

  const handleAddGlossaryFromPopover = useCallback(
    async (sourceTerm: string, targetTerm: string) => {
      const entry: GlossaryEntry = {
        id: makeId('term'),
        docId: activeDoc?.id ?? null,
        sourceTerm,
        targetTerm,
        domain: settings.translation.domain,
        createdAt: Date.now(),
      };
      await handleSaveGlossaryEntry(entry);
    },
    [activeDoc, settings.translation.domain, handleSaveGlossaryEntry],
  );

  const runParagraphTranslation = useCallback(
    async (paragraph: ExtractedParagraph, retryFrom?: ParagraphTranslationResult) => {
      setSelectedParagraphId(paragraph.id);
      setTranslatingIds((prev) => new Set(prev).add(paragraph.id));
      try {
        const list = paragraphsByPage.get(paragraph.pageNumber) ?? [];
        const idx = list.findIndex((p) => p.id === paragraph.id);
        const prevContext = idx > 0 ? list[idx - 1].text : undefined;
        const nextContext = idx >= 0 && idx < list.length - 1 ? list[idx + 1].text : undefined;

        const res = await translateParagraph({
          paragraph,
          prevContext,
          nextContext,
          config: settings.translation,
          glossary: effectiveGlossary,
          retryFeedback: retryFrom
            ? { previousOutput: retryFrom.translatedText, qa: retryFrom.qa }
            : undefined,
          cache: retryFrom ? undefined : CACHE_PORT,
        });
        setTranslations((prev) => {
          const next = new Map(prev);
          next.set(paragraph.id, res);
          return next;
        });
      } catch (err) {
        showToast(`段落翻译失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setTranslatingIds((prev) => {
          const next = new Set(prev);
          next.delete(paragraph.id);
          return next;
        });
      }
    },
    [paragraphsByPage, settings.translation, effectiveGlossary, showToast],
  );

  /**
   * 双风格 A/B 对比：同段并发跑「严谨直译（temp 0.1 + strictMode）」与
   * 「学术流畅变体（temp 0.35 + 非严格）」，结果按 paragraphId 存入 comparisons。
   *
   * 两条路线都不走翻译缓存：缓存键只含 strictMode 不含 temperature，
   * 命中旧结果会抹平风格差异，A/B 就失去意义了。
   */
  const handleCompareParagraph = useCallback(
    async (paragraph: ExtractedParagraph) => {
      if (comparingIds.has(paragraph.id)) return;

      const list = paragraphsByPage.get(paragraph.pageNumber) ?? [];
      const idx = list.findIndex((p) => p.id === paragraph.id);
      const prevContext = idx > 0 ? list[idx - 1].text : undefined;
      const nextContext = idx >= 0 && idx < list.length - 1 ? list[idx + 1].text : undefined;

      const strictConfig: TranslationConfig = {
        ...settings.translation,
        ...STRICT_COMPARE_OVERRIDES,
      };
      const fluentConfig: TranslationConfig = {
        ...settings.translation,
        ...FLUENT_COMPARE_OVERRIDES,
      };

      setComparingIds((prev) => new Set(prev).add(paragraph.id));
      try {
        const [strictResult, fluentResult] = await Promise.all([
          translateParagraph({
            paragraph,
            prevContext,
            nextContext,
            config: strictConfig,
            glossary: effectiveGlossary,
          }),
          translateParagraph({
            paragraph,
            prevContext,
            nextContext,
            config: fluentConfig,
            glossary: effectiveGlossary,
          }),
        ]);

        const comparison: DualTranslationComparison = {
          paragraphId: paragraph.id,
          strictResult,
          fluentResult,
        };
        setComparisons((prev) => {
          const next = new Map(prev);
          next.set(paragraph.id, comparison);
          return next;
        });
      } catch (err) {
        showToast(`A/B 对比失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setComparingIds((prev) => {
          const next = new Set(prev);
          next.delete(paragraph.id);
          return next;
        });
      }
    },
    [comparingIds, paragraphsByPage, settings.translation, effectiveGlossary, showToast],
  );

  const handleTranslateCurrentPage = useCallback(async () => {
    if (pageParagraphs.length === 0) return;
    for (const p of pageParagraphs) {
      await runParagraphTranslation(p);
    }
  }, [pageParagraphs, runParagraphTranslation]);

  const handleStartFullDoc = useCallback(async () => {
    if (!pdfDoc) return;
    showToast('正在解析全篇段落结构...');
    const collected: ExtractedParagraph[] = [];
    for (let p = 1; p <= pdfDoc.numPages; p += 1) {
      const existing = paragraphsByPage.get(p);
      if (existing) {
        collected.push(...existing);
      } else {
        const extracted = await ensurePageParagraphs(pdfDoc, p);
        collected.push(...extracted);
      }
    }
    if (collected.length === 0) {
      showToast('未检测到可翻译的文本段落');
      return;
    }

    fullDocRef.current?.cancel();
    const runner = new FullDocTranslator();
    fullDocRef.current = runner;
    setRightTab('fulldoc');

    await runner.start(collected, {
      config: settings.translation,
      glossary: effectiveGlossary,
      cache: CACHE_PORT,
      onProgress: (prog) => setFullDocProgress(prog),
      onParagraphTranslated: (res) => {
        setTranslations((prev) => {
          const next = new Map(prev);
          next.set(res.paragraphId, res);
          return next;
        });
      },
    });
  }, [pdfDoc, paragraphsByPage, ensurePageParagraphs, settings.translation, effectiveGlossary, showToast]);

  const handleExportBilingualMarkdown = useCallback(() => {
    const title = activeDoc?.title || 'VeritasPDF';
    const md = exportBilingualMarkdown(title, allParagraphs, translations);
    downloadTextFile(`${title}-bilingual.md`, md, 'text/markdown;charset=utf-8');
  }, [activeDoc, allParagraphs, translations]);

  const handleExportBilingualHtml = useCallback(() => {
    const title = activeDoc?.title || 'VeritasPDF';
    const html = exportBilingualHtml(title, allParagraphs, translations);
    downloadTextFile(`${title}-bilingual.html`, html, 'text/html;charset=utf-8');
  }, [activeDoc, allParagraphs, translations]);

  /* 学习产物导出：阅读笔记（含 Paper Digest）与 Anki 卡片 */
  const handleExportStudyNote = useCallback(() => {
    const title = activeDoc?.title || 'VeritasPDF';
    const md = exportStudyNoteMarkdown({
      docTitle: title,
      annotations,
      glossary: effectiveGlossary,
      digest,
    });
    downloadTextFile(`${title}-study-note.md`, md, 'text/markdown;charset=utf-8');
    showToast('已导出阅读笔记（Markdown）');
  }, [activeDoc, annotations, effectiveGlossary, digest, showToast]);

  const handleExportAnkiCsv = useCallback(() => {
    const title = activeDoc?.title || 'VeritasPDF';
    const csv = exportAnkiCsv(effectiveGlossary, annotations);
    downloadTextFile(`${title}-anki.csv`, csv, 'text/csv;charset=utf-8');
    showToast('已导出 Anki 卡片（CSV · UTF-8 BOM）');
  }, [activeDoc, effectiveGlossary, annotations, showToast]);

  const themeClass =
    settings.theme === 'light'
      ? 'bg-slate-100 text-slate-900'
      : settings.theme === 'sepia'
        ? 'bg-[#f4ecd8] text-[#3a2f22]'
        : 'bg-slate-950 text-slate-100';

  const platformBadge = platform
    ? `${platform.runtime === 'tauri' ? 'Tauri' : 'Web'} · ${platform.isMobile ? 'Mobile' : platform.os}`
    : isMobile
      ? 'Mobile'
      : 'Desktop';

  return (
    <div className={`flex h-dvh w-screen flex-col overflow-hidden ${themeClass}`}>
      <input
        ref={fileInputRef}
        type="file"
        accept="application/pdf,.pdf"
        className="hidden"
        onChange={handleFileChange}
      />

      {/* Top Toolbar */}
      <header className="safe-top z-20 flex shrink-0 items-center justify-between gap-2 border-b border-slate-800/80 bg-slate-900/95 px-2.5 py-2 text-slate-100 backdrop-blur">
        <div className="flex min-w-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => (isMobile ? setMobileSheet(mobileSheet === 'sidebar' ? 'none' : 'sidebar') : setSidebarOpen((v) => !v))}
            className="rounded-lg p-1.5 text-slate-300 hover:bg-slate-800 hover:text-white"
            title="书库 / 大纲 / 批注 / 术语表"
          >
            <Menu className="h-4 w-4" />
          </button>
          <span className="flex items-center gap-1.5 font-semibold tracking-tight text-indigo-300">
            <BookOpen className="h-4 w-4 shrink-0" />
            <span className="hidden sm:inline">VeritasPDF</span>
          </span>
          <span className="hidden rounded bg-slate-800 px-1.5 py-0.5 text-[10px] font-medium text-slate-400 md:inline">
            {platformBadge}
          </span>
          {activeDoc && (
            <span className="hidden max-w-[200px] truncate text-xs text-slate-400 xl:inline">
              {activeDoc.title}
            </span>
          )}
        </div>

        {/* Center: Page nav, direct page input, zoom, fit-width & rotation */}
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={goPrevPage}
            disabled={currentPage <= 1}
            className="rounded-lg p-1.5 text-slate-300 hover:bg-slate-800 disabled:opacity-35"
            title={spreadActive ? '上一对开页 (←，步长 2)' : '上一页 (←)'}
          >
            <ChevronLeft className="h-4 w-4" />
          </button>

          {/* 直输页码：输入即跳，Enter 生效，Esc 还原 */}
          <span className="flex items-center gap-0.5 text-xs tabular-nums text-slate-200">
            <input
              type="text"
              inputMode="numeric"
              value={pageInput}
              disabled={!pdfDoc}
              onChange={handlePageInputChange}
              onKeyDown={handlePageInputKeyDown}
              onBlur={commitPageInput}
              onFocus={(event) => event.currentTarget.select()}
              aria-label="当前页码，输入后回车跳转"
              title="输入页码后回车直达"
              className="w-9 rounded bg-transparent px-1 py-0.5 text-center text-xs tabular-nums text-slate-100 outline-none hover:bg-slate-800 focus:bg-slate-800 focus:ring-1 focus:ring-indigo-500/70 disabled:opacity-40"
            />
            <span className="text-slate-400">/ {pdfDoc?.numPages ?? 0}</span>
          </span>

          <button
            type="button"
            onClick={goNextPage}
            disabled={!pdfDoc || currentPage >= pdfDoc.numPages}
            className="rounded-lg p-1.5 text-slate-300 hover:bg-slate-800 disabled:opacity-35"
            title={spreadActive ? '下一对开页 (→，步长 2)' : '下一页 (→)'}
          >
            <ChevronRight className="h-4 w-4" />
          </button>

          <div className="mx-1 hidden h-4 w-px bg-slate-700 sm:block" />

          <button
            type="button"
            onClick={() => setScale((s) => Math.max(0.5, Number((s - 0.15).toFixed(2))))}
            className="hidden rounded-lg p-1.5 text-slate-300 hover:bg-slate-800 sm:inline-flex"
            title="缩小"
          >
            <ZoomOut className="h-4 w-4" />
          </button>
          <span className="hidden min-w-[44px] text-center text-xs tabular-nums text-slate-300 sm:inline">
            {Math.round(scale * 100)}%
          </span>
          <button
            type="button"
            onClick={() => setScale((s) => Math.min(2.6, Number((s + 0.15).toFixed(2))))}
            className="hidden rounded-lg p-1.5 text-slate-300 hover:bg-slate-800 sm:inline-flex"
            title="放大"
          >
            <ZoomIn className="h-4 w-4" />
          </button>

          <button
            type="button"
            onClick={handleFitWidth}
            disabled={!pdfDoc}
            className="rounded-lg p-1.5 text-slate-300 hover:bg-slate-800 disabled:opacity-35"
            title="适应宽度（612pt 页宽换算，0.6–2.2 倍）"
          >
            <Maximize2 className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={handleRotatePage}
            disabled={!pdfDoc}
            className={`rounded-lg p-1.5 disabled:opacity-35 ${
              rotation === 0 ? 'text-slate-300 hover:bg-slate-800' : 'bg-slate-800 text-indigo-300'
            }`}
            title={`旋转页面（当前 ${rotation}°，点击 +90°）`}
          >
            <RotateCw className="h-4 w-4" />
          </button>
        </div>

        {/* Right: Pro reading tools, annotation tools, open, settings */}
        <div className="flex items-center gap-1">
          {features.fullTextSearch && (
            <button
              type="button"
              onClick={handleOpenSearch}
              className={`rounded-lg p-1.5 ${
                searchOpen ? 'bg-slate-800 text-indigo-300' : 'text-slate-300 hover:bg-slate-800 hover:text-white'
              }`}
              title="全文搜索 (Ctrl+F)"
            >
              <Search className="h-4 w-4" />
            </button>
          )}

          {features.eyeCareAndRotation && (
            <button
              type="button"
              onClick={handleCyclePdfCanvasFilter}
              aria-pressed={pdfCanvasFilter !== 'none'}
              className={`hidden rounded-lg p-1.5 sm:inline-flex ${
                pdfCanvasFilter !== 'none'
                  ? 'bg-slate-800 text-emerald-300'
                  : 'text-slate-300 hover:bg-slate-800 hover:text-white'
              }`}
              title={`画布护眼滤镜：${PDF_FILTER_LABEL[pdfCanvasFilter]}（点击循环 原色 → 夜间反色 → 羊皮纸）`}
            >
              <Contrast className="h-4 w-4" />
            </button>
          )}

          <button
            type="button"
            onClick={toggleZenMode}
            aria-pressed={zenMode}
            className={`rounded-lg p-1.5 ${
              zenMode ? 'bg-indigo-600 text-white' : 'text-slate-300 hover:bg-slate-800 hover:text-white'
            }`}
            title="专注 / 禅模式 (F)：收起两侧栏"
          >
            <Focus className="h-4 w-4" />
          </button>

          {/* 番茄钟：专注 / 休息计时胶囊 */}
          {features.pomodoroTimer && (
            <PomodoroWidget
              onPhaseComplete={(phase, count) =>
                showToast(
                  phase === 'focus'
                    ? `第 ${count} 个番茄完成，休息 5 分钟吧`
                    : '休息结束，回到论文继续啃',
                )
              }
            />
          )}

          {/* 画布工具：选择恒在，标注 / 手写 / 截图按开关出现 */}
          <div className="hidden items-center rounded-lg border border-slate-800 bg-slate-950/60 p-0.5 lg:flex">
            {TOOL_BUTTONS.filter(({ tool }) => isToolEnabled(tool)).map(({ tool, Icon, label }) => (
              <button
                key={tool}
                type="button"
                onClick={() => setActiveTool(tool)}
                aria-pressed={activeTool === tool}
                className={`rounded-md p-1.5 transition ${
                  activeTool === tool
                    ? 'bg-indigo-600 text-white'
                    : 'text-slate-400 hover:bg-slate-800 hover:text-slate-100'
                }`}
                title={label}
              >
                <Icon className="h-3.5 w-3.5" />
              </button>
            ))}
          </div>

          {/* 手写工具激活时的撤销 / 清页快捷键 */}
          {features.inkDrawing && activeTool === 'ink' && (
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                onClick={handleUndoInkStroke}
                disabled={pageInkStrokes.length === 0}
                className="rounded-lg p-1.5 text-slate-300 hover:bg-slate-800 hover:text-white disabled:opacity-35"
                title={`撤销上一笔手写（第 ${currentPage} 页）`}
              >
                <Undo2 className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={handleClearPageInk}
                disabled={pageInkStrokes.length === 0}
                className="rounded-lg p-1.5 text-slate-300 hover:bg-rose-500/15 hover:text-rose-300 disabled:opacity-35"
                title={`清除第 ${currentPage} 页全部手写`}
              >
                <Trash2 className="h-4 w-4" />
              </button>
            </div>
          )}

          {/* 阅读标尺：聚焦当前行的横向高亮带 */}
          {features.readingRuler && (
            <button
              type="button"
              onClick={() => setReadingRulerActive((prev) => !prev)}
              aria-pressed={readingRulerActive}
              className={`rounded-lg p-1.5 ${
                readingRulerActive
                  ? 'bg-slate-800 text-emerald-300'
                  : 'text-slate-300 hover:bg-slate-800 hover:text-white'
              }`}
              title="阅读标尺：只高亮指针所在行，降低串行阅读负担"
            >
              <ScanLine className="h-4 w-4" />
            </button>
          )}

          {/* 截图剪藏：框选公式 / 图表存为图片摘录 */}
          {features.screenshotClip && (
            <button
              type="button"
              onClick={() => setActiveTool((prev) => (prev === 'clip' ? 'select' : 'clip'))}
              aria-pressed={activeTool === 'clip'}
              className={`rounded-lg p-1.5 ${
                activeTool === 'clip'
                  ? 'bg-indigo-600 text-white'
                  : 'text-slate-300 hover:bg-slate-800 hover:text-white'
              }`}
              title="区域截图摘录公式/图表"
            >
              <Scissors className="h-4 w-4" />
            </button>
          )}

          {features.annotations && (
            <div className="hidden items-center gap-1 px-1 xl:flex">
              {ANNOTATION_COLORS.map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => setActiveColor(c)}
                  className={`h-3.5 w-3.5 rounded-full transition ${COLOR_DOT[c]} ${
                    activeColor === c
                      ? 'ring-2 ring-white ring-offset-1 ring-offset-slate-900'
                      : 'opacity-65 hover:opacity-100'
                  }`}
                  title={`批注颜色：${c}`}
                />
              ))}
            </div>
          )}

          <button
            type="button"
            onClick={() => setViewMode((m) => nextViewMode(m))}
            aria-label={`阅读视图：当前 ${VIEW_MODE_LABEL[viewMode]}，点击切换到 ${VIEW_MODE_LABEL[nextViewMode(viewMode)]}`}
            className={`hidden items-center gap-1 rounded-lg border px-2 py-1 text-xs md:inline-flex ${
              viewMode === 'bilingual-interleaved'
                ? 'border-indigo-500/60 bg-slate-800 text-indigo-200'
                : 'border-slate-700/80 text-slate-200 hover:bg-slate-800'
            }`}
            title={`当前：${VIEW_MODE_LABEL[viewMode]} — ${VIEW_MODE_HINT[viewMode]}\n点击切换到「${VIEW_MODE_LABEL[nextViewMode(viewMode)]}」`}
          >
            <ViewModeIcon mode={viewMode} />
            <span>{VIEW_MODE_LABEL[viewMode]}</span>
          </button>

          {/* 书签：当前页已打书签时图标填充琥珀色 */}
          {features.bookmarksAndStats && (
            <button
              type="button"
              onClick={toggleBookmark}
              disabled={!pdfDoc}
              aria-pressed={currentPageBookmarked}
              className={`rounded-lg p-1.5 disabled:opacity-35 ${
                currentPageBookmarked
                  ? 'text-amber-400 hover:bg-slate-800'
                  : 'text-slate-300 hover:bg-slate-800 hover:text-white'
              }`}
              title={`${currentPageBookmarked ? '取消书签' : '添加书签'}（第 ${currentPage} 页 · 快捷键 B）`}
            >
              <Bookmark
                className="h-4 w-4"
                fill={currentPageBookmarked ? 'currentColor' : 'none'}
              />
            </button>
          )}

          {/* 单页 / 双页对开（仅桌面，归入护眼与旋转开关） */}
          {!isMobile && features.eyeCareAndRotation && (
            <button
              type="button"
              onClick={() =>
                setPageLayoutMode((m) => (m === 'single-page' ? 'two-page-spread' : 'single-page'))
              }
              aria-pressed={pageLayoutMode === 'two-page-spread'}
              disabled={!pdfDoc}
              className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-xs disabled:opacity-35 ${
                pageLayoutMode === 'two-page-spread'
                  ? 'border-indigo-500/60 bg-slate-800 text-indigo-300'
                  : 'border-slate-700/80 text-slate-200 hover:bg-slate-800'
              }`}
              title="单页 / 双页对开（双页模式翻页步长为 2）"
            >
              <Columns2 className="h-3.5 w-3.5" />
              <span>{pageLayoutMode === 'two-page-spread' ? '双页对开' : '单页'}</span>
            </button>
          )}

          {/* 双语朗读 */}
          {features.bilingualTts && (
            <button
              type="button"
              onClick={() => (showTtsBar ? handleCloseTts() : setShowTtsBar(true))}
              aria-pressed={showTtsBar}
              className={`rounded-lg p-1.5 ${
                showTtsBar || ttsPlaying
                  ? 'bg-slate-800 text-emerald-300'
                  : 'text-slate-300 hover:bg-slate-800 hover:text-white'
              }`}
              title="朗读（双语 TTS）"
            >
              <Volume2 className="h-4 w-4" />
            </button>
          )}

          {/* 自动滚屏：匀速推进画布滚动，速度三档可切 */}
          {features.autoScroll && (
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                onClick={() => setAutoScrollActive((active) => !active)}
                aria-pressed={autoScrollActive}
                disabled={!pdfDoc}
                className={`rounded-lg p-1.5 disabled:opacity-35 ${
                  autoScrollActive
                    ? 'bg-slate-800 text-emerald-300'
                    : 'text-slate-300 hover:bg-slate-800 hover:text-white'
                }`}
                title={`自动滚屏：${autoScrollActive ? '暂停' : '开始'}（当前 ${AUTO_SCROLL_PX_PER_SEC[autoScrollSpeed]} px/秒，到底自动暂停）`}
              >
                {autoScrollActive ? (
                  <Pause className="h-4 w-4" />
                ) : (
                  <ChevronsDown className="h-4 w-4" />
                )}
              </button>
              <button
                type="button"
                onClick={() =>
                  setAutoScrollSpeed((speed) => {
                    const index = AUTO_SCROLL_SPEED_CYCLE.indexOf(speed);
                    return (
                      AUTO_SCROLL_SPEED_CYCLE[(index + 1) % AUTO_SCROLL_SPEED_CYCLE.length] ?? 1
                    );
                  })
                }
                className="rounded-md px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-slate-300 hover:bg-slate-800 hover:text-white"
                title="切换滚屏速度：1x ≈ 22 / 2x ≈ 42 / 3x ≈ 72 px/秒"
              >
                {autoScrollSpeed}x
              </button>
            </div>
          )}

          {/* 云同步：端点已配置直接双向同步，否则引导到设置页 */}
          {features.cloudSync && (
            <button
              type="button"
              onClick={handleToolbarCloudSync}
              disabled={isSyncing}
              aria-busy={isSyncing}
              className={`rounded-lg p-1.5 disabled:opacity-45 ${
                isSyncing
                  ? 'bg-slate-800 text-indigo-300'
                  : 'text-slate-300 hover:bg-slate-800 hover:text-white'
              }`}
              title={
                syncEndpointReady
                  ? `云同步：拉取 → 合并 → 回写（${syncConfig.protocol.toUpperCase()}）`
                  : '云同步：先在设置里配置 WebDAV / FTP 端点'
              }
            >
              {isSyncing ? (
                <RefreshCw className="h-4 w-4 animate-spin" />
              ) : (
                <Cloud className="h-4 w-4" />
              )}
            </button>
          )}

          {/* 快捷键速查 */}
          <button
            type="button"
            onClick={() => setShowShortcuts((v) => !v)}
            aria-pressed={showShortcuts}
            className={`rounded-lg p-1.5 ${
              showShortcuts
                ? 'bg-slate-800 text-indigo-300'
                : 'text-slate-300 hover:bg-slate-800 hover:text-white'
            }`}
            title="键盘快捷键速查 (?)"
          >
            <CircleHelp className="h-4 w-4" />
          </button>

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-500"
            title="打开本地 PDF"
          >
            <FileUp className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">打开 PDF</span>
          </button>

          <button
            type="button"
            onClick={() => setShowSettings(true)}
            className="rounded-lg p-1.5 text-slate-300 hover:bg-slate-800 hover:text-white"
            title="翻译引擎与阅读设置"
          >
            <Settings className="h-4 w-4" />
          </button>

          {!isMobile && rightPanelAvailable && (
            <button
              type="button"
              onClick={() => setRightPanelOpen((v) => !v)}
              className={`rounded-lg p-1.5 ${
                rightPanelOpen ? 'bg-slate-800 text-indigo-300' : 'text-slate-400 hover:bg-slate-800'
              }`}
              title="切换右侧严谨翻译面板"
            >
              <PanelRight className="h-4 w-4" />
            </button>
          )}
        </div>
      </header>

      {/* StarNote 工具栏：顶栏下方常驻，专注模式下隐藏 */}
      {starNoteToolbarVisible && (
        <StarNoteToolbar
          gates={features}
          disabled={!pdfDoc}
          activeTool={activeTool}
          onSelectTool={setActiveTool}
          penPresets={penPresets}
          activePenId={activePenId}
          onSelectPen={handleSelectPen}
          activePenWidth={activePenWidth}
          onChangePenWidth={setActivePenWidth}
          activeTapeStyle={activeTapeStyle}
          onChangeTapeStyle={setActiveTapeStyle}
          activeShapeKind={activeShapeKind}
          onChangeShapeKind={setActiveShapeKind}
          stickerLibrary={ACADEMIC_STICKERS}
          activeSticker={activeSticker}
          onChangeSticker={setActiveSticker}
          activeLayerName={activeLayerName}
          showLayersMargin={showLayersMargin}
          onToggleLayersMargin={() => setShowLayersMargin((open) => !open)}
          showAudioDrawer={showAudioDrawer}
          onToggleAudioDrawer={() => setShowAudioDrawer((open) => !open)}
          audioMemoCount={audioMemos.length}
          onUndoInk={handleUndoInkStroke}
          canUndoInk={pageInkStrokes.length > 0}
        />
      )}

      {/* Main Content Area */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {/* Desktop Left Sidebar */}
        {!isMobile && sidebarOpen && (
          <aside className="w-72 shrink-0 border-r border-slate-800/80 bg-slate-900/90">
            <SidebarPanel
              tab={sidebarTab}
              onTabChange={setSidebarTab}
              documents={documents}
              activeDocId={activeDoc?.id ?? null}
              onOpenLocalPdf={() => fileInputRef.current?.click()}
              onLoadSample={() => void handleLoadSample()}
              onOpenDocument={(id) => void handleOpenDocument(id)}
              onDeleteDocument={(id) => void handleDeleteDocument(id)}
              outline={outline}
              currentPage={currentPage}
              onJumpToPage={(p) => setCurrentPage(p)}
              annotations={annotations}
              selectedAnnotationId={selectedAnnotationId}
              onSelectAnnotation={(ann) => {
                setSelectedAnnotationId(ann.id);
                setCurrentPage(ann.pageNumber);
              }}
              onChangeAnnotationComment={(id, c) => void handleChangeAnnotationComment(id, c)}
              onChangeAnnotationColor={(id, c) => void handleChangeAnnotationColor(id, c)}
              onChangeAnnotationTags={(id, tags) => void handleChangeAnnotationTags(id, tags)}
              onDeleteAnnotation={(id) => void handleDeleteAnnotation(id)}
              onExportAnnotationsMarkdown={handleExportAnnotationsMarkdown}
              onExportAnnotationsJson={handleExportAnnotationsJson}
              onImportAnnotations={(j) => void handleImportAnnotations(j)}
              glossaryDocId={activeDoc?.id ?? null}
              glossaryEntries={glossaryEntries}
              onSaveGlossaryEntry={(e) => void handleSaveGlossaryEntry(e)}
              onDeleteGlossaryEntry={(id) => void handleDeleteGlossaryEntry(id)}
              pdfDocument={pdfDoc}
              translatedPages={translatedPages}
              allParagraphs={allParagraphs}
              onExportAnkiCsv={handleExportAnkiCsv}
              onExportStudyNote={handleExportStudyNote}
              bookmarks={bookmarks}
              readingStats={readingStats}
              totalPages={pdfDoc?.numPages ?? 0}
              onToggleCurrentBookmark={toggleBookmark}
              onRenameBookmark={handleRenameBookmark}
              onDeleteBookmark={handleDeleteBookmark}
              features={features}
              imageClips={imageClips}
              onUpdateClipCaption={handleUpdateClipCaption}
              onDeleteClip={handleDeleteClip}
              vocabCards={vocabCards}
              onUpdateVocabMastery={handleUpdateVocabMastery}
              onDeleteVocabCard={handleDeleteVocabCard}
              onExportVocabAnkiCsv={handleExportVocabAnkiCsv}
            />
          </aside>
        )}

        {/* Center PDF Reader Canvas */}
        <main
          ref={attachReaderScroll}
          className="relative flex min-w-0 flex-1 flex-col items-center overflow-auto px-3 py-5"
        >
          {loadingPdf && (
            <div className="my-auto text-sm text-slate-400">正在加载 PDF 并重建段落版面...</div>
          )}

          {!loadingPdf && !pdfDoc && (
            <div className="my-auto flex max-w-md flex-col items-center gap-4 rounded-2xl border border-slate-800 bg-slate-900/80 p-6 text-center">
              <BookOpen className="h-10 w-10 text-indigo-400" />
              <h2 className="text-base font-semibold text-slate-100">欢迎使用 VeritasPDF</h2>
              <p className="text-xs leading-relaxed text-slate-400">
                支持 Windows 桌面与 Android 移动端的严谨学术 PDF 阅读器：Zotero 风格批注、公式/引用保护、术语表锁定、选词/段落/全篇翻译与自动化严谨性校验。
              </p>
              <div className="flex flex-wrap justify-center gap-2">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-indigo-500"
                >
                  打开本地 PDF
                </button>
                <button
                  type="button"
                  onClick={() => void handleLoadSample()}
                  className="rounded-lg border border-slate-700 bg-slate-800 px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700"
                >
                  载入学术示例论文
                </button>
              </div>
            </div>
          )}

          {/* 逐段排版：原文层级 + 紧贴其下的译文，占满阅读区宽度 */}
          {!loadingPdf && pdfDoc && viewMode === 'bilingual-interleaved' && (
            <div className="w-full min-w-0">
              <InterleavedBilingualView
                docTitle={activeDoc?.title ?? '未命名文档'}
                currentPage={currentPage}
                totalPages={pdfDoc.numPages}
                pageParagraphs={pageParagraphs}
                allParagraphs={allParagraphs}
                translations={translations}
                translatingIds={translatingIds}
                selectedParagraphId={selectedParagraphId}
                theme={settings.theme}
                showQA={features.translationQA}
                onSelectParagraph={(p) => {
                  setSelectedParagraphId(p.id);
                  setCurrentPage(p.pageNumber);
                }}
                onTranslateParagraph={(p) => void runParagraphTranslation(p)}
                onRetranslateStrictly={(p, prev) => void runParagraphTranslation(p, prev)}
                onTranslateCurrentPage={() => void handleTranslateCurrentPage()}
                onStartFullDoc={() => void handleStartFullDoc()}
                onJumpToPage={(pageNumber) => setCurrentPage(pageNumber)}
              />
            </div>
          )}

          {!loadingPdf && pdfDoc && viewMode !== 'bilingual-interleaved' && (
            <div
              className={
                spreadActive ? 'flex w-full flex-row items-start justify-center gap-3' : 'contents'
              }
            >
              <PdfPageCanvas
                /* 页码或旋转变化即重挂画布，保证位图 / 文字层几何与之一致 */
                key={`${currentPage}-${rotation}`}
                pdfDocument={pdfDoc}
                pageNumber={currentPage}
                scale={isMobile ? Math.min(scale, 1.05) : scale}
                canvasFilter={pdfCanvasFilter}
                rotation={rotation}
                highlightQuery={highlightQuery}
                annotations={pageAnnotations}
                paragraphs={pageParagraphs}
                translations={translations}
                selectedParagraphId={selectedParagraphId}
                activeTool={activeTool}
                activeColor={activeColor}
                showInlineOverlay={
                  viewMode === 'bilingual-overlay' || settings.showInlineTranslationOverlay
                }
                onTextSelected={setSelection}
                onCreateAreaAnnotation={(rect, type) => void handleCreateAreaAnnotation(rect, type)}
                onSelectAnnotation={(ann) => {
                  setSelectedAnnotationId(ann.id);
                  setSidebarTab('annotations');
                  if (isMobile) setMobileSheet('sidebar');
                  else setSidebarOpen(true);
                }}
                onSelectParagraph={(p) => {
                  setSelectedParagraphId(p.id);
                  setRightTab('paragraph');
                  if (isMobile) setMobileSheet('translation');
                  else setRightPanelOpen(true);
                }}
                onTranslateParagraph={(p) => {
                  setRightTab('paragraph');
                  if (isMobile) setMobileSheet('translation');
                  else setRightPanelOpen(true);
                  void runParagraphTranslation(p);
                }}
                /* ---------------- StarNote：墨迹 / 图层 / 留白 ---------------- */
                inkStrokes={pageStarNotes.inkStrokes}
                onAddInkStroke={(draft) => handleAddInkStroke(draft, currentPage)}
                marginConfig={features.pdfMarginExpand ? marginConfig : undefined}
                layers={features.noteLayers ? noteLayers : undefined}
                activeLayerId={activeLayerId}
                activeBrush={activeBrush}
                activePenColor={activePenColor}
                activePenWidth={activePenWidth}
                activePenOpacity={activePenOpacity}
                onDeleteInkStroke={handleDeleteInkStroke}
                onBatchUpdateInkStrokes={handleBatchUpdateInkStrokes}
                /* ---------------- StarNote：背书胶带 ---------------- */
                studyTapes={pageStarNotes.studyTapes}
                activeTapeStyle={activeTapeStyle}
                onAddStudyTape={(rect) => handleAddStudyTape(rect, currentPage)}
                onToggleTapeReveal={handleToggleStudyTape}
                onDeleteStudyTape={handleDeleteStudyTape}
                /* ---------------- StarNote：图形 / 文本框 / 贴纸 ---------------- */
                shapes={pageStarNotes.shapes}
                activeShapeKind={activeShapeKind}
                onAddShape={(rect, kind) => handleAddShape(rect, kind, currentPage)}
                onDeleteShape={handleDeleteShape}
                onBatchUpdateShapes={handleBatchUpdateShapes}
                textBoxes={pageStarNotes.textBoxes}
                onAddTextBox={(x, y) => handleAddTextBox(x, y, currentPage)}
                onUpdateTextBox={handleUpdateTextBox}
                onDeleteTextBox={handleDeleteTextBox}
                stickers={pageStarNotes.stickers}
                activeSticker={activeSticker}
                onAddSticker={(x, y) => handleAddSticker(x, y, currentPage)}
                onMoveSticker={handleMoveSticker}
                onDeleteSticker={handleDeleteSticker}
                /* ---------------- StarNote：激光笔 ---------------- */
                laserDurationMs={laserDurationMs}
              />

              {/* 双页对开：右半页（currentPage + 1） */}
              {nextSpreadPage !== null && (
                <PdfPageCanvas
                  key={`${nextSpreadPage}-${rotation}`}
                  pdfDocument={pdfDoc}
                  pageNumber={nextSpreadPage}
                  scale={scale}
                  canvasFilter={pdfCanvasFilter}
                  rotation={rotation}
                  highlightQuery={highlightQuery}
                  annotations={nextPageAnnotations}
                  paragraphs={nextPageParagraphs}
                  translations={translations}
                  selectedParagraphId={selectedParagraphId}
                  activeTool={activeTool}
                  activeColor={activeColor}
                  showInlineOverlay={
                    viewMode === 'bilingual-overlay' || settings.showInlineTranslationOverlay
                  }
                  onTextSelected={setSelection}
                  onCreateAreaAnnotation={(rect, type) =>
                    void handleCreateAreaAnnotation(rect, type, nextSpreadPage)
                  }
                  onSelectAnnotation={(ann) => {
                    setSelectedAnnotationId(ann.id);
                    setSidebarTab('annotations');
                    if (isMobile) setMobileSheet('sidebar');
                    else setSidebarOpen(true);
                  }}
                  onSelectParagraph={(p) => {
                    setSelectedParagraphId(p.id);
                    setRightTab('paragraph');
                    if (isMobile) setMobileSheet('translation');
                    else setRightPanelOpen(true);
                  }}
                  onTranslateParagraph={(p) => {
                    setRightTab('paragraph');
                    if (isMobile) setMobileSheet('translation');
                    else setRightPanelOpen(true);
                    void runParagraphTranslation(p);
                  }}
                  /* ---------------- StarNote：墨迹 / 图层 / 留白 ---------------- */
                  inkStrokes={nextPageStarNotes.inkStrokes}
                  onAddInkStroke={(draft) => handleAddInkStroke(draft, nextSpreadPage ?? currentPage)}
                  marginConfig={features.pdfMarginExpand ? marginConfig : undefined}
                  layers={features.noteLayers ? noteLayers : undefined}
                  activeLayerId={activeLayerId}
                  activeBrush={activeBrush}
                  activePenColor={activePenColor}
                  activePenWidth={activePenWidth}
                  activePenOpacity={activePenOpacity}
                  onDeleteInkStroke={handleDeleteInkStroke}
                  onBatchUpdateInkStrokes={handleBatchUpdateInkStrokes}
                  /* ---------------- StarNote：背书胶带 ---------------- */
                  studyTapes={nextPageStarNotes.studyTapes}
                  activeTapeStyle={activeTapeStyle}
                  onAddStudyTape={(rect) => handleAddStudyTape(rect, nextSpreadPage ?? currentPage)}
                  onToggleTapeReveal={handleToggleStudyTape}
                  onDeleteStudyTape={handleDeleteStudyTape}
                  /* ---------------- StarNote：图形 / 文本框 / 贴纸 ---------------- */
                  shapes={nextPageStarNotes.shapes}
                  activeShapeKind={activeShapeKind}
                  onAddShape={(rect, kind) =>
                    handleAddShape(rect, kind, nextSpreadPage ?? currentPage)
                  }
                  onDeleteShape={handleDeleteShape}
                  onBatchUpdateShapes={handleBatchUpdateShapes}
                  textBoxes={nextPageStarNotes.textBoxes}
                  onAddTextBox={(x, y) => handleAddTextBox(x, y, nextSpreadPage ?? currentPage)}
                  onUpdateTextBox={handleUpdateTextBox}
                  onDeleteTextBox={handleDeleteTextBox}
                  stickers={nextPageStarNotes.stickers}
                  activeSticker={activeSticker}
                  onAddSticker={(x, y) => handleAddSticker(x, y, nextSpreadPage ?? currentPage)}
                  onMoveSticker={handleMoveSticker}
                  onDeleteSticker={handleDeleteSticker}
                  /* ---------------- StarNote：激光笔 ---------------- */
                  laserDurationMs={laserDurationMs}
                />
              )}
            </div>
          )}
        </main>

        {/* Desktop Right Translation Panel */}
        {!isMobile && rightPanelOpen && viewMode !== 'single' && (
          <aside className="w-[380px] shrink-0 border-l border-slate-800/80 bg-slate-900/90 xl:w-[420px]">
            <TranslationPanel
              activeTab={rightTab}
              onTabChange={setRightTab}
              docTitle={activeDoc?.title ?? '未打开文档'}
              currentPage={currentPage}
              pageParagraphs={pageParagraphs}
              allParagraphs={allParagraphs}
              translations={translations}
              translatingIds={translatingIds}
              selectedParagraphId={selectedParagraphId}
              fullDocProgress={fullDocProgress}
              onSelectParagraph={(p) => {
                setSelectedParagraphId(p.id);
                setCurrentPage(p.pageNumber);
              }}
              onTranslateParagraph={(p) => void runParagraphTranslation(p)}
              onRetranslateStrictly={(p, prev) => void runParagraphTranslation(p, prev)}
              onTranslateCurrentPage={() => void handleTranslateCurrentPage()}
              onStartFullDoc={() => void handleStartFullDoc()}
              onPauseFullDoc={() => fullDocRef.current?.pause()}
              onResumeFullDoc={() => fullDocRef.current?.resume()}
              onCancelFullDoc={() => fullDocRef.current?.cancel()}
              onExportBilingualMarkdown={handleExportBilingualMarkdown}
              onExportBilingualHtml={handleExportBilingualHtml}
              onJumpToPage={(p) => setCurrentPage(p)}
              onOpenInterleavedView={() => {
                setViewMode('bilingual-interleaved');
                if (isMobile) setMobileSheet('none');
              }}
              config={settings.translation}
              digest={digest}
              onDigestChange={setDigest}
              qaMessages={qaMessages}
              onQaMessagesChange={setQaMessages}
              onExportStudyNote={handleExportStudyNote}
              comparisons={comparisons}
              comparingIds={comparingIds}
              onCompareParagraph={(p) => void handleCompareParagraph(p)}
              annotations={annotations}
              glossary={effectiveGlossary}
            />
          </aside>
        )}

        {/* Mobile / Android Slide-up Sheets */}
        {isMobile && mobileSheet !== 'none' && (
          <div className="fixed inset-0 z-30 flex flex-col justify-end bg-black/60 backdrop-blur-[1px]">
            <div className="flex h-[78dvh] w-full flex-col overflow-hidden rounded-t-2xl border-t border-slate-700 bg-slate-900 shadow-2xl">
              <div className="flex items-center justify-between border-b border-slate-800 px-4 py-2.5">
                <span className="text-xs font-semibold text-slate-200">
                  {mobileSheet === 'sidebar' ? '书库 / 批注 / 术语表' : '严谨翻译与 QA 审计'}
                </span>
                <button
                  type="button"
                  onClick={() => setMobileSheet('none')}
                  className="rounded-lg bg-slate-800 px-2.5 py-1 text-xs text-slate-300"
                >
                  收起
                </button>
              </div>
              <div className="min-h-0 flex-1 overflow-hidden">
                {mobileSheet === 'sidebar' ? (
                  <SidebarPanel
                    tab={sidebarTab}
                    onTabChange={setSidebarTab}
                    documents={documents}
                    activeDocId={activeDoc?.id ?? null}
                    onOpenLocalPdf={() => fileInputRef.current?.click()}
                    onLoadSample={() => void handleLoadSample()}
                    onOpenDocument={(id) => void handleOpenDocument(id)}
                    onDeleteDocument={(id) => void handleDeleteDocument(id)}
                    outline={outline}
                    currentPage={currentPage}
                    onJumpToPage={(p) => {
                      setCurrentPage(p);
                      setMobileSheet('none');
                    }}
                    annotations={annotations}
                    selectedAnnotationId={selectedAnnotationId}
                    onSelectAnnotation={(ann) => {
                      setSelectedAnnotationId(ann.id);
                      setCurrentPage(ann.pageNumber);
                      setMobileSheet('none');
                    }}
                    onChangeAnnotationComment={(id, c) => void handleChangeAnnotationComment(id, c)}
                    onChangeAnnotationColor={(id, c) => void handleChangeAnnotationColor(id, c)}
                    onChangeAnnotationTags={(id, tags) => void handleChangeAnnotationTags(id, tags)}
                    onDeleteAnnotation={(id) => void handleDeleteAnnotation(id)}
                    onExportAnnotationsMarkdown={handleExportAnnotationsMarkdown}
                    onExportAnnotationsJson={handleExportAnnotationsJson}
                    onImportAnnotations={(j) => void handleImportAnnotations(j)}
                    glossaryDocId={activeDoc?.id ?? null}
                    glossaryEntries={glossaryEntries}
                    onSaveGlossaryEntry={(e) => void handleSaveGlossaryEntry(e)}
                    onDeleteGlossaryEntry={(id) => void handleDeleteGlossaryEntry(id)}
                    pdfDocument={pdfDoc}
                    translatedPages={translatedPages}
                    allParagraphs={allParagraphs}
                    onExportAnkiCsv={handleExportAnkiCsv}
                    onExportStudyNote={handleExportStudyNote}
                    bookmarks={bookmarks}
                    readingStats={readingStats}
                    totalPages={pdfDoc?.numPages ?? 0}
                    onToggleCurrentBookmark={toggleBookmark}
                    onRenameBookmark={handleRenameBookmark}
                    onDeleteBookmark={handleDeleteBookmark}
                    vocabCards={vocabCards}
                    onUpdateVocabMastery={handleUpdateVocabMastery}
                    onDeleteVocabCard={handleDeleteVocabCard}
                    onExportVocabAnkiCsv={handleExportVocabAnkiCsv}
                    onClose={() => setMobileSheet('none')}
                  />
                ) : (
                  <TranslationPanel
                    activeTab={rightTab}
                    onTabChange={setRightTab}
                    docTitle={activeDoc?.title ?? '未打开文档'}
                    currentPage={currentPage}
                    pageParagraphs={pageParagraphs}
                    allParagraphs={allParagraphs}
                    translations={translations}
                    translatingIds={translatingIds}
                    selectedParagraphId={selectedParagraphId}
                    fullDocProgress={fullDocProgress}
                    onSelectParagraph={(p) => {
                      setSelectedParagraphId(p.id);
                      setCurrentPage(p.pageNumber);
                    }}
                    onTranslateParagraph={(p) => void runParagraphTranslation(p)}
                    onRetranslateStrictly={(p, prev) => void runParagraphTranslation(p, prev)}
                    onTranslateCurrentPage={() => void handleTranslateCurrentPage()}
                    onStartFullDoc={() => void handleStartFullDoc()}
                    onPauseFullDoc={() => fullDocRef.current?.pause()}
                    onResumeFullDoc={() => fullDocRef.current?.resume()}
                    onCancelFullDoc={() => fullDocRef.current?.cancel()}
                    onExportBilingualMarkdown={handleExportBilingualMarkdown}
                    onExportBilingualHtml={handleExportBilingualHtml}
                    onJumpToPage={(p) => {
                      setCurrentPage(p);
                      setMobileSheet('none');
                    }}
                    onOpenInterleavedView={() => {
                      setViewMode('bilingual-interleaved');
                      if (isMobile) setMobileSheet('none');
                    }}
                    config={settings.translation}
                    digest={digest}
                    onDigestChange={setDigest}
                    qaMessages={qaMessages}
                    onQaMessagesChange={setQaMessages}
                    onExportStudyNote={handleExportStudyNote}
                    comparisons={comparisons}
                    comparingIds={comparingIds}
                    onCompareParagraph={(p) => void handleCompareParagraph(p)}
                    annotations={annotations}
                    glossary={effectiveGlossary}
                  />
                )}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Mobile / Android Bottom Navigation Bar */}
      {isMobile && (
        <nav className="safe-bottom z-20 grid shrink-0 grid-cols-4 border-t border-slate-800 bg-slate-900/95 text-[11px] text-slate-300">
          <button
            type="button"
            onClick={() => {
              setSidebarTab('library');
              setMobileSheet(mobileSheet === 'sidebar' ? 'none' : 'sidebar');
            }}
            className="flex flex-col items-center gap-0.5 py-2 hover:text-white"
          >
            <BookOpen className="h-4 w-4" />
            <span>书库/批注</span>
          </button>
          <button
            type="button"
            onClick={() => setMobileSheet('none')}
            className={`flex flex-col items-center gap-0.5 py-2 ${
              mobileSheet === 'none' ? 'text-indigo-400' : 'hover:text-white'
            }`}
          >
            <Highlighter className="h-4 w-4" />
            <span>阅读</span>
          </button>
          <button
            type="button"
            onClick={() => setMobileSheet(mobileSheet === 'translation' ? 'none' : 'translation')}
            className={`flex flex-col items-center gap-0.5 py-2 ${
              mobileSheet === 'translation' ? 'text-indigo-400' : 'hover:text-white'
            }`}
          >
            <Languages className="h-4 w-4" />
            <span>翻译/QA</span>
          </button>
          <button
            type="button"
            onClick={() => setShowSettings(true)}
            className="flex flex-col items-center gap-0.5 py-2 hover:text-white"
          >
            <Settings className="h-4 w-4" />
            <span>设置</span>
          </button>
        </nav>
      )}

      {/* Full-Text Search Overlay (Ctrl+F) */}
      {searchOpen && (
        <SearchBar
          query={searchQuery}
          onQueryChange={setSearchQuery}
          caseSensitive={searchCaseSensitive}
          onToggleCaseSensitive={handleToggleCaseSensitive}
          matches={searchMatches}
          activeIndex={activeMatchIndex}
          onSelectMatch={gotoMatch}
          onPrev={handleSearchPrev}
          onNext={handleSearchNext}
          onClose={handleCloseSearch}
          isIndexing={indexingSearch}
        />
      )}

      {/* Selection Popover (Word Translation + Quick Annotation) */}
      {selection && (
        <SelectionPopover
          selection={selection}
          config={settings.translation}
          glossary={effectiveGlossary}
          cache={CACHE_PORT}
          defaultColor={activeColor}
          isMobile={isMobile}
          onAnnotate={(type, color, comment) => void handleCreateSelectionAnnotation(type, color, comment)}
          onAddGlossary={(src, tgt) => void handleAddGlossaryFromPopover(src, tgt)}
          onAddVocab={features.vocabularyBook ? handleAddVocabFromPopover : undefined}
          onClose={() => setSelection(null)}
        />
      )}

      {/* Settings Modal */}
      {showSettings && (
        <SettingsModal
          settings={settings}
          onChange={handleSettingsChange}
          onClose={() => setShowSettings(false)}
          onClearCache={handleClearCache}
          isSyncing={isSyncing}
          syncMessage={syncMessage}
          onTwoWaySync={handleTwoWaySync}
          onPushSync={handlePushSync}
          onPullSync={handlePullSync}
          onDownloadRemotePdf={handleDownloadRemotePdf}
          onExportFullBackup={() => void handleExportFullBackup()}
          onImportFullBackup={(json) => void handleImportFullBackup(json)}
        />
      )}

      {/* StarNote：图层与 PDF 页边留白弹层 */}
      {showLayersMargin && (
        <LayersMarginPopover
          layers={noteLayers}
          activeLayerId={activeLayerId}
          marginConfig={marginConfig}
          enableLayers={features.noteLayers}
          enableMargin={features.pdfMarginExpand}
          onSelectLayer={handleSelectLayer}
          onAddLayer={handleAddLayer}
          onToggleVisibility={handleToggleLayerVisibility}
          onToggleLock={handleToggleLayerLock}
          onDeleteLayer={handleDeleteLayer}
          onChangeMargin={handleChangeMarginConfig}
          onClose={() => setShowLayersMargin(false)}
        />
      )}

      {/* StarNote：课堂录音抽屉 */}
      {showAudioDrawer && activeDocId && (
        <AudioNotesDrawer
          docId={activeDocId}
          currentPage={currentPage}
          memos={audioMemos}
          onSaveMemo={handleSaveAudioMemo}
          onDeleteMemo={handleDeleteAudioMemo}
          onJumpToPage={(pageNumber) => setCurrentPage(pageNumber)}
          onClose={() => setShowAudioDrawer(false)}
        />
      )}

      {/* Status Toast */}
      {statusToast && (
        <div className="pointer-events-none fixed bottom-16 left-1/2 z-50 -translate-x-1/2 rounded-full border border-indigo-500/40 bg-slate-900/95 px-4 py-1.5 text-xs text-indigo-200 shadow-lg md:bottom-5">
          {statusToast}
        </div>
      )}
    </div>
  );
}
