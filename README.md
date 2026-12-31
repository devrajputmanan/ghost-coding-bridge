# Ghost Coding Bridge 👻

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![Node.js Version](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](https://nodejs.org/)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](https://github.com/devrajputmanan/ghost-coding-bridge/blob/main/CONTRIBUTING.md)
[![Version](https://img.shields.io/badge/version-1.0.0-informational.svg)](https://github.com/devrajputmanan/ghost-coding-bridge/blob/main/CHANGELOG.md)
[![CI](https://github.com/devrajputmanan/ghost-coding-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/devrajputmanan/ghost-coding-bridge/actions/workflows/ci.yml)
[![Website](https://img.shields.io/badge/Website-Live-2ea44f)](https://ghost-coding-bridge.netlify.app/)

**Website:** https://ghost-coding-bridge.netlify.app/  
See the [v1.0.0 changelog](CHANGELOG.md) for the release baseline.

A local, bi-directional development bridge connecting CLI coding agents (**Claude Code CLI**, Cursor, Aider) to web-based AI interfaces (**Claude.ai**, **ChatGPT**, **Gemini**, and **DeepSeek**) using your existing browser sessions and native local tool calling.

> **Cost note:** The bridge itself does not charge per token, but use of a web AI service is still subject to that provider's plan, usage limits, and terms. It does not provide guaranteed free or unlimited model access.

---

## ⚡ Features

- 🌐 **Browser-session routing:** Send prompts to supported AI web interfaces using sessions you are already signed into.
- 🔌 **Anthropic-compatible gateway:** Exposes `POST /v1/messages` and `GET /v1/models` for compatible CLI clients and SDK tooling.
- 🌐 **Multi-provider web routing:**
  - 🟣 **Claude.ai**
  - 🟢 **ChatGPT**
  - 🔵 **Google Gemini**
  - 🐋 **DeepSeek**
- 🛠️ **Local tool execution:** Translates CLI agent tool definitions (`Bash`, `Read`, `Edit`, `Write`, `Glob`, `Grep`) into bridge directives and emits Anthropic `tool_use` SSE events for local execution.
- 🔧 **Stream auto-repair:** Recovers selected malformed tool-call output and handles stream truncation cases.
- 🧰 **Built-in parser CLI:** Standalone utility (`npm run parse`) to test and verify model text against tool parser routines.

**Provider compatibility and availability can change.** Use the supported interfaces in accordance with each provider's terms and usage limits. This project does not bypass authentication, subscriptions, rate limits, or provider safeguards.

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
npm ci
npm start
```
The gateway server starts on `http://127.0.0.1:4317`.

### 2. Install the Chrome Extension

1. Open Google Chrome and go to `chrome://extensions`.
2. Enable **Developer mode** (toggle in the upper right).
3. Click **Load unpacked** and select the `chrome_extension/` directory from this repository.
4. Navigate to a supported AI chat interface in Chrome:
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

Point Claude Code to Ghost Coding Bridge:

```bash
export ANTHROPIC_BASE_URL="http://127.0.0.1:4317"
export ANTHROPIC_API_KEY="local-dummy-key"

# Start with a permission mode that keeps review in the loop:
claude --permission-mode accept-edits
# Or use plan mode:
claude --permission-mode plan
```

Commands executed by the agent run with your local user permissions. Review the commands and file changes the agent proposes. Avoid `--dangerously-skip-permissions` unless you fully understand and accept the risks.

#### Via OmniRoute

If you use [OmniRoute](https://github.com/danny-avila/omniroute), configure an Anthropic-compatible provider pointing to `http://127.0.0.1:4317/v1` and use your preferred permission mode.

---

## ⚙️ Configuration & Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `4317` | Port for the Anthropic API gateway and WebSocket server. |
| `REPEAT_FIRST_PROMPT_FEATURE` | `false` | **Session Context Shield:** When `false` (default with `npm start`), the initial prompt message with full tool schemas is pasted **only once originally** at the start of each Claude Code session. Subsequent turns, subagent calls, and compactions in that session never repeat the initial schema or conversation history, preventing ChatGPT "message was too long" errors. Set to `true` (`REPEAT_FIRST_PROMPT_FEATURE=true npm start`) to preserve legacy behavior. |

### Session Lifecycle & Reset

- **Starting a New Session:** When you start a fresh Claude Code CLI session (`claude` in terminal), Ghost Coding Bridge automatically detects the new session ID and pastes the original first prompt with tool schemas.
- **In-Browser Reset:** Clicking **"New Chat / Reset"** in the browser extension overlay panel resets the active session state on both the browser and daemon.
- **API Reset:** Send `POST /v1/session/reset` or `POST /api/session/reset` to programmatically clear session state.

---

## 💡 Best Practices

- **Thread Rotation:** For extended agent sessions (25+ turns), browser DOM memory can grow. Click **"New Chat / Reset"** in the extension popup or start a new chat in the web UI to clear DOM bloat without interrupting your terminal session.
- **Permission Modes:** Prefer permission modes that let you review edits and commands. The bridge does not make local tool execution risk-free.
- **Provider Switching:** You can have multiple browser tabs open (e.g. Gemini and Claude). The gateway automatically routes requests to the tab matching the requested model family, or defaults to your active tab.

---

## 🧪 Testing

Run the automated unit and integration test suite:
```bash
npm test
```

Test tool call parsing interactively:
```bash
npm run parse
```

---

## 🗺️ Roadmap & Planned Capabilities (Good First Issues)

Looking to contribute? Here are key active initiatives where Ghost Coding Bridge is expanding:

### 1. 🤖 Multi-Agent & Cross-Provider Orchestration
- [ ] **Concurrent Agent Sessions:** Allow multiple CLI agents (e.g., Claude Code, Cursor, and Aider) to operate simultaneously by multiplexing requests to dedicated provider tabs.
- [ ] **Dynamic Provider Failover:** Automatic fallback routing to alternative browser tabs (e.g., failing over from Claude to DeepSeek R1 or Gemini 2.5) when a provider is unavailable or has reached a usage limit.
- [ ] **Specialized Model Formatting:** Auto-tune tool instruction payloads per provider (e.g., XML tool calls for Claude, compact JSON for ChatGPT, markdown code blocks for DeepSeek).

### 2. 💬 `/btw` Tag & Side-Channel Steering Support
- [ ] **Out-of-Band Developer Notes:** Support passing ephemeral `/btw <note>` side-channel remarks from the CLI to the browser model without polluting core agent memory or triggering false tool invocations.
- [ ] **Mid-Session Steering Prompts:** Allow user injection of live guidance directly through the browser overlay panel into the active agent loop.

### 3. 📊 In-Browser Context HUD & Real-Time Visualization
- [ ] **Live Execution Badges:** Render real-time status chips in the web interface (e.g. `⚡ Running Bash: git status`, `📝 Editing file (3 hunks)`, `✅ Completed`) so you can watch CLI agent actions unfold visually.
- [ ] **Diff & Patch Inspector:** In-browser modal to inspect unified diffs and proposed changes with syntax highlighting before execution.
- [ ] **Turn & Context Health Meter:** Visual overlay showing active session turns, DOM payload size, and recommendations for thread rotation.

### 4. 🗂️ Automatic Tab Lifecycle & Dynamic Tab Spawning
- [ ] **Automated Tab Spawning:** Programmatically open fresh provider tabs via Chrome Extension background APIs (`chrome.tabs.create`) when long sessions exceed context limits.
- [ ] **Session Re-Attachment:** Persistently map CLI conversation IDs to browser thread URLs (`https://.../c/<id>`), enabling instant resumption across browser restarts.
- [ ] **Background Tab Recycling:** Automatically close idle background tabs or rotate saturated threads to prevent memory leaks.

### 5. 🩹 Self-Healing Parser & Advanced Autofix Engine
- [ ] **Tolerant AST Repair:** Expand regex auto-repair with fuzzy AST parsing to effortlessly repair unescaped quotes in regexes, raw SQL queries, and broken multi-line string properties.
- [ ] **Micro-Prompt Auto-Retry:** If a model outputs completely unparseable syntax, immediately dispatch a sub-second local correction prompt to recover the tool call before Claude Code aborts.
- [ ] **Batch Tool Call Splitting:** Gracefully isolate and execute valid tool calls when the model emits mixed-validity multi-tool batches.

### 6. ⚙️ Claude Code Auto-Mode Classifier Support
- [ ] Implement the [Claude Code Auto Mode Classifier Billing](https://code.claude.com/docs/en/auto-mode-classifier-billing) endpoint to support full unprompted `claude --permission-mode auto`.
- [ ] Add local fast-path heuristic classifiers to handle simple read-only permission checks without browser roundtrips.

---

## 🔒 Security & Privacy

Please review the [Security Policy](SECURITY.md) before reporting a vulnerability. Do not post credentials, browser cookies, session identifiers, or private conversation data in public issues.

- **Localhost Only:** The server binds exclusively to `127.0.0.1`. Never expose this port to public networks.
- **Sandboxed Operations:** File operations and diffs are strictly validated against project boundaries to prevent directory traversal (`..`) or symlink escapes.
- **User Execution:** Commands run directly in your local user shell. Always inspect commands before approving or running with skip-permissions flags.
- **Provider Terms:** Browser-session use remains subject to each provider's terms, plan limits, and technical restrictions. Do not use this project to evade safeguards or usage limits.

---

## 🤝 Contributing

Contributions are welcome! Please read [CONTRIBUTING.md](CONTRIBUTING.md) for details on code style, testing, and pull request workflows.

---

## 📄 License

This project is open source and available under the [MIT License](LICENSE).
