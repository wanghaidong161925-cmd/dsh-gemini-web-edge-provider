# dsh-gemini-web-edge-provider

Google Gemini Web (`gemini.google.com`) LLM model provider for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`).

Registers an independent `gemini-web-edge` (`Gemini Web (Edge)`) provider in the DSH model selector with four modes (`Hydrogen`, `Auto`, `Neon`, `Carbon`) and three reasoning-effort tiers (`low`, `medium`, `high`), powered by your own signed-in Google Gemini Web session with zero third-party npm dependencies and no API key.

---

## Features / 核心特性

- **Zero-browser BG3 WebChannel direct transport / 零浏览器 BG3 直连流式传输**
  Connects directly to `https://geminiweb-pa.clients6.google.com/v1/executeGraphqlStream` over unbuffered HTTP/1.1 (`SAPISIDHASH` + binary protobuf extension headers). Normal turns run with **0 browser processes** (`0 MB` idle browser RAM) and support parallel concurrent requests (main conversation, `subagent` workers, and session-title calls).
- **Full model & thinking-tier routing / 完整四档模型与三档思考路由**
  - `gemini-web-hydrogen` (`MODE_CATEGORY_FAST`, pure `chat` transport)
  - `gemini-web-auto` (`MODE_CATEGORY_AUTO`)
  - `gemini-web-neon` (`MODE_CATEGORY_PRO`, pure `chat` transport)
  - `gemini-web-carbon` (`MODE_CATEGORY_ULTRA`, `/agent` `FEATURE_MODE_REMY` transport for Google AI Ultra accounts; falls back gracefully if the signed-in account does not offer Ultra)
- **DSH local tool-call bridge / 本地工具调用协议桥接**
  Bridges DSH's `ToolSchema` catalog via a JSON `{"tool_calls":[...]}` protocol with container-aware JSON repair, streaming holdback so raw tool JSON never leaks into visible prose, and automatic stripping of Gemini 4 internal `?code_reference` / `?code_stdout` scratchpad blocks.
- **Multimodal image input (`['text', 'image']`) / 原生图片多模态上传**
  Uploads user-attached screenshots and `read_image` tool outputs directly to Google Scotty (`push.clients6.google.com/upload/`) with a 6-hour SHA-256 `blobId` cache (zero re-upload overhead across multi-step tool turns, up to 10 active images / 20 MB each per turn).
- **Silent post-turn chat cleanup (`GzXR5e`) / 对话后自动无痕清理**
  Automatically deletes each ephemeral `c_<id>` conversation asynchronously via `batchexecute?rpcids=GzXR5e` after turn completion (disable with `GEMINI_EDGE_KEEP_HISTORY=1`).
- **Isolated Chromium cookie profile & auto-renewal / 独立目录登录与自动续期**
  Never reads your personal default browser profile. Uses an isolated directory (`$DSH_HOME/cache/gemini-edge-profile`) and supports Microsoft Edge, Google Chrome, Chromium, and Brave across Windows, macOS, and Linux. When cookies expire, a ~2s headless CDP check refreshes cookies and shuts the browser down immediately.
- **System proxy auto-detection / 系统代理自动识别**
  Honors `GEMINI_EDGE_PROXY` / `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`, plus Windows Registry (`Internet Settings`) and macOS `scutil --proxy`.

---

## Installation / 安装

```sh
# From GitHub
dsh plugin add github:wanghaidong161925-cmd/dsh-gemini-web-edge-provider

# Or from npm (once published)
dsh plugin add dsh-gemini-web-edge-provider
```

---

## First-Time Sign-In / 首次登录

Before sending your first prompt, sign into `https://gemini.google.com/app` once in the isolated plugin profile. When authentication is detected, the CLI syncs your WIZ session and live `otAQ7b` model catalog to `.gemini-edge-bg3-session.json` and closes the window automatically:

```sh
# If installed in a DSH profile (or check the exact command printed on first chat prompt):
node ~/.dsh/profiles/web/node_modules/dsh-gemini-web-edge-provider/scripts/start-gemini-edge.mjs --login

# Desktop profile on Windows:
node "%USERPROFILE%\.dsh\profiles\desktop\node_modules\dsh-gemini-web-edge-provider\scripts\start-gemini-edge.mjs" --login
```

Other CLI flags on `scripts/start-gemini-edge.mjs`:

| Flag | Description |
| :--- | :--- |
| `--login` | Open a visible browser to sign in, sync `.gemini-edge-bg3-session.json`, and close automatically. |
| `--headful` | Open a visible browser without auto-closing (useful for clearing a CAPTCHA challenge). |
| `--status` | Print detected browser, proxy, authenticated account status, and available `otAQ7b` models. |
| `--logout` | Remove cached BG3 session and cookies from the isolated profile directory. |
| `--stop` | Stop any background warm headless browser from CDP fallback mode. |

---

## Models / 注册模型列表

| Model ID | Display Name | Reasoning Efforts | Notes |
| :--- | :--- | :--- | :--- |
| `gemini-web-hydrogen` | `Gemini Web · Hydrogen` | `low` / `medium` / `high` | Fast daily driver (default model). |
| `gemini-web-auto` | `Gemini Web · 自动` | *(server-selected)* | Automatic server routing. |
| `gemini-web-neon` | `Gemini Web · Neon` | `low` / `medium` / `high` | Deeper analysis (`MODE_CATEGORY_PRO`). |
| `gemini-web-carbon` | `Gemini Web · Carbon` | `low` / `medium` / `high` | Google AI Ultra Deep Think (`MODE_CATEGORY_ULTRA` + `FEATURE_MODE_REMY`). Automatic 30-minute circuit-breaker failover to `gemini-web-hydrogen` (`high`) on quota exhaustion or stall. |

**Limitations / 限制**：
- Input modalities: `text` and `image` (`inputModalities: ['text', 'image']`, up to 10 active images per turn, 20 MB per image); audio/video attachments are not forwarded.
- Uses an unofficial Google Gemini Web client protocol (`executeGraphqlStream` / `batchexecute`) authenticated with your own browser session cookies stored locally on your machine.

---

## Environment Variables / 可选环境变量

| Variable | Default | Description |
| :--- | :--- | :--- |
| `GEMINI_EDGE_PROFILE` | `$DSH_HOME/cache/gemini-edge-profile` | Override the isolated browser/session cache directory. |
| `GEMINI_BROWSER_PATH` | *(auto-detected)* | Explicit path to Edge, Chrome, Chromium, or Brave executable (`MSEDGE_PATH` / `CHROME_PATH` also accepted). |
| `GEMINI_EDGE_PROXY` | *(env / OS system proxy)* | Explicit HTTP proxy URL (e.g. `http://127.0.0.1:10808`). |
| `GEMINI_EDGE_KEEP_HISTORY` | `0` | Set to `1` to keep generated chats in Gemini Recent Chats instead of auto-deleting via `GzXR5e`. |
| `GEMINI_EDGE_BG3_MAX_CONCURRENCY` | `2` | Maximum simultaneous BG3 streams per profile (`1..4`) to prevent bursty multi-agent rate-limit triggers. |
| `GEMINI_EDGE_BG3_STAGGER_MS` | `1400` | Base minimum gap (ms) plus `0..800ms` jitter between consecutive BG3 session handshakes. |
| `GEMINI_EDGE_DELETE_DELAY_MS` | `4500` | Initial cooldown delay (ms) before background `GzXR5e` ephemeral chat deletion begins. |
| `GEMINI_EDGE_DELETE_INTERVAL_MS` | `3000` | Minimum spacing (ms) between consecutive `GzXR5e` chat deletion RPCs (auto-aborts queue on HTTP `429`). |
| `GEMINI_EDGE_TRANSPORT` | `bg3` | Set to `cdp` to force the legacy headless browser DOM/CDP driver instead of zero-browser BG3 WebChannel. |
| `GEMINI_EDGE_CDP_FALLBACK` | `0` | Set to `1` to fall back to headless CDP automatically on unexpected non-auth BG3 transport errors. |

---

## Self-Tests / 本地自测

```sh
npm test
```

---

## Acknowledgements & License / 致谢与许可

- BG3 WebChannel protocol & `FEATURE_MODE_REMY` routing design adapted from [xsser/agx](https://github.com/xsser/agx).
- `batchexecute` RPC `GzXR5e` conversation cleanup & `otAQ7b` catalog references from [HanaokaYuzu/Gemini-API](https://github.com/HanaokaYuzu/Gemini-API).
- Two-phase CDP tab lease & blocker classification patterns in fallback driver inspired by [DicSeek/gemlatch](https://github.com/DicSeek/gemlatch).
- Licensed under [MIT](./LICENSE).
