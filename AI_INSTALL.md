# AI-Assisted Installation Guide (`AGX + AGX Desktop`)

This document is designed for AI coding assistants (**Antigravity, Claude Code, Cursor, Codex, DeepSeek Harness**) to install and configure both `agx` (CLI / Gateway / MCP) and `AGX Desktop` (`desktop/`) automatically.

---

## 1-Click Prompt for AI Agents

Copy and paste the prompt below into your AI assistant:

```text
Clone/open this repository and install both `agx` and `AGX Desktop` on my machine. Pause only if I need to paste a browser cURL for `agx login`.

1. Install `agx` CLI:
   - On Windows (PowerShell): copy `bin/agx` to `$env:USERPROFILE\.local\bin\agx`, create `$env:USERPROFILE\.local\bin\agx.cmd` running `@echo off\r\npython "%~dp0agx" %*`, ensure `$env:USERPROFILE\.local\bin` is in `PATH`, and verify `agx --help`.
   - On macOS/Linux: run `./install.sh` and verify `agx --help`.
2. Authenticate:
   - Run `agx login` (if no local browser cookie is auto-detected, ask me to `Copy -> Copy as cURL` a request to `gemini.google.com`).
   - Verify with `agx status` (`pt-BR` is the built-in default; switch with `agx lang en` if preferred).
3. Register `agx` MCP server (`stdio`):
   - For Antigravity (`~/.gemini/config/mcp_config.json`): add `"agx": { "command": "python", "args": ["<USER_HOME>/.local/bin/agx", "mcp-serve"] }` (use `agx` directly on macOS/Linux).
   - For DeepSeek Harness (`~/.dsh/cordis.patch.yml`): add an `@deepseek-ai/dsh-mcp-client` entry with `serverName: agx`, `transport: stdio`, `command: python`, `args: ["<USER_HOME>\\.local\\bin\\agx", "mcp-serve"]`, `toolCallTimeoutMs: 300000`.
4. Build `AGX Desktop` (`desktop/`):
   - In `desktop/`, run `npm install` and `npm run tauri build -- --no-bundle` (on Windows behind a local proxy, set `CARGO_HTTP_CAINFO=$env:SSL_CERT_FILE` and `CARGO_HTTP_CHECK_REVOKE=false` if Cargo reports schannel errors).
   - Report the path to the built executable (`desktop/src-tauri/target/release/agx-desktop.exe` on Windows).
```

---

## Step-by-Step Verification Checklist (for AI Agents)

1. **Prerequisites**:
   - Python `>= 3.10` (`python --version`)
   - Node.js & npm (`node --version`)
   - Rust & Cargo (`cargo --version`) — required only if building `desktop/`
2. **CLI & Binary**:
   - If `src/*.py` was modified, re-pack first with `python -B scripts/pack.py`.
   - Confirm `agx --help` exits with `0`.
3. **Authentication & Gateway**:
   - Confirm `agx status` reports `logged in` / `conectado`.
   - Optional local API test: `agx gateway start --daemon` and `agx connect --show-secrets`.
4. **MCP Handshake Smoke Test**:
   - Send `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"test","version":"1.0"}}}` to `agx mcp-serve` stdin and verify `agx-mcp` `serverInfo` is returned.
5. **Desktop Build**:
   - `cd desktop && npm install && npm run tauri build -- --no-bundle`.
