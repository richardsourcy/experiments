import { NextRequest, NextResponse } from "next/server";
import { DEFAULT_MODEL, DEFAULT_TOPIC, MAX_IMAGE_BYTES, UPLOAD_BUCKET } from "@/lib/config";
import { callModel, selectRoute } from "@/lib/routing";
import { adminSupabase } from "@/lib/supabase";
import { SOURCY_SYSTEM_PROMPT } from "@/lib/system-prompt";
import type { ModelKey, Override, StudyMessage } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const validSessionId = (value: string) => /^[a-zA-Z0-9-]{16,80}$/.test(value);
const safeFilename = (name: string) => name.toLowerCase().replace(/[^a-z0-9._-]/g, "-").slice(-120) || "image";

type SessionState = {
  id: string;
  active_topic_id: string;
  active_model: ModelKey;
  pending_candidate: string | null;
  candidate_count: number;
};

async function sessionState(sessionId: string): Promise<SessionState> {
  const supabase = adminSupabase();
  const { data, error } = await supabase.from("study_sessions").select("*").eq("id", sessionId).maybeSingle();
  if (error) throw new Error(error.message);
  if (data) return data as SessionState;
  const created = {
    id: sessionId,
    active_topic_id: DEFAULT_TOPIC.id,
    active_model: DEFAULT_MODEL,
    pending_candidate: null,
    candidate_count: 0,
  };
  const { error: insertError } = await supabase.from("study_sessions").insert(created);
  if (insertError) throw new Error(insertError.message);
  return created;
}

async function appendMessage(message: Omit<StudyMessage, "id" | "created_at">): Promise<StudyMessage> {
  const { data, error } = await adminSupabase().from("study_messages").insert(message).select("*").single();
  if (error || !data) throw new Error(error?.message || "Could not store the study message.");
  return data as StudyMessage;
}

async function recordEvent(event: Record<string, unknown>) {
  const { error } = await adminSupabase().from("study_events").insert(event);
  if (error) throw new Error(error.message);
}

export async function POST(request: NextRequest) {
  let sessionId = "";
  let model: ModelKey = DEFAULT_MODEL;
  let topicId = DEFAULT_TOPIC.id;
  let routingReason = "failed";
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
    const state = await sessionState(sessionId);
    const { data: existing, error: historyError } = await supabase.from("study_messages").select("*").eq("session_id", sessionId).order("ordinal");
    if (historyError) throw new Error(historyError.message);
    const history = (existing || []) as StudyMessage[];
    const route = await selectRoute(state, history, text, override);
    model = route.model;
    topicId = route.topic.id;
    routingReason = route.reason;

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
      topic_id: topicId,
      routing_reason: routingReason,
      duration_ms: null,
      attempts: null,
      image_object_path: imageObjectPath,
      image_name: image instanceof File && image.size ? image.name : null,
      image_mime_type: image instanceof File && image.size ? image.type : null,
    });

    const baseSystemPrompt = process.env.NODE_ENV === "development" && customSystemPrompt ? customSystemPrompt : SOURCY_SYSTEM_PROMPT;
    const stageSystemPrompt = `${baseSystemPrompt}\n\n<runtime_workflow_state>\nThe user is responding to the ${route.topic.label} stage. Respond to their latest message, then gather the next stage: ${route.nextTopic.label}. Ask at most one question. If the next stage is Request for quotation, produce the final RFQ instead of asking another question. Do not mention this runtime state.\n</runtime_workflow_state>`;
    const reply = await callModel([...history, userMessage], model, stageSystemPrompt);
    const assistantMessage = await appendMessage({
      session_id: sessionId,
      ordinal: history.length + 2,
      role: "assistant",
      content: reply.text,
      model_key: model,
      topic_id: route.nextTopic.id,
      routing_reason: routingReason,
      duration_ms: reply.durationMs,
      attempts: reply.attempts,
      image_object_path: null,
      image_name: null,
      image_mime_type: null,
    });
    await supabase.from("study_sessions").update({
      active_topic_id: route.nextTopic.id,
      active_model: DEFAULT_MODEL,
      pending_candidate: route.state.pending_candidate,
      candidate_count: route.state.candidate_count,
      updated_at: new Date().toISOString(),
    }).eq("id", sessionId);
    await recordEvent({ kind: "response", session_id: sessionId, model_key: model, topic_id: topicId, routing_reason: routingReason, router_latency_ms: route.routerLatencyMs, duration_ms: reply.durationMs, attempts: reply.attempts, success: true });
    return NextResponse.json({ userMessage, assistantMessage, status: `${model === "luna" ? "Luna" : "Terra"} replied.` });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Response failed.";
    if (sessionId && validSessionId(sessionId)) {
      try {
        if (userMessage) await recordEvent({ kind: "response", session_id: sessionId, model_key: model, topic_id: topicId, routing_reason: routingReason, router_latency_ms: 0, duration_ms: 0, attempts: 3, success: false });
      } catch { /* preserve the original model error */ }
    }
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
