# Contributing to Ghost Coding Bridge 👻

Thank you for your interest in contributing to **Ghost Coding Bridge**! We welcome bug fixes, documentation improvements, new provider adapters, and performance enhancements.

---

## 🛠️ Development Setup

### Prerequisites
- [Node.js](https://nodejs.org/) v20 or higher
- Google Chrome or Chromium
- Git

### 1. Fork & Clone
```bash
git clone https://github.com/devrajputmanan/ghost-coding-bridge.git
cd ghost-coding-bridge
npm install
```

### 2. Available Scripts
- `npm start`: Starts the local LCB Gateway server on `http://127.0.0.1:4317`.
- `npm run dev`: Starts the server with `--watch` mode for automatic restarts on file changes.
- `npm test`: Runs the full unit and integration test suite.
- `npm run test:unit`: Runs isolated unit tests (`patch` and `gateway`).
- `npm run test:integration`: Runs server and endpoint integration tests.
- `npm run parse`: Interactive CLI utility to test raw model outputs against tool call parser (`node bin/parse-tool.js`).

---

## 🧩 Architecture Overview

Ghost Coding Bridge consists of two core components:

1. **Local Gateway Daemon (`src/server.js`, `src/gateway.js`)**:
   - Implements an Anthropic-compatible API endpoint at `POST /v1/messages` and `POST /messages`.
   - Formats CLI agent tools (`Bash`, `Edit`, `Read`, `Write`, `Glob`, `Grep`) into lean prompt schemas.
   - Parses `<tool_call>` JSON payloads and emits native Anthropic `tool_use` SSE events.
   - Handles stream deduplication, unclosed tag recovery, and truncation shielding.
   - Bridges to the browser via WebSocket at `ws://127.0.0.1:4317/ws/bridge`.

2. **Chrome Extension (`chrome_extension/`)**:
   - `content.js` (Isolated World): Connects to the local daemon, detects composer input fields, injects text with human-like delays, clicks send buttons, and watches DOM for streaming updates.
   - `interceptor.js` (MAIN World): Injected into ChatGPT to tee native SSE `/backend-api/conversation` network responses directly without DOM scraping delays.

---

## 🧪 Testing Guidelines

Before opening a pull request, ensure all tests pass:
```bash
npm test
```

### Testing the Chrome Extension
1. Open `chrome://extensions` in Google Chrome.
2. Enable **Developer mode** (top-right).
3. Click **Load unpacked** and select the `chrome_extension/` directory.
4. If you made changes to `chrome_extension/content.js` or `interceptor.js`, click the **Reload** button on the extension card and refresh any active web chat tabs.

---

## 🎯 Finding Something to Work On

Check out our [Roadmap & Good First Issues](README.md#️-roadmap--planned-capabilities-good-first-issues) in the README for prioritized features such as:
- Multi-agent concurrency & dynamic provider failover
- Side-channel `/btw` notes support
- In-browser HUD execution visualization
- Automatic tab spawning and thread recycling
- Tolerant AST parsing & micro-prompt autofix for tool requests

You can also browse or open discussions in [GitHub Issues](https://github.com/devrajputmanan/ghost-coding-bridge/issues).

---

## 📋 Pull Request Process

1. **Branch naming**: Use descriptive branches like `feat/provider-support`, `fix/gemini-parser`, or `docs/readme-clarification`.
2. **Commit messages**: Follow standard conventional commits (e.g. `feat: ...`, `fix: ...`, `docs: ...`, `chore: ...`).
3. **Verify tests**: All unit and integration tests must pass cleanly.
4. **Documentation**: If adding features or changing flags, update `README.md` accordingly.

---

## 💬 Community & Questions

Feel free to open an [Issue](https://github.com/devrajputmanan/ghost-coding-bridge/issues) for feature discussions or questions!
