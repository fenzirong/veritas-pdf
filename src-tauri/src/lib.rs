//! VeritasPDF — Tauri v2 backend.
//!
//! One Rust crate serves two very different WebView hosts:
//!   * Windows  -> WebView2, driven by `src/main.rs` (desktop binary, `rlib` link).
//!   * Android  -> Android System WebView, driven by the generated mobile entry
//!                 point (`staticlib` / `cdylib` consumed through JNI).
//!
//! The only job the native layer has here is to be a transport: a small,
//! dependency-light HTTP proxy plus runtime introspection. All PDF rendering,
//! annotation geometry, glossary masking and QA scoring live in the frontend,
//! so both platforms share one implementation of the product logic.

// Sync transport (WebDAV over rustls + hand-rolled RFC-959 FTP) lives in its
// own module so its `#[tauri::command]` wrappers never redefine a macro that
// already exists at the crate root (that is the E0255 trap documented below).
mod sync;

use std::collections::HashMap;
use std::time::Duration;

use reqwest::header::{HeaderMap, HeaderName, HeaderValue, CONTENT_TYPE};
use reqwest::{Client, Method};
use serde::{Deserialize, Serialize};

/// Default / clamped request budget for a proxied translation call.
const DEFAULT_TIMEOUT_MS: u64 = 60_000;
const MIN_TIMEOUT_MS: u64 = 1_000;
const MAX_TIMEOUT_MS: u64 = 300_000;

/// Headers we never forward verbatim: they describe the *old* hop, not the new one.
const HOP_BY_HOP_HEADERS: [&str; 5] = [
    "host",
    "content-length",
    "connection",
    "transfer-encoding",
    "accept-encoding",
];

// ---------------------------------------------------------------------------
// IPC payload contracts
// ---------------------------------------------------------------------------

/// A translation provider call, expressed as data instead of browser `fetch()`.
///
/// `serde(rename_all = "camelCase")` matches the TypeScript call sites
/// (`{ url, method, headers, body, jsonBody, timeoutMs, responseType }`).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyHttpRequest {
    /// Absolute http/https endpoint. Anything else is rejected before dialing.
    pub url: String,
    /// Optional verb; inferred as POST when a body is present, GET otherwise.
    #[serde(default)]
    pub method: Option<String>,
    /// Provider credentials (`Authorization`, `x-api-key`, `api-key`, ...).
    #[serde(default)]
    pub headers: HashMap<String, String>,
    /// Raw text body (form-encoded, plain-text prompts).
    #[serde(default)]
    pub body: Option<String>,
    /// Structured JSON body — serialized by serde so no string escaping is needed.
    #[serde(default)]
    pub json_body: Option<serde_json::Value>,
    /// Per-request budget in milliseconds (clamped to 1s..300s).
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    /// Kept for frontend parity: `"json" | "text"`. Bodies are always returned
    /// as text so the caller can decide how to parse them.
    #[serde(default)]
    pub response_type: Option<String>,
}

/// Provider reply. Non-2xx answers are *not* errors here: translate flows need
/// the upstream status code and error JSON to render an actionable message.
#[derive(Debug, Clone, Serialize)]
pub struct ProxyHttpResponse {
    pub status: u16,
    pub body: String,
}

/// Runtime description used by the UI to pick a layout / feature set.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformInfo {
    /// `std::env::consts::OS`: windows | android | linux | macos | ios.
    pub os: String,
    /// `std::env::consts::ARCH`: x86_64 | aarch64 | arm ...
    pub arch: String,
    /// True on android/ios builds; used to switch to the mobile reader shell.
    pub is_mobile: bool,
    /// Crate version, kept in lockstep with `tauri.conf.json`.
    pub app_version: String,
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/// Resolve the HTTP verb, defaulting to POST when a payload exists.
fn resolve_method(raw: Option<&str>, has_body: bool) -> Method {
    let fallback = if has_body { "POST" } else { "GET" };
    let normalized = raw
        .map(|m| m.trim().to_ascii_uppercase())
        .filter(|m| !m.is_empty())
        .unwrap_or_else(|| fallback.to_string());

    Method::from_bytes(normalized.as_bytes()).unwrap_or(Method::POST)
}

/// Copy caller-supplied headers, dropping hop-by-hop ones and anything invalid.
fn build_headers(source: &HashMap<String, String>, has_json_body: bool) -> HeaderMap {
    let mut headers = HeaderMap::new();

    for (key, value) in source {
        let name_lower = key.trim().to_ascii_lowercase();
        if name_lower.is_empty() || HOP_BY_HOP_HEADERS.contains(&name_lower.as_str()) {
            continue;
        }

        let (Ok(name), Ok(value)) = (
            HeaderName::from_bytes(name_lower.as_bytes()),
            HeaderValue::from_bytes(value.trim().as_bytes()),
        ) else {
            // A malformed header must not abort the whole translation request.
            continue;
        };

        headers.insert(name, value);
    }

    if has_json_body && !headers.contains_key(CONTENT_TYPE) {
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    }

    headers
}

/// Turn reqwest's layered error into a message the UI can show as-is.
fn describe_error(err: reqwest::Error) -> String {
    if err.is_timeout() {
        format!("代理请求超时 / proxy request timed out: {err}")
    } else if err.is_connect() {
        format!("无法连接到翻译服务 / connection failed: {err}")
    } else if err.is_body() || err.is_decode() {
        format!("响应体解析失败 / response body error: {err}")
    } else if err.is_request() {
        format!("请求构造失败 / request error: {err}")
    } else {
        format!("网络错误 / network error: {err}")
    }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/// Native HTTP transport for translation providers.
///
/// Why this exists: WebView2 (Windows) and the Android System WebView both apply
/// CORS and mixed-content rules to `fetch()`, so a renderer-side call to
/// DeepSeek / OpenAI / DeepL / Ollama is blocked before it leaves the device.
/// Rust has no such restriction, so one command keeps every provider usable on
/// both platforms while keeping API keys out of page-level network logs.
// NOTE: deliberately *not* `pub`. `#[tauri::command]` adds `#[macro_export]` to
// the wrapper macro it generates for `pub` fns; because these commands live in
// `lib.rs` (the crate root) that export would collide with the macro_rules it
// defines right there (E0255: `__cmd__…` defined multiple times). Private
// functions are still registered by `generate_handler!` in `run()` below, which
// is the same shape the official Tauri v2 app template uses.
#[tauri::command]
async fn proxy_translate_request(
    request: ProxyHttpRequest,
) -> Result<ProxyHttpResponse, String> {
    let url = request.url.trim().to_string();
    if url.is_empty() {
        return Err("url 不能为空 / url must not be empty".to_string());
    }
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err(format!(
            "仅支持 http/https 端点 / only http(s) endpoints may be proxied: {url}"
        ));
    }

    let has_json_body = request.json_body.is_some();
    let has_body = has_json_body || request.body.is_some();

    let timeout_ms = request
        .timeout_ms
        .unwrap_or(DEFAULT_TIMEOUT_MS)
        .clamp(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);

    let client = Client::builder()
        .timeout(Duration::from_millis(timeout_ms))
        .build()
        .map_err(|e| format!("无法初始化 HTTP 客户端 / failed to init http client: {e}"))?;

    let method = resolve_method(request.method.as_deref(), has_body);
    let headers = build_headers(&request.headers, has_json_body);

    let mut builder = client.request(method, &url).headers(headers);

    if let Some(json) = request.json_body.as_ref() {
        builder = builder.json(json);
    } else if let Some(text) = request.body.as_ref() {
        builder = builder.body(text.clone());
    }

    let response = builder.send().await.map_err(describe_error)?;
    let status = response.status().as_u16();
    let body = response.text().await.map_err(describe_error)?;

    Ok(ProxyHttpResponse { status, body })
}

/// Describe the current runtime (OS, CPU arch, mobile flag, app version).
#[tauri::command]
fn get_platform_info() -> PlatformInfo {
    PlatformInfo {
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        is_mobile: cfg!(any(target_os = "android", target_os = "ios")),
        app_version: env!("CARGO_PKG_VERSION").to_string(),
    }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/// Boot the app.
///
/// `mobile_entry_point` expands to the JNI (`Java_..._start`) / Objective-C
/// symbol that the Android (and iOS) host process calls into, so the exact same
/// function body drives both the desktop binary and the mobile shared library.
/// On Android this must live in the `cdylib`/`staticlib` target — hence the
/// `crate-type` trio in `Cargo.toml`.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            proxy_translate_request,
            get_platform_info,
            sync::webdav_request,
            sync::ftp_sync_action
        ])
        .run(tauri::generate_context!())
        .expect("error while running VeritasPDF / VeritasPDF 启动失败");
}
