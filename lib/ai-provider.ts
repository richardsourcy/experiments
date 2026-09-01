import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModel } from "ai";
import { MODELS } from "./config";
import type { ModelKey } from "./types";

const directOpenAi = process.env.OPENAI_API_KEY
  ? createOpenAI({ apiKey: process.env.OPENAI_API_KEY })
  : null;

const openRouter = !directOpenAi && process.env.OPENROUTER_API_KEY
  ? createOpenAICompatible({
      name: "openrouter",
      apiKey: process.env.OPENROUTER_API_KEY,
      baseURL: "https://openrouter.ai/api/v1",
      supportsStructuredOutputs: true,
      headers: { "HTTP-Referer": "http://localhost:3000", "X-Title": "Sourcy planner study" },
    })
  : null;

export function aiModel(model: ModelKey): LanguageModel {
  if (directOpenAi) return directOpenAi(MODELS[model].id);
  if (openRouter) return openRouter(MODELS[model].id);
  throw new Error("An OpenAI or OpenRouter API key is not configured on the server.");
}

export function webResearchTool() {
  return directOpenAi?.tools.webSearch({ searchContextSize: "medium" }) || null;
}

export function hasLiveWebResearch() {
  return Boolean(directOpenAi);
}
