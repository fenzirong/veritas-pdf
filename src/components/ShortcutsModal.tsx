/**
 * VeritasPDF — 快捷键速查弹层
 *
 * 参考实现：Readest / Kindle 的快捷键帮助页、微信读书的「?」速查浮层。
 *
 * 只读展示：分组列出全部按键，不持有任何状态；显隐与 Esc 语义由上层统一管理
 * （本组件额外自带一次 Esc 监听，保证独立使用时也能关闭）。
 */

import { useEffect, useRef } from 'react';
import type { ReactElement } from 'react';
import { Command, Keyboard, X } from 'lucide-react';

/* -------------------------------------------------------------------------- */
/* 公共契约                                                                     */
/* -------------------------------------------------------------------------- */

export interface ShortcutsModalProps {
  onClose: () => void;
}

/* -------------------------------------------------------------------------- */
/* 数据                                                                         */
/* -------------------------------------------------------------------------- */

interface ShortcutEntry {
  /** 组合键，按顺序渲染并用 `+` 连接；单键即为一个元素。 */
  keys: readonly string[];
  label: string;
  hint?: string;
}

interface ShortcutGroup {
  title: string;
  entries: readonly ShortcutEntry[];
}

export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
  {
    title: '检索与导航',
    entries: [
      { keys: ['Ctrl', 'F'], label: '全文搜索', hint: '跨页检索并高亮命中段' },
      { keys: ['←', '→'], label: '翻页', hint: '上一页 / 下一页' },
      { keys: ['Home', 'End'], label: '跳转首末页', hint: '快速回到开头或结尾' },
    ],
  },
  {
    title: '缩放与视图',
    entries: [
      { keys: ['Ctrl', '+'], label: '放大', hint: '每次 +10%' },
      { keys: ['Ctrl', '-'], label: '缩小', hint: '每次 -10%' },
      { keys: ['Ctrl', '0'], label: '恢复默认缩放' },
      { keys: ['F'], label: '专注模式', hint: '隐藏侧栏与工具栏，只留正文' },
      { keys: ['R'], label: '旋转页面', hint: '横排 / 竖排与双页校对' },
    ],
  },
  {
    title: '阅读与标注',
    entries: [
      { keys: ['B'], label: '添加 / 取消书签', hint: '作用于当前页' },
      { keys: ['?'], label: '快捷键帮助', hint: '打开或关闭本浮窗' },
    ],
  },
  {
    title: '通用',
    entries: [{ keys: ['Esc'], label: '关闭浮窗', hint: '关闭帮助、设置、弹层与选区气泡' }],
  },
];

/* -------------------------------------------------------------------------- */
/* 原子控件                                                                     */
/* -------------------------------------------------------------------------- */

function Kbd({ children }: { children: string }): ReactElement {
  return (
    <kbd
      className="inline-flex min-w-[22px] items-center justify-center rounded-md border px-1.5 py-0.5 font-mono text-[10.5px] font-semibold leading-5"
      style={{
        borderColor: 'var(--vp-border)',
        background: 'var(--vp-surface-3, var(--vp-surface-2))',
        color: 'var(--vp-text-soft)',
        boxShadow: 'inset 0 -1px 0 var(--vp-border-soft)',
      }}
    >
      {children}
    </kbd>
  );
}

function KeyCombo({ keys }: { keys: readonly string[] }): ReactElement {
  return (
    <span className="flex shrink-0 items-center gap-0.5">
      {keys.map((key, index) => (
        <span key={`${key}-${index}`} className="flex items-center gap-0.5">
          {index > 0 ? (
            <span className="vp-text-muted px-0.5 text-[9.5px]" aria-hidden>
              +
            </span>
          ) : null}
          <Kbd>{key}</Kbd>
        </span>
      ))}
    </span>
  );
}

/* -------------------------------------------------------------------------- */
/* 主组件                                                                       */
/* -------------------------------------------------------------------------- */

export function ShortcutsModal({ onClose }: ShortcutsModalProps): ReactElement {
  const closeRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    closeRef.current?.focus();

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center sm:p-4">
      <button
        type="button"
        aria-label="关闭快捷键帮助"
        className="vp-backdrop absolute inset-0 h-full w-full cursor-default"
        onClick={onClose}
      />

      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="vp-shortcuts-title"
        className="vp-surface vp-fade-in relative flex max-h-[100dvh] w-full flex-col overflow-hidden border shadow-2xl sm:max-h-[86vh] sm:max-w-2xl sm:rounded-2xl"
        style={{ borderColor: 'var(--vp-border)' }}
      >
        {/* 头部 */}
        <header
          className="flex shrink-0 items-center gap-2 border-b px-3 py-2.5"
          style={{ borderColor: 'var(--vp-border-soft)' }}
        >
          <Keyboard size={16} style={{ color: 'var(--vp-accent-text)' }} aria-hidden />
          <div className="min-w-0 flex-1">
            <h2 id="vp-shortcuts-title" className="text-[13.5px] font-semibold">
              键盘快捷键
            </h2>
            <p className="vp-text-muted text-[10.5px]">
              无需离开键盘即可翻页、缩放、打书签。按 <span className="font-mono">?</span>{' '}
              随时呼出。
            </p>
          </div>
          <button
            ref={closeRef}
            type="button"
            className="vp-btn vp-btn-ghost vp-btn-icon vp-text-muted"
            onClick={onClose}
            aria-label="关闭"
          >
            <X size={16} aria-hidden />
          </button>
        </header>

        {/* 内容：桌面两栏，移动端单栏 */}
        <div className="vp-scroll min-h-0 flex-1 overflow-y-auto px-3 py-3">
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            {SHORTCUT_GROUPS.map((group) => (
              <section
                key={group.title}
                className="rounded-xl border p-2.5"
                style={{ borderColor: 'var(--vp-border-soft)', background: 'var(--vp-surface-2)' }}
              >
                <h3 className="mb-2 flex items-center gap-1.5 text-[11.5px] font-semibold">
                  <Command size={12} style={{ color: 'var(--vp-accent-text)' }} aria-hidden />
                  {group.title}
                </h3>
                <ul className="flex flex-col gap-1.5">
                  {group.entries.map((entry) => (
                    <li
                      key={`${group.title}-${entry.label}`}
                      className="flex items-start justify-between gap-2"
                    >
                      <span className="min-w-0">
                        <span className="block text-[11.5px] leading-snug">{entry.label}</span>
                        {entry.hint ? (
                          <span className="vp-text-muted block text-[10px] leading-snug">
                            {entry.hint}
                          </span>
                        ) : null}
                      </span>
                      <KeyCombo keys={entry.keys} />
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        </div>

        {/* 底部 */}
        <footer
          className="vp-sheet flex shrink-0 items-center justify-between gap-2 border-t px-3 py-2"
          style={{ borderColor: 'var(--vp-border-soft)' }}
        >
          <p className="vp-text-muted truncate text-[10.5px]">
            输入框中输入文字时快捷键自动让位，不会打断编辑。
          </p>
          <button type="button" className="vp-btn vp-btn-primary" onClick={onClose}>
            知道了
          </button>
        </footer>
      </div>
    </div>
  );
}

export default ShortcutsModal;
