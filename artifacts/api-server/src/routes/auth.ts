import { Router, type IRouter } from "express";
import bcrypt from "bcryptjs";
import { db } from "@workspace/db";
import { portalUsersTable, adminUsersTable } from "@workspace/db/schema";
import { and, eq, isNull, lte, or, sql } from "drizzle-orm";
import { clearAdminSessionCookie, isSameOriginRequest, setAdminSessionCookie } from "../lib/admin-session";
import { adminAttemptKey, clearAttempts, startAttempt, throttleMessage } from "../lib/login-throttle";
import { clearPortalSessionCookie, loadStaff, setPortalSessionCookie, teacherByPhone } from "../lib/staff-session";
import {
  clearLoginChallengeCookie,
  LOGIN_CODE_TTL_SECONDS,
  maskEmail,
  startLoginChallenge,
  verifyLoginChallenge,
} from "../lib/login-challenge";
import { isValidMemberEmail } from "../lib/member-phone";
import { clearPublicMemberAccessCookie } from "../lib/public-member-access";
import { WRONG_ORIGIN, sendFailure } from "../lib/failure";

const router: IRouter = Router();

const MAX_ATTEMPTS  = 5;
const LOCK_MINUTES  = 15;
const SUPER_ADMIN_EMAIL = "admin@gurukul.org";

// ── Ensure super admin record exists ─────────────────────────────────────────
// Called once at startup from index.ts. Idempotent.
export async function seedSuperAdmin() {
  const existing = await db
    .select({ id: adminUsersTable.id })
    .from(adminUsersTable)
    .where(eq(adminUsersTable.role, "super_admin"))
    .limit(1);
  if (existing.length > 0) return;

  // The initial password comes from SUPER_ADMIN_INITIAL_PASSWORD. Outside production a local
  // development default is used; production never creates the account with a built-in password.
  const configured = process.env.SUPER_ADMIN_INITIAL_PASSWORD ?? "";
  if (process.env.NODE_ENV === "production" && configured.length < 12) {
    console.warn("[auth] Super admin not created: set SUPER_ADMIN_INITIAL_PASSWORD (12+ characters) or run the bootstrap script.");
    return;
  }
  const pinHash = await bcrypt.hash(configured || "JaiHanuman2026$", 10);
  await db.insert(adminUsersTable).values({
    name:    "Super Admin",
    email:   SUPER_ADMIN_EMAIL,
    phone:   null,
    pinHash,
    role:    "super_admin",
    status:  "active",
  });
  console.log("[auth] Super admin seeded.");
}

type AdminRow = typeof adminUsersTable.$inferSelect;

// Where an admin's sign-in code is sent. The super admin signs in as admin@gurukul.org, which is
// not a real inbox, so the super admin's codes always go to this mailbox.
export const SUPER_ADMIN_CODE_EMAIL = "vaibhavdatta@gmail.com";

function verificationEmailFor(admin: AdminRow): string | null {
  const email = (admin.role === "super_admin" ? SUPER_ADMIN_CODE_EMAIL : admin.email ?? "").trim().toLowerCase();
  return isValidMemberEmail(email) ? email : null;
}

// What the admin UI stores about the signed-in admin.
function adminSessionBody(admin: AdminRow, sessionExpiresAt: Date) {
  const isSuperAdmin = admin.role === "super_admin";
  return {
    id:               admin.id,
    name:             admin.name,
    email:            admin.email ?? "",
    phone:            admin.phone ?? "",
    role:             isSuperAdmin ? "admin" : admin.role, // front-end role for RBAC
    dbRole:           admin.role,
    isSuperAdmin,
    pinChanged:       admin.pinChanged ?? false,
    assignedCourseId: isSuperAdmin ? undefined : admin.assignedCourseId ?? null,
    initials:         admin.name.split(" ").map((p: string) => p[0]).join("").slice(0, 2).toUpperCase(),
    sessionExpiresAt: sessionExpiresAt.toISOString(),
  };
}

// ── POST /api/auth/admin-login ────────────────────────────────────────────────
// Step 1 of admin sign-in (the login page also requires a CAPTCHA before calling this):
//   - credential = "admin@gurukul.org"  → super admin (email + password)
//   - credential = 10-digit phone       → regular admin (phone + 4-digit PIN)
// When the password or PIN is correct, a 6-digit code is emailed to the admin and the response
// is { verificationRequired: true, maskedEmail }. No session exists until step 2 succeeds.
router.post("/admin-login", async (req, res) => {
  clearAdminSessionCookie(res);
  clearPortalSessionCookie(res);
  // The challenge cookie is left alone here: a throttled resend must not void the code already sent.
  try {
    const { credential, secret } = req.body as { credential?: string; secret?: string };
    if (!credential || !secret) {
      return res.status(400).json({ error: "Enter your phone number or email, and your PIN or password." });
    }

    let admin: AdminRow | undefined;
    if (credential.toLowerCase().trim() === SUPER_ADMIN_EMAIL) {
      // Super admin: email + password
      [admin] = await db.select().from(adminUsersTable)
        .where(eq(adminUsersTable.role, "super_admin")).limit(1);
      if (!admin) return res.status(401).json({ error: "The sign-in details are not correct. Check them and try again." });
      if (admin.status !== "active") return res.status(403).json({ error: "This account is turned off. Ask the administrator to turn it on." });
      const wait = startAttempt(adminAttemptKey("super"));
      if (wait) return res.status(429).json({ error: throttleMessage(wait) });
      if (!(await bcrypt.compare(secret, admin.pinHash))) {
        return res.status(401).json({ error: "The email or password is not correct." });
      }
      clearAttempts(adminAttemptKey("super"));
    } else {
      // Regular admin: phone + 4-digit PIN
      const cleanPhone = credential.replace(/\D/g, "");
      if (cleanPhone.length !== 10) {
        return res.status(400).json({ error: "Enter your 10-digit phone number. Only the super admin signs in with an email address." });
      }
      if (!/^\d{4}$/.test(secret)) {
        return res.status(400).json({ error: "Enter your 4-digit PIN." });
      }
      [admin] = await db.select().from(adminUsersTable)
        .where(eq(adminUsersTable.phone, cleanPhone)).limit(1);
      if (!admin) return res.status(401).json({ error: "The phone number or PIN is not correct." });
      if (admin.status !== "active") return res.status(403).json({ error: "This account is turned off. Ask the super admin to turn it on." });
      const wait = startAttempt(adminAttemptKey(cleanPhone));
      if (wait) return res.status(429).json({ error: throttleMessage(wait) });
      if (!(await bcrypt.compare(secret, admin.pinHash))) {
        return res.status(401).json({ error: "The phone number or PIN is not correct." });
      }
      clearAttempts(adminAttemptKey(cleanPhone));
    }

    const email = verificationEmailFor(admin);
    if (!email) {
      return res.status(409).json({
        error: "No valid email address is on file for this account, so a sign-in code cannot be sent. Ask the super admin to add one.",
      });
    }
    const started = await startLoginChallenge(res, "admin", admin.id, email);
    if (!started.ok) return res.status(started.status).json({ error: started.error });
    return res.json({ verificationRequired: true, maskedEmail: maskEmail(email), expiresInSeconds: LOGIN_CODE_TTL_SECONDS });
  } catch (err) {
    return sendFailure(req, res, err, "You could not be signed in.");
  }
});

// ── POST /api/auth/admin-login/verify ─────────────────────────────────────────
// Step 2: checks the emailed code and starts a two-hour admin session.
router.post("/admin-login/verify", async (req, res) => {
  clearAdminSessionCookie(res);
  clearPortalSessionCookie(res);
  try {
    const verified = await verifyLoginChallenge(req, res, "admin", (req.body as { code?: unknown })?.code);
    if (!verified.ok) return res.status(verified.status).json({ error: verified.error });

    const [admin] = await db.select().from(adminUsersTable)
      .where(eq(adminUsersTable.id, verified.accountId)).limit(1);
    if (!admin || admin.status !== "active") {
      return res.status(403).json({ error: "This account is turned off. Ask the super admin to turn it on." });
    }
    await db.update(adminUsersTable).set({ lastLoginAt: new Date() }).where(eq(adminUsersTable.id, admin.id));
    const sessionExpiresAt = setAdminSessionCookie(res, admin.id);
    return res.json(adminSessionBody(admin, sessionExpiresAt));
  } catch (err) {
    return sendFailure(req, res, err, "Your sign-in code could not be checked.");
  }
});

// ── POST /api/auth/admin-logout ───────────────────────────────────────────────
router.post("/admin-logout", (_req, res) => {
  clearAdminSessionCookie(res);
  clearPortalSessionCookie(res);
  clearLoginChallengeCookie(res, "admin");
  clearLoginChallengeCookie(res, "portal");
  res.json({ success: true });
});

// ── POST /api/auth/parent-logout ──────────────────────────────────────────────
// Ends the Parents Portal access that an emailed code opened in this browser.
router.post("/parent-logout", (_req, res) => {
  clearPublicMemberAccessCookie(res);
  res.json({ success: true });
});

// ── POST /api/auth/pin-login ──────────────────────────────────────────────────
// Teacher / assistant sign-in via portal_users, step 1: phone + 4-digit PIN. A correct PIN emails a
// 6-digit code to the address in Staff Management; no session exists until step 2 succeeds.
router.post("/pin-login", async (req, res) => {
  clearAdminSessionCookie(res);
  clearPortalSessionCookie(res);
  try {
    const { phone, pin } = req.body as { phone?: string; pin?: string };
    if (!phone || !pin) {
      return res.status(400).json({ error: "Enter your phone number and PIN." });
    }
    const clean = phone.replace(/\D/g, "");
    if (clean.length !== 10) {
      return res.status(400).json({ error: "Enter a 10-digit phone number." });
    }
    if (!/^\d{4}$/.test(pin)) {
      return res.status(400).json({ error: "Enter your 4-digit PIN." });
    }

    const [user] = await db
      .select()
      .from(portalUsersTable)
      .where(eq(portalUsersTable.phone, clean))
      .limit(1);

    if (!user) {
      return res.status(401).json({ error: "The phone number or PIN is not correct." });
    }
    if (user.status === "inactive") {
      return res.status(403).json({ error: "This account is turned off. Ask the administrator to turn it on." });
    }

    // Count the attempt before checking the PIN, in one statement, so parallel guesses cannot get
    // past the limit. The fifth attempt locks the account; a correct PIN clears it below.
    const now = new Date();
    const lockUntil = new Date(now.getTime() + LOCK_MINUTES * 60 * 1000).toISOString();
    const [attempt] = await db.update(portalUsersTable).set({
      loginAttempts: sql`CASE WHEN ${portalUsersTable.lockedUntil} IS NULL THEN ${portalUsersTable.loginAttempts} + 1 ELSE 1 END`,
      lockedUntil: sql`CASE WHEN ${portalUsersTable.lockedUntil} IS NULL AND ${portalUsersTable.loginAttempts} + 1 >= ${MAX_ATTEMPTS}
        THEN ${lockUntil}::timestamp ELSE NULL END`,
      updatedAt: now,
    }).where(and(
      eq(portalUsersTable.id, user.id),
      or(isNull(portalUsersTable.lockedUntil), lte(portalUsersTable.lockedUntil, now)),
    )).returning({ count: portalUsersTable.loginAttempts });
    if (!attempt) {
      return res.status(429).json({ error: `This account is locked because of too many wrong attempts. Try again in ${LOCK_MINUTES} minutes.` });
    }

    if (!await bcrypt.compare(pin, user.pinHash)) {
      const remaining = MAX_ATTEMPTS - attempt.count;
      if (remaining <= 0) {
        return res.status(429).json({ error: `Too many wrong attempts. This account is now locked for ${LOCK_MINUTES} minutes.` });
      }
      return res.status(401).json({
        error: `The phone number or PIN is not correct. You have ${remaining} more attempt${remaining === 1 ? "" : "s"} before the account is locked for ${LOCK_MINUTES} minutes.`,
      });
    }

    await db.update(portalUsersTable)
      .set({ loginAttempts: 0, lockedUntil: null, updatedAt: new Date() })
      .where(eq(portalUsersTable.id, user.id));

    const email = (await teacherByPhone(clean))?.email?.trim().toLowerCase();
    if (!isValidMemberEmail(email)) {
      return res.status(409).json({
        error: "No valid email address is on file for you, so a sign-in code cannot be sent. Ask the administrator to add it in Staff Management.",
      });
    }
    const started = await startLoginChallenge(res, "portal", user.id, email);
    if (!started.ok) return res.status(started.status).json({ error: started.error });
    return res.json({ verificationRequired: true, maskedEmail: maskEmail(email), expiresInSeconds: LOGIN_CODE_TTL_SECONDS });
  } catch (err) {
    return sendFailure(req, res, err, "You could not be signed in.");
  }
});

// ── POST /api/auth/pin-login/verify ───────────────────────────────────────────
// Step 2: checks the emailed code and starts a two-hour teacher / assistant session.
router.post("/pin-login/verify", async (req, res) => {
  clearAdminSessionCookie(res);
  clearPortalSessionCookie(res);
  try {
    const verified = await verifyLoginChallenge(req, res, "portal", (req.body as { code?: unknown })?.code);
    if (!verified.ok) return res.status(verified.status).json({ error: verified.error });

    const [user] = await db.select().from(portalUsersTable)
      .where(eq(portalUsersTable.id, verified.accountId)).limit(1);
    if (!user || user.status !== "active") {
      return res.status(403).json({ error: "This account is turned off. Ask the administrator to turn it on." });
    }
    await db.update(portalUsersTable).set({ lastLoginAt: new Date() }).where(eq(portalUsersTable.id, user.id));
    const teacher = await teacherByPhone(user.phone);
    const sessionExpiresAt = setPortalSessionCookie(res, user.id);
    return res.json({
      id:          user.id,
      name:        user.name,
      phone:       user.phone,
      pinChanged:  user.pinChanged ?? false,
      email:       teacher?.email ?? null,
      role:        user.role,
      initials:    user.name.split(" ").map((p: string) => p[0]).join("").slice(0, 2).toUpperCase(),
      sessionExpiresAt: sessionExpiresAt.toISOString(),
    });
  } catch (err) {
    return sendFailure(req, res, err, "Your sign-in code could not be checked.");
  }
});

// ── POST /api/auth/change-pin ─────────────────────────────────────────────────
// The signed-in person changes their own PIN, whichever kind of account they have. The account
// comes from the session, never from the request. (The super admin has a password instead.)
router.post("/change-pin", async (req, res) => {
  try {
    if (!isSameOriginRequest(req)) return res.status(403).json({ error: WRONG_ORIGIN });
    const staff = await loadStaff(req);
    if (!staff) return res.status(401).json({ error: "Please sign in to continue.", code: "session-required" });
    if (staff.role === "super_admin") return res.status(400).json({ error: "Use Change Password for this account." });

    const { currentPin, newPin } = (req.body ?? {}) as { currentPin?: unknown; newPin?: unknown };
    if (typeof currentPin !== "string" || typeof newPin !== "string" || !currentPin) {
      return res.status(400).json({ error: "Enter your current PIN and a new PIN." });
    }
    if (!/^\d{4}$/.test(newPin)) return res.status(400).json({ error: "The new PIN must be exactly 4 digits." });

    const table = staff.kind === "admin" ? adminUsersTable : portalUsersTable;
    const key = staff.kind === "admin" ? adminAttemptKey(staff.phone ?? staff.id) : `portal-change:${staff.id}`;
    const wait = startAttempt(key);
    if (wait) return res.status(429).json({ error: throttleMessage(wait) });
    const [account] = await db.select({ pinHash: table.pinHash }).from(table).where(eq(table.id, staff.id)).limit(1);
    if (!account || !await bcrypt.compare(currentPin, account.pinHash)) {
      return res.status(403).json({ error: "The current PIN you entered is not correct." });
    }
    clearAttempts(key);
    if (newPin === currentPin) return res.status(400).json({ error: "Choose a new PIN that is different from the current one." });

    await db.update(table).set({ pinHash: await bcrypt.hash(newPin, 10), pinChanged: true, updatedAt: new Date() })
      .where(eq(table.id, staff.id));
    return res.json({ success: true });
  } catch (err) {
    return sendFailure(req, res, err, "Your PIN could not be changed.");
  }
});

export default router;
