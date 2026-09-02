import { after, NextRequest, NextResponse } from "next/server";
import { DEFAULT_MODEL, LEGACY_DEFAULT_TOPIC_ID, MAX_IMAGE_BYTES, UPLOAD_BUCKET } from "@/lib/config";
import { createPlan, loadPlan, recordTurnDecision, researchAndReplan, runPlannedTurn, type ResearchStream } from "@/lib/planner";
import { adminSupabase } from "@/lib/supabase";
import { SOURCY_SYSTEM_PROMPT } from "@/lib/system-prompt";
import type { ModelKey, Override, StudyMessage } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 180;

const validSessionId = (value: string) => /^[a-zA-Z0-9-]{16,80}$/.test(value);
const safeFilename = (name: string) => name.toLowerCase().replace(/[^a-z0-9._-]/g, "-").slice(-120) || "image";
const structuralBucket = (value: string) => /destination|delivery_country|ship_to_country/i.test(value)
  ? "destination"
  : /intended_use|use_case|product_use/i.test(value)
    ? "use"
    : /product|type|identity|category|format|variant|subtype/i.test(value)
      ? "product"
      : null;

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
    let createdInitialPlan = false;
    if (!plan || (!plan.currentRequirementId && plan.eligibility.allowed) || (!plan.eligibility.allowed && history.length > 0)) {
      const created = await createPlan(sessionId, [...history, userMessage], plan, plan ? "New information after the previous plan ended" : null, { deferResearch: true, plannerModel: "terra" });
      plan = created.plan;
      initialTimings = created.timings;
      createdInitialPlan = true;
    }
    const structuralFactsBeforeTurn = new Map(plan.facts.flatMap((fact) => {
      const bucket = structuralBucket(`${fact.key} ${fact.label}`);
      return bucket ? [[bucket, fact.value.trim().toLowerCase()] as const] : [];
    }));
    const result = await runPlannedTurn({
      sessionId,
      messages: [...history, userMessage],
      plan,
      override,
      baseSystemPrompt,
      latestUserMessageId: userMessage.id,
      initialTimings,
    });
    model = result.model;
    requirementId = result.requirementId;
    decisionReason = result.decisionReason;
    const responseRoutingReason = result.servedFromPlan ? "planner_v3_fast_path" : result.needsReplan ? "planner_v3_replan" : "planner_v3";
    const assistantMessage = await appendMessage({
      session_id: sessionId,
      ordinal: history.length + 2,
      role: "assistant",
      content: result.text,
      model_key: result.servedFromPlan ? null : model,
      topic_id: result.plan.currentRequirementId,
      routing_reason: responseRoutingReason,
      duration_ms: null,
      attempts: result.attempts,
      image_object_path: null,
      image_name: null,
      image_mime_type: null,
    });
    const decisionId = await recordTurnDecision({ sessionId, userMessageId: userMessage.id, assistantMessageId: assistantMessage.id, result, responseDurationMs: 0 });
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
    const perceivedDurationMs = Math.round(performance.now() - requestStartedAt);
    const backgroundDurationMs = result.backgroundPreparationLatencyMs;
    const responseDurationMs = perceivedDurationMs + backgroundDurationMs;
    const perceivedForStorage = backgroundDurationMs > 0 ? perceivedDurationMs : null;
    let [messageDuration, decisionDuration, eventDuration] = await Promise.all([
      supabase.from("study_messages").update({ duration_ms: responseDurationMs, perceived_duration_ms: perceivedForStorage }).eq("id", assistantMessage.id),
      supabase.from("study_turn_decisions").update({ response_latency_ms: responseDurationMs, perceived_response_latency_ms: perceivedForStorage }).eq("id", decisionId),
      supabase.from("study_events").update({ duration_ms: responseDurationMs, perceived_duration_ms: perceivedForStorage }).eq("id", eventId),
    ]);
    if (messageDuration.error || decisionDuration.error || eventDuration.error) {
      [messageDuration, decisionDuration, eventDuration] = await Promise.all([
        supabase.from("study_messages").update({ duration_ms: responseDurationMs }).eq("id", assistantMessage.id),
        supabase.from("study_turn_decisions").update({ response_latency_ms: responseDurationMs }).eq("id", decisionId),
        supabase.from("study_events").update({ duration_ms: responseDurationMs }).eq("id", eventId),
      ]);
    }
    const durationError = messageDuration.error || decisionDuration.error || eventDuration.error;
    if (durationError) throw new Error(durationError.message);
    assistantMessage.duration_ms = responseDurationMs;
    assistantMessage.perceived_duration_ms = perceivedForStorage;
    if (backgroundDurationMs > 0 && result.plan.debug?.backgroundPreparation) {
      result.plan.debug.backgroundPreparation.surfacedAtMessageId = assistantMessage.id;
      await supabase.from("study_plans").update({ plan: result.plan }).eq("id", result.plan.id);
    }
    const completedRequirement = result.plan.requirements.find((requirement) => requirement.id === result.requirementId);
    const structuralCorrection = result.factUpdates.some((fact) => {
      const bucket = structuralBucket(`${fact.key} ${fact.label}`);
      const prior = bucket ? structuralFactsBeforeTurn.get(bucket) : null;
      return Boolean(prior && prior !== fact.value.trim().toLowerCase());
    });
    const completedContext = `${completedRequirement?.id || ""} ${completedRequirement?.label || ""} ${result.factUpdates.map((fact) => `${fact.key} ${fact.label}`).join(" ")}`;
    let researchStage: { id: string; streams: ResearchStream[]; reason: string } | null = null;
    const initialPlanAlreadySpecific = createdInitialPlan && completedRequirement && !/product|type|identity|category|format|variant|subtype|intended_use|use case/i.test(`${completedRequirement.id} ${completedRequirement.label}`);
    if (initialPlanAlreadySpecific || /product|type|identity|category|format|variant|subtype|intended_use|use case/i.test(completedContext)) {
      researchStage = { id: "product_requirements", streams: ["quote_requirements", "product_edge_cases"], reason: "Product and use are now specific enough for supplier-requirement research" };
    } else if (/destination|delivery|location|postcode|postal|country/i.test(completedContext)) {
      researchStage = { id: "destination_compliance", streams: ["compliance"], reason: "Destination is now specific enough for compliance research" };
    } else if (/quantity|volume|moq|custom|branding|artwork|logo|print/i.test(completedContext)) {
      researchStage = { id: "commercial_feasibility", streams: ["commercial_feasibility"], reason: "Quantity or customization is now specific enough for commercial-feasibility research" };
    }
    if ((createdInitialPlan && initialPlanAlreadySpecific) || (result.appliedStatus === "completed" && researchStage) || result.needsReplan) {
      if (!researchStage) researchStage = { id: "product_requirements", streams: ["quote_requirements", "product_edge_cases"], reason: "Material sourcing requirements changed" };
      const backgroundReason = result.needsReplan ? result.replanReason || researchStage.reason : researchStage.reason;
      const stage = researchStage;
      after(async () => {
        try { await researchAndReplan(sessionId, backgroundReason, { stage: stage.id, streams: stage.streams, cancelExisting: structuralCorrection, force: result.needsReplan }); }
        catch (error) {
          if (!(error instanceof Error) || error.name !== "AbortError") console.warn("[planner-v3] Background research failed:", error instanceof Error ? error.message : "Unknown research error");
        }
      });
    }
    return NextResponse.json({ userMessage, assistantMessage, status: result.servedFromPlan ? "Next planned question ready." : `${model === "luna" ? "Luna" : "Terra"} replied.` });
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
