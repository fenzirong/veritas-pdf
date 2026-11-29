import { describe, expect, it } from 'vitest';
import { maskProtectedSpans, restoreProtectedSpans } from './textProtection';

describe('textProtection / maskProtectedSpans', () => {
  it('遮罩行间与行内 LaTeX 公式并保持确定性编号', () => {
    const source = String.raw`The loss is $$L = \sum_i x_i$$ and the term $\alpha$ here.`;
    const { maskedText, tokens } = maskProtectedSpans(source);

    expect(tokens).toHaveLength(2);
    expect(tokens[0].kind).toBe('formula');
    expect(tokens[1].kind).toBe('formula');
    expect(tokens[0].placeholder).toBe('{v0}');
    expect(tokens[1].placeholder).toBe('{v1}');
    expect(maskedText).toBe('The loss is {v0} and the term {v1} here.');
    expect(restoreProtectedSpans(maskedText, tokens)).toBe(source);
  });

  it('遮罩 括号反斜杠 形式的行内与块级公式', () => {
    const source = String.raw`Inline \(a+b\) and block \[c-d\] formulas.`;
    const { maskedText, tokens } = maskProtectedSpans(source);

    // 优先级顺序：\[...\] 先于 \(...\)，因此块级公式拿到 v0
    expect(tokens.map((t) => t.kind)).toEqual(['formula', 'formula']);
    expect(tokens[0].original).toBe(String.raw`\[c-d\]`);
    expect(maskedText).toBe('Inline {v1} and block {v0} formulas.');
  });

  it('遮罩行内代码', () => {
    const source = 'Run `pnpm test` then `pnpm typecheck`.';
    const { maskedText, tokens } = maskProtectedSpans(source);

    expect(tokens).toHaveLength(2);
    expect(tokens.every((t) => t.kind === 'code')).toBe(true);
    expect(maskedText).toBe('Run {v0} then {v1}.');
    expect(restoreProtectedSpans(maskedText, tokens)).toBe(source);
  });

  it('遮罩 URL 与 DOI（不吞句末标点）', () => {
    const source =
      'See https://arxiv.org/abs/2101.00001 and doi 10.1145/3292500.3330701 for details.';
    const { maskedText, tokens } = maskProtectedSpans(source);

    expect(tokens[0].kind).toBe('url');
    expect(tokens[0].original).toBe('https://arxiv.org/abs/2101.00001');
    expect(tokens[1].kind).toBe('doi');
    expect(tokens[1].original).toBe('10.1145/3292500.3330701');
    expect(maskedText).not.toContain('http');
    expect(restoreProtectedSpans(maskedText, tokens)).toBe(source);
  });

  it('遮罩数字引文与作者-年份引文', () => {
    const source = 'As shown in [1, 2] and later (Vaswani et al., 2017).';
    const { maskedText, tokens } = maskProtectedSpans(source);

    expect(tokens[0].kind).toBe('citation');
    expect(tokens[0].original).toBe('[1, 2]');
    expect(tokens[1].kind).toBe('citation');
    expect(tokens[1].original).toBe('(Vaswani et al., 2017)');
    expect(maskedText).toBe('As shown in {v0} and later {v1}.');
  });

  it('遮罩区间引文 [1-4]', () => {
    const { tokens } = maskProtectedSpans('Prior work [1-4] agrees.');
    expect(tokens).toHaveLength(1);
    expect(tokens[0].kind).toBe('citation');
    expect(tokens[0].original).toBe('[1-4]');
  });

  it('遮罩复杂度与符号方程', () => {
    const source = 'The complexity is O(n log n) and E = mc^2 holds.';
    const { maskedText, tokens } = maskProtectedSpans(source);

    expect(tokens[0].original).toBe('O(n log n)');
    expect(tokens[1].original).toBe('E = mc^2');
    expect(maskedText).toBe('The complexity is {v0} and {v1} holds.');
    expect(restoreProtectedSpans(maskedText, tokens)).toBe(source);
  });

  it('按优先级而非出现顺序分配编号：数学先于行内代码', () => {
    const { maskedText, tokens } = maskProtectedSpans('`a` $b$');

    expect(tokens[0]).toMatchObject({ placeholder: '{v0}', original: '$b$', kind: 'formula' });
    expect(tokens[1]).toMatchObject({ placeholder: '{v1}', original: '`a`', kind: 'code' });
    expect(maskedText).toBe('{v1} {v0}');
  });

  it('纯文本不产生占位符', () => {
    const source = 'A plain academic sentence without protected spans.';
    const { maskedText, tokens } = maskProtectedSpans(source);

    expect(tokens).toHaveLength(0);
    expect(maskedText).toBe(source);
  });

  it('空字符串安全', () => {
    expect(maskProtectedSpans('')).toEqual({ maskedText: '', tokens: [] });
  });
});

describe('textProtection / restoreProtectedSpans', () => {
  it('完整往返：还原结果与原文逐字一致', () => {
    const source = String.raw`Recent work [3] shows $$f(x)=\frac{1}{1+e^{-x}}$$ improves accuracy (Smith et al., 2020) on https://example.org/data with \`O(n)\` cost.`;
    const { maskedText, tokens } = maskProtectedSpans(source);

    expect(tokens.length).toBeGreaterThan(0);
    expect(restoreProtectedSpans(maskedText, tokens)).toBe(source);
  });

  it('容忍 LLM 在花括号内插入空格', () => {
    const { tokens } = maskProtectedSpans('Formula $x$ and code `y`.');
    const corrupted = '公式 { v0 } 与代码 {v1}。';

    expect(restoreProtectedSpans(corrupted, tokens)).toBe('公式 $x$ 与代码 `y`。');
  });

  it('未知占位符保持原样', () => {
    const { tokens } = maskProtectedSpans('Only $x$ here.');
    expect(restoreProtectedSpans('{v0} 与 {v9}', tokens)).toBe('$x$ 与 {v9}');
  });
});
