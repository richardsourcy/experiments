import { NextRequest, NextResponse } from "next/server";
import { UPLOAD_BUCKET } from "@/lib/config";
import { activeSuggestedChoices, loadPlan } from "@/lib/planner";
import { adminSupabase } from "@/lib/supabase";

export const dynamic = "force-dynamic";

function validSessionId(value: string | null) {
  return Boolean(value && /^[a-zA-Z0-9-]{16,80}$/.test(value));
}

export async function GET(request: NextRequest) {
  const sessionId = request.nextUrl.searchParams.get("sessionId");
  if (!validSessionId(sessionId)) return NextResponse.json({ error: "Invalid study session." }, { status: 400 });
  try {
    const supabase = adminSupabase();
    const [{ data, error }, { data: decisions, error: decisionError }] = await Promise.all([
      supabase.from("study_messages").select("*").eq("session_id", sessionId).order("ordinal"),
      supabase.from("study_turn_decisions").select("assistant_message_id, context_snapshot").eq("session_id", sessionId),
    ]);
    if (error) throw error;
    if (decisionError) throw decisionError;
    const latencyByMessage = new Map((decisions || []).flatMap((decision) => {
      const breakdown = decision.context_snapshot?._debug?.latencyBreakdown;
      return decision.assistant_message_id && breakdown ? [[decision.assistant_message_id, breakdown] as const] : [];
    }));
    const messages = await Promise.all((data || []).map(async (message) => {
      const withLatency = { ...message, latency_breakdown: latencyByMessage.get(message.id) || null };
      if (!message.image_object_path) return withLatency;
      const { data: signed } = await supabase.storage.from(UPLOAD_BUCKET).createSignedUrl(message.image_object_path, 60 * 30);
      return { ...withLatency, image_url: signed?.signedUrl || null };
    }));
    const plan = await loadPlan(sessionId!);
    return NextResponse.json({ messages, suggestedChoices: activeSuggestedChoices(plan) });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Could not load this conversation." }, { status: 500 });
  }
}
