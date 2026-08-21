import { DEFAULT_TOPIC, MAX_ATTEMPTS, MODELS, TOPICS, TOPICS_BY_ID, UPLOAD_BUCKET } from "./config";
import { adminSupabase } from "./supabase";
import { SOURCY_SYSTEM_PROMPT } from "./system-prompt";
import type { ModelKey, Override, StudyMessage, Topic } from "./types";

type SessionState = {
  id: string;
  active_topic_id: string;
  active_model: ModelKey;
  pending_candidate: string | null;
  candidate_count: number;
};

type Route = { topic: Topic; model: ModelKey; reason: string; routerLatencyMs: number; state: Pick<SessionState, "pending_candidate" | "candidate_count"> };

const sleep = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function routerText(messages: StudyMessage[]) {
  return messages.slice(-6).filter((message) => message.content).map((message) => ({ role: message.role, text: message.content }));
}

function parseJson(raw: string): Record<string, unknown> | null {
  const stripped = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try { return JSON.parse(stripped) as Record<string, unknown>; } catch {
    const match = stripped.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try { return JSON.parse(match[0]) as Record<string, unknown>; } catch { return null; }
  }
}

async function geminiRoute(activeTopic: Topic, messages: StudyMessage[], incomingText: string): Promise<{ value: Record<string, unknown> | null; durationMs: number }> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return { value: null, durationMs: 0 };
  const model = process.env.GEMINI_ROUTER_MODEL || "gemini-3.5-flash-lite";
  const prompt = "You are a private routing classifier for a guided conversation. Choose the topic that should own the next visible answer. A short acknowledgement or direct answer to the active question is a continuation. A clear return to an earlier topic is a backtrack. If a turn answers the active question and asks a new question, route to the new question. If two unresolved questions span topics, use the last explicit request. Use general for use case, material, quality, customization, packaging, target price, timeline, and destination. Product-specific requirements is only for late-stage supplier-critical edge cases, never for those earlier stages. If unsure, choose general. Never invent a topic ID. Return JSON only with topic_id, decision (continuation|new_topic|backtrack), and change_signal (explicit|ambiguous).";
  const payload = {
    systemInstruction: { parts: [{ text: prompt }] },
    contents: [{ role: "user", parts: [{ text: JSON.stringify({
      active_topic: activeTopic,
      topics: TOPICS,
      recent_conversation: routerText(messages),
      incoming_user_message: incomingText || "[The user attached an image without text.]",
    }) }] }],
    generationConfig: { responseMimeType: "application/json", maxOutputTokens: 80 },
  };
  const started = performance.now();
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
      });
      if (response.ok) {
        const data = await response.json() as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
        const text = data.candidates?.[0]?.content?.parts?.map((part) => part.text || "").join("") || "";
        return { value: parseJson(text), durationMs: Math.round(performance.now() - started) };
      }
      if (response.status !== 429 && response.status < 500) break;
    } catch { /* retry a transient network failure */ }
    if (attempt < MAX_ATTEMPTS) await sleep(250 * 2 ** (attempt - 1));
  }
  return { value: null, durationMs: Math.round(performance.now() - started) };
}

export async function selectRoute(session: SessionState, messages: StudyMessage[], incomingText: string, override: Override): Promise<Route> {
  const activeTopic = TOPICS_BY_ID[session.active_topic_id] || DEFAULT_TOPIC;
  const unchanged = (reason: string, routerLatencyMs = 0): Route => ({
    topic: activeTopic, model: activeTopic.owner, reason, routerLatencyMs,
    state: { pending_candidate: null, candidate_count: 0 },
  });
  const defaultLuna = (reason: string, routerLatencyMs = 0): Route => ({
    topic: DEFAULT_TOPIC, model: DEFAULT_TOPIC.owner, reason, routerLatencyMs,
    state: { pending_candidate: null, candidate_count: 0 },
  });
  if (override !== "automatic") return { ...unchanged("manual_override"), model: override };

  const { value, durationMs } = await geminiRoute(activeTopic, messages, incomingText);
  const candidateId = value?.topic_id;
  const decision = value?.decision;
  const signal = value?.change_signal;
  if (typeof candidateId !== "string" || !(candidateId in TOPICS_BY_ID) || !["continuation", "new_topic", "backtrack"].includes(String(decision))) {
    return defaultLuna("default_luna_router_unavailable", durationMs);
  }
  if (candidateId === activeTopic.id) return unchanged("continuation", durationMs);
  const candidate = TOPICS_BY_ID[candidateId];
  // Leaving a specialist topic is deliberately immediate: the non-specialist stages always belong to Luna.
  if (candidate.id === DEFAULT_TOPIC.id) return {
    topic: candidate, model: candidate.owner, reason: String(decision), routerLatencyMs: durationMs,
    state: { pending_candidate: null, candidate_count: 0 },
  };
  if (decision === "continuation") return unchanged("continuation", durationMs);
  if (signal === "explicit") return {
    topic: candidate, model: candidate.owner, reason: String(decision), routerLatencyMs: durationMs,
    state: { pending_candidate: null, candidate_count: 0 },
  };
  const count = session.pending_candidate === candidateId ? session.candidate_count + 1 : 1;
  if (count >= 2) return {
    topic: candidate, model: candidate.owner, reason: `${decision}_confirmed`, routerLatencyMs: durationMs,
    state: { pending_candidate: null, candidate_count: 0 },
  };
  return {
    ...unchanged("continuation_sticky", durationMs),
    state: { pending_candidate: candidateId, candidate_count: count },
  };
}

async function signedImageUrl(path: string): Promise<string> {
  const { data, error } = await adminSupabase().storage.from(UPLOAD_BUCKET).createSignedUrl(path, 60 * 30);
  if (error || !data?.signedUrl) throw new Error("The previous image could not be retrieved.");
  return data.signedUrl;
}

export async function providerInput(messages: StudyMessage[]) {
  return Promise.all(messages.map(async (message) => {
    if (message.role === "assistant") return { role: "assistant", content: [{ type: "output_text", text: message.content }] };
    const content: Array<Record<string, string>> = [];
    if (message.content) content.push({ type: "input_text", text: message.content });
    if (message.image_object_path) content.push({ type: "input_image", image_url: await signedImageUrl(message.image_object_path), detail: "auto" });
    return { role: "user", content };
  }));
}

function outputText(payload: { output_text?: string; output?: Array<{ type?: string; content?: Array<{ type?: string; text?: string }> }> }) {
  if (payload.output_text) return payload.output_text;
  return payload.output?.filter((item) => item.type === "message").flatMap((item) => item.content || [])
    .filter((part) => part.type === "output_text").map((part) => part.text || "").join("").trim() || "";
}

export async function callModel(messages: StudyMessage[], model: ModelKey, systemPrompt?: string): Promise<{ text: string; durationMs: number; attempts: number }> {
  const openRouterKey = process.env.OPENROUTER_API_KEY;
  const directOpenAiKey = process.env.OPENAI_API_KEY;
  const apiKey = directOpenAiKey || openRouterKey;
  const usingOpenRouter = !directOpenAiKey && Boolean(openRouterKey);
  if (!apiKey) throw new Error("An OpenAI or OpenRouter API key is not configured on the server.");
  const input = await providerInput(messages);
  const payload = {
    model: MODELS[model].id,
    instructions: systemPrompt || SOURCY_SYSTEM_PROMPT,
    input,
    store: false,
  };
  const started = performance.now();
  let lastError = "The model could not complete this request.";
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetch(usingOpenRouter ? "https://openrouter.ai/api/v1/responses" : "https://api.openai.com/v1/responses", {
        method: "POST", headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", ...(usingOpenRouter ? { "HTTP-Referer": "http://localhost:3000", "X-Title": "Sourcy routing study" } : {}) }, body: JSON.stringify(payload),
      });
      const data = await response.json() as { error?: { message?: string }; output_text?: string; output?: Array<{ type?: string; content?: Array<{ type?: string; text?: string }> }> };
      if (response.ok) {
        const text = outputText(data);
        if (!text) throw new Error(`${MODELS[model].label} returned an empty response.`);
        return { text, durationMs: Math.round(performance.now() - started), attempts: attempt };
      }
      lastError = data.error?.message || lastError;
      if (response.status !== 429 && response.status < 500) break;
    } catch (error) { lastError = error instanceof Error ? error.message : lastError; }
    if (attempt < MAX_ATTEMPTS) await sleep(250 * 2 ** (attempt - 1));
  }
  throw new Error(lastError);
}
