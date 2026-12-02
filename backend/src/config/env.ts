import dotenv from "dotenv";

dotenv.config();

function required(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  if (value === undefined) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

/** "ggnhome=key1,shine=key2" -> { ggnhome: "key1", shine: "key2" }. Names are lower-cased; blank or malformed entries are skipped. */
function parseRelayKeys(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of raw.split(",")) {
    const i = part.indexOf("=");
    if (i < 1) continue;
    const name = part.slice(0, i).trim().toLowerCase();
    const key = part.slice(i + 1).trim();
    if (/^[a-z0-9_-]{1,30}$/.test(name) && key) out[name] = key;
  }
  return out;
}

export const env = {
  nodeEnv: process.env.NODE_ENV ?? "development",
  port: Number(process.env.PORT ?? 4000),
  mongoUri: process.env.MONGO_URI ?? "",
  corsOrigin: process.env.CORS_ORIGIN ?? "*",
  jwtAccessSecret: required(
    "JWT_ACCESS_SECRET",
    process.env.NODE_ENV === "production" ? undefined : "dev-access-secret-change-me"
  ),
  jwtRefreshSecret: required(
    "JWT_REFRESH_SECRET",
    process.env.NODE_ENV === "production" ? undefined : "dev-refresh-secret-change-me"
  ),
  jwtAccessExpiresIn: process.env.JWT_ACCESS_EXPIRES_IN ?? "15m",
  // Sessions are meant to last until the user signs out, so the default is effectively "never".
  jwtRefreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN ?? "3650d",
  cloudinaryCloudName: process.env.CLOUDINARY_CLOUD_NAME ?? "",
  cloudinaryApiKey: process.env.CLOUDINARY_API_KEY ?? "",
  cloudinaryApiSecret: process.env.CLOUDINARY_API_SECRET ?? "",
  cloudinaryFolder: process.env.CLOUDINARY_UPLOAD_FOLDER ?? "tasks-app",
  // Google Apps Script web app that sends the email (see docs/apps-script-mailer.gs).
  mailWebhookUrl: process.env.MAIL_WEBHOOK_URL ?? "",
  mailWebhookSecret: process.env.MAIL_WEBHOOK_SECRET ?? "",
  smtpHost: process.env.SMTP_HOST ?? "",
  smtpPort: Number(process.env.SMTP_PORT ?? 587),
  smtpUser: process.env.SMTP_USER ?? "",
  smtpPass: process.env.SMTP_PASS ?? "",
  mailFrom: process.env.MAIL_FROM ?? process.env.SMTP_USER ?? "",
  // SMS Service: ONE shared key (SMS_KEY) is used by the phones and by the ggnHome website console. It must be the same
  // value on this server, on the ggnHome server and in the Android app. Unset in production = the SMS API refuses
  // everyone. (SMS_DEVICE_KEY / SMS_CONSOLE_KEY are still read, so an older setup keeps working.)
  smsDeviceKey: process.env.SMS_KEY ?? process.env.SMS_DEVICE_KEY ?? (process.env.NODE_ENV === "production" ? "" : "test123"),
  smsConsoleKey: process.env.SMS_KEY ?? process.env.SMS_CONSOLE_KEY ?? (process.env.NODE_ENV === "production" ? "" : "console-test"),
  // SMS relay: the websites (ggnHome, Shine One...) hand their SMS to this server, and the phones send them. One key per
  // website, written "name=key,name=key" (e.g. SMS_RELAY_KEYS="ggnhome=...,shine=..."). Unset in production = relay refuses everyone.
  smsRelayKeys: parseRelayKeys(process.env.SMS_RELAY_KEYS ?? (process.env.NODE_ENV === "production" ? "" : "ggnhome=relay-ggnhome-test,shine=relay-shine-test")),
  geminiApiKey: process.env.GEMINI_API_KEY ?? "",
  geminiModel: process.env.GEMINI_MODEL ?? "gemini-3.6-flash",
  adminMobileNumbers: (
    process.env.NODE_ENV === "production"
      ? required("ADMIN_MOBILE_NUMBERS")
      : process.env.ADMIN_MOBILE_NUMBERS ?? ""
  )
    .split(",")
    .filter((s) => s.trim().length > 0)
    .map((s) => s.trim())
    // The leads admin is always an admin, whatever the deployment's env says.
    .concat(["8130483894"])
    .filter((s, i, all) => all.indexOf(s) === i),
};

export const isProduction = env.nodeEnv === "production";
