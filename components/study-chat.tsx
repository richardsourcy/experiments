"use client";

import { FormEvent, KeyboardEvent, useEffect, useRef, useState } from "react";
import type { Override, StudyMessage } from "@/lib/types";

type DisplayMessage = StudyMessage & { image_url?: string };
const SESSION_KEY = "sourcy-routing-study-session";

function createSessionId() {
  return crypto.randomUUID().replaceAll("-", "");
}

function modelLabel(model: StudyMessage["model_key"]) {
  return model === "terra" ? "Terra" : "Luna";
}

export function StudyChat() {
  const [sessionId, setSessionId] = useState("");
  const [messages, setMessages] = useState<DisplayMessage[]>([]);
  const [text, setText] = useState("");
  const [override, setOverride] = useState<Override>("automatic");
  const [image, setImage] = useState<File | null>(null);
  const [status, setStatus] = useState("Ready.");
  const [sending, setSending] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const bottom = useRef<HTMLDivElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const stored = window.localStorage.getItem(SESSION_KEY) || createSessionId();
    window.localStorage.setItem(SESSION_KEY, stored);
    setSessionId(stored);
    fetch(`/api/messages?sessionId=${encodeURIComponent(stored)}`).then(async (response) => response.ok ? response.json() : { messages: [] })
      .then((data) => setMessages(data.messages || [])).catch(() => setStatus("Could not load the previous conversation."));
  }, []);
  useEffect(() => { bottom.current?.scrollIntoView({ behavior: "smooth", block: "end" }); }, [messages, sending]);
  useEffect(() => { if (!sending) textarea.current?.focus(); }, [sending]);

  async function send(event?: FormEvent) {
    event?.preventDefault();
    if (sending || !sessionId || (!text.trim() && !image)) return;
    setSending(true);
    setStatus("Sending…");
    const data = new FormData();
    data.set("sessionId", sessionId); data.set("text", text); data.set("override", override);
    if (image) data.set("image", image);
    const preview = image ? URL.createObjectURL(image) : undefined;
    try {
      const response = await fetch("/api/chat", { method: "POST", body: data });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || "Response failed.");
      setMessages((current) => [...current, { ...payload.userMessage, image_url: preview }, payload.assistantMessage]);
      setText(""); setImage(null); setOverride("automatic"); setStatus(payload.status || "Ready.");
    } catch (error) {
      if (preview) URL.revokeObjectURL(preview);
      setStatus(error instanceof Error ? error.message : "Response failed.");
    } finally { setSending(false); }
  }

  function newChat() {
    const next = createSessionId();
    window.localStorage.setItem(SESSION_KEY, next);
    setSessionId(next); setMessages([]); setText(""); setImage(null); setOverride("automatic"); setStatus("New study conversation started.");
    textarea.current?.focus();
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void send(); }
  }

  return <main className="study-shell">
    <aside className="chat-sidebar">
      <header className="sidebar-heading"><span>Chats</span><span aria-hidden>⋮</span></header>
      <div className="contact-card"><span className="avatar">R</span><span><strong>Richard from Sourcy</strong><small>Guided sourcing conversation</small></span></div>
    </aside>
    <section className="chat-panel">
      <header className="chat-header">Richard from Sourcy</header>
      <div className="message-area" aria-live="polite">
        {messages.map((message) => <article className={`message-row ${message.role}`} key={message.id}>
          <div className="message-bubble">
            {message.content && <p>{message.content}</p>}
            {message.image_url && <img src={message.image_url} alt={message.image_name || "Uploaded image"} />}
            {message.role === "assistant" && <small className="response-meta">{modelLabel(message.model_key)} · {((message.duration_ms || 0) / 1000).toFixed(2)}s · {message.attempts || 1} attempt{message.attempts === 1 ? "" : "s"}</small>}
          </div>
        </article>)}
        {sending && <article className="message-row assistant"><div className="message-bubble typing"><span></span><span></span><span></span></div></article>}
        <div ref={bottom} />
      </div>
      <form className="composer" onSubmit={send}>
        <div className="model-control"><label htmlFor="model-override">Next reply model <span>Internal one-turn override.</span></label>
          <select id="model-override" value={override} onChange={(event) => setOverride(event.target.value as Override)} disabled={sending}>
            <option value="automatic">Automatic</option><option value="luna">Switch to Luna for next reply</option><option value="terra">Switch to Terra for next reply</option>
          </select>
          <button className="new-chat" type="button" onClick={newChat} disabled={sending}>New chat</button>
        </div>
        <div className="message-composer">
          <textarea ref={textarea} value={text} onChange={(event) => setText(event.target.value)} onKeyDown={onKeyDown}
            onPaste={(event) => { const pasted = [...event.clipboardData.files].find((file) => file.type.startsWith("image/")); if (pasted) setImage(pasted); }}
            placeholder="Message Richard from Sourcy…" rows={2} disabled={sending} />
          <input ref={fileInput} type="file" accept="image/png,image/jpeg,image/gif,image/webp" hidden onChange={(event) => setImage(event.target.files?.[0] || null)} />
          <button className="attach-button" type="button" onClick={() => fileInput.current?.click()} disabled={sending}>📎 {image ? image.name : "Attach image"}</button>
          <button className="send-button" type="submit" disabled={sending || (!text.trim() && !image)}>{sending ? "Sending…" : "Send"}</button>
        </div>
        <p className="status-line">{status}</p>
      </form>
    </section>
  </main>;
}
