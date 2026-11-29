/**
 * translationQA.ts — 学术译文自动质检
 *
 * 目标：在「读者看到译文」之前，用确定性规则把机器翻译的典型失败模式拦下来：
 *   - 受保护片段丢失 / 幻觉出多余占位符
 *   - 数字、百分比、年份被改写或吞掉
 *   - 术语表未遵守
 *   - 整段未翻译（中文目标语言下仍是英文）
 *   - 极端漏译或严重注水
 *
 * 设计原则：宁可有少量 warning，不可放过 error；score 仅用于排序与展示，passed 才是闸门。
 */

import type {
  GlossaryEntry,
  ProtectedToken,
  QAIssue,
  TranslationQAReport,
} from '../types';

export interface VerifyTranslationParams {
  sourceText: string;
  maskedSource: string;
  rawTranslated: string;
  restoredTranslated: string;
  tokens: ProtectedToken[];
  glossary: GlossaryEntry[];
  targetLang: string;
}

const PLACEHOLDER_RE = /\{\s*v(\d+)\s*\}/g;
const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;
const LATIN_RE = /[A-Za-z]/g;

/** 从遮罩文本中剔除占位符后抽取数字（含小数、千分位、百分比） */
function extractSourceNumbers(maskedSource: string): string[] {
  const withoutPlaceholders = maskedSource.replace(PLACEHOLDER_RE, ' ');
  const matches = withoutPlaceholders.match(/\d+(?:[.,]\d+)*(?:\s?[%％])?/g) ?? [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of matches) {
    const core = normalizeNumber(raw);
    if (!core) continue;
    if (seen.has(core)) continue;
    seen.add(core);
    result.push(core);
  }
  return result;
}

/** 数字归一：仅保留数字与小数点，百分号/千分位/空格不影响比对 */
function normalizeNumber(raw: string): string {
  return raw.replace(/[^\d.]/g, '').replace(/^\.+|\.+$/g, '');
}

function normalizeTextForCompare(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

function countMatches(text: string, re: RegExp): number {
  return (text.match(re) ?? []).length;
}

function snippet(text: string, max = 120): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/**
 * 期望长度基准：中文目标语言按 0.7 倍估算（CJK 信息密度更高），
 * 其余语言按 1.0 倍。仅用于判定极端异常，不参与精确评分。
 */
function expectedLength(maskedSource: string, targetLang: string): number {
  const base = maskedSource.length;
  return targetLang.toLowerCase().startsWith('zh') ? base * 0.7 : base;
}

export function verifyTranslationRigorousness(
  params: VerifyTranslationParams,
): TranslationQAReport {
  const {
    sourceText,
    maskedSource,
    rawTranslated,
    restoredTranslated,
    tokens,
    glossary,
    targetLang,
  } = params;

  const issues: QAIssue[] = [];

  // ---------------------------------------------------------------------------
  // a. MISSING_PLACEHOLDER（error）
  // ---------------------------------------------------------------------------
  const expectedIndexes = new Set<number>();
  for (const token of tokens) {
    const parsed = /^\{v(\d+)\}$/.exec(token.placeholder);
    if (parsed) expectedIndexes.add(Number.parseInt(parsed[1], 10));
  }

  const missing: string[] = [];
  for (const token of tokens) {
    // 严格要求模型输出精确的 {vN}：{ v0 } 会在还原阶段被宽容处理，但 QA 仍视为缺失。
    if (!rawTranslated.includes(token.placeholder)) {
      missing.push(token.placeholder);
    }
  }
  if (missing.length > 0) {
    issues.push({
      code: 'MISSING_PLACEHOLDER',
      severity: 'error',
      message: `译文丢失了 ${missing.length} 个受保护占位符：${missing.join('、')}`,
      detail: `共 ${tokens.length} 个占位符，缺失编号：${missing.join(', ')}`,
    });
  }

  // ---------------------------------------------------------------------------
  // b. EXTRA_PLACEHOLDER（warning）
  // ---------------------------------------------------------------------------
  const presentIndexes: number[] = [];
  let phMatch: RegExpExecArray | null;
  PLACEHOLDER_RE.lastIndex = 0;
  while ((phMatch = PLACEHOLDER_RE.exec(rawTranslated)) !== null) {
    presentIndexes.push(Number.parseInt(phMatch[1], 10));
  }
  const extras = [...new Set(presentIndexes.filter((idx) => !expectedIndexes.has(idx)))];
  if (extras.length > 0) {
    issues.push({
      code: 'EXTRA_PLACEHOLDER',
      severity: 'warning',
      message: `译文出现了 ${extras.length} 个未定义的占位符：${extras
        .map((i) => `{v${i}}`)
        .join('、')}`,
      detail: '模型可能凭空生成了占位符编号，可能导致还原阶段插入错误内容。',
    });
  }

  // ---------------------------------------------------------------------------
  // c. NUMBER_MISMATCH（warning）
  // ---------------------------------------------------------------------------
  const sourceNumbers = extractSourceNumbers(maskedSource);
  const missingNumbers = sourceNumbers.filter((num) => !restoredTranslated.includes(num));
  if (missingNumbers.length > 0) {
    issues.push({
      code: 'NUMBER_MISMATCH',
      severity: 'warning',
      message: `译文缺少 ${missingNumbers.length} 个原文数字：${missingNumbers.join(
        '、',
      )}`,
      detail: `原文数字共 ${sourceNumbers.length} 个；缺失：${missingNumbers.join(', ')}`,
    });
  }

  // ---------------------------------------------------------------------------
  // d. GLOSSARY_VIOLATION（error）
  // ---------------------------------------------------------------------------
  if (glossary && glossary.length > 0) {
    for (const entry of glossary) {
      if (!entry.sourceTerm || !entry.targetTerm) continue;
      const appears = entry.caseSensitive
        ? sourceText.includes(entry.sourceTerm)
        : sourceText.toLowerCase().includes(entry.sourceTerm.toLowerCase());
      if (!appears) continue;

      const satisfied = restoredTranslated.includes(entry.targetTerm);
      if (!satisfied) {
        issues.push({
          code: 'GLOSSARY_VIOLATION',
          severity: 'error',
          message: `术语表未遵守：「${entry.sourceTerm}」应译为「${entry.targetTerm}」`,
          detail: `原文出现该术语，但译文中未找到规定译法。当前片段：${snippet(
            restoredTranslated,
          )}`,
        });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // e. UNTRANSLATED_OUTPUT（error）
  // ---------------------------------------------------------------------------
  if (targetLang === 'zh-CN') {
    const sourceLatin = countMatches(sourceText, LATIN_RE);
    const cjkCount = countMatches(restoredTranslated, CJK_RE);
    const latinCount = countMatches(restoredTranslated, LATIN_RE);
    const cjkRatio = cjkCount / Math.max(1, cjkCount + latinCount);

    if (sourceLatin > 40) {
      const identical =
        normalizeTextForCompare(restoredTranslated) === normalizeTextForCompare(sourceText);
      const nearlyIdentical =
        identical ||
        (restoredTranslated.length > 0 &&
          restoredTranslated.trim().toLowerCase() === sourceText.trim().toLowerCase());

      if (nearlyIdentical || cjkCount === 0 || cjkRatio < 0.1) {
        issues.push({
          code: 'UNTRANSLATED_OUTPUT',
          severity: 'error',
          message: '译文疑似未翻译：目标语言为简体中文，但输出几乎没有中日韩字符',
          detail: `原文拉丁字符 ${sourceLatin} 个，译文 CJK 字符 ${cjkCount} 个，CJK 占比 ${(
            cjkRatio * 100
          ).toFixed(1)}%。当前片段：${snippet(restoredTranslated)}`,
        });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // f. LENGTH_ANOMALY（warning）
  // ---------------------------------------------------------------------------
  if (maskedSource.length > 60) {
    const expected = expectedLength(maskedSource, targetLang);
    const actual = restoredTranslated.length;

    if (actual < expected * 0.2) {
      issues.push({
        code: 'LENGTH_ANOMALY',
        severity: 'warning',
        message: '疑似严重漏译：译文长度不足期望值的 20%',
        detail: `原文 ${maskedSource.length} 字符，期望约 ${expected.toFixed(
          0,
        )} 字符，实际 ${actual} 字符。`,
      });
    } else if (actual > expected * 3.2) {
      issues.push({
        code: 'LENGTH_ANOMALY',
        severity: 'warning',
        message: '疑似严重注水：译文长度超过期望值的 320%',
        detail: `原文 ${maskedSource.length} 字符，期望约 ${expected.toFixed(
          0,
        )} 字符，实际 ${actual} 字符。`,
      });
    }
  }

  // ---------------------------------------------------------------------------
  // 评分
  // ---------------------------------------------------------------------------
  const errorCount = issues.filter((i) => i.severity === 'error').length;
  const warningCount = issues.filter((i) => i.severity === 'warning').length;
  const rawScore = 100 - errorCount * 25 - warningCount * 10;
  const score = Math.max(0, Math.min(100, rawScore));
  const passed = issues.every((issue) => issue.severity !== 'error');

  return { passed, score, issues };
}
