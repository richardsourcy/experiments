import { NextResponse } from "next/server";
import { UPLOAD_BUCKET } from "@/lib/config";
import { adminSupabase } from "@/lib/supabase";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function DELETE() {
  try {
    const supabase = adminSupabase();
    const [{ data: sessions, error: sessionError }, { data: images, error: imageError }] = await Promise.all([
      supabase.from("study_sessions").select("id"),
      supabase.from("study_messages").select("image_object_path").not("image_object_path", "is", null),
    ]);
    if (sessionError) throw new Error(sessionError.message);
    if (imageError) throw new Error(imageError.message);

    const imagePaths = (images || []).flatMap((message) => typeof message.image_object_path === "string" ? [message.image_object_path] : []);
    for (let index = 0; index < imagePaths.length; index += 1000) {
      const { error } = await supabase.storage.from(UPLOAD_BUCKET).remove(imagePaths.slice(index, index + 1000));
      if (error) throw new Error(`Could not delete uploaded images: ${error.message}`);
    }
    const { error: deleteError } = await supabase.from("study_sessions").delete().neq("id", "");
    if (deleteError) throw new Error(`Could not clear study sessions: ${deleteError.message}`);
    return NextResponse.json({ deletedSessions: sessions?.length || 0 });
  } catch (cause) {
    const error = cause instanceof Error ? cause.message : "Could not clear study sessions.";
    return NextResponse.json({ error }, { status: 500 });
  }
}
