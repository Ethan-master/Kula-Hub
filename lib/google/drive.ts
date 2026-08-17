import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { google } from "googleapis";

const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive";
const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const GOOGLE_DOC_MIME = "application/vnd.google-apps.document";
const APPLICATION_PROPERTY = "resumeApplicationId";
const USER_PROPERTY = "resumeUserId";
const MAX_RESUME_BYTES = 2 * 1024 * 1024;

type JsonObject = Record<string, unknown>;

type DriveResumeUpload = {
  fileId: string;
  viewLink: string;
  downloadLink: string;
};

type DriveResumeFile = {
  id: string;
  mimeType: string;
  trashed: boolean;
};

export type DriveResumeDownload = {
  bytes: Buffer;
  sourceMimeType: string;
};

export class DriveResumeNotFoundError extends Error {
  constructor(message = "The Google Drive resume does not exist.") {
    super(message);
    this.name = "DriveResumeNotFoundError";
  }
}

function parseJson(value: string, variableName: string): JsonObject {
  try {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Expected a JSON object.");
    return parsed as JsonObject;
  } catch (error) {
    const detail = error instanceof Error ? error.message : "Invalid JSON.";
    throw new Error(`${variableName} is not valid JSON: ${detail}`);
  }
}

function nestedObject(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}

function stringValue(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

async function serviceAccountCredentials() {
  const inlineCredentials = process.env.GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON?.trim();
  if (inlineCredentials) return parseJson(inlineCredentials, "GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON");

  const keyFile = process.env.GOOGLE_DRIVE_KEY_FILE?.trim();
  if (!keyFile) {
    throw new Error(
      "Service-account mode requires GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON. " +
      "GOOGLE_DRIVE_KEY_FILE is supported for local development only."
    );
  }

  const contents = await readFile(resolve(process.cwd(), keyFile), "utf8");
  return parseJson(contents, "GOOGLE_DRIVE_KEY_FILE");
}

function oauthSettings() {
  const credentialsJson = process.env.GOOGLE_DRIVE_CREDENTIALS_JSON?.trim();
  const credentials = credentialsJson ? parseJson(credentialsJson, "GOOGLE_DRIVE_CREDENTIALS_JSON") : {};
  const appCredentials = nestedObject(credentials.web) || nestedObject(credentials.installed) || credentials;
  const tokenJson = process.env.GOOGLE_DRIVE_TOKEN_JSON?.trim();
  const token = tokenJson ? parseJson(tokenJson, "GOOGLE_DRIVE_TOKEN_JSON") : {};

  const clientId = process.env.GOOGLE_DRIVE_CLIENT_ID?.trim() || stringValue(appCredentials.client_id);
  const clientSecret = process.env.GOOGLE_DRIVE_CLIENT_SECRET?.trim() || stringValue(appCredentials.client_secret);
  const refreshToken = process.env.GOOGLE_DRIVE_REFRESH_TOKEN?.trim() || stringValue(token.refresh_token);
  const configuredRedirect = process.env.GOOGLE_DRIVE_REDIRECT_URI?.trim();
  const redirectUris = Array.isArray(appCredentials.redirect_uris) ? appCredentials.redirect_uris : [];
  const redirectUri = configuredRedirect || stringValue(redirectUris[0]);

  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error(
      "OAuth mode requires GOOGLE_DRIVE_CLIENT_ID, GOOGLE_DRIVE_CLIENT_SECRET, and " +
      "GOOGLE_DRIVE_REFRESH_TOKEN (or the legacy credentials/token JSON variables)."
    );
  }

  return { clientId, clientSecret, refreshToken, redirectUri };
}

async function driveClient() {
  const mode = (process.env.GOOGLE_DRIVE_AUTH_MODE || "oauth").trim().toLowerCase();

  if (mode === "service_account") {
    const credentials = await serviceAccountCredentials();
    const auth = new google.auth.GoogleAuth({ credentials, scopes: [DRIVE_SCOPE] });
    return { drive: google.drive({ version: "v3", auth }), mode };
  }

  if (mode === "oauth") {
    const { clientId, clientSecret, refreshToken, redirectUri } = oauthSettings();
    const auth = new google.auth.OAuth2(clientId, clientSecret, redirectUri);
    auth.setCredentials({ refresh_token: refreshToken });
    return { drive: google.drive({ version: "v3", auth }), mode };
  }

  throw new Error("GOOGLE_DRIVE_AUTH_MODE must be either oauth or service_account.");
}

function errorMessage(error: unknown) {
  if (error instanceof Error && error.message) return error.message;
  if (error && typeof error === "object") {
    const response = nestedObject((error as JsonObject).response);
    const data = nestedObject(response?.data);
    const apiError = nestedObject(data?.error);
    return stringValue(apiError?.message) || stringValue(data?.error_description) || "Unknown Google API error.";
  }
  return "Unknown Google API error.";
}

function errorStatus(error: unknown) {
  if (!error || typeof error !== "object") return undefined;
  const code = (error as JsonObject).code;
  if (typeof code === "number") return code;
  if (typeof code === "string" && /^\d+$/.test(code)) return Number(code);
  const response = nestedObject((error as JsonObject).response);
  const status = response?.status;
  if (typeof status === "number") return status;
  return typeof status === "string" && /^\d+$/.test(status) ? Number(status) : undefined;
}

function rootFolderId() {
  const folderId = process.env.ROOT_DRIVE_FOLDER_ID?.trim();
  if (!folderId) throw new Error("ROOT_DRIVE_FOLDER_ID is required for Google Drive resume access.");
  return folderId;
}

function assertIdentifier(value: string, name: string) {
  if (!value.trim()) throw new Error(`${name} is required for Google Drive resume access.`);
}

function isSupportedResumeMime(mimeType: string | null | undefined): mimeType is typeof DOCX_MIME | typeof GOOGLE_DOC_MIME {
  return mimeType === DOCX_MIME || mimeType === GOOGLE_DOC_MIME;
}

function queryLiteral(value: string) {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function viewLink(fileId: string, mimeType: string, webViewLink?: string | null) {
  if (webViewLink) return webViewLink;
  return mimeType === GOOGLE_DOC_MIME
    ? `https://docs.google.com/document/d/${fileId}/edit`
    : `https://drive.google.com/file/d/${fileId}/view`;
}

function authenticatedDownloadLink(applicationId: string) {
  return `/api/applications/${encodeURIComponent(applicationId)}/download`;
}

function bytesFromResponse(data: unknown) {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  throw new Error("Google Drive returned an unexpected resume response.");
}

function assertReasonableSize(bytes: Buffer) {
  if (bytes.byteLength > MAX_RESUME_BYTES) {
    throw new Error("The Google Drive resume exceeds the 2 MiB download limit.");
  }
}

export function googleDriveUploadsEnabled() {
  return process.env.UPLOAD_RESUMES_TO_DRIVE?.trim().toLowerCase() === "true";
}

async function verifiedResumeFile(
  fileId: string,
  applicationId: string,
  userId: string,
  options: { allowOversize?: boolean; allowTrashed?: boolean } = {},
): Promise<DriveResumeFile> {
  assertIdentifier(fileId, "Google Drive file ID");
  assertIdentifier(applicationId, "Application ID");
  assertIdentifier(userId, "User ID");
  const folderId = rootFolderId();
  const { drive } = await driveClient();

  let response;
  try {
    response = await drive.files.get({
      fileId,
      supportsAllDrives: true,
      fields: "id,mimeType,parents,appProperties,trashed,size",
    });
  } catch (error) {
    if (errorStatus(error) === 404) throw new DriveResumeNotFoundError();
    throw error;
  }
  const file = response.data;
  if (!file.id) throw new Error("Google Drive returned incomplete resume metadata.");
  if (!file.parents?.includes(folderId)) throw new Error("The Google Drive resume is outside the configured root folder.");
  if (file.appProperties?.[APPLICATION_PROPERTY] !== applicationId) {
    throw new Error("The Google Drive resume does not belong to this application.");
  }
  if (!isSupportedResumeMime(file.mimeType)) {
    throw new Error("The Google Drive file is not a supported DOCX resume.");
  }

  const storedUserId = file.appProperties?.[USER_PROPERTY];
  if (storedUserId && storedUserId !== userId) {
    throw new Error("The Google Drive resume does not belong to this user.");
  }
  if (!storedUserId) {
    if (file.mimeType !== GOOGLE_DOC_MIME) {
      throw new Error("The Google Drive resume is missing ownership metadata.");
    }
    // The legacy integration made native Google Docs without a user property.
    // The application property and root-folder checks above make it safe to
    // attach the authenticated application's owner on first access.
    if (!file.trashed) {
      await drive.files.update({
        fileId,
        supportsAllDrives: true,
        requestBody: {
          appProperties: {
            ...(file.appProperties || {}),
            [USER_PROPERTY]: userId,
          },
        },
        fields: "id",
      });
    }
  }

  if (file.trashed && !options.allowTrashed) throw new DriveResumeNotFoundError();
  if (!options.allowOversize && file.size && Number(file.size) > MAX_RESUME_BYTES) {
    throw new Error("The Google Drive resume exceeds the 2 MiB download limit.");
  }
  return { id: file.id, mimeType: file.mimeType, trashed: Boolean(file.trashed) };
}

export async function verifyDriveResumeFile(
  fileId: string,
  applicationId: string,
  userId: string,
): Promise<{ fileId: string; sourceMimeType: string }> {
  const file = await verifiedResumeFile(fileId, applicationId, userId);
  return { fileId: file.id, sourceMimeType: file.mimeType };
}

export async function uploadDocxAsGoogleDoc(
  docx: Buffer,
  fileName: string,
  applicationId: string,
  userId: string,
): Promise<DriveResumeUpload> {
  assertIdentifier(applicationId, "Application ID");
  assertIdentifier(userId, "User ID");
  assertReasonableSize(docx);
  const folderId = rootFolderId();
  const { drive, mode } = await driveClient();

  try {
    const existing = await drive.files.list({
      q: `'${queryLiteral(folderId)}' in parents and trashed = false and appProperties has { key='${APPLICATION_PROPERTY}' and value='${queryLiteral(applicationId)}' }`,
      spaces: "drive",
      pageSize: 10,
      includeItemsFromAllDrives: true,
      supportsAllDrives: true,
      fields: "files(id,mimeType,webViewLink)",
    });
    const existingFile = existing.data.files?.[0];
    if (existingFile?.id) {
      const verified = await verifiedResumeFile(existingFile.id, applicationId, userId);
      return {
        fileId: verified.id,
        viewLink: viewLink(verified.id, verified.mimeType, existingFile.webViewLink),
        downloadLink: authenticatedDownloadLink(applicationId),
      };
    }

    const uploaded = await drive.files.create({
      requestBody: {
        name: fileName.toLowerCase().endsWith(".docx") ? fileName : `${fileName}.docx`,
        mimeType: DOCX_MIME,
        parents: [folderId],
        appProperties: {
          [APPLICATION_PROPERTY]: applicationId,
          [USER_PROPERTY]: userId,
        },
      },
      media: {
        mimeType: DOCX_MIME,
        body: Readable.from([docx]),
      },
      supportsAllDrives: true,
      fields: "id,mimeType,webViewLink",
    });

    const fileId = uploaded.data.id;
    if (!fileId) throw new Error("Google Drive did not return a file ID.");

    return {
      fileId,
      viewLink: viewLink(fileId, DOCX_MIME, uploaded.data.webViewLink),
      downloadLink: authenticatedDownloadLink(applicationId),
    };
  } catch (error) {
    if (error instanceof DriveResumeNotFoundError) throw error;
    const detail = errorMessage(error);
    const serviceAccountHint = mode === "service_account"
      ? " Service-account mode only works when ROOT_DRIVE_FOLDER_ID belongs to a Shared Drive and the service account is a member."
      : "";
    throw new Error(`Google Drive upload failed: ${detail}.${serviceAccountHint}`);
  }
}

export async function downloadResumeFromDrive(
  fileId: string,
  applicationId: string,
  userId: string,
): Promise<DriveResumeDownload> {
  try {
    const file = await verifiedResumeFile(fileId, applicationId, userId);
    const { drive } = await driveClient();
    const response = file.mimeType === GOOGLE_DOC_MIME
      ? await drive.files.export(
          { fileId: file.id, mimeType: DOCX_MIME },
          { responseType: "arraybuffer" },
        )
      : await drive.files.get(
          { fileId: file.id, alt: "media", supportsAllDrives: true },
          { responseType: "arraybuffer" },
        );
    const bytes = bytesFromResponse(response.data);
    assertReasonableSize(bytes);
    return { bytes, sourceMimeType: file.mimeType };
  } catch (error) {
    if (error instanceof DriveResumeNotFoundError) throw error;
    if (errorStatus(error) === 404) throw new DriveResumeNotFoundError();
    throw new Error(`Google Drive download failed: ${errorMessage(error)}.`);
  }
}

export async function deleteResumeFromDrive(
  fileId: string,
  applicationId: string,
  userId: string,
): Promise<{ deleted: boolean }> {
  try {
    const file = await verifiedResumeFile(fileId, applicationId, userId, {
      allowOversize: true,
      allowTrashed: true,
    });
    const { drive } = await driveClient();
    await drive.files.delete({ fileId: file.id, supportsAllDrives: true });
    return { deleted: true };
  } catch (error) {
    if (error instanceof DriveResumeNotFoundError || errorStatus(error) === 404) {
      return { deleted: false };
    }
    throw new Error(`Google Drive deletion failed: ${errorMessage(error)}.`);
  }
}

export async function deleteDriveResumeFilesByMetadata(
  applicationId: string,
  userId: string,
): Promise<{ deleted: number }> {
  assertIdentifier(applicationId, "Application ID");
  assertIdentifier(userId, "User ID");
  const folderId = rootFolderId();
  const { drive } = await driveClient();
  let pageToken: string | undefined;
  const fileIds: string[] = [];
  let deleted = 0;

  do {
    const response = await drive.files.list({
      q: `'${queryLiteral(folderId)}' in parents and mimeType = '${DOCX_MIME}' and appProperties has { key='${APPLICATION_PROPERTY}' and value='${queryLiteral(applicationId)}' }`,
      spaces: "drive",
      pageSize: 100,
      pageToken,
      includeItemsFromAllDrives: true,
      supportsAllDrives: true,
      fields: "nextPageToken,files(id,appProperties)",
    });

    for (const listedFile of response.data.files || []) {
      if (!listedFile.id) throw new Error("Google Drive returned incomplete cleanup metadata.");
      if (listedFile.appProperties?.[USER_PROPERTY] !== userId) {
        throw new Error("A Google Drive resume cleanup candidate has mismatched ownership metadata.");
      }
      fileIds.push(listedFile.id);
    }

    pageToken = response.data.nextPageToken || undefined;
  } while (pageToken);

  for (const fileId of fileIds) {
    try {
      const file = await verifiedResumeFile(fileId, applicationId, userId, {
        allowOversize: true,
        allowTrashed: true,
      });
      if (file.mimeType !== DOCX_MIME) {
        throw new Error("A Google Drive resume cleanup candidate is not a raw DOCX file.");
      }
      await drive.files.delete({ fileId: file.id, supportsAllDrives: true });
      deleted += 1;
    } catch (error) {
      if (error instanceof DriveResumeNotFoundError || errorStatus(error) === 404) continue;
      throw error;
    }
  }

  return { deleted };
}
