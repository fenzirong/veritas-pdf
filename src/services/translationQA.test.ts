import { describe, expect, it } from 'vitest';
import type { GlossaryEntry, ProtectedToken } from '../types';
import { verifyTranslationRigorousness } from './translationQA';

function glossaryEntry(sourceTerm: string, targetTerm: string): GlossaryEntry {
  return {
    id: `g-${sourceTerm}`,
    docId: null,
    sourceTerm,
    targetTerm,
    createdAt: 0,
  };
}

function token(placeholder: string, original: string): ProtectedToken {
  return { placeholder, original, kind: 'formula' };
}

describe('verifyTranslationRigorousness', () => {
  it('检出占位符缺失（error）并压低评分', () => {
    const report = verifyTranslationRigorousness({
      sourceText: 'The term $\\alpha$ and citation [1] matter.',
      maskedSource: 'The term {v0} and citation {v1} matter.',
      rawTranslated: '该术语 {v0} 与引文相关。',
      restoredTranslated: '该术语 $\\alpha$ 与引文相关。',
      tokens: [token('{v0}', '$\\alpha$'), token('{v1}', '[1]')],
      glossary: [],
      targetLang: 'zh-CN',
    });

    const issue = report.issues.find((i) => i.code === 'MISSING_PLACEHOLDER');
    expect(issue?.severity).toBe('error');
    expect(report.passed).toBe(false);
    expect(report.score).toBe(75);
  });

  it('检出多余占位符（warning）', () => {
    const report = verifyTranslationRigorousness({
      sourceText: 'Only $x$ appears.',
      maskedSource: 'Only {v0} appears.',
      rawTranslated: '仅有 {v0} 与 {v7} 出现。',
      restoredTranslated: '仅有 $x$ 与 {v7} 出现。',
      tokens: [token('{v0}', '$x$')],
      glossary: [],
      targetLang: 'zh-CN',
    });

    const issue = report.issues.find((i) => i.code === 'EXTRA_PLACEHOLDER');
    expect(issue?.severity).toBe('warning');
    expect(report.passed).toBe(true);
  });

  it('检出数字/百分比/年份缺失（warning）且不影响 passed', () => {
    const report = verifyTranslationRigorousness({
      sourceText: 'Accuracy improved by 12.5% in 2024.',
      maskedSource: 'Accuracy improved by 12.5% in 2024.',
      rawTranslated: '准确率有所提升。',
      restoredTranslated: '准确率有所提升。',
      tokens: [],
      glossary: [],
      targetLang: 'zh-CN',
    });

    const issue = report.issues.find((i) => i.code === 'NUMBER_MISMATCH');
    expect(issue?.severity).toBe('warning');
    expect(issue?.message).toContain('12.5');
    expect(issue?.message).toContain('2024');
    expect(report.passed).toBe(true);
    expect(report.score).toBe(90);
  });

  it('检出术语表违规（error）', () => {
    const report = verifyTranslationRigorousness({
      sourceText: 'We use an attention mechanism widely.',
      maskedSource: 'We use an attention mechanism widely.',
      rawTranslated: '我们广泛使用该结构。',
      restoredTranslated: '我们广泛使用该结构。',
      tokens: [],
      glossary: [glossaryEntry('attention mechanism', '注意力机制')],
      targetLang: 'zh-CN',
    });

    const issue = report.issues.find((i) => i.code === 'GLOSSARY_VIOLATION');
    expect(issue?.severity).toBe('error');
    expect(report.passed).toBe(false);
  });

  it('术语表遵守时不报违规', () => {
    const report = verifyTranslationRigorousness({
      sourceText: 'We use an attention mechanism widely.',
      maskedSource: 'We use an attention mechanism widely.',
      rawTranslated: '我们广泛使用注意力机制。',
      restoredTranslated: '我们广泛使用注意力机制。',
      tokens: [],
      glossary: [glossaryEntry('attention mechanism', '注意力机制')],
      targetLang: 'zh-CN',
    });

    expect(report.issues.some((i) => i.code === 'GLOSSARY_VIOLATION')).toBe(false);
    expect(report.passed).toBe(true);
  });

  it('中文目标语言下检出未翻译输出（error）', () => {
    const source =
      'This paper proposes a novel attention mechanism for machine translation tasks.';
    const report = verifyTranslationRigorousness({
      sourceText: source,
      maskedSource: source,
      rawTranslated: source,
      restoredTranslated: source,
      tokens: [],
      glossary: [],
      targetLang: 'zh-CN',
    });

    const issue = report.issues.find((i) => i.code === 'UNTRANSLATED_OUTPUT');
    expect(issue?.severity).toBe('error');
    expect(report.passed).toBe(false);
  });

  it('检出严重漏译（LENGTH_ANOMALY warning）', () => {
    const source =
      'The proposed method significantly improves the accuracy of machine translation on the benchmark dataset by a large margin.';
    const report = verifyTranslationRigorousness({
      sourceText: source,
      maskedSource: source,
      rawTranslated: '很短。',
      restoredTranslated: '很短。',
      tokens: [],
      glossary: [],
      targetLang: 'zh-CN',
    });

    expect(report.issues.some((i) => i.code === 'LENGTH_ANOMALY')).toBe(true);
    expect(report.passed).toBe(true);
  });

  it('健康译文满分通过', () => {
    const report = verifyTranslationRigorousness({
      sourceText: 'We propose a novel attention mechanism.',
      maskedSource: 'We propose a novel attention mechanism.',
      rawTranslated: '我们提出了一种新颖的注意力机制。',
      restoredTranslated: '我们提出了一种新颖的注意力机制。',
      tokens: [],
      glossary: [],
      targetLang: 'zh-CN',
    });

    expect(report.issues).toHaveLength(0);
    expect(report.score).toBe(100);
    expect(report.passed).toBe(true);
  });

  it('评分为 error 与 warning 线性扣分并夹在 0..100', () => {
    const report = verifyTranslationRigorousness({
      sourceText: String.raw`We use an attention mechanism with $x$ and (Smith et al., 2020).`,
      maskedSource: 'We use an attention mechanism with {v0} and {v1}.',
      rawTranslated: '我们使用。',
      restoredTranslated: '我们使用。',
      tokens: [token('{v0}', '$x$'), token('{v1}', '(Smith et al., 2020)')],
      glossary: [glossaryEntry('attention mechanism', '注意力机制')],
      targetLang: 'zh-CN',
    });

    expect(report.issues.filter((i) => i.severity === 'error').length).toBeGreaterThanOrEqual(2);
    expect(report.score).toBeGreaterThanOrEqual(0);
    expect(report.score).toBeLessThanOrEqual(100);
    expect(report.passed).toBe(false);
  });
});
