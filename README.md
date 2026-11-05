# Ghost Coding Bridge 👻

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![Node.js Version](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](https://nodejs.org/)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](https://github.com/devrajputmanan/ghost-coding-bridge/blob/main/CONTRIBUTING.md)

A local, bi-directional development bridge connecting CLI coding agents (**Claude Code CLI**, Cursor, Aider) directly to web-based AI interfaces (**Claude.ai**, **ChatGPT**, **Gemini**, and **DeepSeek**) with **zero token billing** and native local tool calling.

---

## ⚡ Features

- 🆓 **Zero Token Cost:** Drive high-powered CLI coding agents using your existing free or subscription web accounts instead of expensive per-token API billing.
- 🔌 **Native Anthropic Compatibility:** Exposes `POST /v1/messages` and `GET /v1/models` — plug-and-play with Claude Code CLI and standard Anthropic SDK tooling.
- 🌐 **Multi-Provider Web Routing:**
  - 🟣 **Claude.ai** (Claude Sonnet 3.5 / 3.7)
  - 🟢 **ChatGPT** (GPT-4o, o1, o3) via direct network-level SSE stream interception
  - 🔵 **Google Gemini** (Gemini 2.5 / Gemma models) with streaming DOM delta extraction
  - 🐋 **DeepSeek** (DeepSeek V3 & R1 reasoning models)
- 🛠️ **Full Local Tool Execution:** Translates CLI agent tool definitions (`Bash`, `Read`, `Edit`, `Write`, `Glob`, `Grep`) into bridge directives and emits native Anthropic `tool_use` SSE events for local shell execution.
- 🛡️ **Anti-Bot & Rate-Limit Shielding:** Human-like randomized keystroke pauses, authentic pointer event sequences, and composer state polling to prevent web provider bot detection.
- 🔧 **Stream Auto-Repair & Truncation Shield:** Automatically recovers unclosed `<tool_call>` tags, fixes malformed regex escapes in shell commands, and shields agents from premature termination.
- 🧰 **Built-in Parser CLI:** Standalone utility (`npm run parse`) to test and verify model text against tool parser routines.

---

## 🏗️ Architecture

```mermaid
flowchart TD
    CC["Claude Code CLI (Terminal)"]
    LCB["Ghost Coding Bridge Daemon (:4317)\n(Anthropic API + WebSocket Server)"]
    EXT["Chrome Extension (Isolated World)"]
    INT["SSE Stream Interceptor (MAIN World)"]
    WEB["Web AI Interface (ChatGPT / Claude / Gemini / DeepSeek)"]
    LLM["Cloud LLM Provider"]

    CC -->|"1. Anthropic POST /v1/messages"| LCB
    LCB -->|"2. WebSocket GENERATE_PROMPT"| EXT
    EXT -->|"3. Injects prompt & clicks Send"| WEB
    WEB -->|"4. Sends chat request"| LLM
    LLM -->|"5. Response stream"| WEB
    INT -.->|"6a. Tee SSE chunks (ChatGPT)"| EXT
    WEB -.->|"6b. Live DOM deltas (Claude / Gemini / DeepSeek)"| EXT
    EXT -->|"7. WS: STREAM_CHUNK"| LCB
    LCB -->|"8. Anthropic tool_use / text_delta SSE stream"| CC
    CC -->|"9. Executes local Bash / File Edits"| CC
```

---

## 🚀 Quickstart Guide

### 1. Installation

```bash
git clone https://github.com/devrajputmanan/ghost-coding-bridge.git
cd ghost-coding-bridge
npm install
npm start
```
The gateway server starts on `http://127.0.0.1:4317`.

### 2. Install the Chrome Extension

1. Open Google Chrome and go to `chrome://extensions`.
2. Enable **Developer mode** (toggle in the upper right).
3. Click **Load unpacked** and select the `chrome_extension/` directory from this repository.
4. Navigate to your desired AI chat interface in Chrome:
   - [claude.ai](https://claude.ai)
   - [chat.deepseek.com](https://chat.deepseek.com)
   - [gemini.google.com](https://gemini.google.com)
   - [chatgpt.com](https://chatgpt.com)
5. The extension connects automatically via WebSocket. You will see confirmation in your terminal:
   ```text
   [LCB Gateway] Received from browser: CLIENT_HELLO ... (provider: ...)
   ```

### 3. Launch Claude Code CLI

#### Direct Base URL (Recommended)
Point Claude Code directly to Ghost Coding Bridge:

```bash
export ANTHROPIC_BASE_URL="http://127.0.0.1:4317"
export ANTHROPIC_API_KEY="local-dummy-key"

# Launch in your project directory:
claude --dangerously-skip-permissions
# OR
claude --permission-mode accept-edits
# OR
claude --permission-mode plan
```

#### Via OmniRoute
If you use [OmniRoute](https://github.com/danny-avila/omniroute), configure an Anthropic-compatible provider pointing to `http://127.0.0.1:4317/v1`:
```bash
omniroute launch --model anthropic-compatible-lcb/claude-sonnet-4-6 --dangerously-skip-permissions
```

---

## 💡 Best Practices

- **Thread Rotation:** For extended agent sessions (25+ turns), browser DOM memory can grow. Click **"New Chat / Reset"** in the extension popup or start a new chat in the web UI to clear DOM bloat without interrupting your terminal session.
- **Permission Modes:** Works seamlessly with `--dangerously-skip-permissions`, `accept-edits`, and `plan` modes.
- **Provider Switching:** You can have multiple browser tabs open (e.g. Gemini and Claude). The gateway automatically routes requests to the tab matching the requested model family, or defaults to your active tab.

---

## 🧪 Testing

Run the automated test suite (87 unit and integration tests):
```bash
npm test
```

Test tool call parsing interactively:
```bash
npm run parse
```

---

## 🔒 Security & Privacy

- **Localhost Only:** The server binds exclusively to `127.0.0.1`. Never expose this port to public networks.
- **Sandboxed Operations:** File operations and diffs are strictly validated against project boundaries to prevent directory traversal (`..`) or symlink escapes.
- **User Execution:** Commands run directly in your local user shell. Always inspect commands before approving or running with skip-permissions flags.

---

## 🤝 Contributing

Contributions are welcome! Please read [CONTRIBUTING.md](CONTRIBUTING.md) for details on code style, testing, and pull request workflows.

---

## 📄 License

This project is open source and available under the [MIT License](LICENSE).
