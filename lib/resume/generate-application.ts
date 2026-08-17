import type { SupabaseClient } from "@supabase/supabase-js";
import { messageFromUnknown } from "@/lib/errors";
import {
  deleteDriveResumeFilesByMetadata,
  DriveResumeNotFoundError,
  googleDriveUploadsEnabled,
  uploadDocxAsGoogleDoc,
  verifyDriveResumeFile,
} from "@/lib/google/drive";
import { generateResumeJson } from "@/lib/resume/ai";
import { createDocx } from "@/lib/resume/documents";
import { resumeBaseName } from "@/lib/resume/filename";
import { DRIVE_UPLOAD_IN_PROGRESS } from "@/lib/resume/generation-state";
import type { ResumeProfile } from "@/lib/resume/types";

type ServerSupabaseClient = SupabaseClient;

type ApplicationStatus = "Pending" | "Generating" | "Generated" | "Downloaded" | "Applied" | "Failed";

type ProfileRecord = {
  full_name: string;
  email: string;
  phone: string;
  location: string;
  linkedin: string;
  template: string;
  experiences: unknown;
  educations: unknown;
};

type ApplicationRecord = {
  id: string;
  status: ApplicationStatus;
  description: string;
  updated_at: string;
  resume_word_path: string | null;
  drive_file_id: string | null;
  drive_docx_link: string | null;
  drive_docx_download_link: string | null;
  drive_upload_error: string | null;
  queue_previous_status: ApplicationStatus | null;
  profiles: ProfileRecord | ProfileRecord[] | null;
};

type GoogleDriveUpload = {
  fileId: string;
  viewLink: string;
  downloadLink: string;
};

type LegacyCleanupFailure = {
  diagnostic: string;
  driveMissing: boolean;
};

type GenerationData = {
  _id: string;
  status: ApplicationStatus;
  resumeWordPath?: string;
  driveDocxLink?: string | null;
  driveDocxDownloadLink?: string | null;
};

export type ApplicationResumeGenerationResult = {
  success: boolean;
  kind: "completed" | "in_progress" | "load_failed" | "generation_failed" | "drive_failed";
  status: number;
  message: string;
  error?: string;
  data?: GenerationData;
};

type GenerateApplicationResumeOptions = {
  supabase: ServerSupabaseClient;
  userId: string;
  applicationId: string;
  driveOnly?: boolean;
  queueClaimed?: boolean;
};

const DRIVE_UPLOAD_STAGE = "uploading the resume to Google Drive";
const GENERATING_STALE_AFTER_MS = 6 * 60 * 1000;

function profileFrom(source: ProfileRecord): ResumeProfile {
  return {
    fullName: source.full_name,
    email: source.email,
    phone: source.phone,
    location: source.location,
    linkedin: source.linkedin,
    template: source.template,
    experiences: Array.isArray(source.experiences)
      ? source.experiences as Array<Record<string, string>>
      : [],
    educations: Array.isArray(source.educations)
      ? source.educations as Array<Record<string, string>>
      : [],
  };
}

function finishedStatus(
  status: ApplicationStatus,
  queuePreviousStatus?: ApplicationStatus | null,
): ApplicationStatus {
  const effectiveStatus = queuePreviousStatus || status;
  return ["Downloaded", "Applied"].includes(effectiveStatus) ? effectiveStatus : "Generated";
}

function statusNeedsRecovery(status: ApplicationStatus) {
  return ["Pending", "Generating", "Failed"].includes(status);
}

function responseData(
  applicationId: string,
  status: ApplicationStatus,
  hasGeneratedResume: boolean,
  driveUpload?: GoogleDriveUpload | null,
): GenerationData {
  return {
    _id: applicationId,
    status,
    ...(hasGeneratedResume ? {
      resumeWordPath: `/applications/${applicationId}/download`,
    } : {}),
    ...(driveUpload !== undefined ? {
      driveDocxLink: driveUpload?.viewLink || null,
      driveDocxDownloadLink: driveUpload?.downloadLink || null,
    } : {}),
  };
}

function currentDriveUpload(application: ApplicationRecord): GoogleDriveUpload | null {
  if (!application.drive_file_id) return null;
  return {
    fileId: application.drive_file_id,
    viewLink: application.drive_docx_link
      || `https://drive.google.com/file/d/${application.drive_file_id}/view`,
    downloadLink: application.drive_docx_download_link
      || `/api/applications/${application.id}/download`,
  };
}

function wasUpdatedRecently(application: ApplicationRecord) {
  const lastUpdate = Date.parse(application.updated_at);
  return Number.isFinite(lastUpdate) && Date.now() - lastUpdate < GENERATING_STALE_AFTER_MS;
}

async function claimApplication(
  supabase: ServerSupabaseClient,
  userId: string,
  application: ApplicationRecord,
  changes: Record<string, unknown>,
) {
  let claim = supabase
    .from("applications")
    .update(changes)
    .eq("id", application.id)
    .eq("user_id", userId)
    .eq("status", application.status);
  if (application.updated_at) claim = claim.eq("updated_at", application.updated_at);

  const { data, error } = await claim.select("id").maybeSingle();
  if (error) throw error;
  return Boolean(data);
}

async function updateApplication(
  supabase: ServerSupabaseClient,
  userId: string,
  applicationId: string,
  changes: Record<string, unknown>,
) {
  const { data, error } = await supabase
    .from("applications")
    .update(changes)
    .eq("id", applicationId)
    .eq("user_id", userId)
    .select("id")
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new Error("The application no longer exists.");
}

async function recordLegacyCleanupFailure(
  supabase: ServerSupabaseClient,
  userId: string,
  applicationId: string,
  driveFileId: string,
  legacyDocxPath: string,
  diagnostic: string,
) {
  try {
    const { error } = await supabase
      .from("applications")
      .update({ drive_upload_error: diagnostic })
      .eq("id", applicationId)
      .eq("user_id", userId)
      .eq("drive_file_id", driveFileId)
      .eq("resume_word_path", legacyDocxPath);
    return error
      ? `${diagnostic} Cleanup retry state could not be saved: ${error.message}`
      : diagnostic;
  } catch (error) {
    return `${diagnostic} Cleanup retry state could not be saved: ${messageFromUnknown(error, "Unknown database error.")}`;
  }
}

async function cleanupLegacyResumeAfterDriveCommit(
  supabase: ServerSupabaseClient,
  userId: string,
  applicationId: string,
  driveFileId: string,
  legacyDocxPath: string,
): Promise<LegacyCleanupFailure | null> {
  try {
    await verifyDriveResumeFile(driveFileId, applicationId, userId);
  } catch (error) {
    const diagnostic = error instanceof DriveResumeNotFoundError
      ? "The Google Drive resume disappeared before legacy Supabase Storage cleanup."
      : `verifying the Google Drive resume before legacy Supabase Storage cleanup: ${messageFromUnknown(error, "Unknown Google Drive error.")}`;

    if (error instanceof DriveResumeNotFoundError) {
      try {
        const { error: clearDriveError } = await supabase
          .from("applications")
          .update({
            drive_file_id: null,
            drive_docx_link: null,
            drive_docx_download_link: null,
            drive_upload_error: diagnostic,
          })
          .eq("id", applicationId)
          .eq("user_id", userId)
          .eq("drive_file_id", driveFileId)
          .eq("resume_word_path", legacyDocxPath);
        return {
          diagnostic: clearDriveError
            ? `${diagnostic} The stale Drive reference could not be cleared: ${clearDriveError.message}`
            : diagnostic,
          driveMissing: true,
        };
      } catch (clearDriveError) {
        return {
          diagnostic: `${diagnostic} The stale Drive reference could not be cleared: ${messageFromUnknown(clearDriveError, "Unknown database error.")}`,
          driveMissing: true,
        };
      }
    }

    return {
      diagnostic: await recordLegacyCleanupFailure(
        supabase,
        userId,
        applicationId,
        driveFileId,
        legacyDocxPath,
        diagnostic,
      ),
      driveMissing: false,
    };
  }

  let storageError: { message: string } | null = null;
  try {
    const result = await supabase.storage.from("resumes").remove([legacyDocxPath]);
    storageError = result.error;
  } catch (error) {
    storageError = { message: messageFromUnknown(error, "Unknown Supabase Storage error.") };
  }
  if (storageError) {
    return {
      diagnostic: await recordLegacyCleanupFailure(
        supabase,
        userId,
        applicationId,
        driveFileId,
        legacyDocxPath,
        `removing the legacy Supabase resume after Drive verification: ${storageError.message}`,
      ),
      driveMissing: false,
    };
  }

  let clearError: { message: string } | null = null;
  try {
    const result = await supabase
      .from("applications")
      .update({
        resume_word_path: null,
        drive_upload_error: null,
      })
      .eq("id", applicationId)
      .eq("user_id", userId)
      .eq("drive_file_id", driveFileId)
      .eq("resume_word_path", legacyDocxPath)
      .select("id")
      .maybeSingle();
    clearError = result.error;
  } catch (error) {
    clearError = { message: messageFromUnknown(error, "Unknown database error.") };
  }
  if (clearError) {
    return {
      diagnostic: await recordLegacyCleanupFailure(
        supabase,
        userId,
        applicationId,
        driveFileId,
        legacyDocxPath,
        `clearing the removed legacy Supabase resume path: ${clearError.message}`,
      ),
      driveMissing: false,
    };
  }

  // No matching row means deletion or another worker won the CAS. The legacy
  // object is already gone, so there is nothing unsafe left to retry here.
  return null;
}

function legacyCleanupFailureResult(
  applicationId: string,
  status: ApplicationStatus,
  driveUpload: GoogleDriveUpload,
  failure: LegacyCleanupFailure,
): ApplicationResumeGenerationResult {
  return {
    success: false,
    kind: "drive_failed",
    status: 502,
    message: failure.driveMissing
      ? "The Drive resume is missing. The legacy Supabase copy was retained for another migration attempt."
      : "Resume is ready in Google Drive, but legacy Supabase Storage cleanup failed.",
    error: failure.diagnostic,
    data: responseData(applicationId, status, true, failure.driveMissing ? null : driveUpload),
  };
}

export async function generateApplicationResume({
  supabase,
  userId,
  applicationId,
  driveOnly = false,
  queueClaimed = false,
}: GenerateApplicationResumeOptions): Promise<ApplicationResumeGenerationResult> {
  const { data: loadedApplication, error: loadError } = await supabase
    .from("applications")
    .select("*,profiles(*)")
    .eq("id", applicationId)
    .eq("user_id", userId)
    .maybeSingle();

  if (loadError || !loadedApplication) {
    return {
      success: false,
      kind: "load_failed",
      status: loadError ? 500 : 404,
      message: "Application could not be loaded.",
      ...(loadError?.message ? { error: loadError.message } : {}),
    };
  }

  const application = loadedApplication as unknown as ApplicationRecord;
  if (queueClaimed && application.status !== "Generating") {
    return {
      success: false,
      kind: "load_failed",
      status: 409,
      message: "The queued application is no longer in Generating status.",
    };
  }

  let stage = "preparing the application";
  let driveWorkStarted = false;
  let driveMetadataSaveAttempted = false;
  const legacyDocxPath = application.resume_word_path || null;
  const hadDriveArtifact = Boolean(application.drive_file_id);
  const hadLegacyArtifact = Boolean(legacyDocxPath);
  const hadDurableArtifact = hadDriveArtifact || hadLegacyArtifact;
  const completionStatus = finishedStatus(application.status, application.queue_previous_status);
  let driveUpload = currentDriveUpload(application);

  try {
    stage = "reading the profile";
    const profileRecord = Array.isArray(application.profiles)
      ? application.profiles[0]
      : application.profiles;
    if (!profileRecord) throw new Error("The application does not have a valid profile.");
    const profile = profileFrom(profileRecord);

    const driveEnabled = googleDriveUploadsEnabled();
    const needsGeneration = !hadDurableArtifact;
    const needsLegacyDriveUpload = hadLegacyArtifact && !driveUpload;
    const driveUploadIsRunning = application.drive_upload_error === DRIVE_UPLOAD_IN_PROGRESS;

    if (driveOnly && needsGeneration) {
      return {
        success: false,
        kind: "generation_failed",
        status: 409,
        message: "No legacy resume is available to upload. Queue full resume generation instead.",
      };
    }

    if (
      !queueClaimed
      && needsGeneration
      && application.status === "Generating"
      && wasUpdatedRecently(application)
    ) {
      return {
        success: true,
        kind: "in_progress",
        status: 202,
        message: "Resume generation is already in progress.",
        data: responseData(applicationId, "Generating", false),
      };
    }

    if (
      !queueClaimed
      && needsLegacyDriveUpload
      && (driveUploadIsRunning || application.status === "Generating")
      && wasUpdatedRecently(application)
    ) {
      return {
        success: true,
        kind: "in_progress",
        status: 202,
        message: "Google Drive upload is already in progress.",
        data: responseData(applicationId, application.status, true, driveUpload),
      };
    }

    if (!queueClaimed && needsGeneration) {
      stage = "claiming the application for generation";
      const claimed = await claimApplication(
        supabase,
        userId,
        application,
        {
          status: "Generating",
          generation_error: null,
          drive_upload_error: null,
        },
      );
      if (!claimed) {
        return {
          success: true,
          kind: "in_progress",
          status: 202,
          message: "Resume generation is already in progress.",
          data: responseData(applicationId, "Generating", false),
        };
      }
    } else if (!queueClaimed && needsLegacyDriveUpload) {
      driveWorkStarted = true;
      stage = "claiming the application for Google Drive upload";
      const claimed = await claimApplication(
        supabase,
        userId,
        application,
        {
          generation_error: null,
          drive_upload_error: DRIVE_UPLOAD_IN_PROGRESS,
        },
      );
      if (!claimed) {
        return {
          success: true,
          kind: "in_progress",
          status: 202,
          message: "Google Drive upload is already in progress.",
          data: responseData(applicationId, application.status, true, driveUpload),
        };
      }
    }

    if ((needsGeneration || needsLegacyDriveUpload) && !driveEnabled) {
      stage = "checking Google Drive configuration";
      if (needsLegacyDriveUpload) driveWorkStarted = true;
      throw new Error("Google Drive uploads are required. Set UPLOAD_RESUMES_TO_DRIVE=true on the server.");
    }

    if (hadDurableArtifact) {
      if (needsLegacyDriveUpload && legacyDocxPath) {
        driveWorkStarted = true;
        stage = "reading the generated DOCX from Supabase Storage";
        const { data: storedDocx, error: storedDocxError } = await supabase.storage
          .from("resumes")
          .download(legacyDocxPath);
        if (storedDocxError || !storedDocx) {
          throw new Error(storedDocxError?.message || "The generated DOCX could not be read.");
        }

        stage = DRIVE_UPLOAD_STAGE;
        const docx = Buffer.from(await storedDocx.arrayBuffer());
        driveUpload = await uploadDocxAsGoogleDoc(
          docx,
          resumeBaseName(profile.fullName),
          applicationId,
          userId,
        );
      }

      const changes: Record<string, unknown> = {
        generation_error: null,
        queue_previous_status: null,
      };
      if (statusNeedsRecovery(application.status)) changes.status = completionStatus;
      if (driveUpload || driveUploadIsRunning) changes.drive_upload_error = null;
      if (driveUpload) {
        changes.drive_file_id = driveUpload.fileId;
        changes.drive_docx_link = driveUpload.viewLink;
        changes.drive_docx_download_link = driveUpload.downloadLink;
      }

      stage = "saving generated resume details";
      driveMetadataSaveAttempted = Boolean(driveUpload && !hadDriveArtifact);
      await updateApplication(supabase, userId, applicationId, changes);

      if (driveUpload && legacyDocxPath) {
        stage = "removing the legacy Supabase resume";
        const cleanupError = await cleanupLegacyResumeAfterDriveCommit(
          supabase,
          userId,
          applicationId,
          driveUpload.fileId,
          legacyDocxPath,
        );
        if (cleanupError) {
          return legacyCleanupFailureResult(
            applicationId,
            completionStatus,
            driveUpload,
            cleanupError,
          );
        }
      }

      return {
        success: true,
        kind: "completed",
        status: 200,
        message: driveUpload ? "Resume is ready in Google Drive." : "Legacy resume is ready.",
        data: responseData(applicationId, completionStatus, true, driveUpload),
      };
    }

    stage = "generating resume content with DeepSeek";
    const resume = await generateResumeJson(profile, application.description);

    stage = "rendering the DOCX file";
    const docx = await createDocx(resume, profile.template);

    stage = DRIVE_UPLOAD_STAGE;
    driveWorkStarted = true;
    driveUpload = await uploadDocxAsGoogleDoc(
      docx,
      resumeBaseName(profile.fullName),
      applicationId,
      userId,
    );

    stage = "saving generated resume details";
    const changes: Record<string, unknown> = {
      status: "Generated",
      resume_word_path: null,
      generation_error: null,
      drive_upload_error: null,
      queue_previous_status: null,
      drive_file_id: driveUpload.fileId,
      drive_docx_link: driveUpload.viewLink,
      drive_docx_download_link: driveUpload.downloadLink,
    };
    driveMetadataSaveAttempted = true;
    await updateApplication(supabase, userId, applicationId, changes);

    return {
      success: true,
      kind: "completed",
      status: 200,
      message: "Resume generated and uploaded to Google Drive.",
      data: responseData(applicationId, "Generated", true, driveUpload),
    };
  } catch (error) {
    const message = messageFromUnknown(error, "Resume generation failed.");
    const diagnostic = `${stage}: ${message}`;
    let recordedDiagnostic = diagnostic;
    let applicationConfirmedMissing = false;

    if (driveMetadataSaveAttempted && driveUpload) {
      try {
        const { data: persistedApplication, error: reloadError } = await supabase
          .from("applications")
          .select("id,drive_file_id")
          .eq("id", applicationId)
          .eq("user_id", userId)
          .maybeSingle();

        if (reloadError) {
          recordedDiagnostic += ` Drive metadata state could not be re-checked, so the Drive file was retained for an idempotent retry: ${reloadError.message}`;
        } else if (persistedApplication?.drive_file_id === driveUpload.fileId) {
          if (legacyDocxPath) {
            const cleanupError = await cleanupLegacyResumeAfterDriveCommit(
              supabase,
              userId,
              applicationId,
              driveUpload.fileId,
              legacyDocxPath,
            );
            if (cleanupError) {
              return legacyCleanupFailureResult(
                applicationId,
                completionStatus,
                driveUpload,
                cleanupError,
              );
            }
          }

          return {
            success: true,
            kind: "completed",
            status: 200,
            message: hadLegacyArtifact
              ? "Resume is ready in Google Drive."
              : "Resume generated and uploaded to Google Drive.",
            data: responseData(applicationId, completionStatus, true, driveUpload),
          };
        } else if (!persistedApplication) {
          applicationConfirmedMissing = true;
          try {
            const cleanup = await deleteDriveResumeFilesByMetadata(applicationId, userId);
            recordedDiagnostic += ` The application was deleted before Drive metadata could be saved; ${cleanup.deleted} unreferenced Drive file(s) were removed.`;
          } catch (cleanupError) {
            recordedDiagnostic += ` The application was deleted before Drive metadata could be saved, but unreferenced Drive cleanup failed: ${messageFromUnknown(cleanupError, "Unknown Google Drive error.")}`;
          }
        } else {
          recordedDiagnostic += " The application still exists without this Drive file ID, so the file was retained for an idempotent retry.";
        }
      } catch (reloadError) {
        recordedDiagnostic += ` Drive metadata state could not be re-checked, so the Drive file was retained for an idempotent retry: ${messageFromUnknown(reloadError, "Unknown database error.")}`;
      }
    }

    const driveFailure = driveWorkStarted && hadLegacyArtifact;
    const failureChanges: Record<string, unknown> = hadDurableArtifact
      ? {
          generation_error: null,
          drive_upload_error: driveFailure ? recordedDiagnostic : null,
          queue_previous_status: null,
        }
      : {
          status: "Failed",
          generation_error: recordedDiagnostic,
          drive_upload_error: null,
          queue_previous_status: null,
        };
    if (hadDurableArtifact && statusNeedsRecovery(application.status)) {
      failureChanges.status = finishedStatus(application.status, application.queue_previous_status);
    }
    if (!applicationConfirmedMissing) {
      try {
        const { data: failedApplication, error: failureUpdateError } = await supabase
          .from("applications")
          .update(failureChanges)
          .eq("id", applicationId)
          .eq("user_id", userId)
          .select("id")
          .maybeSingle();
        if (failureUpdateError) {
          recordedDiagnostic += ` Failure status could not be saved: ${failureUpdateError.message}`;
        } else if (!failedApplication) {
          recordedDiagnostic += " Failure status could not be saved because the application no longer exists.";
        }
      } catch (failureUpdateError) {
        const detail = messageFromUnknown(failureUpdateError, "Unknown database error.");
        recordedDiagnostic += ` Failure status could not be saved: ${detail}`;
      }
    }

    return {
      success: false,
      kind: applicationConfirmedMissing
        ? "load_failed"
        : driveFailure ? "drive_failed" : "generation_failed",
      status: applicationConfirmedMissing ? 404 : driveFailure ? 502 : 500,
      message: applicationConfirmedMissing
        ? "The application was deleted before resume details could be saved."
        : driveFailure
          ? "The legacy resume is still available, but its Google Drive upload failed."
          : `Resume generation failed while ${stage}.`,
      error: recordedDiagnostic,
      ...(!applicationConfirmedMissing ? {
        data: responseData(
          applicationId,
          hadDurableArtifact
            ? finishedStatus(application.status, application.queue_previous_status)
            : "Failed",
          hadDurableArtifact,
        ),
      } : {}),
    };
  }
}
