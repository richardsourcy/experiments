import type { ModelKey, Topic } from "./types";

export const STUDY_NAME = "Sourcy guided chat";
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_ATTEMPTS = 3;
export const UPLOAD_BUCKET = "study-uploads";

export const MODELS: Record<ModelKey, { id: string; label: string }> = {
  luna: { id: process.env.OPENAI_LUNA_MODEL || (!process.env.OPENAI_API_KEY && process.env.OPENROUTER_API_KEY ? "openai/gpt-5.6-luna" : "gpt-5.6-luna"), label: "Luna" },
  terra: { id: process.env.OPENAI_TERRA_MODEL || (!process.env.OPENAI_API_KEY && process.env.OPENROUTER_API_KEY ? "openai/gpt-5.6-terra" : "gpt-5.6-terra"), label: "Terra" },
};

export const TOPICS: Topic[] = [
  {
    id: "general",
    label: "General sourcing guidance",
    description: "Any topic not explicitly assigned to a specialist.",
    owner: "luna",
  },
  {
    id: "product_size",
    label: "Product size and dimensions",
    description: "Dimensions, measurements, sizing, proportions, and physical specifications.",
    owner: "terra",
  },
];

export const TOPICS_BY_ID = Object.fromEntries(TOPICS.map((topic) => [topic.id, topic])) as Record<string, Topic>;
export const DEFAULT_TOPIC = TOPICS[0];
