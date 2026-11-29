import { describe, expect, it } from 'vitest';
import { joinLines, reconstructParagraphs } from './paragraphExtractor';
import type { RawTextItem } from './paragraphExtractor';

/** 11pt on a 792pt-tall page, expressed as a fraction of page height. */
const BODY = 0.0139;

function run(
  str: string,
  x: number,
  y: number,
  width = 0.6,
  fontSize = BODY,
  hasEOL = true,
): RawTextItem {
  return { str, x, y, width, height: fontSize * 0.92, fontSize, hasEOL };
}

describe('reconstructParagraphs - single column', () => {
  it('splits two paragraphs on a clear baseline gap and keeps reading order', () => {
    const items: RawTextItem[] = [
      run('Translating a scholarly PDF is not a pure', 0.1, 0.1),
      run('sequence to sequence problem because a page', 0.1, 0.12),
      run('carries columns and footnotes [1].', 0.1, 0.14),
      run('We argue that layout reconstruction must', 0.1, 0.185),
      run('happen before translation.', 0.1, 0.205),
    ];

    const paragraphs = reconstructParagraphs(items, 3);

    expect(paragraphs).toHaveLength(2);
    expect(paragraphs[0].kind).toBe('body');
    expect(paragraphs[1].kind).toBe('body');
    expect(paragraphs[0].text).toBe(
      'Translating a scholarly PDF is not a pure sequence to sequence problem because a page carries columns and footnotes [1].',
    );
    expect(paragraphs[1].text).toBe(
      'We argue that layout reconstruction must happen before translation.',
    );

    // Deterministic ids in reading order.
    expect(paragraphs.map((p) => p.id)).toEqual(['p-3-0', 'p-3-1']);
    expect(paragraphs.map((p) => p.indexOnPage)).toEqual([0, 1]);
    expect(paragraphs.every((p) => p.pageNumber === 3 && p.column === 0)).toBe(true);
  });

  it('joins runs of one visual line left-to-right with geometric word spaces', () => {
    const items: RawTextItem[] = [
      run('second half', 0.3, 0.1, 0.2),
      run('first half', 0.05, 0.1, 0.18),
    ];

    const [paragraph] = reconstructParagraphs(items, 1);
    expect(paragraph.text).toBe('first half second half');
  });

  it('clamps the bbox into [0, 1]', () => {
    const items: RawTextItem[] = [run('alpha', -0.05, -0.01, 0.4), run('beta', 0.9, 0.02, 0.4)];

    const [paragraph] = reconstructParagraphs(items, 1);

    expect(paragraph.bbox.x).toBe(0);
    expect(paragraph.bbox.y).toBe(0);
    expect(paragraph.bbox.x + paragraph.bbox.width).toBeLessThanOrEqual(1);
    expect(paragraph.bbox.y + paragraph.bbox.height).toBeLessThanOrEqual(1);
  });

  it('returns an empty array for no usable runs', () => {
    expect(reconstructParagraphs([], 1)).toEqual([]);
    expect(reconstructParagraphs([run('   ', 0.1, 0.1)], 1)).toEqual([]);
  });
});

describe('reconstructParagraphs - two column reading order', () => {
  it('reads column 0 top-to-bottom before column 1', () => {
    const items: RawTextItem[] = [
      // Right column declared first, to prove geometry wins over input order.
      run('Right column line one.', 0.54, 0.1, 0.36),
      run('Right column line two.', 0.54, 0.12, 0.36),
      run('Right column line three.', 0.54, 0.14, 0.36),
      // Left column.
      run('Left column line one.', 0.08, 0.1, 0.36),
      run('Left column line two.', 0.08, 0.12, 0.36),
      run('Left column line three.', 0.08, 0.14, 0.36),
    ];

    const paragraphs = reconstructParagraphs(items, 7);

    expect(paragraphs).toHaveLength(2);
    expect(paragraphs[0].column).toBe(0);
    expect(paragraphs[1].column).toBe(1);
    expect(paragraphs[0].text).toBe(
      'Left column line one. Left column line two. Left column line three.',
    );
    expect(paragraphs[1].text).toBe(
      'Right column line one. Right column line two. Right column line three.',
    );
    expect(paragraphs.map((p) => p.id)).toEqual(['p-7-0', 'p-7-1']);
  });

  it('keeps single-column pages single column', () => {
    const items: RawTextItem[] = [
      run('A long body line that spans the full text width.', 0.1, 0.1, 0.8),
      run('Another long body line that spans the full width.', 0.1, 0.12, 0.8),
      run('A third long body line that spans the width.', 0.1, 0.14, 0.8),
      run('A fourth long body line that spans the width.', 0.1, 0.16, 0.8),
      run('A fifth long body line that spans the width.', 0.1, 0.18, 0.8),
      run('A sixth long body line that spans the width.', 0.1, 0.2, 0.8),
    ];

    const paragraphs = reconstructParagraphs(items, 1);
    expect(paragraphs).toHaveLength(1);
    expect(paragraphs[0].column).toBe(0);
  });
});

describe('hyphenation joining', () => {
  it('de-hyphenates an English word broken across lines', () => {
    expect(joinLines('We translate inter-', 'national benchmarks.')).toBe(
      'We translate international benchmarks.',
    );
  });

  it('preserves intentional compounds', () => {
    expect(joinLines('a well-', 'known result')).toBe('a well-known result');
    expect(joinLines('the state-', 'of-the-art system')).toBe('the state-of-the-art system');
  });

  it('applies de-hyphenation inside a reconstructed paragraph', () => {
    const items: RawTextItem[] = [
      run('We translate inter-', 0.1, 0.1, 0.5),
      run('national benchmarks with state-', 0.1, 0.12, 0.5),
      run('of-the-art accuracy.', 0.1, 0.14, 0.5),
    ];

    const [paragraph] = reconstructParagraphs(items, 2);

    expect(paragraph.text).toBe(
      'We translate international benchmarks with state-of-the-art accuracy.',
    );
    expect(paragraph.text).not.toContain('inter-');
  });
});

describe('paragraph classification', () => {
  it('classifies a larger-type section title as a heading', () => {
    const items: RawTextItem[] = [
      run('Body text of the introduction paragraph continues here.', 0.1, 0.1),
      run('It keeps going for a second visual line of prose.', 0.1, 0.12),
      run('Layout Reconstruction', 0.1, 0.16, 0.3, 0.0195),
      run('Body text of the following section begins right after.', 0.1, 0.2),
    ];

    const paragraphs = reconstructParagraphs(items, 1, { detectColumns: false });
    const heading = paragraphs.find((p) => p.kind === 'heading');

    expect(heading?.text).toBe('Layout Reconstruction');
    expect(paragraphs.filter((p) => p.kind === 'body')).toHaveLength(2);
  });

  it('classifies numbered section titles as headings', () => {
    const items: RawTextItem[] = [
      run('1  Introduction', 0.1, 0.1, 0.25),
      run('Body text that follows the numbered heading.', 0.1, 0.14),
    ];

    const paragraphs = reconstructParagraphs(items, 1, { detectColumns: false });
    expect(paragraphs[0].kind).toBe('heading');
    // Runs are whitespace-normalized, so the PDF's double space collapses to one.
    expect(paragraphs[0].text).toBe('1 Introduction');
  });

  it('classifies figure and table captions', () => {
    const items: RawTextItem[] = [
      run('Figure 1: Architecture of the proposed pipeline.', 0.1, 0.1),
      run('Body text before the next caption line here.', 0.1, 0.14),
      run('Table 2: Ablation results on ACADEMIC-Bench.', 0.1, 0.18),
    ];

    const paragraphs = reconstructParagraphs(items, 4, { detectColumns: false });
    const captions = paragraphs.filter((p) => p.kind === 'caption').map((p) => p.text);

    expect(captions).toEqual([
      'Figure 1: Architecture of the proposed pipeline.',
      'Table 2: Ablation results on ACADEMIC-Bench.',
    ]);
  });

  it('classifies small page-bottom text as a footnote', () => {
    const items: RawTextItem[] = [
      run('Body text of the page goes here normally.', 0.1, 0.2),
      run('1  Code and data are available online.', 0.1, 0.9, 0.4, 0.008),
    ];

    const paragraphs = reconstructParagraphs(items, 5, { detectColumns: false });
    const footnote = paragraphs.find((p) => p.kind === 'footnote');

    expect(footnote?.text).toBe('1 Code and data are available online.');
  });

  it('classifies equations and notation as formulas', () => {
    const items: RawTextItem[] = [
      run('E = mc^2', 0.4, 0.3, 0.15),
      run('O(n log n)', 0.4, 0.34, 0.15),
    ];

    const paragraphs = reconstructParagraphs(items, 9, { detectColumns: false });
    expect(paragraphs.every((p) => p.kind === 'formula')).toBe(true);
  });

  it('classifies bullet runs as list items', () => {
    const items: RawTextItem[] = [
      run('- Deterministic reading order for every page.', 0.1, 0.1, 0.5),
      run('- Placeholder protocol with strict auditing.', 0.1, 0.13, 0.5),
    ];

    const paragraphs = reconstructParagraphs(items, 1, { detectColumns: false });
    expect(paragraphs.every((p) => p.kind === 'list')).toBe(true);
  });
});

describe('determinism', () => {
  it('produces identical output for repeated calls', () => {
    const items: RawTextItem[] = [
      run('Stable line one of the paragraph.', 0.1, 0.1),
      run('Stable line two of the paragraph.', 0.1, 0.12),
    ];

    const first = reconstructParagraphs(items, 6);
    const second = reconstructParagraphs([...items], 6);

    expect(second).toEqual(first);
    expect(first[0].id).toBe('p-6-0');
  });
});
