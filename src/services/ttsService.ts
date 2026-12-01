/**
 * VeritasPDF - Bilingual TTS read-aloud engine.
 *
 * 参考实现：
 * - Readest / Speechify：段落级朗读队列，逐段高亮 + 可中断跳转
 * - Kindle / 微信读书：原文 / 译文 / 双语三种朗读模式，倍速切换不丢当前段
 *
 * 设计要点：
 * 1. 纯函数 `buildTtsQueue` 负责把「段落 + 译文」编排成扁平的朗读队列，可被单测覆盖；
 * 2. `TtsController` 只包一层 `window.speechSynthesis`，用「generation 代际号」区分
 *    `cancel()` 触发的 onend/onerror 回调与真实播放结束，避免跳段时连环误触发；
 * 3. 浏览器不支持 speechSynthesis 时（jsdom、部分 WebView）不抛异常，统一走 `onError`
 *    并保持 UI 可降级。
 */

import type { ExtractedParagraph, ParagraphTranslationResult, TtsMode } from '../types';

/* -------------------------------------------------------------------------- */
/* 常量                                                                        */
/* -------------------------------------------------------------------------- */

/** 原文朗读语言（学术 PDF 默认英文）。 */
export const TTS_SOURCE_LANG = 'en-US';
/** 译文朗读语言（默认简体中文）。 */
export const TTS_TRANSLATED_LANG = 'zh-CN';

/** 界面上的模式中文名，播放器条与测试共用一份。 */
export const TTS_MODE_LABELS: Record<TtsMode, string> = {
  source: '原文',
  translated: '译文',
  bilingual: '双语',
};

/** 倍速循环档位：0.8x → 1.0x → 1.25x → 1.5x。 */
export const TTS_RATE_STEPS: readonly number[] = [0.8, 1, 1.25, 1.5];

/** 队列条目中文案标签。 */
export const TTS_ITEM_LABELS = {
  source: '原文',
  translated: '译文',
} as const;

export const TTS_RATE_MIN = 0.5;
export const TTS_RATE_MAX = 2;

/* -------------------------------------------------------------------------- */
/* 公共契约                                                                     */
/* -------------------------------------------------------------------------- */

export interface TtsQueueItem {
  paragraphId: string;
  text: string;
  lang: string;
  label?: string;
}

export interface TtsCallbacks {
  onStartItem?: (item: TtsQueueItem, index: number) => void;
  onEndAll?: () => void;
  onError?: (err: string) => void;
}

/* -------------------------------------------------------------------------- */
/* 能力探测                                                                     */
/* -------------------------------------------------------------------------- */

type SpeechScope = {
  speechSynthesis?: unknown;
  SpeechSynthesisUtterance?: unknown;
};

function speechScope(): SpeechScope {
  const scope = (typeof window !== 'undefined' ? window : globalThis) as SpeechScope;
  return scope ?? {};
}

/**
 * 当前环境是否可用原生语音合成。
 * jsdom / 无 Web Speech API 的 WebView 返回 false，UI 据此禁用朗读入口。
 */
export function isTtsSupported(): boolean {
  try {
    const scope = speechScope();
    if (!scope.speechSynthesis) return false;
    if (typeof scope.SpeechSynthesisUtterance === 'function') return true;
    // 极少数环境只暴露 speechSynthesis（部分内嵌 WebView stub），仍需构造器才能朗读。
    const fallback = (globalThis as SpeechScope).SpeechSynthesisUtterance;
    return typeof fallback === 'function';
  } catch {
    return false;
  }
}

/* -------------------------------------------------------------------------- */
/* 队列编排                                                                     */
/* -------------------------------------------------------------------------- */

function normalizeSpeakable(text: string | null | undefined): string {
  if (typeof text !== 'string') return '';
  // 朗读前压平空白与换行：多段空白在 TTS 里会被读成不自然的停顿。
  return text.replace(/\s+/g, ' ').trim();
}

/** 阅读顺序：页码 → 页内序号 → 分栏 → 原顺序（sort 稳定）。 */
function readingOrder(a: ExtractedParagraph, b: ExtractedParagraph): number {
  return (
    (a.pageNumber ?? 0) - (b.pageNumber ?? 0) ||
    (a.indexOnPage ?? 0) - (b.indexOnPage ?? 0) ||
    (a.column ?? 0) - (b.column ?? 0)
  );
}

/**
 * 按朗读模式编排队列。
 *
 * - `'source'`：逐段原文（en-US）
 * - `'translated'`：逐段译文（zh-CN）；**未翻译段落不入队**（避免用英文音色念中文或反之）
 * - `'bilingual'`：每段「原文 → 译文」交替，便于对照听读
 *
 * 空白段落（含只有排版符号的段落）一律跳过，保证 `currentIndex` 与真实可朗读条目一致。
 */
export function buildTtsQueue(
  paragraphs: ExtractedParagraph[],
  translations: Map<string, ParagraphTranslationResult>,
  mode: TtsMode,
): TtsQueueItem[] {
  const ordered = Array.isArray(paragraphs) ? [...paragraphs].sort(readingOrder) : [];
  const queue: TtsQueueItem[] = [];

  for (const paragraph of ordered) {
    if (!paragraph || typeof paragraph.id !== 'string') continue;

    const sourceText = normalizeSpeakable(paragraph.text);
    const translatedText =
      mode === 'source'
        ? ''
        : normalizeSpeakable(translations?.get(paragraph.id)?.translatedText);

    if (mode === 'source') {
      if (!sourceText) continue;
      queue.push({
        paragraphId: paragraph.id,
        text: sourceText,
        lang: TTS_SOURCE_LANG,
        label: TTS_ITEM_LABELS.source,
      });
      continue;
    }

    if (mode === 'translated') {
      if (!translatedText) continue;
      queue.push({
        paragraphId: paragraph.id,
        text: translatedText,
        lang: TTS_TRANSLATED_LANG,
        label: TTS_ITEM_LABELS.translated,
      });
      continue;
    }

    // bilingual：同一段先原文后译文；缺译文时退化为只读原文。
    if (sourceText) {
      queue.push({
        paragraphId: paragraph.id,
        text: sourceText,
        lang: TTS_SOURCE_LANG,
        label: TTS_ITEM_LABELS.source,
      });
    }
    if (translatedText) {
      queue.push({
        paragraphId: paragraph.id,
        text: translatedText,
        lang: TTS_TRANSLATED_LANG,
        label: TTS_ITEM_LABELS.translated,
      });
    }
  }

  return queue;
}

/* -------------------------------------------------------------------------- */
/* 控制器                                                                       */
/* -------------------------------------------------------------------------- */

function clampRate(rate: number): number {
  if (!Number.isFinite(rate)) return 1;
  if (rate < TTS_RATE_MIN) return TTS_RATE_MIN;
  if (rate > TTS_RATE_MAX) return TTS_RATE_MAX;
  return rate;
}

function clampIndex(index: number, length: number): number {
  if (!Number.isFinite(index)) return 0;
  const floored = Math.trunc(index);
  if (floored < 0) return 0;
  if (floored > length - 1) return Math.max(0, length - 1);
  return floored;
}

/** 被 `cancel()` 打断时浏览器会给出的“伪错误”，不应当报给用户。 */
const SILENT_ERRORS = new Set(['interrupted', 'canceled', 'cancelled', 'aborted']);

/**
 * `window.speechSynthesis` 的受控封装：队列播放、暂停/继续、上一段/下一段、倍速。
 *
 * 单个实例即可服务整个阅读器；`play()` 会先隐式 `stop()`，因此重复调用是安全的。
 */
export class TtsController {
  private queue: TtsQueueItem[] = [];
  private currentIndex = -1;
  private rate = 1;
  private callbacks: TtsCallbacks = {};
  private paused = false;
  private playing = false;
  /** 代际号：每次 cancel / 换段自增，旧 utterance 的回调据此丢弃。 */
  private generation = 0;

  /* -------------------------------- 内部工具 -------------------------------- */

  private get synthesis(): SpeechSynthesis | null {
    if (!isTtsSupported()) return null;
    const scope = speechScope() as { speechSynthesis?: SpeechSynthesis };
    return scope.speechSynthesis ?? null;
  }

  private get utteranceCtor(): (new (text?: string) => SpeechSynthesisUtterance) | null {
    const scope = speechScope() as {
      SpeechSynthesisUtterance?: new (text?: string) => SpeechSynthesisUtterance;
    };
    return scope.SpeechSynthesisUtterance ?? null;
  }

  private cancelSpeech(): void {
    this.generation += 1;
    try {
      this.synthesis?.cancel();
    } catch {
      // 部分 WebView 在 cancel 时会抛；忽略，下一段 speak 会覆盖。
    }
  }

  private emitError(message: string): void {
    try {
      this.callbacks.onError?.(message);
    } catch {
      // 回调自身异常不应打断朗读引擎。
    }
  }

  private reset(): void {
    this.queue = [];
    this.currentIndex = -1;
    this.paused = false;
    this.playing = false;
  }

  /** 队列读完后收尾：先复位内部状态，再通知上层（回调看到的是干净状态）。 */
  private finish(): void {
    const notify = this.callbacks.onEndAll;
    this.reset();
    this.generation += 1;
    try {
      notify?.();
    } catch {
      // 同上：忽略回调异常。
    }
  }

  private speakAt(index: number): void {
    if (!this.playing) return;

    if (index < 0 || index >= this.queue.length) {
      this.finish();
      return;
    }

    const item = this.queue[index];
    const synthesis = this.synthesis;
    const Utterance = this.utteranceCtor;

    if (!synthesis || !Utterance) {
      this.emitError('当前环境不支持语音合成（speechSynthesis 不可用），朗读已停止。');
      this.reset();
      return;
    }

    this.currentIndex = index;

    let utterance: SpeechSynthesisUtterance;
    try {
      utterance = new Utterance(item.text);
    } catch {
      this.emitError('语音合成初始化失败，朗读已停止。');
      this.reset();
      return;
    }

    const generation = (this.generation += 1);

    utterance.lang = item.lang || TTS_SOURCE_LANG;
    utterance.rate = this.rate;
    utterance.onend = () => {
      if (generation !== this.generation) return;
      if (!this.playing) return;
      this.speakAt(index + 1);
    };
    utterance.onerror = (event: SpeechSynthesisErrorEvent) => {
      if (generation !== this.generation) return;
      if (!this.playing) return;
      const reason = String((event as { error?: string } | undefined)?.error ?? 'unknown');
      if (SILENT_ERRORS.has(reason)) return;
      this.emitError(`第 ${index + 1} 段朗读失败（${reason}），已跳到下一段。`);
      this.speakAt(index + 1);
    };

    try {
      this.callbacks.onStartItem?.(item, index);
    } catch {
      // 忽略回调异常。
    }

    try {
      synthesis.speak(utterance);
    } catch {
      this.emitError('语音合成调用失败，朗读已停止。');
      this.reset();
    }
  }

  /* --------------------------------- 公共 API -------------------------------- */

  /**
   * 从 `startIndex` 开始播放整条队列。
   * `play()` 会先停掉上一次播放（含未结束的 utterance），因此可重复调用。
   */
  play(queue: TtsQueueItem[], startIndex = 0, rate = 1, callbacks: TtsCallbacks = {}): void {
    this.cancelSpeech();
    this.reset();

    this.queue = Array.isArray(queue) ? [...queue] : [];
    this.callbacks = callbacks ?? {};
    this.rate = clampRate(rate);
    this.playing = true;
    this.paused = false;

    if (this.queue.length === 0) {
      this.finish();
      return;
    }

    this.speakAt(clampIndex(startIndex, this.queue.length));
  }

  /** 暂停当前段落（浏览器侧保留进度，`resume()` 从暂停点继续）。 */
  pause(): void {
    if (!this.playing || this.paused) return;
    const synthesis = this.synthesis;
    if (!synthesis) {
      this.emitError('当前环境不支持语音合成，无法暂停。');
      return;
    }
    try {
      synthesis.pause();
      this.paused = true;
    } catch {
      this.emitError('暂停失败，浏览器未响应语音合成。');
    }
  }

  /** 继续播放被 `pause()` 挂起的段落。 */
  resume(): void {
    if (!this.playing || !this.paused) return;
    const synthesis = this.synthesis;
    if (!synthesis) return;
    try {
      synthesis.resume();
      this.paused = false;
    } catch {
      this.emitError('继续播放失败，浏览器未响应语音合成。');
    }
  }

  /** 彻底停止：取消当前 utterance、清空队列，不触发 `onEndAll`。 */
  stop(): void {
    this.cancelSpeech();
    this.reset();
    this.callbacks = {};
  }

  /** 下一段；已在最后一段时收尾并触发 `onEndAll`。 */
  next(): void {
    if (!this.playing || this.queue.length === 0) return;
    if (this.currentIndex + 1 >= this.queue.length) {
      this.cancelSpeech();
      this.finish();
      return;
    }
    this.cancelSpeech();
    this.paused = false;
    this.speakAt(this.currentIndex + 1);
  }

  /** 上一段；已在第一段时重听当前段。 */
  prev(): void {
    if (!this.playing || this.queue.length === 0) return;
    this.cancelSpeech();
    this.paused = false;
    this.speakAt(Math.max(0, this.currentIndex - 1));
  }

  /**
   * 调整倍速。
   * 浏览器只在 `speak()` 时读取 `rate`，因此播放中变更会从**当前段开头**重读。
   */
  setRate(rate: number): void {
    const next = clampRate(rate);
    if (next === this.rate) return;
    this.rate = next;

    if (!this.playing || this.currentIndex < 0 || this.currentIndex >= this.queue.length) return;
    if (this.paused) return;

    this.cancelSpeech();
    this.speakAt(this.currentIndex);
  }

  /* ---------------------------------- 查询 --------------------------------- */

  isPlaying(): boolean {
    return this.playing;
  }

  isPaused(): boolean {
    return this.paused;
  }

  getRate(): number {
    return this.rate;
  }

  /** 当前条目下标；未开始或已结束为 -1。 */
  getCurrentIndex(): number {
    return this.currentIndex;
  }

  getCurrentItem(): TtsQueueItem | null {
    if (this.currentIndex < 0 || this.currentIndex >= this.queue.length) return null;
    return this.queue[this.currentIndex] ?? null;
  }

  getQueue(): TtsQueueItem[] {
    return [...this.queue];
  }
}

export default TtsController;
