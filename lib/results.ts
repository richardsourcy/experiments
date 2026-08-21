import { MODELS } from "./config";
import { adminSupabase } from "./supabase";
import type { ModelKey } from "./types";

type EventRow = { model_key: ModelKey | null; duration_ms: number | null; success: boolean; routing_reason: string | null };

export type ResultRow = { model: string; responses: number; p50: string; p95: string; p99: string; failureRate: string };

function percentile(values: number[], percentileValue: number): string {
  if (!values.length) return "—";
  const ordered = [...values].sort((a, b) => a - b);
  const index = Math.min(ordered.length - 1, Math.round((percentileValue / 100) * (ordered.length - 1)));
  return `${(ordered[index] / 1000).toFixed(2)}s`;
}

export async function studyResults(): Promise<{ rows: ResultRow[]; transitions: number }> {
  const supabase = adminSupabase();
  const { data, error } = await supabase
    .from("study_events")
    .select("model_key, duration_ms, success, routing_reason")
    .eq("kind", "response")
    .order("created_at", { ascending: false })
    .limit(5000);
  if (error) throw new Error(`Could not read study results: ${error.message}`);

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
  const transitions = events.filter((event) => !["continuation", "continuation_sticky", "manual_override"].includes(event.routing_reason || "")).length;
  return { rows, transitions };
}
