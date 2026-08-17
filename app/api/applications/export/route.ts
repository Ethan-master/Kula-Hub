import { authenticated, failure, unauthorized } from "@/lib/api/auth";

const EXPORT_BATCH_SIZE = 500;
const MAX_EXPORT_ROWS = 2_000;
const MAX_EXPORT_BYTES = 10 * 1024 * 1024;
const APPLICATION_STATUSES = new Set([
  "Pending",
  "Generating",
  "Generated",
  "Downloaded",
  "Applied",
  "Failed",
  "Expired",
]);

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
  const format = searchParams.get("format") === "links" ? "links" : "json";
  const company = searchParams.get("company")?.trim().slice(0, 200) || "";
  const requestedStatus = searchParams.get("status") || "";
  const status = APPLICATION_STATUSES.has(requestedStatus) ? requestedStatus : "";
  const dateFrom = parseDate(searchParams.get("dateFrom"));
  const dateTo = parseDate(searchParams.get("dateTo"));
  const selectColumns: string = format === "links"
    ? "id,job_url"
    : "id,job_url,job_title,company,description";
  const rows: Array<{
    id: string;
    job_url: string;
    job_title?: string;
    company?: string;
    description?: string;
  }> = [];

  // Read one row past the cap so an export with exactly MAX_EXPORT_ROWS is
  // accepted while a larger result is reported rather than silently cut off.
  for (let offset = 0; offset <= MAX_EXPORT_ROWS; offset += EXPORT_BATCH_SIZE) {
    let query = supabase
      .from("applications")
      .select(selectColumns)
      .eq("user_id", user.id);

    if (company) query = query.ilike("company", `%${escapeLikePattern(company)}%`);
    if (status === "Expired") {
      query = query.eq("is_closed", true);
    } else if (status) {
      query = query.eq("is_closed", false).eq("status", status);
    }
    if (dateFrom) query = query.gte("date_applied", dateFrom);
    if (dateTo) query = query.lt("date_applied", dateTo);

    const { data, error } = await query
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .range(offset, Math.min(offset + EXPORT_BATCH_SIZE - 1, MAX_EXPORT_ROWS));

    if (error) return failure("Failed to export applications.", 500, error.message);

    const batch = (data || []) as unknown as typeof rows;
    rows.push(...batch);
    if (batch.length < EXPORT_BATCH_SIZE) break;
  }

  if (rows.length > MAX_EXPORT_ROWS) {
    return failure(
      `More than ${MAX_EXPORT_ROWS.toLocaleString()} applications match this export. Narrow the filters and try again.`,
      413,
    );
  }

  const date = new Date().toISOString().slice(0, 10);
  const body = format === "links"
    ? rows.map((row) => row.job_url?.trim()).filter(Boolean).join("\n")
    : JSON.stringify(rows.map((row) => ({
        job_link: row.job_url || "",
        job_title: row.job_title || "",
        company: row.company || "",
      job_description: row.description || "",
    })), null, 2);

  if (Buffer.byteLength(body, "utf8") > MAX_EXPORT_BYTES) {
    return failure(
      "This export exceeds 10 MiB. Narrow the filters and try again.",
      413,
    );
  }

  return new Response(body, {
    headers: {
      "Cache-Control": "private, no-store",
      "Content-Disposition": `attachment; filename="${format === "links" ? "job_links" : "applications"}_${date}.${format === "links" ? "txt" : "json"}"`,
      "Content-Type": format === "links"
        ? "text/plain; charset=utf-8"
        : "application/json; charset=utf-8",
    },
  });
}
