import { useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import {
  BookOpenCheck,
  ChevronDown,
  ChevronRight,
  Download,
  Loader2,
  MessageSquareText,
  RefreshCw,
  Send,
  Sparkles,
} from 'lucide-react';
import type {
  DocumentQAMessage,
  ExtractedParagraph,
  PaperDigest,
  TranslationConfig,
} from '../types';
import { askDocumentQuestion, generatePaperDigest } from '../services/paperAssistant';

export interface PaperAssistantPanelProps {
  docTitle: string;
  paragraphs: ExtractedParagraph[];
  config: TranslationConfig;
  digest: PaperDigest | null;
  onDigestChange: (digest: PaperDigest | null) => void;
  messages: DocumentQAMessage[];
  onMessagesChange: (messages: DocumentQAMessage[]) => void;
  onJumpToPage: (pageNumber: number) => void;
  onExportStudyNote: () => void;
}

const QUICK_QUESTIONS: readonly string[] = [
  '这篇论文的核心研究问题与创新点是什么？',
  '文中有哪些关键实验指标与量化结果？',
  '论文的方法原理与局限性有哪些？',
];

export function PaperAssistantPanel({
  docTitle,
  paragraphs,
  config,
  digest,
  onDigestChange,
  messages,
  onMessagesChange,
  onJumpToPage,
  onExportStudyNote,
}: PaperAssistantPanelProps): ReactElement {
  const [loadingDigest, setLoadingDigest] = useState(false);
  const [digestExpanded, setDigestExpanded] = useState(true);
  const [digestError, setDigestError] = useState<string | null>(null);

  const [question, setQuestion] = useState('');
  const [asking, setAsking] = useState(false);
  const [qaError, setQaError] = useState<string | null>(null);

  const handleGenerateDigest = async () => {
    if (loadingDigest || paragraphs.length === 0) return;
    setLoadingDigest(true);
    setDigestError(null);
    try {
      const next = await generatePaperDigest({ docTitle, paragraphs, config });
      onDigestChange(next);
      setDigestExpanded(true);
    } catch (err) {
      setDigestError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingDigest(false);
    }
  };

  const submitQuestion = async (raw: string) => {
    const q = raw.trim();
    if (!q || asking) return;
    setQaError(null);
    setQuestion('');

    const userMsg: DocumentQAMessage = {
      id: `qa-u-${Date.now()}`,
      role: 'user',
      content: q,
      citations: [],
      createdAt: Date.now(),
    };
    const nextHistory = [...messages, userMsg];
    onMessagesChange(nextHistory);
    setAsking(true);

    try {
      const reply = await askDocumentQuestion({
        question: q,
        paragraphs,
        history: nextHistory,
        config,
      });
      onMessagesChange([...nextHistory, reply]);
    } catch (err) {
      setQaError(err instanceof Error ? err.message : String(err));
    } finally {
      setAsking(false);
    }
  };

  const handleFormSubmit = (e: FormEvent) => {
    e.preventDefault();
    void submitQuestion(question);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-slate-950/30">
      {/* Structured Paper Digest Card */}
      <section className="shrink-0 border-b border-slate-800/80 bg-slate-900/70 p-3">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => setDigestExpanded((v) => !v)}
            className="flex items-center gap-1.5 text-left text-xs font-semibold text-indigo-200 hover:text-white"
          >
            {digestExpanded ? (
              <ChevronDown className="h-3.5 w-3.5 text-slate-400" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 text-slate-400" />
            )}
            <BookOpenCheck className="h-3.5 w-3.5 text-indigo-400" />
            <span>结构化论文速览</span>
          </button>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={onExportStudyNote}
              className="inline-flex items-center gap-1 rounded-md border border-slate-700/80 bg-slate-800/80 px-2 py-1 text-[11px] text-slate-200 hover:bg-slate-700"
              title="导出含论文速览、批注与术语表的 Markdown 精读笔记"
            >
              <Download className="h-3 w-3" />
              <span>精读笔记</span>
            </button>
            <button
              type="button"
              onClick={() => void handleGenerateDigest()}
              disabled={loadingDigest || paragraphs.length === 0}
              className="inline-flex items-center gap-1 rounded-md bg-indigo-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
            >
              {loadingDigest ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : digest ? (
                <RefreshCw className="h-3 w-3" />
              ) : (
                <Sparkles className="h-3 w-3" />
              )}
              <span>{digest ? '重新生成' : '一键精读'}</span>
            </button>
          </div>
        </div>

        {digestError && (
          <p className="mt-2 rounded-md border border-rose-500/30 bg-rose-950/40 px-2.5 py-1.5 text-[11px] text-rose-300">
            生成失败：{digestError}
          </p>
        )}

        {digestExpanded && !digest && !loadingDigest && (
          <p className="mt-2 text-[11px] leading-relaxed text-slate-400">
            基于已解析的 {paragraphs.length} 个原文段落，严格溯源提炼研究问题、核心方法、主要贡献、量化发现与局限性（附带可点击 <code className="text-indigo-300">[P页码]</code> 引用）。
          </p>
        )}

        {digestExpanded && digest && (
          <div className="mt-2.5 max-h-56 space-y-2 overflow-y-auto pr-1 text-[11px] leading-relaxed">
            <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-2">
              <div className="mb-0.5 font-semibold text-indigo-300">研究问题</div>
              <p className="text-slate-200">{digest.researchQuestion}</p>
            </div>

            <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-2">
              <div className="mb-0.5 font-semibold text-sky-300">核心方法</div>
              <p className="text-slate-200">{digest.methodology}</p>
            </div>

            {digest.keyContributions.length > 0 && (
              <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-2">
                <div className="mb-1 font-semibold text-emerald-300">主要贡献</div>
                <ul className="list-disc space-y-0.5 pl-4 text-slate-200">
                  {digest.keyContributions.map((item, idx) => (
                    <li key={idx}>{item}</li>
                  ))}
                </ul>
              </div>
            )}

            {digest.quantitativeFindings.length > 0 && (
              <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-2">
                <div className="mb-1 font-semibold text-amber-300">量化发现</div>
                <ul className="list-disc space-y-0.5 pl-4 text-slate-200">
                  {digest.quantitativeFindings.map((item, idx) => (
                    <li key={idx}>{item}</li>
                  ))}
                </ul>
              </div>
            )}

            {digest.limitations.length > 0 && (
              <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-2">
                <div className="mb-1 font-semibold text-rose-300">局限与边界</div>
                <ul className="list-disc space-y-0.5 pl-4 text-slate-300">
                  {digest.limitations.map((item, idx) => (
                    <li key={idx}>{item}</li>
                  ))}
                </ul>
              </div>
            )}

            {digest.citations.length > 0 && (
              <div className="flex flex-wrap items-center gap-1 pt-0.5">
                <span className="text-[10px] text-slate-500">溯源页码：</span>
                {digest.citations.map((c, idx) => (
                  <button
                    key={`${c.paragraphId}-${idx}`}
                    type="button"
                    onClick={() => onJumpToPage(c.pageNumber)}
                    className="rounded bg-indigo-500/20 px-1.5 py-0.5 text-[10px] font-medium text-indigo-300 hover:bg-indigo-500/35"
                    title={c.excerpt}
                  >
                    [P{c.pageNumber}]
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </section>

      {/* Grounded Document Q&A */}
      <section className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex items-center justify-between border-b border-slate-800/60 px-3 py-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
            <MessageSquareText className="h-3.5 w-3.5 text-emerald-400" />
            <span>论文严谨溯源问答</span>
          </div>
          {messages.length > 0 && (
            <button
              type="button"
              onClick={() => onMessagesChange([])}
              className="text-[10px] text-slate-400 hover:text-slate-200"
            >
              清空对话
            </button>
          )}
        </div>

        <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto p-3">
          {messages.length === 0 && (
            <div className="space-y-2">
              <p className="text-[11px] leading-relaxed text-slate-400">
                所有回答均严格基于本地 BM25 检索命中的原文段落生成，并附带可点击页码引用，杜绝无依据编造。
              </p>
              <div className="flex flex-col gap-1.5">
                {QUICK_QUESTIONS.map((q) => (
                  <button
                    key={q}
                    type="button"
                    onClick={() => void submitQuestion(q)}
                    disabled={asking || paragraphs.length === 0}
                    className="rounded-lg border border-slate-800 bg-slate-900/70 px-2.5 py-1.5 text-left text-[11px] text-slate-300 transition hover:border-indigo-500/40 hover:bg-slate-800 hover:text-white disabled:opacity-40"
                  >
                    {q}
                  </button>
                ))}
              </div>
            </div>
          )}

          {messages.map((msg) => (
            <div
              key={msg.id}
              className={`rounded-xl px-3 py-2 text-xs leading-relaxed ${
                msg.role === 'user'
                  ? 'ml-6 bg-indigo-600/25 text-indigo-100 border border-indigo-500/30'
                  : 'mr-2 bg-slate-900/90 text-slate-200 border border-slate-800'
              }`}
            >
              <div className="whitespace-pre-wrap">{msg.content}</div>
              {msg.citations.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1 border-t border-slate-800/80 pt-1.5">
                  {msg.citations.map((c, idx) => (
                    <button
                      key={`${c.paragraphId}-${idx}`}
                      type="button"
                      onClick={() => onJumpToPage(c.pageNumber)}
                      className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300 hover:bg-emerald-500/30"
                      title={c.excerpt}
                    >
                      [P{c.pageNumber}] {c.excerpt.slice(0, 26)}…
                    </button>
                  ))}
                </div>
              )}
            </div>
          ))}

          {asking && (
            <div className="flex items-center gap-1.5 px-2 text-xs text-slate-400">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-400" />
              <span>正在检索原文并生成溯源回答...</span>
            </div>
          )}

          {qaError && (
            <p className="rounded-md border border-rose-500/30 bg-rose-950/40 px-2.5 py-1.5 text-[11px] text-rose-300">
              问答失败：{qaError}
            </p>
          )}
        </div>

        <form
          onSubmit={handleFormSubmit}
          className="flex shrink-0 items-center gap-1.5 border-t border-slate-800/80 bg-slate-900/80 p-2.5"
        >
          <input
            type="text"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder="基于当前 PDF 原文提问..."
            disabled={asking || paragraphs.length === 0}
            className="min-w-0 flex-1 rounded-lg border border-slate-700/80 bg-slate-950/80 px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none"
          />
          <button
            type="submit"
            disabled={asking || !question.trim() || paragraphs.length === 0}
            className="inline-flex items-center justify-center rounded-lg bg-indigo-600 p-1.5 text-white hover:bg-indigo-500 disabled:opacity-40"
            title="发送提问"
          >
            <Send className="h-3.5 w-3.5" />
          </button>
        </form>
      </section>
    </div>
  );
}

export default PaperAssistantPanel;
