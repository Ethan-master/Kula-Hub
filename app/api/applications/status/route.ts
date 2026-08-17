import { NextResponse } from "next/server";
import { authenticated, failure, unauthorized } from "@/lib/api/auth";
import { DRIVE_UPLOAD_IN_PROGRESS } from "@/lib/resume/generation-state";

// Forty UUIDs keep the GET query below common 2 KiB request-line limits.
const MAX_IDS = 40;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const STATUS_SELECT = `
  id,
  status,
  is_closed,
  resume_word_path,
  drive_file_id,
  drive_docx_link,
  drive_docx_download_link,
  drive_upload_error,
  generation_error,
  updated_at
`;

function mapStatusUpdate(row: Record<string, any>) {
  const driveUploadInProgress = row.drive_upload_error === DRIVE_UPLOAD_IN_PROGRESS;
  const resumeAvailable = Boolean(row.drive_file_id || row.resume_word_path);

  return {
    _id: row.id,
    status: row.status,
    is_closed: row.is_closed,
    resumeWordPath: resumeAvailable ? `/applications/${row.id}/download` : null,
    hasLegacyResume: Boolean(row.resume_word_path),
    driveDocxLink: row.drive_docx_link || null,
    driveDocxDownloadLink: row.drive_docx_download_link || null,
    driveUploadError: driveUploadInProgress ? null : row.drive_upload_error || null,
    driveUploadInProgress,
    generationError: row.generation_error,
    updatedAt: row.updated_at,
  };
}

export async function GET(request: Request) {
  const { supabase, user } = await authenticated();
  if (!user) return unauthorized();

  const searchParams = new URL(request.url).searchParams;
  const ids = Array.from(new Set(
    (searchParams.get("ids") || "")
      .split(",")
      .map((id) => id.trim())
      .filter((id) => UUID_PATTERN.test(id)),
  )).slice(0, MAX_IDS);

  if (ids.length === 0) {
    return NextResponse.json({
      success: true,
      updates: [],
      activeIds: [],
      checkedAt: new Date().toISOString(),
    }, { headers: { "Cache-Control": "private, no-store" } });
  }

  const [updatesResult, activeResult] = await Promise.all([
    supabase
      .from("applications")
      .select(STATUS_SELECT)
      .eq("user_id", user.id)
      .in("id", ids),
    supabase
      .from("applications")
      .select("id")
      .eq("user_id", user.id)
      .in("status", ["Pending", "Generating"])
      .order("created_at", { ascending: true })
      .limit(MAX_IDS),
  ]);

  if (updatesResult.error) {
    return failure("Failed to check application statuses.", 500, updatesResult.error.message);
  }
  if (activeResult.error) {
    return failure("Failed to check active applications.", 500, activeResult.error.message);
  }

  return NextResponse.json({
    success: true,
    updates: (updatesResult.data || []).map(mapStatusUpdate),
    activeIds: (activeResult.data || []).map((row) => row.id),
  }, {
    headers: { "Cache-Control": "private, no-store" },
  });
}
