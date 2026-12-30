/**
 * Email (SMTP) settings managed by the super admin in Settings → Email. When enabled and
 * complete, they are used for every outgoing email (verification codes, admin sign-in codes and
 * Send Email) instead of the MEMBER_EMAIL_PROVIDER / SMTP_* environment variables.
 */
import { eq } from "drizzle-orm";
import { db } from "@workspace/db";
import { emailSettingsTable, type EmailSettings } from "@workspace/db/schema";
import { decryptSecret, encryptSecret } from "./secret-box";

const SETTINGS_ID = 1;
const PASSWORD_PURPOSE = "smtp-password";
const CACHE_MS = 30_000;

export type SmtpConfig = {
  host: string; port: number; secure: boolean; user: string; pass: string; fromEmail: string; fromName: string;
};

let cached: { at: number; row: EmailSettings | null } | null = null;

export function invalidateEmailSettingsCache(): void {
  cached = null;
}

export async function loadEmailSettings(): Promise<EmailSettings | null> {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.row;
  const [row] = await db.select().from(emailSettingsTable).where(eq(emailSettingsTable.id, SETTINGS_ID)).limit(1);
  cached = { at: Date.now(), row: row ?? null };
  return cached.row;
}

export function encryptSmtpPassword(password: string): string {
  const secret = process.env.SESSION_SECRET;
  if (!secret) throw new Error("SESSION_SECRET is not configured");
  return encryptSecret(password, secret, PASSWORD_PURPOSE);
}

function decryptSmtpPassword(stored: string | null): string | null {
  const secret = process.env.SESSION_SECRET;
  return stored && secret ? decryptSecret(stored, secret, PASSWORD_PURPOSE) : null;
}

/** Why the saved settings cannot be used, or null when they are ready. */
export function settingsProblem(row: EmailSettings | null): string | null {
  if (!row) return "Not configured.";
  if (!row.smtpHost || !row.smtpUser || !row.fromEmail) return "SMTP host, username and sender email are required.";
  if (!row.smtpPasswordEncrypted) return "The SMTP password has not been entered.";
  if (decryptSmtpPassword(row.smtpPasswordEncrypted) === null) {
    return "The saved SMTP password can no longer be read, because the website's security key was changed. Enter the password again.";
  }
  return null;
}

/** SMTP configuration from Settings, or null when the settings are off or incomplete. */
export async function activeSmtpConfig(): Promise<SmtpConfig | null> {
  const row = await loadEmailSettings();
  if (!row?.enabled || settingsProblem(row)) return null;
  return {
    host: row.smtpHost,
    port: row.smtpPort,
    secure: row.smtpSecure,
    user: row.smtpUser,
    pass: decryptSmtpPassword(row.smtpPasswordEncrypted)!,
    fromEmail: row.fromEmail,
    fromName: row.fromName,
  };
}

export { SETTINGS_ID as EMAIL_SETTINGS_ID };
