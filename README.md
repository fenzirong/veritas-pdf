# VeritasPDF

**严谨学术 PDF 阅读与翻译 · Rigorous academic PDF reading & translation**

跨平台（Windows + Android）学术 PDF 阅读器：Zotero 风格的文档内批注，加上以「词 / 段 / 全文」三级粒度组织的严谨翻译流水线 —— 术语锁定、占位符保护、译文质检缺一不可。

A cross-platform (Windows + Android) academic PDF reader with Zotero-style in-document annotations and a rigorous three-level translation pipeline (word / paragraph / full document) built around glossary locking, placeholder protection and automated QA.

```
React 19 + Vite 6 + pdf.js  ──►  Tauri v2 (Rust)  ──►  Windows (WebView2) / Android (System WebView)
                                        │
                                        └── 原生 HTTP 代理：DeepSeek / OpenAI / DeepL / Ollama（绕过 CORS）
```

---

## 核心特性 · Core Features

### 1. PDF 阅读 · PDF Viewing
- 基于 `pdfjs-dist` 渲染，单页 / 双栏对照（`bilingual-side`）/ 译文浮层（`bilingual-overlay`）三种视图模式。
- 目录（outline）、页码跳转、阅读进度持久化（`lastPage` / `lastOpenedAt`）。
- 响应式外壳：桌面 1360×860 三栏布局；窗口收窄至 820px 以下或移动端自动切换单栏阅读壳。

### 2. Zotero 风格批注 · Zotero-style Annotations
- 高亮 / 下划线 / 删除线 / 区域框选 / 便签笔记，五色色板。
- 坐标以 **归一化 `[0,1]` 页面空间** 存储（`NormalizedRect`），与缩放、DPI、设备无关，桌面与 Android 屏幕共用同一份批注数据。
- 每条批注保留 `selectedText`、自定义评论与标签，可导出。

### 3. 三级严谨翻译 · Three-level Rigorous Translation
| 粒度 | 输入 | 输出 |
| --- | --- | --- |
| 词 · Word | 选中词 + 所在句上下文 | 音标、词性、语境义、字面义、领域注记、候选译法 |
| 段 · Paragraph | 单段 + 相邻段上下文 | 段落译文、译者注、QA 报告 |
| 全文 · Full document | 版面分析后的段落序列 | 并发流水线 + 缓存 + 进度/暂停/取消 + 失败计数 |

译文永远基于**版面重建后的段落**（`ExtractedParagraph`，含 `kind`：heading / body / caption / footnote / formula / list），而不是把整页 PDF 文本直接丢给模型。

### 4. 术语锁定 · Glossary Lock
- 术语表条目可全局或按文档 (`docId`) 作用域绑定，支持 `domain`、`caseSensitive`、备注。
- 翻译前把已锁定术语以强约束注入提示词，并在 QA 阶段校验译文是否真的使用了锁定译法（`GLOSSARY_VIOLATION`）。

### 5. 译文质检 · QA Verification
每次翻译产出 `TranslationQAReport { passed, score, issues[] }`，检测项：

- `MISSING_PLACEHOLDER` / `EXTRA_PLACEHOLDER` —— 公式、代码、引用、URL、DOI 占位符（`{v0}` 形式）在译文中丢失或多出；
- `NUMBER_MISMATCH` —— 数字、单位、年份、引文编号不一致；
- `GLOSSARY_VIOLATION` —— 违反锁定术语；
- `LENGTH_ANOMALY` —— 译文长度异常（截断或模型自由发挥）；
- `UNTRANSLATED_OUTPUT` —— 模型原样回传源文。

> 设计原则：**宁可标红，也不假装通过**。QA 不通过时 UI 给出可定位到段落与页面级别的告警，而不是静默吞掉。

### 6. 翻译供给方 · Providers
`openai-compatible`（DeepSeek / OpenAI / 任意兼容网关）、`deepl`、`ollama`（本地）、`demo-rigorous`（离线演示）。在 Tauri 运行时统一走 Rust 侧原生 HTTP 代理，浏览器运行时退回 `fetch`。

---

## 开源参考 · Open-Source References

| 项目 | 借鉴内容 |
| --- | --- |
| [Readest](https://github.com/readest/readest) | Tauri v2 跨平台（Windows/Android）架构、`mobile_entry_point` 双目标构建、响应式阅读器外壳、前端状态与本地存储组织方式 |
| [Zotero](https://github.com/zotero/zotero)（PDF Reader） | 归一化页面坐标批注模型、批注类型/颜色体系、侧栏批注列表交互 |
| [PDFMathTranslate / pdf2zh](https://github.com/Byaidu/PDFMathTranslate) | 公式与引用占位符保护、术语表锁定翻译、版面重建后按块翻译的流水线 |

本项目为独立实现，仅借鉴上述项目的公开设计思路，代码不共享。

---

## 架构概览 · Architecture

### 前端 · Frontend (`src/`)

```
src/
├─ types/index.ts          # 领域契约：批注、段落、术语、翻译配置、QA 报告
├─ services/
│  └─ platformBridge.ts    # 运行时探测 + 原生 HTTP 代理桥 + 文件下载
└─ …                       # 阅读器 / 批注层 / 翻译面板 / 侧栏 / 状态存储
```

分层约定：**渲染与产品逻辑全部在前端**，Rust 侧只做「WebView 里做不到」的事 —— 网络传输与设备内省。这样 Windows 与 Android 共用一套业务实现，移动端不会分叉出第二份逻辑。

### 原生层 · Native (`src-tauri/`)

```
src-tauri/
├─ Cargo.toml                 # [lib] veritas_pdf_lib, crate-type = staticlib+cdylib+rlib
├─ build.rs                   # tauri_build::build()：生成 context、capability、Android 工程
├─ tauri.conf.json            # 窗口 1360×860 / min 390×640、bundle 与图标
├─ capabilities/default.json  # main 窗口 + core:default
├─ icons/icon.png | icon.ico
└─ src/
   ├─ main.rs                 # 桌面入口：veritas_pdf_lib::run()
   └─ lib.rs                  # run() + IPC commands
```

`crate-type` 三者缺一不可：

| crate-type | 用途 |
| --- | --- |
| `rlib` | Windows 桌面二进制通过 `main.rs` 链接 |
| `staticlib` / `cdylib` | Android 由 JNI 加载的 `.so`（`tauri android init` 生成 `MainActivity`） |

### IPC 命令 · IPC Commands

**`proxy_translate_request(request) → { status, body }`**

WebView2 与 Android System WebView 都对 `fetch()` 施加 CORS 与混合内容限制，直连 DeepSeek / OpenAI / DeepL / Ollama 会在离开设备前被拦下。该命令用 `reqwest`（`rustls-tls`，无 OpenSSL 依赖，Android 交叉编译友好）做原生转发：

```ts
import { callNativeProxy } from '@/services/platformBridge';

const { status, body } = await callNativeProxy({
  url: 'https://api.deepseek.com/chat/completions',
  method: 'POST',
  headers: { Authorization: `Bearer ${apiKey}` },
  jsonBody: { model: 'deepseek-chat', messages: [...] },
  timeoutMs: 60_000,
});
```

- 请求字段：`url`（仅 http/https）、`method`（缺省按有无 body 推断 POST/GET）、`headers`（逐条校验，丢弃 `host`/`content-length`/`connection` 等逐跳头）、`body`（原文）或 `jsonBody`（由 serde 序列化，免手动转义）、`timeoutMs`（钳制 1s–300s）。
- 返回值：**非 2xx 也正常返回**，`status` + `body` 原样交给上层，便于渲染供应商错误信息。
- API Key 只经过 Rust 进程，不进入页面级网络日志。

**`get_platform_info() → { os, arch, isMobile, appVersion }`**

来自 `std::env::consts`，是唯一能可靠区分 Android `aarch64` / `armv7` 与真实构建目标的来源（User-Agent 可伪造）。

### 平台桥 · Platform Bridge (`src/services/platformBridge.ts`)

| 导出 | 作用 |
| --- | --- |
| `isTauriRuntime()` | 探测 `__TAURI_INTERNALS__` / `__TAURI__` / `tauri:` 协议 / `*.tauri.localhost` |
| `isMobileViewport()` | UA + `pointer: coarse` + 视口宽度三信号联合判定，自动切单栏壳 |
| `getPlatformInfo()` | Tauri 内走 Rust，浏览器内退化为 UA 嗅探并标记 `runtime: 'web'` |
| `callNativeProxy()` | 原生代理调用（见上） |
| `downloadTextFile()` | Blob + objectURL 下载，桌面/WebView2/Android WebView 通用，无需 fs 插件权限 |

---

## 开发与构建 · Development & Build

### 环境要求 · Prerequisites

- Node.js ≥ 20、`pnpm` ≥ 9
- Rust 稳定版（`rustup`，`edition 2021`，建议 ≥ 1.77）
- **Windows**：Visual Studio 2022 C++ 生成工具 + Windows SDK；WebView2 Runtime（Win10/11 通常已内置）
- **Android**：Android Studio（含 SDK Platform 34+、Build-Tools、Platform-Tools）、**NDK 26.1.10909125**、`JAVA_HOME` 指向 JDK 17

```bash
# Rust Android 目标（Android 构建必需）
rustup target add aarch64-linux-android armv7-linux-androideabi i686-linux-android x86_64-linux-android

# 环境变量（Android）
export NDK_HOME="$ANDROID_HOME/ndk/26.1.10909125"
export JAVA_HOME="/path/to/jdk-17"
```

### 纯 Web 开发 · Web only

```bash
pnpm install
pnpm dev          # Vite，http://localhost:1420
pnpm typecheck    # tsc --noEmit
pnpm build        # tsc --noEmit && vite build → dist/
```

Web 模式下没有原生代理，翻译请求退回浏览器 `fetch`，因此需供应商允许跨域（或用本地反代）。

### Windows 桌面 · Windows (Tauri)

```bash
pnpm tauri:dev      # 启动 Vite + WebView2 窗口，热重载
pnpm tauri:build    # 产出 release：NSIS / MSI，位于 src-tauri/target/release/bundle/
```

### Android · Android (Tauri)

```bash
pnpm tauri:android:init    # 首次：生成 src-tauri/gen/android 工程并配置签名
pnpm tauri:android:dev     # 连接设备/模拟器，热重载运行
pnpm tauri:android:build   # 产出 APK / AAB（按 tauri.conf.json 的 bundle 配置）
```

`tauri android init` 的前置条件（缺一即失败）：`ANDROID_HOME`（SDK）、`NDK_HOME`（NDK）、`JAVA_HOME`（JDK 17）、`rustup` 的 Android target。生成的 `gen/android` 属机器相关产物，建议加入 `.gitignore`。

### 校验 · Verification

```bash
pnpm typecheck                                    # 前端类型
cargo check --manifest-path src-tauri/Cargo.toml  # Rust + Tauri 配置 + capability 生成
```

> `cargo check` 首次运行需要访问 crates.io 拉取 `tauri` / `reqwest` 依赖树；离线环境下会因无法下载依赖而失败，属预期行为而非配置错误。若只想验证 `tauri.conf.json` 与 capability 是否合法，可在已有依赖缓存时执行 `cargo check --offline`。

---

## 目录约定 · Conventions

- **领域类型是唯一事实来源**：`src/types/index.ts` 定义所有跨层契约；Rust 侧 serde 结构体用 `rename_all = "camelCase"` 与之对齐，避免两侧字段名漂移。
- **移动端不写第二套 UI 逻辑**：能力差异经由 `platformBridge` 的探测结果分支，而非按平台复制组件。
- **翻译即数据**：一次翻译 = `TranslationConfig` 输入 + `TranslationQAReport` 输出，可缓存、可回放、可对比。

## License

MIT
