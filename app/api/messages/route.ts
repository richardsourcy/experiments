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
    const { data, error } = await adminSupabase().from("study_messages").select("*").eq("session_id", sessionId).order("ordinal");
    if (error) throw error;
    const supabase = adminSupabase();
    const messages = await Promise.all((data || []).map(async (message) => {
      if (!message.image_object_path) return message;
      const { data: signed } = await supabase.storage.from(UPLOAD_BUCKET).createSignedUrl(message.image_object_path, 60 * 30);
      return { ...message, image_url: signed?.signedUrl || null };
    }));
    const plan = await loadPlan(sessionId!);
    return NextResponse.json({ messages, suggestedChoices: activeSuggestedChoices(plan) });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Could not load this conversation." }, { status: 500 });
  }
}
