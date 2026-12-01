/**
 * ThumbnailsPanel — visual page thumbnails for the sidebar (PDF Expert / Acrobat style).
 *
 * Design notes:
 *  - Every page is its own card; the grid is a responsive two-column layout that keeps the
 *    A4-ish aspect ratio of the backing bitmap.
 *  - Rendering is *lazy*: an `IntersectionObserver` per card (rootMargin ~240px so the next
 *    screenful is pre-warmed) flips a `visible` flag once, and only then the page is rasterized
 *    through `renderPageToCanvas` at `THUMBNAIL_SCALE`. Long papers therefore never fire
 *    hundreds of concurrent PDF.js render tasks on open.
 *  - Every render is cancellable: the effect cleanup calls `RenderPageResult.cancel()` and a
 *    `disposed` flag drops late results, so unmount / document swap leaves no dangling work.
 *  - Badges are pure decoration derived from props: page number, annotation count (amber) and
 *    the "已译" translation marker (emerald). The active page gets an indigo ring.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { ImageOff, Languages } from 'lucide-react';

import { renderPageToCanvas } from '../services/pdfService';
import type { PdfAnnotation } from '../types';

/* -------------------------------------------------------------------------- */
/* Public contract                                                            */
/* -------------------------------------------------------------------------- */

export interface ThumbnailsPanelProps {
  pdfDocument: PDFDocumentProxy | null;
  currentPage: number;
  annotations: PdfAnnotation[];
  translatedPages: Set<number>;
  onJumpToPage: (pageNumber: number) => void;
}

/* -------------------------------------------------------------------------- */
/* Tunables                                                                   */
/* -------------------------------------------------------------------------- */

/** CSS pixels per PDF point. A 612pt-wide US-Letter page lands at ~147px. */
const THUMBNAIL_SCALE = 0.24;

/** Pre-warm one screenful ahead so scrolling does not stutter. */
const OBSERVER_ROOT_MARGIN = '240px 0px';

type ThumbnailStatus = 'idle' | 'rendering' | 'ready' | 'error';

/* -------------------------------------------------------------------------- */
/* Card                                                                       */
/* -------------------------------------------------------------------------- */

interface PageThumbnailProps {
  pdfDocument: PDFDocumentProxy;
  pageNumber: number;
  isCurrent: boolean;
  annotationCount: number;
  isTranslated: boolean;
  onJumpToPage: (pageNumber: number) => void;
}

function PageThumbnail({
  pdfDocument,
  pageNumber,
  isCurrent,
  annotationCount,
  isTranslated,
  onJumpToPage,
}: PageThumbnailProps): ReactElement {
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const [visible, setVisible] = useState(false);
  const [status, setStatus] = useState<ThumbnailStatus>('idle');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  /* --------------------------- lazy visibility --------------------------- */

  useEffect(() => {
    const node = buttonRef.current;
    if (!node) return;

    // Older WebViews (and jsdom) may not ship IntersectionObserver: degrade to eager render.
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          setVisible(true);
          // One-shot: once the page has been queued there is nothing left to observe.
          observer.disconnect();
          return;
        }
      },
      { root: null, rootMargin: OBSERVER_ROOT_MARGIN, threshold: 0.01 },
    );

    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  /* ------------------------------ rasterize ------------------------------- */

  useEffect(() => {
    if (!visible) return;
    const canvas = canvasRef.current;
    if (!canvas) return;

    let disposed = false;
    let cancelRender: (() => void) | null = null;

    setStatus('rendering');
    setErrorMessage(null);

    void (async () => {
      try {
        const page = await pdfDocument.getPage(pageNumber);
        if (disposed) return;

        const result = await renderPageToCanvas(page, canvas, THUMBNAIL_SCALE);
        cancelRender = result.cancel;

        if (disposed) {
          result.cancel();
          return;
        }

        // The service hardcodes the CSS size in px; override so the HiDPI bitmap letterboxes
        // inside the fluid card at its intrinsic aspect ratio (no clipping, no distortion).
        canvas.style.width = '100%';
        canvas.style.height = '100%';
        canvas.style.objectFit = 'contain';

        setStatus('ready');
      } catch (error) {
        if (disposed) return;
        setStatus('error');
        setErrorMessage(
          error instanceof Error && error.message
            ? error.message
            : `第 ${pageNumber} 页缩略图渲染失败`,
        );
      }
    })();

    return () => {
      disposed = true;
      // Cancels an in-flight PDF.js render task; a settled task is a no-op by contract.
      if (cancelRender) cancelRender();
    };
  }, [visible, pdfDocument, pageNumber]);

  /* ------------------------------- render -------------------------------- */

  const showSkeleton = status === 'idle' || status === 'rendering';

  return (
    <button
      ref={buttonRef}
      type="button"
      onClick={() => onJumpToPage(pageNumber)}
      aria-current={isCurrent ? 'page' : undefined}
      aria-label={`第 ${pageNumber} 页${isCurrent ? '（当前页）' : ''}`}
      title={`跳转到第 ${pageNumber} 页`}
      data-page-number={pageNumber}
      className={[
        'group relative flex w-full flex-col gap-1 rounded-xl border p-1.5 text-left transition-all duration-150',
        'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-500',
        isCurrent
          ? 'border-indigo-500 bg-indigo-50/70 ring-2 ring-indigo-500/60 dark:border-indigo-400 dark:bg-indigo-500/10 dark:ring-indigo-400/50'
          : 'border-slate-200 bg-white hover:-translate-y-0.5 hover:border-indigo-300 hover:shadow-md dark:border-slate-700 dark:bg-slate-900 dark:hover:border-indigo-500/70',
      ].join(' ')}
    >
      {/* Page bitmap (or its placeholder while the card is still off-screen). */}
      <div
        className={[
          'relative flex aspect-[3/4] w-full items-center justify-center overflow-hidden rounded-lg',
          isCurrent ? 'bg-white' : 'bg-slate-100 dark:bg-slate-800',
        ].join(' ')}
      >
        <canvas
          ref={canvasRef}
          className="block h-full w-full object-contain"
          style={showSkeleton ? { display: 'none' } : undefined}
        />

        {showSkeleton ? (
          <div className="absolute inset-0 animate-pulse bg-slate-200/80 dark:bg-slate-700/60" />
        ) : null}

        {status === 'error' ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 px-2 text-center">
            <ImageOff className="h-4 w-4 text-slate-400" aria-hidden="true" />
            <span className="text-[10px] leading-tight text-slate-500 dark:text-slate-400">
              缩略图不可用
            </span>
          </div>
        ) : null}

        {/* Page number badge */}
        <span
          className={[
            'pointer-events-none absolute bottom-1 left-1 rounded-md px-1.5 py-0.5 text-[10px] font-semibold tabular-nums shadow-sm ring-1',
            isCurrent
              ? 'bg-indigo-600 text-white ring-indigo-700/40'
              : 'bg-slate-900/75 text-white ring-black/10 dark:bg-slate-100/85 dark:text-slate-900',
          ].join(' ')}
        >
          {pageNumber}
        </span>

        {/* Translation marker */}
        {isTranslated ? (
          <span
            className="pointer-events-none absolute top-1 right-1 flex items-center gap-0.5 rounded-md bg-emerald-500/95 px-1.5 py-0.5 text-[9px] font-semibold text-white shadow-sm ring-1 ring-emerald-700/30"
            title="该页已翻译"
          >
            <Languages className="h-2.5 w-2.5" aria-hidden="true" />
            已译
          </span>
        ) : null}
      </div>

      {/* Annotation count pill */}
      <div className="flex h-4 items-center justify-between px-0.5">
        <span
          className={[
            'text-[10px] font-medium',
            isCurrent
              ? 'text-indigo-700 dark:text-indigo-300'
              : 'text-slate-500 dark:text-slate-400',
          ].join(' ')}
        >
          {isCurrent ? '当前页' : `p.${pageNumber}`}
        </span>

        {annotationCount > 0 ? (
          <span
            className="pointer-events-none flex items-center gap-0.5 rounded-full bg-amber-400/20 px-1.5 py-px text-[9px] font-semibold text-amber-700 ring-1 ring-amber-500/40 dark:text-amber-300"
            title={`${annotationCount} 条批注`}
          >
            <span className="h-1 w-1 rounded-full bg-amber-500" aria-hidden="true" />
            {annotationCount}
          </span>
        ) : null}
      </div>

      {errorMessage ? <span className="sr-only">{errorMessage}</span> : null}
    </button>
  );
}

/* -------------------------------------------------------------------------- */
/* Panel                                                                      */
/* -------------------------------------------------------------------------- */

export function ThumbnailsPanel({
  pdfDocument,
  currentPage,
  annotations,
  translatedPages,
  onJumpToPage,
}: ThumbnailsPanelProps): ReactElement {
  const pageNumbers = useMemo(() => {
    if (!pdfDocument) return [] as number[];
    const total = Number.isFinite(pdfDocument.numPages) ? pdfDocument.numPages : 0;
    const safeTotal = Math.max(0, Math.trunc(total));
    return Array.from({ length: safeTotal }, (_, index) => index + 1);
  }, [pdfDocument]);

  /** `Map<pageNumber, count>` — recomputed only when the annotation list identity changes. */
  const annotationCounts = useMemo(() => {
    const counts = new Map<number, number>();
    for (const annotation of annotations) {
      if (!Number.isFinite(annotation.pageNumber)) continue;
      counts.set(annotation.pageNumber, (counts.get(annotation.pageNumber) ?? 0) + 1);
    }
    return counts;
  }, [annotations]);

  if (!pdfDocument || pageNumbers.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
        <ImageOff className="h-6 w-6 text-slate-300 dark:text-slate-600" aria-hidden="true" />
        <p className="vp-text-muted text-xs leading-relaxed">
          未打开文档。载入一份 PDF 后即可在此浏览页面缩略图。
        </p>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        className="flex shrink-0 items-center justify-between border-b px-3 py-2"
        style={{ borderColor: 'var(--vp-border-soft)' }}
      >
        <span className="vp-text-muted text-[11px] font-semibold tracking-wide uppercase">
          页面缩略图
        </span>
        <span className="vp-chip vp-tabular">
          {Math.min(Math.max(currentPage, 1), pageNumbers.length)} / {pageNumbers.length}
        </span>
      </div>

      <div className="vp-scroll min-h-0 flex-1 overflow-y-auto p-2.5">
        <div className="grid grid-cols-2 gap-2.5">
          {pageNumbers.map((pageNumber) => (
            <PageThumbnail
              key={pageNumber}
              pdfDocument={pdfDocument}
              pageNumber={pageNumber}
              isCurrent={pageNumber === currentPage}
              annotationCount={annotationCounts.get(pageNumber) ?? 0}
              isTranslated={translatedPages.has(pageNumber)}
              onJumpToPage={onJumpToPage}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

export default ThumbnailsPanel;
