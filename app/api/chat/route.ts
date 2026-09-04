import { NextRequest, NextResponse } from "next/server";
import { DEFAULT_MODEL, LEGACY_DEFAULT_TOPIC_ID, MAX_IMAGE_BYTES, UPLOAD_BUCKET } from "@/lib/config";
import { activeSuggestedChoices, createDiscoveryPlan, createPlan, discoveryReadyForPlanning, isDiscoveryPlan, loadPlan, planIsAudited, planReadyForAudit, recordTurnDecision, runDiscoveryTurn, runPlannedTurn } from "@/lib/planner";
import { adminSupabase } from "@/lib/supabase";
import { SOURCY_SYSTEM_PROMPT } from "@/lib/system-prompt";
import type { LatencyBreakdown, ModelKey, Override, StudyMessage } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 180;

const validSessionId = (value: string) => /^[a-zA-Z0-9-]{16,80}$/.test(value);
const safeFilename = (name: string) => name.toLowerCase().replace(/[^a-z0-9._-]/g, "-").slice(-120) || "image";
async function ensureSession(sessionId: string): Promise<void> {
  const supabase = adminSupabase();
  const { data, error } = await supabase.from("study_sessions").select("*").eq("id", sessionId).maybeSingle();
  if (error) throw new Error(error.message);
  if (data) return;
  const created = {
    id: sessionId,
    active_topic_id: LEGACY_DEFAULT_TOPIC_ID,
    active_model: DEFAULT_MODEL,
    pending_candidate: null,
    candidate_count: 0,
  };
  const { error: insertError } = await supabase.from("study_sessions").insert(created);
  if (insertError) throw new Error(insertError.message);
}

async function appendMessage(message: Omit<StudyMessage, "id" | "created_at">): Promise<StudyMessage> {
  const { data, error } = await adminSupabase().from("study_messages").insert(message).select("*").single();
  if (error || !data) throw new Error(error?.message || "Could not store the study message.");
  return data as StudyMessage;
}

async function recordEvent(event: Record<string, unknown>) {
  const { data, error } = await adminSupabase().from("study_events").insert(event).select("id").single();
  if (error || !data) throw new Error(error?.message || "Could not store the study event.");
  return data.id as string;
}

export async function POST(request: NextRequest) {
  const requestStartedAt = performance.now();
  let sessionId = "";
  let model: ModelKey = DEFAULT_MODEL;
  let requirementId: string | null = null;
  let decisionReason = "planner_v3_failed";
  let userMessage: StudyMessage | null = null;
  try {
    const form = await request.formData();
    sessionId = String(form.get("sessionId") || "");
    const text = String(form.get("text") || "").trim();
    const customSystemPrompt = String(form.get("systemPrompt") || "").trim();
    const overrideValue = String(form.get("override") || "automatic");
    const override: Override = overrideValue === "luna" || overrideValue === "terra" ? overrideValue : "automatic";
    const image = form.get("image");
    if (!validSessionId(sessionId)) return NextResponse.json({ error: "Invalid study session." }, { status: 400 });
    if (!text && !(image instanceof File && image.size)) return NextResponse.json({ error: "Write a message or attach an image." }, { status: 400 });
    if (customSystemPrompt.length > 50_000) return NextResponse.json({ error: "The development system prompt is too long." }, { status: 400 });
    if (image instanceof File && image.size > MAX_IMAGE_BYTES) return NextResponse.json({ error: "Images must be 4 MB or smaller." }, { status: 400 });
    if (image instanceof File && image.size && !["image/png", "image/jpeg", "image/gif", "image/webp"].includes(image.type)) {
      return NextResponse.json({ error: "Use a PNG, JPEG, GIF, or WebP image." }, { status: 400 });
    }

    const supabase = adminSupabase();
    await ensureSession(sessionId);
    const { data: existing, error: historyError } = await supabase.from("study_messages").select("*").eq("session_id", sessionId).order("ordinal");
    if (historyError) throw new Error(historyError.message);
    const history = (existing || []) as StudyMessage[];

    let imageObjectPath: string | null = null;
    if (image instanceof File && image.size) {
      imageObjectPath = `${sessionId}/${crypto.randomUUID()}-${safeFilename(image.name)}`;
      const { error: uploadError } = await supabase.storage.from(UPLOAD_BUCKET).upload(imageObjectPath, await image.arrayBuffer(), {
        contentType: image.type,
        upsert: false,
      });
      if (uploadError) throw new Error(`Could not store the image: ${uploadError.message}`);
    }

    userMessage = await appendMessage({
      session_id: sessionId,
      ordinal: history.length + 1,
      role: "user",
      content: text,
      model_key: null,
      topic_id: null,
      routing_reason: "planner_v3",
      duration_ms: null,
      attempts: null,
      image_object_path: imageObjectPath,
      image_name: image instanceof File && image.size ? image.name : null,
      image_mime_type: image instanceof File && image.size ? image.type : null,
    });

    const baseSystemPrompt = process.env.NODE_ENV === "development" && customSystemPrompt ? customSystemPrompt : SOURCY_SYSTEM_PROMPT;
    let plan = await loadPlan(sessionId);
    let initialTimings = { plannerLatencyMs: 0, researchLatencyMs: 0 };
    let servePreparedPlan = false;
    if (!plan) plan = await createDiscoveryPlan(sessionId);
    const orchestrationStartedAt = performance.now();
    let result: Awaited<ReturnType<typeof runPlannedTurn>>;
    if (isDiscoveryPlan(plan)) {
      const discovery = await runDiscoveryTurn({
        sessionId,
        messages: [...history, userMessage],
        plan,
        latestUserMessageId: userMessage.id,
      });
      plan = discovery.plan;
      if (plan.eligibility.allowed && discoveryReadyForPlanning(plan)) {
        const audited = await createPlan(sessionId, [...history, userMessage], plan, "Product and intended use were explicitly confirmed during discovery", {
          deferResearch: true,
          plannerModel: "terra",
          auditBeforeActivation: true,
        });
        plan = audited.plan;
        initialTimings.plannerLatencyMs = audited.timings.plannerLatencyMs;
        initialTimings.researchLatencyMs = audited.timings.researchLatencyMs;
        result = await runPlannedTurn({
          sessionId,
          messages: [...history, userMessage],
          plan,
          override,
          baseSystemPrompt,
          latestUserMessageId: userMessage.id,
          initialTimings,
          serveCurrentQuestion: true,
        });
        result.decisionReason = `Discovery confirmed the product and intended use. ${result.decisionReason}`;
      } else {
        result = discovery;
      }
    } else {
      if (!plan.eligibility.allowed && history.length > 0) {
        const created = await createPlan(sessionId, [...history, userMessage], plan, "New information after the previous plan ended", { deferResearch: true, plannerModel: "terra", auditWhenReady: true });
        plan = created.plan;
        initialTimings = created.timings;
        servePreparedPlan = planIsAudited(plan);
      }
      if (plan.eligibility.allowed && planReadyForAudit(plan) && !planIsAudited(plan)) {
        const audited = await createPlan(sessionId, [...history, userMessage], plan, "Product and intended use are clear", {
          deferResearch: true,
          plannerModel: "terra",
          auditBeforeActivation: true,
        });
        plan = audited.plan;
        initialTimings.plannerLatencyMs += audited.timings.plannerLatencyMs;
        initialTimings.researchLatencyMs += audited.timings.researchLatencyMs;
        servePreparedPlan = true;
      }
      result = await runPlannedTurn({
        sessionId,
        messages: [...history, userMessage],
        plan,
        override,
        baseSystemPrompt,
        latestUserMessageId: userMessage.id,
        initialTimings,
        serveCurrentQuestion: servePreparedPlan,
      });
      const shouldCreateAuditedPlan = result.plan.eligibility.allowed
        && planReadyForAudit(result.plan)
        && (!planIsAudited(result.plan) || result.needsReplan);
      if (shouldCreateAuditedPlan) {
        const audited = await createPlan(sessionId, [...history, userMessage], result.plan, result.replanReason || "Product and intended use are clear", {
          deferResearch: true,
          plannerModel: "terra",
          auditBeforeActivation: true,
        });
        const auditedCurrent = audited.plan.requirements.find((requirement) => requirement.id === audited.plan.currentRequirementId) || null;
        result.plan = audited.plan;
        result.timings.plannerLatencyMs += audited.timings.plannerLatencyMs;
        result.needsReplan = false;
        result.replanReason = null;
        result.servedFromPlan = true;
        result.decisionReason = `${result.decisionReason} Terra created and audited the product-specific questionnaire before it became active.`;
        if (auditedCurrent) result.text = `Thanks—I have enough product context to prepare the sourcing questions.\n\n[${auditedCurrent.label}]\n${auditedCurrent.suggestedQuestion}`;
      }
    }
    const orchestrationFinishedAt = performance.now();
    model = result.model;
    requirementId = result.requirementId;
    decisionReason = result.decisionReason;
    const planCompletedNow = result.plan.eligibility.allowed
      && !result.plan.currentRequirementId
      && !history.some((message) => message.routing_reason === "planner_v3_complete");
    const completedNow = planCompletedNow && result.finalRfqReady;
    const responseRoutingReason = completedNow ? "planner_v3_complete" : result.servedFromPlan ? "planner_v3_fast_path" : result.needsReplan ? "planner_v3_replan" : "planner_v3";
    const activeRequirement = result.plan.requirements.find((requirement) => requirement.id === result.plan.currentRequirementId) || null;
    const enteringRequirement = Boolean(activeRequirement && (result.servedFromPlan || result.requirementId !== activeRequirement.id));
    const responseGuidance = enteringRequirement ? activeRequirement?.expertGuidance?.trim() : "";
    const guidedResponseText = responseGuidance && !result.text.includes(responseGuidance) ? `${result.text}\n\n${responseGuidance}` : result.text;
    const responseChoices = activeSuggestedChoices(result.plan);
    const hasChoiceExamples = responseChoices.length === 3 && responseChoices.every((choice) => guidedResponseText.toLowerCase().includes(choice.toLowerCase()));
    const responseText = responseChoices.length === 3 && !hasChoiceExamples
      ? `${guidedResponseText}\n\nExamples: ${responseChoices.slice(0, -1).join(", ")}, or ${responseChoices.at(-1)}.`
      : guidedResponseText;
    const assistantMessage = await appendMessage({
      session_id: sessionId,
      ordinal: history.length + 2,
      role: "assistant",
      content: responseText,
      model_key: result.servedFromPlan ? null : model,
      topic_id: result.plan.currentRequirementId,
      routing_reason: responseRoutingReason,
      duration_ms: null,
      attempts: result.attempts,
      image_object_path: null,
      image_name: null,
      image_mime_type: null,
    });
    const decisionRecord = await recordTurnDecision({ sessionId, userMessageId: userMessage.id, assistantMessageId: assistantMessage.id, result, responseDurationMs: 0 });
    const eventId = await recordEvent({
      kind: "response",
      session_id: sessionId,
      model_key: result.servedFromPlan ? null : model,
      topic_id: requirementId,
      routing_reason: responseRoutingReason,
      router_latency_ms: result.timings.plannerLatencyMs + result.timings.researchLatencyMs,
      duration_ms: 0,
      attempts: result.attempts,
      success: true,
    });
    const closingMessage = completedNow ? await appendMessage({
      session_id: sessionId,
      ordinal: history.length + 3,
      role: "assistant",
      content: "Thank you for sourcing with Sourcy. No further action is required from your side. Have a good day!",
      model_key: null,
      topic_id: null,
      routing_reason: "planner_v3_closing",
      duration_ms: 0,
      attempts: 0,
      image_object_path: null,
      image_name: null,
      image_mime_type: null,
    }) : null;
    const responseDurationMs = Math.round(performance.now() - requestStartedAt);
    const auditMs = Math.min(result.timings.plannerLatencyMs, result.plan.debug?.questionAudit?.durationMs || 0);
    const evaluatorMs = Math.min(result.durationMs, result.evaluatorTrace.durationMs || 0);
    const replyModelMs = Math.max(0, result.durationMs - evaluatorMs);
    const planningMs = Math.max(0, result.timings.plannerLatencyMs - auditMs);
    const researchMs = result.timings.researchLatencyMs;
    const measuredWorkMs = replyModelMs + planningMs + auditMs + evaluatorMs + researchMs;
    const requestSetupMs = Math.max(0, Math.round(orchestrationStartedAt - requestStartedAt));
    const orchestrationWallMs = Math.max(0, Math.round(orchestrationFinishedAt - orchestrationStartedAt));
    const orchestrationOverheadMs = Math.max(0, orchestrationWallMs - measuredWorkMs);
    const responseSavingMs = Math.max(0, responseDurationMs - requestSetupMs - orchestrationWallMs);
    const latencyBreakdown: LatencyBreakdown = {
      totalMs: responseDurationMs,
      replyModelMs,
      planningMs,
      auditMs,
      evaluatorMs,
      researchMs,
      appAndDatabaseMs: requestSetupMs + orchestrationOverheadMs + responseSavingMs,
      requestSetupMs,
      orchestrationOverheadMs,
      responseSavingMs,
    };
    const [messageDuration, decisionDuration, eventDuration] = await Promise.all([
      supabase.from("study_messages").update({ duration_ms: responseDurationMs }).eq("id", assistantMessage.id),
      supabase.from("study_turn_decisions").update({
        response_latency_ms: responseDurationMs,
        context_snapshot: {
          ...decisionRecord.contextSnapshot,
          _debug: { ...decisionRecord.contextSnapshot._debug, latencyBreakdown },
        },
      }).eq("id", decisionRecord.id),
      supabase.from("study_events").update({ duration_ms: responseDurationMs }).eq("id", eventId),
    ]);
    const durationError = messageDuration.error || decisionDuration.error || eventDuration.error;
    if (durationError) throw new Error(durationError.message);
    assistantMessage.duration_ms = responseDurationMs;
    assistantMessage.perceived_duration_ms = null;
    assistantMessage.latency_breakdown = latencyBreakdown;
    return NextResponse.json({ userMessage, assistantMessage, closingMessage, suggestedChoices: responseChoices, status: completedNow ? "Sourcing brief complete." : planCompletedNow ? "Preparing the final supplier brief." : result.servedFromPlan ? "Next planned question ready." : `${model === "luna" ? "Luna" : "Terra"} replied.` });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Response failed.";
    if (sessionId && validSessionId(sessionId)) {
      try {
        if (userMessage) await recordEvent({ kind: "response", session_id: sessionId, model_key: model, topic_id: requirementId, routing_reason: decisionReason, router_latency_ms: 0, duration_ms: Math.round(performance.now() - requestStartedAt), attempts: 3, success: false });
      } catch { /* preserve the original model error */ }
    }
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
