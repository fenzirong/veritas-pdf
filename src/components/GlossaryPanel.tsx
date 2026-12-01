/**
 * VeritasPDF — 术语库管理器
 *
 * 术语表是「严谨翻译」的硬约束：翻译引擎会把它注入系统提示词，
 * 并在质检阶段检查译文是否遵守（GLOSSARY_VIOLATION）。
 *
 * 两种作用域：
 *  - 全局（docId = null）：所有文档共享，适合学科通用术语。
 *  - 本文档（docId = 当前文档 id）：只在该 PDF 中生效，优先级更高。
 *
 * 本组件是受控组件：条目的持久化由上层完成，这里只负责表单、检索与展示。
 *
 * 付费级学术阅读器能力：
 *  - 「自动抽取论文术语」：把全文段落交给 `extractGlossaryCandidates`，
 *    以内联可折叠候选列表呈现（缩写 / 词组 / 术语 + 频次 + 可编辑中文译法），
 *    支持单条「加入」与「一键全部加入」，省掉逐条手敲。
 *  - 「导出 Anki CSV」：只在上层提供 `onExportAnkiCsv` 时出现；CSV 生成由
 *    studyExportService 负责，本组件不碰文件系统。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import {
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  Globe,
  ListPlus,
  Plus,
  Search,
  Sparkles,
  Trash2,
  Wand2,
  X,
} from 'lucide-react';
import type { ExtractedParagraph, ExtractedTermCandidate, GlossaryEntry } from '../types';
import { extractGlossaryCandidates } from '../services/termExtractor';

/* -------------------------------------------------------------------------- */
/* Props                                                                       */
/* -------------------------------------------------------------------------- */

export interface GlossaryPanelProps {
  /** 当前文档 id；为 null 时无法创建「本文档」作用域的术语 */
  docId: string | null;
  entries: GlossaryEntry[];
  onSaveEntry: (entry: GlossaryEntry) => void;
  onDeleteEntry: (id: string) => void;
  /** 全文段落：术语自动抽取的语料来源（缺省时抽取按钮只会提示无正文） */
  allParagraphs?: ExtractedParagraph[];
  /** 提供后标题栏出现「导出 Anki CSV」；导出实现由上层负责 */
  onExportAnkiCsv?: () => void;
}

/* -------------------------------------------------------------------------- */
/* 常量                                                                        */
/* -------------------------------------------------------------------------- */

type Scope = 'global' | 'document';

const DEFAULT_DOMAIN = 'computer-science';

/** 学术示例术语：CS / AI 论文里最容易译错、也最需要锁死的 5 个词 */
interface SampleTerm {
  sourceTerm: string;
  targetTerm: string;
  domain: string;
  notes: string;
}

const SAMPLE_TERMS: ReadonlyArray<SampleTerm> = [
  {
    sourceTerm: 'Transformer',
    targetTerm: 'Transformer（变换器架构）',
    domain: DEFAULT_DOMAIN,
    notes: '模型架构专名：首次出现保留英文原名并加中文注释，后文可沿用 Transformer。',
  },
  {
    sourceTerm: 'attention mechanism',
    targetTerm: '注意力机制',
    domain: DEFAULT_DOMAIN,
    notes: '不得译为「关注机制」「注意机制」。',
  },
  {
    sourceTerm: 'ablation study',
    targetTerm: '消融实验',
    domain: DEFAULT_DOMAIN,
    notes: '不得译为「切除研究」「删除实验」。',
  },
  {
    sourceTerm: 'tokenization',
    targetTerm: '分词',
    domain: DEFAULT_DOMAIN,
    notes: '指把文本切分为 token 的过程；tokenizer 相应译为「分词器」。',
  },
  {
    sourceTerm: 'hallucination',
    targetTerm: '幻觉',
    domain: DEFAULT_DOMAIN,
    notes: '指模型生成与事实不符的内容，不译为「臆想」「妄想」。',
  },
];

const DOMAIN_SUGGESTIONS = [
  'computer-science',
  'artificial-intelligence',
  'medicine',
  'law',
  'finance',
  'general',
];

/* -------------------------------------------------------------------------- */
/* 候选术语展示                                                                */
/* -------------------------------------------------------------------------- */

/** 一次「自动抽取」最多呈现的候选数（与 termExtractor 默认值一致） */
const MAX_CANDIDATES = 15;

const CANDIDATE_KIND_LABEL: Record<ExtractedTermCandidate['kind'], string> = {
  acronym: '缩写',
  phrase: '词组',
  technical: '术语',
};

const CANDIDATE_KIND_BADGE: Record<ExtractedTermCandidate['kind'], string> = {
  acronym: 'bg-violet-500/15 text-violet-300 ring-violet-500/30',
  phrase: 'bg-sky-500/15 text-sky-300 ring-sky-500/30',
  technical: 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/30',
};

/* -------------------------------------------------------------------------- */
/* 工具                                                                        */
/* -------------------------------------------------------------------------- */

function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

/** 生成稳定且唯一的条目 id；不安全上下文里 crypto.randomUUID 可能缺失 */
function createEntryId(): string {
  const globalCrypto = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  if (globalCrypto && typeof globalCrypto.randomUUID === 'function') {
    return `gl-${globalCrypto.randomUUID()}`;
  }
  return `gl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function normalize(term: string): string {
  return term.trim().toLowerCase();
}

/** 全局条目排在前，组内按创建时间倒序（新加的更显眼） */
function sortEntries(entries: GlossaryEntry[]): GlossaryEntry[] {
  return entries.slice().sort((a, b) => {
    const aScope = a.docId ? 1 : 0;
    const bScope = b.docId ? 1 : 0;
    if (aScope !== bScope) return aScope - bScope;
    return b.createdAt - a.createdAt;
  });
}

/* -------------------------------------------------------------------------- */
/* 原子组件                                                                     */
/* -------------------------------------------------------------------------- */

function Badge({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <span
      className={cx(
        'inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset',
        className,
      )}
    >
      {children}
    </span>
  );
}

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <label className="block">
      <span className="mb-1 flex items-baseline justify-between gap-2">
        <span className="text-[11px] font-medium text-zinc-400">{label}</span>
        {hint ? <span className="text-[10px] text-zinc-600">{hint}</span> : null}
      </span>
      {children}
    </label>
  );
}

const inputClass =
  'w-full rounded-lg border border-zinc-800 bg-zinc-900/80 px-2.5 py-1.5 text-[12.5px] text-zinc-100 ' +
  'placeholder:text-zinc-600 focus:border-emerald-500/60 focus:outline-none focus:ring-2 focus:ring-emerald-500/30';

/* -------------------------------------------------------------------------- */
/* 主组件                                                                       */
/* -------------------------------------------------------------------------- */

export function GlossaryPanel({
  docId,
  entries,
  onSaveEntry,
  onDeleteEntry,
  allParagraphs,
  onExportAnkiCsv,
}: GlossaryPanelProps) {
  const [sourceTerm, setSourceTerm] = useState('');
  const [targetTerm, setTargetTerm] = useState('');
  const [scope, setScope] = useState<Scope>('global');
  const [domain, setDomain] = useState('');
  const [notes, setNotes] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [scopeFilter, setScopeFilter] = useState<'all' | Scope>('all');
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  /** null 表示尚未抽取（候选面板不渲染）；空数组表示抽取过但没有候选 */
  const [candidates, setCandidates] = useState<ExtractedTermCandidate[] | null>(null);
  const [candidatesOpen, setCandidatesOpen] = useState(true);
  /** 候选源术语 → 用户可编辑的中文译法 */
  const [candidateTargets, setCandidateTargets] = useState<Record<string, string>>({});
  /** 上一次因译法为空而受阻的候选（只用于给那一行报错） */
  const [candidateIssue, setCandidateIssue] = useState<string | null>(null);

  const noticeTimer = useRef<number | null>(null);

  /** 文档关闭时回落到全局作用域 */
  useEffect(() => {
    if (!docId && scope === 'document') setScope('global');
  }, [docId, scope]);

  /** 换文档时丢弃上一份文档的候选列表，避免把 A 论文的候选加到 B 论文上 */
  useEffect(() => {
    setCandidates(null);
    setCandidateTargets({});
    setCandidateIssue(null);
  }, [docId]);

  useEffect(
    () => () => {
      if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
    },
    [],
  );

  const announce = useCallback((message: string) => {
    setNotice(message);
    if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setNotice(null), 4_000);
  }, []);

  /** 「作用域 + 源术语」唯一键，用于去重 */
  const existingKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const entry of entries) {
      keys.add(`${entry.docId ?? ''}::${normalize(entry.sourceTerm)}`);
    }
    return keys;
  }, [entries]);

  const makeEntry = useCallback(
    (term: SampleTerm, targetScope: Scope): GlossaryEntry => ({
      id: createEntryId(),
      docId: targetScope === 'document' ? docId : null,
      sourceTerm: term.sourceTerm,
      targetTerm: term.targetTerm,
      domain: term.domain || undefined,
      notes: term.notes || undefined,
      caseSensitive: false,
      createdAt: Date.now(),
    }),
    [docId],
  );

  /* ----------------------------- 提交新术语 ----------------------------- */

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const source = sourceTerm.trim();
    const target = targetTerm.trim();

    if (!source) {
      setError('请填写源术语。');
      return;
    }
    if (!target) {
      setError('请填写目标译法。');
      return;
    }
    if (scope === 'document' && !docId) {
      setError('未打开文档，无法创建本文档作用域的术语。');
      return;
    }

    const key = `${scope === 'document' ? docId : ''}::${normalize(source)}`;
    if (existingKeys.has(key)) {
      setError(
        scope === 'document'
          ? '本文档术语库中已存在该源术语，请直接删改现有条目。'
          : '全局术语库中已存在该源术语，请直接删改现有条目。',
      );
      return;
    }

    onSaveEntry(
      makeEntry(
        {
          sourceTerm: source,
          targetTerm: target,
          domain: domain.trim(),
          notes: notes.trim(),
        },
        scope,
      ),
    );

    setSourceTerm('');
    setTargetTerm('');
    setNotes('');
    setError(null);
    announce(`已添加术语「${source}」`);
  };

  /* ----------------------------- 载入示例 ------------------------------- */

  const handleLoadSamples = () => {
    const targetScope: Scope = scope === 'document' && docId ? 'document' : 'global';
    const scopeKey = targetScope === 'document' ? docId : '';
    let added = 0;
    let skipped = 0;

    for (const term of SAMPLE_TERMS) {
      const key = `${scopeKey}::${normalize(term.sourceTerm)}`;
      if (existingKeys.has(key)) {
        skipped += 1;
        continue;
      }
      onSaveEntry(makeEntry(term, targetScope));
      existingKeys.add(key);
      added += 1;
    }

    setError(null);
    if (added === 0) {
      announce(`示例术语已全部存在（跳过 ${skipped} 条）`);
    } else {
      announce(`已载入 ${added} 条示例术语${skipped > 0 ? `，跳过 ${skipped} 条重复` : ''}`);
    }
  };

  /* ------------------------- 自动抽取论文术语 --------------------------- */

  /** 候选术语写入当前作用域：有文档上下文时默认落到「本文档」 */
  const resolveCandidateScope = useCallback(
    (): Scope => (scope === 'document' && docId ? 'document' : 'global'),
    [docId, scope],
  );

  /** 写入一条候选；返回结果供调用方汇总播报 */
  const addCandidateEntry = useCallback(
    (candidate: ExtractedTermCandidate, target: string): 'added' | 'duplicate' | 'invalid' => {
      const sourceLabel = candidate.sourceTerm.trim();
      const targetLabel = target.trim();
      if (!sourceLabel || !targetLabel) return 'invalid';

      const targetScope = resolveCandidateScope();
      const scopeKey = targetScope === 'document' ? docId : '';
      const key = `${scopeKey ?? ''}::${normalize(sourceLabel)}`;
      if (existingKeys.has(key)) return 'duplicate';

      onSaveEntry(
        makeEntry(
          {
            sourceTerm: sourceLabel,
            targetTerm: targetLabel,
            domain: '',
            // 原文语境直接进备注：Anki 导出的 Context 列因此自带例句
            notes: candidate.sampleContext ? `原文语境：${candidate.sampleContext}` : '',
          },
          targetScope,
        ),
      );
      existingKeys.add(key);
      return 'added';
    },
    [docId, existingKeys, makeEntry, onSaveEntry, resolveCandidateScope],
  );

  const handleExtractCandidates = () => {
    const paragraphs = allParagraphs ?? [];
    const found = extractGlossaryCandidates(paragraphs, entries, MAX_CANDIDATES);

    const drafts: Record<string, string> = {};
    for (const candidate of found) drafts[candidate.sourceTerm] = candidate.suggestedTarget;

    setCandidateTargets(drafts);
    setCandidates(found);
    setCandidatesOpen(true);
    setCandidateIssue(null);
    setError(null);

    if (paragraphs.length === 0) {
      announce('尚未解析到正文段落，请先打开论文。');
      return;
    }
    announce(found.length === 0 ? '未发现值得加入的新术语。' : `抽取到 ${found.length} 个候选术语`);
  };

  const handleCloseCandidates = () => {
    setCandidates(null);
    setCandidateTargets({});
    setCandidateIssue(null);
  };

  const handleAddCandidate = (candidate: ExtractedTermCandidate) => {
    const result = addCandidateEntry(candidate, candidateTargets[candidate.sourceTerm] ?? '');

    if (result === 'invalid') {
      setCandidateIssue(candidate.sourceTerm);
      return;
    }

    setCandidateIssue(null);
    setCandidates((previous) =>
      previous ? previous.filter((item) => item.sourceTerm !== candidate.sourceTerm) : previous,
    );
    announce(
      result === 'added'
        ? `已加入术语「${candidate.sourceTerm}」`
        : `「${candidate.sourceTerm}」已在术语库中`,
    );
  };

  const handleAddAllCandidates = () => {
    if (!candidates || candidates.length === 0) return;

    let added = 0;
    let duplicate = 0;
    const stillMissing: ExtractedTermCandidate[] = [];

    for (const candidate of candidates) {
      const result = addCandidateEntry(candidate, candidateTargets[candidate.sourceTerm] ?? '');
      if (result === 'added') added += 1;
      else if (result === 'duplicate') duplicate += 1;
      else stillMissing.push(candidate);
    }

    setCandidates(stillMissing);
    setCandidateIssue(null);

    const parts = [`已加入 ${added} 条`];
    if (duplicate > 0) parts.push(`跳过 ${duplicate} 条已存在`);
    if (stillMissing.length > 0) parts.push(`${stillMissing.length} 条待补中文译法`);
    announce(parts.join('，'));
  };

  /* ----------------------------- 过滤 ---------------------------------- */

  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    return sortEntries(entries).filter((entry) => {
      if (scopeFilter === 'global' && entry.docId) return false;
      if (scopeFilter === 'document' && !entry.docId) return false;
      if (!keyword) return true;
      const haystack = [entry.sourceTerm, entry.targetTerm, entry.domain, entry.notes]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return haystack.includes(keyword);
    });
  }, [entries, scopeFilter, query]);

  const globalCount = useMemo(
    () => entries.reduce((sum, entry) => (entry.docId ? sum : sum + 1), 0),
    [entries],
  );
  const docCount = entries.length - globalCount;
  const canUseDocScope = Boolean(docId);

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-t-2xl border border-zinc-800 bg-zinc-950/95 text-zinc-200 shadow-2xl shadow-black/40 backdrop-blur md:rounded-none md:border-0 md:shadow-none">
      {/* 移动端底部抽屉把手 */}
      <div
        className="mx-auto mt-1.5 h-1 w-10 shrink-0 rounded-full bg-zinc-700 md:hidden"
        aria-hidden
      />

      {/* 标题 */}
      <header className="flex shrink-0 items-center justify-between gap-2 px-3 pb-2 pt-2 md:px-4 md:pt-3">
        <div className="min-w-0">
          <h2 className="flex items-center gap-1.5 text-sm font-semibold text-zinc-100">
            <BookOpen className="size-4 text-emerald-400" aria-hidden />
            术语库
          </h2>
          <p className="mt-0.5 text-[11px] text-zinc-500">
            全局 <span className="tabular-nums text-zinc-300">{globalCount}</span> 条 · 本文档{' '}
            <span className="tabular-nums text-zinc-300">{docCount}</span> 条 · 命中即强制服从
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {onExportAnkiCsv ? (
            <button
              type="button"
              onClick={onExportAnkiCsv}
              title="导出术语表与标注为 Anki 可直接导入的 CSV（UTF-8 BOM，中英对照）"
              className="inline-flex min-h-7 items-center gap-1 rounded-lg border border-zinc-700 px-2 text-[11px] font-medium text-zinc-300 transition-colors hover:border-emerald-500/50 hover:text-emerald-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/60"
            >
              <Download className="size-3" aria-hidden />
              导出 Anki CSV
            </button>
          ) : null}
          <Badge className="bg-zinc-900 text-zinc-400 ring-zinc-700">{entries.length} 条</Badge>
        </div>
      </header>

      {/* 新增表单 */}
      <form
        onSubmit={handleSubmit}
        className="shrink-0 space-y-2 border-y border-zinc-800/80 bg-zinc-900/30 px-3 py-2.5 md:px-4"
      >
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <Field label="源术语" hint="原文精确写法">
            <input
              value={sourceTerm}
              onChange={(event) => {
                setSourceTerm(event.target.value);
                if (error) setError(null);
              }}
              placeholder="attention mechanism"
              spellCheck={false}
              autoComplete="off"
              className={inputClass}
            />
          </Field>
          <Field label="目标译法" hint="必须逐字出现">
            <input
              value={targetTerm}
              onChange={(event) => {
                setTargetTerm(event.target.value);
                if (error) setError(null);
              }}
              placeholder="注意力机制"
              spellCheck={false}
              autoComplete="off"
              className={inputClass}
            />
          </Field>
        </div>

        {/* 作用域 */}
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11px] font-medium text-zinc-400">作用域</span>
          <div
            role="radiogroup"
            aria-label="术语作用域"
            className="inline-flex overflow-hidden rounded-lg border border-zinc-800 bg-zinc-900/70"
          >
            {(
              [
                {
                  id: 'global' as Scope,
                  label: '全局',
                  icon: <Globe className="size-3" aria-hidden />,
                },
                {
                  id: 'document' as Scope,
                  label: '本文档',
                  icon: <BookOpen className="size-3" aria-hidden />,
                },
              ] as ReadonlyArray<{ id: Scope; label: string; icon: ReactNode }>
            ).map((option) => {
              const active = scope === option.id;
              const disabled = option.id === 'document' && !canUseDocScope;
              return (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  disabled={disabled}
                  title={disabled ? '请先打开一份文档' : undefined}
                  onClick={() => setScope(option.id)}
                  className={cx(
                    'inline-flex min-h-7 items-center gap-1 px-2.5 text-[11px] font-medium transition-colors',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/60',
                    active
                      ? 'bg-emerald-500/15 text-emerald-300'
                      : 'text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-200',
                    disabled &&
                      'cursor-not-allowed text-zinc-600 hover:bg-transparent hover:text-zinc-600',
                  )}
                >
                  {option.icon}
                  {option.label}
                </button>
              );
            })}
          </div>
          <span className="text-[10px] text-zinc-600">
            {canUseDocScope ? '本文档优先于全局' : '未打开文档'}
          </span>
        </div>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <Field label="领域" hint="可选">
            <input
              value={domain}
              onChange={(event) => setDomain(event.target.value)}
              placeholder={DOMAIN_SUGGESTIONS[0]}
              list="glossary-domain-suggestions"
              spellCheck={false}
              autoComplete="off"
              className={inputClass}
            />
            <datalist id="glossary-domain-suggestions">
              {DOMAIN_SUGGESTIONS.map((item) => (
                <option key={item} value={item} />
              ))}
            </datalist>
          </Field>
          <Field label="备注" hint="可选">
            <input
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
              placeholder="如：不得译为「关注机制」"
              autoComplete="off"
              className={inputClass}
            />
          </Field>
        </div>

        {error ? (
          <p className="flex items-start gap-1 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2 py-1 text-[11px] leading-relaxed text-rose-200">
            <X className="mt-0.5 size-3 shrink-0" aria-hidden />
            <span>{error}</span>
          </p>
        ) : null}

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="submit"
            className="inline-flex min-h-8 items-center justify-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1 text-xs font-medium text-white transition-colors hover:bg-emerald-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/60"
          >
            <Plus className="size-3.5" aria-hidden />
            添加术语
          </button>
          <button
            type="button"
            onClick={handleLoadSamples}
            className="inline-flex min-h-8 items-center justify-center gap-1.5 rounded-lg border border-zinc-700 px-3 py-1 text-xs font-medium text-zinc-300 transition-colors hover:border-zinc-600 hover:text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/60"
            title="一次性载入 5 个常用 CS / AI 学术术语"
          >
            <Sparkles className="size-3.5" aria-hidden />
            载入学术示例术语
          </button>
          <button
            type="button"
            onClick={handleExtractCandidates}
            title="扫描全文段落，自动抽取缩写、学术词组与高频技术术语"
            className="inline-flex min-h-8 items-center justify-center gap-1.5 rounded-lg border border-emerald-600/40 bg-emerald-500/10 px-3 py-1 text-xs font-medium text-emerald-200 transition-colors hover:border-emerald-500/60 hover:bg-emerald-500/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/60"
          >
            <Wand2 className="size-3.5" aria-hidden />
            自动抽取论文术语
          </button>
          {notice ? (
            <span
              role="status"
              className="inline-flex items-center gap-1 text-[11px] text-emerald-300/90"
            >
              <Check className="size-3" aria-hidden />
              {notice}
            </span>
          ) : null}
        </div>
      </form>

      {/* 自动抽取的候选术语：内联、可折叠、逐条可加入 */}
      {candidates ? (
        <section
          aria-label="自动抽取的术语候选"
          className="shrink-0 border-b border-zinc-800/80 bg-emerald-500/[0.04] px-3 py-2 md:px-4"
        >
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setCandidatesOpen((open) => !open)}
              aria-expanded={candidatesOpen}
              className="flex min-w-0 items-center gap-1 rounded-md text-[12px] font-medium text-zinc-200 transition-colors hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/60"
            >
              {candidatesOpen ? (
                <ChevronDown className="size-3.5 shrink-0 text-zinc-500" aria-hidden />
              ) : (
                <ChevronRight className="size-3.5 shrink-0 text-zinc-500" aria-hidden />
              )}
              <Sparkles className="size-3.5 shrink-0 text-emerald-400" aria-hidden />
              <span className="truncate">
                候选术语 <span className="tabular-nums">{candidates.length}</span> 条 · 确认译法后加入
              </span>
            </button>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={handleAddAllCandidates}
                disabled={candidates.length === 0}
                className="inline-flex min-h-7 items-center gap-1 rounded-lg bg-emerald-600 px-2 text-[11px] font-medium text-white transition-colors hover:bg-emerald-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/60 disabled:cursor-not-allowed disabled:bg-zinc-800 disabled:text-zinc-500"
              >
                <ListPlus className="size-3" aria-hidden />
                一键全部加入
              </button>
              <button
                type="button"
                onClick={handleCloseCandidates}
                aria-label="关闭候选术语列表"
                title="关闭候选列表"
                className="inline-flex min-h-7 min-w-7 items-center justify-center rounded-lg border border-zinc-800 text-zinc-500 transition-colors hover:text-zinc-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/60"
              >
                <X className="size-3.5" aria-hidden />
              </button>
            </div>
          </div>

          {candidatesOpen ? (
            candidates.length === 0 ? (
              <p className="mt-1.5 rounded-lg border border-zinc-800 bg-zinc-900/50 px-2 py-2 text-[11px] leading-relaxed text-zinc-500">
                候选已处理完毕。再次点击「自动抽取论文术语」可重新扫描正文。
              </p>
            ) : (
              <ul className="mt-1.5 max-h-72 space-y-1.5 overflow-y-auto overscroll-contain pr-0.5">
                {candidates.map((candidate) => {
                  const draft = candidateTargets[candidate.sourceTerm] ?? '';
                  const hasIssue = candidateIssue === candidate.sourceTerm;
                  return (
                    <li
                      key={candidate.sourceTerm}
                      className="rounded-xl border border-zinc-800 bg-zinc-900/60 px-2 py-1.5"
                    >
                      <div className="flex items-start gap-1.5">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1">
                            <span className="break-words text-[12.5px] font-medium text-zinc-100">
                              {candidate.sourceTerm}
                            </span>
                            <Badge className={CANDIDATE_KIND_BADGE[candidate.kind]}>
                              {CANDIDATE_KIND_LABEL[candidate.kind]}
                            </Badge>
                            <Badge className="bg-zinc-800 tabular-nums text-zinc-400 ring-zinc-700">
                              ×{candidate.frequency}
                            </Badge>
                          </div>

                          {candidate.sampleContext ? (
                            <p className="mt-0.5 line-clamp-2 text-[10.5px] leading-relaxed text-zinc-600">
                              {candidate.sampleContext}
                            </p>
                          ) : null}

                          <input
                            value={draft}
                            onChange={(event) => {
                              const next = event.target.value;
                              setCandidateTargets((previous) => ({
                                ...previous,
                                [candidate.sourceTerm]: next,
                              }));
                              if (hasIssue && next.trim()) setCandidateIssue(null);
                            }}
                            placeholder="填写中文译法"
                            aria-label={`${candidate.sourceTerm} 的中文译法`}
                            spellCheck={false}
                            autoComplete="off"
                            className={cx(
                              inputClass,
                              'mt-1 min-h-7 py-1 text-[11.5px]',
                              hasIssue &&
                                'border-rose-500/70 focus:border-rose-500 focus:ring-rose-500/30',
                            )}
                          />
                        </div>

                        <button
                          type="button"
                          onClick={() => handleAddCandidate(candidate)}
                          title={draft.trim() ? `加入「${candidate.sourceTerm}」` : '请先填写中文译法'}
                          className="inline-flex min-h-7 shrink-0 items-center gap-1 rounded-lg bg-emerald-600 px-2 text-[11px] font-medium text-white transition-colors hover:bg-emerald-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/60"
                        >
                          <Plus className="size-3" aria-hidden />
                          加入
                        </button>
                      </div>

                      {hasIssue ? (
                        <p className="mt-1 text-[10.5px] text-rose-300">请先填写中文译法再加入。</p>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )
          ) : null}
        </section>
      ) : null}

      {/* 检索 */}
      <div className="shrink-0 space-y-1.5 px-3 py-2 md:px-4">
        <div className="relative">
          <Search
            className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-zinc-500"
            aria-hidden
          />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索源术语、译法、领域或备注"
            spellCheck={false}
            autoComplete="off"
            aria-label="搜索术语"
            className={cx(inputClass, 'pl-8 pr-8')}
          />
          {query ? (
            <button
              type="button"
              onClick={() => setQuery('')}
              aria-label="清空搜索"
              className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-1 text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
            >
              <X className="size-3" aria-hidden />
            </button>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="按作用域筛选">
          {(
            [
              { id: 'all' as 'all' | Scope, label: '全部' },
              { id: 'global' as 'all' | Scope, label: '全局' },
              { id: 'document' as 'all' | Scope, label: '本文档' },
            ] as ReadonlyArray<{ id: 'all' | Scope; label: string }>
          ).map((chip) => {
            const active = scopeFilter === chip.id;
            return (
              <button
                key={chip.id}
                type="button"
                onClick={() => setScopeFilter(chip.id)}
                aria-pressed={active}
                className={cx(
                  'inline-flex min-h-7 items-center rounded-full px-2.5 text-[11px] font-medium ring-1 ring-inset transition-colors',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/60',
                  active
                    ? 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/40'
                    : 'bg-zinc-900 text-zinc-400 ring-zinc-700 hover:text-zinc-200',
                )}
              >
                {chip.label}
              </button>
            );
          })}
          <span className="ml-auto text-[10px] tabular-nums text-zinc-600">
            {filtered.length}/{entries.length}
          </span>
        </div>
      </div>

      {/* 列表 */}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-6 md:px-3">
        {filtered.length === 0 ? (
          <div className="mt-8 flex flex-col items-center gap-2 px-4 text-center">
            <BookOpen className="size-7 text-zinc-600" aria-hidden />
            <p className="text-xs text-zinc-400">
              {entries.length === 0 ? '术语库还是空的。' : '没有匹配的术语。'}
            </p>
            <p className="text-[11px] leading-relaxed text-zinc-600">
              加入论文核心术语后，译文会被强制统一；也可以先载入学术示例术语看看效果。
            </p>
          </div>
        ) : (
          <ul className="space-y-1.5">
            {filtered.map((entry) => {
              const isDocScoped = Boolean(entry.docId);
              const pending = pendingDeleteId === entry.id;
              return (
                <li
                  key={entry.id}
                  className={cx(
                    'rounded-xl border px-2.5 py-2 transition-colors',
                    pending
                      ? 'border-rose-500/40 bg-rose-500/[0.06]'
                      : 'border-zinc-800 bg-zinc-900/50 hover:border-zinc-700',
                  )}
                >
                  <div className="flex items-start gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[12.5px] leading-snug">
                        <span className="break-words font-medium text-zinc-100">
                          {entry.sourceTerm}
                        </span>
                        <span className="text-zinc-600" aria-hidden>
                          →
                        </span>
                        <span className="break-words text-emerald-300">{entry.targetTerm}</span>
                      </p>

                      <div className="mt-1 flex flex-wrap items-center gap-1">
                        <Badge
                          className={
                            isDocScoped
                              ? 'bg-sky-500/15 text-sky-300 ring-sky-500/30'
                              : 'bg-zinc-700/30 text-zinc-300 ring-zinc-600/40'
                          }
                        >
                          {isDocScoped ? (
                            <BookOpen className="size-2.5" aria-hidden />
                          ) : (
                            <Globe className="size-2.5" aria-hidden />
                          )}
                          {isDocScoped ? '本文档' : '全局'}
                        </Badge>
                        {entry.domain ? (
                          <Badge className="bg-zinc-800 text-zinc-400 ring-zinc-700">
                            {entry.domain}
                          </Badge>
                        ) : null}
                        {entry.caseSensitive ? (
                          <Badge className="bg-zinc-800 text-zinc-400 ring-zinc-700">
                            区分大小写
                          </Badge>
                        ) : null}
                      </div>

                      {entry.notes ? (
                        <p className="mt-1 border-l-2 border-zinc-800 pl-2 text-[11px] leading-relaxed text-zinc-500">
                          {entry.notes}
                        </p>
                      ) : null}
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      {pending ? (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              onDeleteEntry(entry.id);
                              setPendingDeleteId(null);
                              announce(`已删除术语「${entry.sourceTerm}」`);
                            }}
                            className="inline-flex min-h-7 items-center gap-1 rounded-lg bg-rose-600 px-2 text-[11px] font-medium text-white transition-colors hover:bg-rose-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400/60"
                          >
                            <Check className="size-3" aria-hidden />
                            确认
                          </button>
                          <button
                            type="button"
                            onClick={() => setPendingDeleteId(null)}
                            aria-label="取消删除"
                            className="inline-flex min-h-7 min-w-7 items-center justify-center rounded-lg border border-zinc-800 text-zinc-500 transition-colors hover:text-zinc-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/60"
                          >
                            <X className="size-3.5" aria-hidden />
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setPendingDeleteId(entry.id)}
                          aria-label={`删除术语 ${entry.sourceTerm}`}
                          title="删除该术语"
                          className="inline-flex min-h-7 min-w-7 items-center justify-center rounded-lg border border-zinc-800 text-zinc-500 transition-colors hover:border-rose-500/40 hover:text-rose-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400/60"
                        >
                          <Trash2 className="size-3.5" aria-hidden />
                        </button>
                      )}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        {pendingDeleteId ? (
          <p className="mt-2 text-center text-[10px] text-zinc-600">
            删除后该术语不再约束后续翻译。
          </p>
        ) : null}
      </div>
    </div>
  );
}

export default GlossaryPanel;
