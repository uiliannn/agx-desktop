import { useEffect, useMemo, useRef, useState } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import {
  AlertTriangle,
  Bot,
  ChevronDown,
  ChevronRight,
  Copy,
  Check,
  Cpu,
  HelpCircle,
  MessageSquare,
  PanelLeft,
  Plus,
  Power,
  RefreshCw,
  Send,
  Sparkles,
  Square,
  Trash2,
  X,
} from "lucide-react";

interface ModelInfo {
  id: string;
  owned_by?: string | null;
}

interface GatewayStatus {
  running: boolean;
  base_url: string;
  models: ModelInfo[];
  error?: string | null;
}

interface AccountStatus {
  logged_in: boolean;
  summary: string;
  email?: string | null;
}

type StreamEvent =
  | { event: "ThinkingDelta"; data: { text: string } }
  | { event: "ContentDelta"; data: { text: string } }
  | { event: "Done" }
  | { event: "Error"; data: { message: string } };

type McpTaskEvent =
  | { event: "Started"; data: { task_id: string; conversation_id: string } }
  | {
      event: "Progress";
      data: {
        task_id: string;
        thoughts: string[];
        statuses: string[];
        preview: string;
      };
    }
  | {
      event: "NeedsApproval";
      data: {
        task_id: string;
        conversation_id: string;
        prompts: unknown[];
        message: string;
      };
    }
  | {
      event: "Completed";
      data: {
        task_id: string;
        conversation_id: string;
        text: string;
        thoughts: string[];
      };
    }
  | { event: "Error"; data: { message: string } };

type TransportMode = "gateway" | "mcp";

interface PendingApproval {
  taskId: string;
  message: string;
  prompts: unknown[];
  resolved?: boolean;
}

interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  thinking?: string;
  statusLine?: string;
  error?: string;
  model?: string;
  mode?: TransportMode;
  approval?: PendingApproval;
}

interface Thread {
  id: string;
  title: string;
  model: string;
  mcpConversationId?: string;
  updatedAt: number;
  messages: ChatMessage[];
}

const STORAGE_KEY = "agx_desktop_threads_v1";
const FALLBACK_MODELS = [
  "gemini-4-neon-xhigh",
  "gemini-4-neon",
  "gemini-4-hydrogen",
  "gemini-auto",
];

const STARTER_PROMPTS = [
  "Explique como funciona o gateway tri-protocolo do agx",
  "Escreva um script Rust assíncrono com tokio e reqwest",
  "Revise minha arquitetura para evitar gargalos de I/O",
];

function createThread(model: string): Thread {
  return {
    id: crypto.randomUUID(),
    title: "Nova conversa",
    model,
    updatedAt: Date.now(),
    messages: [],
  };
}

function loadThreads(): Thread[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function renderFormattedText(
  text: string,
  copiedId: string | null,
  onCopy: (id: string, value: string) => void,
  msgId: string
) {
  const parts = text.split(/(```[\s\S]*?```)/g);
  return parts.map((part, idx) => {
    if (part.startsWith("```") && part.endsWith("```")) {
      const inner = part.slice(3, -3);
      const nl = inner.indexOf("\n");
      const lang = nl >= 0 ? inner.slice(0, nl).trim() : "";
      const code = nl >= 0 ? inner.slice(nl + 1) : inner;
      const blockId = `${msgId}-code-${idx}`;
      return (
        <div className="code-block" key={blockId}>
          <div className="code-header">
            <span>{lang || "code"}</span>
            <button
              className="mini-btn"
              onClick={() => onCopy(blockId, code)}
              title="Copiar código"
            >
              {copiedId === blockId ? <Check size={12} /> : <Copy size={12} />}
              {copiedId === blockId ? "Copiado" : "Copiar"}
            </button>
          </div>
          <pre>
            <code>{code}</code>
          </pre>
        </div>
      );
    }

    const inlineParts = part.split(/(`[^`]+`)/g);
    return (
      <span key={`${msgId}-txt-${idx}`}>
        {inlineParts.map((seg, sIdx) =>
          seg.startsWith("`") && seg.endsWith("`") && seg.length > 2 ? (
            <code className="inline-code" key={sIdx}>
              {seg.slice(1, -1)}
            </code>
          ) : (
            seg
          )
        )}
      </span>
    );
  });
}

export function App() {
  const [threads, setThreads] = useState<Thread[]>(() => {
    const saved = loadThreads();
    return saved.length > 0 ? saved : [createThread(FALLBACK_MODELS[0])];
  });
  const [activeId, setActiveId] = useState<string>(() => threads[0].id);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [mode, setMode] = useState<TransportMode>("gateway");
  const [gateway, setGateway] = useState<GatewayStatus>({
    running: false,
    base_url: "http://127.0.0.1:18080",
    models: [],
  });
  const [account, setAccount] = useState<AccountStatus | null>(null);
  const [gatewayBusy, setGatewayBusy] = useState(false);
  const [input, setInput] = useState("");
  const [isStreaming, setIsStreaming] = useState(false);
  const [expandedThinking, setExpandedThinking] = useState<Record<string, boolean>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const [helpTab, setHelpTab] = useState<"gateway" | "mcp" | "troubleshooting">("gateway");

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const activeThread = useMemo(
    () => threads.find((t) => t.id === activeId) ?? threads[0],
    [threads, activeId]
  );

  const availableModels = useMemo(() => {
    if (gateway.models.length > 0) {
      return gateway.models.map((m) => m.id);
    }
    return FALLBACK_MODELS;
  }, [gateway.models]);

  useEffect(() => {
    const delay = isStreaming ? 600 : 80;
    const timer = setTimeout(() => {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(threads));
      } catch {
        // Ignore storage quota errors
      }
    }, delay);
    return () => clearTimeout(timer);
  }, [threads, isStreaming]);

  useEffect(() => {
    scrollRef.current?.scrollTo({
      top: scrollRef.current.scrollHeight,
      behavior: "smooth",
    });
  }, [activeThread?.messages.length, isStreaming]);

  useEffect(() => {
    let mounted = true;
    async function bootstrap() {
      try {
        const acc = await invoke<AccountStatus>("get_agx_status");
        if (mounted) setAccount(acc);
      } catch {
        // Ignore status failure on boot
      }

      setGatewayBusy(true);
      try {
        const gw = await invoke<GatewayStatus>("ensure_gateway_running");
        if (mounted) setGateway(gw);
      } catch (err) {
        if (mounted) {
          setGateway((prev) => ({
            ...prev,
            running: false,
            error: String(err),
          }));
        }
      } finally {
        if (mounted) setGatewayBusy(false);
      }
    }
    bootstrap();
    return () => {
      mounted = false;
    };
  }, []);

  async function refreshStatus() {
    setGatewayBusy(true);
    try {
      const [gw, acc] = await Promise.all([
        invoke<GatewayStatus>("get_gateway_status"),
        invoke<AccountStatus>("get_agx_status"),
      ]);
      setGateway(gw);
      setAccount(acc);
    } finally {
      setGatewayBusy(false);
    }
  }

  async function toggleGateway() {
    setGatewayBusy(true);
    try {
      const next = gateway.running
        ? await invoke<GatewayStatus>("stop_gateway")
        : await invoke<GatewayStatus>("ensure_gateway_running");
      setGateway(next);
    } catch (err) {
      setGateway((prev) => ({ ...prev, error: String(err) }));
    } finally {
      setGatewayBusy(false);
    }
  }

  function handleNewChat() {
    const next = createThread(activeThread?.model || availableModels[0]);
    setThreads((prev) => [next, ...prev]);
    setActiveId(next.id);
    setInput("");
  }

  function handleDeleteThread(id: string, e: React.MouseEvent) {
    e.stopPropagation();
    setThreads((prev) => {
      const filtered = prev.filter((t) => t.id !== id);
      if (filtered.length === 0) {
        const fresh = createThread(availableModels[0]);
        setActiveId(fresh.id);
        return [fresh];
      }
      if (activeId === id) {
        setActiveId(filtered[0].id);
      }
      return filtered;
    });
  }

  function handleModelChange(model: string) {
    setThreads((prev) =>
      prev.map((t) => (t.id === activeThread.id ? { ...t, model } : t))
    );
  }

  function handleCopy(id: string, value: string) {
    navigator.clipboard.writeText(value);
    setCopiedId(id);
    setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1500);
  }

  async function handleStop() {
    try {
      if (mode === "mcp") {
        await invoke("mcp_cancel_task");
      } else {
        await invoke("cancel_chat_stream");
      }
    } catch {
      // Ignore cancel error
    }
    setIsStreaming(false);
  }

  function attachMcpHandlers(
    threadId: string,
    assistantMsgId: string,
    channel: Channel<McpTaskEvent>
  ) {
    channel.onmessage = (evt) => {
      if (evt.event === "Started") {
        const { task_id, conversation_id } = evt.data;
        setThreads((prev) =>
          prev.map((t) =>
            t.id !== threadId
              ? t
              : {
                  ...t,
                  mcpConversationId: conversation_id || t.mcpConversationId,
                  messages: t.messages.map((m) =>
                    m.id === assistantMsgId
                      ? { ...m, statusLine: `Task ${task_id} iniciada...` }
                      : m
                  ),
                }
          )
        );
      } else if (evt.event === "Progress") {
        const { thoughts, statuses, preview } = evt.data;
        setThreads((prev) =>
          prev.map((t) =>
            t.id !== threadId
              ? t
              : {
                  ...t,
                  messages: t.messages.map((m) =>
                    m.id === assistantMsgId
                      ? {
                          ...m,
                          thinking: thoughts.join("\n"),
                          statusLine: statuses[statuses.length - 1] || m.statusLine,
                          content: preview || m.content,
                        }
                      : m
                  ),
                }
          )
        );
      } else if (evt.event === "NeedsApproval") {
        const { task_id, conversation_id, prompts, message } = evt.data;
        setThreads((prev) =>
          prev.map((t) =>
            t.id !== threadId
              ? t
              : {
                  ...t,
                  mcpConversationId: conversation_id || t.mcpConversationId,
                  messages: t.messages.map((m) =>
                    m.id === assistantMsgId
                      ? {
                          ...m,
                          statusLine: undefined,
                          approval: {
                            taskId: task_id,
                            message,
                            prompts,
                            resolved: false,
                          },
                        }
                      : m
                  ),
                }
          )
        );
        setIsStreaming(false);
      } else if (evt.event === "Completed") {
        const { conversation_id, text, thoughts } = evt.data;
        setThreads((prev) =>
          prev.map((t) =>
            t.id !== threadId
              ? t
              : {
                  ...t,
                  mcpConversationId: conversation_id || t.mcpConversationId,
                  messages: t.messages.map((m) =>
                    m.id === assistantMsgId
                      ? {
                          ...m,
                          content: text,
                          thinking: thoughts.join("\n"),
                          statusLine: undefined,
                        }
                      : m
                  ),
                }
          )
        );
        setIsStreaming(false);
      } else if (evt.event === "Error") {
        setThreads((prev) =>
          prev.map((t) =>
            t.id !== threadId
              ? t
              : {
                  ...t,
                  messages: t.messages.map((m) =>
                    m.id === assistantMsgId
                      ? { ...m, error: evt.data.message, statusLine: undefined }
                      : m
                  ),
                }
          )
        );
        setIsStreaming(false);
      }
    };
  }

  async function handleApprovalDecision(
    msgId: string,
    taskId: string,
    confirmed: boolean
  ) {
    if (isStreaming) return;
    const threadId = activeThread.id;
    setThreads((prev) =>
      prev.map((t) =>
        t.id !== threadId
          ? t
          : {
              ...t,
              messages: t.messages.map((m) =>
                m.id === msgId && m.approval
                  ? {
                      ...m,
                      statusLine: confirmed
                        ? "Confirmação enviada, retomando..."
                        : "Recusa enviada...",
                      approval: { ...m.approval, resolved: true },
                    }
                  : m
              ),
            }
      )
    );

    setIsStreaming(true);
    const channel = new Channel<McpTaskEvent>();
    attachMcpHandlers(threadId, msgId, channel);

    try {
      await invoke("mcp_reply_approval", {
        taskId,
        actionChoice: confirmed ? "Allow" : "Deny",
        userConfirmed: confirmed,
        onEvent: channel,
      });
    } catch (err) {
      setThreads((prev) =>
        prev.map((t) =>
          t.id !== threadId
            ? t
            : {
                ...t,
                messages: t.messages.map((m) =>
                  m.id === msgId ? { ...m, error: String(err) } : m
                ),
              }
        )
      );
    } finally {
      setIsStreaming(false);
    }
  }

  async function sendMessage(overrideText?: string) {
    const text = (overrideText ?? input).trim();
    if (!text || isStreaming) return;

    if (mode === "gateway" && !gateway.running) {
      setGatewayBusy(true);
      try {
        const gw = await invoke<GatewayStatus>("ensure_gateway_running");
        setGateway(gw);
        if (!gw.running) return;
      } finally {
        setGatewayBusy(false);
      }
    }

    const threadId = activeThread.id;
    const selectedModel = activeThread.model || availableModels[0];
    const userMsg: ChatMessage = {
      id: crypto.randomUUID(),
      role: "user",
      content: text,
    };
    const assistantMsgId = crypto.randomUUID();
    const assistantMsg: ChatMessage = {
      id: assistantMsgId,
      role: "assistant",
      content: "",
      thinking: "",
      model: selectedModel,
      mode,
      statusLine: mode === "mcp" ? "Despachando tarefa via agx_task_start..." : undefined,
    };

    const historyForApi = [...activeThread.messages, userMsg].map((m) => ({
      role: m.role,
      content: m.content,
    }));

    setThreads((prev) =>
      prev.map((t) => {
        if (t.id !== threadId) return t;
        const nextTitle =
          t.messages.length === 0
            ? text.slice(0, 42) + (text.length > 42 ? "..." : "")
            : t.title;
        return {
          ...t,
          title: nextTitle,
          updatedAt: Date.now(),
          messages: [...t.messages, userMsg, assistantMsg],
        };
      })
    );

    if (!overrideText) setInput("");
    if (textareaRef.current) textareaRef.current.style.height = "auto";
    setIsStreaming(true);
    setExpandedThinking((prev) => ({ ...prev, [assistantMsgId]: true }));

    if (mode === "mcp") {
      const channel = new Channel<McpTaskEvent>();
      attachMcpHandlers(threadId, assistantMsgId, channel);
      try {
        await invoke("mcp_run_task", {
          model: selectedModel,
          conversationId: activeThread.mcpConversationId ?? null,
          prompt: text,
          onEvent: channel,
        });
      } catch (err) {
        setThreads((prev) =>
          prev.map((t) =>
            t.id !== threadId
              ? t
              : {
                  ...t,
                  messages: t.messages.map((m) =>
                    m.id === assistantMsgId
                      ? { ...m, error: String(err), statusLine: undefined }
                      : m
                  ),
                }
          )
        );
      } finally {
        setIsStreaming(false);
      }
      return;
    }

    const channel = new Channel<StreamEvent>();
    channel.onmessage = (evt) => {
      if (evt.event === "ThinkingDelta") {
        setThreads((prev) =>
          prev.map((t) =>
            t.id !== threadId
              ? t
              : {
                  ...t,
                  messages: t.messages.map((m) =>
                    m.id === assistantMsgId
                      ? { ...m, thinking: (m.thinking ?? "") + evt.data.text }
                      : m
                  ),
                }
          )
        );
      } else if (evt.event === "ContentDelta") {
        setThreads((prev) =>
          prev.map((t) =>
            t.id !== threadId
              ? t
              : {
                  ...t,
                  messages: t.messages.map((m) =>
                    m.id === assistantMsgId
                      ? { ...m, content: m.content + evt.data.text }
                      : m
                  ),
                }
          )
        );
      } else if (evt.event === "Error") {
        setThreads((prev) =>
          prev.map((t) =>
            t.id !== threadId
              ? t
              : {
                  ...t,
                  messages: t.messages.map((m) =>
                    m.id === assistantMsgId
                      ? { ...m, error: evt.data.message }
                      : m
                  ),
                }
          )
        );
        setIsStreaming(false);
      } else if (evt.event === "Done") {
        setIsStreaming(false);
      }
    };

    try {
      await invoke("send_chat_stream", {
        model: selectedModel,
        messages: historyForApi,
        onEvent: channel,
      });
    } catch (err) {
      setThreads((prev) =>
        prev.map((t) =>
          t.id !== threadId
            ? t
            : {
                ...t,
                messages: t.messages.map((m) =>
                  m.id === assistantMsgId ? { ...m, error: String(err) } : m
                ),
              }
        )
      );
    } finally {
      setIsStreaming(false);
    }
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  }

  function handleTextareaChange(e: React.ChangeEvent<HTMLTextAreaElement>) {
    setInput(e.target.value);
    e.target.style.height = "auto";
    e.target.style.height = `${Math.min(e.target.scrollHeight, 180)}px`;
  }

  return (
    <div className="app-shell">
      <aside className={`sidebar ${sidebarOpen ? "" : "collapsed"}`}>
        <div className="sidebar-header">
          <div className="brand-row">
            <div className="brand">
              <Sparkles size={17} color="#818cf8" />
              <span>AGX Desktop</span>
            </div>
            <span className="brand-badge">Tauri</span>
          </div>
          <button className="new-chat-btn" onClick={handleNewChat}>
            <Plus size={15} />
            Nova conversa
          </button>
        </div>

        <div className="thread-list">
          {threads.map((t) => (
            <div
              key={t.id}
              className={`thread-item ${t.id === activeThread.id ? "active" : ""}`}
              onClick={() => setActiveId(t.id)}
            >
              <span className="thread-title">{t.title}</span>
              <button
                className="thread-delete"
                onClick={(e) => handleDeleteThread(t.id, e)}
                title="Excluir conversa"
              >
                <Trash2 size={13} />
              </button>
            </div>
          ))}
        </div>

        <div className="sidebar-footer">
          <div className="status-card">
            <div className="status-row">
              <div className="status-indicator">
                <span className={`dot ${gateway.running ? "online" : "offline"}`} />
                <span>{gateway.running ? "Gateway Online" : "Gateway Offline"}</span>
              </div>
              <div style={{ display: "flex", gap: 4 }}>
                <button
                  className="mini-btn"
                  onClick={refreshStatus}
                  disabled={gatewayBusy}
                  title="Atualizar status"
                >
                  <RefreshCw size={11} />
                </button>
                <button
                  className="mini-btn"
                  onClick={toggleGateway}
                  disabled={gatewayBusy}
                  title={gateway.running ? "Parar gateway" : "Iniciar gateway"}
                >
                  <Power size={11} />
                  {gateway.running ? "Parar" : "Iniciar"}
                </button>
              </div>
            </div>
            <div className="account-meta">
              {account?.logged_in
                ? `Conta: ${account.email || "autenticada"}`
                : "Sessão não verificada"}
            </div>
            {gateway.error && !gateway.running && (
              <div className="account-meta" style={{ color: "#fca5a5" }}>
                {gateway.error}
              </div>
            )}
          </div>
        </div>
      </aside>

      <main className="main-pane">
        <header className="topbar">
          <div className="topbar-left">
            <button
              className="icon-btn"
              onClick={() => setSidebarOpen((v) => !v)}
              title="Alternar barra lateral"
            >
              <PanelLeft size={18} />
            </button>
            <select
              className="model-select"
              value={activeThread.model}
              onChange={(e) => handleModelChange(e.target.value)}
              disabled={isStreaming}
            >
              {availableModels.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>

            <div className="mode-switch" title="Alternar modo de execução">
              <button
                className={`mode-btn ${mode === "gateway" ? "active" : ""}`}
                onClick={() => setMode("gateway")}
                disabled={isStreaming}
              >
                <MessageSquare size={13} />
                Gateway
              </button>
              <button
                className={`mode-btn ${mode === "mcp" ? "active" : ""}`}
                onClick={() => setMode("mcp")}
                disabled={isStreaming}
              >
                <Cpu size={13} />
                MCP Agent
              </button>
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <div className="gateway-pill">
              {mode === "mcp"
                ? activeThread.mcpConversationId || "agx mcp-serve"
                : gateway.base_url.replace("http://", "")}
            </div>
            <button
              className="mini-btn"
              onClick={() => {
                setHelpTab(mode === "mcp" ? "mcp" : "gateway");
                setHelpOpen(true);
              }}
              title="Como usar o Gateway e o MCP"
            >
              <HelpCircle size={13} />
              Como usar
            </button>
          </div>
        </header>

        <div className="messages-scroll" ref={scrollRef}>
          <div className="messages-inner">
            {activeThread.messages.length === 0 ? (
              <div className="empty-state">
                <div className="empty-icon">
                  <Bot size={24} />
                </div>
                <h2>Pronto para conversar via AGX</h2>
                <p>
                  {mode === "mcp"
                    ? "Modo MCP Agent ativo: despacha tarefas longas via agx_task_start / agx_task_status com suporte a aprovação 154."
                    : "Conectado ao seu gateway local com streaming em tempo real e painel de raciocínio (Thinking)."}
                </p>
                <div className="prompt-chips">
                  {STARTER_PROMPTS.map((p) => (
                    <button
                      key={p}
                      className="chip"
                      onClick={() => sendMessage(p)}
                    >
                      {p}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              activeThread.messages.map((msg) => {
                if (msg.role === "user") {
                  return (
                    <div className="msg-row user" key={msg.id}>
                      <div className="msg-role-label">Você</div>
                      <div className="user-bubble">{msg.content}</div>
                    </div>
                  );
                }

                const hasThinking = Boolean(msg.thinking && msg.thinking.trim().length > 0);
                const isThinkingOpen = expandedThinking[msg.id] ?? false;

                return (
                  <div className="msg-row assistant" key={msg.id}>
                    <div className="msg-role-label">
                      <Sparkles size={12} color="#818cf8" />
                      <span>
                        {msg.model || activeThread.model}
                        {msg.mode === "mcp" ? " · MCP" : ""}
                      </span>
                    </div>
                    <div className="assistant-card">
                      {hasThinking && (
                        <div className="thinking-box">
                          <button
                            className="thinking-toggle"
                            onClick={() =>
                              setExpandedThinking((prev) => ({
                                ...prev,
                                [msg.id]: !isThinkingOpen,
                              }))
                            }
                          >
                            <span>∴ Thinking</span>
                            {isThinkingOpen ? (
                              <ChevronDown size={14} />
                            ) : (
                              <ChevronRight size={14} />
                            )}
                          </button>
                          {isThinkingOpen && (
                            <div className="thinking-body">{msg.thinking}</div>
                          )}
                        </div>
                      )}

                      {msg.statusLine && (
                        <div style={{ color: "var(--accent-hover)", fontSize: 12 }}>
                          {msg.statusLine}
                        </div>
                      )}

                      {msg.approval && !msg.approval.resolved && (
                        <div className="approval-card">
                          <div className="approval-title">
                            <AlertTriangle size={15} />
                            <span>Confirmação necessária (MCP 154)</span>
                          </div>
                          <div className="approval-details">
                            {msg.approval.prompts.length > 0
                              ? JSON.stringify(msg.approval.prompts, null, 2)
                              : msg.approval.message}
                          </div>
                          <div className="approval-actions">
                            <button
                              className="approve-btn"
                              onClick={() =>
                                handleApprovalDecision(
                                  msg.id,
                                  msg.approval!.taskId,
                                  true
                                )
                              }
                            >
                              Aprovar e Continuar
                            </button>
                            <button
                              className="mini-btn"
                              onClick={() =>
                                handleApprovalDecision(
                                  msg.id,
                                  msg.approval!.taskId,
                                  false
                                )
                              }
                            >
                              Recusar
                            </button>
                          </div>
                        </div>
                      )}

                      {msg.content ? (
                        <div className="assistant-content">
                          {renderFormattedText(msg.content, copiedId, handleCopy, msg.id)}
                        </div>
                      ) : !msg.error && !msg.approval ? (
                        <div style={{ color: "var(--text-muted)", fontSize: 13 }}>
                          {msg.mode === "mcp"
                            ? "Aguardando agente MCP..."
                            : "Gerando resposta..."}
                        </div>
                      ) : null}

                      {msg.error && <div className="error-banner">{msg.error}</div>}

                      {msg.content && (
                        <div className="msg-actions">
                          <button
                            className="mini-btn"
                            onClick={() => handleCopy(msg.id, msg.content)}
                          >
                            {copiedId === msg.id ? (
                              <Check size={12} />
                            ) : (
                              <Copy size={12} />
                            )}
                            {copiedId === msg.id ? "Copiado" : "Copiar resposta"}
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>

        <div className="composer-wrap">
          <div className="composer-box">
            <textarea
              ref={textareaRef}
              className="composer-input"
              rows={1}
              placeholder={
                mode === "mcp"
                  ? "Descreva a tarefa para o MCP Agent (agx_task_start)..."
                  : "Digite sua mensagem... (Enter envia, Shift+Enter quebra linha)"
              }
              value={input}
              onChange={handleTextareaChange}
              onKeyDown={handleKeyDown}
              disabled={isStreaming}
            />
            {isStreaming ? (
              <button className="stop-btn" onClick={handleStop}>
                <Square size={14} />
                Parar
              </button>
            ) : (
              <button
                className="send-btn"
                onClick={() => sendMessage()}
                disabled={!input.trim()}
              >
                <Send size={14} />
                Enviar
              </button>
            )}
          </div>
          <div className="composer-hint">
            <span>
              Modo: {mode === "mcp" ? "MCP Agent (agx_task_start)" : "Gateway HTTP/SSE"} ·{" "}
              {activeThread.model}
            </span>
            <span>{gateway.running ? "Gateway conectado" : "Gateway parado"}</span>
          </div>
        </div>
      </main>

      {helpOpen && (
        <div className="modal-backdrop" onClick={() => setHelpOpen(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>
                <HelpCircle size={17} color="#818cf8" />
                Guia de Uso — AGX Desktop
              </h3>
              <button
                className="icon-btn"
                onClick={() => setHelpOpen(false)}
                title="Fechar"
              >
                <X size={16} />
              </button>
            </div>

            <div className="modal-tabs">
              <button
                className={`mode-btn ${helpTab === "gateway" ? "active" : ""}`}
                onClick={() => setHelpTab("gateway")}
              >
                <MessageSquare size={13} />
                Modo Gateway
              </button>
              <button
                className={`mode-btn ${helpTab === "mcp" ? "active" : ""}`}
                onClick={() => setHelpTab("mcp")}
              >
                <Cpu size={13} />
                Modo MCP Agent
              </button>
              <button
                className={`mode-btn ${helpTab === "troubleshooting" ? "active" : ""}`}
                onClick={() => setHelpTab("troubleshooting")}
              >
                <AlertTriangle size={13} />
                Solução de Problemas
              </button>
            </div>

            <div className="modal-body">
              {helpTab === "gateway" && (
                <>
                  <div className="guide-section">
                    <h4>1. Modo Gateway (HTTP / SSE)</h4>
                    <ul>
                      <li>
                        <strong>Finalidade:</strong> uso interativo direto em sessões de chat e consultas rápidas pela interface.
                      </li>
                      <li>
                        <strong>Endpoint local:</strong> o app conecta em <code>http://127.0.0.1:18080/v1</code> (iniciado automaticamente ou pelo botão <strong>Iniciar / Parar</strong> na barra lateral).
                      </li>
                      <li>
                        <strong>Seletor de modelo:</strong> escolha o modelo ativo (ex.: <code>gemini-4-neon-xhigh</code>, <code>gemini-4-neon</code>, <code>gemini-4-hydrogen</code>) no topo antes de enviar.
                      </li>
                      <li>
                        <strong>Painel de raciocínio (∴ Thinking):</strong> exibe em tempo real via streaming SSE as etapas de raciocínio antes da resposta final.
                      </li>
                    </ul>
                  </div>
                  <div className="guide-section">
                    <h4>Atalhos do Chat</h4>
                    <ul>
                      <li><code>Enter</code> envia a mensagem; <code>Shift + Enter</code> quebra linha.</li>
                      <li>Clique em <strong>Parar</strong> para cancelar o streaming a qualquer momento.</li>
                    </ul>
                  </div>
                </>
              )}

              {helpTab === "mcp" && (
                <>
                  <div className="guide-section">
                    <h4>2. Modo MCP Agent (agx mcp-serve)</h4>
                    <ul>
                      <li>
                        <strong>Finalidade:</strong> execução autônoma e assíncrona de tarefas longas ou com múltiplas etapas via protocolo MCP.
                      </li>
                      <li>
                        <strong>Como usar no app:</strong> alterne para <strong>MCP Agent</strong> no seletor do topo e envie sua tarefa normalmente. O app inicia <code>agx mcp-serve</code> em segundo plano.
                      </li>
                      <li>
                        <strong>Fluxo automático:</strong> o backend chama <code>agx_task_start</code>, preserva o <code>conversation_id</code> na conversa e acompanha o progresso via polling de <code>agx_task_status</code>.
                      </li>
                      <li>
                        <strong>Cartões de aprovação (154):</strong> quando uma ação sensível exigir confirmação, um cartão amarelo aparecerá com os detalhes e os botões <strong>Aprovar e Continuar</strong> ou <strong>Recusar</strong> (<code>agx_task_reply</code>).
                      </li>
                    </ul>
                  </div>
                </>
              )}

              {helpTab === "troubleshooting" && (
                <div className="guide-section">
                  <h4>3. Solução de Problemas Comuns</h4>
                  <ul>
                    <li>
                      <strong>Sessão expirada ou erro de autenticação:</strong> execute <code>agx login</code> no terminal para renovar os cookies e clique no botão de atualizar status na barra lateral.
                    </li>
                    <li>
                      <strong>Gateway offline ou porta ocupada:</strong> execute <code>agx status</code> no terminal para verificar se o processo está ativo e autenticado em <code>127.0.0.1:18080</code>.
                    </li>
                    <li>
                      <strong>Tarefa MCP aguardando ação:</strong> verifique se há um cartão de aprovação pendente na conversa esperando clique em <strong>Aprovar e Continuar</strong> ou <strong>Recusar</strong>.
                    </li>
                    <li>
                      <strong>Usar em outros clientes (DeepSeek Harness / Antigravity):</strong> registre <code>agx mcp-serve</code> como servidor MCP <code>stdio</code> ou aponte clientes OpenAI-compatíveis para <code>http://127.0.0.1:18080/v1</code>.
                    </li>
                  </ul>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default App;
