import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, ReactElement } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import {
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Columns2,
  FileUp,
  Highlighter,
  Languages,
  Layers,
  Menu,
  MousePointer2,
  PanelRight,
  Settings,
  SquareDashed,
  StickyNote,
  Underline,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type {
  AnnotationColor,
  AnnotationType,
  AppSettings,
  ExtractedParagraph,
  FullDocTranslationProgress,
  GlossaryEntry,
  NormalizedRect,
  OutlineItem,
  ParagraphTranslationResult,
  PdfAnnotation,
  PdfDocumentMeta,
  ReaderViewMode,
  RightPanelTab,
  SidebarTab,
  TextSelectionInfo,
} from './types';
import { extractOutline, extractPageTextItems, loadPdfDocument } from './services/pdfService';
import { reconstructParagraphs } from './services/paragraphExtractor';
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
import { PdfPageCanvas } from './components/PdfPageCanvas';
import { SelectionPopover } from './components/SelectionPopover';
import { SidebarPanel } from './components/SidebarPanel';
import { TranslationPanel } from './components/TranslationPanel';
import { SettingsModal } from './components/SettingsModal';

type ReaderTool = 'select' | 'highlight' | 'underline' | 'area' | 'note';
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

function makeId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

export default function App(): ReactElement {
  /* Settings & platform */
  const [settings, setSettings] = useState<AppSettings>(() => loadSettings());
  const [platform, setPlatform] = useState<PlatformInfoSnapshot | null>(null);
  const [isMobile, setIsMobile] = useState<boolean>(() => isMobileViewport());
  const [showSettings, setShowSettings] = useState(false);

  /* Layout state */
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [rightPanelOpen, setRightPanelOpen] = useState(true);
  const [sidebarTab, setSidebarTab] = useState<SidebarTab>('library');
  const [rightTab, setRightTab] = useState<RightPanelTab>('paragraph');
  const [mobileSheet, setMobileSheet] = useState<MobileSheet>('none');
  const [viewMode, setViewMode] = useState<ReaderViewMode>('bilingual-side');

  /* Document & PDF state */
  const [documents, setDocuments] = useState<PdfDocumentMeta[]>([]);
  const [activeDoc, setActiveDoc] = useState<PdfDocumentMeta | null>(null);
  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [outline, setOutline] = useState<OutlineItem[]>([]);
  const [currentPage, setCurrentPage] = useState(1);
  const [scale, setScale] = useState<number>(() => loadSettings().defaultScale || 1.2);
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

  /* Translations */
  const [translations, setTranslations] = useState<Map<string, ParagraphTranslationResult>>(
    () => new Map(),
  );
  const [translatingIds, setTranslatingIds] = useState<Set<string>>(() => new Set());
  const [fullDocProgress, setFullDocProgress] =
    useState<FullDocTranslationProgress>(INITIAL_FULLDOC_PROGRESS);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const fullDocRef = useRef<FullDocTranslator | null>(null);
  const pdfDocRef = useRef<PDFDocumentProxy | null>(null);

  const showToast = useCallback((msg: string) => {
    setStatusToast(msg);
    window.setTimeout(() => {
      setStatusToast((curr) => (curr === msg ? null : curr));
    }, 3200);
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

  /* Desktop keyboard shortcuts */
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inInput =
        target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
      if (inInput) return;

      if (e.key === 'Escape') {
        setSelection(null);
        setShowSettings(false);
      } else if (e.key === 'ArrowRight' && pdfDoc) {
        setCurrentPage((p) => Math.min(pdfDoc.numPages, p + 1));
      } else if (e.key === 'ArrowLeft') {
        setCurrentPage((p) => Math.max(1, p - 1));
      } else if ((e.ctrlKey || e.metaKey) && (e.key === '=' || e.key === '+')) {
        e.preventDefault();
        setScale((s) => Math.min(2.6, Number((s + 0.15).toFixed(2))));
      } else if ((e.ctrlKey || e.metaKey) && e.key === '-') {
        e.preventDefault();
        setScale((s) => Math.max(0.5, Number((s - 0.15).toFixed(2))));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pdfDoc]);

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
    async (rect: NormalizedRect, type: 'area' | 'note') => {
      if (!activeDoc) return;
      const now = Date.now();
      const ann: PdfAnnotation = {
        id: makeId('ann'),
        docId: activeDoc.id,
        pageNumber: currentPage,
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

        {/* Center: Page nav & Zoom */}
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
            disabled={currentPage <= 1}
            className="rounded-lg p-1.5 text-slate-300 hover:bg-slate-800 disabled:opacity-35"
            title="上一页 (←)"
          >
            <ChevronLeft className="h-4 w-4" />
          </button>
          <span className="min-w-[56px] text-center text-xs tabular-nums text-slate-200">
            {currentPage} / {pdfDoc?.numPages ?? 0}
          </span>
          <button
            type="button"
            onClick={() => pdfDoc && setCurrentPage((p) => Math.min(pdfDoc.numPages, p + 1))}
            disabled={!pdfDoc || currentPage >= pdfDoc.numPages}
            className="rounded-lg p-1.5 text-slate-300 hover:bg-slate-800 disabled:opacity-35"
            title="下一页 (→)"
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
        </div>

        {/* Right: Annotation tools, View Mode, Open, Settings */}
        <div className="flex items-center gap-1">
          <div className="hidden items-center rounded-lg border border-slate-800 bg-slate-950/60 p-0.5 lg:flex">
            {(
              [
                ['select', MousePointer2, '选择文本 / 选词翻译'],
                ['highlight', Highlighter, '高亮'],
                ['underline', Underline, '下划线'],
                ['area', SquareDashed, '区域框选标注'],
                ['note', StickyNote, '便签批注'],
              ] as const
            ).map(([tool, Icon, label]) => (
              <button
                key={tool}
                type="button"
                onClick={() => setActiveTool(tool)}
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

          <div className="hidden items-center gap-1 px-1 xl:flex">
            {ANNOTATION_COLORS.map((c) => (
              <button
                key={c}
                type="button"
                onClick={() => setActiveColor(c)}
                className={`h-3.5 w-3.5 rounded-full transition ${COLOR_DOT[c]} ${
                  activeColor === c ? 'ring-2 ring-white ring-offset-1 ring-offset-slate-900' : 'opacity-65 hover:opacity-100'
                }`}
                title={`批注颜色：${c}`}
              />
            ))}
          </div>

          <button
            type="button"
            onClick={() =>
              setViewMode((m) =>
                m === 'bilingual-side'
                  ? 'bilingual-overlay'
                  : m === 'bilingual-overlay'
                    ? 'single'
                    : 'bilingual-side',
              )
            }
            className="hidden items-center gap-1 rounded-lg border border-slate-700/80 px-2 py-1 text-xs text-slate-200 hover:bg-slate-800 md:inline-flex"
            title="切换视图：双语对照 / 页内悬浮译文 / 纯净阅读"
          >
            {viewMode === 'bilingual-overlay' ? (
              <Layers className="h-3.5 w-3.5 text-emerald-400" />
            ) : (
              <Columns2 className="h-3.5 w-3.5 text-indigo-400" />
            )}
            <span>
              {viewMode === 'bilingual-side'
                ? '双语对照'
                : viewMode === 'bilingual-overlay'
                  ? '页内译文'
                  : '单页阅读'}
            </span>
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

          {!isMobile && (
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
              onDeleteAnnotation={(id) => void handleDeleteAnnotation(id)}
              onExportAnnotationsMarkdown={handleExportAnnotationsMarkdown}
              onExportAnnotationsJson={handleExportAnnotationsJson}
              onImportAnnotations={(j) => void handleImportAnnotations(j)}
              glossaryDocId={activeDoc?.id ?? null}
              glossaryEntries={glossaryEntries}
              onSaveGlossaryEntry={(e) => void handleSaveGlossaryEntry(e)}
              onDeleteGlossaryEntry={(id) => void handleDeleteGlossaryEntry(id)}
            />
          </aside>
        )}

        {/* Center PDF Reader Canvas */}
        <main className="relative flex min-w-0 flex-1 flex-col items-center overflow-auto px-3 py-5">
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

          {!loadingPdf && pdfDoc && (
            <PdfPageCanvas
              pdfDocument={pdfDoc}
              pageNumber={currentPage}
              scale={isMobile ? Math.min(scale, 1.05) : scale}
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
            />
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
                    onDeleteAnnotation={(id) => void handleDeleteAnnotation(id)}
                    onExportAnnotationsMarkdown={handleExportAnnotationsMarkdown}
                    onExportAnnotationsJson={handleExportAnnotationsJson}
                    onImportAnnotations={(j) => void handleImportAnnotations(j)}
                    glossaryDocId={activeDoc?.id ?? null}
                    glossaryEntries={glossaryEntries}
                    onSaveGlossaryEntry={(e) => void handleSaveGlossaryEntry(e)}
                    onDeleteGlossaryEntry={(id) => void handleDeleteGlossaryEntry(id)}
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
