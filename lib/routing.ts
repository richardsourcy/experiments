import { DEFAULT_MODEL, DEFAULT_TOPIC, MAX_ATTEMPTS, MODELS, nextTopic, TOPICS, TOPICS_BY_ID, UPLOAD_BUCKET } from "./config";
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

type Route = { topic: Topic; nextTopic: Topic; model: ModelKey; reason: string; routerLatencyMs: number; state: Pick<SessionState, "pending_candidate" | "candidate_count"> };

const sleep = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function routerText(messages: StudyMessage[]) {
  return messages.slice(-8).filter((message) => message.content).map((message) => ({ role: message.role, text: message.content }));
}

function parseJson(raw: string): Record<string, unknown> | null {
  const stripped = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try { return JSON.parse(stripped) as Record<string, unknown>; } catch {
    const match = stripped.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try { return JSON.parse(match[0]) as Record<string, unknown>; } catch { return null; }
  }
}

async function geminiInterrupt(currentTopic: Topic, messages: StudyMessage[], incomingText: string): Promise<{ value: Record<string, unknown> | null; durationMs: number }> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return { value: null, durationMs: 0 };
  const model = process.env.GEMINI_ROUTER_MODEL || "gemini-3.5-flash-lite";
  const priorQuestion = [...messages].reverse().find((message) => message.role === "assistant")?.content || "No prior assistant question is available.";
  const prompt = "You are a private interrupt classifier for a guided sourcing state machine. The declared current_stage owns the next reply by default. Decide whether the user is continuing that stage, explicitly jumping to another listed stage, or asking something off-flow. A terse answer such as a number, yes/no, or short phrase normally continues the declared current_stage. Only return jump when the user explicitly changes or returns to a different subject. Return JSON only: { decision: continue|jump|off_flow, stage_id?: one of the listed IDs }.";
  const payload = {
    systemInstruction: { parts: [{ text: prompt }] },
    contents: [{ role: "user", parts: [{ text: JSON.stringify({
      current_stage: currentTopic,
      prior_assistant_question: priorQuestion,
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
  const deterministic = (topic: Topic, reason: string, routerLatencyMs = 0): Route => ({
    topic, nextTopic: nextTopic(topic), model: DEFAULT_MODEL, reason, routerLatencyMs,
    state: { pending_candidate: null, candidate_count: 0 },
  });
  const offFlow = (reason: string, routerLatencyMs = 0): Route => ({
    topic: TOPICS_BY_ID.general, nextTopic: activeTopic, model: DEFAULT_MODEL, reason, routerLatencyMs,
    state: { pending_candidate: null, candidate_count: 0 },
  });
  if (override !== "automatic") return { ...deterministic(activeTopic, "manual_override"), model: override };

  const needsInterruptCheck = /\?|\b(actually|instead|rather|change|switch|go back|back to|by the way|also|what about|why|how)\b/i.test(incomingText);
  if (!needsInterruptCheck) return deterministic(activeTopic, "stage_default");
  const { value, durationMs } = await geminiInterrupt(activeTopic, messages, incomingText);
  if (value?.decision === "continue") return deterministic(activeTopic, "stage_continue", durationMs);
  if (value?.decision === "jump" && typeof value.stage_id === "string" && value.stage_id in TOPICS_BY_ID) {
    return deterministic(TOPICS_BY_ID[value.stage_id], "stage_jump", durationMs);
  }
  if (value?.decision === "off_flow") return offFlow("stage_off_flow", durationMs);
  return deterministic(activeTopic, "stage_default_router_unavailable", durationMs);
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
