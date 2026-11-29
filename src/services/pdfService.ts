/**
 * VeritasPDF - PDF.js integration layer.
 *
 * Responsibilities:
 *  - configure the PDF.js worker for Vite / Tauri bundling,
 *  - load documents without detaching the caller's buffer (Tauri IPC + IndexedDB both
 *    hand out shared `Uint8Array` instances that must stay usable for re-open),
 *  - resolve the outline (bookmarks) into page numbers,
 *  - render a page into a HiDPI-aware canvas,
 *  - extract text runs normalized into top-left `[0, 1]` page space.
 */

import { GlobalWorkerOptions, Util, getDocument } from 'pdfjs-dist';
import type { PDFDocumentProxy, PDFPageProxy, PageViewport } from 'pdfjs-dist';
import type { OutlineItem } from '../types';
import type { RawTextItem } from './paragraphExtractor';

/**
 * Vite rewrites this `new URL(..., import.meta.url)` into a hashed asset URL at build time,
 * and leaves it as a runtime-relative URL in dev. Never hardcode `pdf.worker.mjs` paths.
 */
GlobalWorkerOptions.workerSrc = new URL(
  'pdfjs-dist/build/pdf.worker.min.mjs',
  import.meta.url,
).toString();

/** Raw PDF.js outline node, kept internal so we never leak PDF.js types to the UI. */
interface RawOutlineNode {
  title: string;
  dest: string | unknown[] | null;
  url: string | null;
  items: RawOutlineNode[];
}

/** Render result handle: the viewport used and a way to abort an in-flight render. */
export interface RenderPageResult {
  viewport: PageViewport;
  cancel: () => void;
}

/* -------------------------------------------------------------------------- */
/* Document loading                                                           */
/* -------------------------------------------------------------------------- */

/**
 * Load a PDF from raw bytes.
 *
 * `data.slice()` is deliberate: PDF.js may transfer (detach) the underlying ArrayBuffer when
 * a real worker is in play, which would corrupt the caller's copy kept for re-opening or for
 * persisting to IndexedDB.
 */
export async function loadPdfDocument(data: Uint8Array): Promise<PDFDocumentProxy> {
  if (!data || data.byteLength === 0) {
    throw new Error('Cannot open an empty PDF buffer.');
  }

  const task = getDocument({
    data: data.slice(),
    // Tauri webviews ship a strict CSP; `eval` based font recovery must stay off.
    isEvalSupported: false,
    useSystemFonts: false,
    // Keep memory bounded on Android for large papers.
    disableAutoFetch: true,
    disableStream: true,
  });

  return task.promise;
}

/* -------------------------------------------------------------------------- */
/* Outline                                                                    */
/* -------------------------------------------------------------------------- */

/** Resolve the document outline (bookmarks) into a page-numbered tree. */
export async function extractOutline(pdf: PDFDocumentProxy): Promise<OutlineItem[]> {
  const raw = await pdf.getOutline();
  if (!raw || raw.length === 0) return [];
  return mapOutlineNodes(pdf, raw as unknown as RawOutlineNode[]);
}

async function mapOutlineNodes(
  pdf: PDFDocumentProxy,
  nodes: RawOutlineNode[],
): Promise<OutlineItem[]> {
  const mapped: OutlineItem[] = [];

  for (const node of nodes) {
    const title = typeof node.title === 'string' ? node.title.trim() : '';
    if (!title) continue;

    mapped.push({
      title,
      pageNumber: await resolveOutlinePage(pdf, node.dest),
      children: Array.isArray(node.items) ? await mapOutlineNodes(pdf, node.items) : [],
    });
  }

  return mapped;
}

/** Resolve an outline destination (named or explicit) into a 1-based page number. */
async function resolveOutlinePage(
  pdf: PDFDocumentProxy,
  dest: string | unknown[] | null,
): Promise<number | null> {
  try {
    let explicit: unknown = dest;
    if (typeof dest === 'string') {
      explicit = await pdf.getDestination(dest);
    }
    if (!Array.isArray(explicit) || explicit.length === 0) return null;

    const target: unknown = explicit[0];
    if (typeof target === 'number') {
      return Number.isFinite(target) ? target + 1 : null;
    }
    if (target && typeof target === 'object') {
      const index = await pdf.getPageIndex(target as never);
      return typeof index === 'number' && Number.isFinite(index) ? index + 1 : null;
    }
  } catch {
    // Broken bookmark: keep the title, lose the target. Never fail the whole outline.
    return null;
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* Rendering                                                                  */
/* -------------------------------------------------------------------------- */

function resolveDevicePixelRatio(): number {
  if (typeof window === 'undefined') return 1;
  const ratio = window.devicePixelRatio;
  return typeof ratio === 'number' && Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
}

/**
 * Render one page into a canvas at `scale` CSS pixels per PDF point, backing the bitmap with
 * `window.devicePixelRatio` physical pixels so text stays crisp on HiDPI/Android displays.
 */
export async function renderPageToCanvas(
  page: PDFPageProxy,
  canvas: HTMLCanvasElement,
  scale: number,
): Promise<RenderPageResult> {
  const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1;
  const viewport = page.getViewport({ scale: safeScale });

  const context = canvas.getContext('2d');
  if (!context) {
    throw new Error('Unable to acquire a 2D canvas context for PDF rendering.');
  }

  const ratio = resolveDevicePixelRatio();
  const cssWidth = Math.max(1, Math.floor(viewport.width));
  const cssHeight = Math.max(1, Math.floor(viewport.height));

  canvas.width = Math.max(1, Math.floor(viewport.width * ratio));
  canvas.height = Math.max(1, Math.floor(viewport.height * ratio));
  canvas.style.width = `${cssWidth}px`;
  canvas.style.height = `${cssHeight}px`;

  const task = page.render({
    canvasContext: context,
    viewport,
    transform: [ratio, 0, 0, ratio, 0, 0],
    background: '#ffffff',
  });

  await task.promise;

  return {
    viewport,
    cancel: () => {
      try {
        task.cancel();
      } catch {
        // Already settled: cancelling a finished render is a no-op by contract.
      }
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Text extraction                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Extract positioned text runs from one page, normalized into top-left `[0, 1]` page space
 * using the scale-1 viewport (so page zoom never changes the stored geometry).
 */
export async function extractPageTextItems(page: PDFPageProxy): Promise<RawTextItem[]> {
  const viewport = page.getViewport({ scale: 1 });
  const content = await page.getTextContent();

  const pageWidth = viewport.width > 0 ? viewport.width : 1;
  const pageHeight = viewport.height > 0 ? viewport.height : 1;
  const items: RawTextItem[] = [];

  for (const raw of content.items) {
    // TextMarkedContent nodes carry no string payload.
    if (!('str' in raw)) continue;

    const str = raw.str;
    if (!str) continue;

    const transform = raw.transform;
    const userX = typeof transform?.[4] === 'number' ? transform[4] : 0;
    const userY = typeof transform?.[5] === 'number' ? transform[5] : 0;

    const [viewportX, viewportBaseline] = viewport.convertToViewportPoint(userX, userY);

    // Font size in user space: length of the transformed vertical basis vector.
    const scaled = Util.transform(viewport.transform, transform);
    const fontHeight = Math.hypot(scaled[2], scaled[3]) || Math.abs(raw.height) || 1;
    const boxHeight = Math.abs(raw.height) || fontHeight;
    const boxWidth = Math.abs(raw.width) || 0;

    const top = viewportBaseline - boxHeight;

    items.push({
      str,
      x: viewportX / pageWidth,
      y: top / pageHeight,
      width: boxWidth / pageWidth,
      height: boxHeight / pageHeight,
      fontSize: fontHeight / pageHeight,
      hasEOL: Boolean(raw.hasEOL),
    });
  }

  return items;
}
