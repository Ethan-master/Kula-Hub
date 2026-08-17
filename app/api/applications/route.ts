import { NextResponse } from "next/server";
import { authenticated, failure, unauthorized } from "@/lib/api/auth";
import { DRIVE_UPLOAD_IN_PROGRESS } from "@/lib/resume/generation-state";

const APPLICATION_PAGE_SIZE = 20;
// Keep the status-poll URL comfortably below common proxy request-line limits.
const ACTIVE_APPLICATION_LIMIT = 40;
const APPLICATION_STATUSES = new Set([
  "Pending",
  "Generating",
  "Generated",
  "Downloaded",
  "Applied",
  "Failed",
  "Expired",
]);

const APPLICATION_LIST_SELECT = `
  id,
  profile_id,
  job_title,
  company,
  is_closed,
  job_url,
  resume_word_path,
  drive_file_id,
  drive_docx_link,
  drive_docx_download_link,
  drive_upload_error,
  date_applied,
  created_at,
  updated_at,
  status,
  generation_error,
  profiles (
    id,
    full_name
  )
`;

type ApplicationListRow = Record<string, any>;

function mapApplicationListRow(row: ApplicationListRow) {
  const driveUploadInProgress = row.drive_upload_error === DRIVE_UPLOAD_IN_PROGRESS;
  const resumeAvailable = Boolean(row.drive_file_id || row.resume_word_path);

  return {
    _id: row.id,
    job_title: row.job_title,
    company: row.company,
    is_closed: row.is_closed,
    job_url: row.job_url,
    resumeWordPath: resumeAvailable ? `/applications/${row.id}/download` : null,
    hasLegacyResume: Boolean(row.resume_word_path),
    driveDocxLink: row.drive_docx_link || null,
    driveDocxDownloadLink: row.drive_docx_download_link || null,
    driveUploadError: driveUploadInProgress ? null : row.drive_upload_error || null,
    driveUploadInProgress,
    date_applied: row.date_applied,
    created_at: row.created_at,
    updatedAt: row.updated_at,
    status: row.status,
    generationError: row.generation_error,
    profile: row.profiles
      ? { _id: row.profiles.id, fullName: row.profiles.full_name }
      : { _id: row.profile_id, fullName: "" },
  };
}

function parsePage(value: string | null) {
  const page = Number.parseInt(value || "1", 10);
  return Number.isFinite(page) && page > 0 ? page : 1;
}

function parseDate(value: string | null) {
  if (!value) return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

function escapeLikePattern(value: string) {
  return value.replace(/[\\%_]/g, "\\$&");
}

export async function GET(request: Request) {
  const { supabase, user } = await authenticated();
  if (!user) return unauthorized();

  const searchParams = new URL(request.url).searchParams;
  const page = parsePage(searchParams.get("page"));
  const company = searchParams.get("company")?.trim().slice(0, 200) || "";
  const requestedStatus = searchParams.get("status") || "";
  const status = APPLICATION_STATUSES.has(requestedStatus) ? requestedStatus : "";
  const dateFrom = parseDate(searchParams.get("dateFrom"));
  const dateTo = parseDate(searchParams.get("dateTo"));
  const rangeStart = (page - 1) * APPLICATION_PAGE_SIZE;

  let listQuery = supabase
    .from("applications")
    .select(APPLICATION_LIST_SELECT, { count: "exact" })
    .eq("user_id", user.id);

  if (company) {
    listQuery = listQuery.ilike("company", `%${escapeLikePattern(company)}%`);
  }

  if (status === "Expired") {
    listQuery = listQuery.eq("is_closed", true);
  } else if (status) {
    listQuery = listQuery.eq("is_closed", false).eq("status", status);
  }

  if (dateFrom) listQuery = listQuery.gte("date_applied", dateFrom);
  if (dateTo) listQuery = listQuery.lt("date_applied", dateTo);

  const [listResult, activeResult] = await Promise.all([
    listQuery
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .range(rangeStart, rangeStart + APPLICATION_PAGE_SIZE - 1),
    supabase
      .from("applications")
      .select("id")
      .eq("user_id", user.id)
      .in("status", ["Pending", "Generating"])
      .order("created_at", { ascending: true })
      .limit(ACTIVE_APPLICATION_LIMIT),
  ]);

  if (listResult.error) {
    return failure("Failed to fetch applications.", 500, listResult.error.message);
  }
  if (activeResult.error) {
    return failure("Failed to fetch active application statuses.", 500, activeResult.error.message);
  }

  const total = listResult.count || 0;
  const totalPages = Math.max(1, Math.ceil(total / APPLICATION_PAGE_SIZE));

  return NextResponse.json({
    success: true,
    data: (listResult.data || []).map(mapApplicationListRow),
    pagination: {
      page,
      pageSize: APPLICATION_PAGE_SIZE,
      total,
      totalPages,
    },
    activeIds: (activeResult.data || []).map((row) => row.id),
  }, {
    headers: { "Cache-Control": "private, no-store" },
  });
}
