import { NextResponse } from "next/server";
import { authenticated, failure, unauthorized } from "@/lib/api/auth";

type Context = { params: Promise<{ id: string }> };

export async function GET(_request: Request, context: Context) {
  const { id } = await context.params;
  const { supabase, user } = await authenticated();
  if (!user) return unauthorized();

  const { data, error } = await supabase
    .from("applications")
    .select("id,description")
    .eq("id", id)
    .eq("user_id", user.id)
    .maybeSingle();

  if (error) {
    return failure("Failed to fetch the application description.", 500, error.message);
  }
  if (!data) {
    return failure("Application not found.", 404);
  }

  return NextResponse.json({
    success: true,
    data: { _id: data.id, description: data.description || "" },
  }, {
    headers: { "Cache-Control": "private, no-store" },
  });
}
