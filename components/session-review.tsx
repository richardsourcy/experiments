"use client";

import { useEffect, useMemo, useState } from "react";
import type { StudySession } from "@/lib/results";

const FAVORITES_KEY = "sourcy-routing-study-session-favorites";
const SESSION_NAMES_KEY = "sourcy-routing-study-session-names";

function dateLabel(value: string) {
  return new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
}

function sessionLabel(id: string) {
  return `${id.slice(0, 8)}…${id.slice(-4)}`;
}

function SessionCard({ session, favorite, title, onFavorite, onRename, initiallyOpen = false }: { session: StudySession; favorite: boolean; title: string; onFavorite: () => void; onRename: () => void; initiallyOpen?: boolean }) {
  const [open, setOpen] = useState(false);
  useEffect(() => { if (initiallyOpen) setOpen(true); }, [initiallyOpen]);
  const models = session.models.length ? session.models.map((model) => model === "terra" ? "Terra" : "Luna").join(" + ") : "No reply yet";
  return <article className="session-card">
    <div className="session-summary">
      <button type="button" className="session-open" onClick={() => setOpen((value) => !value)} aria-expanded={open}>
        <span><strong>{title}</strong><small>Conversation {sessionLabel(session.id)} · Started {dateLabel(session.created_at)} · Last activity {dateLabel(session.updated_at)}</small></span>
        <span className="session-facts"><span>{session.messages.length} message{session.messages.length === 1 ? "" : "s"}</span><span>{models}</span></span>
        <span className={`session-chevron ${open ? "open" : ""}`} aria-hidden>›</span>
      </button>
      <button type="button" className="session-tool" onClick={onRename} aria-label={`Rename ${title}`} title="Rename conversation">✎</button>
      <a className="session-tool" href={`/results?session=${encodeURIComponent(session.id)}`} target="_blank" rel="noreferrer" aria-label={`Open ${title} in a new tab`} title="Open in new tab">↗</a>
      <button type="button" className={`favorite-button ${favorite ? "active" : ""}`} onClick={onFavorite} aria-label={`${favorite ? "Remove" : "Add"} conversation ${sessionLabel(session.id)} ${favorite ? "from" : "to"} favorites`} title={favorite ? "Remove from favorites" : "Add to favorites"}>{favorite ? "★" : "☆"}</button>
    </div>
    {open && <div className="session-transcript">
      {session.messages.length ? session.messages.map((message) => <article className={`session-message ${message.role}`} key={message.id}>
        <div><p>{message.content}</p>{message.image_name && <span className="session-image">📷 {message.image_name}</span>}
          {message.role === "assistant" && message.routing_reason !== "planner_v3_closing" && <small>{message.routing_reason === "planner_v3_fast_path" ? "Plan" : message.model_key === "terra" ? "Terra" : "Luna"} · {message.duration_ms === null ? "No response time" : `${(message.duration_ms / 1000).toFixed(2)}s${message.perceived_duration_ms == null ? "" : ` (${(message.perceived_duration_ms / 1000).toFixed(2)}s perceived)`}`} · {message.attempts ?? 1} attempt{message.attempts === 1 ? "" : "s"}{message.topic_id ? ` · ${message.topic_id}` : ""}</small>}
        </div>
      </article>) : <p className="empty-session">No messages were stored for this conversation.</p>}
      {session.latestPlan && <section className="planner-review">
        <div className="planner-review-heading"><strong>Planner state · v{session.latestPlan.version}</strong><span>{session.latestPlan.productSummary}</span></div>
        <div className="planner-review-grid">
          <div><small>Confirmed state</small><p>{session.latestPlan.facts.length} fact{session.latestPlan.facts.length === 1 ? "" : "s"}</p></div>
          <div><small>Research</small><p>{session.latestPlan.research.length} finding{session.latestPlan.research.length === 1 ? "" : "s"}</p></div>
          <div><small>Current requirement</small><p>{session.latestPlan.currentRequirementId || "Complete"}</p></div>
          <div><small>Replanned</small><p>{session.latestPlan.version > 1 ? `${session.latestPlan.version - 1} time${session.latestPlan.version === 2 ? "" : "s"}` : "No"}</p></div>
        </div>
        <details><summary>Requirements</summary><ol>{session.latestPlan.requirements.map((requirement) => <li key={requirement.id}><span>{requirement.label}</span><small>{requirement.priority.replace("_", " ")} · {requirement.ownerModel === "terra" ? "Terra" : "Luna"} · {requirement.status.replaceAll("_", " ")}</small></li>)}</ol></details>
        <details><summary>Facts</summary>{session.latestPlan.facts.length ? <dl>{session.latestPlan.facts.map((fact) => <div key={fact.key}><dt>{fact.label}</dt><dd>{fact.value} <small>· {fact.status} · {fact.source}</small></dd></div>)}</dl> : <p>No facts recorded yet.</p>}</details>
        <details><summary>Research findings</summary>{session.latestPlan.research.length ? <ul>{session.latestPlan.research.map((finding) => <li key={finding.id}><strong>{finding.title}</strong><p>{finding.detail}</p><small>{finding.priority.replace("_", " ")} · {finding.confidence} confidence · {finding.sourceUrl ? <a href={finding.sourceUrl} target="_blank" rel="noreferrer">{finding.sourceLabel}</a> : finding.sourceLabel}</small></li>)}</ul> : <p>No research findings were available.</p>}</details>
        <details><summary>Turn decisions ({session.decisions.length})</summary>{session.decisions.length ? <ol>{session.decisions.map((decision) => <li key={decision.id}><span>{decision.requirement_id || "No active requirement"}</span><small>{decision.model_key === "terra" ? "Terra" : "Luna"} · proposed {decision.proposed_status || "—"} · applied {decision.applied_status || "—"}{decision.needs_replan ? " · replan" : ""}</small><p>{decision.decision_reason}</p></li>)}</ol> : <p>No planner decisions recorded yet.</p>}</details>
      </section>}
    </div>}
  </article>;
}

export function SessionReview({ sessions }: { sessions: StudySession[] }) {
  const [favoriteIds, setFavoriteIds] = useState<string[]>([]);
  const [sessionNames, setSessionNames] = useState<Record<string, string>>({});
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [clearing, setClearing] = useState(false);
  const [clearError, setClearError] = useState("");
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);
  const [renamingSession, setRenamingSession] = useState<StudySession | null>(null);
  const [renameValue, setRenameValue] = useState("");
  useEffect(() => {
    try {
      const saved = JSON.parse(window.localStorage.getItem(FAVORITES_KEY) || "[]");
      if (Array.isArray(saved) && saved.every((id) => typeof id === "string")) setFavoriteIds(saved);
    } catch { /* Ignore malformed local preferences. */ }
  }, []);
  useEffect(() => {
    try {
      const saved = JSON.parse(window.localStorage.getItem(SESSION_NAMES_KEY) || "{}");
      if (saved && typeof saved === "object" && !Array.isArray(saved)) {
        setSessionNames(Object.fromEntries(Object.entries(saved).filter((entry): entry is [string, string] => typeof entry[1] === "string")));
      }
    } catch { /* Ignore malformed local preferences. */ }
    setSelectedSessionId(new URLSearchParams(window.location.search).get("session"));
  }, []);
  const favoriteSet = useMemo(() => new Set(favoriteIds), [favoriteIds]);
  const favorites = sessions.filter((session) => favoriteSet.has(session.id));
  const others = sessions.filter((session) => !favoriteSet.has(session.id));
  function toggleFavorite(id: string) {
    setFavoriteIds((current) => {
      const next = current.includes(id) ? current.filter((value) => value !== id) : [...current, id];
      window.localStorage.setItem(FAVORITES_KEY, JSON.stringify(next));
      return next;
    });
  }
  async function clearAllSessions() {
    setClearing(true);
    setClearError("");
    try {
      const response = await fetch("/api/sessions", { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ keepConversationIds: favoriteIds }) });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || "Could not clear study conversations.");
      window.location.reload();
    } catch (error) {
      setClearError(error instanceof Error ? error.message : "Could not clear study conversations.");
      setClearing(false);
    }
  }
  function renameSession(session: StudySession) {
    setRenamingSession(session);
    setRenameValue(sessionNames[session.id] || "");
  }
  function saveSessionName() {
    if (!renamingSession) return;
    const name = renameValue.trim().slice(0, 80);
    setSessionNames((currentNames) => {
      const next = { ...currentNames };
      if (name) next[renamingSession.id] = name;
      else delete next[renamingSession.id];
      window.localStorage.setItem(SESSION_NAMES_KEY, JSON.stringify(next));
      return next;
    });
    setRenamingSession(null);
  }
  function list(items: StudySession[], emptyText: string) {
    return items.length ? <div className="session-list">{items.map((session) => <SessionCard key={session.id} session={session} title={sessionNames[session.id] || `Conversation ${sessionLabel(session.id)}`} favorite={favoriteSet.has(session.id)} onFavorite={() => toggleFavorite(session.id)} onRename={() => renameSession(session)} initiallyOpen={session.id === selectedSessionId} />)}</div> : <p className="no-sessions">{emptyText}</p>;
  }
  const selectedSession = selectedSessionId ? sessions.find((session) => session.id === selectedSessionId) : undefined;
  return <section className="session-review">
    <div className="session-review-heading"><div><h2>Participant conversations</h2><p>Every anonymous conversation stored by the study, newest first.</p></div><div className="session-review-actions"><span>{sessions.length} conversation{sessions.length === 1 ? "" : "s"}</span><button type="button" className="clear-sessions" onClick={() => setConfirmClearOpen(true)} disabled={clearing || others.length === 0}>Clear other conversations</button></div></div>
    {clearError && <p className="clear-sessions-error" role="alert">{clearError}</p>}
    {selectedSession ? <><div className="opened-session-heading"><h3>Opened conversation</h3><a href="/results">View all conversations</a></div>{list([selectedSession], "Conversation not found.")}</> : <><h3>Favorites</h3>{list(favorites, "No favorite conversations yet.")}<h3>Other conversations</h3>{list(others, "No other participant conversations yet.")}</>}
    {confirmClearOpen && <div className="confirm-backdrop" role="presentation"><section className="confirm-modal" role="dialog" aria-modal="true" aria-labelledby="clear-sessions-title"><h3 id="clear-sessions-title">Clear other conversations?</h3><p>This permanently deletes every non-favorited conversation, including its messages, response events, and uploaded images. Favorite conversations will be retained.</p><div><button type="button" onClick={() => setConfirmClearOpen(false)} disabled={clearing}>Cancel</button><button type="button" onClick={() => void clearAllSessions()} disabled={clearing}>{clearing ? "Clearing…" : "Delete other conversations"}</button></div></section></div>}
    {renamingSession && <div className="confirm-backdrop" role="presentation"><section className="confirm-modal rename-modal" role="dialog" aria-modal="true" aria-labelledby="rename-session-title"><form onSubmit={(event) => { event.preventDefault(); saveSessionName(); }}><h3 id="rename-session-title">Rename conversation</h3><p>Leave the name blank to restore the default conversation label.</p><label htmlFor="session-name">Conversation name</label><input id="session-name" value={renameValue} onChange={(event) => setRenameValue(event.target.value)} maxLength={80} autoFocus /><div><button type="button" onClick={() => setRenamingSession(null)}>Cancel</button><button type="submit">Save name</button></div></form></section></div>}
  </section>;
}
