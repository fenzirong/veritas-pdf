/**
 * VeritasPDF Platform Bridge
 *
 * One API surface for the two hosts the app runs on:
 *   - `web`   : plain browser (Vite dev server / static hosting)
 *   - `tauri` : Windows WebView2 desktop build, or Android WebView mobile build
 *
 * Everything here is defensive by design: the same bundle must boot in a browser
 * tab (no `window.__TAURI_INTERNALS__`), inside WebView2, and inside Android's
 * System WebView. No module-level side effects, no hard dependency on
 * `@tauri-apps/api` — it is imported lazily so the web build stays unaffected.
 */

export type PlatformRuntime = 'tauri' | 'web';

export interface PlatformInfoSnapshot {
  /** `windows` | `android` | `macos` | `linux` | `ios` | `unknown` */
  os: string;
  /** `x86_64` | `aarch64` | `arm` | `unknown` */
  arch: string;
  /** True on Android/iOS builds or narrow coarse-pointer browsers. */
  isMobile: boolean;
  /** Where this code is actually executing. */
  runtime: PlatformRuntime;
}

/** Raw shape returned by the Rust `get_platform_info` command. */
interface RawPlatformInfo {
  os?: string;
  arch?: string;
  isMobile?: boolean;
  is_mobile?: boolean;
  appVersion?: string;
  app_version?: string;
}

/** Payload accepted by the Rust `proxy_translate_request` command. */
export interface NativeProxyRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  /** Raw text body; ignored when `jsonBody` is present. */
  body?: string;
  /** Structured body, serialized by serde on the Rust side. */
  jsonBody?: unknown;
  /** Request budget in ms; the Rust side clamps it to 1_000..300_000. */
  timeoutMs?: number;
  /** Hint only: bodies always come back as text. */
  responseType?: 'json' | 'text';
}

export interface NativeProxyResponse {
  status: number;
  body: string;
}

const MOBILE_BREAKPOINT_PX = 820;

/**
 * True when running inside a Tauri WebView (desktop or Android).
 *
 * Tauri v2 injects `__TAURI_INTERNALS__` into every window it owns and serves
 * the app from the `tauri://` protocol (desktop) or `http(s)://tauri.localhost`
 * (mobile/production). Checking all three keeps detection working during the
 * `tauri dev` hand-off, when the page is still served over `http://localhost`.
 */
export function isTauriRuntime(): boolean {
  if (typeof window === 'undefined') return false;

  const scope = window as unknown as Record<string, unknown>;
  if ('__TAURI_INTERNALS__' in scope) return true;
  if ('__TAURI__' in scope || '__TAURI_IPC__' in scope) return true;

  const { protocol, hostname } = window.location;
  return protocol === 'tauri:' || hostname === 'tauri.localhost';
}

/**
 * True when the UI should collapse into the single-column mobile reader shell.
 *
 * Combines three independent signals so it also behaves under SSR/jsdom and on
 * desktop windows that are merely resized narrow (Windows tablet mode).
 */
export function isMobileViewport(): boolean {
  if (typeof window === 'undefined') return false;

  const userAgent = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  if (/Android|iPhone|iPad|iPod|Windows Phone/i.test(userAgent)) return true;

  const hasMatchMedia = typeof window.matchMedia === 'function';
  const coarsePointer = hasMatchMedia
    ? window.matchMedia('(pointer: coarse)').matches
    : false;
  const narrow = typeof window.innerWidth === 'number'
    ? window.innerWidth <= MOBILE_BREAKPOINT_PX
    : false;

  return coarsePointer && narrow;
}

/** Best-effort OS guess for the plain-browser fallback path. */
function detectBrowserOs(): string {
  if (typeof navigator === 'undefined') return 'unknown';

  const userAgent = navigator.userAgent;
  if (/Android/i.test(userAgent)) return 'android';
  if (/iPhone|iPad|iPod/i.test(userAgent)) return 'ios';
  if (/Windows/i.test(userAgent)) return 'windows';
  if (/Mac OS X|Macintosh/i.test(userAgent)) return 'macos';
  if (/CrOS/i.test(userAgent)) return 'chromeos';
  if (/Linux/i.test(userAgent)) return 'linux';
  return 'unknown';
}

function withWebFallback(): PlatformInfoSnapshot {
  return {
    os: detectBrowserOs(),
    arch: 'unknown',
    isMobile: isMobileViewport(),
    runtime: 'web',
  };
}

/**
 * Resolve the runtime description.
 *
 * Inside Tauri this asks Rust (`std::env::consts`), which is the only source
 * that knows the real CPU arch on Android (`aarch64` vs `armv7`) and the true
 * build target rather than a spoofable user agent string. In a browser it
 * degrades to user-agent sniffing and reports `runtime: 'web'`.
 */
export async function getPlatformInfo(): Promise<PlatformInfoSnapshot> {
  if (!isTauriRuntime()) return withWebFallback();

  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const raw = await invoke<RawPlatformInfo>('get_platform_info');

    return {
      os: raw?.os ?? 'unknown',
      arch: raw?.arch ?? 'unknown',
      isMobile: Boolean(raw?.isMobile ?? raw?.is_mobile ?? isMobileViewport()),
      runtime: 'tauri',
    };
  } catch {
    // Command missing / IPC blocked: stay honest that we are native but blind.
    return { ...withWebFallback(), runtime: 'tauri' };
  }
}

/**
 * Route one translation provider call through the Rust HTTP client.
 *
 * WebView2 and the Android System WebView both enforce CORS on `fetch()`, which
 * breaks DeepSeek / OpenAI / DeepL / Ollama from the renderer. Rust has no such
 * restriction, so this is the transport used whenever `isTauriRuntime()` is true.
 * Non-2xx responses resolve normally — the caller decides how to report them.
 */
export async function callNativeProxy(
  request: NativeProxyRequest,
): Promise<NativeProxyResponse> {
  const { invoke } = await import('@tauri-apps/api/core');
  const response = await invoke<NativeProxyResponse>('proxy_translate_request', {
    request: {
      url: request.url,
      method: request.method ?? (request.body || request.jsonBody ? 'POST' : 'GET'),
      headers: request.headers ?? {},
      body: request.body ?? null,
      jsonBody: request.jsonBody ?? null,
      timeoutMs: request.timeoutMs ?? null,
      responseType: request.responseType ?? 'text',
    },
  });

  return { status: response?.status ?? 0, body: response?.body ?? '' };
}

/**
 * Save a string as a local file (translation export, glossary backup, QA report).
 *
 * Uses an object-URL download, which works on desktop browsers, WebView2 and
 * Android System WebView without any filesystem plugin permission.
 */
export function downloadTextFile(
  filename: string,
  content: string,
  mimeType: string = 'text/plain;charset=utf-8',
): void {
  if (typeof document === 'undefined') return;

  const blob = new Blob([content], { type: mimeType });
  const objectUrl = URL.createObjectURL(blob);

  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = filename;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';

  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);

  // Give the WebView a tick to start the download before releasing the blob.
  if (typeof window.setTimeout === 'function') {
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1_000);
  } else {
    URL.revokeObjectURL(objectUrl);
  }
}
