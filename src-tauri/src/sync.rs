//! Cross-platform (Windows + Android) WebDAV and FTP sync transport.
//!
//! Design constraints, most important first:
//!
//! 1. **No C / OpenSSL, ever.** WebDAV rides on `reqwest`'s `rustls-tls`
//!    backend; FTP is a hand-rolled RFC-959 client over `std::net::TcpStream`.
//!    Nothing here needs a native build step, so the Android NDK
//!    cross-compilation stays completely clean (no perl/cmake/`libssl`).
//! 2. **No extra crates.** Base64 (RFC 4648) is implemented inline because both
//!    `Authorization: Basic` and FTP binary transfer need it, and pulling in the
//!    `base64` crate would just add another dependency edge for ~80 lines.
//! 3. **Never block the async runtime.** The FTP client is inherently blocking
//!    (blocking reads with timeouts), so it runs inside
//!    `tauri::async_runtime::spawn_blocking` while the command itself stays
//!    `async`. WebDAV uses the async `reqwest` client directly.
//!
//! The command functions are `pub` here on purpose: they live in a *submodule*,
//! so `#[tauri::command]`'s generated `__cmd__*` macro export lands at the crate
//! root without colliding with the ones declared in `lib.rs` (that E0255 hazard
//! only exists for commands declared directly at the crate root).

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpStream, ToSocketAddrs};
use std::time::Duration;

use reqwest::header::{HeaderMap, HeaderName, HeaderValue, AUTHORIZATION};
use reqwest::{Client, Method};
use serde::{Deserialize, Serialize};

// ---------------------------------------------------------------------------
// Tuning constants
// ---------------------------------------------------------------------------

/// Default network budget for one sync exchange.
const SYNC_DEFAULT_TIMEOUT_MS: u64 = 60_000;
const SYNC_MIN_TIMEOUT_MS: u64 = 1_000;
const SYNC_MAX_TIMEOUT_MS: u64 = 300_000;

/// Upper bound on control lines consumed for a single (multi-line) FTP reply.
/// Guards against a hostile or broken server streaming digits forever.
const FTP_MAX_REPLY_LINES: usize = 200;

/// Headers we never forward verbatim: they describe the old hop, and reqwest
/// recomputes them for the new one.
const HOP_BY_HOP_HEADERS: [&str; 4] = ["host", "content-length", "connection", "transfer-encoding"];

/// Clamp a caller-supplied budget into the range the sync layer supports.
fn clamp_timeout(requested: Option<u64>) -> Duration {
    Duration::from_millis(
        requested
            .unwrap_or(SYNC_DEFAULT_TIMEOUT_MS)
            .clamp(SYNC_MIN_TIMEOUT_MS, SYNC_MAX_TIMEOUT_MS),
    )
}

// ---------------------------------------------------------------------------
// Base64 (RFC 4648 §4) — pure Rust, no dependencies
// ---------------------------------------------------------------------------

/// Standard base64 alphabet; index == 6-bit value.
const B64_ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Encode bytes as padded standard base64.
pub fn b64_encode(input: &[u8]) -> String {
    let mut out = String::with_capacity((input.len() + 2) / 3 * 4);

    for chunk in input.chunks(3) {
        let b0 = chunk[0];
        let b1 = *chunk.get(1).unwrap_or(&0);
        let b2 = *chunk.get(2).unwrap_or(&0);

        out.push(B64_ALPHABET[(b0 >> 2) as usize] as char);
        out.push(B64_ALPHABET[(((b0 & 0b0000_0011) << 4) | (b1 >> 4)) as usize] as char);

        if chunk.len() > 1 {
            out.push(B64_ALPHABET[(((b1 & 0b0000_1111) << 2) | (b2 >> 6)) as usize] as char);
        } else {
            out.push('=');
        }

        if chunk.len() > 2 {
            out.push(B64_ALPHABET[(b2 & 0b0011_1111) as usize] as char);
        } else {
            out.push('=');
        }
    }

    out
}

/// Decode standard base64. Whitespace (as produced by line-wrapped encoders) is
/// ignored; padding is optional; any other foreign byte is a hard error so a
/// truncated/garbled payload can never silently become wrong file bytes.
pub fn b64_decode(input: &str) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(input.len() / 4 * 3);
    let mut accumulator: u32 = 0;
    let mut bits: u32 = 0;
    let mut padding = 0usize;
    let mut padding_started = false;

    for (index, byte) in input.bytes().enumerate() {
        let value: u32 = match byte {
            b'A'..=b'Z' => (byte - b'A') as u32,
            b'a'..=b'z' => (byte - b'a') as u32 + 26,
            b'0'..=b'9' => (byte - b'0') as u32 + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' => {
                padding += 1;
                if padding > 2 {
                    return Err(format!(
                        "base64 填充过多 / too much base64 padding at byte {index}"
                    ));
                }
                padding_started = true;
                continue;
            }
            b' ' | b'\t' | b'\r' | b'\n' => continue,
            _ => {
                return Err(format!(
                    "非法的 base64 字符 / invalid base64 character at byte {index}"
                ))
            }
        };

        if padding_started {
            return Err(format!(
                "base64 填充后仍有数据 / base64 data after padding at byte {index}"
            ));
        }

        accumulator = (accumulator << 6) | value;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((accumulator >> bits) & 0xFF) as u8);
        }
    }

    Ok(out)
}

// ---------------------------------------------------------------------------
// IPC payload contracts — WebDAV
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavRequest {
    /// Absolute http(s) URL of the collection/member.
    pub url: String,
    /// `GET` | `PUT` | `MKCOL` | `PROPFIND` | `DELETE` | `HEAD` | `OPTIONS`.
    pub method: String,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub headers: Option<HashMap<String, String>>,
    /// UTF-8 request body.
    #[serde(default)]
    pub body: Option<String>,
    /// Binary request body (takes precedence over `body` when non-empty).
    #[serde(default)]
    pub body_base64: Option<String>,
    /// Return the reply bytes as base64 instead of forcing them through UTF-8.
    #[serde(default)]
    pub response_base64: Option<bool>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavResponse {
    pub status: u16,
    /// Lossy-UTF-8 view of the reply — always populated so callers can log/parse
    /// XML without special-casing binary replies.
    pub body: String,
    /// Exact reply bytes, base64 encoded, only when `responseBase64` was true.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body_base64: Option<String>,
}

// ---------------------------------------------------------------------------
// IPC payload contracts — FTP
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FtpActionRequest {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub password: String,
    /// `test` | `ensure_dir` | `list` | `upload` | `download`.
    pub action: String,
    #[serde(default)]
    pub remote_path: Option<String>,
    #[serde(default)]
    pub content_text: Option<String>,
    #[serde(default)]
    pub content_base64: Option<String>,
    #[serde(default)]
    pub response_base64: Option<bool>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FtpActionResponse {
    pub ok: bool,
    pub message: String,
    pub files: Option<Vec<String>>,
    pub content_text: Option<String>,
    pub content_base64: Option<String>,
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/// Reject CR/LF in anything we splice into an FTP command line (command
/// injection guard: a newline would let a path become a second command).
fn reject_control_chars(value: &str, label: &str) -> Result<(), String> {
    if value.contains('\r') || value.contains('\n') {
        return Err(format!(
            "{label} 含有非法换行符 / {label} must not contain CR or LF"
        ));
    }
    Ok(())
}

/// Turn reqwest's layered error into a message the UI can show verbatim.
fn describe_http_error(err: reqwest::Error) -> String {
    if err.is_timeout() {
        format!("同步请求超时 / sync request timed out: {err}")
    } else if err.is_connect() {
        format!("无法连接到同步服务 / connection failed: {err}")
    } else if err.is_body() || err.is_decode() {
        format!("响应体解析失败 / response body error: {err}")
    } else if err.is_request() {
        format!("请求构造失败 / request error: {err}")
    } else {
        format!("网络错误 / network error: {err}")
    }
}

// ---------------------------------------------------------------------------
// WebDAV command
// ---------------------------------------------------------------------------

/// Perform one WebDAV/HTTP exchange (GET/PUT/MKCOL/PROPFIND/DELETE/HEAD/OPTIONS).
#[tauri::command]
pub async fn webdav_request(request: WebDavRequest) -> Result<WebDavResponse, String> {
    let url = request.url.trim().to_string();
    if url.is_empty() {
        return Err("url 不能为空 / url must not be empty".to_string());
    }
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err(format!(
            "仅支持 http/https 端点 / only http(s) endpoints are supported: {url}"
        ));
    }

    let method_raw = request.method.trim().to_ascii_uppercase();
    if method_raw.is_empty() {
        return Err("method 不能为空 / method must not be empty".to_string());
    }
    let method = Method::from_bytes(method_raw.as_bytes())
        .map_err(|e| format!("不支持的 HTTP 方法 / unsupported http method {method_raw}: {e}"))?;

    // Caller headers first, so an explicit header wins over our defaults.
    let mut headers = HeaderMap::new();
    for (key, value) in request.headers.iter().flatten() {
        let name_lower = key.trim().to_ascii_lowercase();
        if name_lower.is_empty() || HOP_BY_HOP_HEADERS.contains(&name_lower.as_str()) {
            continue;
        }
        let (Ok(name), Ok(value)) = (
            HeaderName::from_bytes(name_lower.as_bytes()),
            HeaderValue::from_bytes(value.trim().as_bytes()),
        ) else {
            // One malformed header must not abort the whole sync exchange.
            continue;
        };
        headers.insert(name, value);
    }

    if let Some(username) = request
        .username
        .as_deref()
        .map(str::trim)
        .filter(|user| !user.is_empty())
    {
        let password = request.password.as_deref().unwrap_or("");
        let token = b64_encode(format!("{username}:{password}").as_bytes());
        let value = HeaderValue::from_str(&format!("Basic {token}"))
            .map_err(|e| format!("无法构造 Basic 认证头 / failed to build basic auth: {e}"))?;
        headers.insert(AUTHORIZATION, value);
    }

    let payload: Option<Vec<u8>> = match request.body_base64.as_deref().map(str::trim) {
        Some(encoded) if !encoded.is_empty() => Some(b64_decode(encoded)?),
        _ => request.body.as_ref().map(|text| text.as_bytes().to_vec()),
    };

    let timeout = clamp_timeout(request.timeout_ms);
    let client = Client::builder()
        .timeout(timeout)
        .build()
        .map_err(|e| format!("无法初始化 HTTP 客户端 / failed to init http client: {e}"))?;

    let mut builder = client.request(method, &url).headers(headers);
    if let Some(bytes) = payload {
        builder = builder.body(bytes);
    }

    let wants_base64 = request.response_base64.unwrap_or(false);
    let response = builder.send().await.map_err(describe_http_error)?;
    let status = response.status().as_u16();
    let bytes = response.bytes().await.map_err(describe_http_error)?.to_vec();

    Ok(WebDavResponse {
        status,
        body: String::from_utf8_lossy(&bytes).to_string(),
        body_base64: wants_base64.then(|| b64_encode(&bytes)),
    })
}

// ---------------------------------------------------------------------------
// FTP command (RFC 959 passive mode)
// ---------------------------------------------------------------------------

/// Run one FTP action (`test` / `ensure_dir` / `list` / `upload` / `download`).
#[tauri::command]
pub async fn ftp_sync_action(request: FtpActionRequest) -> Result<FtpActionResponse, String> {
    let timeout = clamp_timeout(request.timeout_ms);

    // The FTP client is blocking by nature — keep it off the async runtime's
    // worker threads so concurrent Tauri IPC never stalls behind a slow server.
    tauri::async_runtime::spawn_blocking(move || run_ftp_session(request, timeout))
        .await
        .map_err(|e| format!("FTP 任务调度失败 / ftp task join error: {e}"))?
}

/// One FTP session: connect, log in, run exactly one action, always `QUIT`.
fn run_ftp_session(
    request: FtpActionRequest,
    timeout: Duration,
) -> Result<FtpActionResponse, String> {
    let host = request.host.trim().to_string();
    if host.is_empty() {
        return Err("host 不能为空 / host must not be empty".to_string());
    }
    if request.port == 0 {
        return Err("port 必须大于 0 / port must be greater than 0".to_string());
    }

    let action = request.action.trim().to_ascii_lowercase();
    let mut client = FtpClient::connect(&host, request.port, timeout)?;

    let outcome = (|| -> Result<FtpActionResponse, String> {
        client.login(&request.username, &request.password)?;
        match action.as_str() {
            "test" => client.action_test(),
            "ensure_dir" => client.action_ensure_dir(&request),
            "list" => client.action_list(&request),
            "upload" => client.action_upload(&request),
            "download" => client.action_download(&request),
            other => Err(format!(
                "未知的 FTP 动作 / unknown ftp action: {other} (支持 test/ensure_dir/list/upload/download)"
            )),
        }
    })();

    // Best-effort clean shutdown; never mask the real outcome.
    let _ = client.send_line("QUIT");
    let _ = client.read_reply();
    let _ = client.writer.shutdown(Shutdown::Both);

    outcome
}

/// A parsed (possibly multi-line) FTP reply.
struct FtpReply {
    code: u16,
    /// Full reply text, lines joined with `\n` — used for diagnostics and for
    /// `227 Entering Passive Mode (...)` address extraction.
    transcript: String,
}

struct FtpClient {
    reader: BufReader<TcpStream>,
    writer: TcpStream,
    timeout: Duration,
}

impl FtpClient {
    fn connect(host: &str, port: u16, timeout: Duration) -> Result<Self, String> {
        let target = format!("{host}:{port}");
        let addresses = target
            .to_socket_addrs()
            .map_err(|e| format!("无法解析 FTP 主机 / failed to resolve {target}: {e}"))?;

        let mut last_error: Option<String> = None;
        for address in addresses {
            match TcpStream::connect_timeout(&address, timeout) {
                Ok(stream) => {
                    stream
                        .set_read_timeout(Some(timeout))
                        .map_err(|e| format!("无法设置读超时 / failed to set read timeout: {e}"))?;
                    stream
                        .set_write_timeout(Some(timeout))
                        .map_err(|e| format!("无法设置写超时 / failed to set write timeout: {e}"))?;
                    let _ = stream.set_nodelay(true);
                    let writer = stream.try_clone().map_err(|e| {
                        format!("无法复制控制连接 / failed to clone control socket: {e}")
                    })?;
                    return Ok(Self {
                        reader: BufReader::new(stream),
                        writer,
                        timeout,
                    });
                }
                Err(e) => last_error = Some(format!("{address}: {e}")),
            }
        }

        Err(format!(
            "无法连接 FTP 服务器 / failed to connect to {target}: {}",
            last_error.unwrap_or_else(|| "no usable address".to_string())
        ))
    }

    fn send_line(&mut self, line: &str) -> Result<(), String> {
        self.writer
            .write_all(line.as_bytes())
            .and_then(|()| self.writer.write_all(b"\r\n"))
            .and_then(|()| self.writer.flush())
            .map_err(|e| format!("发送 FTP 命令失败 / failed to send ftp command: {e}"))
    }

    /// Read one complete reply, honouring RFC 959's `123-continuation` framing.
    fn read_reply(&mut self) -> Result<FtpReply, String> {
        let mut transcript = String::new();
        let mut pending: Option<u16> = None;

        for _ in 0..FTP_MAX_REPLY_LINES {
            let mut line = String::new();
            let read = self
                .reader
                .read_line(&mut line)
                .map_err(|e| format!("读取 FTP 响应失败 / failed to read ftp reply: {e}"))?;
            if read == 0 {
                return Err("FTP 服务器关闭了控制连接 / control connection closed by server".into());
            }

            let line = line.trim_end_matches(|c| c == '\r' || c == '\n');
            if !transcript.is_empty() {
                transcript.push('\n');
            }
            transcript.push_str(line);

            let bytes = line.as_bytes();
            if bytes.len() < 3 || !bytes[..3].iter().all(|b| b.is_ascii_digit()) {
                if pending.is_none() {
                    // A first line that is not a status line means the peer is
                    // not speaking FTP (proxy/HTML error page) — surface it.
                    return Err(format!(
                        "无法解析的 FTP 响应 / unparsable ftp reply: {line}"
                    ));
                }
                continue; // human-readable continuation line
            }

            let code: u16 = line[..3]
                .parse()
                .map_err(|_| format!("无法解析的 FTP 状态码 / bad ftp status code: {line}"))?;
            let rest = &bytes[3..];

            match pending {
                None if rest.first() == Some(&b'-') => pending = Some(code),
                None => return Ok(FtpReply { code, transcript }),
                Some(expected) => {
                    let terminated =
                        code == expected && (rest.is_empty() || rest.first() == Some(&b' '));
                    if terminated {
                        return Ok(FtpReply { code, transcript });
                    }
                }
            }
        }

        Err("FTP 响应行数超限 / ftp reply exceeded the line budget".into())
    }

    fn login(&mut self, username: &str, password: &str) -> Result<(), String> {
        let banner = self.read_reply()?;
        if banner.code != 220 {
            return Err(format!(
                "FTP 欢迎信息异常 / unexpected greeting: {}",
                banner.transcript.trim()
            ));
        }

        reject_control_chars(username, "username")?;
        self.send_line(&format!("USER {}", username.trim()))?;
        let reply = self.read_reply()?;
        match reply.code {
            230 => return Ok(()),
            331 => {}
            332 => {
                return Err(
                    "FTP 服务器要求 ACCT，暂不支持 / server requires ACCT, unsupported".into(),
                )
            }
            _ => {
                return Err(format!(
                    "FTP 登录失败 / login rejected: {}",
                    reply.transcript.trim()
                ))
            }
        }

        reject_control_chars(password, "password")?;
        self.send_line(&format!("PASS {password}"))?;
        let reply = self.read_reply()?;
        match reply.code {
            230 | 202 => Ok(()),
            332 => Err("FTP 服务器要求 ACCT，暂不支持 / server requires ACCT, unsupported".into()),
            _ => Err(format!(
                "FTP 登录失败 / login rejected: {}",
                reply.transcript.trim()
            )),
        }
    }

    fn expect_ok(&mut self, what: &str) -> Result<(), String> {
        let reply = self.read_reply()?;
        if (200..300).contains(&reply.code) {
            Ok(())
        } else {
            Err(format!(
                "{what} 失败 / {what} failed: {}",
                reply.transcript.trim()
            ))
        }
    }

    fn expect_preliminary(&mut self, what: &str) -> Result<(), String> {
        let reply = self.read_reply()?;
        if (100..200).contains(&reply.code) {
            Ok(())
        } else {
            Err(format!(
                "{what} 被拒绝 / {what} rejected: {}",
                reply.transcript.trim()
            ))
        }
    }

    /// `PASV` → parse `(h1,h2,h3,h4,p1,p2)` → connect the data socket.
    fn enter_passive_mode(&mut self) -> Result<TcpStream, String> {
        self.send_line("PASV")?;
        let reply = self.read_reply()?;
        if reply.code != 227 {
            return Err(format!(
                "FTP 被动模式被拒绝 / passive mode refused: {}",
                reply.transcript.trim()
            ));
        }

        let target = parse_pasv_addr(&reply.transcript)?;
        let advertised: SocketAddr = target
            .parse()
            .map_err(|_| format!("PASV 地址无效 / invalid pasv address: {target}"))?;

        // Servers behind NAT often advertise a private address; if dialling it
        // fails, retry the same port on the control connection's peer IP.
        let mut candidates = vec![advertised];
        if let Ok(peer) = self.writer.peer_addr() {
            if peer.ip() != advertised.ip() {
                candidates.push(SocketAddr::new(peer.ip(), advertised.port()));
            }
        }

        let mut last_error = String::new();
        for address in candidates {
            match TcpStream::connect_timeout(&address, self.timeout) {
                Ok(stream) => {
                    stream
                        .set_read_timeout(Some(self.timeout))
                        .map_err(|e| format!("无法设置数据连接读超时 / data read timeout: {e}"))?;
                    stream
                        .set_write_timeout(Some(self.timeout))
                        .map_err(|e| format!("无法设置数据连接写超时 / data write timeout: {e}"))?;
                    return Ok(stream);
                }
                Err(e) => last_error = format!("{address}: {e}"),
            }
        }

        Err(format!(
            "无法建立 FTP 数据连接 / failed to open data connection: {last_error}"
        ))
    }

    fn action_test(&mut self) -> Result<FtpActionResponse, String> {
        self.send_line("PWD")?;
        let reply = self.read_reply()?;
        if reply.code != 257 {
            return Err(format!(
                "FTP PWD 失败 / pwd failed: {}",
                reply.transcript.trim()
            ));
        }

        Ok(FtpActionResponse {
            ok: true,
            message: reply.transcript.trim().to_string(),
            files: None,
            content_text: None,
            content_base64: None,
        })
    }

    fn action_ensure_dir(
        &mut self,
        request: &FtpActionRequest,
    ) -> Result<FtpActionResponse, String> {
        let raw = request.remote_path.as_deref().unwrap_or("").trim();
        let absolute = raw.starts_with('/');
        let segments: Vec<&str> = raw.split('/').filter(|segment| !segment.is_empty()).collect();
        if segments.is_empty() {
            return Err("ensure_dir 需要 remote_path / remote_path is required".into());
        }

        let total = segments.len();
        let mut created: Vec<String> = Vec::new();
        let mut current = String::new();

        for segment in segments {
            reject_control_chars(segment, "remote_path")?;
            if current.is_empty() {
                current = if absolute {
                    format!("/{segment}")
                } else {
                    segment.to_string()
                };
            } else {
                current.push('/');
                current.push_str(segment);
            }

            self.send_line(&format!("MKD {current}"))?;
            let reply = self.read_reply()?;
            match reply.code {
                // 257 = "pathname created".
                257 => created.push(current.clone()),
                // 550/521 = "already exists" (or cannot create); treated as ok
                // because ensure_dir is idempotent by contract.
                550 | 521 => {}
                _ => {
                    return Err(format!(
                        "FTP MKD 失败 / mkdir failed for {current}: {}",
                        reply.transcript.trim()
                    ))
                }
            }
        }

        Ok(FtpActionResponse {
            ok: true,
            message: format!(
                "已确认 {total} 层目录，其中新建 {created_count} 层 / verified {total} levels, created {created_count}",
                created_count = created.len()
            ),
            files: None,
            content_text: None,
            content_base64: None,
        })
    }

    fn action_list(&mut self, request: &FtpActionRequest) -> Result<FtpActionResponse, String> {
        if let Some(path) = request
            .remote_path
            .as_deref()
            .map(str::trim)
            .filter(|path| !path.is_empty())
        {
            reject_control_chars(path, "remote_path")?;
            self.send_line(&format!("CWD {path}"))?;
            let reply = self.read_reply()?;
            if reply.code != 250 && reply.code != 200 {
                return Err(format!(
                    "FTP CWD 失败 / cwd failed: {}",
                    reply.transcript.trim()
                ));
            }
        }

        let mut data = self.enter_passive_mode()?;
        self.send_line("NLST")?;
        self.expect_preliminary("NLST")?;

        let mut raw = Vec::new();
        data.read_to_end(&mut raw)
            .map_err(|e| format!("读取目录列表失败 / failed to read listing: {e}"))?;
        drop(data); // close the data socket so the server can finish the reply
        expect_final_transfer(self, "NLST")?;

        let files: Vec<String> = String::from_utf8_lossy(&raw)
            .lines()
            .map(|line| line.trim().to_string())
            .filter(|line| !line.is_empty())
            .collect();
        let count = files.len();

        Ok(FtpActionResponse {
            ok: true,
            message: format!("列出 {count} 个条目 / listed {count} entries"),
            files: Some(files),
            content_text: None,
            content_base64: None,
        })
    }

    fn action_upload(&mut self, request: &FtpActionRequest) -> Result<FtpActionResponse, String> {
        let path = request
            .remote_path
            .as_deref()
            .map(str::trim)
            .filter(|path| !path.is_empty())
            .ok_or_else(|| "upload 需要 remote_path / remote_path is required".to_string())?;
        reject_control_chars(path, "remote_path")?;

        let payload: Vec<u8> = match request.content_base64.as_deref().map(str::trim) {
            Some(encoded) if !encoded.is_empty() => b64_decode(encoded)?,
            _ => request
                .content_text
                .as_ref()
                .map(|text| text.as_bytes().to_vec())
                .unwrap_or_default(),
        };
        let size = payload.len();

        self.send_line("TYPE I")?;
        self.expect_ok("TYPE I")?;

        let mut data = self.enter_passive_mode()?;
        self.send_line(&format!("STOR {path}"))?;
        self.expect_preliminary("STOR")?;

        data.write_all(&payload)
            .map_err(|e| format!("上传数据失败 / failed to write upload payload: {e}"))?;
        let _ = data.flush();
        let _ = data.shutdown(Shutdown::Write);
        drop(data);
        expect_final_transfer(self, "STOR")?;

        Ok(FtpActionResponse {
            ok: true,
            message: format!("已上传 {size} 字节到 {path} / uploaded {size} bytes to {path}"),
            files: None,
            content_text: None,
            content_base64: None,
        })
    }

    fn action_download(&mut self, request: &FtpActionRequest) -> Result<FtpActionResponse, String> {
        let path = request
            .remote_path
            .as_deref()
            .map(str::trim)
            .filter(|path| !path.is_empty())
            .ok_or_else(|| "download 需要 remote_path / remote_path is required".to_string())?;
        reject_control_chars(path, "remote_path")?;

        self.send_line("TYPE I")?;
        self.expect_ok("TYPE I")?;

        let mut data = self.enter_passive_mode()?;
        self.send_line(&format!("RETR {path}"))?;
        self.expect_preliminary("RETR")?;

        let mut raw = Vec::new();
        data.read_to_end(&mut raw)
            .map_err(|e| format!("下载数据失败 / failed to read download payload: {e}"))?;
        drop(data);
        expect_final_transfer(self, "RETR")?;

        let size = raw.len();
        let (content_text, content_base64) = if request.response_base64.unwrap_or(false) {
            (None, Some(b64_encode(&raw)))
        } else {
            let text = String::from_utf8(raw).map_err(|_| {
                "下载内容不是合法 UTF-8，请将 responseBase64 设为 true / payload is not valid UTF-8, set responseBase64"
                    .to_string()
            })?;
            (Some(text), None)
        };

        Ok(FtpActionResponse {
            ok: true,
            message: format!("已下载 {size} 字节自 {path} / downloaded {size} bytes from {path}"),
            files: None,
            content_text,
            content_base64,
        })
    }
}

/// Transfer commands finish with 226 (or 250 on some servers).
fn expect_final_transfer(client: &mut FtpClient, what: &str) -> Result<(), String> {
    let reply = client.read_reply()?;
    if reply.code == 226 || reply.code == 250 {
        Ok(())
    } else {
        Err(format!(
            "{what} 未正常结束 / transfer for {what} failed: {}",
            reply.transcript.trim()
        ))
    }
}

/// Extract `h1.h2.h3.h4:port` from a `227` reply.
///
/// `"227 Entering Passive Mode (192,168,1,5,195,80)."` → `"192.168.1.5:50000"`
fn parse_pasv_addr(reply: &str) -> Result<String, String> {
    let open = reply
        .find('(')
        .ok_or_else(|| format!("PASV 响应缺少地址 / missing pasv address: {reply}"))?;
    let close = reply[open + 1..]
        .find(')')
        .map(|offset| open + 1 + offset)
        .ok_or_else(|| format!("PASV 响应括号未闭合 / unterminated pasv address: {reply}"))?;

    let inner = &reply[open + 1..close];
    let mut octets = [0u32; 6];
    let mut seen = 0usize;
    for part in inner.split(',') {
        if seen == octets.len() {
            return Err(format!("PASV 响应字段过多 / too many pasv fields: {inner}"));
        }
        octets[seen] = part
            .trim()
            .parse::<u32>()
            .map_err(|_| format!("PASV 响应包含非数字字段 / non-numeric pasv field: {part}"))?;
        seen += 1;
    }
    if seen != octets.len() {
        return Err(format!("PASV 响应字段不足 / incomplete pasv address: {inner}"));
    }
    if octets.iter().any(|value| *value > 255) {
        return Err(format!("PASV 响应越界 / pasv octet out of range: {inner}"));
    }

    let port = octets[4] * 256 + octets[5];
    Ok(format!(
        "{}.{}.{}.{}:{}",
        octets[0], octets[1], octets[2], octets[3], port
    ))
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_known_vectors() {
        assert_eq!(b64_encode(b""), "");
        assert_eq!(b64_encode(b"f"), "Zg==");
        assert_eq!(b64_encode(b"fo"), "Zm8=");
        assert_eq!(b64_encode(b"foo"), "Zm9v");
        assert_eq!(b64_encode(b"foob"), "Zm9vYg==");
        assert_eq!(b64_encode(b"fooba"), "Zm9vYmE=");
        assert_eq!(b64_encode(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn base64_round_trip_text() {
        let source = "VeritasPDF 同步 / WebDAV + FTP";
        let encoded = b64_encode(source.as_bytes());
        let decoded = b64_decode(&encoded).expect("decode should succeed");
        assert_eq!(String::from_utf8(decoded).unwrap(), source);
    }

    #[test]
    fn base64_round_trip_all_bytes() {
        let bytes: Vec<u8> = (0u8..=255).collect();
        let encoded = b64_encode(&bytes);
        assert_eq!(b64_decode(&encoded).unwrap(), bytes);
    }

    #[test]
    fn base64_decode_ignores_whitespace() {
        assert_eq!(b64_decode("Zm9v\nYmFy").unwrap(), b"foobar");
        assert_eq!(b64_decode("Zm9v YmFy\r\n").unwrap(), b"foobar");
    }

    #[test]
    fn base64_decode_rejects_garbage() {
        assert!(b64_decode("Zm9v*").is_err());
        assert!(b64_decode("Zg===").is_err());
        assert!(b64_decode("Z=g=").is_err());
    }

    #[test]
    fn pasv_address_parsing() {
        assert_eq!(
            parse_pasv_addr("227 Entering Passive Mode (192,168,1,5,195,80).").unwrap(),
            "192.168.1.5:50000"
        );
        assert_eq!(
            parse_pasv_addr("227 Entering Passive Mode (10,0,0,1,4,1)\r\n").unwrap(),
            "10.0.0.1:1025"
        );
    }

    #[test]
    fn pasv_address_rejects_malformed_replies() {
        assert!(parse_pasv_addr("227 Entering Passive Mode").is_err());
        assert!(parse_pasv_addr("227 Entering Passive Mode (1,2,3,4,5,6").is_err());
        assert!(parse_pasv_addr("227 Entering Passive Mode (1,2,3,4,5)").is_err());
        assert!(parse_pasv_addr("227 Entering Passive Mode (1,2,3,4,5,256)").is_err());
        assert!(parse_pasv_addr("227 Entering Passive Mode (1,2,3,4,5,x)").is_err());
    }

    #[test]
    fn timeout_is_clamped() {
        assert_eq!(clamp_timeout(None), Duration::from_millis(60_000));
        assert_eq!(clamp_timeout(Some(0)), Duration::from_millis(1_000));
        assert_eq!(clamp_timeout(Some(5_000)), Duration::from_millis(5_000));
        assert_eq!(
            clamp_timeout(Some(10_000_000)),
            Duration::from_millis(300_000)
        );
    }

    #[test]
    fn control_characters_are_rejected() {
        assert!(reject_control_chars("ok", "path").is_ok());
        assert!(reject_control_chars("bad\r\nDELE x", "path").is_err());
    }
}
