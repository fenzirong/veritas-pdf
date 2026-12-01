/**
 * VeritasPDF — left sidebar shell.
 *
 * Six tabs, modelled on Zotero / PDF Expert's PDF reader sidebar:
 *   library     → document cards (open / sample / delete)
 *   thumbnails  → lazy page thumbnails with jump-to-page + annotation / translation badges
 *   outline     → collapsible PDF bookmark tree
 *   bookmarks   → page bookmarks + reading-duration / progress stats, inline-renamable labels
 *   annotations → colour + tag filtered, searchable annotation list with inline comments,
 *                 plus the <ImageClipsSection /> gallery when `screenshotClip` is enabled
 *   glossary    → embeds <GlossaryPanel />
 *   vocab       → embeds <VocabPanel /> (生词本列表 + 闪卡抽背)
 *
 * `library` and `outline` are always present; the other five are gated by
 * `FeatureFlags` so a stripped-down preset (see `services/featureFlags.ts`) can
 * hide whole panels without touching <App />.
 *
 * The component is fully controlled: all persistence and navigation live in <App />.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import {
  Bookmark,
  BookMarked,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Download,
  FileDown,
  FilePlus2,
  FileText,
  GraduationCap,
  Highlighter,
  LayoutGrid,
  Languages,
  ListTree,
  Loader2,
  NotebookPen,
  Pencil,
  Search,
  Sparkles,
  Tag,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type {
  AnnotationColor,
  AnnotationType,
  ExtractedParagraph,
  FeatureFlags,
  GlossaryEntry,
  OutlineItem,
  PdfAnnotation,
  PdfBookmark,
  PdfDocumentMeta,
  PdfImageClip,
  ReadingStats,
  SidebarTab,
  VocabCard,
  VocabMastery,
} from '../types';
import { estimateRemainingMinutes, formatReadingDuration } from '../services/bookmarkStatsService';
import { resolveFeatureFlags } from '../services/featureFlags';
import { GlossaryPanel } from './GlossaryPanel';
import { ImageClipsSection } from './ImageClipsSection';
import { ThumbnailsPanel } from './ThumbnailsPanel';
import { VocabPanel } from './VocabPanel';

export interface SidebarPanelProps {
  tab: SidebarTab;
  onTabChange: (tab: SidebarTab) => void;

  /* Library */
  documents: PdfDocumentMeta[];
  activeDocId: string | null;
  onOpenLocalPdf: () => void;
  onLoadSample: () => void;
  onOpenDocument: (docId: string) => void;
  onDeleteDocument: (docId: string) => void;

  /* Outline */
  outline: OutlineItem[];
  currentPage: number;
  onJumpToPage: (pageNumber: number) => void;

  /* Annotations */
  annotations: PdfAnnotation[];
  selectedAnnotationId: string | null;
  onSelectAnnotation: (annotation: PdfAnnotation) => void;
  onChangeAnnotationComment: (annotationId: string, comment: string) => void;
  onChangeAnnotationColor: (annotationId: string, color: AnnotationColor) => void;
  onDeleteAnnotation: (annotationId: string) => void;
  onExportAnnotationsMarkdown: () => void;
  onExportAnnotationsJson: () => void;
  onImportAnnotations: (json: string) => void;

  /* Glossary */
  glossaryDocId: string | null;
  glossaryEntries: GlossaryEntry[];
  onSaveGlossaryEntry: (entry: GlossaryEntry) => void;
  onDeleteGlossaryEntry: (id: string) => void;

  /* Thumbnails (optional — the tab degrades to an empty-state hint without a document) */
  pdfDocument?: PDFDocumentProxy | null;
  /** Pages that already have translations; drives the per-thumbnail 已译 badge. */
  translatedPages?: Set<number>;

  /* Academic export / tagging (optional) */
  /** Whole-document paragraphs, forwarded to <GlossaryPanel /> for term mining. */
  allParagraphs?: ExtractedParagraph[];
  onChangeAnnotationTags?: (annotationId: string, tags: string[]) => void;
  onExportAnkiCsv?: () => void;
  onExportStudyNote?: () => void;

  /** Mobile sheet close affordance. */
  onClose?: () => void;

  /* ---- 书签与阅读统计（可选：缺省时该书签页降级为说明 + 空列表） ---- */
  /** 当前文档的书签，渲染前按页码升序排序。 */
  bookmarks?: PdfBookmark[];
  /** 当前文档的阅读统计（时长 + 已访问页集合）。 */
  readingStats?: ReadingStats | null;
  /** 文档总页数，用于进度条与剩余时间估算。 */
  totalPages?: number;
  /** 添加 / 取消当前页书签（快捷键 B）。 */
  onToggleCurrentBookmark?: () => void;
  /** 重命名书签便签名；未提供时标签只读。 */
  onRenameBookmark?: (bookmarkId: string, label: string) => void;
  /** 删除书签；未提供时隐藏删除按钮。 */
  onDeleteBookmark?: (bookmarkId: string) => void;

  /* ---- 模块化功能开关（可选：缺省时全部按满配解析，行为与之前一致） ---- */
  /** 上层持久化的功能开关；缺省 / 字段缺失的项回落到 `DEFAULT_FEATURE_FLAGS`。 */
  features?: FeatureFlags;

  /* ---- 截图剪藏（可选：`screenshotClip` 开启且有值时嵌入批注页） ---- */
  /** 当前文档的图像摘录（公式 / 图表裁剪卡片）。 */
  imageClips?: PdfImageClip[];
  /** 改写某条摘录的说明文字。 */
  onUpdateClipCaption?: (clipId: string, caption: string) => void;
  /** 删除某条摘录。 */
  onDeleteClip?: (clipId: string) => void;

  /* ---- 生词本（可选：`vocabularyBook` 开启时出现该 Tab） ---- */
  /** 当前文档的生词卡片，通常是 `listVocabCards(docId)` 的结果。 */
  vocabCards?: VocabCard[];
  /** 循环切换某张卡片的掌握度。 */
  onUpdateVocabMastery?: (cardId: string, mastery: VocabMastery) => void;
  /** 删除某张生词卡片。 */
  onDeleteVocabCard?: (cardId: string) => void;
  /** 导出全部生词为 Anki 可导入的 CSV；文件生成与下载由上层负责。 */
  onExportVocabAnkiCsv?: () => void;
}

const TABS: ReadonlyArray<{ id: SidebarTab; label: string; Icon: typeof ListTree }> = [
  { id: 'library', label: '书库', Icon: BookMarked },
  { id: 'thumbnails', label: '缩略图', Icon: LayoutGrid },
  { id: 'outline', label: '大纲', Icon: ListTree },
  { id: 'bookmarks', label: '书签', Icon: Bookmark },
  { id: 'annotations', label: '批注', Icon: Highlighter },
  { id: 'glossary', label: '术语表', Icon: Languages },
  { id: 'vocab', label: '生词本', Icon: GraduationCap },
];

const COLOR_SWATCH: Record<AnnotationColor, string> = {
  yellow: '#f5c542',
  green: '#3ec48a',
  blue: '#4a9df5',
  pink: '#f068a0',
  purple: '#a679f2',
};

const TYPE_LABEL: Record<AnnotationType, string> = {
  highlight: '高亮',
  underline: '下划线',
  strikethrough: '删除线',
  area: '区域',
  note: '笔记',
};

const COLOR_ORDER: readonly AnnotationColor[] = ['yellow', 'green', 'blue', 'pink', 'purple'];

/** 书签列表的稳定空值（未传 `bookmarks` 时复用同一引用，避免 useMemo 每帧失效） */
const EMPTY_BOOKMARKS: PdfBookmark[] = [];

/** 生词卡片同理：未传 `vocabCards` 时给一个稳定空数组，避免每次渲染新建。 */
const EMPTY_VOCAB_CARDS: VocabCard[] = [];

/** 可选回调的稳定空实现：截图剪藏的回调未注入时不做事，也不新建函数引用。 */
const noop = (): void => {};

/**
 * Tab → 功能开关映射。
 * `library` / `outline` 是阅读器骨架，恒可见；其余五个由 `FeatureFlags` 决定。
 * 返回值 `null` 表示「恒可见」。
 */
function tabFlagFor(tab: SidebarTab): keyof FeatureFlags | null {
  switch (tab) {
    case 'thumbnails':
      return 'thumbnails';
    case 'bookmarks':
      return 'bookmarksAndStats';
    case 'glossary':
      return 'glossary';
    case 'vocab':
      return 'vocabularyBook';
    default:
      return null;
  }
}

/** 标签长度上限：徽章要能在一行里放下，且 Anki / Markdown 导出不会撑爆表格 */
const TAG_MAX_LENGTH = 24;

/** 规范化单个标签：折叠空白、去首尾、截断，空串返回 null */
function normalizeTag(raw: string): string | null {
  const clean = raw.replace(/\s+/g, ' ').trim().slice(0, TAG_MAX_LENGTH);
  return clean.length > 0 ? clean : null;
}

/** 追加标签（去重、忽略空值、保持既有顺序） */
function appendTag(tags: readonly string[], raw: string): string[] {
  const next = normalizeTag(raw);
  if (!next) return tags.slice();
  const exists = tags.some((tag) => tag.toLowerCase() === next.toLowerCase());
  return exists ? tags.slice() : [...tags, next];
}

/** 移除标签（大小写不敏感） */
function removeTag(tags: readonly string[], target: string): string[] {
  const needle = target.toLowerCase();
  return tags.filter((tag) => tag.toLowerCase() !== needle);
}

function formatRelativeTime(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return '—';
  const deltaSeconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  if (deltaSeconds < 60) return '刚刚';
  const minutes = Math.round(deltaSeconds / 60);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days} 天前`;
  return new Date(timestamp).toLocaleDateString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/* -------------------------------------------------------------------------- */
/* Library                                                                    */
/* -------------------------------------------------------------------------- */

interface LibraryTabProps {
  documents: PdfDocumentMeta[];
  activeDocId: string | null;
  onOpenLocalPdf: () => void;
  onLoadSample: () => void;
  onOpenDocument: (docId: string) => void;
  onDeleteDocument: (docId: string) => void;
}

function LibraryTab({
  documents,
  activeDocId,
  onOpenLocalPdf,
  onLoadSample,
  onOpenDocument,
  onDeleteDocument,
}: LibraryTabProps) {
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [loadingDocId, setLoadingDocId] = useState<string | null>(null);

  const handleOpen = (docId: string): void => {
    setLoadingDocId(docId);
    onOpenDocument(docId);
    window.setTimeout(() => setLoadingDocId((current) => (current === docId ? null : current)), 1200);
  };

  return (
    <div className="flex flex-col gap-3 p-3">
      <div className="flex flex-col gap-2">
        <button type="button" className="vp-btn vp-btn-primary w-full" onClick={onOpenLocalPdf}>
          <FilePlus2 size={15} aria-hidden />
          打开本地 PDF
        </button>
        <button type="button" className="vp-btn w-full" onClick={onLoadSample}>
          <Sparkles size={15} aria-hidden />
          加载内置学术示例论文
        </button>
      </div>

      <div className="flex items-center justify-between px-1 pt-1">
        <span className="vp-text-muted text-[11px] font-semibold tracking-wide uppercase">
          我的文档 ({documents.length})
        </span>
      </div>

      {documents.length === 0 ? (
        <p className="vp-text-muted px-1 text-xs leading-relaxed">
          书库为空。打开一份本地 PDF，或载入内置示例论文开始批注与翻译。
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {documents.map((doc) => {
            const isActive = doc.id === activeDocId;
            const progress =
              doc.pageCount > 0
                ? Math.min(100, Math.round(((doc.lastPage || 1) / doc.pageCount) * 100))
                : 0;
            const isDeleting = pendingDelete === doc.id;

            return (
              <li key={doc.id}>
                <div
                  className={`group rounded-xl border p-2.5 transition-colors ${
                    isActive ? 'vp-border vp-surface-2' : 'vp-border-soft vp-surface'
                  }`}
                  style={isActive ? { boxShadow: 'inset 2px 0 0 var(--vp-accent)' } : undefined}
                >
                  <div className="flex items-start gap-2">
                    <FileText
                      size={15}
                      className={`mt-0.5 shrink-0 ${isActive ? 'vp-accent-text' : 'vp-text-muted'}`}
                      aria-hidden
                    />
                    <button
                      type="button"
                      className="min-w-0 flex-1 text-left"
                      onClick={() => handleOpen(doc.id)}
                      title={doc.fileName}
                    >
                      <div className="vp-truncate-2 text-[13px] leading-snug font-medium">
                        {doc.title || doc.fileName}
                      </div>
                      <div className="vp-text-muted vp-tabular mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px]">
                        <span>
                          第 {Math.max(1, doc.lastPage)}/{doc.pageCount} 页
                        </span>
                        <span aria-hidden>·</span>
                        <span>{formatBytes(doc.fileSize)}</span>
                        <span aria-hidden>·</span>
                        <span>{formatRelativeTime(doc.lastOpenedAt)}</span>
                      </div>
                      <div className="vp-surface-3 mt-1.5 h-1 w-full overflow-hidden rounded-full">
                        <div
                          className="h-full rounded-full"
                          style={{ width: `${progress}%`, background: 'var(--vp-accent)' }}
                        />
                      </div>
                    </button>

                    <div className="flex shrink-0 items-center gap-1">
                      {loadingDocId === doc.id ? (
                        <Loader2 size={14} className="vp-text-muted animate-spin" aria-hidden />
                      ) : null}
                      {isDeleting ? (
                        <>
                          <button
                            type="button"
                            className="vp-btn vp-btn-danger vp-btn-icon"
                            title="确认删除"
                            onClick={() => {
                              setPendingDelete(null);
                              onDeleteDocument(doc.id);
                            }}
                          >
                            <Check size={14} aria-hidden />
                          </button>
                          <button
                            type="button"
                            className="vp-btn vp-btn-icon"
                            title="取消"
                            onClick={() => setPendingDelete(null)}
                          >
                            <X size={14} aria-hidden />
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="vp-btn vp-btn-ghost vp-btn-icon vp-text-muted opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
                          title="删除文档"
                          onClick={() => setPendingDelete(doc.id)}
                        >
                          <Trash2 size={14} aria-hidden />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Outline                                                                    */
/* -------------------------------------------------------------------------- */

interface OutlineNodeProps {
  item: OutlineItem;
  depth: number;
  currentPage: number;
  onJumpToPage: (pageNumber: number) => void;
}

function OutlineNode({ item, depth, currentPage, onJumpToPage }: OutlineNodeProps) {
  const [expanded, setExpanded] = useState(depth < 2);
  const hasChildren = item.children.length > 0;
  const isCurrent = item.pageNumber !== null && item.pageNumber === currentPage;

  return (
    <li>
      <div
        className="flex items-start gap-1 rounded-md py-1 pr-1 transition-colors"
        style={{ paddingLeft: `${depth * 12 + 4}px` }}
      >
        {hasChildren ? (
          <button
            type="button"
            className="vp-text-muted mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded hover:bg-[var(--vp-surface-2)]"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            aria-label={expanded ? '折叠' : '展开'}
          >
            {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </button>
        ) : (
          <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center">
            <span
              className="block h-1 w-1 rounded-full"
              style={{ background: 'var(--vp-text-muted)' }}
            />
          </span>
        )}

        <button
          type="button"
          disabled={item.pageNumber === null}
          onClick={() => {
            if (item.pageNumber !== null) onJumpToPage(item.pageNumber);
          }}
          className={`min-w-0 flex-1 rounded text-left text-[12.5px] leading-snug transition-colors ${
            item.pageNumber === null ? 'cursor-default' : 'hover:text-[var(--vp-accent-text)]'
          }`}
          style={isCurrent ? { color: 'var(--vp-accent-text)', fontWeight: 600 } : undefined}
          title={item.title}
        >
          {item.title}
        </button>

        {item.pageNumber !== null ? (
          <span className="vp-chip vp-tabular shrink-0">{item.pageNumber}</span>
        ) : null}
      </div>

      {hasChildren && expanded ? (
        <ul>
          {item.children.map((child, index) => (
            <OutlineNode
              key={`${child.title}-${child.pageNumber ?? 'x'}-${index}`}
              item={child}
              depth={depth + 1}
              currentPage={currentPage}
              onJumpToPage={onJumpToPage}
            />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

interface OutlineTabProps {
  outline: OutlineItem[];
  currentPage: number;
  onJumpToPage: (pageNumber: number) => void;
}

function OutlineTab({ outline, currentPage, onJumpToPage }: OutlineTabProps) {
  if (outline.length === 0) {
    return (
      <p className="vp-text-muted p-4 text-xs leading-relaxed">
        该 PDF 没有内嵌书签（Outline）。可使用页码跳转或右侧段落面板定位内容。
      </p>
    );
  }

  return (
    <div className="p-2">
      <ul className="flex flex-col gap-0.5">
        {outline.map((item, index) => (
          <OutlineNode
            key={`${item.title}-${index}`}
            item={item}
            depth={0}
            currentPage={currentPage}
            onJumpToPage={onJumpToPage}
          />
        ))}
      </ul>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Annotations                                                                */
/* -------------------------------------------------------------------------- */

interface AnnotationCardProps {
  annotation: PdfAnnotation;
  selected: boolean;
  onSelect: () => void;
  onChangeComment: (comment: string) => void;
  onChangeColor: (color: AnnotationColor) => void;
  onJumpToPage: (pageNumber: number) => void;
  onDelete: () => void;
  /** 标签编辑：未提供回调时标签只读展示 */
  onChangeTags?: (tags: string[]) => void;
}

function AnnotationCard({
  annotation,
  selected,
  onSelect,
  onChangeComment,
  onChangeColor,
  onJumpToPage,
  onDelete,
  onChangeTags,
}: AnnotationCardProps) {
  const [comment, setComment] = useState(annotation.comment);
  const [editing, setEditing] = useState(false);
  const [tagDraft, setTagDraft] = useState('');
  const committed = useRef(annotation.comment);

  useEffect(() => {
    committed.current = annotation.comment;
    setComment(annotation.comment);
  }, [annotation.comment, annotation.id]);

  const commit = (): void => {
    setEditing(false);
    if (comment !== committed.current) {
      committed.current = comment;
      onChangeComment(comment);
    }
  };

  const canEditTags = typeof onChangeTags === 'function';

  const commitTagDraft = (): void => {
    if (!canEditTags) return;
    const next = appendTag(annotation.tags, tagDraft);
    setTagDraft('');
    if (next.length !== annotation.tags.length) onChangeTags(next);
  };

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onSelect();
        }
      }}
      className={`cursor-pointer rounded-xl border p-2.5 text-left transition-colors ${
        selected ? 'vp-border vp-surface-2' : 'vp-border-soft vp-surface'
      }`}
      style={selected ? { boxShadow: 'inset 2px 0 0 var(--vp-accent)' } : undefined}
    >
      <div className="flex items-center gap-1.5">
        <span
          className="h-2.5 w-2.5 shrink-0 rounded-full"
          style={{ background: COLOR_SWATCH[annotation.color] }}
          aria-hidden
        />
        <span className="vp-text-muted text-[11px] font-medium">
          {TYPE_LABEL[annotation.type]}
        </span>
        <button
          type="button"
          className="vp-chip vp-tabular ml-auto hover:text-[var(--vp-accent-text)]"
          onClick={(event) => {
            event.stopPropagation();
            onJumpToPage(annotation.pageNumber);
          }}
          title="跳转到该页"
        >
          p.{annotation.pageNumber}
        </button>
        <button
          type="button"
          className="vp-btn vp-btn-ghost vp-btn-icon vp-text-muted"
          onClick={(event) => {
            event.stopPropagation();
            onDelete();
          }}
          title="删除批注"
        >
          <Trash2 size={13} aria-hidden />
        </button>
      </div>

      {annotation.selectedText ? (
        <p
          className="vp-truncate-2 mt-1.5 text-[12.5px] leading-snug"
          style={{ borderLeft: `2px solid ${COLOR_SWATCH[annotation.color]}`, paddingLeft: 6 }}
        >
          {annotation.selectedText}
        </p>
      ) : null}

      <div className="mt-2" onClick={(event) => event.stopPropagation()}>
        {editing ? (
          <textarea
            autoFocus
            className="vp-textarea text-[12px]"
            rows={2}
            value={comment}
            placeholder="添加你的批注…"
            onChange={(event) => setComment(event.target.value)}
            onBlur={commit}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                commit();
              }
              if (event.key === 'Escape') {
                setComment(committed.current);
                setEditing(false);
              }
            }}
          />
        ) : (
          <button
            type="button"
            className="vp-surface-2 flex w-full items-start gap-1.5 rounded-lg px-2 py-1.5 text-left text-[12px] leading-snug"
            onClick={() => setEditing(true)}
          >
            <Pencil size={11} className="vp-text-muted mt-0.5 shrink-0" aria-hidden />
            <span className={comment ? '' : 'vp-text-muted'}>{comment || '添加批注…'}</span>
          </button>
        )}

        <div className="mt-1.5 flex items-center gap-1">
          {COLOR_ORDER.map((color) => (
            <button
              key={color}
              type="button"
              aria-label={`改为 ${color}`}
              className="h-3.5 w-3.5 rounded-full border transition-transform hover:scale-110"
              style={{
                background: COLOR_SWATCH[color],
                borderColor: annotation.color === color ? 'var(--vp-text)' : 'transparent',
              }}
              onClick={() => onChangeColor(color)}
            />
          ))}
        </div>

        {/* 标签：芯片 + 行内快速添加 */}
        {annotation.tags.length > 0 || canEditTags ? (
          <div className="mt-1.5 flex flex-wrap items-center gap-1">
            {annotation.tags.map((tag) => (
              <span
                key={tag}
                className="vp-chip gap-0.5 py-0 text-[10.5px] leading-4"
                title={`标签：${tag}`}
              >
                <Tag size={9} className="opacity-60" aria-hidden />
                <span className="max-w-[9rem] truncate">{tag}</span>
                {canEditTags ? (
                  <button
                    type="button"
                    aria-label={`移除标签 ${tag}`}
                    className="ml-0.5 rounded-full px-0.5 leading-none opacity-60 transition-opacity hover:opacity-100"
                    onClick={() => onChangeTags(removeTag(annotation.tags, tag))}
                  >
                    <X size={9} aria-hidden />
                  </button>
                ) : null}
              </span>
            ))}

            {canEditTags ? (
              <input
                className="vp-input h-5 w-[5.5rem] px-1.5 py-0 text-[10.5px]"
                placeholder="+ 标签"
                value={tagDraft}
                maxLength={TAG_MAX_LENGTH}
                aria-label={`为第 ${annotation.pageNumber} 页的批注添加标签`}
                onChange={(event) => setTagDraft(event.target.value)}
                onBlur={commitTagDraft}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    commitTagDraft();
                  }
                  if (event.key === 'Escape') {
                    event.preventDefault();
                    setTagDraft('');
                  }
                }}
              />
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

interface AnnotationsTabProps {
  annotations: PdfAnnotation[];
  selectedAnnotationId: string | null;
  onSelectAnnotation: (annotation: PdfAnnotation) => void;
  onChangeAnnotationComment: (annotationId: string, comment: string) => void;
  onChangeAnnotationColor: (annotationId: string, color: AnnotationColor) => void;
  onChangeAnnotationTags?: (annotationId: string, tags: string[]) => void;
  onDeleteAnnotation: (annotationId: string) => void;
  onJumpToPage: (pageNumber: number) => void;
  onExportAnnotationsMarkdown: () => void;
  onExportAnnotationsJson: () => void;
  onImportAnnotations: (json: string) => void;
  onExportStudyNote?: () => void;
  onExportAnkiCsv?: () => void;
  /** 截图剪藏：仅在 `screenshotClip` 开启且上层确实传了数组时才有值。 */
  imageClips?: PdfImageClip[];
  onUpdateClipCaption?: (clipId: string, caption: string) => void;
  onDeleteClip?: (clipId: string) => void;
}

function AnnotationsTab({
  annotations,
  selectedAnnotationId,
  onSelectAnnotation,
  onChangeAnnotationComment,
  onChangeAnnotationColor,
  onChangeAnnotationTags,
  onDeleteAnnotation,
  onJumpToPage,
  onExportAnnotationsMarkdown,
  onExportAnnotationsJson,
  onImportAnnotations,
  onExportStudyNote,
  onExportAnkiCsv,
  imageClips,
  onUpdateClipCaption,
  onDeleteClip,
}: AnnotationsTabProps) {
  const [colorFilter, setColorFilter] = useState<AnnotationColor | 'all'>('all');
  const [tagFilter, setTagFilter] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [importError, setImportError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return annotations.filter((annotation) => {
      if (colorFilter !== 'all' && annotation.color !== colorFilter) return false;
      if (tagFilter !== null) {
        const active = tagFilter.toLowerCase();
        if (!annotation.tags.some((tag) => tag.toLowerCase() === active)) return false;
      }
      if (!needle) return true;
      return (
        annotation.selectedText.toLowerCase().includes(needle) ||
        annotation.comment.toLowerCase().includes(needle) ||
        annotation.tags.some((tag) => tag.toLowerCase().includes(needle))
      );
    });
  }, [annotations, colorFilter, tagFilter, query]);

  /** 标签 → 出现次数，按次数降序（同次数按字典序），用于内联筛选行 */
  const tagCounts = useMemo(() => {
    const counts = new Map<string, { label: string; count: number }>();
    for (const annotation of annotations) {
      for (const tag of annotation.tags) {
        const key = tag.toLowerCase();
        const existing = counts.get(key);
        if (existing) existing.count += 1;
        else counts.set(key, { label: tag, count: 1 });
      }
    }
    return Array.from(counts.values()).sort((a, b) =>
      b.count !== a.count ? b.count - a.count : a.label.localeCompare(b.label, 'zh-CN'),
    );
  }, [annotations]);

  const colorCounts = useMemo(() => {
    const counts: Record<AnnotationColor, number> = {
      yellow: 0,
      green: 0,
      blue: 0,
      pink: 0,
      purple: 0,
    };
    for (const annotation of annotations) counts[annotation.color] += 1;
    return counts;
  }, [annotations]);

  const handleImportFile = async (file: File): Promise<void> => {
    try {
      const text = await file.text();
      onImportAnnotations(text);
      setImportError(null);
    } catch (error) {
      setImportError(error instanceof Error ? error.message : '导入失败：文件无法解析。');
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        className="flex flex-col gap-2 border-b p-2.5"
        style={{ borderColor: 'var(--vp-border-soft)' }}
      >
        <div className="relative">
          <Search
            size={13}
            className="vp-text-muted pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2"
            aria-hidden
          />
          <input
            className="vp-input pl-7 text-[12px]"
            placeholder="搜索批注文本或评论…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>

        <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            className="vp-chip"
            style={
              colorFilter === 'all'
                ? { borderColor: 'var(--vp-accent)', color: 'var(--vp-accent-text)' }
                : undefined
            }
            onClick={() => setColorFilter('all')}
          >
            全部 {annotations.length}
          </button>
          {COLOR_ORDER.map((color) => (
            <button
              key={color}
              type="button"
              className="vp-chip"
              style={
                colorFilter === color
                  ? { borderColor: COLOR_SWATCH[color], color: 'var(--vp-text)' }
                  : undefined
              }
              onClick={() => setColorFilter((current) => (current === color ? 'all' : color))}
              title={`仅看 ${color}`}
            >
              <span
                className="h-2 w-2 rounded-full"
                style={{ background: COLOR_SWATCH[color] }}
                aria-hidden
              />
              {colorCounts[color]}
            </button>
          ))}
        </div>

        {/* 标签筛选：一键按标签收敛列表 */}
        {tagCounts.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1" role="group" aria-label="按标签筛选">
            <Tag size={11} className="vp-text-muted shrink-0" aria-hidden />
            {tagCounts.map(({ label, count }) => {
              const active = tagFilter !== null && tagFilter.toLowerCase() === label.toLowerCase();
              return (
                <button
                  key={label}
                  type="button"
                  className="vp-chip text-[10.5px]"
                  aria-pressed={active}
                  style={
                    active
                      ? {
                          borderColor: 'var(--vp-accent)',
                          color: 'var(--vp-accent-text)',
                          background: 'color-mix(in srgb, var(--vp-accent) 14%, transparent)',
                        }
                      : undefined
                  }
                  onClick={() =>
                    setTagFilter((current) =>
                      current !== null && current.toLowerCase() === label.toLowerCase()
                        ? null
                        : label,
                    )
                  }
                  title={`仅看标签「${label}」`}
                >
                  <span className="max-w-[7rem] truncate">{label}</span>
                  <span className="vp-tabular opacity-70">{count}</span>
                </button>
              );
            })}
            {tagFilter !== null ? (
              <button
                type="button"
                className="vp-btn vp-btn-ghost vp-btn-icon vp-text-muted h-5 w-5"
                onClick={() => setTagFilter(null)}
                aria-label="清除标签筛选"
                title="清除标签筛选"
              >
                <X size={11} aria-hidden />
              </button>
            ) : null}
          </div>
        ) : null}

        <div className="grid grid-cols-3 gap-1">
          <button
            type="button"
            className="vp-btn text-[11px]"
            disabled={annotations.length === 0}
            onClick={onExportAnnotationsMarkdown}
            title="导出为 Markdown"
          >
            <Download size={12} aria-hidden />
            MD
          </button>
          <button
            type="button"
            className="vp-btn text-[11px]"
            disabled={annotations.length === 0}
            onClick={onExportAnnotationsJson}
            title="导出为 JSON"
          >
            <Download size={12} aria-hidden />
            JSON
          </button>
          <button
            type="button"
            className="vp-btn text-[11px]"
            onClick={() => fileInputRef.current?.click()}
            title="从 JSON 导入批注"
          >
            <Upload size={12} aria-hidden />
            导入
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="application/json,.json"
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file) void handleImportFile(file);
            }}
          />
        </div>

        {/* 学术沉淀：精读笔记 / Anki 卡片 */}
        {onExportStudyNote || onExportAnkiCsv ? (
          <div className="grid grid-cols-2 gap-1">
            {onExportStudyNote ? (
              <button
                type="button"
                className="vp-btn text-[11px]"
                onClick={onExportStudyNote}
                title="导出精读笔记：速览 + 批注 + 术语，可直接放进 Obsidian / MarginNote"
              >
                <NotebookPen size={12} aria-hidden />
                导出精读笔记 (.md)
              </button>
            ) : null}
            {onExportAnkiCsv ? (
              <button
                type="button"
                className="vp-btn text-[11px]"
                onClick={onExportAnkiCsv}
                title="导出 Anki 可导入的 CSV（术语 + 批注，UTF-8 BOM）"
              >
                <FileDown size={12} aria-hidden />
                导出 Anki (.csv)
              </button>
            ) : null}
          </div>
        ) : null}

        {importError ? (
          <p className="text-[11px]" style={{ color: 'var(--vp-danger)' }}>
            {importError}
          </p>
        ) : null}
      </div>

      <div className="vp-scroll min-h-0 flex-1 overflow-y-auto p-2">
        {/* 截图剪藏画廊：公式 / 图表裁剪卡片排在批注列表之上 */}
        {imageClips ? (
          <div className="mb-2">
            <ImageClipsSection
              clips={imageClips}
              onJumpToPage={onJumpToPage}
              onUpdateCaption={onUpdateClipCaption ?? noop}
              onDeleteClip={onDeleteClip ?? noop}
            />
          </div>
        ) : null}

        {filtered.length === 0 ? (
          <p className="vp-text-muted p-2 text-xs leading-relaxed">
            {annotations.length === 0
              ? '暂无批注。在页面上选中文字，或用「区域 / 笔记」工具框选后即可批注。'
              : '没有符合条件的批注。'}
          </p>
        ) : (
          <ul className="flex flex-col gap-2">
            {filtered.map((annotation) => (
              <li key={annotation.id}>
                <AnnotationCard
                  annotation={annotation}
                  selected={annotation.id === selectedAnnotationId}
                  onSelect={() => onSelectAnnotation(annotation)}
                  onChangeComment={(comment) => onChangeAnnotationComment(annotation.id, comment)}
                  onChangeColor={(color) => onChangeAnnotationColor(annotation.id, color)}
                  onChangeTags={
                    onChangeAnnotationTags
                      ? (tags) => onChangeAnnotationTags(annotation.id, tags)
                      : undefined
                  }
                  onJumpToPage={onJumpToPage}
                  onDelete={() => onDeleteAnnotation(annotation.id)}
                />
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Bookmarks                                                                  */
/* -------------------------------------------------------------------------- */

/** 剩余分钟数 → 人类可读；`0` 视作已读完全文。 */
function formatRemainingMinutes(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes <= 0) return '已读完';
  const total = Math.round(minutes);
  if (total < 60) return `${total} 分钟`;
  const hours = Math.floor(total / 60);
  const rest = total % 60;
  return rest > 0 ? `${hours} 小时 ${rest} 分` : `${hours} 小时`;
}

interface BookmarkRowProps {
  bookmark: PdfBookmark;
  active: boolean;
  onJump: () => void;
  /** 未提供时标签只读，点击标签即跳转 */
  onRename?: (label: string) => void;
  onDelete?: () => void;
}

function BookmarkRow({ bookmark, active, onJump, onRename, onDelete }: BookmarkRowProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(bookmark.label);
  const committed = useRef(bookmark.label);

  useEffect(() => {
    committed.current = bookmark.label;
    setDraft(bookmark.label);
    setEditing(false);
  }, [bookmark.label, bookmark.id]);

  const commit = (): void => {
    setEditing(false);
    const next = draft.trim();
    if (!next) {
      setDraft(committed.current);
      return;
    }
    if (next === committed.current) return;
    committed.current = next;
    onRename?.(next);
  };

  return (
    <div
      className={`group rounded-lg border px-2 py-1.5 transition-colors ${
        active ? 'vp-border vp-surface-2' : 'vp-border-soft vp-surface'
      }`}
      style={active ? { boxShadow: 'inset 2px 0 0 var(--vp-accent)' } : undefined}
    >
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          className="vp-chip vp-tabular shrink-0 hover:text-[var(--vp-accent-text)]"
          onClick={onJump}
          title={`跳转到第 ${bookmark.pageNumber} 页`}
        >
          P{bookmark.pageNumber}
        </button>

        {editing ? (
          <input
            autoFocus
            className="vp-input h-6 min-w-0 flex-1 px-1.5 py-0 text-[12px]"
            value={draft}
            maxLength={80}
            aria-label={`重命名书签 ${bookmark.label}`}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={commit}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                commit();
              }
              if (event.key === 'Escape') {
                event.preventDefault();
                setDraft(committed.current);
                setEditing(false);
              }
            }}
          />
        ) : (
          <button
            type="button"
            className="min-w-0 flex-1 truncate rounded text-left text-[12.5px] leading-snug hover:text-[var(--vp-accent-text)]"
            title={onRename ? `${bookmark.label}（点击重命名）` : bookmark.label}
            onClick={onRename ? () => setEditing(true) : onJump}
          >
            {bookmark.label}
          </button>
        )}

        {onRename && !editing ? (
          <button
            type="button"
            className="vp-btn vp-btn-ghost vp-btn-icon vp-text-muted opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
            title="重命名书签"
            aria-label={`重命名书签 ${bookmark.label}`}
            onClick={() => setEditing(true)}
          >
            <Pencil size={12} aria-hidden />
          </button>
        ) : null}

        {onDelete ? (
          <button
            type="button"
            className="vp-btn vp-btn-ghost vp-btn-icon vp-text-muted"
            title="删除书签"
            aria-label={`删除书签 ${bookmark.label}`}
            onClick={onDelete}
          >
            <Trash2 size={12} aria-hidden />
          </button>
        ) : null}
      </div>
    </div>
  );
}

interface BookmarksTabProps {
  bookmarks: PdfBookmark[];
  readingStats?: ReadingStats | null;
  totalPages?: number;
  currentPage: number;
  onToggleCurrentBookmark?: () => void;
  onRenameBookmark?: (bookmarkId: string, label: string) => void;
  onDeleteBookmark?: (bookmarkId: string) => void;
  onJumpToPage: (pageNumber: number) => void;
}

function BookmarksTab({
  bookmarks,
  readingStats,
  totalPages,
  currentPage,
  onToggleCurrentBookmark,
  onRenameBookmark,
  onDeleteBookmark,
  onJumpToPage,
}: BookmarksTabProps) {
  const sorted = useMemo(
    () =>
      bookmarks
        .slice()
        .sort(
          (a, b) =>
            a.pageNumber - b.pageNumber || a.createdAt - b.createdAt || a.id.localeCompare(b.id),
        ),
    [bookmarks],
  );

  const totalPageCount =
    typeof totalPages === 'number' && Number.isFinite(totalPages)
      ? Math.max(0, Math.trunc(totalPages))
      : 0;
  const stats = readingStats ?? null;
  const visitedRaw = stats ? stats.visitedPages.length : 0;
  const visitedCount = totalPageCount > 0 ? Math.min(visitedRaw, totalPageCount) : visitedRaw;
  const visitedPercent = totalPageCount > 0 ? Math.round((visitedCount / totalPageCount) * 100) : 0;
  const remainingMinutes = totalPageCount > 0 ? estimateRemainingMinutes(totalPageCount, visitedCount) : 0;
  const showStatsCard = stats !== null && totalPageCount > 0;
  const isCurrentBookmarked = sorted.some((bookmark) => bookmark.pageNumber === currentPage);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        className="flex shrink-0 flex-col gap-2 border-b p-2.5"
        style={{ borderColor: 'var(--vp-border-soft)' }}
      >
        {showStatsCard && stats ? (
          <section
            className="rounded-xl border p-2.5"
            style={{ borderColor: 'var(--vp-border-soft)', background: 'var(--vp-surface-2)' }}
            aria-label="阅读进度与时长统计"
          >
            <div className="flex items-center gap-1">
              <Clock size={12} className="vp-text-muted shrink-0" aria-hidden />
              <span className="vp-text-muted text-[10px] font-semibold tracking-wide uppercase">
                阅读统计
              </span>
              <span className="vp-text-muted vp-tabular ml-auto text-[10px]">
                最近 {formatRelativeTime(stats.lastActiveAt)}
              </span>
            </div>

            <div className="mt-2 grid grid-cols-2 gap-1.5">
              <div>
                <p className="vp-text-muted text-[10px]">阅读时长</p>
                <p className="vp-tabular mt-0.5 text-[14px] leading-tight font-semibold">
                  {formatReadingDuration(stats.totalSeconds)}
                </p>
              </div>
              <div>
                <p className="vp-text-muted text-[10px]">预计剩余</p>
                <p
                  className="vp-tabular mt-0.5 text-[14px] leading-tight font-semibold"
                  style={{ color: remainingMinutes > 0 ? 'var(--vp-accent-text)' : 'var(--vp-ok)' }}
                  title="按每页词量与平均阅读速度估算"
                >
                  {formatRemainingMinutes(remainingMinutes)}
                </p>
              </div>
            </div>

            <div className="mt-2">
              <div className="flex items-center justify-between gap-2 text-[10px]">
                <span className="vp-text-muted">已读页数</span>
                <span className="vp-text-muted vp-tabular">
                  {visitedCount}/{totalPageCount} · {visitedPercent}%
                </span>
              </div>
              <div
                className="mt-1 h-1.5 w-full overflow-hidden rounded-full"
                style={{ background: 'var(--vp-surface-3)' }}
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={visitedPercent}
                aria-label="已读页数进度"
              >
                <div
                  className="h-full rounded-full transition-[width] duration-300 ease-out"
                  style={{ width: `${visitedPercent}%`, background: 'var(--vp-accent)' }}
                />
              </div>
            </div>
          </section>
        ) : null}

        {onToggleCurrentBookmark ? (
          <button
            type="button"
            className="vp-btn vp-btn-primary w-full"
            onClick={onToggleCurrentBookmark}
            title="快捷键 B：在当前页添加 / 取消书签"
          >
            <Bookmark size={15} aria-hidden />
            {isCurrentBookmarked ? '取消当前页书签 (B)' : '添加当前页书签 (B)'}
          </button>
        ) : null}
      </div>

      <div className="vp-scroll min-h-0 flex-1 overflow-y-auto p-2">
        <div className="mb-1.5 flex items-center justify-between px-0.5">
          <p className="vp-text-muted text-[10px] font-semibold tracking-wide uppercase">书签列表</p>
          <p className="vp-text-muted vp-tabular text-[10px]">{sorted.length} 条</p>
        </div>

        {sorted.length === 0 ? (
          <p className="vp-text-muted p-2 text-xs leading-relaxed">
            还没有书签。翻到想标记的页，按 B 或点上方按钮即可添加；书签名可点击后直接改写。
          </p>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {sorted.map((bookmark) => (
              <li key={bookmark.id}>
                <BookmarkRow
                  bookmark={bookmark}
                  active={bookmark.pageNumber === currentPage}
                  onJump={() => onJumpToPage(bookmark.pageNumber)}
                  onRename={
                    onRenameBookmark
                      ? (label) => onRenameBookmark(bookmark.id, label)
                      : undefined
                  }
                  onDelete={
                    onDeleteBookmark ? () => onDeleteBookmark(bookmark.id) : undefined
                  }
                />
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Sidebar                                                                    */
/* -------------------------------------------------------------------------- */

export function SidebarPanel({
  tab,
  onTabChange,
  documents,
  activeDocId,
  onOpenLocalPdf,
  onLoadSample,
  onOpenDocument,
  onDeleteDocument,
  outline,
  currentPage,
  onJumpToPage,
  annotations,
  selectedAnnotationId,
  onSelectAnnotation,
  onChangeAnnotationComment,
  onChangeAnnotationColor,
  onDeleteAnnotation,
  onExportAnnotationsMarkdown,
  onExportAnnotationsJson,
  onImportAnnotations,
  glossaryDocId,
  glossaryEntries,
  onSaveGlossaryEntry,
  onDeleteGlossaryEntry,
  pdfDocument,
  translatedPages,
  allParagraphs,
  onChangeAnnotationTags,
  onExportAnkiCsv,
  onExportStudyNote,
  onClose,
  bookmarks,
  readingStats,
  totalPages,
  onToggleCurrentBookmark,
  onRenameBookmark,
  onDeleteBookmark,
  features,
  imageClips,
  onUpdateClipCaption,
  onDeleteClip,
  vocabCards,
  onUpdateVocabMastery,
  onDeleteVocabCard,
  onExportVocabAnkiCsv,
}: SidebarPanelProps) {
  /** 缩略图徽章需要稳定引用：未传时给一个空集合，避免每帧新建触发重渲染 */
  const emptyTranslatedPages = useMemo(() => new Set<number>(), []);
  const thumbnailTranslatedPages = translatedPages ?? emptyTranslatedPages;
  /** 书签同理：稳定空数组，书签页的排序 useMemo 才不会每帧失效 */
  const stableBookmarks = bookmarks ?? EMPTY_BOOKMARKS;
  /** 生词本同理：稳定空数组，`VocabPanel` 的筛选 / 计数 useMemo 才不会每帧失效 */
  const stableVocabCards = vocabCards ?? EMPTY_VOCAB_CARDS;

  /** 合并后的功能开关：未注入 / 缺字段一律回落到默认满配。 */
  const flags = useMemo(() => resolveFeatureFlags(features), [features]);

  /**
   * 侧栏 Tab 可见性：
   *   library / outline        → 恒可见（阅读器骨架）
   *   thumbnails               → flags.thumbnails
   *   bookmarks                → flags.bookmarksAndStats
   *   annotations              → flags.annotations || flags.screenshotClip
   *   glossary                 → flags.glossary
   *   vocab                    → flags.vocabularyBook
   */
  const visibleTabs = useMemo(
    () =>
      TABS.filter(({ id }) => {
        if (id === 'annotations') return flags.annotations || flags.screenshotClip;
        const flagKey = tabFlagFor(id);
        return flagKey === null ? true : flags[flagKey];
      }),
    [flags],
  );

  /** 内容区同样跟随可见性：开关关掉的 Tab 即使仍是 `tab` 状态也不渲染面板。 */
  const isTabVisible = useMemo(() => {
    const ids = new Set<SidebarTab>(visibleTabs.map(({ id }) => id));
    return (id: SidebarTab): boolean => ids.has(id);
  }, [visibleTabs]);

  /** 截图剪藏只在开关开启且上层给了数组时嵌入批注页。 */
  const clipsForAnnotations = flags.screenshotClip ? imageClips : undefined;

  return (
    <div
      className="vp-surface flex h-full min-h-0 flex-col border-r"
      style={{ borderColor: 'var(--vp-border)' }}
    >
      <div
        className="flex shrink-0 items-stretch gap-1 overflow-x-auto overscroll-x-contain border-b px-1.5 pt-2 pb-1.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        style={{ borderColor: 'var(--vp-border-soft)' }}
        role="tablist"
        aria-label="侧边栏"
      >
        {visibleTabs.map(({ id, label, Icon }) => {
          const isActive = tab === id;
          return (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={isActive}
              title={label}
              className="vp-btn vp-btn-ghost flex-1 flex-col gap-0.5 px-1 py-1.5 text-[11px] whitespace-nowrap"
              style={
                isActive
                  ? {
                      background: 'var(--vp-surface-2)',
                      color: 'var(--vp-accent-text)',
                      borderColor: 'var(--vp-border)',
                    }
                  : undefined
              }
              onClick={() => onTabChange(id)}
            >
              <Icon size={15} aria-hidden />
              {label}
            </button>
          );
        })}
        {onClose ? (
          <button
            type="button"
            className="vp-btn vp-btn-ghost vp-btn-icon vp-text-muted"
            onClick={onClose}
            aria-label="关闭侧边栏"
          >
            <X size={15} aria-hidden />
          </button>
        ) : null}
      </div>

      <div className="flex min-h-0 flex-1 flex-col">
        {tab === 'library' ? (
          <div className="vp-scroll min-h-0 flex-1 overflow-y-auto">
            <LibraryTab
              documents={documents}
              activeDocId={activeDocId}
              onOpenLocalPdf={onOpenLocalPdf}
              onLoadSample={onLoadSample}
              onOpenDocument={onOpenDocument}
              onDeleteDocument={onDeleteDocument}
            />
          </div>
        ) : null}

        {tab === 'thumbnails' && isTabVisible('thumbnails') ? (
          <div className="flex min-h-0 flex-1 flex-col">
            <ThumbnailsPanel
              pdfDocument={pdfDocument ?? null}
              currentPage={currentPage}
              annotations={annotations}
              translatedPages={thumbnailTranslatedPages}
              onJumpToPage={onJumpToPage}
            />
          </div>
        ) : null}

        {tab === 'outline' ? (
          <div className="vp-scroll min-h-0 flex-1 overflow-y-auto">
            <OutlineTab outline={outline} currentPage={currentPage} onJumpToPage={onJumpToPage} />
          </div>
        ) : null}

        {tab === 'bookmarks' && isTabVisible('bookmarks') ? (
          <BookmarksTab
            bookmarks={stableBookmarks}
            readingStats={readingStats}
            totalPages={totalPages}
            currentPage={currentPage}
            onToggleCurrentBookmark={onToggleCurrentBookmark}
            onRenameBookmark={onRenameBookmark}
            onDeleteBookmark={onDeleteBookmark}
            onJumpToPage={onJumpToPage}
          />
        ) : null}

        {tab === 'annotations' && isTabVisible('annotations') ? (
          <AnnotationsTab
            annotations={annotations}
            selectedAnnotationId={selectedAnnotationId}
            onSelectAnnotation={onSelectAnnotation}
            onChangeAnnotationComment={onChangeAnnotationComment}
            onChangeAnnotationColor={onChangeAnnotationColor}
            onChangeAnnotationTags={onChangeAnnotationTags}
            onDeleteAnnotation={onDeleteAnnotation}
            onJumpToPage={onJumpToPage}
            onExportAnnotationsMarkdown={onExportAnnotationsMarkdown}
            onExportAnnotationsJson={onExportAnnotationsJson}
            onImportAnnotations={onImportAnnotations}
            onExportStudyNote={onExportStudyNote}
            onExportAnkiCsv={onExportAnkiCsv}
            imageClips={clipsForAnnotations}
            onUpdateClipCaption={onUpdateClipCaption}
            onDeleteClip={onDeleteClip}
          />
        ) : null}

        {tab === 'glossary' && isTabVisible('glossary') ? (
          <div className="vp-scroll min-h-0 flex-1 overflow-y-auto">
            <GlossaryPanel
              docId={glossaryDocId ?? ''}
              entries={glossaryEntries}
              onSaveEntry={onSaveGlossaryEntry}
              onDeleteEntry={onDeleteGlossaryEntry}
              allParagraphs={allParagraphs}
              onExportAnkiCsv={onExportAnkiCsv}
            />
          </div>
        ) : null}

        {/* 生词本：`VocabPanel` 自带满高布局与内部滚动，这里不再包滚动容器 */}
        {tab === 'vocab' && isTabVisible('vocab') ? (
          <div className="flex min-h-0 flex-1 flex-col">
            <VocabPanel
              cards={stableVocabCards}
              onUpdateMastery={onUpdateVocabMastery ?? noop}
              onDeleteCard={onDeleteVocabCard ?? noop}
              onJumpToPage={onJumpToPage}
              onExportAnkiCsv={onExportVocabAnkiCsv ?? noop}
            />
          </div>
        ) : null}
      </div>

      {tab === 'glossary' && isTabVisible('glossary') && glossaryDocId ? (
        <p
          className="vp-text-muted shrink-0 border-t px-3 py-2 text-[10.5px] leading-relaxed"
          style={{ borderColor: 'var(--vp-border-soft)' }}
        >
          术语表同时作用于本文件与全局条目；翻译时会强制锁定目标译名，避免术语漂移。
        </p>
      ) : null}
    </div>
  );
}

export default SidebarPanel;
