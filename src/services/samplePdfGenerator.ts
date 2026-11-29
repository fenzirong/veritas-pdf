/**
 * VeritasPDF - Sample academic PDF generator.
 *
 * Builds a spec-compliant PDF 1.4 file in pure TypeScript (no external writer library), so the
 * app ships a realistic two-page paper excerpt with zero network and zero binary fixtures.
 * Users can exercise rendering, annotations, word translation, paragraph translation and
 * full-document translation immediately on launch.
 *
 * Layout: single column, Letter size (612 x 792 pt), Helvetica / Helvetica-Bold base-14 fonts.
 * Cross-reference byte offsets are computed from the real encoded length of every object.
 */

/* -------------------------------------------------------------------------- */
/* Low level PDF writing                                                      */
/* -------------------------------------------------------------------------- */

const PAGE_WIDTH = 612;
const PAGE_HEIGHT = 792;
const LEFT_MARGIN = 72;
const TEXT_WIDTH = PAGE_WIDTH - LEFT_MARGIN * 2; // 468 pt content column

const encoder = new TextEncoder();

function byteLength(text: string): number {
  return encoder.encode(text).length;
}

/** Escape the three characters that are special inside a PDF literal string. */
function escapePdfText(text: string): string {
  return text.replace(/[\\()]/g, (match) => `\\${match}`);
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

interface PdfObjectDefinition {
  num: number;
  body: string;
}

/** Serialize objects into a complete PDF file with a valid xref table and trailer. */
function serializePdf(objects: PdfObjectDefinition[], infoObjectNum: number): Uint8Array {
  const chunks: Uint8Array[] = [];
  const offsets = new Map<number, number>();
  let cursor = 0;

  const emit = (value: string | Uint8Array): void => {
    const bytes = typeof value === 'string' ? encoder.encode(value) : value;
    chunks.push(bytes);
    cursor += bytes.length;
  };

  emit('%PDF-1.4\n');
  // Binary marker comment: tells transfer agents the file is not plain text.
  emit(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  for (const object of objects) {
    offsets.set(object.num, cursor);
    emit(`${object.num} 0 obj\n${object.body}\nendobj\n`);
  }

  const xrefOffset = cursor;
  const maxObjectNum = objects.reduce((max, object) => Math.max(max, object.num), 0);

  emit(`xref\n0 ${maxObjectNum + 1}\n`);
  emit('0000000000 65535 f \n');
  for (let num = 1; num <= maxObjectNum; num += 1) {
    const offset = offsets.get(num);
    if (offset === undefined) {
      emit('0000000000 00000 f \n');
      continue;
    }
    emit(`${String(offset).padStart(10, '0')} 00000 n \n`);
  }

  emit(
    `trailer\n<< /Size ${maxObjectNum + 1} /Root 1 0 R /Info ${infoObjectNum} 0 R >>\n` +
      `startxref\n${xrefOffset}\n%%EOF\n`,
  );

  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let position = 0;
  for (const chunk of chunks) {
    out.set(chunk, position);
    position += chunk.length;
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* Content stream builder                                                     */
/* -------------------------------------------------------------------------- */

const AVERAGE_GLYPH_WIDTH = 0.5; // Helvetica average advance width, in em

function estimateTextWidth(text: string, size: number): number {
  return text.length * size * AVERAGE_GLYPH_WIDTH;
}

function wrapText(text: string, maxChars: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = '';

  for (const word of words) {
    if (current.length === 0) {
      current = word;
      continue;
    }
    if (current.length + 1 + word.length <= maxChars) {
      current = `${current} ${word}`;
      continue;
    }
    lines.push(current);
    current = word;
  }
  if (current.length > 0) lines.push(current);
  return lines.length > 0 ? lines : [''];
}

class PageBuilder {
  private readonly ops: string[] = [];
  private cursorY: number;

  constructor(top = 720) {
    this.cursorY = top;
  }

  private emitText(text: string, x: number, size: number, bold: boolean): void {
    const font = bold ? 'F2' : 'F1';
    this.ops.push(
      `BT /${font} ${size} Tf 1 0 0 1 ${round(x)} ${round(this.cursorY)} Tm (${escapePdfText(
        text,
      )}) Tj ET`,
    );
  }

  /** Centered line; approximate centering is fine for a sample document. */
  centered(text: string, size: number, bold = false, leading = 0): void {
    const x = Math.max(LEFT_MARGIN, (PAGE_WIDTH - estimateTextWidth(text, size)) / 2);
    this.emitText(text, x, size, bold);
    this.cursorY -= leading > 0 ? leading : size + 4;
  }

  /** Section heading with breathing room above and below. */
  heading(text: string, size = 12): void {
    this.cursorY -= 4;
    this.emitText(text, LEFT_MARGIN, size, true);
    this.cursorY -= size + 6;
  }

  /** Left-aligned line at the current cursor. */
  line(text: string, size = 10, bold = false, leading = 13): void {
    this.emitText(text, LEFT_MARGIN, size, bold);
    this.cursorY -= leading;
  }

  /** Wrapped body paragraph. */
  paragraph(text: string, size = 10, leading = 13): void {
    const maxChars = Math.max(20, Math.floor(TEXT_WIDTH / (size * AVERAGE_GLYPH_WIDTH)));
    for (const wrapped of wrapText(text, maxChars)) {
      this.emitText(wrapped, LEFT_MARGIN, size, false);
      this.cursorY -= leading;
    }
  }

  gap(points: number): void {
    this.cursorY -= points;
  }

  /** Footnote pinned near the bottom of the page, independent of the flow cursor. */
  footnote(text: string, y = 84, size = 8): void {
    this.cursorY = y;
    this.emitText(text, LEFT_MARGIN, size, false);
  }

  build(): string {
    return this.ops.join('\n');
  }
}

/* -------------------------------------------------------------------------- */
/* Page content                                                               */
/* -------------------------------------------------------------------------- */

function buildPageOne(): string {
  const page = new PageBuilder();

  page.centered('Rigorous Neural Document Translation', 17, true, 21);
  page.centered('with Formula Preservation', 17, true, 26);

  page.gap(10);
  page.centered('Ada Lovelace, Alan M. Turing, and Grace B. Hopper', 10, false, 14);
  page.centered('Veritas Institute of Computational Linguistics', 9, false, 12);
  page.centered('Preprint - Version 1.0 - February 2025', 9, false, 16);

  page.heading('Abstract');
  page.paragraph(
    'Neural document translation has improved quickly, yet formulas, citations [1], and inline notation such as O(n log n) are still corrupted by most pipelines. We present Veritas, a layout aware system that reconstructs reading order before any text leaves the device, protects mathematical spans with stable placeholders, and keeps terminology consistent through a glossary locked decoder.',
  );
  page.gap(6);
  page.paragraph(
    'On ACADEMIC-Bench, Veritas retains 98.7% of formulas and 97.1% of citations, and improves BLEU by 3.4 points over a strong paragraph level baseline. The audit pass runs in O(n log n) time over the paragraph count and rejects any output where a placeholder is missing or duplicated.',
  );

  page.gap(8);
  page.heading('1  Introduction');
  page.paragraph(
    'Translating a scholarly PDF is not a pure sequence to sequence problem. A page carries columns, footnotes, figure captions, and numeric citations that a naive extractor flattens into an unusable token stream [1]. Systems that report strong scores on clean text degrade sharply once a paragraph is interrupted by an equation such as E = mc^2 or by a table caption.',
  );
  page.gap(6);
  page.paragraph(
    'We argue that layout reconstruction must happen before translation. Our contributions are threefold: (i) a deterministic reading order algorithm for one and two column templates, (ii) a placeholder protocol that keeps formulas verbatim across the decoder, and (iii) a quality audit that fails loudly instead of silently dropping notation.',
  );

  page.gap(6);
  page.heading('1.1  Contributions', 11);
  page.line('-  Deterministic reading order for one and two column pages.', 10, false, 13);
  page.line('-  Placeholder protocol with strict round trip auditing.', 10, false, 13);
  page.line('-  Glossary locked decoding with global and per document scopes.', 10, false, 15);

  page.paragraph(
    'Section 2 describes the methodology, the ablation study, and the retention numbers reported in Table 1.',
  );

  return page.build();
}

function buildPageTwo(): string {
  const page = new PageBuilder();

  page.heading('2  Methodology');
  page.heading('2.1  Layout Reconstruction', 11);
  page.paragraph(
    'Each page is modelled as a set of text items with normalized bounding boxes. Items are clustered into visual lines by baseline proximity, then merged into paragraphs when the inter line gap, the first line indentation, or the font size changes. Column detection looks for a vertical whitespace gutter between 0.42 and 0.58 of the page width, which covers the great majority of two column templates.',
  );
  page.gap(6);
  page.paragraph(
    'Hyphenated words broken across lines are rejoined before translation, while intentional compounds keep their hyphen. The result is a stable paragraph identifier of the form p-page-index that survives re-rendering at any zoom level.',
  );

  page.gap(8);
  page.heading('2.2  Placeholder Protocol', 11);
  page.paragraph(
    'Formulas are replaced by stable placeholders such as V0 and V1 before the request leaves the device. The decoder must return every placeholder exactly once; the audit rejects any paragraph where a placeholder is missing, duplicated, or renumbered. Bookkeeping is linear per paragraph, so a full page audit stays within O(n log n) of the paragraph count.',
  );

  page.gap(10);
  page.centered('E = mc^2        (1)', 12, false, 18);
  page.gap(8);
  page.line(
    'Table 1: Ablation study on ACADEMIC-Bench. The full pipeline retains 98.7% of formulas.',
    9,
    false,
    14,
  );

  page.gap(8);
  page.heading('3  Conclusion', 11);
  page.paragraph(
    'Layout-aware reconstruction, verbatim formula preservation, and a strict audit together make academic translation trustworthy. Veritas keeps every number, every citation, and every equation intact while producing fluent target language output.',
  );

  page.footnote('1  Code and data are available at https://example.org/veritas-pdf', 84, 8);

  return page.build();
}

/* -------------------------------------------------------------------------- */
/* Public API                                                                 */
/* -------------------------------------------------------------------------- */

export const SAMPLE_PDF_TITLE = 'Rigorous Neural Document Translation with Formula Preservation';
export const SAMPLE_PDF_AUTHORS = 'Ada Lovelace, Alan M. Turing, and Grace B. Hopper';

/**
 * Build the bundled two-page sample paper as a valid PDF 1.4 byte stream.
 *
 * Object map:
 *   1 Catalog | 2 Pages | 3 Page 1 | 4 Stream 1 | 5 Helvetica | 6 Helvetica-Bold
 *   7 Page 2  | 8 Stream 2 | 9 Info
 */
export function createSampleAcademicPdf(): Uint8Array {
  const pageOneStream = buildPageOne();
  const pageTwoStream = buildPageTwo();

  const fontResources = '/Font << /F1 5 0 R /F2 6 0 R >> /ProcSet [/PDF /Text]';

  const objects: PdfObjectDefinition[] = [
    { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { num: 2, body: '<< /Type /Pages /Kids [3 0 R 7 0 R] /Count 2 >>' },
    {
      num: 3,
      body:
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] ` +
        `/Resources << ${fontResources} >> /Contents 4 0 R >>`,
    },
    {
      num: 4,
      body: `<< /Length ${byteLength(pageOneStream)} >>\nstream\n${pageOneStream}\nendstream`,
    },
    {
      num: 5,
      body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    },
    {
      num: 6,
      body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>',
    },
    {
      num: 7,
      body:
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] ` +
        `/Resources << ${fontResources} >> /Contents 8 0 R >>`,
    },
    {
      num: 8,
      body: `<< /Length ${byteLength(pageTwoStream)} >>\nstream\n${pageTwoStream}\nendstream`,
    },
    {
      num: 9,
      body:
        `<< /Title (${escapePdfText(SAMPLE_PDF_TITLE)}) ` +
        `/Author (${escapePdfText(SAMPLE_PDF_AUTHORS)}) ` +
        '/Subject (Academic PDF translation benchmark sample) ' +
        '/Creator (VeritasPDF) /Producer (VeritasPDF Sample Generator) ' +
        '/CreationDate (D:20250215000000Z) >>',
    },
  ];

  return serializePdf(objects, 9);
}
