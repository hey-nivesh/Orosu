import { SupabaseClient } from "@supabase/supabase-js";
import { renderResumeHTML, renderResumePDF } from "./resumeRendererService";
import { pdfMemoryCache } from "../routes/tailor.routes";

const GMAIL_COMPOSE_SCOPE = "https://www.googleapis.com/auth/gmail.compose";
const GMAIL_SEND_SCOPES = [
  "https://www.googleapis.com/auth/gmail.compose",
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/gmail.modify",
  "https://mail.google.com/",
];

function getGoogleConfig() {
  return {
    clientId: process.env.GOOGLE_CLIENT_ID || "",
    clientSecret: process.env.GOOGLE_CLIENT_SECRET || "",
    redirectUri:
      process.env.GOOGLE_REDIRECT_URI ||
      "http://localhost:4000/api/integrations/google/callback",
  };
}

export class GmailIntegrationError extends Error {
  code: string;
  statusCode: number;

  constructor(message: string, code = "GMAIL_ERROR", statusCode = 500) {
    super(message);
    this.name = "GmailIntegrationError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface GoogleAuthStatus {
  isConnected: boolean;
  email?: string;
  scope?: string;
  expiresAt?: string;
  needsReconnect?: boolean;
}

export interface DraftEmailParams {
  userId: string;
  resumeVersionId: string;
  recipientEmail: string;
  recipientName?: string;
  subject: string;
  body: string;
}

function hasGmailSendScope(scope?: string | null): boolean {
  if (!scope) return false;
  const granted = scope.split(/\s+/);
  return GMAIL_SEND_SCOPES.some((allowed) => granted.includes(allowed));
}

/**
 * 1. Generates Google OAuth 2.0 Authorization URL
 */
export function getGoogleOAuthUrl(state?: string): string {
  const { clientId, redirectUri } = getGoogleConfig();
  if (!clientId) {
    throw new GmailIntegrationError(
      "Google OAuth is not configured on the server (missing GOOGLE_CLIENT_ID).",
      "GOOGLE_OAUTH_NOT_CONFIGURED",
      500
    );
  }

  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: `openid email profile ${GMAIL_COMPOSE_SCOPE}`,
    access_type: "offline",
    prompt: "consent",
    state: state || "",
  });

  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

/**
 * 2. Exchanges OAuth Code for Tokens and Stores in Supabase
 */
export async function handleGoogleCallback(
  code: string,
  userId: string,
  client: SupabaseClient
): Promise<boolean> {
  const { clientId, clientSecret, redirectUri } = getGoogleConfig();
  if (!clientId || !clientSecret) {
    throw new GmailIntegrationError(
      "Google OAuth credentials are not configured on the server.",
      "GOOGLE_OAUTH_NOT_CONFIGURED",
      500
    );
  }

  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
    }).toString(),
  });

  if (!tokenRes.ok) {
    const errText = await tokenRes.text();
    throw new Error(`Google token exchange failed: ${errText}`);
  }

  const tokenData = await tokenRes.json();

  // Preserve existing refresh_token if Google does not issue a new one
  let refreshTokenToSave: string | null | undefined = tokenData.refresh_token;
  if (!refreshTokenToSave) {
    const { data: existing } = await client
      .from("google_oauth_tokens")
      .select("refresh_token")
      .eq("user_id", userId)
      .maybeSingle();
    refreshTokenToSave = existing?.refresh_token || null;
  }

  const { error } = await client.from("google_oauth_tokens").upsert({
    user_id: userId,
    access_token: tokenData.access_token,
    refresh_token: refreshTokenToSave,
    expiry_date: Date.now() + tokenData.expires_in * 1000,
    scope: tokenData.scope,
    token_type: tokenData.token_type || "Bearer",
    updated_at: new Date().toISOString(),
  });

  if (error) throw error;
  return true;
}

/**
 * 3. Retrieves Google OAuth Status for User
 */
export async function getGoogleStatus(userId: string, client: SupabaseClient): Promise<GoogleAuthStatus> {
  const { data, error } = await client
    .from("google_oauth_tokens")
    .select("*")
    .eq("user_id", userId)
    .maybeSingle();

  if (error || !data || !data.access_token) {
    return { isConnected: false };
  }

  if (String(data.access_token).startsWith("mock_")) {
    return { isConnected: false, needsReconnect: true };
  }

  if (data.scope && !hasGmailSendScope(data.scope)) {
    return {
      isConnected: false,
      needsReconnect: true,
      scope: data.scope,
    };
  }

  const isExpired = data.expiry_date ? Number(data.expiry_date) <= Date.now() + 60000 : false;
  if (isExpired && !data.refresh_token) {
    return {
      isConnected: false,
      needsReconnect: true,
      scope: data.scope,
      expiresAt: new Date(Number(data.expiry_date)).toISOString(),
    };
  }

  return {
    isConnected: true,
    scope: data.scope,
    expiresAt: data.expiry_date ? new Date(Number(data.expiry_date)).toISOString() : undefined,
  };
}

/**
 * 4. Refreshes Access Token if Expired
 */
async function getValidAccessToken(userId: string, client: SupabaseClient): Promise<string> {
  const { data, error } = await client
    .from("google_oauth_tokens")
    .select("*")
    .eq("user_id", userId)
    .maybeSingle();

  if (error || !data || !data.access_token) {
    throw new GmailIntegrationError(
      "Gmail is not connected. Please connect your Google account first.",
      "GMAIL_AUTH_REQUIRED",
      401
    );
  }

  if (String(data.access_token).startsWith("mock_")) {
    throw new GmailIntegrationError(
      "Gmail is using an invalid mock session. Please reconnect your Google account.",
      "GMAIL_AUTH_REQUIRED",
      401
    );
  }

  if (data.scope && !hasGmailSendScope(data.scope)) {
    throw new GmailIntegrationError(
      "Missing Gmail send permission. Please reconnect your Google account and grant Gmail permissions.",
      "GMAIL_SCOPE_ERROR",
      403
    );
  }

  // If token is still valid (with 60s buffer), return it
  if (data.expiry_date && Number(data.expiry_date) > Date.now() + 60000) {
    return data.access_token;
  }

  // Token is expired (or expiry unknown) — must refresh
  if (!data.refresh_token) {
    throw new GmailIntegrationError(
      "Your Gmail session has expired. Please reconnect your Google account.",
      "GMAIL_AUTH_REQUIRED",
      401
    );
  }

  const { clientId, clientSecret } = getGoogleConfig();
  if (!clientId || !clientSecret) {
    throw new GmailIntegrationError(
      "Google OAuth credentials are not configured on the server to refresh your Gmail token.",
      "GOOGLE_OAUTH_NOT_CONFIGURED",
      500
    );
  }

  const refreshRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: data.refresh_token,
      grant_type: "refresh_token",
    }).toString(),
  });

  if (!refreshRes.ok) {
    const errText = await refreshRes.text();
    console.error("Google token refresh failed:", errText);
    throw new GmailIntegrationError(
      "Your Gmail connection has expired or been revoked. Please reconnect your Google account.",
      "GMAIL_AUTH_REQUIRED",
      401
    );
  }

  const refreshed = await refreshRes.json();
  const updatePayload: Record<string, any> = {
    access_token: refreshed.access_token,
    expiry_date: Date.now() + refreshed.expires_in * 1000,
    updated_at: new Date().toISOString(),
  };
  if (refreshed.refresh_token) {
    updatePayload.refresh_token = refreshed.refresh_token;
  }
  if (refreshed.scope) {
    updatePayload.scope = refreshed.scope;
  }

  await client
    .from("google_oauth_tokens")
    .update(updatePayload)
    .eq("user_id", userId);

  return refreshed.access_token;
}

/**
 * 5. Generates AI Application Email Draft Grounded in Candidate Evidence
 */
export function generateApplicationEmailBody(
  candidateName: string,
  recipientName: string = "Hiring Team",
  company: string,
  role: string,
  topSkills: string[] = []
): { subject: string; body: string } {
  const subject = `Application for ${role} — ${candidateName}`;
  const skillsText = topSkills.length > 0 ? `including ${topSkills.slice(0, 3).join(", ")}` : "in modern software engineering";

  const body = `Dear ${recipientName || "Hiring Team"},

I am writing to express my strong interest in the ${role} position at ${company}. 

With a proven track record ${skillsText}, I have attached my tailored resume for your review. My experience aligns closely with your technical and organizational requirements, and I am excited about the opportunity to contribute to ${company}'s ongoing success.

Thank you for your time and consideration. I welcome the opportunity to discuss how my background matches your team's goals.

Best regards,
${candidateName}`;

  return { subject, body };
}

/**
 * MIME & Header Encoding Helpers
 */
function base64UrlEncode(str: string | Buffer): string {
  const base64 = (typeof str === "string" ? Buffer.from(str, "utf-8") : str).toString("base64");
  return base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function wrapBase64(base64: string, lineLength = 76): string {
  const chunks: string[] = [];
  for (let i = 0; i < base64.length; i += lineLength) {
    chunks.push(base64.slice(i, i + lineLength));
  }
  return chunks.join("\r\n");
}

function sanitizeHeader(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function encodeHeaderValue(value: string): string {
  const clean = sanitizeHeader(value);
  // RFC 2047 encode if non-ASCII characters exist (e.g. em-dash)
  if (/[^\x20-\x7E]/.test(clean)) {
    return `=?UTF-8?B?${Buffer.from(clean, "utf-8").toString("base64")}?=`;
  }
  return clean;
}

function parseGmailApiError(status: number, bodyText: string): GmailIntegrationError {
  let apiMessage = bodyText;
  let apiReason = "";

  try {
    const parsed = JSON.parse(bodyText);
    apiMessage = parsed?.error?.message || bodyText;
    apiReason = parsed?.error?.errors?.[0]?.reason || parsed?.error?.status || "";
  } catch {
    // Keep raw text
  }

  if (status === 401) {
    return new GmailIntegrationError(
      "Gmail authentication expired. Please reconnect your Google account.",
      "GMAIL_AUTH_REQUIRED",
      401
    );
  }

  if (status === 403) {
    const lower = `${apiReason} ${apiMessage}`.toLowerCase();
    if (lower.includes("insufficient") || lower.includes("scope")) {
      return new GmailIntegrationError(
        "Missing Gmail send permission. Please reconnect your Google account and approve email sending permissions.",
        "GMAIL_SCOPE_ERROR",
        403
      );
    }
    if (lower.includes("accessnotconfigured") || lower.includes("has not been used")) {
      return new GmailIntegrationError(
        "Gmail API is not enabled in the Google Cloud project.",
        "GMAIL_API_DISABLED",
        403
      );
    }
    return new GmailIntegrationError(
      `Gmail permission denied: ${apiMessage}`,
      "GMAIL_FORBIDDEN",
      403
    );
  }

  return new GmailIntegrationError(
    `Gmail API request failed (${status}): ${apiMessage}`,
    "GMAIL_API_ERROR",
    status >= 400 && status < 500 ? status : 502
  );
}

/**
 * Shared helper to prepare resume PDF attachment and RFC 2822 MIME message
 */
async function prepareResumeEmail(
  params: DraftEmailParams,
  client: SupabaseClient
): Promise<{
  resumeVersion: any;
  encodedMessage: string;
  attachmentFilename: string;
  recipientEmail: string;
  subject: string;
}> {
  const { userId, resumeVersionId, body } = params;
  const recipientEmail = sanitizeHeader(params.recipientEmail);
  const subject = sanitizeHeader(params.subject);

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipientEmail)) {
    throw new GmailIntegrationError(
      "Please enter a valid recipient email address.",
      "INVALID_RECIPIENT",
      400
    );
  }

  // 1. Fetch Resume Version
  const { data: resumeVersion, error: verErr } = await client
    .from("resume_versions")
    .select("*")
    .eq("id", resumeVersionId)
    .eq("user_id", userId)
    .single();

  if (verErr || !resumeVersion) {
    throw new GmailIntegrationError(
      "Resume version not found or unauthorized.",
      "RESUME_NOT_FOUND",
      404
    );
  }

  // 2. Obtain PDF Buffer
  let pdfBuffer: Buffer;
  const cached = pdfMemoryCache.get(resumeVersionId);
  if (cached && cached.userId === userId) {
    pdfBuffer = cached.buffer;
  } else if (resumeVersion.pdf_url && resumeVersion.pdf_url.startsWith("http")) {
    const res = await fetch(resumeVersion.pdf_url);
    if (res.ok) {
      pdfBuffer = Buffer.from(await res.arrayBuffer());
    } else {
      const html = renderResumeHTML(resumeVersion.tailored_resume_json);
      pdfBuffer = await renderResumePDF(html);
    }
  } else {
    const html = renderResumeHTML(resumeVersion.tailored_resume_json);
    pdfBuffer = await renderResumePDF(html);
  }

  // 3. Construct Clean Attachment Filename
  const candidateName = resumeVersion.tailored_resume_json?.basics?.name || "Candidate";
  const company = resumeVersion.target_company || "Company";
  const role = resumeVersion.target_role || "Role";
  const attachmentFilename = `${candidateName}_${company}_${role}.pdf`.replace(/[^a-zA-Z0-9_\-\.]/g, "_");

  // 4. Construct RFC 2822 MIME Multipart Message
  const boundary = `====_Orosu_Boundary_${Date.now()}_${Math.random().toString(36).slice(2)}====`;
  const encodedBody = wrapBase64(Buffer.from(body, "utf-8").toString("base64"));
  const encodedAttachment = wrapBase64(pdfBuffer.toString("base64"));

  const mimeMessageLines = [
    `To: ${recipientEmail}`,
    `Subject: ${encodeHeaderValue(subject)}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    encodedBody,
    "",
    `--${boundary}`,
    `Content-Type: application/pdf; name="${attachmentFilename}"`,
    `Content-Disposition: attachment; filename="${attachmentFilename}"`,
    "Content-Transfer-Encoding: base64",
    "",
    encodedAttachment,
    "",
    `--${boundary}--`,
  ];

  const rawMime = mimeMessageLines.join("\r\n");
  const encodedMessage = base64UrlEncode(rawMime);

  return {
    resumeVersion,
    encodedMessage,
    attachmentFilename,
    recipientEmail,
    subject,
  };
}

/**
 * 6. Sends an Email Directly via Gmail API on the User's Behalf with PDF Attached
 */
export async function sendGmailWithAttachment(
  params: DraftEmailParams,
  client: SupabaseClient
): Promise<{ messageId: string; threadId?: string; gmailWebUrl: string }> {
  const { userId, resumeVersionId, body } = params;
  const { resumeVersion, encodedMessage, recipientEmail, subject } =
    await prepareResumeEmail(params, client);

  const accessToken = await getValidAccessToken(userId, client);

  const gmailRes = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      raw: encodedMessage,
    }),
  });

  if (!gmailRes.ok) {
    const errDetails = await gmailRes.text();
    console.error("Gmail API send error:", gmailRes.status, errDetails);
    const parsedErr = parseGmailApiError(gmailRes.status, errDetails);

    await client.from("email_drafts").insert({
      user_id: userId,
      resume_version_id: resumeVersionId,
      job_description_id: resumeVersion.job_description_id || null,
      recipient_email: recipientEmail,
      recipient_name: params.recipientName || null,
      subject,
      body,
      status: "failed",
      error_message: parsedErr.message,
    });

    throw parsedErr;
  }

  const sendData = await gmailRes.json();
  const messageId: string = sendData.id;
  const threadId: string | undefined = sendData.threadId;

  await client.from("email_drafts").insert({
    user_id: userId,
    resume_version_id: resumeVersionId,
    job_description_id: resumeVersion.job_description_id || null,
    recipient_email: recipientEmail,
    recipient_name: params.recipientName || null,
    subject,
    body,
    gmail_draft_id: messageId,
    status: "sent",
  });

  return {
    messageId,
    threadId,
    gmailWebUrl: "https://mail.google.com/mail/u/0/#sent",
  };
}

/**
 * 7. Creates a Draft in Gmail with the Generated Resume PDF Attached (Real API, no silent mock)
 */
export async function createGmailDraftWithAttachment(
  params: DraftEmailParams,
  client: SupabaseClient
): Promise<{ draftId: string; gmailWebUrl: string }> {
  const { userId, resumeVersionId, body } = params;
  const { resumeVersion, encodedMessage, recipientEmail, subject } =
    await prepareResumeEmail(params, client);

  const accessToken = await getValidAccessToken(userId, client);

  const gmailRes = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/drafts", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      message: {
        raw: encodedMessage,
      },
    }),
  });

  if (!gmailRes.ok) {
    const errDetails = await gmailRes.text();
    console.error("Gmail API draft error:", gmailRes.status, errDetails);
    const parsedErr = parseGmailApiError(gmailRes.status, errDetails);

    await client.from("email_drafts").insert({
      user_id: userId,
      resume_version_id: resumeVersionId,
      job_description_id: resumeVersion.job_description_id || null,
      recipient_email: recipientEmail,
      recipient_name: params.recipientName || null,
      subject,
      body,
      status: "failed",
      error_message: parsedErr.message,
    });

    throw parsedErr;
  }

  const draftData = await gmailRes.json();
  const gmailDraftId: string = draftData.id;

  await client.from("email_drafts").insert({
    user_id: userId,
    resume_version_id: resumeVersionId,
    job_description_id: resumeVersion.job_description_id || null,
    recipient_email: recipientEmail,
    recipient_name: params.recipientName || null,
    subject,
    body,
    gmail_draft_id: gmailDraftId,
    status: "created",
  });

  return {
    draftId: gmailDraftId,
    gmailWebUrl: "https://mail.google.com/mail/u/0/#drafts",
  };
}
