export type ModelKey = "luna" | "terra";
export type Override = "automatic" | ModelKey;

export type StudyMessage = {
  id: string;
  session_id: string;
  ordinal: number;
  role: "user" | "assistant";
  content: string;
  model_key: ModelKey | null;
  topic_id: string | null;
  routing_reason: string | null;
  duration_ms: number | null;
  attempts: number | null;
  image_object_path: string | null;
  image_name: string | null;
  image_mime_type: string | null;
  created_at: string;
};

export type Topic = {
  id: string;
  label: string;
  description: string;
  owner: ModelKey;
};
