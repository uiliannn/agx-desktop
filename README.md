<div align="center">
  <img src="assets/logo.svg" width="84" height="84" alt="agx logo" />
  <br/>
  <strong>AGX + AGX Desktop</strong> · <strong>Gemini Web Pool, Gateway Tri-Protocolo, MCP &amp; App Desktop</strong>
  <p>
    <a href="README.md"><strong>Português (Brasil)</strong></a> ·
    <a href="README.en.md">English</a> ·
    <a href="AI_INSTALL.md">Instalação por IA (1-Click)</a>
  </p>
  <p>
    Baseado na ideia inicial e no projeto original <a href="https://github.com/xsser/agx"><strong>xsser/agx</strong></a>, expandido com cliente desktop nativo em <strong>Tauri v2 (Rust + React)</strong>, suporte aprimorado para <strong>Windows</strong> e idioma <strong>pt-BR</strong> embutido como padrão.
  </p>
</div>

---

## Origem e Créditos

Este repositório parte da ideia inicial e da arquitetura criada por **[xsser/agx](https://github.com/xsser/agx)** (que transforma o pool do Gemini Web Agent em um gateway local OpenAI/Anthropic/Vertex, servidor MCP e TUI).

Sobre essa base, este monorepo reúne:
- **`src/`, `bin/`, `scripts/`**: núcleo CLI, Gateway HTTP/SSE e servidor MCP `agx` com **`pt-BR` embutido como idioma padrão**, UTF-8 forçado no `agx mcp-serve` no Windows e registro de tracebacks em `mcp-serve.log`.
- **`desktop/`**: aplicativo desktop **AGX Desktop** construído em **Tauri v2 + Rust + React + TypeScript** (detalhes também em [`desktop/README.md`](desktop/README.md)).

> [!TIP]
> **Instalação direta por IAs:** Quer que uma IA (Antigravity, Claude Code, Cursor, Codex, DeepSeek Harness) instale e configure tudo automaticamente? Use o guia dedicado em **[`AI_INSTALL.md`](AI_INSTALL.md)**.

---

## Estrutura do Repositório

```text
agx/
├── src/          # Código-fonte Python do CLI, Gateway e MCP
├── bin/          # Binário empacotado (agx e agx.sh)
├── scripts/      # Empacotador determinístico (pack.py)
├── desktop/      # Aplicativo Desktop (Tauri v2 + Rust + React/TS)
├── AI_INSTALL.md # Guia de instalação automática para agentes de IA
├── README.en.md  # Versão em inglês do README
└── docs/         # Documentação multilíngue original
```

---

## Instalação Rápida (Windows / macOS / Linux)

### 1. Instalar o `agx` CLI

**Windows (PowerShell):**
```powershell
New-Item -ItemType Directory -Force -Path "$env:USERPROFILE\.local\bin" | Out-Null
Copy-Item -Force ".\bin\agx" "$env:USERPROFILE\.local\bin\agx"
Set-Content -Path "$env:USERPROFILE\.local\bin\agx.cmd" -Value "@echo off`r`npython `"%~dp0agx`" %*" -Encoding Ascii
agx --help
```
*(Certifique-se de que `%USERPROFILE%\.local\bin` esteja no `PATH`.)*

**macOS / Linux:**
```bash
./install.sh
agx --help
```

### 2. Autenticar (`agx login`)
```bash
agx login
agx status
```
Se o navegador não for detectado automaticamente, copie uma requisição para `gemini.google.com` via DevTools (`Copy -> Copy as cURL`) com o `agx login` aberto.

> O `agx` já inicia em **Português (`pt-BR`)** por padrão. Para alternar para outro idioma (`en`, `es`, `fr`, `de`, `ja`, `ko`, `zh-CN`, `zh-TW`): `agx lang <codigo>`.

---

## Usando o AGX Desktop (`desktop/`)

O aplicativo desktop em Tauri v2 oferece dois modos integrados na mesma janela:

- **Modo Gateway (`http://127.0.0.1:18080/v1`)**:
  - Inicia o `agx gateway start --daemon` automaticamente em segundo plano ao abrir.
  - Streaming SSE em tempo real com painel retrátil **`∴ Thinking`** (`reasoning_content`) e seletor dinâmico de modelos.
- **Modo MCP Agent (`agx mcp-serve`)**:
  - Executa `agx mcp-serve` via `stdio` (`PYTHONUTF8=1`, `kill_on_drop(true)`).
  - Despacha tarefas assíncronas (`agx_task_start`), faz polling em `agx_task_status` e exibe cartões interativos de aprovação **`154`** (`agx_task_reply`).
- **Menu integrado `Como usar`**: guia rápido dentro do próprio app explicando Gateway, MCP Agent e solução de problemas.

### Pré-requisitos e execução
- [Rust](https://rustup.rs/), [Node.js](https://nodejs.org/) e `agx` autenticado (`agx login`).

```powershell
cd desktop
npm install
npm run tauri dev                  # Modo desenvolvimento
npm run tauri build -- --no-bundle # Gera o executável release (src-tauri/target/release/agx-desktop.exe)
```

---

## Usando como Gateway Local ou Servidor MCP

### Gateway HTTP/SSE (OpenAI / Anthropic / Vertex)
```bash
agx gateway start --daemon   # Sobe em http://127.0.0.1:18080/v1
agx connect --show-secrets   # Exibe Base URL, API Key e modelos disponíveis
```

### Servidor MCP (`stdio`)
Registre o servidor `"agx"` no cliente MCP de sua preferência:

- **Antigravity (`~/.gemini/config/mcp_config.json`)**:
  ```json
  {
    "mcpServers": {
      "agx": {
        "command": "python",
        "args": ["C:\\Users\\SEU_USUARIO\\.local\\bin\\agx", "mcp-serve"]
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
          - C:\Users\SEU_USUARIO\.local\bin\agx
          - mcp-serve
        toolCallTimeoutMs: 300000
  ```

---

## Outros Recursos do `agx`

- **TUI no terminal:** execute `agx` para abrir a interface interativa completa (`agx resume` para retomar conversas).
- **MCP remoto via Tailscale Funnel:** `agx mcp-http start --daemon --idle-timeout 60`, `agx mcp-http funnel on` e `agx mcp-http token --ttl 30m`.
- **Reempacotar binários após editar `src/`:** `python -B scripts/pack.py`.
