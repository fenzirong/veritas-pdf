/**
 * VeritasPDF — 云同步设置与运维面板
 *
 * 设计取向：把「配置」和「运维」放在同一屏里。用户改完 Endpoint / 账号后
 * 不必保存再跑去别处验证，而是就地「测试连接」→「浏览云端文件」→「双向同步」。
 *
 * 三条硬性约束：
 * 1. **受控组件**：所有配置改动都通过 `onChange(next)` 回抛，本组件不持久化任何东西。
 * 2. **云同步服务按需加载**：`cloudSyncService` 可能与 UI 并行开发，
 *    因此用动态 `import()` 探测，缺失时按钮给出可读提示而不是整屏崩掉。
 * 3. **密码默认遮蔽**：`SyncConfig.password` 是明文，UI 只提供「显示/隐藏」开关。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, ReactNode } from 'react';
import {
  CheckCircle2,
  Cloud,
  CloudDownload,
  CloudUpload,
  Database,
  Download,
  Eye,
  EyeOff,
  FileJson,
  FolderOpen,
  HardDrive,
  Link2,
  Loader2,
  RefreshCw,
  Server,
  Upload,
  XCircle,
} from 'lucide-react';
import type { RemoteFileEntry, SyncConfig, SyncProtocol } from '../types';

/* -------------------------------------------------------------------------- */
/* Props                                                                       */
/* -------------------------------------------------------------------------- */

export interface SyncSettingsSectionProps {
  syncConfig: SyncConfig;
  onChange: (next: SyncConfig) => void;
  isSyncing: boolean;
  syncMessage: string | null;
  onTwoWaySync: () => Promise<void> | void;
  onPushSync: () => Promise<void> | void;
  onPullSync: () => Promise<void> | void;
  /** 下载云端某个 `.pdf`；缺省时云端文件列表只展示不下发 */
  onDownloadRemotePdf?: (fileName: string) => Promise<void> | void;
  onExportFullBackup: () => void;
  onImportFullBackup: (json: string) => void;
}

/* -------------------------------------------------------------------------- */
/* 云同步服务（动态加载）                                                        */
/* -------------------------------------------------------------------------- */

export interface SyncPreset {
  key: string;
  label: string;
  protocol: SyncProtocol;
  endpoint: string;
  port: number;
  remotePath: string;
  detail: string;
}

interface ConnectionTestResult {
  ok: boolean;
  message: string;
  fileCount?: number;
}

interface CloudSyncModule {
  DEFAULT_SYNC_CONFIG: SyncConfig;
  SYNC_PRESETS: SyncPreset[];
  testSyncConnection: (config: SyncConfig) => Promise<ConnectionTestResult>;
  listRemoteSyncFiles: (config: SyncConfig) => Promise<RemoteFileEntry[]>;
}

const CLOUD_SYNC_MODULE_SPECIFIER = '../services/cloudSyncService';

let cachedCloudSyncModule: CloudSyncModule | null = null;
let pendingCloudSyncModule: Promise<CloudSyncModule | null> | null = null;

function isCloudSyncModule(value: unknown): value is CloudSyncModule {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate['testSyncConnection'] === 'function' &&
    typeof candidate['listRemoteSyncFiles'] === 'function'
  );
}

/** 惰性探测 `cloudSyncService`；模块缺失或加载失败时返回 null，由 UI 降级提示。 */
async function loadCloudSyncModule(): Promise<CloudSyncModule | null> {
  if (cachedCloudSyncModule) return cachedCloudSyncModule;
  if (pendingCloudSyncModule) return pendingCloudSyncModule;

  pendingCloudSyncModule = (async () => {
    try {
      const specifier: string = CLOUD_SYNC_MODULE_SPECIFIER;
      const loaded: unknown = await import(/* @vite-ignore */ specifier);
      const candidate = isCloudSyncModule(loaded)
        ? loaded
        : (loaded as { default?: unknown }).default;
      if (isCloudSyncModule(candidate)) {
        cachedCloudSyncModule = candidate;
        return candidate;
      }
      return null;
    } catch {
      return null;
    }
  })();

  return pendingCloudSyncModule;
}

/* -------------------------------------------------------------------------- */
/* 常量                                                                        */
/* -------------------------------------------------------------------------- */

/** 内置预设：模块未就绪时也能一键填表（字段与 `SYNC_PRESETS` 完全一致） */
const FALLBACK_PRESETS: ReadonlyArray<SyncPreset> = [
  {
    key: 'nutstore',
    label: '坚果云 Nutstore',
    protocol: 'webdav',
    endpoint: 'https://dav.jianguoyun.com/dav/',
    port: 443,
    remotePath: '/veritas-pdf',
    detail: '国内最省事的 WebDAV；密码填「应用密码」而非登录密码',
  },
  {
    key: 'nextcloud',
    label: 'Nextcloud',
    protocol: 'webdav',
    endpoint: 'https://cloud.example.com/remote.php/dav/files/USERNAME',
    port: 443,
    remotePath: '/veritas-pdf',
    detail: '自建网盘；端点需带 /remote.php/dav/files/<用户名>',
  },
  {
    key: 'alist',
    label: 'Alist WebDAV',
    protocol: 'webdav',
    endpoint: 'http://127.0.0.1:5244/dav',
    port: 5244,
    remotePath: '/veritas-pdf',
    detail: 'Alist 聚合网盘，本地默认 5244 端口',
  },
  {
    key: 'ftp',
    label: 'FTP 服务器',
    protocol: 'ftp',
    endpoint: '192.168.1.10',
    port: 21,
    remotePath: '/veritas-pdf',
    detail: '局域网 NAS / 路由器挂载的 FTP 目录',
  },
];

const DEFAULT_FTP_PORT = 21;
const DEFAULT_WEBDAV_PORT = 443;

/* -------------------------------------------------------------------------- */
/* 工具                                                                        */
/* -------------------------------------------------------------------------- */

function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

function formatBytes(size?: number): string {
  if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) return '—';
  if (size < 1024) return `${Math.round(size)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = size / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`;
}

function formatTimestamp(value: number | null): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '尚未同步';
  try {
    return new Date(value).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return String(value);
  }
}

function readFileAsText(file: File): Promise<string> {
  if (typeof file.text === 'function') return file.text();

  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'));
    reader.readAsText(file);
  });
}

const inputClass =
  'w-full rounded-lg border border-zinc-800 bg-zinc-900/80 px-2.5 py-1.5 text-[12.5px] text-zinc-100 ' +
  'placeholder:text-zinc-600 focus:border-sky-500/60 focus:outline-none focus:ring-2 focus:ring-sky-500/30';

/* -------------------------------------------------------------------------- */
/* 原子组件                                                                     */
/* -------------------------------------------------------------------------- */

function Field({
  label,
  hint,
  children,
  className,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <label className={cx('block', className)}>
      <span className="mb-1 flex items-baseline justify-between gap-2">
        <span className="text-[11px] font-medium text-zinc-400">{label}</span>
        {hint ? <span className="text-[10px] text-zinc-600">{hint}</span> : null}
      </span>
      {children}
    </label>
  );
}

function Switch({
  checked,
  onChange,
  label,
  hint,
  disabled,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  hint?: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cx(
        'flex w-full items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left transition-colors',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500/60',
        checked
          ? 'border-sky-500/40 bg-sky-500/10'
          : 'border-zinc-800 bg-zinc-900/60 hover:border-zinc-700',
        disabled && 'cursor-not-allowed opacity-50',
      )}
    >
      <span className="min-w-0">
        <span className="block text-[11.5px] font-medium text-zinc-200">{label}</span>
        {hint ? (
          <span className="block text-[10px] leading-relaxed text-zinc-500">{hint}</span>
        ) : null}
      </span>
      <span
        aria-hidden
        className={cx(
          'relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors',
          checked ? 'bg-sky-500' : 'bg-zinc-700',
        )}
      >
        <span
          className={cx(
            'absolute size-3 rounded-full bg-white transition-transform',
            checked ? 'translate-x-3.5' : 'translate-x-0.5',
          )}
        />
      </span>
    </button>
  );
}

function ActionButton({
  children,
  onClick,
  disabled,
  tone = 'neutral',
  title,
}: {
  children: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  tone?: 'primary' | 'neutral' | 'ghost';
  title?: string;
}) {
  const tones: Record<'primary' | 'neutral' | 'ghost', string> = {
    primary:
      'border border-transparent rounded-lg bg-sky-600 px-2.5 text-white hover:bg-sky-500 focus-visible:ring-sky-400/60',
    neutral:
      'rounded-lg border border-zinc-700 px-2.5 text-zinc-300 hover:border-zinc-600 hover:text-zinc-100 focus-visible:ring-sky-400/60',
    ghost:
      'rounded-lg border border-zinc-800 px-2 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200 focus-visible:ring-sky-400/60',
  };

  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={cx(
        'inline-flex min-h-8 items-center justify-center gap-1 text-[11.5px] font-medium transition-colors',
        'focus-visible:outline-none focus-visible:ring-2',
        tones[tone],
        disabled && 'cursor-not-allowed opacity-50',
      )}
    >
      {children}
    </button>
  );
}

/* -------------------------------------------------------------------------- */
/* 主组件                                                                       */
/* -------------------------------------------------------------------------- */

export function SyncSettingsSection({
  syncConfig,
  onChange,
  isSyncing,
  syncMessage,
  onTwoWaySync,
  onPushSync,
  onPullSync,
  onDownloadRemotePdf,
  onExportFullBackup,
  onImportFullBackup,
}: SyncSettingsSectionProps) {
  const [showPassword, setShowPassword] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ConnectionTestResult | null>(null);

  const [browsing, setBrowsing] = useState(false);
  const [remoteFiles, setRemoteFiles] = useState<RemoteFileEntry[] | null>(null);
  const [browseError, setBrowseError] = useState<string | null>(null);
  const [downloadingName, setDownloadingName] = useState<string | null>(null);

  const [serviceReady, setServiceReady] = useState<boolean | null>(null);
  const [presets, setPresets] = useState<ReadonlyArray<SyncPreset>>(FALLBACK_PRESETS);
  const [backupNotice, setBackupNotice] = useState<string | null>(null);
  const [backupError, setBackupError] = useState<string | null>(null);

  const importInputRef = useRef<HTMLInputElement | null>(null);

  /* --------------------------- 服务能力探测 ---------------------------- */

  useEffect(() => {
    let cancelled = false;

    void loadCloudSyncModule().then((module) => {
      if (cancelled) return;
      setServiceReady(module !== null);
      if (module && Array.isArray(module.SYNC_PRESETS) && module.SYNC_PRESETS.length > 0) {
        setPresets(module.SYNC_PRESETS);
      }
    });

    return () => {
      cancelled = true;
    };
  }, []);

  /* ------------------------------ 配置改写 ----------------------------- */

  const patch = useCallback(
    (partial: Partial<SyncConfig>) => {
      onChange({ ...syncConfig, ...partial });
      // 配置变了，上一次的连接结论与文件列表就不再可信
      setTestResult(null);
      setRemoteFiles(null);
      setBrowseError(null);
    },
    [onChange, syncConfig],
  );

  const handleProtocol = useCallback(
    (protocol: SyncProtocol) => {
      if (protocol === syncConfig.protocol) return;

      // 切协议时把端口收敛到该协议的默认值，避免把 443 带到 FTP 上
      let port = syncConfig.port;
      if (protocol === 'ftp' && syncConfig.port === DEFAULT_WEBDAV_PORT) port = DEFAULT_FTP_PORT;
      if (protocol === 'webdav' && syncConfig.port === DEFAULT_FTP_PORT) port = DEFAULT_WEBDAV_PORT;

      patch({ protocol, port });
    },
    [patch, syncConfig.port, syncConfig.protocol],
  );

  const handlePreset = useCallback(
    (preset: SyncPreset) => {
      patch({
        enabled: true,
        protocol: preset.protocol,
        endpoint: preset.endpoint,
        port: preset.port,
        remotePath: preset.remotePath || syncConfig.remotePath,
      });
    },
    [patch, syncConfig.remotePath],
  );

  /* ------------------------------ 连接测试 ----------------------------- */

  const handleTestConnection = useCallback(async () => {
    setTesting(true);
    setTestResult(null);

    const module = await loadCloudSyncModule();
    if (!module) {
      setServiceReady(false);
      setTesting(false);
      setTestResult({ ok: false, message: '云同步服务尚未就绪，请稍后重试。' });
      return;
    }

    try {
      const result = await module.testSyncConnection(syncConfig);
      setTestResult(result);
    } catch (error) {
      setTestResult({
        ok: false,
        message: error instanceof Error ? error.message : '连接测试失败。',
      });
    } finally {
      setTesting(false);
    }
  }, [syncConfig]);

  /* ---------------------------- 云端文件浏览 ---------------------------- */

  const handleBrowseRemote = useCallback(async () => {
    setBrowsing(true);
    setBrowseError(null);
    setRemoteFiles(null);

    const module = await loadCloudSyncModule();
    if (!module) {
      setServiceReady(false);
      setBrowsing(false);
      setBrowseError('云同步服务尚未就绪，请稍后重试。');
      return;
    }

    try {
      const files = await module.listRemoteSyncFiles(syncConfig);
      setRemoteFiles(files);
    } catch (error) {
      setBrowseError(error instanceof Error ? error.message : '读取云端目录失败。');
    } finally {
      setBrowsing(false);
    }
  }, [syncConfig]);

  const handleDownload = useCallback(
    async (fileName: string) => {
      if (!onDownloadRemotePdf) return;
      setDownloadingName(fileName);
      try {
        await onDownloadRemotePdf(fileName);
      } finally {
        setDownloadingName(null);
      }
    },
    [onDownloadRemotePdf],
  );

  /* ------------------------------ 整库备份 ----------------------------- */

  const handleImportClick = useCallback(() => {
    setBackupError(null);
    setBackupNotice(null);
    importInputRef.current?.click();
  }, []);

  const handleImportFile = useCallback(
    async (event: ChangeEvent<HTMLInputElement>) => {
      const input = event.currentTarget;
      const file = input.files?.[0];
      // 清空 value，允许连续导入同一个文件
      input.value = '';
      if (!file) return;

      setBackupError(null);
      setBackupNotice(null);

      try {
        const text = await readFileAsText(file);
        if (!text.trim()) {
          setBackupError('备份文件是空的。');
          return;
        }
        onImportFullBackup(text);
        setBackupNotice(`已导入备份：${file.name}。建议刷新确认数据完整。`);
      } catch (error) {
        setBackupError(error instanceof Error ? error.message : '导入备份失败。');
      }
    },
    [onImportFullBackup],
  );

  /* -------------------------------- 派生 ------------------------------- */

  const pdfFiles = useMemo(
    () =>
      (remoteFiles ?? []).filter(
        (entry) => !entry.isDir && entry.name.toLowerCase().endsWith('.pdf'),
      ),
    [remoteFiles],
  );

  const isFtp = syncConfig.protocol === 'ftp';
  const busy = isSyncing || testing || browsing;
  const endpointLabel = isFtp ? 'Host' : 'Endpoint';
  const endpointPlaceholder = isFtp ? '192.168.1.10' : 'https://dav.jianguoyun.com/dav/';

  return (
    <section
      aria-label="云同步设置"
      className="space-y-3 rounded-xl border border-zinc-800 bg-zinc-950/60 p-3 text-zinc-200"
    >
      {/* 标题 */}
      <header className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="flex items-center gap-1.5 text-[13px] font-semibold text-zinc-100">
            <Cloud className="size-4 text-sky-400" aria-hidden />
            云同步
          </h3>
          <p className="mt-0.5 text-[11px] leading-relaxed text-zinc-500">
            标注、术语、书签、生词本与阅读进度通过 WebDAV / FTP 双向同步；可选同步 PDF 原文件。
          </p>
        </div>
        <span className="shrink-0 rounded-full bg-zinc-900 px-2 py-0.5 text-[10px] tabular-nums text-zinc-400 ring-1 ring-inset ring-zinc-700">
          上次同步 · {formatTimestamp(syncConfig.lastSyncedAt)}
        </span>
      </header>

      {/* 启用开关 */}
      <Switch
        checked={syncConfig.enabled}
        onChange={(enabled) => patch({ enabled })}
        label="启用云同步"
        hint="关闭后同步动作按钮不可用，本地数据不受影响"
      />

      {/* 协议 */}
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[11px] font-medium text-zinc-400">协议</span>
        <div
          role="radiogroup"
          aria-label="同步协议"
          className="inline-flex overflow-hidden rounded-lg border border-zinc-800 bg-zinc-900/70"
        >
          {(
            [
              {
                id: 'webdav' as SyncProtocol,
                label: 'WebDAV',
                icon: <Link2 className="size-3" aria-hidden />,
              },
              {
                id: 'ftp' as SyncProtocol,
                label: 'FTP',
                icon: <Server className="size-3" aria-hidden />,
              },
            ] as ReadonlyArray<{ id: SyncProtocol; label: string; icon: ReactNode }>
          ).map((option) => {
            const active = syncConfig.protocol === option.id;
            return (
              <button
                key={option.id}
                type="button"
                role="radio"
                aria-checked={active}
                onClick={() => handleProtocol(option.id)}
                className={cx(
                  'inline-flex min-h-7 items-center gap-1 px-2.5 text-[11px] font-medium transition-colors',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500/60',
                  active
                    ? 'bg-sky-500/15 text-sky-300'
                    : 'text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-200',
                )}
              >
                {option.icon}
                {option.label}
              </button>
            );
          })}
        </div>
        {isFtp ? (
          <span className="text-[10px] text-amber-300/80">FTP 为明文协议，建议只在局域网使用</span>
        ) : null}
      </div>

      {/* 一键预设 */}
      <div className="space-y-1">
        <span className="text-[11px] font-medium text-zinc-400">一键预设</span>
        <div className="flex flex-wrap gap-1.5">
          {presets.map((preset) => (
            <button
              key={preset.key}
              type="button"
              onClick={() => handlePreset(preset)}
              title={preset.detail}
              className="inline-flex min-h-7 items-center gap-1 rounded-full bg-zinc-900 px-2.5 text-[11px] font-medium text-zinc-300 ring-1 ring-inset ring-zinc-700 transition-colors hover:bg-sky-500/10 hover:text-sky-300 hover:ring-sky-500/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500/60"
            >
              <HardDrive className="size-2.5" aria-hidden />
              {preset.label}
            </button>
          ))}
        </div>
      </div>

      {/* 字段 */}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <Field
          label={endpointLabel}
          hint={isFtp ? '主机名或 IP' : '含协议与路径'}
          className={isFtp ? undefined : 'sm:col-span-2'}
        >
          <input
            value={syncConfig.endpoint}
            onChange={(event) => patch({ endpoint: event.target.value })}
            placeholder={endpointPlaceholder}
            spellCheck={false}
            autoComplete="off"
            className={inputClass}
          />
        </Field>

        {isFtp ? (
          <Field label="Port" hint="默认 21">
            <input
              type="number"
              min={1}
              max={65535}
              value={Number.isFinite(syncConfig.port) ? syncConfig.port : DEFAULT_FTP_PORT}
              onChange={(event) => {
                const parsed = Number(event.target.value);
                patch({ port: Number.isFinite(parsed) ? parsed : DEFAULT_FTP_PORT });
              }}
              className={inputClass}
            />
          </Field>
        ) : null}

        <Field label="Username">
          <input
            value={syncConfig.username}
            onChange={(event) => patch({ username: event.target.value })}
            placeholder={isFtp ? 'ftp-user' : 'you@example.com'}
            spellCheck={false}
            autoComplete="off"
            className={inputClass}
          />
        </Field>

        <Field label="Password" hint="坚果云填应用密码">
          <div className="relative">
            <input
              type={showPassword ? 'text' : 'password'}
              value={syncConfig.password}
              onChange={(event) => patch({ password: event.target.value })}
              placeholder="••••••••"
              spellCheck={false}
              autoComplete="off"
              className={cx(inputClass, 'pr-8')}
            />
            <button
              type="button"
              onClick={() => setShowPassword((visible) => !visible)}
              aria-label={showPassword ? '隐藏密码' : '显示密码'}
              title={showPassword ? '隐藏密码' : '显示密码'}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-1 text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500/60"
            >
              {showPassword ? (
                <EyeOff className="size-3.5" aria-hidden />
              ) : (
                <Eye className="size-3.5" aria-hidden />
              )}
            </button>
          </div>
        </Field>

        <Field label="Remote Path" hint="远端存放目录" className="sm:col-span-2">
          <input
            value={syncConfig.remotePath}
            onChange={(event) => patch({ remotePath: event.target.value })}
            placeholder="/veritas-pdf"
            spellCheck={false}
            autoComplete="off"
            className={inputClass}
          />
        </Field>
      </div>

      {/* 同步开关 */}
      <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
        <Switch
          checked={syncConfig.syncPdfFiles}
          onChange={(syncPdfFiles) => patch({ syncPdfFiles })}
          label="同步 PDF 原文件"
          hint="关闭则只同步标注 / 术语 / 书签 / 生词等元数据"
        />
        <Switch
          checked={syncConfig.autoSyncOnStart}
          onChange={(autoSyncOnStart) => patch({ autoSyncOnStart })}
          label="启动时自动同步"
          hint="每次打开应用先拉取一次远端增量"
        />
      </div>

      {/* 动作行 */}
      <div className="flex flex-wrap items-center gap-1.5 border-t border-zinc-800/80 pt-2">
        <ActionButton
          onClick={() => void handleTestConnection()}
          disabled={testing}
          tone="neutral"
          title="用当前配置连接远端并列出目录"
        >
          {testing ? (
            <Loader2 className="size-3.5 animate-spin" aria-hidden />
          ) : (
            <Link2 className="size-3.5" aria-hidden />
          )}
          测试连接
        </ActionButton>

        <ActionButton
          onClick={() => void onTwoWaySync()}
          disabled={isSyncing || !syncConfig.enabled}
          tone="primary"
          title="拉取远端变更并与本地合并后回传"
        >
          {isSyncing ? (
            <Loader2 className="size-3.5 animate-spin" aria-hidden />
          ) : (
            <RefreshCw className="size-3.5" aria-hidden />
          )}
          立即双向同步
        </ActionButton>

        <ActionButton
          onClick={() => void onPushSync()}
          disabled={isSyncing || !syncConfig.enabled}
          title="仅把本地变更上传到远端"
        >
          <CloudUpload className="size-3.5" aria-hidden />
          仅上传
        </ActionButton>

        <ActionButton
          onClick={() => void onPullSync()}
          disabled={isSyncing || !syncConfig.enabled}
          title="仅从远端拉取并合并到本地"
        >
          <CloudDownload className="size-3.5" aria-hidden />
          仅拉取
        </ActionButton>

        <ActionButton
          onClick={() => void handleBrowseRemote()}
          disabled={browsing}
          title="列出远端目录，可直接下载其中的 PDF"
        >
          {browsing ? (
            <Loader2 className="size-3.5 animate-spin" aria-hidden />
          ) : (
            <FolderOpen className="size-3.5" aria-hidden />
          )}
          浏览云端文件
        </ActionButton>

        {busy ? (
          <span
            className="inline-flex items-center gap-1 text-[10.5px] text-zinc-500"
            aria-live="polite"
          >
            <Loader2 className="size-3 animate-spin" aria-hidden />
            处理中…
          </span>
        ) : null}
      </div>

      {/* 测试结果 / 同步消息 */}
      {testResult ? (
        <p
          role="status"
          className={cx(
            'flex items-start gap-1 rounded-lg border px-2 py-1.5 text-[11px] leading-relaxed',
            testResult.ok
              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
              : 'border-rose-500/30 bg-rose-500/10 text-rose-200',
          )}
        >
          {testResult.ok ? (
            <CheckCircle2 className="mt-0.5 size-3 shrink-0" aria-hidden />
          ) : (
            <XCircle className="mt-0.5 size-3 shrink-0" aria-hidden />
          )}
          <span className="min-w-0 break-words">
            {testResult.message}
            {testResult.ok && typeof testResult.fileCount === 'number'
              ? `（远端已有 ${testResult.fileCount} 个文件）`
              : ''}
          </span>
        </p>
      ) : null}

      {syncMessage ? (
        <p
          role="status"
          className="flex items-start gap-1 rounded-lg border border-zinc-800 bg-zinc-900/60 px-2 py-1.5 text-[11px] leading-relaxed text-zinc-300"
        >
          <Cloud className="mt-0.5 size-3 shrink-0 text-sky-400" aria-hidden />
          <span className="min-w-0 break-words">{syncMessage}</span>
        </p>
      ) : null}

      {serviceReady === false ? (
        <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-2 py-1.5 text-[10.5px] leading-relaxed text-amber-200">
          云同步服务尚未就绪：连接测试与云端浏览会在模块可用后自动生效，其余设置项照常保存。
        </p>
      ) : null}

      {/* 云端文件列表 */}
      {browseError ? (
        <p className="flex items-start gap-1 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2 py-1.5 text-[11px] leading-relaxed text-rose-200">
          <XCircle className="mt-0.5 size-3 shrink-0" aria-hidden />
          <span className="min-w-0 break-words">{browseError}</span>
        </p>
      ) : null}

      {remoteFiles ? (
        <div className="rounded-lg border border-zinc-800 bg-zinc-900/40">
          <div className="flex items-center justify-between gap-2 border-b border-zinc-800 px-2 py-1.5">
            <span className="text-[11px] font-medium text-zinc-300">
              云端文件 <span className="tabular-nums text-zinc-500">{remoteFiles.length}</span> 项
            </span>
            <span className="text-[10px] text-zinc-600">{pdfFiles.length} 个 PDF 可下载</span>
          </div>

          {remoteFiles.length === 0 ? (
            <p className="px-2 py-2 text-[11px] text-zinc-500">远端目录为空。</p>
          ) : (
            <ul className="max-h-56 divide-y divide-zinc-800/70 overflow-y-auto overscroll-contain">
              {remoteFiles.map((entry) => {
                const isPdf = !entry.isDir && entry.name.toLowerCase().endsWith('.pdf');
                const downloading = downloadingName === entry.name;
                return (
                  <li key={`${entry.path}:${entry.name}`} className="flex items-center gap-2 px-2 py-1.5">
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[11.5px] text-zinc-200">
                        {entry.name}
                        {entry.isDir ? (
                          <span className="ml-1 text-[10px] text-zinc-500">（目录）</span>
                        ) : null}
                      </span>
                      <span className="block truncate text-[10px] tabular-nums text-zinc-600">
                        {formatBytes(entry.size)}
                        {entry.modifiedAt ? ` · ${entry.modifiedAt}` : ''}
                      </span>
                    </span>

                    {isPdf && onDownloadRemotePdf ? (
                      <button
                        type="button"
                        onClick={() => void handleDownload(entry.name)}
                        disabled={downloading}
                        title={`下载 ${entry.name} 到本地书库`}
                        className="inline-flex min-h-7 shrink-0 items-center gap-1 rounded-lg border border-zinc-700 px-2 text-[10.5px] font-medium text-zinc-300 transition-colors hover:border-sky-500/50 hover:text-sky-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500/60 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {downloading ? (
                          <Loader2 className="size-3 animate-spin" aria-hidden />
                        ) : (
                          <Download className="size-3" aria-hidden />
                        )}
                        下载
                      </button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      ) : null}

      {/* 本地整库备份 */}
      <div className="space-y-1.5 border-t border-zinc-800/80 pt-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <Database className="size-3.5 shrink-0 text-zinc-400" aria-hidden />
          <span className="text-[11px] font-medium text-zinc-300">本地整库备份</span>
          <span className="text-[10px] text-zinc-600">
            不依赖网络，导出 / 还原全部标注、术语、书签、生词与进度
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <ActionButton
            onClick={onExportFullBackup}
            tone="neutral"
            title="把整库导出为一个 .json 文件"
          >
            <FileJson className="size-3.5" aria-hidden />
            导出整库备份 (.json)
          </ActionButton>

          <ActionButton
            onClick={handleImportClick}
            tone="neutral"
            title="从 .json 备份还原整库（会覆盖本地同 id 数据）"
          >
            <Upload className="size-3.5" aria-hidden />
            导入整库恢复
          </ActionButton>

          <input
            ref={importInputRef}
            type="file"
            accept=".json"
            onChange={(event) => void handleImportFile(event)}
            className="hidden"
            aria-label="选择整库备份 JSON 文件"
          />
        </div>

        {backupNotice ? (
          <p className="flex items-start gap-1 text-[10.5px] leading-relaxed text-emerald-300/90">
            <CheckCircle2 className="mt-0.5 size-3 shrink-0" aria-hidden />
            <span className="min-w-0 break-words">{backupNotice}</span>
          </p>
        ) : null}

        {backupError ? (
          <p className="flex items-start gap-1 text-[10.5px] leading-relaxed text-rose-300">
            <XCircle className="mt-0.5 size-3 shrink-0" aria-hidden />
            <span className="min-w-0 break-words">{backupError}</span>
          </p>
        ) : null}
      </div>
    </section>
  );
}

export default SyncSettingsSection;
