/**
 * textProtection.ts — 受保护片段占位符化（inspired by PDFMathTranslate / pdf2zh）
 *
 * 学术文本里的公式、行内代码、URL/DOI、引文标记、符号化复杂度表达式一旦被机器翻译改写，
 * 译文就不再可信。这里先把它们替换成 `{v0}`、`{v1}` 形式的稳定占位符，交给翻译端「原样保留」，
 * 翻译完成后再由 `restoreProtectedSpans` 逐字还原。
 *
 * 确定性优先级（顺序即 `{vN}` 编号顺序）：
 *   1. 行间 / 行内 LaTeX 数学公式  $$...$$、$...$、\(...\)、\[...\]
 *   2. 行内代码                     `...`
 *   3. URL 与 DOI                   https?://...、10.xxxx/...
 *   4. 学术引文                     [1]、[1, 2]、[1-4]、(Vaswani et al., 2017)
 *   5. 独立符号方程 / 复杂度         O(n log n)、E = mc^2
 */

import type { MaskedTextResult, ProtectedToken } from '../types';

type TokenKind = ProtectedToken['kind'];

/** 行间公式 $$ ... $$（允许跨行） */
const RE_LATEX_DISPLAY = /\$\$[\s\S]+?\$\$/g;
/** \[ ... \] 块级公式 */
const RE_LATEX_BRACKET = /\\\[[\s\S]+?\\\]/g;
/** \( ... \) 行内公式 */
const RE_LATEX_PAREN = /\\\([\s\S]+?\\\)/g;
/** $ ... $ 行内公式（不含换行，避免跨段误匹配） */
const RE_LATEX_INLINE = /\$[^$\n]+?\$/g;
/** 行内代码 */
const RE_INLINE_CODE = /`[^`\n]+`/g;
/** URL：末位不允许落在常见句读上，避免把句号吞进占位符 */
const RE_URL = /https?:\/\/[^\s<>"'`]*[^\s<>"'`.,;:!?]/g;
/** DOI：末位要求为字母或数字，避免吞掉句末标点 */
const RE_DOI = /\b10\.\d{4,9}\/[-._;()/:A-Za-z0-9]*[A-Za-z0-9]/g;
/** 数字型引文：[1]、[1, 2]、[1-4]、[1–4] */
const RE_CITATION_NUMERIC = /\[\d+(?:\s*[-,–]\s*\d+)*\]/g;
/** 作者-年份引文：(Vaswani et al., 2017)、(Smith, 2020) */
const RE_CITATION_AUTHOR = /\([A-Z][^()]{0,80}?,?\s*\d{4}[a-z]?\)/g;
/** 复杂度：O(n log n)、O (n^2) */
const RE_COMPLEXITY = /\bO\s*\([^()]{1,60}\)/g;
/** 符号方程：E = mc^2、y = wx + b */
const RE_EQUATION = /\b[A-Za-z]\s*=\s*[A-Za-z0-9]+(?:\s*[\^_+\-*/]\s*[A-Za-z0-9]+)*/g;

interface ProtectionRule {
  regex: RegExp;
  kind: TokenKind;
}

/**
 * 顺序敏感：数组顺序就是占位符编号顺序。
 */
const PROTECTION_RULES: ProtectionRule[] = [
  { regex: RE_LATEX_DISPLAY, kind: 'formula' },
  { regex: RE_LATEX_BRACKET, kind: 'formula' },
  { regex: RE_LATEX_PAREN, kind: 'formula' },
  { regex: RE_LATEX_INLINE, kind: 'formula' },
  { regex: RE_INLINE_CODE, kind: 'code' },
  { regex: RE_URL, kind: 'url' },
  { regex: RE_DOI, kind: 'doi' },
  { regex: RE_CITATION_NUMERIC, kind: 'citation' },
  { regex: RE_CITATION_AUTHOR, kind: 'citation' },
  { regex: RE_COMPLEXITY, kind: 'formula' },
  { regex: RE_EQUATION, kind: 'formula' },
];

/** 占位符格式：{v0} */
export function makePlaceholder(index: number): string {
  return `{v${index}}`;
}

/**
 * 将文本中的受保护片段替换为 `{vN}` 占位符。
 * 纯函数：相同输入永远得到相同的占位符编号。
 */
export function maskProtectedSpans(text: string): MaskedTextResult {
  if (!text) {
    return { maskedText: text ?? '', tokens: [] };
  }

  const tokens: ProtectedToken[] = [];
  let cursor = 0;
  let working = text;

  for (const rule of PROTECTION_RULES) {
    // 每条规则都在「已被更早规则遮罩过」的文本上运行，
    // 因此更晚的规则不可能再次命中已保护的片段。
    working = working.replace(rule.regex, (match: string) => {
      if (!match) return match;
      const placeholder = makePlaceholder(cursor++);
      tokens.push({ placeholder, original: match, kind: rule.kind });
      return placeholder;
    });
  }

  return { maskedText: working, tokens };
}

/**
 * 还原 `{vN}` 占位符。
 *
 * - 严格还原 `{vN}`；
 * - 容忍 LLM 插入空格后的 `{ v0 }`（以免一个空格毁掉整段公式）；
 * - 遇到无法识别的占位符保持原样，绝不吞字符。
 */
export function restoreProtectedSpans(text: string, tokens: ProtectedToken[]): string {
  if (!text) return text ?? '';
  if (!tokens || tokens.length === 0) return text;

  const restoredByIndex = new Map<string, string>();
  for (const token of tokens) {
    const parsed = /^\{v(\d+)\}$/.exec(token.placeholder);
    const key = parsed ? parsed[1] : token.placeholder;
    // 同一占位符若被重复登记，保留第一次（遮罩阶段不会出现，防御性处理）
    if (!restoredByIndex.has(key)) {
      restoredByIndex.set(key, token.original);
    }
  }

  return text.replace(/\{\s*v(\d+)\s*\}/g, (whole: string, index: string) => {
    const original = restoredByIndex.get(index);
    return original !== undefined ? original : whole;
  });
}

/** 列出文本中出现的全部占位符索引（供 QA 使用） */
export function collectPlaceholderIndexes(text: string): number[] {
  const indexes: number[] = [];
  const re = /\{\s*v(\d+)\s*\}/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    indexes.push(Number.parseInt(match[1], 10));
  }
  return indexes;
}
