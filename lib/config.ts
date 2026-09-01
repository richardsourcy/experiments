import type { ModelKey } from "./types";

export const STUDY_NAME = "Sourcy guided chat";
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_ATTEMPTS = 3;
export const UPLOAD_BUCKET = "study-uploads";
export const DEFAULT_MODEL: ModelKey = "terra";
export const LEGACY_DEFAULT_TOPIC_ID = "planner_v3";

const usingDirectOpenAi = Boolean(process.env.OPENAI_API_KEY);

function modelId(configured: string | undefined, directId: string) {
  const id = configured || (usingDirectOpenAi ? directId : `openai/${directId}`);
  // OpenRouter requires the provider prefix; OpenAI's own API rejects it.
  return usingDirectOpenAi ? id.replace(/^openai\//, "") : id;
}

export const MODELS: Record<ModelKey, { id: string; label: string }> = {
  luna: { id: modelId(process.env.OPENAI_LUNA_MODEL, "gpt-5.6-luna"), label: "Luna" },
  terra: { id: modelId(process.env.OPENAI_TERRA_MODEL, "gpt-5.6-terra"), label: "Terra" },
};
