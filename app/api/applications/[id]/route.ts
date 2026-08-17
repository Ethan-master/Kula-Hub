import { authenticated, failure, unauthorized } from "@/lib/api/auth";
import { deleteDriveResumeFilesByMetadata, deleteResumeFromDrive } from "@/lib/google/drive";

type Context = { params: Promise<{ id: string }> };

export async function DELETE(_request: Request, context: Context) {
  const { id } = await context.params;
  const { supabase, user } = await authenticated();
  if (!user) return unauthorized();
  const { data: application, error: loadError } = await supabase
    .from("applications")
    .select("id,status,drive_file_id,resume_word_path,resume_pdf_path")
    .eq("id", id)
    .eq("user_id", user.id)
    .maybeSingle();
  if (loadError || !application) {
    return failure("Application not found.", loadError ? 500 : 404, loadError?.message);
  }
  if (["Pending", "Generating"].includes(application.status)) {
    return failure("Wait for resume processing to finish before deleting this application.", 409);
  }

  try {
    if (application.drive_file_id) {
      await deleteResumeFromDrive(application.drive_file_id, application.id, user.id);
    }
    await deleteDriveResumeFilesByMetadata(application.id, user.id);
  } catch (driveError) {
    return failure("Failed to delete the application's Google Drive resume files.", 502, driveError);
  }

  const paths = [...new Set([application.resume_word_path, application.resume_pdf_path])]
    .filter((value): value is string => Boolean(value));
  if (paths.length) {
    const { error: storageError } = await supabase.storage.from("resumes").remove(paths);
    if (storageError) {
      return failure("Failed to delete the application's legacy resume files.", 502, storageError.message);
    }
  }

  const { data: deleted, error } = await supabase
    .from("applications")
    .delete()
    .eq("id", id)
    .eq("user_id", user.id)
    .select("id")
    .maybeSingle();
  if (error) return failure("Failed to delete application.", 400, error.message);
  if (!deleted) return failure("Application not found.", 404);
  return Response.json({ success: true, message: "Application deleted successfully." });
}
