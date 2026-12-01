/**
 * VeritasPDF — 设置弹层
 *
 * 职责（四个顶层 Tab）：
 *   1. 功能模块开关 — 19 个功能模块的逐个开关 + 三档一键预设（极简 / 科研 / 全能），
 *      数据全部来自 `services/featureFlags`，预设点一下就整包下发到 `settings.features`；
 *   2. 翻译引擎与严谨性 — 一键通道预设（离线演示 / DeepSeek / OpenAI / Gemini / Ollama / DeepL）、
 *      provider + Base URL + Key + Model 三件套、严格 QA 自动重试、邻段语境、并发度、原生代理；
 *   3. 阅读外观与缓存 — 主题、PDF 画布护眼滤镜、默认缩放、默认批注色、内联译文覆盖层、清空缓存；
 *   4. 云同步 WebDAV/FTP — 内嵌 <SyncSettingsSection />：端点 / 账号 / 预设、连接测试、
 *      双向与单向同步、云端 PDF 下载、本地整库备份导出与还原。
 *
 * 完全受控：所有改动都通过 `onChange(next)` 交回 <App />，由上层统一持久化。
 * 响应式：桌面为居中对话框，移动端为满高底部抽屉（`sm` 断点切换）。
 */

import { useState } from 'react';
import type { ReactElement, ReactNode } from 'react';
import {
  Blocks,
  BookOpen,
  BrainCircuit,
  Check,
  Cloud,
  Contrast,
  Crown,
  Eye,
  EyeOff,
  Feather,
  GraduationCap,
  Languages,
  Layers,
  Moon,
  NotebookPen,
  Palette,
  Server,
  ShieldCheck,
  SlidersHorizontal,
  Sun,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import { DEFAULT_SYNC_CONFIG } from '../services/cloudSyncService';
import {
  FEATURE_CATALOG,
  FEATURE_PRESETS,
  countEnabledFeatures,
  resolveFeatureFlags,
} from '../services/featureFlags';
import type { FeatureCategory } from '../services/featureFlags';
import { SyncSettingsSection } from './SyncSettingsSection';
import type {
  AnnotationColor,
  AppSettings,
  FeatureFlags,
  PdfCanvasFilter,
  TranslationConfig,
  TranslationDomain,
  TranslationProviderKind,
} from '../types';

/* -------------------------------------------------------------------------- */
/* 公共契约                                                                     */
/* -------------------------------------------------------------------------- */

export interface SettingsModalProps {
  settings: AppSettings;
  onChange: (settings: AppSettings) => void;
  onClose: () => void;
  /** 清空 translationCache 存储；由上层调用 storageService 实现。 */
  onClearCache: () => Promise<void> | void;

  /* ---- 云同步（可选：全部缺省时「云同步」标签页仍可浏览配置，动作按钮不做事） ---- */
  /** 双向 / 单向同步进行中；缺省 `false`。 */
  isSyncing?: boolean;
  /** 上一次同步的结果文案（成功或失败均可）；缺省 `null`。 */
  syncMessage?: string | null;
  /** 立即双向同步：拉取 → 无冲突合并 → 回写。 */
  onTwoWaySync?: () => Promise<void> | void;
  /** 仅把本地变更上传到远端。 */
  onPushSync?: () => Promise<void> | void;
  /** 仅从远端拉取并合并到本地。 */
  onPullSync?: () => Promise<void> | void;
  /** 下载云端某个 PDF 到本地书库；缺省时云端文件列表只展示不下发。 */
  onDownloadRemotePdf?: (fileName: string) => Promise<void> | void;
  /** 把整库导出为一个 `.json` 备份文件。 */
  onExportFullBackup?: () => void;
  /** 从 `.json` 备份内容还原整库。 */
  onImportFullBackup?: (json: string) => void;
}

/* -------------------------------------------------------------------------- */
/* 常量 — 翻译通道                                                              */
/* -------------------------------------------------------------------------- */

interface Preset {
  key: string;
  label: string;
  detail: string;
  provider: TranslationProviderKind;
  apiBaseUrl: string;
  model: string;
}

const PRESETS: readonly Preset[] = [
  {
    key: 'demo',
    label: '离线演示',
    detail: 'demo-rigorous · 零网络',
    provider: 'demo-rigorous',
    apiBaseUrl: '',
    model: '',
  },
  {
    key: 'deepseek',
    label: 'DeepSeek',
    detail: 'deepseek-chat',
    provider: 'openai-compatible',
    apiBaseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
  },
  {
    key: 'openai',
    label: 'OpenAI',
    detail: 'gpt-4o-mini',
    provider: 'openai-compatible',
    apiBaseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
  },
  {
    key: 'gemini',
    label: 'Gemini',
    detail: 'gemini-2.5-flash',
    provider: 'openai-compatible',
    apiBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: 'gemini-2.5-flash',
  },
  {
    key: 'ollama',
    label: 'Ollama',
    detail: 'qwen2.5:14b · 本地',
    provider: 'ollama',
    apiBaseUrl: 'http://localhost:11434',
    model: 'qwen2.5:14b',
  },
  {
    key: 'deepl',
    label: 'DeepL',
    detail: 'api-free.deepl.com',
    provider: 'deepl',
    apiBaseUrl: 'https://api-free.deepl.com',
    model: 'deepl',
  },
];

const PROVIDER_OPTIONS: ReadonlyArray<{ value: TranslationProviderKind; label: string }> = [
  { value: 'demo-rigorous', label: '离线严谨词库（demo-rigorous）' },
  { value: 'openai-compatible', label: 'OpenAI 兼容（OpenAI / DeepSeek / Gemini / vLLM）' },
  { value: 'ollama', label: 'Ollama（本地模型）' },
  { value: 'deepl', label: 'DeepL' },
];

const SOURCE_LANGS: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'auto', label: '自动检测' },
  { value: 'en', label: '英语' },
  { value: 'zh', label: '中文' },
  { value: 'ja', label: '日语' },
  { value: 'de', label: '德语' },
  { value: 'fr', label: '法语' },
];

const TARGET_LANGS: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'zh-CN', label: '简体中文' },
  { value: 'en-US', label: 'English (US)' },
  { value: 'ja', label: '日本語' },
  { value: 'de', label: 'Deutsch' },
  { value: 'fr', label: 'Français' },
];

const DOMAIN_OPTIONS: ReadonlyArray<{ value: TranslationDomain; label: string }> = [
  { value: 'academic', label: '学术论文（通用）' },
  { value: 'computer-science', label: '计算机科学' },
  { value: 'medicine', label: '医学' },
  { value: 'law', label: '法学' },
  { value: 'finance', label: '金融' },
  { value: 'general', label: '通用' },
];

/* -------------------------------------------------------------------------- */
/* 常量 — 功能模块开关                                                          */
/* -------------------------------------------------------------------------- */

type SettingsTab = 'features' | 'translation' | 'appearance' | 'sync';

interface SettingsTabMeta {
  id: SettingsTab;
  label: string;
  Icon: typeof Blocks;
}

const SETTINGS_TABS: ReadonlyArray<SettingsTabMeta> = [
  { id: 'features', label: '功能模块开关', Icon: Blocks },
  { id: 'translation', label: '翻译引擎与严谨性', Icon: SlidersHorizontal },
  { id: 'appearance', label: '阅读外观与缓存', Icon: Palette },
  { id: 'sync', label: '云同步 WebDAV/FTP', Icon: Cloud },
];

interface FeatureCategoryMeta {
  id: FeatureCategory;
  label: string;
  hint: string;
  Icon: typeof Blocks;
}

/** 分组顺序固定，与 `FeatureCategory` 一一对应。 */
const FEATURE_CATEGORY_META: ReadonlyArray<FeatureCategoryMeta> = [
  { id: 'reading', label: '阅读增强', hint: '检索、缩略图、护眼与节奏', Icon: BookOpen },
  { id: 'translation', label: '严谨翻译', hint: '词 / 段 / 全篇与质检、术语表', Icon: Languages },
  { id: 'ai-knowledge', label: 'AI 与知识图谱', hint: '论文助手、思维导图与引文', Icon: BrainCircuit },
  { id: 'study', label: '学习与批注', hint: '批注、朗读、手写与截图', Icon: NotebookPen },
];

type FeaturePresetId = keyof typeof FEATURE_PRESETS;

interface FeaturePresetMeta {
  id: FeaturePresetId;
  /** 卡片展示名（三档预设的对外称呼），描述与开关集合取自 `FEATURE_PRESETS[id]`。 */
  title: string;
  Icon: typeof Blocks;
}

const FEATURE_PRESET_ORDER: ReadonlyArray<FeaturePresetMeta> = [
  { id: 'minimal', title: '极简纯净阅读', Icon: Feather },
  { id: 'academic', title: '科研标准', Icon: GraduationCap },
  { id: 'all', title: '全能旗舰', Icon: Crown },
];

/* -------------------------------------------------------------------------- */
/* 常量 — 阅读外观                                                              */
/* -------------------------------------------------------------------------- */

const THEME_OPTIONS: ReadonlyArray<{
  value: AppSettings['theme'];
  label: string;
  Icon: typeof Moon;
}> = [
  { value: 'dark', label: '深色', Icon: Moon },
  { value: 'light', label: '浅色', Icon: Sun },
  { value: 'sepia', label: '护眼', Icon: BookOpen },
];

const COLOR_OPTIONS: ReadonlyArray<{ value: AnnotationColor; label: string; hex: string }> = [
  { value: 'yellow', label: '黄', hex: '#f5c542' },
  { value: 'green', label: '绿', hex: '#3ec48a' },
  { value: 'blue', label: '蓝', hex: '#4a9df5' },
  { value: 'pink', label: '粉', hex: '#f068a0' },
  { value: 'purple', label: '紫', hex: '#a679f2' },
];

/**
 * PDF 画布护眼滤镜。
 *
 * 逐像素作用于 `<canvas>` 上的 PDF 位图，不改变标注层与文字层配色，
 * 因此夜间反色 / 羊皮纸不会污染批注颜色与选中态。
 */
const PDF_FILTER_OPTIONS: ReadonlyArray<{
  value: PdfCanvasFilter;
  label: string;
  hint: string;
  Icon: typeof Sun;
}> = [
  { value: 'none', label: '原色', hint: '按 PDF 原始 CMYK/RGB 呈现', Icon: Sun },
  { value: 'dark-invert', label: '夜间反色护眼', hint: '位图反色 + 亮度压低，深夜不刺眼', Icon: Moon },
  { value: 'sepia', label: '羊皮纸护眼', hint: '暖褐色调，长时间阅读更柔和', Icon: BookOpen },
  { value: 'high-contrast', label: '高对比度', hint: '提亮背景、加深字色，弱光环境更清晰', Icon: Contrast },
];

/* -------------------------------------------------------------------------- */
/* 功能开关工具函数                                                             */
/* -------------------------------------------------------------------------- */

/** 返回一份新的 flags，仅改动 `key` 一项（不修改入参）。 */
function withFeatureFlag(
  flags: FeatureFlags,
  key: keyof FeatureFlags,
  value: boolean,
): FeatureFlags {
  const next: FeatureFlags = { ...flags };
  next[key] = value;
  return next;
}

/** 两组 flags 是否在全部功能键上完全一致（用于高亮当前生效的预设）。 */
function flagsEquivalent(a: FeatureFlags, b: FeatureFlags): boolean {
  return FEATURE_CATALOG.every((meta) => a[meta.key] === b[meta.key]);
}

function countEnabledInCategory(flags: FeatureFlags, category: FeatureCategory): number {
  return FEATURE_CATALOG.filter((meta) => meta.category === category && flags[meta.key]).length;
}

/* -------------------------------------------------------------------------- */
/* 原子控件                                                                     */
/* -------------------------------------------------------------------------- */

function Section({
  title,
  hint,
  icon,
  children,
}: {
  title: string;
  hint?: string;
  icon?: ReactElement;
  children: ReactNode;
}) {
  return (
    <section
      className="rounded-xl border p-3"
      style={{ borderColor: 'var(--vp-border-soft)', background: 'var(--vp-surface-2)' }}
    >
      <header className="mb-2 flex items-center gap-1.5">
        {icon ? <span style={{ color: 'var(--vp-accent-text)' }}>{icon}</span> : null}
        <h3 className="text-[12.5px] font-semibold">{title}</h3>
        {hint ? <span className="vp-text-muted text-[10.5px]">{hint}</span> : null}
      </header>
      <div className="flex flex-col gap-2.5">{children}</div>
    </section>
  );
}

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactElement;
}) {
  return (
    <label className="flex flex-col gap-1">
      <span className="vp-text-muted flex items-baseline gap-1 text-[11px] font-medium">
        {label}
        {hint ? <span className="vp-text-muted text-[10px] font-normal">{hint}</span> : null}
      </span>
      {children}
    </label>
  );
}

function Toggle({
  label,
  hint,
  checked,
  onChange,
}: {
  label: string;
  hint: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0">
        <p className="text-[12px] font-medium">{label}</p>
        <p className="vp-text-muted mt-0.5 text-[10.5px] leading-snug">{hint}</p>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        className="vp-switch mt-0.5 shrink-0"
        data-on={checked ? 'true' : 'false'}
        onClick={() => onChange(!checked)}
      />
    </div>
  );
}

function SliderRow({
  label,
  value,
  display,
  min,
  max,
  step,
  onChange,
}: {
  label: string;
  value: number;
  display: string;
  min: number;
  max: number;
  step: number;
  onChange: (next: number) => void;
}) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-2">
        <span className="vp-text-muted text-[11px] font-medium">{label}</span>
        <span className="vp-chip vp-tabular text-[10.5px]">{display}</span>
      </div>
      <input
        type="range"
        className="vp-range"
        min={min}
        max={max}
        step={step}
        value={value}
        aria-label={label}
        onChange={(event) => onChange(Number(event.target.value))}
      />
    </div>
  );
}

/** 计数徽标：`X / Y`，用于 Tab 与分组标题。 */
function CountBadge({ enabled, total, title }: { enabled: number; total: number; title?: string }) {
  const allOn = enabled === total && total > 0;
  return (
    <span
      className="vp-tabular shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-semibold"
      title={title ?? `${enabled} / ${total}`}
      style={{
        color: allOn ? 'var(--vp-accent-text)' : 'var(--vp-text-muted)',
        background: allOn
          ? 'color-mix(in srgb, var(--vp-accent) 18%, transparent)'
          : 'var(--vp-surface-3)',
      }}
    >
      {enabled} / {total}
    </span>
  );
}

/* -------------------------------------------------------------------------- */
/* 主组件                                                                       */
/* -------------------------------------------------------------------------- */

/** 云同步回调的稳定空实现：上层未接管同步时按钮可点但不做事，也不会新建函数引用。 */
const noopSyncAction = (): void => {};

export function SettingsModal({
  settings,
  onChange,
  onClose,
  onClearCache,
  isSyncing = false,
  syncMessage = null,
  onTwoWaySync,
  onPushSync,
  onPullSync,
  onDownloadRemotePdf,
  onExportFullBackup,
  onImportFullBackup,
}: SettingsModalProps): ReactElement {
  const [tab, setTab] = useState<SettingsTab>('features');
  const [keyVisible, setKeyVisible] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [cleared, setCleared] = useState(false);

  const translation = settings.translation;
  const pdfCanvasFilter: PdfCanvasFilter = settings.pdfCanvasFilter ?? 'none';
  /** 云同步配置可缺省：缺省时回落到服务层默认值（坚果云 WebDAV 端点）。 */
  const syncConfig = settings.sync ?? DEFAULT_SYNC_CONFIG;
  /** `settings.features` 是可选字段：统一经 resolve 补全成完整 19 项。 */
  const features = resolveFeatureFlags(settings.features);
  const enabledFeatureCount = countEnabledFeatures(features);
  const totalFeatureCount = FEATURE_CATALOG.length;

  const update = (patch: Partial<AppSettings>): void => onChange({ ...settings, ...patch });
  const updateTranslation = (patch: Partial<TranslationConfig>): void =>
    update({ translation: { ...translation, ...patch } });
  const setFeature = (key: keyof FeatureFlags, next: boolean): void =>
    update({ features: withFeatureFlag(features, key, next) });
  const applyFeaturePreset = (flags: FeatureFlags): void => update({ features: { ...flags } });

  const activePresetKey =
    PRESETS.find(
      (preset) =>
        preset.provider === translation.provider &&
        preset.apiBaseUrl === (translation.apiBaseUrl ?? '') &&
        preset.model === (translation.model ?? ''),
    )?.key ?? null;

  const applyPreset = (preset: Preset): void => {
    updateTranslation({
      provider: preset.provider,
      apiBaseUrl: preset.apiBaseUrl,
      model: preset.model,
    });
    setCleared(false);
  };

  const handleClearCache = async (): Promise<void> => {
    setClearing(true);
    try {
      await onClearCache();
      setCleared(true);
      window.setTimeout(() => setCleared(false), 2400);
    } finally {
      setClearing(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center sm:p-4">
      <button
        type="button"
        aria-label="关闭设置"
        className="vp-backdrop absolute inset-0 h-full w-full cursor-default"
        onClick={onClose}
      />

      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="vp-settings-title"
        className="vp-surface vp-fade-in relative flex h-[100dvh] w-full flex-col overflow-hidden border shadow-2xl sm:h-auto sm:max-h-[86vh] sm:max-w-2xl sm:rounded-2xl"
        style={{ borderColor: 'var(--vp-border)' }}
      >
        {/* 头部 */}
        <header
          className="flex shrink-0 items-center gap-2 border-b px-3 py-2.5"
          style={{ borderColor: 'var(--vp-border-soft)' }}
        >
          <ShieldCheck size={16} style={{ color: 'var(--vp-accent-text)' }} aria-hidden />
          <div className="min-w-0 flex-1">
            <h2 id="vp-settings-title" className="text-[13.5px] font-semibold">
              设置
            </h2>
            <p className="vp-text-muted text-[10.5px]">
              功能模块开关、翻译通道、阅读外观与云同步。改动即时生效并本地保存。
            </p>
          </div>
          <button
            type="button"
            className="vp-btn vp-btn-ghost vp-btn-icon vp-text-muted"
            onClick={onClose}
            aria-label="关闭"
          >
            <X size={16} aria-hidden />
          </button>
        </header>

        {/* 顶层 Tab 栏 */}
        <div
          role="tablist"
          aria-label="设置分类"
          className="flex shrink-0 gap-1 border-b px-2 py-1.5"
          style={{ borderColor: 'var(--vp-border-soft)' }}
        >
          {SETTINGS_TABS.map(({ id, label, Icon }) => {
            const selected = tab === id;
            return (
              <button
                key={id}
                type="button"
                role="tab"
                id={`vp-settings-tab-${id}`}
                aria-selected={selected}
                aria-controls={`vp-settings-panel-${id}`}
                onClick={() => setTab(id)}
                title={label}
                className="vp-btn vp-btn-ghost min-w-0 flex-1 gap-1 overflow-hidden px-2 py-1.5 text-[11.5px] font-medium whitespace-nowrap"
                style={
                  selected
                    ? {
                        background: 'var(--vp-surface-2)',
                        color: 'var(--vp-accent-text)',
                        borderColor: 'var(--vp-border)',
                      }
                    : undefined
                }
              >
                <Icon size={13} aria-hidden />
                <span className="truncate">{label}</span>
                {id === 'features' ? (
                  <CountBadge
                    enabled={enabledFeatureCount}
                    total={totalFeatureCount}
                    title={`已启用 ${enabledFeatureCount} / ${totalFeatureCount} 个功能模块`}
                  />
                ) : null}
              </button>
            );
          })}
        </div>

        {/* 内容 */}
        <div className="vp-scroll flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3 py-3">
          {/* ---------------------------------------------------------------- */}
          {/* Tab 1 — 功能模块开关                                              */}
          {/* ---------------------------------------------------------------- */}
          {tab === 'features' ? (
            <div
              role="tabpanel"
              id="vp-settings-panel-features"
              aria-labelledby="vp-settings-tab-features"
              className="flex flex-col gap-3"
            >
              <Section
                title="一键预设"
                hint={`当前已启用 ${enabledFeatureCount} / ${totalFeatureCount}`}
                icon={<Zap size={14} aria-hidden />}
              >
                <div className="grid gap-1.5 sm:grid-cols-3">
                  {FEATURE_PRESET_ORDER.map(({ id, title, Icon }) => {
                    const preset = FEATURE_PRESETS[id];
                    const active = flagsEquivalent(features, preset.flags);
                    const presetEnabled = countEnabledFeatures(preset.flags);
                    return (
                      <button
                        key={id}
                        type="button"
                        onClick={() => applyFeaturePreset(preset.flags)}
                        aria-pressed={active}
                        aria-label={`应用预设：${title}（启用 ${presetEnabled} 个模块）`}
                        className="vp-btn flex-col items-start gap-0.5 px-2 py-1.5 text-left"
                        style={
                          active
                            ? {
                                borderColor: 'var(--vp-accent)',
                                color: 'var(--vp-accent-text)',
                                background:
                                  'color-mix(in srgb, var(--vp-accent) 14%, var(--vp-surface-2))',
                              }
                            : undefined
                        }
                      >
                        <span className="flex w-full items-center gap-1 text-[12px] font-semibold">
                          {active ? <Check size={11} aria-hidden /> : <Icon size={12} aria-hidden />}
                          {title}
                        </span>
                        <span className="vp-text-muted w-full text-[10px] leading-snug font-normal">
                          {preset.description}
                        </span>
                        <span className="vp-text-muted vp-tabular w-full text-[10px] font-normal">
                          启用 {presetEnabled} 项
                        </span>
                      </button>
                    );
                  })}
                </div>
              </Section>

              {FEATURE_CATEGORY_META.map(({ id, label, hint, Icon }) => {
                const items = FEATURE_CATALOG.filter((meta) => meta.category === id);
                if (items.length === 0) return null;
                const enabled = countEnabledInCategory(features, id);
                return (
                  <Section
                    key={id}
                    title={label}
                    hint={hint}
                    icon={<Icon size={14} aria-hidden />}
                  >
                    <div className="-mt-1 flex items-center justify-end">
                      <CountBadge
                        enabled={enabled}
                        total={items.length}
                        title={`${label}：已启用 ${enabled} / ${items.length}`}
                      />
                    </div>
                    {items.map((meta) => (
                      <Toggle
                        key={meta.key}
                        label={meta.label}
                        hint={meta.description}
                        checked={features[meta.key]}
                        onChange={(next) => setFeature(meta.key, next)}
                      />
                    ))}
                  </Section>
                );
              })}
            </div>
          ) : null}

          {/* ---------------------------------------------------------------- */}
          {/* Tab 2 — 翻译引擎与严谨性                                          */}
          {/* ---------------------------------------------------------------- */}
          {tab === 'translation' ? (
            <div
              role="tabpanel"
              id="vp-settings-panel-translation"
              aria-labelledby="vp-settings-tab-translation"
              className="flex flex-col gap-3"
            >
              {/* 预设 */}
              <Section
                title="一键翻译预设"
                hint="选一个通道，再补 API Key"
                icon={<Zap size={14} aria-hidden />}
              >
                <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                  {PRESETS.map((preset) => {
                    const active = activePresetKey === preset.key;
                    return (
                      <button
                        key={preset.key}
                        type="button"
                        onClick={() => applyPreset(preset)}
                        aria-pressed={active}
                        className="vp-btn flex-col items-start gap-0.5 px-2 py-1.5 text-left"
                        style={
                          active
                            ? {
                                borderColor: 'var(--vp-accent)',
                                color: 'var(--vp-accent-text)',
                                background:
                                  'color-mix(in srgb, var(--vp-accent) 14%, var(--vp-surface-2))',
                              }
                            : undefined
                        }
                      >
                        <span className="flex w-full items-center gap-1 text-[12px] font-semibold">
                          {active ? <Check size={11} aria-hidden /> : null}
                          {preset.label}
                        </span>
                        <span className="vp-text-muted w-full truncate text-[10px] font-normal">
                          {preset.detail}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </Section>

              {/* 连接配置 */}
              <Section title="连接配置" icon={<Server size={14} aria-hidden />}>
                <Field label="翻译通道 Provider">
                  <select
                    className="vp-select"
                    value={translation.provider}
                    onChange={(event) =>
                      updateTranslation({
                        provider: event.target.value as TranslationProviderKind,
                      })
                    }
                  >
                    {PROVIDER_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </Field>

                <Field label="API Base URL" hint="不含 /chat/completions">
                  <input
                    className="vp-input font-mono text-[12px]"
                    type="url"
                    spellCheck={false}
                    autoComplete="off"
                    placeholder="https://api.deepseek.com/v1"
                    value={translation.apiBaseUrl}
                    onChange={(event) => updateTranslation({ apiBaseUrl: event.target.value })}
                  />
                </Field>

                <Field label="API Key" hint="仅保存在本机 localStorage">
                  <div className="relative">
                    <input
                      className="vp-input pr-9 font-mono text-[12px]"
                      type={keyVisible ? 'text' : 'password'}
                      spellCheck={false}
                      autoComplete="off"
                      placeholder="sk-…（离线演示可留空）"
                      value={translation.apiKey}
                      onChange={(event) => updateTranslation({ apiKey: event.target.value })}
                    />
                    <button
                      type="button"
                      className="vp-text-muted absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-1 hover:text-[var(--vp-text)]"
                      onClick={() => setKeyVisible((visible) => !visible)}
                      aria-label={keyVisible ? '隐藏 API Key' : '显示 API Key'}
                      title={keyVisible ? '隐藏' : '显示'}
                    >
                      {keyVisible ? <EyeOff size={14} aria-hidden /> : <Eye size={14} aria-hidden />}
                    </button>
                  </div>
                </Field>

                <Field label="模型 Model">
                  <input
                    className="vp-input font-mono text-[12px]"
                    type="text"
                    spellCheck={false}
                    autoComplete="off"
                    placeholder="deepseek-chat"
                    value={translation.model}
                    onChange={(event) => updateTranslation({ model: event.target.value })}
                  />
                </Field>
              </Section>

              {/* 翻译行为 */}
              <Section title="严谨翻译行为" icon={<Layers size={14} aria-hidden />}>
                <div className="grid grid-cols-2 gap-2">
                  <Field label="源语言">
                    <select
                      className="vp-select"
                      value={translation.sourceLang}
                      onChange={(event) => updateTranslation({ sourceLang: event.target.value })}
                    >
                      {SOURCE_LANGS.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label="目标语言">
                    <select
                      className="vp-select"
                      value={translation.targetLang}
                      onChange={(event) => updateTranslation({ targetLang: event.target.value })}
                    >
                      {TARGET_LANGS.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                  </Field>
                </div>

                <Field label="学科领域 Domain">
                  <select
                    className="vp-select"
                    value={translation.domain}
                    onChange={(event) =>
                      updateTranslation({ domain: event.target.value as TranslationDomain })
                    }
                  >
                    {DOMAIN_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </Field>

                <SliderRow
                  label="Temperature（越低越严谨）"
                  value={translation.temperature}
                  display={translation.temperature.toFixed(2)}
                  min={0}
                  max={1.5}
                  step={0.05}
                  onChange={(temperature) => updateTranslation({ temperature })}
                />

                <SliderRow
                  label="全篇翻译并发"
                  value={translation.maxConcurrency}
                  display={`${translation.maxConcurrency} 路`}
                  min={1}
                  max={6}
                  step={1}
                  onChange={(value) => updateTranslation({ maxConcurrency: Math.round(value) })}
                />

                <Toggle
                  label="严格 QA 自动重试"
                  hint="占位符 / 数字 / 术语未过质检时，自动带 QA 反馈重译一轮。"
                  checked={translation.strictMode}
                  onChange={(strictMode) => updateTranslation({ strictMode })}
                />

                <Toggle
                  label="邻段语境"
                  hint="把上一段与下一段作为语境一并送入模型，提升指代与术语一致性。"
                  checked={translation.includeContext}
                  onChange={(includeContext) => updateTranslation({ includeContext })}
                />

                <Toggle
                  label="Tauri 原生代理"
                  hint="Windows / Android 内运行时经 Rust HTTP 客户端转发，绕开 WebView CORS。"
                  checked={translation.useNativeProxy}
                  onChange={(useNativeProxy) => updateTranslation({ useNativeProxy })}
                />
              </Section>
            </div>
          ) : null}

          {/* ---------------------------------------------------------------- */}
          {/* Tab 3 — 阅读外观与缓存                                            */}
          {/* ---------------------------------------------------------------- */}
          {tab === 'appearance' ? (
            <div
              role="tabpanel"
              id="vp-settings-panel-appearance"
              aria-labelledby="vp-settings-tab-appearance"
              className="flex flex-col gap-3"
            >
              {/* 外观 */}
              <Section title="阅读外观" icon={<Palette size={14} aria-hidden />}>
                <div className="flex flex-col gap-1">
                  <span className="vp-text-muted text-[11px] font-medium">主题</span>
                  <div className="grid grid-cols-3 gap-1.5">
                    {THEME_OPTIONS.map(({ value, label, Icon }) => {
                      const active = settings.theme === value;
                      return (
                        <button
                          key={value}
                          type="button"
                          className="vp-btn gap-1 py-1.5 text-[11.5px]"
                          aria-pressed={active}
                          onClick={() => update({ theme: value })}
                          style={
                            active
                              ? {
                                  borderColor: 'var(--vp-accent)',
                                  color: 'var(--vp-accent-text)',
                                }
                              : undefined
                          }
                        >
                          <Icon size={13} aria-hidden />
                          {label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="flex flex-col gap-1">
                  <span className="vp-text-muted text-[11px] font-medium">
                    PDF 画布护眼滤镜
                    <span className="ml-1 text-[10px] font-normal">
                      · 工具栏按钮可在 原色 → 夜间反色 → 羊皮纸 间循环
                    </span>
                  </span>
                  <div className="grid grid-cols-2 gap-1.5">
                    {PDF_FILTER_OPTIONS.map(({ value, label, hint, Icon }) => {
                      const active = pdfCanvasFilter === value;
                      return (
                        <button
                          key={value}
                          type="button"
                          className="vp-btn gap-1 py-1.5 text-[11.5px]"
                          aria-pressed={active}
                          aria-label={`PDF 画布滤镜：${label}`}
                          title={hint}
                          onClick={() => update({ pdfCanvasFilter: value })}
                          style={
                            active
                              ? {
                                  borderColor: 'var(--vp-accent)',
                                  color: 'var(--vp-accent-text)',
                                  background:
                                    'color-mix(in srgb, var(--vp-accent) 14%, var(--vp-surface-2))',
                                }
                              : undefined
                          }
                        >
                          {active ? <Check size={12} aria-hidden /> : <Icon size={13} aria-hidden />}
                          {label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <SliderRow
                  label="默认缩放"
                  value={settings.defaultScale}
                  display={`${Math.round(settings.defaultScale * 100)}%`}
                  min={0.6}
                  max={3}
                  step={0.05}
                  onChange={(defaultScale) => update({ defaultScale })}
                />

                <div className="flex flex-col gap-1">
                  <span className="vp-text-muted text-[11px] font-medium">默认批注颜色</span>
                  <div className="flex flex-wrap items-center gap-2">
                    {COLOR_OPTIONS.map((option) => {
                      const active = settings.defaultAnnotationColor === option.value;
                      return (
                        <button
                          key={option.value}
                          type="button"
                          onClick={() => update({ defaultAnnotationColor: option.value })}
                          aria-label={`默认批注色 ${option.label}`}
                          aria-pressed={active}
                          title={`默认批注色：${option.label}`}
                          className="flex h-6 w-6 items-center justify-center rounded-full border transition-transform hover:scale-110"
                          style={{
                            background: option.hex,
                            borderColor: active ? 'var(--vp-text)' : 'transparent',
                          }}
                        >
                          {active ? (
                            <Check size={13} style={{ color: '#101a2c' }} aria-hidden />
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <Toggle
                  label="页面内联译文覆盖层"
                  hint="段落译文直接浮在该段下方；关闭后仅在右栏阅读。"
                  checked={settings.showInlineTranslationOverlay}
                  onChange={(showInlineTranslationOverlay) =>
                    update({ showInlineTranslationOverlay })
                  }
                />
              </Section>

              {/* 维护 */}
              <Section title="本地数据" icon={<Trash2 size={14} aria-hidden />}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="vp-text-muted min-w-0 flex-1 text-[10.5px] leading-snug">
                    清空翻译缓存后，所有段落会在下次翻译时重新请求（批注、术语表与文档不受影响）。
                  </p>
                  <button
                    type="button"
                    className="vp-btn vp-btn-danger shrink-0"
                    onClick={() => void handleClearCache()}
                    disabled={clearing}
                  >
                    {cleared ? <Check size={13} aria-hidden /> : <Trash2 size={13} aria-hidden />}
                    {clearing ? '清理中…' : cleared ? '已清空' : '清空翻译缓存'}
                  </button>
                </div>
              </Section>
            </div>
          ) : null}

          {/* ---------------------------------------------------------------- */}
          {/* Tab 4 — 云同步 WebDAV/FTP                                        */}
          {/* ---------------------------------------------------------------- */}
          {tab === 'sync' ? (
            <div
              role="tabpanel"
              id="vp-settings-panel-sync"
              aria-labelledby="vp-settings-tab-sync"
              className="flex flex-col gap-3"
            >
              <SyncSettingsSection
                syncConfig={syncConfig}
                onChange={(nextSync) => onChange({ ...settings, sync: nextSync })}
                isSyncing={isSyncing}
                syncMessage={syncMessage}
                onTwoWaySync={onTwoWaySync ?? noopSyncAction}
                onPushSync={onPushSync ?? noopSyncAction}
                onPullSync={onPullSync ?? noopSyncAction}
                onDownloadRemotePdf={onDownloadRemotePdf}
                onExportFullBackup={onExportFullBackup ?? noopSyncAction}
                onImportFullBackup={onImportFullBackup ?? noopSyncAction}
              />
            </div>
          ) : null}
        </div>

        {/* 底部 */}
        <footer
          className="vp-sheet flex shrink-0 items-center justify-between gap-2 border-t px-3 py-2"
          style={{ borderColor: 'var(--vp-border-soft)' }}
        >
          <p className="vp-text-muted truncate text-[10.5px]">
            {tab === 'features'
              ? `已启用 ${enabledFeatureCount} / ${totalFeatureCount} 个功能模块`
              : tab === 'sync'
                ? syncConfig.enabled
                  ? `云同步已启用 · ${syncConfig.protocol === 'ftp' ? 'FTP' : 'WebDAV'} · ${
                      syncConfig.endpoint || '未填写地址'
                    }`
                  : '云同步已关闭：填好地址与账号后打开开关，即可测试连接与双向同步。'
                : translation.provider === 'demo-rigorous'
                  ? '当前离线演示通道：无需网络，词库级严谨英译中。'
                  : `${translation.provider} · ${translation.model || '默认模型'}`}
          </p>
          <button type="button" className="vp-btn vp-btn-primary" onClick={onClose}>
            <Check size={13} aria-hidden />
            完成
          </button>
        </footer>
      </div>
    </div>
  );
}

export default SettingsModal;
