/**
 * SelectionPopover — 选词/选句浮层。
 *
 * 桌面端：贴着选区锚点悬浮的卡片，四边钳制在视口内，绝不溢出屏幕。
 * 移动端（`isMobile`）：底部抽屉式卡片，拇指可达，带拖拽手柄与安全区内边距。
 *
 * 职责边界：本组件只做「展示 + 收集用户意图」，翻译由 `translationEngine.translateWord`
 * 返回严谨的 `WordTranslationResult`，批注落库与术语表持久化交回上层回调。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactElement } from 'react';
import {
  BookOpen,
  Check,
  ChevronDown,
  Languages,
  Loader2,
  Plus,
  StickyNote,
  Strikethrough,
  Underline,
  X,
} from 'lucide-react';

import { translateWord } from '../services/translationEngine';
import type { TranslationCachePort } from '../services/translationEngine';
import type {
  AnnotationColor,
  AnnotationType,
  GlossaryEntry,
  QAIssue,
  TextSelectionInfo,
  TranslationConfig,
  TranslationQAReport,
  WordTranslationResult,
} from '../types';

/* -------------------------------------------------------------------------- */
/* Public contract                                                            */
/* -------------------------------------------------------------------------- */

export interface SelectionPopoverProps {
  selection: TextSelectionInfo;
  config: TranslationConfig;
  glossary: GlossaryEntry[];
  cache?: TranslationCachePort;
  defaultColor: AnnotationColor;
  isMobile: boolean;
  onAnnotate: (type: AnnotationType, color: AnnotationColor, comment?: string) => void;
  onAddGlossary: (sourceTerm: string, targetTerm: string) => void;
  /**
   * 收集「加入生词本」意图。缺省时不渲染该按钮——生词卡落库由上层负责，
   * 本组件只把严谨释义整理成一张待入库的卡片草稿。
   */
  onAddVocab?: (card: {
    word: string;
    phonetic?: string;
    meaning: string;
    contextSentence: string;
    pageNumber: number;
  }) => void;
  onClose: () => void;
  /**
   * Feature flag（`FeatureFlags.annotations`）：高亮 / 下划线 / 删除线 / 批注入口
   * 与便签输入框、存为批注按钮。
   * @default true
   */
  enableAnnotations?: boolean;
  /**
   * Feature flag（`FeatureFlags.wordTranslation`）：严谨选词翻译区块，
   * 含短选区自动翻译副作用。
   * @default true
   */
  enableWordTranslation?: boolean;
}

/* -------------------------------------------------------------------------- */
/* Tokens                                                                     */
/* -------------------------------------------------------------------------- */

/** 选区长度不超过该阈值时自动触发严谨选词翻译。 */
const AUTO_TRANSLATE_MAX_CHARS = 80;
const CARD_EDGE = 12;
const CARD_GAP = 10;
const FALLBACK_CARD_WIDTH = 352;
const FALLBACK_CARD_HEIGHT = 300;

const HIGHLIGHT_COLORS: readonly AnnotationColor[] = ['yellow', 'green', 'blue', 'pink', 'purple'];

const SWATCH_CLASSES: Record<AnnotationColor, string> = {
  yellow: 'bg-amber-300 hover:bg-amber-200',
  green: 'bg-emerald-300 hover:bg-emerald-200',
  blue: 'bg-sky-300 hover:bg-sky-200',
  pink: 'bg-pink-300 hover:bg-pink-200',
  purple: 'bg-violet-300 hover:bg-violet-200',
};

const SWATCH_LABELS: Record<AnnotationColor, string> = {
  yellow: '黄色高亮',
  green: '绿色高亮',
  blue: '蓝色高亮',
  pink: '粉色高亮',
  purple: '紫色高亮',
};

const COLOR_LABELS_TEXT: Record<AnnotationColor, string> = {
  yellow: '黄',
  green: '绿',
  blue: '蓝',
  pink: '粉',
  purple: '紫',
};

const PROVIDER_LABELS: Record<TranslationConfig['provider'], string> = {
  'openai-compatible': 'OpenAI 兼容',
  ollama: 'Ollama',
  deepl: 'DeepL',
  'demo-rigorous': '离线严谨词库',
};

type TranslateStatus = 'idle' | 'loading' | 'ready' | 'error';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function qaRingClasses(qa: TranslationQAReport): string {
  if (qa.passed) {
    return 'bg-emerald-500/12 text-emerald-700 ring-emerald-500/30 dark:text-emerald-300';
  }
  return qa.score >= 70
    ? 'bg-amber-500/12 text-amber-700 ring-amber-500/30 dark:text-amber-300'
    : 'bg-rose-500/12 text-rose-700 ring-rose-500/30 dark:text-rose-300';
}

function severityLabel(issue: QAIssue): string {
  return issue.severity === 'error' ? '错误' : '提醒';
}

function buildAnnotationComment(result: WordTranslationResult): string {
  const lines: string[] = [result.word];
  if (result.phonetic) lines.push(`/${result.phonetic.replace(/^\/|\/$/g, '')}/`);
  if (result.partOfSpeech) lines.push(result.partOfSpeech);
  lines.push(`语境义：${result.contextualMeaning}`);
  if (result.literalMeaning && result.literalMeaning !== result.contextualMeaning) {
    lines.push(`字面义：${result.literalMeaning}`);
  }
  if (result.domainNotes) lines.push(`领域注记：${result.domainNotes}`);
  if (result.alternatives.length > 0) lines.push(`备选：${result.alternatives.join('；')}`);
  lines.push(`质检：${result.qa.score}/100（${result.qa.passed ? '通过' : '未通过'}）`);
  return lines.join('\n');
}

/* -------------------------------------------------------------------------- */
/* Component                                                                  */
/* -------------------------------------------------------------------------- */

export function SelectionPopover(props: SelectionPopoverProps): ReactElement {
  const {
    selection,
    config,
    glossary,
    cache,
    defaultColor,
    isMobile,
    onAnnotate,
    onAddGlossary,
    onAddVocab,
    onClose,
    enableAnnotations = true,
    enableWordTranslation = true,
  } = props;

  const word = selection.text.trim();
  const isShortSelection = word.length > 0 && word.length <= AUTO_TRANSLATE_MAX_CHARS;

  // 特性开关：关掉的区块整段不渲染，相关副作用也一并跳过。
  const showAnnotations = enableAnnotations;
  const showWordTranslation = enableWordTranslation;
  const showActionsBar = showAnnotations || showWordTranslation;

  const cardRef = useRef<HTMLDivElement | null>(null);
  const requestIdRef = useRef(0);
  const latestRef = useRef<{
    config: TranslationConfig;
    glossary: GlossaryEntry[];
    cache?: TranslationCachePort;
  }>({ config, glossary, cache });
  const noteInputRef = useRef<HTMLTextAreaElement | null>(null);
  const vocabTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [status, setStatus] = useState<TranslateStatus>('idle');
  const [result, setResult] = useState<WordTranslationResult | null>(null);
  const [errorMessage, setErrorMessage] = useState('');
  const [activeColor, setActiveColor] = useState<AnnotationColor>(defaultColor);
  const [noteOpen, setNoteOpen] = useState(false);
  const [noteText, setNoteText] = useState('');
  const [glossaryAdded, setGlossaryAdded] = useState(false);
  const [vocabAdded, setVocabAdded] = useState(false);
  const [savedAsAnnotation, setSavedAsAnnotation] = useState(false);
  const [issuesOpen, setIssuesOpen] = useState(false);
  const [position, setPosition] = useState<{ left: number; top: number; ready: boolean }>({
    left: 0,
    top: 0,
    ready: false,
  });

  // 把最新 props 镜像进 ref：翻译请求不会因为父组件重渲染而被打断或重置。
  useEffect(() => {
    latestRef.current = { config, glossary, cache };
  });

  useEffect(() => {
    setActiveColor(defaultColor);
  }, [defaultColor]);

  /* ------------------------------- translate ------------------------------ */

  const translate = useCallback(
    async (rawWord: string) => {
      const trimmed = rawWord.trim();
      if (!trimmed) return;

      const requestId = requestIdRef.current + 1;
      requestIdRef.current = requestId;
      setStatus('loading');
      setErrorMessage('');
      setSavedAsAnnotation(false);

      try {
        const { config: cfg, glossary: gl, cache: port } = latestRef.current;
        const next = await translateWord({
          word: trimmed,
          contextSentence: selection.contextText,
          config: cfg,
          glossary: gl,
          cache: port,
        });
        if (requestIdRef.current !== requestId) return;
        setResult(next);
        setStatus('ready');
      } catch (error) {
        if (requestIdRef.current !== requestId) return;
        setStatus('error');
        setErrorMessage(error instanceof Error ? error.message : '严谨翻译失败，请检查翻译配置。');
      }
    },
    [selection.contextText],
  );

  // 选区变化时重置状态；短选区（<= 80 字符）自动翻译，长选区等用户点按钮。
  // 选词翻译被关掉时，不发起任何请求，也不进入 loading 态。
  useEffect(() => {
    requestIdRef.current += 1;
    if (vocabTimerRef.current !== null) {
      clearTimeout(vocabTimerRef.current);
      vocabTimerRef.current = null;
    }
    setResult(null);
    setStatus('idle');
    setErrorMessage('');
    setNoteOpen(false);
    setNoteText('');
    setGlossaryAdded(false);
    setVocabAdded(false);
    setSavedAsAnnotation(false);
    setIssuesOpen(false);

    if (!enableWordTranslation) return;

    const trimmed = selection.text.trim();
    if (trimmed.length > 0 && trimmed.length <= AUTO_TRANSLATE_MAX_CHARS) {
      void translate(trimmed);
    }
  }, [selection.text, selection.contextText, translate, enableWordTranslation]);

  /* ------------------------------- position ------------------------------- */

  useLayoutEffect(() => {
    if (isMobile) return;
    const card = cardRef.current;
    if (!card) return;

    const measure = () => {
      const rect = card.getBoundingClientRect();
      const width = rect.width || FALLBACK_CARD_WIDTH;
      const height = rect.height || FALLBACK_CARD_HEIGHT;
      const viewportWidth = window.innerWidth;
      const viewportHeight = window.innerHeight;

      const maxLeft = Math.max(CARD_EDGE, viewportWidth - width - CARD_EDGE);
      const left = clamp(selection.anchorX - width / 2, CARD_EDGE, maxLeft);

      let top = selection.anchorY - height - CARD_GAP;
      if (top < CARD_EDGE) {
        top = clamp(
          selection.anchorY + 18,
          CARD_EDGE,
          Math.max(CARD_EDGE, viewportHeight - height - CARD_EDGE),
        );
      }

      setPosition({ left, top, ready: true });
    };

    measure();

    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(card);
    window.addEventListener('resize', measure);

    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [isMobile, selection.anchorX, selection.anchorY, status, noteOpen, issuesOpen, glossaryAdded, vocabAdded]);

  /* -------------------------------- actions ------------------------------- */

  useEffect(() => {
    const handler = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [onClose]);

  useEffect(() => {
    if (noteOpen) noteInputRef.current?.focus();
  }, [noteOpen]);

  const handleAnnotate = useCallback(
    (type: AnnotationType, color: AnnotationColor, comment?: string) => {
      onAnnotate(type, color, comment);
      onClose();
    },
    [onAnnotate, onClose],
  );

  const handleSubmitNote = useCallback(() => {
    const trimmed = noteText.trim();
    handleAnnotate('note', activeColor, trimmed.length > 0 ? trimmed : undefined);
  }, [activeColor, handleAnnotate, noteText]);

  const handleAddGlossary = useCallback(() => {
    if (!result) return;
    const target = result.contextualMeaning.trim();
    if (!target) return;
    onAddGlossary(result.word, target);
    setGlossaryAdded(true);
  }, [onAddGlossary, result]);

  // 「已加入生词本」只作一次性确认：约 2 秒后自动回到可再次添加的状态。
  const handleAddVocab = useCallback(() => {
    if (!result || !onAddVocab) return;
    onAddVocab({
      word: result.word,
      phonetic: result.phonetic,
      meaning: result.contextualMeaning,
      contextSentence: result.contextSentence,
      pageNumber: selection.pageNumber,
    });
    setVocabAdded(true);
    if (vocabTimerRef.current !== null) clearTimeout(vocabTimerRef.current);
    vocabTimerRef.current = setTimeout(() => {
      vocabTimerRef.current = null;
      setVocabAdded(false);
    }, 2000);
  }, [onAddVocab, result, selection.pageNumber]);

  useEffect(
    () => () => {
      if (vocabTimerRef.current !== null) {
        clearTimeout(vocabTimerRef.current);
        vocabTimerRef.current = null;
      }
    },
    [],
  );

  const handleSaveAnnotation = useCallback(() => {
    if (!result) return;
    onAnnotate('note', activeColor, buildAnnotationComment(result));
    setSavedAsAnnotation(true);
  }, [activeColor, onAnnotate, result]);

  const glossaryKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const entry of glossary) keys.add(entry.sourceTerm.trim().toLowerCase());
    return keys;
  }, [glossary]);

  const alreadyInGlossary =
    glossaryAdded || (result ? glossaryKeys.has(result.word.trim().toLowerCase()) : false);

  const noteKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      handleSubmitNote();
    }
  };

  /* -------------------------------- content ------------------------------- */

  const content = (
    <>
      {/* header */}
      <div className="flex items-start gap-2 border-b border-slate-200/80 px-3 pt-2.5 pb-2 dark:border-slate-700/70">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="truncate text-sm font-semibold text-slate-900 dark:text-slate-100">
              {word.length > 0 ? word : '（空选区）'}
            </span>
            {result?.phonetic ? (
              <span className="shrink-0 text-[11px] text-slate-500 dark:text-slate-400">
                /{result.phonetic.replace(/^\/|\/$/g, '')}/
              </span>
            ) : null}
            {result?.partOfSpeech ? (
              <span className="shrink-0 rounded bg-slate-100 px-1.5 py-px text-[10px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                {result.partOfSpeech}
              </span>
            ) : null}
          </div>
          <p className="mt-0.5 text-[10px] text-slate-400 dark:text-slate-500">
            {word.length} 字符 · 第 {selection.pageNumber} 页 · {PROVIDER_LABELS[config.provider]}
            {result?.cached ? ' · 缓存命中' : ''}
          </p>
        </div>
        <button
          type="button"
          aria-label="关闭"
          onClick={onClose}
          className="shrink-0 rounded p-1 text-slate-400 transition hover:bg-slate-100 hover:text-slate-600 dark:hover:bg-slate-800 dark:hover:text-slate-200"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>

      {/* quick actions */}
      {showActionsBar ? (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-200/80 px-3 py-2 dark:border-slate-700/70">
          {showAnnotations ? (
            <>
              {HIGHLIGHT_COLORS.map((color) => (
                <button
                  key={color}
                  type="button"
                  title={SWATCH_LABELS[color]}
                  aria-label={SWATCH_LABELS[color]}
                  onClick={() => {
                    setActiveColor(color);
                    handleAnnotate('highlight', color);
                  }}
                  className={[
                    'h-5 w-5 rounded-full ring-1 ring-black/10 transition dark:ring-white/20',
                    SWATCH_CLASSES[color],
                    activeColor === color ? 'ring-2 ring-slate-900 dark:ring-white' : '',
                  ].join(' ')}
                />
              ))}

              <span className="mx-0.5 h-4 w-px bg-slate-200 dark:bg-slate-700" aria-hidden="true" />

              <button
                type="button"
                title="下划线"
                onClick={() => handleAnnotate('underline', activeColor)}
                className="flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium text-slate-600 transition hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                <Underline className="h-3.5 w-3.5" aria-hidden="true" />
                下划线
              </button>

              <button
                type="button"
                title="删除线"
                onClick={() => handleAnnotate('strikethrough', activeColor)}
                className="flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium text-slate-600 transition hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                <Strikethrough className="h-3.5 w-3.5" aria-hidden="true" />
                删除线
              </button>

              <button
                type="button"
                title="添加批注"
                onClick={() => setNoteOpen((open) => !open)}
                className={[
                  'flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium transition',
                  noteOpen
                    ? 'bg-indigo-50 text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300'
                    : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800',
                ].join(' ')}
              >
                <StickyNote className="h-3.5 w-3.5" aria-hidden="true" />
                批注
              </button>
            </>
          ) : null}

          {showAnnotations && showWordTranslation ? (
            <span className="mx-0.5 h-4 w-px bg-slate-200 dark:bg-slate-700" aria-hidden="true" />
          ) : null}

          {showWordTranslation ? (
            <>
              <button
                type="button"
                title="严谨选词翻译"
                onClick={() => {
                  void translate(word);
                }}
                disabled={status === 'loading' || word.length === 0}
                className="flex items-center gap-1 rounded-md bg-indigo-600 px-2 py-1 text-[11px] font-semibold text-white transition hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {status === 'loading' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Languages className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                严谨选词翻译
              </button>
              {!isShortSelection ? (
                <span className="text-[10px] text-slate-400 dark:text-slate-500">
                  长选区需手动触发
                </span>
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}

      {/* inline note input */}
      {showAnnotations && noteOpen ? (
        <div className="border-b border-slate-200/80 px-3 py-2 dark:border-slate-700/70">
          <textarea
            ref={noteInputRef}
            rows={2}
            value={noteText}
            onChange={(event) => setNoteText(event.target.value)}
            onKeyDown={noteKeyDown}
            placeholder="写下批注…（Ctrl/⌘ + Enter 保存）"
            className="w-full resize-none rounded-md border border-slate-200 bg-white px-2 py-1.5 text-xs text-slate-800 outline-none transition focus:border-indigo-400 focus:ring-2 focus:ring-indigo-200/60 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:focus:ring-indigo-500/30"
          />
          <div className="mt-1.5 flex items-center justify-between">
            <span className="text-[10px] text-slate-400 dark:text-slate-500">
              颜色：{COLOR_LABELS_TEXT[activeColor]}
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setNoteOpen(false);
                  setNoteText('');
                }}
                className="rounded-md px-2 py-1 text-[11px] font-medium text-slate-500 transition hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800"
              >
                取消
              </button>
              <button
                type="button"
                onClick={handleSubmitNote}
                className="rounded-md bg-slate-900 px-2 py-1 text-[11px] font-semibold text-white transition hover:bg-slate-700 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white"
              >
                保存批注
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* translation body */}
      {showWordTranslation ? (
        <div className="px-3 py-2.5">
          {status === 'loading' ? (
          <div className="flex items-center gap-2 py-2 text-xs text-slate-500 dark:text-slate-400">
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            正在结合上下文做严谨释义…
          </div>
        ) : null}

        {status === 'error' ? (
          <div className="rounded-md border border-rose-200 bg-rose-50/70 px-2 py-1.5 text-[11px] text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300">
            <p>{errorMessage}</p>
            <button
              type="button"
              onClick={() => {
                void translate(word);
              }}
              className="mt-1 font-semibold underline decoration-dotted underline-offset-2"
            >
              重试
            </button>
          </div>
        ) : null}

        {status === 'ready' && result ? (
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[10px] font-semibold uppercase tracking-wide text-slate-400 dark:text-slate-500">
                语境义
              </span>
              <button
                type="button"
                onClick={() => setIssuesOpen((open) => !open)}
                className={[
                  'flex items-center gap-1 rounded-full px-2 py-px text-[10px] font-semibold ring-1 transition',
                  qaRingClasses(result.qa),
                ].join(' ')}
              >
                QA {result.qa.score}/100
                <span className="font-normal">{result.qa.passed ? '通过' : '待改'}</span>
                <ChevronDown
                  className={`h-3 w-3 transition-transform ${issuesOpen ? 'rotate-180' : ''}`}
                  aria-hidden="true"
                />
              </button>
            </div>

            <p className="text-[13px] leading-relaxed font-medium text-slate-900 dark:text-slate-100">
              {result.contextualMeaning}
            </p>

            {result.literalMeaning && result.literalMeaning !== result.contextualMeaning ? (
              <p className="text-[11px] leading-snug text-slate-500 dark:text-slate-400">
                <span className="font-semibold text-slate-600 dark:text-slate-300">字面义：</span>
                {result.literalMeaning}
              </p>
            ) : null}

            {result.domainNotes ? (
              <p className="rounded-md bg-slate-50 px-2 py-1.5 text-[11px] leading-snug text-slate-600 dark:bg-slate-800/60 dark:text-slate-300">
                <span className="font-semibold">领域注记：</span>
                {result.domainNotes}
              </p>
            ) : null}

            {result.alternatives.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1">
                <span className="text-[10px] font-semibold text-slate-400 dark:text-slate-500">
                  备选
                </span>
                {result.alternatives.map((alt) => (
                  <span
                    key={alt}
                    className="rounded-full bg-indigo-50 px-1.5 py-px text-[10px] font-medium text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300"
                  >
                    {alt}
                  </span>
                ))}
              </div>
            ) : null}

            {issuesOpen ? (
              <div className="rounded-md border border-slate-200 bg-slate-50/70 px-2 py-1.5 dark:border-slate-700 dark:bg-slate-800/50">
                <p className="text-[10px] font-semibold text-slate-500 dark:text-slate-400">质检明细</p>
                {result.qa.issues.length === 0 ? (
                  <p className="mt-0.5 text-[10px] text-emerald-600 dark:text-emerald-400">
                    未发现占位符 / 数字 / 术语一致性问题。
                  </p>
                ) : (
                  <ul className="mt-1 space-y-1">
                    {result.qa.issues.map((issue) => (
                      <li
                        key={`${issue.code}-${issue.message}`}
                        className="text-[10px] leading-snug text-slate-600 dark:text-slate-300"
                      >
                        <span
                          className={
                            issue.severity === 'error'
                              ? 'font-semibold text-rose-600 dark:text-rose-400'
                              : 'font-semibold text-amber-600 dark:text-amber-400'
                          }
                        >
                          [{severityLabel(issue)}] {issue.code}
                        </span>
                        <span> — {issue.message}</span>
                        {issue.detail ? (
                          <span className="text-slate-400 dark:text-slate-500">
                            （{issue.detail}）
                          </span>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ) : null}

            {selection.contextText ? (
              <p className="border-l-2 border-indigo-300/70 pl-2 text-[10px] leading-snug text-slate-500 italic dark:border-indigo-500/50 dark:text-slate-400">
                {selection.contextText.length > 220
                  ? `${selection.contextText.slice(0, 220)}…`
                  : selection.contextText}
              </p>
            ) : null}

            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
              <button
                type="button"
                onClick={handleAddGlossary}
                disabled={alreadyInGlossary}
                className={[
                  'flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-semibold transition',
                  alreadyInGlossary
                    ? 'cursor-default bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                    : 'bg-slate-900 text-white hover:bg-slate-700 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white',
                ].join(' ')}
              >
                {alreadyInGlossary ? (
                  <Check className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                {alreadyInGlossary ? '已在术语表' : '加入术语表'}
              </button>

              {onAddVocab ? (
                <button
                  type="button"
                  onClick={handleAddVocab}
                  disabled={vocabAdded}
                  aria-label="加入生词本"
                  className={[
                    'flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-semibold transition',
                    vocabAdded
                      ? 'cursor-default border-emerald-500/30 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                      : 'border-indigo-200 text-indigo-700 hover:bg-indigo-50 dark:border-indigo-500/40 dark:text-indigo-300 dark:hover:bg-indigo-500/10',
                  ].join(' ')}
                >
                  {vocabAdded ? (
                    <Check className="h-3.5 w-3.5" aria-hidden="true" />
                  ) : (
                    <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  {vocabAdded ? '已加入生词本' : '加入生词本'}
                </button>
              ) : null}

              {showAnnotations ? (
                <button
                  type="button"
                  onClick={handleSaveAnnotation}
                  disabled={savedAsAnnotation}
                  className="flex items-center gap-1 rounded-md border border-slate-200 px-2 py-1 text-[11px] font-semibold text-slate-700 transition hover:bg-slate-50 disabled:cursor-default disabled:text-emerald-700 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800 dark:disabled:text-emerald-300"
                >
                  {savedAsAnnotation ? (
                    <Check className="h-3.5 w-3.5" aria-hidden="true" />
                  ) : (
                    <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  {savedAsAnnotation ? '已存为批注' : '存为批注'}
                </button>
              ) : null}
            </div>
          </div>
        ) : null}

        {status === 'idle' ? (
          <p className="py-1 text-[11px] text-slate-400 dark:text-slate-500">
            {isShortSelection
              ? '还没拿到释义，点「严谨选词翻译」再试一次。'
              : '选区较长，点「严谨选词翻译」按语境做严谨释义。'}
          </p>
        ) : null}
        </div>
      ) : null}
    </>
  );  /* -------------------------------- shells -------------------------------- */

  if (isMobile) {
    return (
      <div className="fixed inset-0 z-50" role="dialog" aria-modal="true" aria-label="选词翻译">
        <button
          type="button"
          aria-label="关闭翻译浮层"
          onClick={onClose}
          className="absolute inset-0 h-full w-full cursor-default bg-slate-950/40 backdrop-blur-[1px]"
        />
        <div className="absolute inset-x-0 bottom-0 max-h-[78vh] overflow-y-auto rounded-t-2xl border-t border-slate-200 bg-white pb-[env(safe-area-inset-bottom)] shadow-[0_-8px_32px_-8px_rgba(15,23,42,0.45)] dark:border-slate-700 dark:bg-slate-900">
          <div className="flex justify-center pt-2 pb-1">
            <span
              className="h-1.5 w-10 rounded-full bg-slate-300 dark:bg-slate-600"
              aria-hidden="true"
            />
          </div>
          {content}
        </div>
      </div>
    );
  }

  return (
    <div className="pointer-events-none fixed inset-0 z-50">
      <div
        ref={cardRef}
        role="dialog"
        aria-label="选词翻译"
        className="pointer-events-auto fixed w-[min(22rem,calc(100vw-1.5rem))] overflow-hidden rounded-xl border border-slate-200 bg-white/98 shadow-[0_18px_40px_-16px_rgba(15,23,42,0.45)] backdrop-blur dark:border-slate-700 dark:bg-slate-900/98"
        style={{
          left: position.left,
          top: position.top,
          visibility: position.ready ? 'visible' : 'hidden',
        }}
      >
        {content}
      </div>
    </div>
  );
}

export default SelectionPopover;
