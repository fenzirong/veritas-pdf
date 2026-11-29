import { beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_SETTINGS,
  clearTranslationCache,
  computeCacheKey,
  deleteAnnotation,
  deleteDocument,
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
  resetLocalStateForTests,
  saveAnnotation,
  saveDocument,
  saveGlossaryEntry,
  saveSettings,
  setCachedTranslation,
  updateDocumentMeta,
} from './storageService';
import { createSampleAcademicPdf } from './samplePdfGenerator';
import type { GlossaryEntry, PdfAnnotation, PdfDocumentMeta } from '../types';

function makeAnnotation(overrides: Partial<PdfAnnotation> = {}): PdfAnnotation {
  return {
    id: 'ann-1',
    docId: 'doc-1',
    pageNumber: 2,
    type: 'highlight',
    color: 'yellow',
    rects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.02 }],
    selectedText: 'O(n log n)',
    comment: 'Complexity notation must survive translation.',
    tags: ['algorithm', 'notation'],
    createdAt: 1739600000000,
    updatedAt: 1739600000000,
    ...overrides,
  };
}

function makeMeta(overrides: Partial<PdfDocumentMeta> = {}): PdfDocumentMeta {
  return {
    id: 'doc-1',
    title: 'Rigorous Neural Document Translation',
    fileName: 'veritas-sample.pdf',
    fileSize: 4096,
    pageCount: 2,
    lastPage: 1,
    addedAt: 1739600000000,
    lastOpenedAt: 1739600000000,
    ...overrides,
  };
}

function makeGlossary(overrides: Partial<GlossaryEntry> = {}): GlossaryEntry {
  return {
    id: 'g-1',
    docId: null,
    sourceTerm: 'Neural Network',
    targetTerm: '神经网络',
    createdAt: 1739600000000,
    ...overrides,
  };
}

/** Decode bytes as latin1 so PDF syntax can be asserted with plain string checks. */
function decodeLatin1(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += String.fromCharCode(byte);
  return out;
}

beforeEach(() => {
  resetLocalStateForTests();
});

describe('annotations CRUD', () => {
  it('saves, lists by document and deletes annotations', async () => {
    await saveAnnotation(makeAnnotation({ id: 'ann-1', pageNumber: 2, createdAt: 10 }));
    await saveAnnotation(makeAnnotation({ id: 'ann-2', pageNumber: 1, createdAt: 20 }));
    await saveAnnotation(makeAnnotation({ id: 'ann-3', docId: 'doc-2' }));

    const docOne = await listAnnotations('doc-1');
    expect(docOne.map((annotation) => annotation.id)).toEqual(['ann-2', 'ann-1']);
    expect(await listAnnotations('doc-2')).toHaveLength(1);

    await deleteAnnotation('ann-1');
    expect((await listAnnotations('doc-1')).map((annotation) => annotation.id)).toEqual(['ann-2']);
  });

  it('stamps updatedAt and normalizes out-of-range rects on save', async () => {
    const stored = await saveAnnotation(
      makeAnnotation({
        id: 'ann-bounds',
        rects: [{ x: -0.5, y: 1.5, width: 2, height: 0.1 }],
      }),
    );

    expect(stored.rects[0]).toEqual({ x: 0, y: 1, width: 1, height: 0.1 });
    expect(stored.updatedAt).toBeGreaterThanOrEqual(stored.createdAt);
  });
});

describe('annotation export and import', () => {
  const annotations = [
    makeAnnotation({ id: 'ann-1', pageNumber: 2, createdAt: 100 }),
    makeAnnotation({
      id: 'ann-2',
      pageNumber: 1,
      createdAt: 200,
      type: 'note',
      color: 'green',
      selectedText: '',
      comment: 'Re-check Table 1 retention numbers.',
      tags: ['todo'],
    }),
  ];

  it('exports Markdown with page, quote, comment and tags', () => {
    const markdown = exportAnnotationsToMarkdown('Rigorous Neural Translation', annotations);

    expect(markdown).toContain('# Annotations: Rigorous Neural Translation');
    expect(markdown).toContain('2 annotations across 2 pages');
    // Sorted by page number, so page 1 comes first.
    expect(markdown.indexOf('## Page 1')).toBeLessThan(markdown.indexOf('## Page 2'));
    expect(markdown).toContain('## Page 2 - highlight - yellow');
    expect(markdown).toContain('> O(n log n)');
    expect(markdown).toContain('Complexity notation must survive translation.');
    expect(markdown).toContain('Tags: `algorithm`, `notation`');
    expect(markdown).toContain('- id: `ann-2`');
  });

  it('round-trips through JSON export and import', () => {
    const json = exportAnnotationsToJson(annotations);
    const parsed = parseAnnotationsFromJson(json);

    expect(JSON.parse(json).format).toBe('veritaspdf.annotations');
    expect(parsed).toEqual(annotations);
  });

  it('accepts a bare annotation array and rejects garbage', () => {
    expect(parseAnnotationsFromJson(JSON.stringify(annotations))).toEqual(annotations);
    expect(parseAnnotationsFromJson('')).toEqual([]);
    expect(() => parseAnnotationsFromJson('{not json')).toThrow();
    expect(() => parseAnnotationsFromJson('{"foo":1}')).toThrow();
  });
});

describe('glossary', () => {
  it('merges global and document-scoped entries with document override', async () => {
    await saveGlossaryEntry(makeGlossary({ id: 'g-1', docId: null }));
    await saveGlossaryEntry(
      makeGlossary({
        id: 'g-2',
        docId: 'doc-1',
        sourceTerm: 'neural network',
        targetTerm: '神经网路',
      }),
    );
    await saveGlossaryEntry(
      makeGlossary({ id: 'g-3', docId: 'doc-1', sourceTerm: 'placeholder', targetTerm: '占位符' }),
    );

    const effective = await getEffectiveGlossary('doc-1');

    expect(effective).toHaveLength(2);
    // Case-insensitive merge: the document entry wins on the same term.
    const merged = effective.find((entry) => entry.sourceTerm.toLowerCase() === 'neural network');
    expect(merged?.targetTerm).toBe('神经网路');
    expect(merged?.docId).toBe('doc-1');
  });

  it('scopes listGlossary by null (global), a doc id, and undefined (all)', async () => {
    await saveGlossaryEntry(makeGlossary({ id: 'g-1', docId: null }));
    await saveGlossaryEntry(makeGlossary({ id: 'g-2', docId: 'doc-1', sourceTerm: 'placeholder' }));

    expect((await listGlossary(null)).map((entry) => entry.id)).toEqual(['g-1']);
    expect((await listGlossary('doc-1')).map((entry) => entry.id)).toEqual(['g-2']);
    expect(await listGlossary()).toHaveLength(2);
  });
});

describe('translation cache', () => {
  it('computes stable, order-sensitive keys', () => {
    const key = computeCacheKey(['paragraph', 'en', 'zh-CN', 'O(n log n)']);

    expect(key).toMatch(/^[0-9a-f]{16}$/);
    expect(computeCacheKey(['paragraph', 'en', 'zh-CN', 'O(n log n)'])).toBe(key);
    expect(computeCacheKey(['paragraph', 'en', 'zh-CN', 'O(n log n)!'])).not.toBe(key);
    expect(computeCacheKey(['a', 'bc'])).not.toBe(computeCacheKey(['ab', 'c']));
  });

  it('stores, reads and clears cached values', async () => {
    const key = computeCacheKey(['word', 'neural']);

    expect(await getCachedTranslation(key)).toBeNull();

    await setCachedTranslation(key, { translatedText: '神经的', qa: 98 });
    expect(await getCachedTranslation<{ translatedText: string; qa: number }>(key)).toEqual({
      translatedText: '神经的',
      qa: 98,
    });

    await clearTranslationCache();
    expect(await getCachedTranslation(key)).toBeNull();
  });
});

describe('documents', () => {
  it('persists metadata and bytes, updates meta and cascades delete', async () => {
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
    await saveDocument(makeMeta(), bytes);
    await saveDocument(makeMeta({ id: 'doc-2', lastOpenedAt: 1739700000000 }), new Uint8Array([1]));
    await saveAnnotation(makeAnnotation({ docId: 'doc-1' }));

    const docs = await listDocuments();
    expect(docs.map((doc) => doc.id)).toEqual(['doc-2', 'doc-1']);

    const storedBytes = await getDocumentBytes('doc-1');
    expect(storedBytes && Array.from(storedBytes)).toEqual([0x25, 0x50, 0x44, 0x46]);

    // Defensive copy: mutating the returned buffer must not corrupt storage.
    storedBytes![0] = 0x00;
    expect((await getDocumentBytes('doc-1'))![0]).toBe(0x25);

    await updateDocumentMeta(makeMeta({ lastPage: 2 }));
    const updated = (await listDocuments()).find((doc) => doc.id === 'doc-1');
    expect(updated?.lastPage).toBe(2);

    await deleteDocument('doc-1');
    expect(await getDocumentBytes('doc-1')).toBeNull();
    expect(await listAnnotations('doc-1')).toEqual([]);
    expect((await listDocuments()).map((doc) => doc.id)).toEqual(['doc-2']);
  });
});

describe('settings', () => {
  it('returns defaults when nothing is stored', () => {
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
  });

  it('round-trips settings and fills missing fields from defaults', () => {
    saveSettings({
      ...DEFAULT_SETTINGS,
      theme: 'sepia',
      defaultScale: 1.75,
      translation: { ...DEFAULT_SETTINGS.translation, targetLang: 'ja', maxConcurrency: 8 },
    });

    const loaded = loadSettings();
    expect(loaded.theme).toBe('sepia');
    expect(loaded.defaultScale).toBe(1.75);
    expect(loaded.translation.targetLang).toBe('ja');
    expect(loaded.translation.maxConcurrency).toBe(8);
    expect(loaded.defaultAnnotationColor).toBe(DEFAULT_SETTINGS.defaultAnnotationColor);
  });

  it('rejects out-of-contract values', () => {
    saveSettings({
      ...DEFAULT_SETTINGS,
      theme: 'neon' as never,
      defaultScale: 99,
      translation: { ...DEFAULT_SETTINGS.translation, domain: 'astrology' as never },
    });

    const loaded = loadSettings();
    expect(loaded.theme).toBe(DEFAULT_SETTINGS.theme);
    expect(loaded.defaultScale).toBe(DEFAULT_SETTINGS.defaultScale);
    expect(loaded.translation.domain).toBe(DEFAULT_SETTINGS.translation.domain);
  });
});

describe('sample PDF generator', () => {
  it('produces a valid PDF 1.4 byte stream with a working xref table', () => {
    const bytes = createSampleAcademicPdf();
    const text = decodeLatin1(bytes);

    expect(text.startsWith('%PDF-1.4')).toBe(true);
    expect(text.trimEnd().endsWith('%%EOF')).toBe(true);
    expect(text).toContain('/Count 2');
    expect(text).toContain('/BaseFont /Helvetica');
    expect(text).toContain('/BaseFont /Helvetica-Bold');

    // startxref points at the xref keyword.
    const startxrefMatch = /startxref\s+(\d+)/.exec(text);
    expect(startxrefMatch).not.toBeNull();
    const xrefOffset = Number(startxrefMatch![1]);
    expect(text.slice(xrefOffset, xrefOffset + 4)).toBe('xref');

    // Every in-use entry must point exactly at "<num> 0 obj".
    const entries = [...text.matchAll(/^(\d{10}) (\d{5}) ([nf]) $/gm)];
    expect(entries).toHaveLength(10); // object 0 (free) + objects 1..9

    entries.slice(1).forEach((entry, index) => {
      expect(entry[3]).toBe('n');
      const offset = Number(entry[1]);
      expect(text.slice(offset, offset + 40)).toMatch(new RegExp(`^${index + 1} 0 obj`));
    });
  });

  it('contains the academic excerpt, formulas and citations', () => {
    const text = decodeLatin1(createSampleAcademicPdf());

    expect(text).toContain('Rigorous Neural Document Translation');
    expect(text).toContain('with Formula Preservation');
    expect(text).toContain('Abstract');
    expect(text).toContain('1  Introduction');
    expect(text).toContain('2  Methodology');
    expect(text).toContain('[1]');
    expect(text).toContain('98.7%');
    // Parentheses are escaped inside PDF literal strings; PDF.js renders them back as ( ).
    expect(text).toContain('O\\(n log n\\)');
    expect(text).toContain('E = mc^2');
  });
});
