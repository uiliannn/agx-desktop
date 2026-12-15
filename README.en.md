<div align="center">
  <img src="assets/logo.svg" width="84" height="84" alt="agx logo" />
  <br/>
  <strong>AGX + AGX Desktop</strong> · <strong>Gemini Web Pool, Tri-Protocol Gateway, MCP &amp; Desktop App</strong>
  <p>
    <a href="README.md">Português (Brasil)</a> ·
    <a href="README.en.md"><strong>English</strong></a> ·
    <a href="AI_INSTALL.md">AI 1-Click Install</a>
  </p>
  <p>
    Based on the initial idea and original project <a href="https://github.com/xsser/agx"><strong>xsser/agx</strong></a>, expanded with a native <strong>Tauri v2 (Rust + React)</strong> desktop client, improved <strong>Windows</strong> support, and built-in <strong>pt-BR</strong> as the default locale.
  </p>
</div>

---

## Origin & Credits

This repository is built upon the initial idea and architecture created by **[xsser/agx](https://github.com/xsser/agx)** (which bridges the Gemini Web Agent pool into a local OpenAI/Anthropic/Vertex gateway, MCP server, and terminal TUI).

On top of that foundation, this monorepo brings together:
- **`src/`, `bin/`, `scripts/`**: `agx` CLI, HTTP/SSE Gateway, and MCP server with **built-in `pt-BR` as the default locale**, forced UTF-8 `stdio` on Windows (`agx mcp-serve`), crash logging to `mcp-serve.log`, and English source comments/docstrings.
- **`desktop/`**: **AGX Desktop**, a native desktop client built with **Tauri v2 + Rust + React + TypeScript** (see [`desktop/README.md`](desktop/README.md)).

> [!TIP]
> **Direct Installation by AI Assistants:** Want your AI assistant (Antigravity, Claude Code, Cursor, Codex, DeepSeek Harness) to install everything automatically? Use the dedicated guide in **[`AI_INSTALL.md`](AI_INSTALL.md)**.

---

## Repository Structure

```text
agx/
├── src/           # Python source for CLI, Gateway, and MCP server
├── bin/           # Bundled executables (agx and agx.sh)
├── scripts/       # Deterministic single-file bundler (pack.py)
├── desktop/       # Desktop app (Tauri v2 + Rust + React/TS)
├── AI_INSTALL.md  # Automated installation guide for AI agents
└── docs/          # Original multilingual docs
```

---

## Quick Installation (Windows / macOS / Linux)

### 1. Install the `agx` CLI

**Windows (PowerShell):**
```powershell
New-Item -ItemType Directory -Force -Path "$env:USERPROFILE\.local\bin" | Out-Null
Copy-Item -Force ".\bin\agx" "$env:USERPROFILE\.local\bin\agx"
Set-Content -Path "$env:USERPROFILE\.local\bin\agx.cmd" -Value "@echo off`r`npython `"%~dp0agx`" %*" -Encoding Ascii
agx --help
```
*(Ensure `%USERPROFILE%\.local\bin` is in your `PATH`.)*

**macOS / Linux:**
```bash
./install.sh
agx --help
```

### 2. Authenticate (`agx login`)
```bash
agx login
agx status
```
If no local browser session is detected automatically, copy any request to `gemini.google.com` via DevTools (`Copy -> Copy as cURL`) while `agx login` is watching the clipboard.

> `agx` defaults to **Portuguese (`pt-BR`)** for new installations. To switch languages (`en`, `es`, `fr`, `de`, `ja`, `ko`, `zh-CN`, `zh-TW`), run: `agx lang <code>`.

---

## Using AGX Desktop (`desktop/`)

The Tauri v2 desktop app provides two integrated modes in a single window:

- **Gateway Mode (`http://127.0.0.1:18080/v1`)**:
  - Automatically starts `agx gateway start --daemon` in the background on launch.
  - Real-time SSE streaming with a collapsible **`∴ Thinking`** (`reasoning_content`) panel and dynamic model selector.
- **MCP Agent Mode (`agx mcp-serve`)**:
  - Spawns `agx mcp-serve` over `stdio` (`PYTHONUTF8=1`, `kill_on_drop(true)`).
  - Dispatches async tasks (`agx_task_start`), polls `agx_task_status`, and renders interactive **`154` approval cards** (`agx_task_reply`).
- **Built-in `Como usar` Help Menu**: tabbed in-app guide covering Gateway mode, MCP Agent mode, and troubleshooting.

### Prerequisites & Build
- [Rust](https://rustup.rs/), [Node.js](https://nodejs.org/), and authenticated `agx` (`agx login`).

```powershell
cd desktop
npm install
npm run tauri dev                  # Development mode
npm run tauri build -- --no-bundle # Builds standalone release binary (src-tauri/target/release/agx-desktop.exe)
```

---

## Using as a Local Gateway or MCP Server

### HTTP/SSE Gateway (OpenAI / Anthropic / Vertex)
```bash
agx gateway start --daemon   # Starts on http://127.0.0.1:18080/v1
agx connect --show-secrets   # Prints Base URL, API Key, and available models
```

### MCP Server (`stdio`)
Register `"agx"` in your MCP client:

- **Antigravity (`~/.gemini/config/mcp_config.json`)**:
  ```json
  {
    "mcpServers": {
      "agx": {
        "command": "python",
        "args": ["C:\\Users\\YOUR_USER\\.local\\bin\\agx", "mcp-serve"]
      }
    }
  }
  ```
- **DeepSeek Harness (`~/.dsh/cordis.patch.yml`)**:
  ```yaml
    - id: agx-mcp
      name: "@deepseek-ai/dsh-mcp-client"
      disabled: false
      config:
        serverName: agx
        transport: stdio
        command: python
        args:
          - C:\Users\YOUR_USER\.local\bin\agx
          - mcp-serve
        toolCallTimeoutMs: 300000
  ```

---

## Additional `agx` Features

- **Terminal TUI:** run `agx` for the full-screen interactive TUI (`agx resume` to continue past chats).
- **Remote MCP via Tailscale Funnel:** `agx mcp-http start --daemon --idle-timeout 60`, `agx mcp-http funnel on`, and `agx mcp-http token --ttl 30m`.
- **Re-pack binaries after editing `src/`:** `python -B scripts/pack.py`.
