# Changelog

All notable changes to Ghost Coding Bridge are documented here.

This project follows Semantic Versioning. The `1.0.0` release establishes the first
stable versioned baseline; future changes will be recorded under their release
version.

## [1.0.0] - 2026-12-31

### Added
- Anthropic-compatible local gateway endpoints for compatible CLI clients.
- Chrome extension integration for supported browser-based AI chat interfaces.
- Browser-session routing for Claude.ai, ChatGPT, Gemini, and DeepSeek.
- Local tool-call translation for common coding-agent tools.
- Streaming support and selected malformed tool-output recovery.
- Project/session persistence and operation review capabilities.
- Automated unit and integration test commands, with CI configured for Node.js 20 and 22.

### Security and usage notes
- The gateway is intended for local use; keep it bound to loopback and do not expose it
  directly to an untrusted network.
- Browser providers remain subject to their own authentication, usage limits, and terms.
- Commands and file changes performed by a coding agent use local user permissions.
  Review agent actions and use an appropriate permission mode.
- This release note describes the repository's current documented feature set; provider
  compatibility can change independently of this project.
