import { NextResponse } from "next/server";
import { authenticated, failure, unauthorized } from "@/lib/api/auth";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function GET(request: Request) {
  const { supabase, user } = await authenticated();
  if (!user) return unauthorized();

  const searchParams = new URL(request.url).searchParams;
  const profileId = searchParams.get("profileId")?.trim() || "";
  const company = searchParams.get("company")?.trim().slice(0, 200) || "";

  if (!UUID_PATTERN.test(profileId) || !company) {
    return NextResponse.json({ success: true, duplicate: false }, {
      headers: { "Cache-Control": "private, no-store" },
    });
  }

  const { data, error } = await supabase.rpc("has_application_company", {
    candidate_profile_id: profileId,
    candidate_company: company,
  });

  if (error) {
    return failure("Failed to check for an existing company.", 500, error.message);
  }

  return NextResponse.json({ success: true, duplicate: data === true }, {
    headers: { "Cache-Control": "private, no-store" },
  });
}
