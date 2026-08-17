import { NextResponse } from "next/server";
import { authenticated, failure, unauthorized } from "@/lib/api/auth";
import { mapProfile } from "@/lib/api/mappers";
import { deleteDriveResumeFilesByMetadata, deleteResumeFromDrive } from "@/lib/google/drive";

type Context = { params: Promise<{ id: string }> };

const ARTIFACT_PAGE_SIZE = 500;
const DRIVE_DELETE_BATCH_SIZE = 10;
const STORAGE_DELETE_BATCH_SIZE = 100;

export const runtime = "nodejs";
export const maxDuration = 300;

export async function GET(_request: Request, context: Context) {
  const { id } = await context.params;
  const { supabase, user } = await authenticated();
  if (!user) return unauthorized();
  const { data, error } = await supabase.from("profiles").select("*").eq("id", id).single();
  if (error) return failure("Profile not found.", 404);
  return NextResponse.json(mapProfile(data));
}

export async function PATCH(request: Request, context: Context) {
  const { id } = await context.params;
  const { supabase, user } = await authenticated();
  if (!user) return unauthorized();
  const body = await request.json();
  const changes: Record<string, unknown> = {};
  if (body.fullName !== undefined) changes.full_name = body.fullName;
  if (body.email !== undefined) changes.email = body.email;
  if (body.phone !== undefined) changes.phone = body.phone;
  if (body.location !== undefined) changes.location = body.location;
  if (body.linkedin !== undefined) changes.linkedin = body.linkedin;
  if (Array.isArray(body.educations)) changes.educations = body.educations;
  if (Array.isArray(body.experiences)) changes.experiences = body.experiences;
  if (body.template !== undefined) changes.template = body.template;
  if (["active", "deactive"].includes(body.profileStatus)) changes.profile_status = body.profileStatus;

  const { data, error } = await supabase.from("profiles").update(changes).eq("id", id).select().single();
  if (error) return failure("Failed to update profile.", 400, error.message);
  return NextResponse.json(mapProfile(data));
}

export async function DELETE(_request: Request, context: Context) {
  const { id } = await context.params;
  const { supabase, user } = await authenticated();
  if (!user) return unauthorized();

  const { data: profile, error: profileError } = await supabase
    .from("profiles")
    .select("id")
    .eq("id", id)
    .eq("user_id", user.id)
    .maybeSingle();
  if (profileError || !profile) {
    return failure("Profile not found.", profileError ? 500 : 404, profileError?.message);
  }

  const applications: Array<{
    id: string;
    status: string;
    drive_file_id: string | null;
    resume_word_path: string | null;
    resume_pdf_path: string | null;
  }> = [];
  for (let from = 0; ; from += ARTIFACT_PAGE_SIZE) {
    const { data: page, error: applicationsError } = await supabase
      .from("applications")
      .select("id,status,drive_file_id,resume_word_path,resume_pdf_path")
      .eq("profile_id", id)
      .eq("user_id", user.id)
      .order("id", { ascending: true })
      .range(from, from + ARTIFACT_PAGE_SIZE - 1);
    if (applicationsError) {
      return failure("Failed to load the profile's resume files.", 500, applicationsError.message);
    }
    applications.push(...(page || []));
    if (!page || page.length < ARTIFACT_PAGE_SIZE) break;
  }

  if (applications.some((application) => ["Pending", "Generating"].includes(application.status))) {
    return failure("Wait for all resume processing to finish before deleting this profile.", 409);
  }

  const driveApplications = applications.filter((application) => application.drive_file_id);
  for (let from = 0; from < driveApplications.length; from += DRIVE_DELETE_BATCH_SIZE) {
    const results = await Promise.allSettled(
      driveApplications
        .slice(from, from + DRIVE_DELETE_BATCH_SIZE)
        .map((application) => deleteResumeFromDrive(
          application.drive_file_id as string,
          application.id,
          user.id,
        )),
    );
    const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failed) {
      return failure("Failed to delete one of the profile's Google Drive resumes.", 502, failed.reason);
    }
  }

  for (let from = 0; from < applications.length; from += DRIVE_DELETE_BATCH_SIZE) {
    const results = await Promise.allSettled(
      applications
        .slice(from, from + DRIVE_DELETE_BATCH_SIZE)
        .map((application) => deleteDriveResumeFilesByMetadata(application.id, user.id)),
    );
    const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failed) {
      return failure("Failed to clean up one of the profile's Google Drive resumes.", 502, failed.reason);
    }
  }

  const paths = [...new Set(applications
    .flatMap((application) => [application.resume_word_path, application.resume_pdf_path]))]
    .filter((value): value is string => Boolean(value));
  for (let from = 0; from < paths.length; from += STORAGE_DELETE_BATCH_SIZE) {
    const { error: storageError } = await supabase.storage
      .from("resumes")
      .remove(paths.slice(from, from + STORAGE_DELETE_BATCH_SIZE));
    if (storageError) {
      return failure("Failed to delete the profile's legacy resume files.", 502, storageError.message);
    }
  }

  const { data: deleted, error } = await supabase
    .from("profiles")
    .delete()
    .eq("id", id)
    .eq("user_id", user.id)
    .select("id")
    .maybeSingle();
  if (error) return failure("Failed to delete profile.", 400, error.message);
  if (!deleted) return failure("Profile not found.", 404);
  return new NextResponse(null, { status: 204 });
}
