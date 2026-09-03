import { NextRequest, NextResponse } from "next/server";
import { adminSupabase } from "@/lib/supabase";
import type { SourcingPlan } from "@/lib/types";

export const dynamic = "force-dynamic";

type DebugLog = { id: string; title: string; content: string; createdAt: string; assistantMessageId: string | null };

function validSessionId(value: string | null) {
  return Boolean(value && /^[a-zA-Z0-9-]{16,80}$/.test(value));
}

function pretty(value: unknown) {
  return JSON.stringify(value, null, 2);
}

function debugTimestamp(value: string, offset: number) {
  return new Date(new Date(value).getTime() + offset).toISOString();
}

export async function GET(request: NextRequest) {
  if (process.env.NODE_ENV !== "development") return NextResponse.json({ error: "Not found." }, { status: 404 });

  const sessionId = request.nextUrl.searchParams.get("sessionId");
  if (!validSessionId(sessionId)) return NextResponse.json({ error: "Invalid study session." }, { status: 400 });

  try {
    const supabase = adminSupabase();
    const [plansResult, decisionsResult, messagesResult] = await Promise.all([
      supabase.from("study_plans").select("id, version, plan, created_at").eq("session_id", sessionId).order("version", { ascending: true }),
      supabase.from("study_turn_decisions").select("id, plan_id, plan_version, assistant_message_id, requirement_id, proposed_status, applied_status, model_key, decision_reason, needs_replan, replan_reason, context_snapshot, fact_updates, planner_latency_ms, research_latency_ms, response_latency_ms, created_at").eq("session_id", sessionId).order("created_at", { ascending: true }),
      supabase.from("study_messages").select("id, role, created_at").eq("session_id", sessionId).eq("role", "assistant").order("created_at", { ascending: true }),
    ]);
    if (plansResult.error) throw plansResult.error;
    if (decisionsResult.error) throw decisionsResult.error;
    if (messagesResult.error) throw messagesResult.error;

    const assistantMessages = messagesResult.data || [];
    const decisionsByPlanId = new Map<string, string>();
    for (const row of decisionsResult.data || []) {
      if (row.plan_id && row.assistant_message_id && !decisionsByPlanId.has(row.plan_id)) decisionsByPlanId.set(row.plan_id, row.assistant_message_id);
    }
    const nearestEarlierAssistant = (timestamp: string) => [...assistantMessages].reverse().find((message) => message.created_at <= timestamp)?.id || null;
    const logs: DebugLog[] = [];
    for (const row of plansResult.data || []) {
      const plan = row.plan as SourcingPlan;
      const assistantMessageId = decisionsByPlanId.get(row.id) || nearestEarlierAssistant(row.created_at);
      if (plan.debug?.phase !== "discovery" && plan.debug?.plannerSystemPrompt) logs.push({
        id: `plan-prompt-${row.id}`,
        title: `Planning prompt · v${row.version} · ${plan.debug.plannerModel === "terra" ? "Terra" : "Luna"}`,
        content: plan.debug.plannerSystemPrompt,
        createdAt: debugTimestamp(row.created_at, 0),
        assistantMessageId,
      });
      if (plan.debug?.phase !== "discovery") {
        logs.push({
          id: `plan-output-${row.id}`,
          title: `Planning output · v${row.version}`,
          content: pretty({ productSummary: plan.productSummary, eligibility: plan.eligibility, currentRequirementId: plan.currentRequirementId, facts: plan.facts, requirements: plan.requirements }),
          createdAt: debugTimestamp(row.created_at, 1),
          assistantMessageId,
        });
      }
      if (plan.debug?.researchSystemPrompt) logs.push({
        id: `research-prompt-${row.id}`,
        title: `Supplier research prompt · v${row.version}`,
        content: plan.debug.researchSystemPrompt,
        createdAt: debugTimestamp(row.created_at, 2),
        assistantMessageId,
      });
      if (plan.research.length) logs.push({
        id: `research-output-${row.id}`,
        title: `Supplier research output · v${row.version}`,
        content: pretty(plan.research),
        createdAt: debugTimestamp(row.created_at, 3),
        assistantMessageId,
      });
      if (plan.debug?.questionAudit) {
        logs.push({
          id: `question-audit-prompt-${row.id}`,
          title: `Question audit prompt · v${row.version} · Terra`,
          content: plan.debug.questionAudit.systemPrompt,
          createdAt: debugTimestamp(row.created_at, 4),
          assistantMessageId,
        });
        logs.push({
          id: `question-audit-output-${row.id}`,
          title: `Question audit output · v${row.version} · ${plan.debug.questionAudit.durationMs}ms`,
          content: pretty({ groups: plan.debug.questionAudit.groups, additions: plan.debug.questionAudit.additions || [] }),
          createdAt: debugTimestamp(row.created_at, 5),
          assistantMessageId,
        });
      }
    }

    for (const row of decisionsResult.data || []) {
      const snapshot = (row.context_snapshot || {}) as Record<string, unknown>;
      const debug = (snapshot._debug || {}) as {
        writerSystemPrompt?: string;
        writerMessages?: unknown[];
        contextTokenEstimate?: number;
        evaluatorTrace?: { ran?: boolean; triggers?: string[]; model?: string; durationMs?: number; attempts?: number; systemPrompt?: string | null; output?: unknown; error?: string | null };
      };
      if (snapshot.phase === "discovery") {
        if (debug.writerSystemPrompt) logs.push({
          id: `discovery-prompt-${row.id}`,
          title: "Discovery prompt · Terra",
          content: debug.writerSystemPrompt,
          createdAt: debugTimestamp(row.created_at, -2),
          assistantMessageId: row.assistant_message_id,
        });
        logs.push({
          id: `discovery-output-${row.id}`,
          title: `Discovery output · Terra · ${row.response_latency_ms || 0}ms end to end`,
          content: pretty(snapshot.output || {}),
          createdAt: debugTimestamp(row.created_at, -1),
          assistantMessageId: row.assistant_message_id,
        });
        logs.push({
          id: `discovery-decision-${row.id}`,
          title: "Discovery decision",
          content: pretty({ reason: row.decision_reason, factUpdates: row.fact_updates, responseMs: row.response_latency_ms }),
          createdAt: debugTimestamp(row.created_at, 0),
          assistantMessageId: row.assistant_message_id,
        });
        continue;
      }
      if (debug.writerSystemPrompt) logs.push({
        id: `writer-prompt-${row.id}`,
        title: `Reply prompt · plan v${row.plan_version} · ${row.model_key === "terra" ? "Terra" : "Luna"}`,
        content: debug.writerSystemPrompt,
        createdAt: debugTimestamp(row.created_at, -6),
        assistantMessageId: row.assistant_message_id,
      });
      logs.push({
        id: `jit-brief-${row.id}`,
        title: `Next-question brief · ${row.requirement_id || "complete"}`,
        content: pretty(snapshot.nextQuestionBrief || {}),
        createdAt: debugTimestamp(row.created_at, -5),
        assistantMessageId: row.assistant_message_id,
      });
      logs.push({
        id: `facts-ledger-${row.id}`,
        title: "Facts and clarifications supplied",
        content: pretty(snapshot.factsLedger || {}),
        createdAt: debugTimestamp(row.created_at, -4),
        assistantMessageId: row.assistant_message_id,
      });
      if (debug.writerMessages) logs.push({
        id: `recent-messages-${row.id}`,
        title: `Recent conversation supplied · ${debug.writerMessages.length} message${debug.writerMessages.length === 1 ? "" : "s"}`,
        content: pretty(debug.writerMessages),
        createdAt: debugTimestamp(row.created_at, -3),
        assistantMessageId: row.assistant_message_id,
      });
      if (debug.contextTokenEstimate) logs.push({
        id: `context-size-${row.id}`,
        title: `Approximate writer input · ${debug.contextTokenEstimate.toLocaleString()} tokens`,
        content: pretty({ approximateTokens: debug.contextTokenEstimate, note: "Estimate includes the reply system prompt, both context artifacts, and recent message text. Images are not represented accurately in this estimate." }),
        createdAt: debugTimestamp(row.created_at, -2),
        assistantMessageId: row.assistant_message_id,
      });
      if (debug.evaluatorTrace?.ran) logs.push({
        id: `evaluator-${row.id}`,
        title: `Lightweight evaluator · Luna · ${debug.evaluatorTrace.durationMs || 0}ms`,
        content: pretty(debug.evaluatorTrace),
        createdAt: debugTimestamp(row.created_at, -1),
        assistantMessageId: row.assistant_message_id,
      });
      logs.push({
        id: `turn-decision-${row.id}`,
        title: `Completion decision · ${row.model_key === "terra" ? "Terra" : "Luna"}`,
        content: pretty({
          semanticIntents: snapshot.semanticIntents || [],
          requirementId: row.requirement_id,
          proposedStatus: row.proposed_status,
          appliedStatus: row.applied_status,
          model: row.model_key,
          reason: row.decision_reason,
          needsReplan: row.needs_replan,
          replanReason: row.replan_reason,
          factUpdates: row.fact_updates,
          timing: { planningMs: row.planner_latency_ms, researchMs: row.research_latency_ms, responseMs: row.response_latency_ms },
        }),
        createdAt: debugTimestamp(row.created_at, 0),
        assistantMessageId: row.assistant_message_id,
      });
    }

    logs.sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id));
    return NextResponse.json({ logs });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Could not load the debug trace." }, { status: 500 });
  }
}
