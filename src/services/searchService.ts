/**
 * searchService.ts — 全文检索（跨段落精确匹配 + 上下文摘要）
 *
 * 设计目标（付费级阅读器体验）：
 * - 跨段落匹配：按段落顺序线性扫描，命中即产出一条 `SearchMatch`，便于侧栏结果列表逐条跳转。
 * - 确定性 id：`match-${pageNumber}-${paragraphId}-${offset}`，同一次检索结果稳定可复现，
 *   方便 UI 做 key、书签与「上/下一条结果」导航，无需额外状态。
 * - 上下文摘要：命中前 ~36 字符、命中后 ~48 字符，正好覆盖侧栏条目的一到两行宽度。
 * - 空白归一化：先折叠连续空白与换行，避免 PDF 抽取出的硬换行把句子切断，
 *   使 `neural\nmachine` 与 `neural machine` 表现一致（查询串同样归一化）。
 *
 * 边界处理：
 * - 空查询 / 全空白查询 → 空结果（不返回「整篇文本」）。
 * - 正则元字符经转义，查询 `C++`、`(2024)` 之类不会抛错。
 * - `wholeWord` 用 Unicode 前瞻/后顾断言，避免 `\b` 在非 ASCII 与连字符上的误判。
 */

import type { ExtractedParagraph, SearchMatch } from '../types';

export interface SearchOptions {
  /** 区分大小写，默认 false */
  caseSensitive?: boolean;
  /** 整词匹配（两侧不得为字母/数字/下划线），默认 false */
  wholeWord?: boolean;
  /** 结果上限，默认不限制 */
  maxMatches?: number;
}

/** 命中点之前保留的字符数 */
const SNIPPET_BEFORE = 36;
/** 命中点之后保留的字符数 */
const SNIPPET_AFTER = 48;

/** 折叠连续空白（含换行、制表符），并去掉首尾空白 */
function collapseWhitespace(input: string): string {
  return input.replace(/\s+/g, ' ').trim();
}

/** 转义正则元字符，使用户输入按字面量匹配 */
function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 在段落集合中检索 `query`，返回全部命中（按段落顺序、段内偏移升序）。
 */
export function searchParagraphs(
  paragraphs: ExtractedParagraph[],
  query: string,
  options: SearchOptions = {},
): SearchMatch[] {
  if (!Array.isArray(paragraphs) || paragraphs.length === 0) return [];

  const { caseSensitive = false, wholeWord = false, maxMatches } = options ?? {};
  const needle = collapseWhitespace(typeof query === 'string' ? query : '');
  if (needle.length === 0) return [];

  const limit =
    typeof maxMatches === 'number' && Number.isFinite(maxMatches) && maxMatches > 0
      ? Math.floor(maxMatches)
      : Number.POSITIVE_INFINITY;

  let pattern = escapeRegExp(needle);
  if (wholeWord) {
    pattern = `(?<![\\p{L}\\p{N}_])${pattern}(?![\\p{L}\\p{N}_])`;
  }

  let matcher: RegExp;
  try {
    matcher = new RegExp(pattern, caseSensitive ? 'gu' : 'giu');
  } catch {
    // 缺少 lookbehind 支持的运行时退回普通匹配，宁可宽松也不让检索整体失效
    try {
      matcher = new RegExp(escapeRegExp(needle), caseSensitive ? 'g' : 'gi');
    } catch {
      return [];
    }
  }

  const matches: SearchMatch[] = [];

  for (const paragraph of paragraphs) {
    if (!paragraph || typeof paragraph.text !== 'string') continue;

    const text = collapseWhitespace(paragraph.text);
    if (text.length === 0) continue;

    matcher.lastIndex = 0;
    let hit: RegExpExecArray | null;
    while ((hit = matcher.exec(text)) !== null) {
      const matchText = hit[0];
      if (matchText.length === 0) {
        // 零宽匹配保护：手动前进一格，避免死循环
        matcher.lastIndex += 1;
        continue;
      }

      const offset = hit.index;
      const end = offset + matchText.length;

      matches.push({
        id: `match-${paragraph.pageNumber}-${paragraph.id}-${offset}`,
        pageNumber: paragraph.pageNumber,
        paragraphId: paragraph.id,
        matchText,
        snippetBefore: text.slice(Math.max(0, offset - SNIPPET_BEFORE), offset),
        snippetAfter: text.slice(end, end + SNIPPET_AFTER),
      });

      if (matches.length >= limit) return matches;
    }
  }

  return matches;
}
