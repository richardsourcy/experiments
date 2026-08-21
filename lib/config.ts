import type { ModelKey, Topic } from "./types";

export const STUDY_NAME = "Sourcy guided chat";
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_ATTEMPTS = 3;
export const UPLOAD_BUCKET = "study-uploads";
export const DEFAULT_MODEL: ModelKey = "terra";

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
    description: "Off-flow questions and legacy conversations that do not have a declared sourcing stage.",
    owner: "luna",
  },
  { id: "use_case", label: "Use case", description: "What the product will be used for.", owner: "luna" },
  { id: "material", label: "Material", description: "The material or material variant required for the product.", owner: "luna" },
  { id: "quality_expectations", label: "Quality expectations", description: "The expected quality level or durability.", owner: "luna" },
  { id: "customization", label: "Customization", description: "Product design, logos, artwork, or customization requirements.", owner: "luna" },
  { id: "packaging", label: "Packaging", description: "Product packaging requirements, if relevant.", owner: "luna" },
  { id: "target_price", label: "Target price", description: "The target unit price or budget.", owner: "luna" },
  {
    id: "minimum_order_quantity",
    label: "Minimum order quantity",
    description: "MOQ, unit quantities, piece counts, boxes, pack sizes, quantity splits, and low-MOQ feasibility.",
    owner: "terra",
  },
  { id: "timeline", label: "Timeline", description: "Delivery deadline or production timeline.", owner: "luna" },
  { id: "destination", label: "Destination", description: "Shipping country, city, ZIP, or postal code.", owner: "luna" },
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
  {
    id: "product_size",
    label: "Product size and dimensions",
    description: "An explicit change or return to dimensions, measurements, sizing, proportions, or physical specifications.",
    owner: "terra",
  },
  { id: "complete", label: "Request for quotation", description: "The requirements are complete and ready to summarize as an RFQ.", owner: "luna" },
];

export const TOPICS_BY_ID = Object.fromEntries(TOPICS.map((topic) => [topic.id, topic])) as Record<string, Topic>;
export const DEFAULT_TOPIC = TOPICS_BY_ID.use_case;

const NEXT_TOPIC_IDS: Record<string, string> = {
  use_case: "material",
  material: "quality_expectations",
  quality_expectations: "customization",
  customization: "packaging",
  packaging: "target_price",
  target_price: "minimum_order_quantity",
  minimum_order_quantity: "timeline",
  timeline: "destination",
  destination: "certifications",
  certifications: "product_specific_requirements",
  product_specific_requirements: "complete",
  product_size: "complete",
  complete: "complete",
  general: "use_case",
};

export function nextTopic(topic: Topic): Topic {
  return TOPICS_BY_ID[NEXT_TOPIC_IDS[topic.id]] || DEFAULT_TOPIC;
}
