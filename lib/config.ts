import type { ModelKey, Topic } from "./types";

export const STUDY_NAME = "Sourcy guided chat";
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_ATTEMPTS = 3;
export const UPLOAD_BUCKET = "study-uploads";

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
  {
    id: "minimum_order_quantity",
    label: "Minimum order quantity",
    description: "MOQ, unit quantities, piece counts, boxes, pack sizes, quantity splits, and low-MOQ feasibility.",
    owner: "terra",
  },
  {
    id: "certifications",
    label: "Certifications and compliance",
    description: "Required certifications, safety standards, regulatory compliance, testing, and destination-specific product requirements.",
    owner: "terra",
  },
  {
    id: "product_specific_requirements",
    label: "Product-specific requirements",
    description: "Late-stage, supplier-critical edge cases only: functional requirements, performance conditions, compatibility, or must-have features. Never use this topic for use case, material, quality, customization, packaging, target price, MOQ, timeline, destination, certifications, or dimensions.",
    owner: "terra",
  },
];

export const TOPICS_BY_ID = Object.fromEntries(TOPICS.map((topic) => [topic.id, topic])) as Record<string, Topic>;
export const DEFAULT_TOPIC = TOPICS[0];
