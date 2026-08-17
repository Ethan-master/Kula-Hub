import { after, NextResponse } from "next/server";
import { authenticated, failure, unauthorized } from "@/lib/api/auth";
import { sendApplicationQueueWake } from "@/lib/resume/queue-server";

type Context = { params: Promise<{ id: string }> };

export async function POST(_request: Request, context: Context) {
  const { id } = await context.params;
  const { supabase, user } = await authenticated();
  if (!user) return unauthorized();

  const { data: application, error: loadError } = await supabase
    .from("applications")
    .select(`
      id,status,updated_at,queue_previous_status,
      resume_word_path,
      drive_file_id,drive_docx_link,drive_docx_download_link
    `)
    .eq("id", id)
    .eq("user_id", user.id)
    .maybeSingle();
  if (loadError || !application) {
    return failure("Application could not be loaded.", loadError ? 500 : 404, loadError?.message);
  }

  if (application.drive_file_id && !application.resume_word_path) {
    return NextResponse.json({
      success: true,
      kind: "completed",
      message: "Google Drive resume is already available.",
      data: {
        driveDocxLink: application.drive_docx_link
          || `https://drive.google.com/file/d/${application.drive_file_id}/view`,
        driveDocxDownloadLink: application.drive_docx_download_link
          || `/api/applications/${id}/download`,
      },
    });
  }

  const hasLegacyStoredResume = Boolean(application.resume_word_path);

  const updatedAt = Date.parse(application.updated_at);
  const staleGenerating = application.status === "Generating"
    && Number.isFinite(updatedAt)
    && Date.now() - updatedAt >= 6 * 60 * 1000;
  if (application.status === "Generating" && !staleGenerating) {
    return failure("This application is already being processed.", 409);
  }

  const previousStatus = hasLegacyStoredResume
    ? (["Downloaded", "Applied"].includes(application.status)
        ? application.status
        : application.queue_previous_status)
    : null;
  const { data: queued, error: queueError } = await supabase
    .from("applications")
    .update({
      status: "Pending",
      generation_error: null,
      drive_upload_error: null,
      queue_previous_status: previousStatus,
    })
    .eq("id", id)
    .eq("user_id", user.id)
    .eq("status", application.status)
    .eq("updated_at", application.updated_at)
    .select("id")
    .maybeSingle();
  if (queueError) return failure("Google Drive upload could not be queued.", 500, queueError.message);
  if (!queued) return failure("The application status changed before it could be queued.", 409);

  after(async () => {
    try {
      await sendApplicationQueueWake({ userId: user.id, applicationId: id });
    } catch {
      // The authenticated user-area runner also wakes the same Supabase queue.
    }
  });

  return NextResponse.json({
    success: true,
    kind: "queued",
    message: application.drive_file_id && hasLegacyStoredResume
      ? "Legacy Supabase Storage cleanup was added to the queue."
      : hasLegacyStoredResume
      ? "Legacy resume migration to Google Drive was added to the queue."
      : "No stored resume was available, so full resume generation was added to the queue.",
    data: { _id: id, status: "Pending" },
  }, { status: 202 });
}
