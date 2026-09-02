import { MODELS } from "./config";
import { adminSupabase } from "./supabase";
import type { ModelKey } from "./types";
import type { SourcingPlan } from "./types";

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
  routing_reason: string | null;
  duration_ms: number | null;
  perceived_duration_ms?: number | null;
  attempts: number | null;
  image_name: string | null;
  created_at: string;
};
type PlanRow = { session_id: string; version: number; status: string; plan: SourcingPlan; created_at: string };
type DecisionRow = {
  id: string;
  session_id: string;
  requirement_id: string | null;
  proposed_status: string | null;
  applied_status: string | null;
  model_key: ModelKey | null;
  decision_reason: string | null;
  needs_replan: boolean;
  replan_reason: string | null;
  planner_latency_ms: number;
  research_latency_ms: number;
  response_latency_ms: number;
  created_at: string;
};

export type ResultRow = { model: string; responses: number; p50: string; p95: string; p99: string; failureRate: string };
export type StudySession = SessionRow & { messages: MessageRow[]; models: ModelKey[]; latestPlan: SourcingPlan | null; decisions: DecisionRow[] };

function percentile(values: number[], percentileValue: number): string {
  if (!values.length) return "—";
  const ordered = [...values].sort((a, b) => a - b);
  const index = Math.min(ordered.length - 1, Math.round((percentileValue / 100) * (ordered.length - 1)));
  return `${(ordered[index] / 1000).toFixed(2)}s`;
}

export async function studyResults(): Promise<{ rows: ResultRow[]; transitions: number; sessions: StudySession[] }> {
  const supabase = adminSupabase();
  const [{ data, error }, { data: sessionData, error: sessionError }, { data: planData, error: planError }, { data: decisionData, error: decisionError }] = await Promise.all([
    supabase
    .from("study_events")
    .select("model_key, duration_ms, success, routing_reason")
    .eq("kind", "response")
    .order("created_at", { ascending: false })
    .limit(5000),
    supabase.from("study_sessions").select("id, created_at, updated_at").order("updated_at", { ascending: false }).limit(10_000),
    supabase.from("study_plans").select("session_id, version, status, plan, created_at").order("version", { ascending: false }).limit(10_000),
    supabase.from("study_turn_decisions").select("id, session_id, requirement_id, proposed_status, applied_status, model_key, decision_reason, needs_replan, replan_reason, planner_latency_ms, research_latency_ms, response_latency_ms, created_at").order("created_at", { ascending: true }).limit(50_000),
  ]);
  if (error) throw new Error(`Could not read study results: ${error.message}`);
  if (sessionError) throw new Error(`Could not read study sessions: ${sessionError.message}`);
  if (planError) throw new Error(`Could not read sourcing plans: ${planError.message}`);
  if (decisionError) throw new Error(`Could not read planner decisions: ${decisionError.message}`);

  const events = (data || []) as EventRow[];
  const rows = (["luna", "terra"] as ModelKey[]).flatMap((modelKey) => {
    const values = events.filter((event) => event.model_key === modelKey && event.routing_reason !== "planner_v3_fast_path");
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
  const transitions = ((planData || []) as PlanRow[]).filter((plan) => plan.version > 1).length;
  const sessions = (sessionData || []) as SessionRow[];
  if (!sessions.length) return { rows, transitions, sessions: [] };

  const latestPlans = new Map<string, SourcingPlan>();
  for (const row of (planData || []) as PlanRow[]) if (!latestPlans.has(row.session_id)) latestPlans.set(row.session_id, row.plan);
  const decisionsBySession = new Map<string, DecisionRow[]>();
  for (const decision of (decisionData || []) as DecisionRow[]) decisionsBySession.set(decision.session_id, [...(decisionsBySession.get(decision.session_id) || []), decision]);

  const { data: messageData, error: messageError } = await supabase
    .from("study_messages")
    .select("*")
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
      return { ...session, messages, models: Array.from(new Set(messages.flatMap((message) => message.model_key ? [message.model_key] : []))), latestPlan: latestPlans.get(session.id) || null, decisions: decisionsBySession.get(session.id) || [] };
    }),
  };
}
