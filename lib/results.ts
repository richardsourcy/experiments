import { MODELS } from "./config";
import { adminSupabase } from "./supabase";
import type { ModelKey } from "./types";

type EventRow = { model_key: ModelKey | null; duration_ms: number | null; success: boolean; routing_reason: string | null };
type SessionRow = { id: string; created_at: string; updated_at: string };
type MessageRow = {
  id: string;
  session_id: string;
  ordinal: number;
  role: "user" | "assistant";
  content: string;
  model_key: ModelKey | null;
  topic_id: string | null;
  duration_ms: number | null;
  attempts: number | null;
  image_name: string | null;
  created_at: string;
};

export type ResultRow = { model: string; responses: number; p50: string; p95: string; p99: string; failureRate: string };
export type StudySession = SessionRow & { messages: MessageRow[]; models: ModelKey[] };

function percentile(values: number[], percentileValue: number): string {
  if (!values.length) return "—";
  const ordered = [...values].sort((a, b) => a - b);
  const index = Math.min(ordered.length - 1, Math.round((percentileValue / 100) * (ordered.length - 1)));
  return `${(ordered[index] / 1000).toFixed(2)}s`;
}

export async function studyResults(): Promise<{ rows: ResultRow[]; transitions: number; sessions: StudySession[] }> {
  const supabase = adminSupabase();
  const [{ data, error }, { data: sessionData, error: sessionError }] = await Promise.all([
    supabase
    .from("study_events")
    .select("model_key, duration_ms, success, routing_reason")
    .eq("kind", "response")
    .order("created_at", { ascending: false })
    .limit(5000),
    supabase.from("study_sessions").select("id, created_at, updated_at").order("updated_at", { ascending: false }).limit(10_000),
  ]);
  if (error) throw new Error(`Could not read study results: ${error.message}`);
  if (sessionError) throw new Error(`Could not read study sessions: ${sessionError.message}`);

  const events = (data || []) as EventRow[];
  const rows = (["luna", "terra"] as ModelKey[]).flatMap((modelKey) => {
    const values = events.filter((event) => event.model_key === modelKey);
    if (!values.length) return [];
    const durations = values.flatMap((event) => (event.success && event.duration_ms !== null ? [event.duration_ms] : []));
    return [{
      model: MODELS[modelKey].label,
      responses: values.length,
      p50: percentile(durations, 50),
      p95: percentile(durations, 95),
      p99: percentile(durations, 99),
      failureRate: `${Math.round(100 * (1 - durations.length / values.length))}%`,
    }];
  });
  const transitions = events.filter((event) => ["new_topic", "new_topic_confirmed", "backtrack", "backtrack_confirmed"].includes(event.routing_reason || "")).length;
  const sessions = (sessionData || []) as SessionRow[];
  if (!sessions.length) return { rows, transitions, sessions: [] };

  const { data: messageData, error: messageError } = await supabase
    .from("study_messages")
    .select("id, session_id, ordinal, role, content, model_key, topic_id, duration_ms, attempts, image_name, created_at")
    .in("session_id", sessions.map((session) => session.id))
    .order("ordinal", { ascending: true })
    .limit(50_000);
  if (messageError) throw new Error(`Could not read study messages: ${messageError.message}`);

  const messagesBySession = new Map<string, MessageRow[]>();
  for (const message of (messageData || []) as MessageRow[]) {
    messagesBySession.set(message.session_id, [...(messagesBySession.get(message.session_id) || []), message]);
  }
  return {
    rows,
    transitions,
    sessions: sessions.map((session) => {
      const messages = messagesBySession.get(session.id) || [];
      return { ...session, messages, models: Array.from(new Set(messages.flatMap((message) => message.model_key ? [message.model_key] : []))) };
    }),
  };
}
