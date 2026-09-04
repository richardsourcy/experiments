"use client";

import { FormEvent, Fragment, KeyboardEvent, useEffect, useRef, useState } from "react";
import { SOURCY_SYSTEM_PROMPT } from "@/lib/system-prompt";
import type { Override, StudyMessage } from "@/lib/types";

type DisplayMessage = StudyMessage & { image_url?: string; pending?: boolean };
type DebugLog = { id: string; title: string; content: string; createdAt: string; assistantMessageId: string | null };
const SESSION_KEY = "sourcy-routing-study-session";
const DEV_PROMPT_KEY = "sourcy-planner-study-dev-system-prompt-v3";
const VERBOSE_KEY = "sourcy-planner-study-verbose-v1";

function createSessionId() {
  return crypto.randomUUID().replaceAll("-", "");
}

function modelLabel(model: StudyMessage["model_key"]) {
  return model === "terra" ? "Terra" : "Luna";
}

function latencyTooltip(message: DisplayMessage) {
  const total = message.duration_ms || 0;
  const breakdown = message.latency_breakdown;
  if (!breakdown) return `End-to-end: ${(total / 1000).toFixed(2)}s\nA detailed breakdown was not recorded for this earlier response.`;
  const rows = [
    ["Request setup & history", breakdown.requestSetupMs || 0],
    ["Reply model", breakdown.replyModelMs],
    ["Plan generation", breakdown.planningMs],
    ["Question audit", breakdown.auditMs],
    ["Evaluator", breakdown.evaluatorMs],
    ["Research", breakdown.researchMs],
    ["Planner state & app", breakdown.orchestrationOverheadMs || 0],
    ["Response saving", breakdown.responseSavingMs || 0],
  ] as const;
  return [`End-to-end: ${(breakdown.totalMs / 1000).toFixed(2)}s`, ...rows.filter(([, milliseconds]) => milliseconds > 0).map(([label, milliseconds]) => `${label}: ${(milliseconds / 1000).toFixed(2)}s`)].join("\n");
}

export function StudyChat() {
  const [sessionId, setSessionId] = useState("");
  const [messages, setMessages] = useState<DisplayMessage[]>([]);
  const [text, setText] = useState("");
  const [override, setOverride] = useState<Override>("automatic");
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [devModeEnabled, setDevModeEnabled] = useState(false);
  const [devPromptOpen, setDevPromptOpen] = useState(false);
  const [verboseReplies, setVerboseReplies] = useState(false);
  const [debugLogs, setDebugLogs] = useState<DebugLog[]>([]);
  const [initialPlanning, setInitialPlanning] = useState(false);
  const [extendedWait, setExtendedWait] = useState(false);
  const [systemPrompt, setSystemPrompt] = useState(SOURCY_SYSTEM_PROMPT);
  const [image, setImage] = useState<File | null>(null);
  const [status, setStatus] = useState("Ready.");
  const [sending, setSending] = useState(false);
  const [suggestedChoices, setSuggestedChoices] = useState<string[]>([]);
  const fileInput = useRef<HTMLInputElement>(null);
  const bottom = useRef<HTMLDivElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const completedMessageIndex = messages.findIndex((message) => message.routing_reason === "planner_v3_complete");
  const turnsToRfq = completedMessageIndex < 0 ? null : messages.slice(0, completedMessageIndex).filter((message) => message.role === "user").length;

  useEffect(() => {
    const stored = window.localStorage.getItem(SESSION_KEY) || createSessionId();
    window.localStorage.setItem(SESSION_KEY, stored);
    setSessionId(stored);
    fetch(`/api/messages?sessionId=${encodeURIComponent(stored)}`).then(async (response) => response.ok ? response.json() : { messages: [] })
      .then((data) => { setMessages(data.messages || []); setSuggestedChoices(data.suggestedChoices || []); }).catch(() => setStatus("Could not load the previous conversation."));
  }, []);
  useEffect(() => {
    setDevModeEnabled(window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1");
    const savedPrompt = window.localStorage.getItem(DEV_PROMPT_KEY);
    if (savedPrompt) setSystemPrompt(savedPrompt);
    setVerboseReplies(window.localStorage.getItem(VERBOSE_KEY) === "true");
  }, []);
  useEffect(() => {
    if (!devModeEnabled || !verboseReplies || !sessionId) return;
    let stopped = false;
    const refresh = async () => {
      try {
        const response = await fetch(`/api/debug?sessionId=${encodeURIComponent(sessionId)}`, { cache: "no-store" });
        if (!response.ok) return;
        const data = await response.json();
        if (!stopped) setDebugLogs(data.logs || []);
      } catch { /* The visible chat remains usable when the optional trace is unavailable. */ }
    };
    void refresh();
    const interval = window.setInterval(refresh, 2_000);
    return () => { stopped = true; window.clearInterval(interval); };
  }, [devModeEnabled, verboseReplies, sessionId]);
  useEffect(() => { bottom.current?.scrollIntoView({ behavior: "smooth", block: "end" }); }, [messages, sending]);
  useEffect(() => { if (!sending) textarea.current?.focus(); }, [sending]);

  async function send(event?: FormEvent, suggestedAnswer?: string) {
    event?.preventDefault();
    const submittedText = suggestedAnswer ?? text;
    if (sending || !sessionId || (!submittedText.trim() && !image)) return;
    const messageText = submittedText;
    const selectedImage = image;
    const previousChoices = suggestedChoices;
    const isInitialPlan = messages.length === 0;
    setSending(true);
    setInitialPlanning(isInitialPlan);
    setExtendedWait(false);
    setStatus(isInitialPlan ? "Preparing your sourcing plan…" : "Sending…");
    const extendedWaitTimer = window.setTimeout(() => setExtendedWait(true), 4_500);
    const data = new FormData();
    data.set("sessionId", sessionId); data.set("text", submittedText); data.set("override", override);
    if (devModeEnabled) data.set("systemPrompt", systemPrompt);
    if (image) data.set("image", image);
    const preview = selectedImage ? URL.createObjectURL(selectedImage) : undefined;
    const optimisticId = crypto.randomUUID();
    setMessages((current) => [...current, {
      id: optimisticId, session_id: sessionId, ordinal: current.length + 1, role: "user", content: messageText,
      model_key: null, topic_id: null, routing_reason: null, duration_ms: null, attempts: null,
      perceived_duration_ms: null,
      image_object_path: null, image_name: selectedImage?.name || null, image_mime_type: selectedImage?.type || null,
      created_at: new Date().toISOString(), image_url: preview, pending: true,
    }]);
    setText(""); setImage(null); setSuggestedChoices([]); setOverride("automatic");
    try {
      const controller = new AbortController();
      const timeout = window.setTimeout(() => controller.abort(), 90_000);
      const response = await fetch("/api/chat", { method: "POST", body: data, signal: controller.signal });
      window.clearTimeout(timeout);
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || "Response failed.");
      setMessages((current) => [...current.filter((message) => message.id !== optimisticId), { ...payload.userMessage, image_url: preview }, payload.assistantMessage, ...(payload.closingMessage ? [payload.closingMessage] : [])]);
      setSuggestedChoices(payload.suggestedChoices || []);
      setStatus(payload.status || "Ready.");
    } catch (error) {
      if (preview) URL.revokeObjectURL(preview);
      setMessages((current) => current.filter((message) => message.id !== optimisticId));
      setText(messageText);
      setImage(selectedImage);
      setSuggestedChoices(previousChoices);
      setStatus(error instanceof DOMException && error.name === "AbortError" ? "The response took too long. Your message is ready to send again." : error instanceof Error ? error.message : "Response failed.");
    } finally { window.clearTimeout(extendedWaitTimer); setSending(false); setInitialPlanning(false); setExtendedWait(false); }
  }

  function newChat() {
    const next = createSessionId();
    window.localStorage.setItem(SESSION_KEY, next);
    setSessionId(next); setMessages([]); setDebugLogs([]); setInitialPlanning(false); setText(""); setImage(null); setSuggestedChoices([]); setOverride("automatic"); setStatus("New study conversation started.");
    textarea.current?.focus();
  }

  function toggleVerboseReplies() {
    setVerboseReplies((current) => {
      const next = !current;
      window.localStorage.setItem(VERBOSE_KEY, String(next));
      return next;
    });
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void send(); }
  }

  function saveSystemPrompt() {
    const next = systemPrompt.trim();
    if (!next) {
      setStatus("The system prompt cannot be empty.");
      return;
    }
    window.localStorage.setItem(DEV_PROMPT_KEY, next);
    setSystemPrompt(next);
    setDevPromptOpen(false);
    setStatus("Local development system prompt saved.");
    textarea.current?.focus();
  }

  function resetSystemPrompt() {
    window.localStorage.removeItem(DEV_PROMPT_KEY);
    setSystemPrompt(SOURCY_SYSTEM_PROMPT);
    setStatus("Restored the default system prompt.");
  }

  return <main className="study-shell">
    <div className="study-frame">
      <aside className="chat-sidebar">
        <header className="sidebar-heading"><span>Chats</span><span aria-hidden>⋮</span></header>
        <div className="contact-card"><span className="avatar">R</span><span><strong>Richard from Sourcy</strong></span></div>
      </aside>
      <section className="chat-panel">
      <header className="chat-header">
        <div className="chat-person"><span className="avatar">R</span><span><strong>Richard from Sourcy</strong><small>{sending ? "typing…" : "ready to chat"}</small></span></div>
        <div className="chat-actions">
          {devModeEnabled && <button className="dev-mode" type="button" onClick={() => setDevPromptOpen((open) => !open)} disabled={sending} aria-expanded={devPromptOpen}>Dev mode</button>}
          {devModeEnabled && <button className={`verbose-toggle${verboseReplies ? " active" : ""}`} type="button" onClick={toggleVerboseReplies} aria-pressed={verboseReplies}>Verbose replies</button>}
          <button className="new-chat" type="button" onClick={newChat} disabled={sending}>New chat</button>
        </div>
      </header>
      {devModeEnabled && devPromptOpen && <section className="dev-prompt-panel">
        <div><strong>System prompt</strong><p>Local development only. This overrides the default prompt for the next messages you send.</p></div>
        <textarea value={systemPrompt} onChange={(event) => setSystemPrompt(event.target.value)} aria-label="System prompt" spellCheck={false} disabled={sending} />
        <div className="dev-prompt-actions"><button type="button" onClick={resetSystemPrompt} disabled={sending}>Restore default</button><button type="button" onClick={() => setDevPromptOpen(false)} disabled={sending}>Cancel</button><button type="button" onClick={saveSystemPrompt} disabled={sending}>Save system prompt</button></div>
      </section>}
      <div className="message-area" aria-live="polite">
        {messages.length === 0 && <article className="message-row assistant"><div className="message-bubble"><p>Hi, what can I help you source today?</p></div></article>}
        {messages.map((message) => <Fragment key={message.id}>
          <article className={`message-row ${message.role}`}>
            <div className="message-bubble">
              {message.content && <p>{message.content}</p>}
              {message.image_url && <img src={message.image_url} alt={message.image_name || "Uploaded image"} />}
              {message.role === "user" && message.pending && <small className="user-meta">Sending…</small>}
              {message.role === "assistant" && message.routing_reason !== "planner_v3_closing" && <small className="response-meta latency-meta" data-latency-tooltip={latencyTooltip(message)} tabIndex={0}>{message.routing_reason === "planner_v3_fast_path" ? "Plan" : modelLabel(message.model_key)} · {((message.duration_ms || 0) / 1000).toFixed(2)}s{message.perceived_duration_ms == null ? "" : ` (${(message.perceived_duration_ms / 1000).toFixed(2)}s perceived)`} · {message.attempts ?? 1} attempt{message.attempts === 1 ? "" : "s"}</small>}
            </div>
          </article>
          {verboseReplies && message.role === "assistant" && debugLogs.filter((log) => log.assistantMessageId === message.id).map((log) => <article className="message-row assistant debug-log" key={log.id}>
            <div className="message-bubble debug-bubble"><details><summary>{log.title}</summary><pre>{log.content}</pre></details></div>
          </article>)}
        </Fragment>)}
        {sending && initialPlanning && <article className="message-row assistant"><div className="message-bubble planning-progress"><strong>Understanding your request</strong><div className="planning-track"><span /></div><small>Terra is identifying the product and its intended use before planning begins.</small></div></article>}
        {sending && !initialPlanning && extendedWait && <article className="message-row assistant"><div className="message-bubble planning-progress"><strong>Preparing the next step</strong><div className="planning-track"><span /></div><small>Terra may be clarifying your request or building and checking the sourcing questions.</small></div></article>}
        {sending && !initialPlanning && !extendedWait && <article className="message-row assistant"><div className="message-bubble typing"><span></span><span></span><span></span></div></article>}
        {turnsToRfq !== null && <div className="turn-counter" aria-label={`${turnsToRfq} turns to RFQ`}>{turnsToRfq} turn{turnsToRfq === 1 ? "" : "s"} to RFQ</div>}
        <div ref={bottom} />
      </div>
      <form className="composer" onSubmit={send}>
        {image && <div className="attachment-preview"><span>📷 {image.name}</span><button type="button" onClick={() => setImage(null)} aria-label={`Remove ${image.name}`}>×</button></div>}
        {suggestedChoices.length === 3 && !sending && <div className="quick-replies" aria-label="Suggested answers">
          <div>{suggestedChoices.map((choice) => <button type="button" key={choice} onClick={() => void send(undefined, choice)}>{choice}</button>)}</div>
          <span>or</span>
        </div>}
        <div className="message-composer">
          <input ref={fileInput} type="file" accept="image/png,image/jpeg,image/gif,image/webp" hidden onChange={(event) => setImage(event.target.files?.[0] || null)} />
          <button className="attach-button" type="button" onClick={() => fileInput.current?.click()} disabled={sending} aria-label="Attach image" title="Attach image">＋</button>
          <textarea ref={textarea} value={text} onChange={(event) => setText(event.target.value)} onKeyDown={onKeyDown}
            onPaste={(event) => { const pasted = [...event.clipboardData.files].find((file) => file.type.startsWith("image/")); if (pasted) setImage(pasted); }}
            placeholder={suggestedChoices.length === 3 ? "Specify your own answer" : "Message Richard from Sourcy"} rows={1} disabled={sending} />
          <div className="composer-actions">
            <button className="model-switch" type="button" onClick={() => setModelPickerOpen((open) => !open)} disabled={sending} aria-label="Choose the next reply model" title="Choose the next reply model">⇄</button>
            {modelPickerOpen && <div className="model-menu"><p>Next reply model</p><button type="button" onClick={() => { setOverride("automatic"); setModelPickerOpen(false); }} className={override === "automatic" ? "selected" : ""}>Automatic (Terra)</button><button type="button" onClick={() => { setOverride("luna"); setModelPickerOpen(false); }} className={override === "luna" ? "selected" : ""}>Luna</button><button type="button" onClick={() => { setOverride("terra"); setModelPickerOpen(false); }} className={override === "terra" ? "selected" : ""}>Terra</button></div>}
            <button className="send-button" type="submit" disabled={sending || (!text.trim() && !image)} aria-label="Send message">{sending ? "…" : "➤"}</button>
          </div>
        </div>
        <p className="status-line">{status === "Ready." ? "Paste or attach an image · Enter to send · Shift + Enter for a new line" : status}</p>
      </form>
    </section>
    </div>
  </main>;
}
