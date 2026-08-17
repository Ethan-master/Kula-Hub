import { authenticated, failure, unauthorized } from "@/lib/api/auth";
import { DriveResumeNotFoundError, downloadResumeFromDrive } from "@/lib/google/drive";
import { resumeFilename } from "@/lib/resume/filename";

export const runtime = "nodejs";

type Context = { params: Promise<{ id: string }> };

const DRIVE_MISSING_STORAGE_FALLBACK =
  "The Google Drive resume is missing. The stale Drive reference was cleared; retry the Drive upload after this legacy Storage download.";
const DRIVE_MISSING_REGENERATE =
  "The generated resume is missing from Google Drive. Select Retry Generate to create a new resume.";

export async function GET(request: Request, context: Context) {
  const { id } = await context.params;
  const { supabase, user } = await authenticated();
  if (!user) return unauthorized();
  const requestedFormat = new URL(request.url).searchParams.get("format");
  if (requestedFormat && requestedFormat !== "docx") {
    return failure("Only DOCX resumes are available.", 400);
  }
  const { data: application, error } = await supabase.from("applications")
    .select("user_id,drive_file_id,resume_word_path,profiles(full_name)")
    .eq("id", id)
    .eq("user_id", user.id)
    .maybeSingle();
  if (error || !application) {
    return failure("Application not found.", error ? 500 : 404, error?.message);
  }

  let bytes: ArrayBuffer | undefined;
  if (application.drive_file_id) {
    const missingDriveId = application.drive_file_id;
    try {
      const driveResume = await downloadResumeFromDrive(missingDriveId, id, user.id);
      bytes = Uint8Array.from(driveResume.bytes).buffer;
    } catch (driveError) {
      if (!(driveError instanceof DriveResumeNotFoundError)) {
        return failure("Resume file could not be downloaded from Google Drive.", 502, driveError);
      }

      const hasStorageFallback = Boolean(application.resume_word_path);
      const diagnostic = hasStorageFallback
        ? DRIVE_MISSING_STORAGE_FALLBACK
        : DRIVE_MISSING_REGENERATE;
      let clearQuery = supabase
        .from("applications")
        .update({
          drive_file_id: null,
          drive_docx_link: null,
          drive_docx_download_link: null,
          drive_upload_error: diagnostic,
          ...(!hasStorageFallback ? {
            status: "Failed",
            generation_error: diagnostic,
            queue_previous_status: null,
          } : {}),
        })
        .eq("id", id)
        .eq("user_id", user.id)
        .eq("drive_file_id", missingDriveId);
      clearQuery = application.resume_word_path
        ? clearQuery.eq("resume_word_path", application.resume_word_path)
        : clearQuery.is("resume_word_path", null);
      const { data: cleared, error: clearError } = await clearQuery
        .select("id")
        .maybeSingle();
      if (clearError) {
        return failure("The missing Drive reference could not be cleared.", 500, clearError.message);
      }
      if (!cleared) {
        return failure("The resume file reference changed. Retry the download.", 409);
      }
      if (!hasStorageFallback) {
        return failure(DRIVE_MISSING_REGENERATE, 409);
      }
    }
  }

  if (!bytes) {
    const storagePath = application.resume_word_path;
    if (!storagePath) return failure("Resume has not been generated yet.", 404);

    const { data, error: downloadError } = await supabase.storage.from("resumes").download(storagePath);
    if (downloadError || !data) {
      return failure("Resume file could not be downloaded.", 500, downloadError?.message);
    }
    bytes = await data.arrayBuffer();
  }

  const { error: statusError } = await supabase
    .from("applications")
    .update({ status: "Downloaded" })
    .eq("id", id)
    .eq("user_id", user.id)
    .in("status", ["Generated", "Downloaded"]);
  if (statusError) return failure("Resume download status could not be updated.", 500, statusError.message);

  const profile = Array.isArray(application.profiles) ? application.profiles[0] : application.profiles;
  const filename = resumeFilename(profile?.full_name);
  return new Response(bytes, {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "private, no-store",
      "Content-Length": String(bytes.byteLength),
    },
  });
}
