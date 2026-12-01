/**
 * citationService.ts — 学术引用引擎（对齐 Zotero / EndNote / GB/T 7714-2015）
 *
 * 学术阅读闭环里，最后一步永远是「把这篇文章引用走」：
 *   - 抽取：从 PDF 抽出的段落里恢复 标题 / 作者 / 年份 / DOI / arXiv / 会议或期刊 / 参考文献表。
 *   - 格式化：一次性产出 BibTeX、GB/T 7714-2015、APA 7th、IEEE 四种下游可直接消费的文本。
 *
 * 设计原则：
 *   1. 纯函数、无副作用、不读写文件，相同输入永远得到相同输出（可测试）。
 *   2. 只在「早期文本」里找元数据（标题之后的前几页），避免正文里引用的其他年份/DOI 污染。
 *   3. 一切字段都可能缺失——缺就退化，绝不抛错、绝不让格式化函数产出 `undefined` 字样。
 */

import type { CitationStyle, ExtractedPaperMetadata, ExtractedParagraph } from '../types';

/* -------------------------------------------------------------------------- */
/* 通用工具                                                                     */
/* -------------------------------------------------------------------------- */

/** 早期文本的页码上限：标题、作者、年份几乎总在这里出现 */
const EARLY_PAGE_LIMIT = 3;

/** 4 位年份：19xx / 20xx（后续再做区间校验，防止匹配到 DOI 数字串） */
const YEAR_PATTERN = /\b(19\d{2}|20\d{2})\b/g;

/** DOI 本体（Crossref 推荐正则的裁剪版） */
const DOI_PATTERN = /10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+/;

/** arXiv 编号（新式 YYMM.NNNNN，可带版本号） */
const ARXIV_PATTERN = /arXiv:\s?(\d{4}\.\d{4,5}(?:v\d+)?)/i;

/** 机构 / 非作者行的特征词 */
const AFFILIATION_PATTERN =
  /(universit|institut|depart|\bcollege\b|laborator|school of|academy|faculty|cent(er|re)\b|@|abstract|keywords|摘要|关键词)/i;

/** 姓名里允许出现的小写连接词 */
const NAME_PARTICLES = new Set(['van', 'von', 'de', 'der', 'den', 'da', 'di', 'du', 'la', 'le', 'bin', 'al']);

/** 折叠空白 */
function collapse(value: string | null | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').trim();
}

/** 按「页码 → 页内顺序」稳定排序 */
function sortParagraphs(paragraphs: ExtractedParagraph[]): ExtractedParagraph[] {
  return (Array.isArray(paragraphs) ? paragraphs : [])
    .filter((p): p is ExtractedParagraph => Boolean(p))
    .slice()
    .sort((a, b) => {
      if (a.pageNumber !== b.pageNumber) return a.pageNumber - b.pageNumber;
      return a.indexOnPage - b.indexOnPage;
    });
}

/* -------------------------------------------------------------------------- */
/* 作者抽取                                                                     */
/* -------------------------------------------------------------------------- */

/** 清掉上标数字、星号、脚注符号、邮箱、括号里的机构信息 */
function cleanAuthorToken(token: string): string {
  return token
    .replace(/[\w.+-]+@[\w.-]+/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[\d*†‡§¶<>[\]{}]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 单个词是否是「姓名片段」 */
function isNameWord(word: string): boolean {
  if (!word) return false;
  if (NAME_PARTICLES.has(word.toLowerCase())) return true;
  // J. / J.R. / JR. 这类缩写
  if (/^[A-Z]{1,3}\.$/.test(word)) return true;
  // 首字母大写的普通姓名词
  if (/^[A-Z][A-Za-z'’\-]+$/.test(word)) return true;
  // 全大写（JOHN SMITH 风格）
  if (/^[A-Z]{2,}$/.test(word)) return true;
  return false;
}

/** 单个片段是否是「一个人的名字」 */
function looksLikePersonName(token: string): boolean {
  const core = cleanAuthorToken(token);
  if (!core) return false;
  if (AFFILIATION_PATTERN.test(core)) return false;

  // 中文姓名：2~4 个汉字（允许少数民族姓名的间隔号）
  if (/^[\u4e00-\u9fa5]{2,4}$/.test(core)) return true;
  if (/^[\u4e00-\u9fa5]{2,4}(·[\u4e00-\u9fa5]{2,6})+$/.test(core)) return true;

  const words = core.split(' ');
  if (words.length < 2 || words.length > 5) return false;
  if (words.every((w) => /^[A-Z]{2,}$/.test(w)) && /\b(MIT|CSAIL|CMU|ETH|EPFL|INRIA|FAIR|IBM|NLP|CVPR|ICML|NEURIPS)\b/.test(core)) {
    return false;
  }
  if (!words.every(isNameWord)) return false;
  // 至少要有一个「长度 >= 2 的实词」，避免 "A. B." 这种纯缩写被当成姓名
  return words.some((w) => w.replace(/[^A-Za-z]/g, '').length >= 2);
}

/** 把一行切成候选姓名片段 */
function splitAuthorLine(line: string): string[] {
  const normalized = line
    .replace(/\s+and\s+/gi, ',')
    .replace(/\s*&\s*/g, ',')
    .replace(/[|;；]/g, ',');
  return normalized
    .split(/[,，、]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/**
 * 尝试把一行解析成作者列表。
 * 判定门槛：至少 1 个合法姓名，且合法姓名占全部片段的比例 >= 0.5（防止把一句话当成作者行）。
 */
function parseAuthorLine(line: string): string[] {
  const text = collapse(line);
  if (!text || text.length > 220) return [];
  if (/^abstract\b/i.test(text) || /^keywords\b/i.test(text)) return [];
  if (AFFILIATION_PATTERN.test(text) && !/^[A-Z][a-z]+\s+[A-Z][a-z]+/.test(text)) return [];

  const tokens = splitAuthorLine(text);
  if (tokens.length === 0 || tokens.length > 14) return [];

  const names: string[] = [];
  for (const token of tokens) {
    if (!looksLikePersonName(token)) continue;
    const name = cleanAuthorToken(token);
    if (!name) continue;
    if (names.some((existing) => existing.toLowerCase() === name.toLowerCase())) continue;
    names.push(name);
  }

  if (names.length === 0) return [];
  if (names.length / tokens.length < 0.5) return [];
  return names;
}

/**
 * 作者启发式：取「第 1 页、标题之后、非标题」的前若干行，
 * 命中一行后继续吸收紧随其后的作者行（多行作者很常见），最多 3 行。
 */
function extractAuthors(sorted: ExtractedParagraph[]): string[] {
  const candidates = sorted
    .filter((p) => p.pageNumber === 1 && p.kind !== 'heading' && p.kind !== 'footnote')
    .filter((p) => collapse(p.text).length > 0)
    .slice(0, 8);

  for (let i = 0; i < candidates.length; i += 1) {
    const names = parseAuthorLine(candidates[i].text);
    if (names.length === 0) continue;

    const merged = [...names];
    for (let j = i + 1; j < Math.min(candidates.length, i + 3); j += 1) {
      const extra = parseAuthorLine(candidates[j].text);
      if (extra.length === 0) break;
      for (const name of extra) {
        if (!merged.some((existing) => existing.toLowerCase() === name.toLowerCase())) {
          merged.push(name);
        }
      }
    }
    return merged;
  }

  return ['Unknown Author'];
}

/* -------------------------------------------------------------------------- */
/* 标题 / 年份 / DOI / arXiv / venue                                            */
/* -------------------------------------------------------------------------- */

/** 标题：最早出现的 heading；没有 heading 就退回文档名 */
function extractTitle(sorted: ExtractedParagraph[], docTitle: string): string {
  for (const paragraph of sorted) {
    if (paragraph.kind !== 'heading') continue;
    const text = collapse(paragraph.text);
    if (text.length >= 3) return text;
  }
  const fallback = collapse(docTitle);
  return fallback || 'Untitled Document';
}

/** 年份：优先取带 ©/copyright/published/DOI 等线索的行，否则取早期文本里第一个合理年份 */
function extractYear(sorted: ExtractedParagraph[]): string {
  const currentYear = new Date().getFullYear();
  const isValidYear = (value: number): boolean => value >= 1900 && value <= currentYear + 1;

  const early = sorted.filter((p) => p.pageNumber <= EARLY_PAGE_LIMIT).map((p) => collapse(p.text));
  const preferred = /(©|copyright|published|accepted|received|submitted|doi)/i;

  const scan = (lines: string[]): string | null => {
    for (const line of lines) {
      if (!line) continue;
      const matches = line.match(YEAR_PATTERN);
      if (!matches) continue;
      for (const raw of matches) {
        const year = Number.parseInt(raw, 10);
        if (isValidYear(year)) return String(year);
      }
    }
    return null;
  };

  const preferredHit = scan(early.filter((line) => preferred.test(line)));
  if (preferredHit) return preferredHit;

  const anyHit = scan(early);
  if (anyHit) return anyHit;

  return String(currentYear);
}

/** DOI：命中后修掉被正则顺带吃进来的句末标点与不配对右括号 */
function cleanDoi(raw: string): string {
  let doi = raw.trim();
  doi = doi.replace(/[.,;:]+$/, '');
  while (doi.endsWith(')')) {
    const open = (doi.match(/\(/g) ?? []).length;
    const close = (doi.match(/\)/g) ?? []).length;
    if (close <= open) break;
    doi = doi.slice(0, -1).replace(/[.,;:]+$/, '');
  }
  return doi;
}

function extractDoi(text: string): string | undefined {
  const match = text.match(DOI_PATTERN);
  if (!match) return undefined;
  const doi = cleanDoi(match[0]);
  return doi.length > 0 ? doi : undefined;
}

function extractArxivId(text: string): string | undefined {
  const match = text.match(ARXIV_PATTERN);
  if (!match) return undefined;
  return `arXiv:${match[1]}`;
}

/** venue：从文本里捞出会议 / 期刊名 */
const VENUE_PATTERNS: RegExp[] = [
  /(?:In\s+)?Proceedings of (?:the )?[^.,;\n]{3,90}/i,
  /(?:International |IEEE |ACM |Annual )?Conference on [^.,;\n]{3,90}/i,
  /(?:IEEE|ACM)\s+Transactions on [^.,;\n]{3,90}/i,
  /(?:Journal|Transactions|Letters|Reviews) of (?:the )?[^.,;\n]{3,90}/i,
  /[A-Z][A-Za-z&.\- ]{2,40}(?:Journal|Letters|Transactions)\b[^.,;\n]{0,40}/,
];

function tidyVenue(raw: string): string {
  return collapse(raw)
    .replace(/^(in\s+)/i, '')
    .replace(/[.,;:]+$/, '')
    .replace(/\s+(and|of|the|for|on)$/i, '')
    .trim();
}

function extractVenue(sorted: ExtractedParagraph[], arxivId?: string): string | undefined {
  for (const paragraph of sorted) {
    const text = collapse(paragraph.text);
    if (!text) continue;
    for (const pattern of VENUE_PATTERNS) {
      const match = text.match(pattern);
      if (!match) continue;
      const venue = tidyVenue(match[0]);
      if (venue.length >= 3) return venue;
    }
  }

  if (arxivId) return 'arXiv preprint';

  // 兜底：正文里只要出现 conference/journal/proceedings 关键词，就把那一行当作 venue
  for (const paragraph of sorted) {
    const text = collapse(paragraph.text);
    const match = text.match(/[^.,;]*\b(conference|journal|proceedings|workshop|symposium)\b[^.,;]*/i);
    if (!match) continue;
    const venue = tidyVenue(match[0]);
    if (venue.length >= 3 && venue.length <= 120) return venue;
  }

  return undefined;
}

/* -------------------------------------------------------------------------- */
/* 参考文献抽取                                                                  */
/* -------------------------------------------------------------------------- */

const REFERENCE_HEADING = /^(references|bibliography|literature cited|works cited|参考文献|引用文献)$/i;

function isReferenceHeading(paragraph: ExtractedParagraph): boolean {
  const text = collapse(paragraph.text);
  if (!text) return false;
  if (REFERENCE_HEADING.test(text.replace(/[.:：]$/, ''))) return true;
  return /^\d+\.?\s*(references|bibliography|参考文献)$/i.test(text);
}

/** 解析 `[1] xxx [2] yyy` 形式的参考文献块 */
function parseBracketedReferences(block: string): string[] {
  const entries: string[] = [];
  const pattern = /\[(\d{1,3})\]\s*([\s\S]*?)(?=\[\d{1,3}\]\s*|$)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(block)) !== null) {
    const body = collapse(match[2]);
    if (body.length >= 3) entries.push(body);
  }
  return entries;
}

/** 解析 `1. xxx` / `1) xxx` 形式的行式参考文献（支持续行） */
function parseNumberedReferences(block: string): string[] {
  const lines = block.split(/\r?\n/);
  const entries: string[] = [];
  let current: string | null = null;

  const flush = (): void => {
    if (current && current.trim().length >= 3) entries.push(collapse(current));
    current = null;
  };

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const numbered = line.match(/^(\d{1,3})[.)]\s+(.+)$/);
    if (numbered) {
      flush();
      current = numbered[2];
      continue;
    }
    if (current !== null) current = `${current} ${line}`;
  }
  flush();

  return entries;
}

function extractReferences(sorted: ExtractedParagraph[]): string[] {
  const headingIndex = sorted.findIndex(isReferenceHeading);

  const scope = headingIndex >= 0 ? sorted.slice(headingIndex + 1) : sorted;
  const block = scope.map((p) => p.text).join('\n');
  if (!block.trim()) return [];

  // 1) `[n]` 编号块
  const bracketed = parseBracketedReferences(block);
  if (bracketed.length > 0) return bracketed;

  // 2) 行式编号；只有找到 References 章节时才做，避免把正文里的有序列表当成参考文献
  if (headingIndex >= 0) {
    const numbered = parseNumberedReferences(block);
    if (numbered.length > 0) return numbered;
  }

  // 3) 没有 References 章节时的兜底：只认单独的 `[n]` 编号引用行
  const fallback: string[] = [];
  for (const paragraph of sorted) {
    const text = collapse(paragraph.text);
    if (!/^\[\d{1,3}\]/.test(text)) continue;
    const body = collapse(text.replace(/^\[\d{1,3}\]\s*/, ''));
    if (body.length >= 3) fallback.push(body);
  }
  return fallback;
}

/* -------------------------------------------------------------------------- */
/* 公开 API：元数据抽取                                                         */
/* -------------------------------------------------------------------------- */

/**
 * 从 PDF 抽取结果中恢复论文级元数据。
 *
 * @param docTitle    文档标题（文件名或用户命名），作为标题兜底
 * @param paragraphs  版面还原后的段落（页内顺序已可靠）
 */
export function extractPaperMetadata(
  docTitle: string,
  paragraphs: ExtractedParagraph[],
): ExtractedPaperMetadata {
  const sorted = sortParagraphs(paragraphs);
  const earlyText = sorted
    .filter((p) => p.pageNumber <= EARLY_PAGE_LIMIT)
    .map((p) => collapse(p.text))
    .join(' ');
  const fullText = sorted.map((p) => collapse(p.text)).join(' ');

  // DOI / arXiv 全局搜（会议论文常把 DOI 放页脚，arXiv 号放侧栏）
  const doi = extractDoi(`${earlyText} ${fullText}`);
  const arxivId = extractArxivId(`${earlyText} ${fullText}`);

  return {
    title: extractTitle(sorted, docTitle),
    authors: extractAuthors(sorted),
    year: extractYear(sorted),
    doi,
    arxivId,
    venue: extractVenue(sorted, arxivId),
    references: extractReferences(sorted),
  };
}

/* -------------------------------------------------------------------------- */
/* 姓名工具                                                                     */
/* -------------------------------------------------------------------------- */

interface PersonName {
  first: string;
  last: string;
}

/** 拆分姓名，处理 "Smith, John"、拉丁复姓粒子、以及中文名 */
function splitPersonName(raw: string): PersonName {
  const name = collapse(raw);
  if (!name) return { first: '', last: '' };

  if (/^[\u4e00-\u9fa5]/.test(name)) return { first: '', last: name };

  if (name.includes(',')) {
    const [lastPart, ...rest] = name.split(',');
    return { first: collapse(rest.join(' ')), last: collapse(lastPart) };
  }

  const words = name.split(' ');
  if (words.length === 1) return { first: '', last: words[0] };

  let cut = words.length - 1;
  while (cut > 1 && NAME_PARTICLES.has(words[cut - 1].toLowerCase())) cut -= 1;

  return { first: collapse(words.slice(0, cut).join(' ')), last: collapse(words.slice(cut).join(' ')) };
}

/** BibTeX 作者：`Last, First` */
function toBibtexAuthor(raw: string): string {
  const { first, last } = splitPersonName(raw);
  if (!first) return last || raw;
  return `${last}, ${first}`;
}

/** GB/T 7714 作者：`SMITH J` */
function toGbtAuthor(raw: string): string {
  const { first, last } = splitPersonName(raw);
  if (!first) return last || raw;
  const isCjk = /[\u4e00-\u9fa5]/.test(last);
  if (isCjk) return last;
  const initials = first
    .split(/\s+/)
    .map((word) => word.replace(/[.]/g, ''))
    .filter((word) => word.length > 0)
    .map((word) => word[0].toUpperCase())
    .join('');
  return `${last.toUpperCase()}${initials ? ` ${initials}` : ''}`;
}

/** APA 作者：`Smith, J.` */
function toApaAuthor(raw: string): string {
  const { first, last } = splitPersonName(raw);
  if (!first) return last || raw;
  const initials = first
    .split(/\s+/)
    .map((word) => word.replace(/[.]/g, ''))
    .filter((word) => word.length > 0)
    .map((word) => `${word[0].toUpperCase()}.`)
    .join(' ');
  return `${last}, ${initials}`;
}

/** IEEE 作者：`J. Smith` */
function toIeeeAuthor(raw: string): string {
  const { first, last } = splitPersonName(raw);
  if (!first) return last || raw;
  const initials = first
    .split(/\s+/)
    .map((word) => word.replace(/[.]/g, ''))
    .filter((word) => word.length > 0)
    .map((word) => `${word[0].toUpperCase()}.`)
    .join(' ');
  return `${initials} ${last}`;
}

function isUnknownAuthor(authors: string[]): boolean {
  if (!Array.isArray(authors) || authors.length === 0) return true;
  return authors.every((author) => /^unknown author$/i.test(collapse(author)));
}

/** BibTeX 特殊字符转义（& % $ # _ { }） */
function escapeBibtex(value: string): string {
  return collapse(value).replace(/([&%$#_{}])/g, '\\$1');
}

/** BibTeX citekey：firstAuthorLastName + year，仅保留字母数字与汉字 */
function buildCiteKey(meta: ExtractedPaperMetadata): string {
  const firstAuthor = Array.isArray(meta.authors) && meta.authors.length > 0 ? meta.authors[0] : '';
  const { last } = isUnknownAuthor(meta.authors) ? { last: 'unknown' } : splitPersonName(firstAuthor);
  const base = (last || 'unknown')
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9\u4e00-\u9fa5]/g, '')
    .toLowerCase();
  return `${base || 'unknown'}${meta.year || ''}`;
}

/** 判断 venue 是否更像会议 */
function isConferenceVenue(venue: string | undefined): boolean {
  if (!venue) return false;
  return /(conference|proceedings|workshop|symposium|congress|summit|meeting)/i.test(venue);
}

/** 取 venue 的「期刊化」形态（无 venue 时用 arXiv preprint 兜底） */
function venueText(meta: ExtractedPaperMetadata): string {
  const venue = collapse(meta.venue);
  if (venue) return venue;
  if (meta.arxivId) return `arXiv preprint ${meta.arxivId}`;
  return '';
}

/* -------------------------------------------------------------------------- */
/* 公开 API：格式化                                                             */
/* -------------------------------------------------------------------------- */

function formatBibtex(meta: ExtractedPaperMetadata): string {
  const conference = isConferenceVenue(meta.venue);
  const entryType = conference ? 'inproceedings' : 'article';
  const citeKey = buildCiteKey(meta);

  const fields: string[] = [];
  fields.push(`  title = {${escapeBibtex(meta.title)}}`);
  const authors = Array.isArray(meta.authors) ? meta.authors.filter((a) => collapse(a)) : [];
  fields.push(
    `  author = {${authors.length > 0 ? authors.map(toBibtexAuthor).map(escapeBibtex).join(' and ') : 'Unknown Author'}}`,
  );
  if (meta.year) fields.push(`  year = {${escapeBibtex(meta.year)}}`);

  const venue = collapse(meta.venue);
  if (conference && venue) fields.push(`  booktitle = {${escapeBibtex(venue)}}`);
  else if (venue) fields.push(`  journal = {${escapeBibtex(venue)}}`);
  else if (meta.arxivId) fields.push(`  journal = {arXiv preprint}`);

  if (meta.doi) fields.push(`  doi = {${escapeBibtex(meta.doi)}}`);
  if (meta.arxivId) {
    fields.push(`  eprint = {${escapeBibtex(meta.arxivId.replace(/^arXiv:\s?/i, ''))}}`);
    fields.push('  archivePrefix = {arXiv}');
  }

  return `@${entryType}{${citeKey},\n${fields.join(',\n')}\n}`;
}

function formatGbt7714(meta: ExtractedPaperMetadata): string {
  const conference = isConferenceVenue(meta.venue);
  const marker = conference ? '[C]' : '[J]';

  let authorText: string;
  if (isUnknownAuthor(meta.authors)) {
    authorText = '佚名';
  } else {
    const latin = meta.authors.some((a) => /^[A-Za-z]/.test(collapse(a)));
    const formatted = meta.authors.slice(0, 3).map(toGbtAuthor);
    if (meta.authors.length > 3) formatted.push(latin ? 'et al' : '等');
    authorText = formatted.join(', ');
  }

  const title = collapse(meta.title) || '无题名';
  const venue = venueText(meta);
  const year = collapse(meta.year);

  const parts: string[] = [`${authorText}. ${title}${marker}.`];
  const tail = [venue, year].filter((part) => part.length > 0).join(', ');
  if (tail) parts.push(`${tail}.`);
  if (meta.doi) parts.push(`DOI: ${meta.doi}.`);

  return parts.join(' ');
}

function formatApa(meta: ExtractedPaperMetadata): string {
  let authorText: string;
  if (isUnknownAuthor(meta.authors)) {
    authorText = 'Anonymous';
  } else {
    const formatted = meta.authors.map(toApaAuthor);
    if (formatted.length === 1) authorText = formatted[0];
    else if (formatted.length === 2) authorText = `${formatted[0]}, & ${formatted[1]}`;
    else authorText = `${formatted.slice(0, -1).join(', ')}, & ${formatted[formatted.length - 1]}`;
  }

  const title = collapse(meta.title) || 'Untitled';
  const year = collapse(meta.year);
  const venue = collapse(meta.venue);

  let text = `${authorText}${year ? ` (${year}).` : ''} ${title}.`;
  if (venue) text += ` ${venue}.`;
  if (meta.doi) text += ` https://doi.org/${meta.doi}`;
  else if (meta.arxivId) text += ` https://arxiv.org/abs/${meta.arxivId.replace(/^arXiv:\s?/i, '')}`;

  return text;
}

function formatIeee(meta: ExtractedPaperMetadata): string {
  let authorText: string;
  if (isUnknownAuthor(meta.authors)) {
    authorText = 'Anonymous';
  } else {
    const formatted = meta.authors.map(toIeeeAuthor);
    if (formatted.length === 1) authorText = formatted[0];
    else if (formatted.length === 2) authorText = `${formatted[0]} and ${formatted[1]}`;
    else authorText = `${formatted.slice(0, -1).join(', ')}, and ${formatted[formatted.length - 1]}`;
  }

  const title = collapse(meta.title) || 'Untitled';
  const venue = collapse(meta.venue);
  const year = collapse(meta.year);

  const parts: string[] = [`${authorText}, "${title},"`];
  const middle = [venue, year].filter((part) => part.length > 0).join(', ');
  if (middle) parts.push(middle);

  let text = parts.join(' ');
  if (meta.doi) text += `, doi: ${meta.doi}`;
  else if (meta.arxivId) text += `, ${meta.arxivId}`;
  return `${text}.`;
}

/**
 * 按目标样式格式化引用。
 *
 * - `bibtex`   : `@article` / `@inproceedings`，citekey = 第一作者姓 + 年份
 * - `gbt7714`  : GB/T 7714-2015（`作者. 题名[J]. 刊名, 年. DOI: ...`）
 * - `apa`      : APA 7th（`Author, A. (Year). Title. Venue. https://doi.org/...`）
 * - `ieee`     : IEEE（`A. Author, "Title," Venue, Year, doi: ...`）
 */
export function formatCitation(meta: ExtractedPaperMetadata, style: CitationStyle): string {
  switch (style) {
    case 'bibtex':
      return formatBibtex(meta);
    case 'gbt7714':
      return formatGbt7714(meta);
    case 'apa':
      return formatApa(meta);
    case 'ieee':
      return formatIeee(meta);
    default:
      return formatBibtex(meta);
  }
}
