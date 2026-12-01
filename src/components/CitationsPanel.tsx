/**
 * VeritasPDF — 引用生成器 & 文末参考文献查看器
 *
 * 对标 Zotero / EndNote / ReadCube 的「读完就能直接引用」闭环：
 *  - 元数据不靠手敲：挂载时用 `extractPaperMetadata(docTitle, paragraphs)` 从首页段落
 *    里猜标题、作者、年份、DOI 与期刊会议，并抽出文末参考文献列表。
 *  - 全部字段可内联改写（标题 / 作者 / 年份 / DOI / 期刊会议），改动即时生效。
 *    「作者」用自由文本编辑，按 `, ; 、 ，` 切分后再回写 `authors: string[]`，
 *    因此可以保留用户敲出的尾随逗号与空格，不会出现光标跳动。
 *  - 四种格式（BibTeX / GB/T 7714 / APA 7 / IEEE）都由 `formatCitation` 生成，
 *    组件本身不含任何格式化逻辑，切换 tab 即时重算。
 *  - 一键复制走异步剪贴板 API，失败时自动降级到 `textarea + execCommand`，
 *    覆盖 http 内网地址、旧 WebView 等非安全上下文；成功后按钮短暂变成「已复制」。
 *  - 「下载 .bib」无论当前 tab 是什么，始终导出 BibTeX（Zotero / EndNote / Mendeley
 *    唯一能直接导入的格式），交给 `downloadTextFile` 落盘。
 *  - 底部「文末参考文献」可检索、逐条复制，方便边写综述边摘引。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { BookMarked, Check, Copy, Download, FileText, Quote, Search, X } from 'lucide-react';
import type { CitationStyle, ExtractedPaperMetadata, ExtractedParagraph } from '../types';
import { extractPaperMetadata, formatCitation } from '../services/citationService';
import { downloadTextFile } from '../services/platformBridge';

/* -------------------------------------------------------------------------- */
/* Props                                                                      */
/* -------------------------------------------------------------------------- */

export interface CitationsPanelProps {
  docTitle: string;
  paragraphs: ExtractedParagraph[];
}

/* -------------------------------------------------------------------------- */
/* 常量                                                                       */
/* -------------------------------------------------------------------------- */

const STYLE_TABS: ReadonlyArray<{ id: CitationStyle; label: string; hint: string }> = [
  { id: 'bibtex', label: 'BibTeX', hint: '@article 条目，可直接导入 Zotero / EndNote' },
  { id: 'gbt7714', label: 'GB/T 7714', hint: '中文期刊与学位论文常用格式' },
  { id: 'apa', label: 'APA 7', hint: '心理学 / 社会科学国际期刊' },
  { id: 'ieee', label: 'IEEE', hint: '工程与计算机会议论文' },
];

const COPIED_FEEDBACK_MS = 2_000;

const inputClass =
  'w-full rounded-lg border border-slate-700/80 bg-slate-950/80 px-2.5 py-1.5 text-[12px] text-slate-100 ' +
  'placeholder:text-slate-600 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/25';

/* -------------------------------------------------------------------------- */
/* 纯函数工具                                                                 */
/* -------------------------------------------------------------------------- */

function emptyMetadata(docTitle: string): ExtractedPaperMetadata {
  return {
    title: docTitle.trim() || '未命名文献',
    authors: [],
    year: '',
    references: [],
  };
}

/** 抽取失败时返回可编辑的空壳，保证面板永远不会白屏 */
function safeExtract(docTitle: string, paragraphs: ExtractedParagraph[]): ExtractedPaperMetadata {
  try {
    const extracted = extractPaperMetadata(docTitle, paragraphs);
    return {
      ...emptyMetadata(docTitle),
      ...extracted,
      authors: Array.isArray(extracted.authors) ? extracted.authors : [],
      references: Array.isArray(extracted.references) ? extracted.references : [],
    };
  } catch {
    return emptyMetadata(docTitle);
  }
}

/** 自由文本 → 作者数组；容忍中英文逗号、分号、顿号与换行 */
function parseAuthors(raw: string): string[] {
  return raw
    .split(/[,;，；、\n]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function slugifyTitle(title: string, fallback: string): string {
  const base = title
    .trim()
    .replace(/[\\/:*?"<>|]+/g, '')
    .replace(/\s+/g, '-')
    .slice(0, 60);
  return base.length > 0 ? base : fallback;
}

/**
 * 复制到剪贴板。
 *
 * 优先 `navigator.clipboard`（Tauri WebView2 / Android WebView 均可用），
 * 非安全上下文（http 内网、file://）下该 API 不存在或直接抛错，
 * 此时降级到隐藏 textarea + execCommand('copy')。
 */
async function copyToClipboard(text: string): Promise<boolean> {
  if (!text) return false;

  if (typeof navigator !== 'undefined' && navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* 落到降级路径 */
    }
  }

  if (typeof document === 'undefined') return false;

  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.top = '-1000px';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

/* -------------------------------------------------------------------------- */
/* 原子组件                                                                   */
/* -------------------------------------------------------------------------- */

function MetaField({
  label,
  hint,
  className,
  children,
}: {
  label: string;
  hint?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <label className={`block ${className ?? ''}`}>
      <span className="mb-1 flex items-baseline justify-between gap-2">
        <span className="text-[10.5px] font-medium text-slate-400">{label}</span>
        {hint ? <span className="text-[9.5px] text-slate-600">{hint}</span> : null}
      </span>
      {children}
    </label>
  );
}

/* -------------------------------------------------------------------------- */
/* 草稿模型                                                                   */
/* -------------------------------------------------------------------------- */

interface CitationDraft {
  meta: ExtractedPaperMetadata;
  /** 作者的原始输入串，保证「逗号还没敲完」时不会被规范化打断 */
  authorsText: string;
}

function toDraft(meta: ExtractedPaperMetadata): CitationDraft {
  return { meta, authorsText: meta.authors.join(', ') };
}

/* -------------------------------------------------------------------------- */
/* 主组件                                                                     */
/* -------------------------------------------------------------------------- */

export function CitationsPanel({ docTitle, paragraphs }: CitationsPanelProps): ReactElement {
  const autoKey = `${docTitle}::${paragraphs.length}`;
  const autoKeyRef = useRef(autoKey);

  const [draft, setDraft] = useState<CitationDraft>(() =>
    toDraft(safeExtract(docTitle, paragraphs)),
  );
  const [style, setStyle] = useState<CitationStyle>('bibtex');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [query, setQuery] = useState('');

  const copiedTimer = useRef<number | null>(null);
  const noticeTimer = useRef<number | null>(null);

  const { meta, authorsText } = draft;

  /* --------------------------- 换文档时重抽取 -------------------------- */

  useEffect(() => {
    if (autoKeyRef.current === autoKey) return;
    autoKeyRef.current = autoKey;
    setDraft(toDraft(safeExtract(docTitle, paragraphs)));
    setCopiedKey(null);
  }, [autoKey, docTitle, paragraphs]);

  useEffect(
    () => () => {
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
      if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
    },
    [],
  );

  const flashCopied = useCallback((key: string) => {
    setCopiedKey(key);
    if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    copiedTimer.current = window.setTimeout(() => setCopiedKey(null), COPIED_FEEDBACK_MS);
  }, []);

  const announce = useCallback((message: string) => {
    setNotice(message);
    if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setNotice(null), 3_200);
  }, []);

  /* ------------------------------ 编辑 -------------------------------- */

  function updateMeta<K extends keyof ExtractedPaperMetadata>(
    key: K,
    value: ExtractedPaperMetadata[K],
  ): void {
    setDraft((previous) => ({ ...previous, meta: { ...previous.meta, [key]: value } }));
  }

  function updateAuthorsText(raw: string): void {
    setDraft((previous) => ({
      authorsText: raw,
      meta: { ...previous.meta, authors: parseAuthors(raw) },
    }));
  }

  /* ---------------------------- 格式化输出 ---------------------------- */

  const formatted = useMemo<string>(() => {
    try {
      const output = formatCitation(meta, style);
      return typeof output === 'string' ? output : String(output ?? '');
    } catch (err) {
      return `生成失败：${errorMessage(err)}`;
    }
  }, [meta, style]);

  const bibtexSource = useMemo<string>(() => {
    try {
      const output = formatCitation(meta, 'bibtex');
      return typeof output === 'string' ? output : '';
    } catch {
      return '';
    }
  }, [meta]);

  const canCopy = formatted.trim().length > 0 && !formatted.startsWith('生成失败');

  /* ------------------------------ 复制 -------------------------------- */

  const handleCopyCitation = async () => {
    if (!canCopy) return;
    const ok = await copyToClipboard(formatted);
    if (ok) {
      flashCopied('citation');
    } else {
      announce('复制失败，请手动选中引用文本');
    }
  };

  const handleCopyReference = async (index: number, text: string) => {
    const ok = await copyToClipboard(text);
    if (ok) {
      flashCopied(`ref-${index}`);
    } else {
      announce('复制失败，请手动选中该条参考文献');
    }
  };

  /* ------------------------------ 下载 -------------------------------- */

  const handleDownloadBib = () => {
    try {
      const content = bibtexSource || formatCitation(meta, 'bibtex');
      downloadTextFile(
        `${slugifyTitle(meta.title || docTitle, 'veritas-paper')}.bib`,
        content,
        'application/x-bibtex;charset=utf-8',
      );
      announce('已导出 .bib（可导入 Zotero / EndNote / Mendeley）');
    } catch (err) {
      announce(`导出失败：${errorMessage(err)}`);
    }
  };

  /* --------------------------- 参考文献检索 --------------------------- */

  const references = useMemo(
    () =>
      meta.references.map((text, index) => ({
        id: `${index}-${text.slice(0, 32)}`,
        index,
        text,
      })),
    [meta.references],
  );

  const filteredReferences = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (!keyword) return references;
    return references.filter((item) => item.text.toLowerCase().includes(keyword));
  }, [references, query]);

  const activeStyleHint = STYLE_TABS.find((tab) => tab.id === style)?.hint ?? '';

  /* ------------------------------ 渲染 -------------------------------- */

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-slate-950/30">
      {/* 元数据编辑 */}
      <section className="shrink-0 border-b border-slate-800/80 bg-slate-900/60 px-3 py-2.5">
        <div className="flex items-center justify-between gap-2">
          <h2 className="flex items-center gap-1.5 text-xs font-semibold text-slate-100">
            <BookMarked className="size-3.5 text-indigo-400" aria-hidden />
            文献元数据
            <span className="text-[10px] font-normal text-slate-500">自动提取 · 可编辑</span>
          </h2>
          {meta.arxivId ? (
            <span className="shrink-0 rounded-full bg-violet-500/15 px-2 py-0.5 text-[10px] font-medium text-violet-300 ring-1 ring-inset ring-violet-500/30">
              arXiv {meta.arxivId}
            </span>
          ) : null}
        </div>

        <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
          <MetaField label="标题" hint="Title" className="sm:col-span-2">
            <input
              value={meta.title}
              onChange={(event) => updateMeta('title', event.target.value)}
              placeholder="论文标题"
              spellCheck={false}
              autoComplete="off"
              className={inputClass}
            />
          </MetaField>

          <MetaField label="作者" hint="多个作者用逗号分隔" className="sm:col-span-2">
            <input
              value={authorsText}
              onChange={(event) => updateAuthorsText(event.target.value)}
              placeholder="Zhang San, John Smith"
              spellCheck={false}
              autoComplete="off"
              className={inputClass}
            />
          </MetaField>

          <MetaField label="年份" hint="Year">
            <input
              value={meta.year}
              onChange={(event) => updateMeta('year', event.target.value)}
              placeholder="2024"
              inputMode="numeric"
              spellCheck={false}
              autoComplete="off"
              className={inputClass}
            />
          </MetaField>

          <MetaField label="期刊 / 会议" hint="Venue">
            <input
              value={meta.venue ?? ''}
              onChange={(event) => updateMeta('venue', event.target.value)}
              placeholder="Proceedings of ACL"
              spellCheck={false}
              autoComplete="off"
              className={inputClass}
            />
          </MetaField>

          <MetaField label="DOI" hint="10.xxxx/xxxxx" className="sm:col-span-2">
            <input
              value={meta.doi ?? ''}
              onChange={(event) => updateMeta('doi', event.target.value)}
              placeholder="10.1145/1234567.1234568"
              spellCheck={false}
              autoComplete="off"
              className={inputClass}
            />
          </MetaField>
        </div>

        {meta.authors.length === 0 ? (
          <p className="mt-1.5 text-[10px] leading-relaxed text-amber-300/80">
            未能从首页正文识别到作者，请手动补充后引用格式会自动更新。
          </p>
        ) : null}
      </section>

      {/* 引用格式 */}
      <section className="shrink-0 border-b border-slate-800/80 bg-slate-950/40">
        <div className="flex items-center justify-between gap-2 px-3 pt-2.5">
          <h3 className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
            <Quote className="size-3.5 text-emerald-400" aria-hidden />
            引用格式
          </h3>
          <span className="truncate text-[10px] text-slate-500">{activeStyleHint}</span>
        </div>

        <div role="tablist" aria-label="引用格式" className="flex flex-wrap gap-1 px-3 pt-2">
          {STYLE_TABS.map((tab) => {
            const active = style === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setStyle(tab.id)}
                title={tab.hint}
                className={`inline-flex min-h-7 items-center rounded-full px-2.5 text-[11px] font-medium ring-1 ring-inset transition-colors ${
                  active
                    ? 'bg-indigo-500/20 text-indigo-200 ring-indigo-500/40'
                    : 'bg-slate-900 text-slate-400 ring-slate-700 hover:text-slate-200'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        <div className="px-3 py-2">
          <pre className="max-h-44 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-slate-800 bg-slate-950/80 p-2.5 font-mono text-[11px] leading-relaxed text-slate-200">
            {formatted || '（元数据为空，填写标题后即可生成引用）'}
          </pre>

          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => void handleCopyCitation()}
              disabled={!canCopy}
              className="inline-flex min-h-7 items-center gap-1 rounded-lg bg-indigo-600 px-2.5 text-[11px] font-medium text-white transition-colors hover:bg-indigo-500 disabled:opacity-40"
            >
              {copiedKey === 'citation' ? (
                <Check className="size-3 text-emerald-200" aria-hidden />
              ) : (
                <Copy className="size-3" aria-hidden />
              )}
              {copiedKey === 'citation' ? '已复制' : '复制引用'}
            </button>

            <button
              type="button"
              onClick={handleDownloadBib}
              className="inline-flex min-h-7 items-center gap-1 rounded-lg border border-slate-700/80 bg-slate-900/80 px-2.5 text-[11px] font-medium text-slate-200 transition-colors hover:border-emerald-500/50 hover:text-white"
            >
              <Download className="size-3" aria-hidden />
              下载 .bib
            </button>

            {meta.doi ? (
              <a
                href={`https://doi.org/${meta.doi.replace(/^https?:\/\/(dx\.)?doi\.org\//i, '')}`}
                target="_blank"
                rel="noreferrer noopener"
                className="ml-auto inline-flex items-center gap-1 text-[10px] text-slate-400 underline decoration-slate-600 underline-offset-2 hover:text-indigo-300"
              >
                <FileText className="size-3" aria-hidden />
                打开 DOI
              </a>
            ) : null}
          </div>

          {notice ? (
            <p role="status" className="mt-1.5 text-[10px] text-indigo-300/90">
              {notice}
            </p>
          ) : null}
        </div>
      </section>

      {/* 文末参考文献 */}
      <section className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex shrink-0 items-center justify-between gap-2 px-3 pt-2.5">
          <h3 className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
            <FileText className="size-3.5 text-sky-400" aria-hidden />
            文末参考文献
            <span className="rounded-full bg-slate-800 px-1.5 text-[10px] tabular-nums text-slate-400">
              {references.length}
            </span>
          </h3>
          {query ? (
            <span className="text-[10px] tabular-nums text-slate-500">
              {filteredReferences.length}/{references.length}
            </span>
          ) : null}
        </div>

        <div className="shrink-0 px-3 py-2">
          <div className="relative">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-slate-500"
              aria-hidden
            />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索作者、标题或 DOI"
              aria-label="搜索参考文献"
              spellCheck={false}
              autoComplete="off"
              className={`${inputClass} pl-8 pr-8`}
            />
            {query ? (
              <button
                type="button"
                onClick={() => setQuery('')}
                aria-label="清空搜索"
                className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-1 text-slate-500 transition-colors hover:bg-slate-800 hover:text-slate-200"
              >
                <X className="size-3" aria-hidden />
              </button>
            ) : null}
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-4">
          {references.length === 0 ? (
            <div className="mt-6 flex flex-col items-center gap-1.5 px-3 text-center">
              <FileText className="size-6 text-slate-600" aria-hidden />
              <p className="text-[11px] text-slate-400">未识别到文末参考文献</p>
              <p className="text-[10px] leading-relaxed text-slate-600">
                需要正文包含「References / 参考文献 / Bibliography」章节。识别到后这里会逐条列出，
                方便边读边摘引。
              </p>
            </div>
          ) : filteredReferences.length === 0 ? (
            <p className="mt-6 text-center text-[11px] text-slate-500">没有匹配的参考文献。</p>
          ) : (
            <ul className="space-y-1.5">
              {filteredReferences.map((item) => {
                const copied = copiedKey === `ref-${item.index}`;
                return (
                  <li
                    key={item.id}
                    className="flex items-start gap-2 rounded-lg border border-slate-800 bg-slate-900/50 px-2 py-1.5 transition-colors hover:border-slate-700"
                  >
                    <span className="mt-0.5 shrink-0 rounded bg-slate-800 px-1 text-[10px] tabular-nums text-slate-400">
                      [{item.index + 1}]
                    </span>
                    <p
                      className="min-w-0 flex-1 text-[11px] leading-relaxed text-slate-300"
                      title={item.text}
                    >
                      {item.text}
                    </p>
                    <button
                      type="button"
                      onClick={() => void handleCopyReference(item.index, item.text)}
                      aria-label={`复制第 ${item.index + 1} 条参考文献`}
                      title={copied ? '已复制' : '复制该条参考文献'}
                      className="inline-flex min-h-6 min-w-6 shrink-0 items-center justify-center rounded-md border border-slate-800 text-slate-500 transition-colors hover:border-indigo-500/40 hover:text-indigo-300"
                    >
                      {copied ? (
                        <Check className="size-3 text-emerald-400" aria-hidden />
                      ) : (
                        <Copy className="size-3" aria-hidden />
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </section>
    </div>
  );
}

export default CitationsPanel;
