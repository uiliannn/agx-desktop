# AGX Desktop

Desktop client built with **Tauri v2 + Rust + React + TypeScript** for [`agx`](https://github.com/xsser/agx).

## Features

- **Gateway Mode (`http://127.0.0.1:18080/v1`)**:
  - Auto-starts `agx gateway start --daemon` in the background if offline.
  - Real-time SSE streaming with collapsible **∴ Thinking** (`reasoning_content`) panel.
  - Dynamic model selector (`gemini-4-neon-xhigh`, `gemini-4-neon`, `gemini-4-hydrogen`, `gemini-auto`).
- **MCP Agent Mode (`agx mcp-serve`)**:
  - Spawns `agx mcp-serve` over `stdio` (`PYTHONUTF8=1`, `kill_on_drop(true)`, `stderr` ring-buffer diagnostics).
  - Dispatches long-running tasks via `agx_task_start`, polls `agx_task_status`, preserves `conversation_id`, and renders interactive **154 approval cards** (`agx_task_reply`).
- **In-App Guide**:
  - Built-in **Como usar** modal covering Gateway mode, MCP Agent mode, and troubleshooting.

## Prerequisites

- [Rust](https://rustup.rs/) & [Node.js](https://nodejs.org/)
- [`agx`](https://github.com/xsser/agx) installed and authenticated (`agx login`)

## Development & Build

```bash
npm install
npm run tauri dev
```

To build the standalone release executable (without installer bundling):

```bash
npm run tauri build -- --no-bundle
```
