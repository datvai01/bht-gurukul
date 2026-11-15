/**
 * Settings → Email (super admin only).
 *
 *   GET  /api/admin/email-settings        current settings (the SMTP password is never returned)
 *   PUT  /api/admin/email-settings        save settings; a blank password keeps the saved one
 *   POST /api/admin/email-settings/test   send a test email with the saved settings
 */
import { Router, type IRouter, type Request, type Response } from "express";
import { db } from "@workspace/db";
import { emailSettingsTable } from "@workspace/db/schema";
import { getVerifiedAdmin, isSameOriginRequest, type VerifiedAdmin } from "../../lib/admin-session";
import { writeAudit } from "../../lib/audit";
import { describeEmailRoute, sendEmail, usesConsoleEmail } from "../../lib/email";
import {
  EMAIL_SETTINGS_ID,
  encryptSmtpPassword,
  invalidateEmailSettingsCache,
  loadEmailSettings,
  settingsProblem,
} from "../../lib/email-settings";
import { isValidMemberEmail } from "../../lib/member-phone";
import { SUPER_ADMIN_CODE_EMAIL } from "../auth";

const router: IRouter = Router();

async function requireSuperAdmin(req: Request, res: Response): Promise<VerifiedAdmin | null> {
  if (req.method !== "GET" && !isSameOriginRequest(req)) {
    res.status(403).json({ error: "A same-origin request is required." });
    return null;
  }
  const admin = await getVerifiedAdmin(req);
  if (!admin) {
    res.status(401).json({ error: "An active admin session is required." });
    return null;
  }
  if (admin.role !== "super_admin") {
    res.status(403).json({ error: "Only the super admin can manage email settings." });
    return null;
  }
  return admin;
}

async function settingsResponse() {
  const row = await loadEmailSettings();
  return {
    enabled: row?.enabled ?? false,
    smtpHost: row?.smtpHost ?? "",
    smtpPort: row?.smtpPort ?? 587,
    smtpSecure: row?.smtpSecure ?? false,
    smtpUser: row?.smtpUser ?? "",
    passwordSet: Boolean(row?.smtpPasswordEncrypted),
    fromEmail: row?.fromEmail ?? "",
    fromName: row?.fromName ?? "BHT Gurukul",
    updatedAt: row?.updatedAt ?? null,
    updatedByName: row?.updatedByName ?? null,
    problem: row ? settingsProblem(row) : null,
    activeRoute: await describeEmailRoute(),
    superAdminCodeEmail: SUPER_ADMIN_CODE_EMAIL,
  };
}

router.get("/", async (req, res) => {
  try {
    if (!await requireSuperAdmin(req, res)) return;
    res.json(await settingsResponse());
  } catch (err) {
    req.log.error({ err }, "Failed to load email settings");
    res.status(500).json({ error: "Could not load the email settings." });
  }
});

router.put("/", async (req, res) => {
  try {
    const admin = await requireSuperAdmin(req, res);
    if (!admin) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const text = (value: unknown, max: number) => typeof value === "string" ? value.trim().slice(0, max) : "";
    const enabled = body.enabled === true;
    const smtpHost = text(body.smtpHost, 255);
    const smtpPort = Number(body.smtpPort);
    const smtpSecure = body.smtpSecure === true;
    const smtpUser = text(body.smtpUser, 255);
    const fromEmail = text(body.fromEmail, 255).toLowerCase();
    const fromName = text(body.fromName, 100).replace(/[\r\n"<>]/g, "") || "BHT Gurukul";
    const newPassword = typeof body.smtpPassword === "string" ? body.smtpPassword : "";

    if (smtpHost && !/^[A-Za-z0-9.-]+$/.test(smtpHost)) {
      return void res.status(400).json({ error: "Enter the SMTP host name only, for example smtp.gmail.com." });
    }
    if (!Number.isInteger(smtpPort) || smtpPort < 1 || smtpPort > 65535) {
      return void res.status(400).json({ error: "Enter a valid SMTP port (for example 587 or 465)." });
    }
    if (fromEmail && !isValidMemberEmail(fromEmail)) {
      return void res.status(400).json({ error: "Enter a valid sender email address." });
    }
    if (newPassword.length > 500) return void res.status(400).json({ error: "The SMTP password is too long." });

    const existing = await loadEmailSettings();
    const passwordEncrypted = newPassword ? encryptSmtpPassword(newPassword) : existing?.smtpPasswordEncrypted ?? null;
    const values = {
      enabled, smtpHost, smtpPort, smtpSecure, smtpUser, fromEmail, fromName,
      smtpPasswordEncrypted: passwordEncrypted,
      updatedByAdminId: admin.id,
      updatedByName: admin.name,
      updatedAt: new Date(),
    };
    if (enabled) {
      const problem = settingsProblem({ ...values, id: EMAIL_SETTINGS_ID });
      if (problem) return void res.status(400).json({ error: `Cannot turn on these settings: ${problem}` });
    }
    await db.insert(emailSettingsTable).values({ id: EMAIL_SETTINGS_ID, ...values })
      .onConflictDoUpdate({ target: emailSettingsTable.id, set: values });
    invalidateEmailSettingsCache();

    await writeAudit(req, {
      moduleName: "Settings Management",
      actionType: "Config Update",
      entityName: "Email (SMTP) settings",
      entityId: EMAIL_SETTINGS_ID,
      // Never record the password itself.
      previousValue: existing ? {
        enabled: existing.enabled, smtpHost: existing.smtpHost, smtpPort: existing.smtpPort, smtpSecure: existing.smtpSecure,
        smtpUser: existing.smtpUser, fromEmail: existing.fromEmail, fromName: existing.fromName,
      } : null,
      newValue: { enabled, smtpHost, smtpPort, smtpSecure, smtpUser, fromEmail, fromName, passwordChanged: Boolean(newPassword) },
    });
    res.json(await settingsResponse());
  } catch (err) {
    req.log.error({ err }, "Failed to save email settings");
    res.status(500).json({ error: "Could not save the email settings." });
  }
});

router.post("/test", async (req, res) => {
  try {
    const admin = await requireSuperAdmin(req, res);
    if (!admin) return;
    const requested = typeof req.body?.to === "string" ? req.body.to.trim().toLowerCase() : "";
    const to = requested || SUPER_ADMIN_CODE_EMAIL;
    if (!isValidMemberEmail(to)) return void res.status(400).json({ error: "Enter a valid email address for the test." });
    const route = await describeEmailRoute();
    if (await usesConsoleEmail()) {
      // Local development: show where the message went instead of claiming it was delivered.
      await sendEmail({ to, subject: "BHT Gurukul test email", text: "Test." });
      return void res.json({ ok: true, to, route, note: "Logged to the API console only; nothing was sent." });
    }
    const result = await sendEmail({
      to,
      subject: "BHT Gurukul test email",
      text: `This is a test email from the BHT Gurukul portal, sent by ${admin.name}.\n\nIf you received it, email delivery is working.`,
    });
    if (!result.ok) return void res.status(502).json({ ok: false, to, route, error: result.error });
    res.json({ ok: true, to, route });
  } catch (err) {
    req.log.error({ err }, "Failed to send test email");
    res.status(500).json({ error: "Could not send the test email." });
  }
});

export default router;
