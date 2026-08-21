import { NextRequest, NextResponse } from "next/server";
import { UPLOAD_BUCKET } from "@/lib/config";
import { adminSupabase } from "@/lib/supabase";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function DELETE(request: NextRequest) {
  try {
    const body = await request.json().catch(() => ({}));
    const keepConversationIds = Array.isArray(body.keepConversationIds)
      ? body.keepConversationIds.filter((id: unknown): id is string => typeof id === "string" && /^[a-zA-Z0-9-]{16,80}$/.test(id))
      : [];
    const supabase = adminSupabase();
    const [{ data: sessions, error: sessionError }, { data: images, error: imageError }] = await Promise.all([
      supabase.from("study_sessions").select("id"),
      supabase.from("study_messages").select("session_id, image_object_path").not("image_object_path", "is", null),
    ]);
    if (sessionError) throw new Error(sessionError.message);
    if (imageError) throw new Error(imageError.message);

    const keepIds = new Set(keepConversationIds);
    const deletedConversationIds = (sessions || []).flatMap((session) => keepIds.has(session.id) ? [] : [session.id]);
    const deletedConversationSet = new Set(deletedConversationIds);
    const imagePaths = (images || []).flatMap((message) => typeof message.image_object_path === "string" && deletedConversationSet.has(message.session_id) ? [message.image_object_path] : []);
    for (let index = 0; index < imagePaths.length; index += 1000) {
      const { error } = await supabase.storage.from(UPLOAD_BUCKET).remove(imagePaths.slice(index, index + 1000));
      if (error) throw new Error(`Could not delete uploaded images: ${error.message}`);
    }
    for (let index = 0; index < deletedConversationIds.length; index += 1000) {
      const { error: deleteError } = await supabase.from("study_sessions").delete().in("id", deletedConversationIds.slice(index, index + 1000));
      if (deleteError) throw new Error(`Could not clear study conversations: ${deleteError.message}`);
    }
    return NextResponse.json({ deletedConversations: deletedConversationIds.length, retainedFavorites: keepConversationIds.length });
  } catch (cause) {
    const error = cause instanceof Error ? cause.message : "Could not clear study conversations.";
    return NextResponse.json({ error }, { status: 500 });
  }
}
