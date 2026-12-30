import { Router, type IRouter, type Request, type Response } from "express";
import { createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { db } from "@workspace/db";
import { membersTable, studentsTable, membershipPaymentsTable, memberAccessChallengesTable } from "@workspace/db/schema";
import { or, eq, ilike, asc, desc, sql, and, count } from "drizzle-orm";
import { writeAudit } from "../../lib/audit";
import { sendVerificationEmail } from "../../lib/verification-email";
import { isCompleteAddress } from "../../lib/address";
import { templeYear } from "../../lib/membership";
import { pgErrorInfo } from "../../lib/pg-error";
import { extendMembershipThrough } from "../../lib/registration-balance";
import { annualFeeForMember, LIFETIME_YEAR, loadFeeContext, suggestedFeeForMember } from "../../lib/membership-fees";
import { addressColumns, checkMemberInput, effectiveStart, memberAddressParts, type MemberInput } from "../../lib/member-record";
import {
  createVerifiedMemberContextToken,
} from "../../lib/member-context";
import { isValidMemberEmail, normalizeMemberPhone } from "../../lib/member-phone";
import { getVerifiedOfficeStaff, isSameOriginRequest } from "../../lib/admin-session";
import { staffOf } from "../../lib/staff-session";
import {
  hasIdentityCollision,
  identityExistsError,
  insertMember,
  lockIdentity,
} from "../../lib/member-identity";
import {
  clearPublicMemberAccessCookie,
  getVerifiedPublicIdentity,
  getVerifiedPublicPhone,
  setPublicMemberAccessCookie,
  verifyPublicMemberAccess,
} from "../../lib/public-member-access";
import {
  clearMemberOtpSessionCookie,
  hashMemberOtpSession,
  matchesMemberOtpSession,
  setMemberOtpSessionCookie,
} from "../../lib/member-otp-session";
import { clientAddress } from "../../lib/client-address";
import { ADMIN_SIGN_IN, WRONG_ORIGIN, sendFailure, sendGone } from "../../lib/failure";

const router: IRouter = Router();
const ACCESS_CODE_TTL_MS = 5 * 60 * 1000;
const ACCESS_CODE_RESEND_INTERVAL_MS = 60 * 1000;
const ACCESS_CODE_RESEND_WINDOW_MS = 60 * 60 * 1000;
const ACCESS_CODE_MAX_RESENDS = 5;
const ACCESS_CODE_MAX_ATTEMPTS = 5;
const OTP_HOURLY_WINDOW_MS = 60 * 60 * 1000;
const OTP_DAILY_WINDOW_MS = 24 * 60 * 60 * 1000;
const OTP_EMAIL_MAX_REQUESTS = 5;
// Per visitor address, an hour. Generous, because families registering on the temple Wi-Fi share one.
const OTP_ADDRESS_MAX_REQUESTS = 60;
const HINT_ADDRESS_MAX_REQUESTS = 100;
// Whole-site limits are only a backstop. Existing and new members are counted apart, so invented new
// members cannot use up the codes of families who already belong.
const OTP_GLOBAL_LIMITS = {
  existing: { hourly: 1000, daily: 3000 },
  new:      { hourly: 500,  daily: 1500 },
} as const;
const HINT_GLOBAL_HOURLY_MAX_REQUESTS = 5000;
const tooManyFromAddress = "Too many requests from this network. Please wait an hour and try again, or contact the temple office.";

function hashAccessCode(phoneHash: string, code: string, secret: string): string {
  return createHmac("sha256", secret)
    .update("gurukul-member-email-code-v3")
    .update(phoneHash)
    .update(code)
    .digest("hex");
}

function normalizeMemberEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  return isValidMemberEmail(email) ? email : null;
}

function emailVerificationTtlMs(): number {
  const seconds = Number(process.env.MEMBER_EMAIL_OTP_TTL_SECONDS);
  return Number.isSafeInteger(seconds) && seconds >= 60 && seconds <= 30 * 60
    ? seconds * 1000
    : ACCESS_CODE_TTL_MS;
}

async function sendEmailCode(email: string, code: string) {
  return sendVerificationEmail(email, code, "member");
}

function identityChallengeKey(phone: string, email: string, mode: "existing" | "new", secret: string): string {
  return createHmac("sha256", secret)
    .update("gurukul-member-email-challenge-v3")
    .update(phone).update("\0").update(email).update("\0").update(mode)
    .digest("hex");
}

function otpRateLimitKey(kind: "global-hourly" | "global-daily" | "email" | "address", value: string, secret: string): string {
  return `member-otp-rate:${createHmac("sha256", secret)
    .update("gurukul-member-otp-rate-v1")
    .update(kind).update("\0").update(value)
    .digest("hex")}`;
}

async function reserveOtpAggregateBudget(
  key: string,
  limit: number,
  windowMs: number,
): Promise<boolean> {
  return db.transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${key}))`);
    await tx.execute(sql`
      DELETE FROM member_access_challenges
      WHERE phone_hash LIKE 'member-otp-rate:%'
        AND request_window_started_at < NOW() - INTERVAL '24 hours'
    `);
    const now = new Date();
    const [budget] = await tx.select()
      .from(memberAccessChallengesTable)
      .where(eq(memberAccessChallengesTable.phoneHash, key))
      .for("update")
      .limit(1);
    if (budget && now.getTime() - budget.requestWindowStartedAt.getTime() < windowMs) {
      if (budget.resendCount >= limit) return false;
      await tx.update(memberAccessChallengesTable)
        .set({ resendCount: budget.resendCount + 1 })
        .where(eq(memberAccessChallengesTable.phoneHash, key));
      return true;
    }
    if (budget) {
      await tx.update(memberAccessChallengesTable)
        .set({
          requestWindowStartedAt: now,
          lastSentAt: now,
          resendCount: 1,
          expiresAt: new Date(now.getTime() + windowMs),
        })
        .where(eq(memberAccessChallengesTable.phoneHash, key));
    } else {
      await tx.insert(memberAccessChallengesTable).values({
        phoneHash: key,
        sessionHash: "",
        codeHash: "",
        expiresAt: new Date(now.getTime() + windowMs),
        attempts: 0,
        lastSentAt: now,
        requestWindowStartedAt: now,
        resendCount: 1,
      });
    }
    return true;
  });
}

/** Counts one request against the visitor's address. True when it is within the limit or unknown. */
async function withinAddressLimit(req: Request, purpose: "code" | "hint", limit: number, secret: string): Promise<boolean> {
  const address = clientAddress(req);
  return address === null ||
    reserveOtpAggregateBudget(otpRateLimitKey("address", `${purpose}:${address}`, secret), limit, OTP_HOURLY_WINDOW_MS);
}

async function authorizeMemberMutation(
  req: Request,
  res: Response,
  memberId: number,
): Promise<boolean> {
  if (!isSameOriginRequest(req)) {
    res.status(403).json({ error: WRONG_ORIGIN });
    return false;
  }
  if (await getVerifiedOfficeStaff(req) || await verifyPublicMemberAccess(req, memberId)) return true;
  res.status(403).json({ error: "Your email verification has ended. Verify your email again to change these details.", code: "verify-again" });
  return false;
}

async function requireOfficeStaff(
  req: Request,
  res: Response,
): Promise<boolean> {
  if (await getVerifiedOfficeStaff(req)) return true;
  res.status(403).json({ error: ADMIN_SIGN_IN });
  return false;
}

// created_at is stored as a UTC timestamp without time zone. Interpret it in
// Eastern time before comparing calendar years, independent of the DB session TZ.
const currentTempleYear = sql`EXTRACT(YEAR FROM NOW() AT TIME ZONE 'America/New_York')`;
const memberTempleYear = sql`EXTRACT(YEAR FROM (${membersTable.createdAt} AT TIME ZONE 'UTC' AT TIME ZONE 'America/New_York'))`;
// A membership ends December 31 of its start year or of a later year already paid in advance.
const membershipEndYear = sql`GREATEST(${memberTempleYear}, COALESCE(${membersTable.membershipYear}, 0))`;
const activeMembership = sql`(${membersTable.createdAt} IS NOT NULL AND ${membersTable.createdAt} <= (NOW() AT TIME ZONE 'UTC') AND ${membershipEndYear} >= ${currentTempleYear})`;
const inFinalThirtyDays = sql`(NOW() >= (((date_trunc('year', NOW() AT TIME ZONE 'America/New_York') + INTERVAL '1 year') AT TIME ZONE 'America/New_York') - INTERVAL '30 days'))`;
const expiringMembership = sql`(${activeMembership} AND ${membershipEndYear} = ${currentTempleYear} AND ${inFinalThirtyDays})`;

// GET /api/admin/members — list all members with search, filter, pagination
router.get("/", async (req, res) => {
  try {
    if (!await requireOfficeStaff(req, res)) return;
    const {
      q        = "",
      employer = "",
      type     = "all",     // "all" | "temple" | "parent"
      policy   = "all",     // "all" | "agreed" | "not_agreed"
      year     = "",
      status   = "all",     // "all" | "active" | "expiring" | "expired"
      students = "all",     // "all" | "with" | "without"
      page     = "1",
      limit    = "100",
      sort     = "id",
      dir      = "desc",
    } = req.query as Record<string, string>;

    const pageNum  = Math.max(1, parseInt(page) || 1);
    const pageSize = Math.min(200, Math.max(1, parseInt(limit) || 50));
    const offset   = (pageNum - 1) * pageSize;

    const conditions: ReturnType<typeof eq>[] = [];

    // Text search — name, email, phone
    if (q.trim()) {
      const term = `%${q.trim()}%`;
      conditions.push(
        or(
          ilike(membersTable.name,  term),
          ilike(membersTable.email, term),
          ilike(membersTable.phone, term),
        ) as ReturnType<typeof eq>
      );
    }

    // Member type filter
    if (type === "temple") {
      conditions.push(eq(membersTable.isExistingMember, true));
    } else if (type === "parent") {
      conditions.push(eq(membersTable.isExistingMember, false));
    }

    // Policy agreed filter
    if (policy === "agreed") {
      conditions.push(eq(membersTable.policyAgreed, true));
    } else if (policy === "not_agreed") {
      conditions.push(eq(membersTable.policyAgreed, false));
    }

    // Membership year filter
    if (year && !isNaN(parseInt(year))) {
      conditions.push(eq(membersTable.membershipYear, parseInt(year)));
    }

    // Active and expiring memberships both end on December 31.
    if (status === "active") {
      conditions.push(sql`${activeMembership} AND NOT ${inFinalThirtyDays}` as ReturnType<typeof eq>);
    } else if (status === "expiring") {
      conditions.push(expiringMembership as ReturnType<typeof eq>);
    } else if (status === "expired") {
      conditions.push(sql`NOT ${activeMembership}` as ReturnType<typeof eq>);
    }

    // Employer filter — search across mother_employer and father_employer in linked students
    if (employer.trim()) {
      const empTerm = `%${employer.trim()}%`;
      conditions.push(
        sql`(members.employer ILIKE ${empTerm} OR EXISTS (SELECT 1 FROM students s WHERE s.member_id = members.id AND (s.mother_employer ILIKE ${empTerm} OR s.father_employer ILIKE ${empTerm})))` as ReturnType<typeof eq>
      );
    }

    // Students filter
    if (students === "with") {
      conditions.push(sql`(SELECT COUNT(*) FROM students WHERE students.member_id = members.id) > 0` as ReturnType<typeof eq>);
    } else if (students === "without") {
      conditions.push(sql`(SELECT COUNT(*) FROM students WHERE students.member_id = members.id) = 0` as ReturnType<typeof eq>);
    }

    const where = conditions.length > 0 ? and(...conditions) : undefined;

    // Sort
    const sortCol  = sort === "name" ? membersTable.name
                   : sort === "email" ? membersTable.email
                   : sort === "createdAt" ? membersTable.createdAt
                   : membersTable.id;
    const orderFn  = dir === "asc" ? asc : desc;

    // Execute query with student count + isActive per row
    const rows = await db
      .select({
        id:                     membersTable.id,
        firstName:              membersTable.firstName,
        lastName:               membersTable.lastName,
        name:                   membersTable.name,
        email:                  membersTable.email,
        phone:                  membersTable.phone,
        isExistingMember:       membersTable.isExistingMember,
        policyAgreed:           membersTable.policyAgreed,
        membershipYear:         membersTable.membershipYear,
        createdAt:              membersTable.createdAt,
        address:                membersTable.address,
        tierId:                 membersTable.tierId,
        pledgeAmount:           membersTable.pledgeAmount,
        validationStatus:       membersTable.validationStatus,
        validationDate:         membersTable.validationDate,
        validatedByAdminName:   membersTable.validatedByAdminName,
        idCardTypeSeen:         membersTable.idCardTypeSeen,
        idCardNumberLast4:      membersTable.idCardNumberLast4,
        validationNotes:        membersTable.validationNotes,
        memberCode:       membersTable.memberCode,
        studentCount:     sql<number>`(SELECT COUNT(*)::int FROM students WHERE students.member_id = members.id)`.as("student_count"),
        isActive:         sql<boolean>`${activeMembership}`.as("is_active"),
        expiringSoon:     sql<boolean>`${expiringMembership}`.as("expiring_soon"),
        employer:         sql<string | null>`COALESCE(NULLIF(TRIM(${membersTable.employer}), ''), (SELECT COALESCE(NULLIF(TRIM(s.mother_employer), ''), NULLIF(TRIM(s.father_employer), '')) FROM students s WHERE s.member_id = members.id LIMIT 1))`.as("employer"),
        memFeeStatus:          sql<string | null>`(SELECT payment_status       FROM membership_payments WHERE member_id = members.id AND membership_year = ${currentTempleYear}::int LIMIT 1)`.as("mem_fee_status"),
        memFeePaid:            sql<number>`COALESCE((SELECT amount_paid          FROM membership_payments WHERE member_id = members.id AND membership_year = ${currentTempleYear}::int LIMIT 1), 0)`.as("mem_fee_paid"),
        memFeeDue:             sql<number>`COALESCE((SELECT amount_due           FROM membership_payments WHERE member_id = members.id AND membership_year = ${currentTempleYear}::int LIMIT 1), 0)`.as("mem_fee_due"),
        feeUpdatedByAdminName: sql<string | null>`(SELECT updated_by_admin_name FROM membership_payments WHERE member_id = members.id AND membership_year = ${currentTempleYear}::int LIMIT 1)`.as("fee_updated_by_admin_name"),
      })
      .from(membersTable)
      .where(where)
      .orderBy(orderFn(sortCol))
      .limit(pageSize)
      .offset(offset);

    // Total count
    const [{ total }] = await db
      .select({ total: count() })
      .from(membersTable)
      .where(where);

    // Stats — non-correlated subqueries so the counts are correct
    const curYear  = new Date().getFullYear();
    const curMonth = new Date().getMonth() + 1; // 1–12
    const [stats] = await db
      .select({
        totalMembers:    sql<number>`COUNT(*)`,
        activeCount:     sql<number>`SUM(CASE WHEN ${activeMembership} THEN 1 ELSE 0 END)`,
        expiredCount:    sql<number>`SUM(CASE WHEN NOT ${activeMembership} THEN 1 ELSE 0 END)`,
        withStudents:    sql<number>`(SELECT COUNT(DISTINCT member_id) FROM students WHERE member_id IS NOT NULL)`,
        withoutStudents: sql<number>`COUNT(*) - (SELECT COUNT(DISTINCT member_id) FROM students WHERE member_id IS NOT NULL)`,
        addedThisMonth:  sql<number>`SUM(CASE WHEN EXTRACT(YEAR FROM created_at) = ${curYear} AND EXTRACT(MONTH FROM created_at) = ${curMonth} THEN 1 ELSE 0 END)`,
      })
      .from(membersTable);

    const fees = await loadFeeContext();
    res.json({
      data:    rows.map(row => ({
        ...row,
        tierName:     fees.tiers.find(tier => tier.id === row.tierId)?.name ?? null,
        suggestedFee: suggestedFeeForMember(fees, row),
      })),
      total:   Number(total),
      page:    pageNum,
      limit:   pageSize,
      stats: {
        totalMembers:    Number(stats.totalMembers),
        activeCount:     Number(stats.activeCount  ?? 0),
        expiredCount:    Number(stats.expiredCount  ?? 0),
        withStudents:    Number(stats.withStudents  ?? 0),
        withoutStudents: Number(stats.withoutStudents ?? 0),
        addedThisMonth:  Number(stats.addedThisMonth ?? 0),
      },
    });
  } catch (err) {
    sendFailure(req, res, err, "The members could not be loaded.");
  }
});

// GET /api/admin/members/:id — single member with linked students
router.get("/:id", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: "This member could not be found. Refresh the page and open the member again." });
    if (!await getVerifiedOfficeStaff(req)) {
      return res.status(403).json({ error: ADMIN_SIGN_IN });
    }

    const [member] = await db
      .select()
      .from(membersTable)
      .where(eq(membersTable.id, id))
      .limit(1);

    if (!member) return sendGone(res, "member");

    const [students, feeRow] = await Promise.all([
      db.select({
          id:          studentsTable.id,
          studentCode: studentsTable.studentCode,
          name:        studentsTable.name,
          dob:         studentsTable.dob,
          grade:       studentsTable.grade,
          isActive:    studentsTable.isActive,
        })
        .from(studentsTable)
        .where(eq(studentsTable.memberId, id))
        .orderBy(asc(studentsTable.studentCode)),
      db.select()
        .from(membershipPaymentsTable)
        .where(
          and(
            eq(membershipPaymentsTable.memberId, id),
            eq(membershipPaymentsTable.membershipYear, templeYear()),
          )
        )
        .limit(1),
    ]);

    const fee = feeRow[0] ?? null;
    const fees = await loadFeeContext();
    res.json({
      ...member,
      ...memberAddressParts(member),
      tierName: fees.tiers.find(tier => tier.id === member.tierId)?.name ?? null,
      suggestedFee: suggestedFeeForMember(fees, member),
      students,
      memFeeStatus:            fee?.paymentStatus ?? null,
      memFeePaid:              fee ? parseFloat(fee.amountPaid ?? "0") : 0,
      memFeeDue:               fee ? parseFloat(fee.amountDue  ?? "0") : 0,
      feeUpdatedByAdminName:   fee?.updatedByAdminName ?? null,
      feeUpdatedAt:            fee?.updatedAt ? fee.updatedAt.toISOString() : null,
    });
  } catch (err) {
    sendFailure(req, res, err, "The member's details could not be loaded.");
  }
});

// Legacy compatibility paths remain closed; email-verification is the only OTP flow.
router.post("/access/request", (_req, res) => {
  clearPublicMemberAccessCookie(res);
  clearMemberOtpSessionCookie(res);
  return res.status(410).json({ error: "This way of signing in is no longer used. Refresh the page and verify by email." });
});
router.post("/access/verify", (_req, res) => {
  clearPublicMemberAccessCookie(res);
  clearMemberOtpSessionCookie(res);
  return res.status(410).json({ error: "This way of signing in is no longer used. Refresh the page and verify by email." });
});

/** For staff only: names the member who already has this phone number. */
async function phoneTakenMessage(value: unknown): Promise<string> {
  const phone = normalizeMemberPhone(value);
  const [other] = phone ? await db.select({ name: membersTable.name, memberCode: membersTable.memberCode }).from(membersTable)
    .where(sql`REGEXP_REPLACE(COALESCE(${membersTable.phone}, ''), '[^0-9]', '', 'g') = ${phone}`).limit(1) : [];
  return other
    ? `${other.name}${other.memberCode ? ` (${other.memberCode})` : ""} is already on file with this phone number. Open that member instead, or enter a different number.`
    : "Another member already uses this phone number.";
}

const missingExistingMemberError = "We couldn't find a membership associated with this mobile number. Please check the number and try again. If you're a new member, select New Member to continue.";

function maskMemberEmail(email: string): string {
  const at = email.indexOf("@");
  return `${email.slice(0, 1)}${"*".repeat(Math.max(1, at - 1))}${email.slice(at)}`;
}

async function resolveExistingMember(phone: string, identifier: unknown) {
  const candidates = await db.select({
    id: membersTable.id, email: membersTable.email, name: membersTable.name,
    lastName: membersTable.lastName, memberCode: membersTable.memberCode,
  }).from(membersTable)
    .where(sql`REGEXP_REPLACE(COALESCE(${membersTable.phone}, ''), '[^0-9]', '', 'g') = ${phone}`);
  if (!candidates.length) return { kind: "missing" as const };
  const entered = typeof identifier === "string" ? identifier.trim().toLowerCase() : "";
  const narrowed = candidates.length > 1 && entered
    ? candidates.filter(member =>
      (member.lastName ?? member.name?.trim().split(/\s+/).at(-1))?.trim().toLowerCase() === entered ||
      member.memberCode?.trim().toLowerCase() === entered ||
      String(member.id) === entered)
    : candidates;
  if (narrowed.length !== 1) return { kind: "ambiguous" as const };
  const email = normalizeMemberEmail(narrowed[0].email);
  if (!email) return { kind: "no-email" as const };
  return { kind: "found" as const, id: narrowed[0].id, email };
}

// Reveals only a masked address, never member details or the complete destination.
router.post("/existing-email-hint", async (req, res) => {
  try {
    if (!isSameOriginRequest(req)) return res.status(403).json({ error: WRONG_ORIGIN });
    const phone = normalizeMemberPhone(req.body?.phone);
    if (!phone) return res.status(400).json({ error: "Enter a valid mobile phone number." });
    const sessionSecret = process.env.SESSION_SECRET;
    if (!sessionSecret) return res.status(503).json({ error: "Verification codes cannot be sent right now. Please contact the temple office." });
    if (!await withinAddressLimit(req, "hint", HINT_ADDRESS_MAX_REQUESTS, sessionSecret)) {
      return res.status(429).json({ error: tooManyFromAddress });
    }
    if (!await reserveOtpAggregateBudget(otpRateLimitKey("email", `hint:${phone}`, sessionSecret), 20, OTP_HOURLY_WINDOW_MS)) {
      return res.status(429).json({ error: "Please wait before checking this number again." });
    }
    if (!await reserveOtpAggregateBudget(otpRateLimitKey("global-hourly", "hints", sessionSecret), HINT_GLOBAL_HOURLY_MAX_REQUESTS, OTP_HOURLY_WINDOW_MS)) {
      return res.status(429).json({ error: "Please wait before checking another number." });
    }
    const match = await resolveExistingMember(phone, req.body?.identifier);
    if (match.kind === "missing") return res.status(404).json({ error: missingExistingMemberError });
    if (match.kind === "ambiguous") return res.status(409).json({ error: "More than one membership uses this number. Enter the registered last name or Member ID to continue.", code: "identifier-needed" });
    if (match.kind === "no-email") return res.status(409).json({ error: "No email is available for this membership. Please contact the temple office to update it." });
    return res.json({ maskedEmail: maskMemberEmail(match.email) });
  } catch (err) {
    return sendFailure(req, res, err, "We could not check this mobile number.");
  }
});

router.post("/phone-verification/request", (_req, res) =>
  res.status(410).json({ error: "Verification by phone is no longer used. Refresh the page and verify by email." }));
router.post("/phone-verification/verify", (_req, res) =>
  res.status(410).json({ error: "Verification by phone is no longer used. Refresh the page and verify by email." }));

// POST /api/admin/members/email-verification/request
router.post("/email-verification/request", async (req, res) => {
  try {
    if (!isSameOriginRequest(req)) return res.status(403).json({ error: WRONG_ORIGIN });
    clearPublicMemberAccessCookie(res);
    const body = req.body as { phone?: unknown; email?: unknown; memberType?: unknown; identifier?: unknown };
    const phone = normalizeMemberPhone(body?.phone);
    const mode = body?.memberType;
    if (!phone || (mode !== "existing" && mode !== "new")) {
      return res.status(400).json({ error: "Enter a valid phone number and member type." });
    }
    const sessionSecret = process.env.SESSION_SECRET;
    if (!sessionSecret) {
      return res.status(503).json({ error: "Verification codes cannot be sent right now. Please contact the temple office." });
    }
    if (!await withinAddressLimit(req, "code", OTP_ADDRESS_MAX_REQUESTS, sessionSecret)) {
      return res.status(429).json({ error: tooManyFromAddress });
    }
    const match = mode === "existing" ? await resolveExistingMember(phone, body.identifier) : null;
    if (match && match.kind !== "found") return res.status(409).json({ error: "Membership contact information could not be confirmed. Please check the phone number or contact the temple office." });
    const email = match?.kind === "found" ? match.email : normalizeMemberEmail(body?.email);
    if (!email) return res.status(400).json({ error: "Enter a valid email address." });
    if (mode === "new") {
      const collision = await db.transaction(async tx => {
        await lockIdentity(tx, phone, email);
        return hasIdentityCollision(tx, phone, email);
      });
      if (collision) return res.status(409).json({ error: identityExistsError, code: "identity-exists" });
    }
    // Narrowest limit first, so a request refused for one address does not count against the site.
    const limits = OTP_GLOBAL_LIMITS[mode];
    const withinLimits =
      await reserveOtpAggregateBudget(otpRateLimitKey("email", email, sessionSecret), OTP_EMAIL_MAX_REQUESTS, OTP_HOURLY_WINDOW_MS) &&
      await reserveOtpAggregateBudget(otpRateLimitKey("global-hourly", mode, sessionSecret), limits.hourly, OTP_HOURLY_WINDOW_MS) &&
      await reserveOtpAggregateBudget(otpRateLimitKey("global-daily", mode, sessionSecret), limits.daily, OTP_DAILY_WINDOW_MS);
    if (!withinLimits) {
      return res.status(429).json({ error: "Please wait before requesting another verification code." });
    }
    const challengeKey = identityChallengeKey(phone, email, mode, sessionSecret);
    const ttlMs = emailVerificationTtlMs();
    const challenge = await db.transaction(async tx => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${challengeKey}))`);
      const now = new Date();
      const [existing] = await tx.select()
        .from(memberAccessChallengesTable)
        .where(eq(memberAccessChallengesTable.phoneHash, challengeKey))
        .for("update")
        .limit(1);
      let resendCount = 1;
      let requestWindowStartedAt = now;
      if (existing) {
        if (now.getTime() - existing.lastSentAt.getTime() < ACCESS_CODE_RESEND_INTERVAL_MS) {
          return { kind: "limited" as const };
        }
        if (now.getTime() - existing.requestWindowStartedAt.getTime() < ACCESS_CODE_RESEND_WINDOW_MS) {
          if (existing.resendCount >= ACCESS_CODE_MAX_RESENDS) return { kind: "limited" as const };
          resendCount = existing.resendCount + 1;
          requestWindowStartedAt = existing.requestWindowStartedAt;
        }
      }
      // Remove the prior proof before starting a resend. Keep the database lock
      // until delivery finishes so an overlapping resend cannot return success
      // while its code has already been replaced.
      if (existing) {
        await tx.delete(memberAccessChallengesTable)
          .where(eq(memberAccessChallengesTable.phoneHash, challengeKey));
      }
      const code = randomInt(0, 1_000_000).toString().padStart(6, "0");
      const sessionToken = randomBytes(32).toString("base64url");
      const sessionHash = hashMemberOtpSession(challengeKey, sessionToken, sessionSecret);
      const codeHash = hashAccessCode(challengeKey, code, sessionSecret);
      const delivery = await sendEmailCode(email, code);
      if (!delivery.ok) {
        // Persist rate-limit state, but an already-expired challenge can never
        // verify. This also guarantees a failed resend cannot revive the prior
        // code or leave the just-failed code usable.
        await tx.insert(memberAccessChallengesTable).values({
          phoneHash: challengeKey,
          sessionHash,
          codeHash,
          expiresAt: now,
          attempts: 0,
          lastSentAt: now,
          requestWindowStartedAt,
          resendCount,
        });
        return { kind: "delivery-failed" as const };
      }
      const sentAt = new Date();
      const expiresAt = new Date(sentAt.getTime() + ttlMs);
      const values = {
        phoneHash: challengeKey,
        sessionHash,
        codeHash,
        expiresAt,
        attempts: 0,
        lastSentAt: sentAt,
        requestWindowStartedAt,
        resendCount,
      };
      await tx.insert(memberAccessChallengesTable).values(values);
      return { kind: "send" as const, sessionToken, expiresAt };
    });
    if (challenge.kind === "limited") {
      return res.status(429).json({ error: "Please wait before requesting another verification code." });
    }
    if (challenge.kind === "delivery-failed") {
      clearMemberOtpSessionCookie(res);
      req.log.error("Member email verification delivery failed");
      return res.status(503).json({ error: "Verification codes cannot be sent right now. Please contact the temple office." });
    }
    setMemberOtpSessionCookie(res, challenge.sessionToken, challenge.expiresAt);
    return res.json({ success: true, maskedEmail: maskMemberEmail(email) });
  } catch {
    req.log.error("Member email verification request failed");
    return res.status(500).json({ error: "The verification code could not be sent because of a problem in our system. Please try again in a few minutes." });
  }
});

router.post("/email-verification/verify", async (req, res) => {
  try {
    if (!isSameOriginRequest(req)) return res.status(403).json({ error: WRONG_ORIGIN });
    clearPublicMemberAccessCookie(res);
    const body = req.body as { phone?: unknown; email?: unknown; code?: unknown; memberType?: unknown; identifier?: unknown };
    const phone = normalizeMemberPhone(body?.phone);
    const mode = body?.memberType;
    if (!phone || (mode !== "existing" && mode !== "new")) {
      return res.status(400).json({ error: "Enter a valid phone number and member type." });
    }
    const match = mode === "existing" ? await resolveExistingMember(phone, body.identifier) : null;
    if (match && match.kind !== "found") return res.status(400).json({ error: "Membership contact information could not be confirmed." });
    const email = match?.kind === "found" ? match.email : normalizeMemberEmail(body?.email);
    if (!email) return res.status(400).json({ error: "Enter a valid email address." });
    const candidate = typeof body.code === "string" ? body.code.trim() : "";
    const sessionSecret = process.env.SESSION_SECRET;
    if (!sessionSecret) return res.status(503).json({ error: "Verification codes cannot be sent right now. Please contact the temple office." });
    const challengeKey = identityChallengeKey(phone, email, mode, sessionSecret);
    const verified = await db.transaction(async tx => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${challengeKey}))`);
      const [challenge] = await tx.select()
        .from(memberAccessChallengesTable)
        .where(eq(memberAccessChallengesTable.phoneHash, challengeKey))
        .for("update")
        .limit(1);
      if (!challenge || challenge.expiresAt.getTime() <= Date.now() ||
          challenge.attempts >= ACCESS_CODE_MAX_ATTEMPTS) return false;
      const expected = Buffer.from(challenge.codeHash, "hex");
      const supplied = Buffer.from(hashAccessCode(challengeKey, candidate, sessionSecret), "hex");
      const matches = /^\d{6}$/.test(candidate) &&
        expected.length === supplied.length && timingSafeEqual(expected, supplied) &&
        matchesMemberOtpSession(req, challengeKey, challenge.sessionHash, sessionSecret);
      if (matches) {
        if (mode === "existing") {
          const [member] = await tx.select({ id: membersTable.id })
            .from(membersTable)
            .where(and(eq(membersTable.id, match!.id), sql`
              REGEXP_REPLACE(COALESCE(${membersTable.phone}, ''), '[^0-9]', '', 'g') = ${phone}
              AND LOWER(TRIM(COALESCE(${membersTable.email}, ''))) = ${email}
            `)).limit(1);
          if (!member) {
            await tx.delete(memberAccessChallengesTable).where(eq(memberAccessChallengesTable.phoneHash, challengeKey));
            return false;
          }
        } else {
          await lockIdentity(tx, phone, email);
          if (await hasIdentityCollision(tx, phone, email)) {
            await tx.delete(memberAccessChallengesTable).where(eq(memberAccessChallengesTable.phoneHash, challengeKey));
            return false;
          }
        }
        await tx.delete(memberAccessChallengesTable)
          .where(eq(memberAccessChallengesTable.phoneHash, challengeKey));
        return true;
      }
      await tx.update(memberAccessChallengesTable)
        .set({ attempts: challenge.attempts + 1 })
        .where(eq(memberAccessChallengesTable.phoneHash, challengeKey));
      return false;
    });
    if (!verified) {
      return res.status(400).json({ error: "The verification code is invalid or expired, or the identity could not be verified. Request a new code." });
    }

    clearMemberOtpSessionCookie(res);
    setPublicMemberAccessCookie(res, phone, email, mode, match?.kind === "found" ? match.id : undefined);
    return res.json({ success: true, memberExists: mode === "existing" });
  } catch {
    req.log.error("Member email verification failed");
    return res.status(500).json({ error: "The code could not be checked because of a problem in our system. Please try again in a few minutes." });
  }
});

// POST /api/admin/members/lookup — find existing member by phone number only
router.post("/lookup", async (req, res) => {
  try {
    if (!isSameOriginRequest(req)) {
      return res.status(403).json({ error: WRONG_ORIGIN });
    }
    const { phone } = req.body as { phone?: string };
    const digitsOnly = normalizeMemberPhone(phone);
    if (!digitsOnly) {
      return res.status(400).json({ error: "A valid 10-digit phone number is required." });
    }
    const officeStaff = await getVerifiedOfficeStaff(req);
    if (!officeStaff && getVerifiedPublicPhone(req) !== digitsOnly) {
      return res.status(403).json({ error: "Verify your email first to see the membership details." });
    }
    const sessionSecret = process.env.SESSION_SECRET;
    if (!sessionSecret) {
      return res.status(500).json({ error: "Members cannot be looked up right now because the website is not fully set up. Please contact the temple office." });
    }

    const identity = officeStaff ? null : getVerifiedPublicIdentity(req);
    const matches = await db
      .select()
      .from(membersTable)
      .where(and(sql`REGEXP_REPLACE(${membersTable.phone}, '[^0-9]', '', 'g') = ${digitsOnly}`,
        identity?.memberId ? eq(membersTable.id, identity.memberId) : sql`TRUE`))
      .limit(2);

    if (matches.length > 1) {
      return res.status(409).json({ error: "More than one member is on file with this phone number. An administrator needs to correct the duplicate member records before you can continue." });
    }
    const member = matches[0];
    if (!member) return res.status(404).json({ error: "No member is on file with this phone number. Check the number, or register as a new member.", code: "member-not-found" });
    if (!officeStaff && !await verifyPublicMemberAccess(req, member.id)) {
      return res.status(403).json({ error: "This phone number is no longer the one on the membership. Verify again with the current number.", code: "verify-again" });
    }

    // Also fetch membership fee status for the current calendar year
    const currentYear = templeYear();
    const [memPayment] = await db
      .select({
        paymentStatus: membershipPaymentsTable.paymentStatus,
        amountPaid:    membershipPaymentsTable.amountPaid,
        amountDue:     membershipPaymentsTable.amountDue,
      })
      .from(membershipPaymentsTable)
      .where(
        and(
          eq(membershipPaymentsTable.memberId, member.id),
          eq(membershipPaymentsTable.membershipYear, currentYear)
        )
      )
      .limit(1);

    res.json({
      id: member.id,
      memberCode: member.memberCode,
      firstName: member.firstName,
      lastName: member.lastName,
      name: member.name,
      email: member.email,
      phone: member.phone,
      employer: member.employer,
      address: member.address,
      membershipYear: member.membershipYear,
      createdAt: member.createdAt,
      validationStatus: member.validationStatus,
      membershipFee: annualFeeForMember(await loadFeeContext(), member.tierId),
      // An admin session or the parent's verified email both let this member be used for registration.
      memberContextToken: createVerifiedMemberContextToken(member.id, sessionSecret),
      memFeeStatus: memPayment?.paymentStatus ?? null,
      memFeePaid:   memPayment ? parseFloat(memPayment.amountPaid) : 0,
      memFeeDue:    memPayment ? parseFloat(memPayment.amountDue)  : 0,
    });
  } catch (err) {
    sendFailure(req, res, err, "The member could not be looked up.");
  }
});

// Email is not unique on the Members screen (families share one); the phone always is.
async function phoneOwner(executor: Pick<typeof db, "select">, phone: string, exceptId = 0) {
  const [owner] = await executor.select({ id: membersTable.id }).from(membersTable)
    .where(sql`REGEXP_REPLACE(COALESCE(${membersTable.phone}, ''), '[^0-9]', '', 'g') = ${phone} AND ${membersTable.id} <> ${exceptId}`)
    .limit(1);
  return owner ?? null;
}

// POST /api/admin/members — create a member from the admin Members screen.
// Parents never create a member on their own: a new member is created together with the
// student in POST /api/admin/students, so an abandoned registration leaves nothing behind.
router.post("/", async (req, res) => {
  try {
    if (!isSameOriginRequest(req)) {
      return res.status(403).json({ error: WRONG_ORIGIN });
    }
    if (!await requireOfficeStaff(req, res)) return;
    const body = (req.body ?? {}) as MemberInput & { isExistingMember?: boolean; policyAgreed?: boolean };
    const { tiers } = await loadFeeContext();
    const { values, errors } = checkMemberInput(body, { existing: null, tiers });
    if (Object.keys(errors).length) {
      return res.status(400).json({ error: Object.values(errors)[0], fields: errors });
    }
    const phone = values.phone!;
    const email = values.email!;
    const member = await db.transaction(async tx => {
      await lockIdentity(tx, phone, email);
      if (await phoneOwner(tx, phone)) {
        throw Object.assign(new Error("identity_collision"), { code: "IDENTITY_COLLISION" });
      }
      return insertMember(tx, {
        ...values,
        ...effectiveStart(values.membershipYear),
        firstName:        values.firstName!,
        lastName:         values.lastName!,
        name:             values.name!,
        email, phone,
        address:          values.address ?? null,
        employer:         values.employer ?? null,
        isExistingMember: body.isExistingMember ?? false,
        policyAgreed:     body.policyAgreed ?? false,
        membershipYear:   values.membershipYear ?? null,
        source:           "admin",
      });
    });
    await writeAudit(req, {
      moduleName: "Member Management", actionType: "Add",
      entityName: member.name ?? `Member #${member.id}`, entityId: member.id, newValue: values,
    });
    res.status(201).json(member);
  } catch (err: unknown) {
    if ((err as { code?: string })?.code === "IDENTITY_COLLISION" || pgErrorInfo(err)?.code === "23505") {
      const taken = await phoneTakenMessage(req.body?.phone);
      return res.status(409).json({ error: taken, fields: { phone: taken } });
    }
    sendFailure(req, res, err, "The member could not be added.");
  }
});

// PUT /api/admin/members/:id — staff edit of any member details (only the fields sent are changed)
router.put("/:id", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: "This member could not be found. Refresh the page and open the member again." });
    if (!isSameOriginRequest(req)) {
      return res.status(403).json({ error: WRONG_ORIGIN });
    }
    if (!await requireOfficeStaff(req, res)) return;
    const body = (req.body ?? {}) as MemberInput & { isExistingMember?: boolean; policyAgreed?: boolean };
    const { tiers } = await loadFeeContext();
    const [current] = await db.select().from(membersTable).where(eq(membersTable.id, id)).limit(1);
    if (!current) return sendGone(res, "member");

    const { values, errors } = checkMemberInput(body, { existing: current, tiers });
    if (Object.keys(errors).length) {
      return res.status(400).json({ error: Object.values(errors)[0], fields: errors });
    }
    if (typeof body.isExistingMember === "boolean") values.isExistingMember = body.isExistingMember;
    if (typeof body.policyAgreed === "boolean") values.policyAgreed = body.policyAgreed;
    if (Object.keys(values).length === 0) return res.json(current);

    const [member] = await db
      .update(membersTable)
      .set(values)
      .where(and(
        eq(membersTable.id, id),
        sql`${membersTable.email} IS NOT DISTINCT FROM ${current.email}`,
        sql`${membersTable.phone} IS NOT DISTINCT FROM ${current.phone}`,
      ))
      .returning();
    if (!member) return res.status(409).json({ error: "Someone else changed this member while you were editing. Refresh the page and make your changes again." });

    const changed = Object.keys(values).filter(key => String(values[key as keyof typeof values] ?? "") !== String(current[key as keyof typeof current] ?? ""));
    if (changed.length) {
      const pick = (row: object) => Object.fromEntries(changed.map(key => [key, (row as Record<string, unknown>)[key] ?? null]));
      await writeAudit(req, {
        moduleName: "Member Management", actionType: "Edit",
        entityName: member.name ?? `Member #${id}`, entityId: id, previousValue: pick(current), newValue: pick(member),
      });
    }
    res.json(member);
  } catch (err: unknown) {
    if (pgErrorInfo(err)?.code === "23505") {
      const taken = await phoneTakenMessage(req.body?.phone);
      return res.status(409).json({ error: taken, fields: { phone: taken } });
    }
    sendFailure(req, res, err, "The member's details could not be saved.");
  }
});

// PATCH /api/admin/members/:id/validate — mark member identity as verified
router.patch("/:id/validate", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: "This member could not be found. Refresh the page and open the member again." });

    if (!isSameOriginRequest(req)) {
      return res.status(403).json({ error: WRONG_ORIGIN });
    }
    if (!await requireOfficeStaff(req, res)) return;

    const {
      idCardTypeSeen,
      idCardNumberLast4,
      idCardIssuingAuthority,
      validationNotes,
    } = req.body as {
      idCardTypeSeen?: string;
      idCardNumberLast4?: string;
      idCardIssuingAuthority?: string;
      validationNotes?: string;
    };

    if (!idCardTypeSeen?.trim()) {
      return res.status(400).json({ error: "Choose the type of ID card you checked." });
    }

    const adminName = staffOf(req)?.name ?? "Admin";

    const [prev] = await db
      .select({ validationStatus: membersTable.validationStatus })
      .from(membersTable)
      .where(eq(membersTable.id, id))
      .limit(1);

    if (!prev) return sendGone(res, "member");

    const [member] = await db
      .update(membersTable)
      .set({
        validationStatus:       "Validated",
        validationDate:         sql`NOW()`,
        validatedByAdminName:   adminName,
        idCardTypeSeen:         idCardTypeSeen.trim(),
        idCardNumberLast4:      idCardNumberLast4?.trim() || null,
        idCardIssuingAuthority: idCardIssuingAuthority?.trim() || null,
        validationNotes:        validationNotes?.trim() || null,
      })
      .where(eq(membersTable.id, id))
      .returning();

    await writeAudit(req, {
      moduleName:    "Member Management",
      actionType:    "Edit",
      entityName:    member.name ?? `Member #${id}`,
      entityId:      id,
      previousValue: { validationStatus: prev.validationStatus },
      newValue: {
        validationStatus: "Validated",
        idCardTypeSeen:   idCardTypeSeen.trim(),
        verifiedBy:       adminName,
      },
    });

    res.json(member);
  } catch (err) {
    sendFailure(req, res, err, "The member could not be marked as verified.");
  }
});

// PATCH /api/admin/members/:id/renew — start a current-calendar-year term and ensure its payment record
router.patch("/:id/renew", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: "This member could not be found. Refresh the page and open the member again." });
    if (!await authorizeMemberMutation(req, res, id)) return;

    const {
      amountDue,
      amountPaid,
      paymentStatus,
      paymentMethod,
      receiptId,
      paymentDate,
      notes,
    } = req.body as {
      amountDue?:     number;
      amountPaid?:    number;
      paymentStatus?: "Paid" | "Pending" | "Overdue";
      paymentMethod?: string;
      receiptId?:     string;
      paymentDate?:   string;
      notes?:         string;
    };
    const officeStaff = await getVerifiedOfficeStaff(req);
    if (!officeStaff &&
        [amountPaid, amountDue, paymentStatus, paymentMethod, receiptId, notes, paymentDate]
          .some(value => value !== undefined)) {
      return res.status(403).json({ error: "Only an administrator can update membership payment details." });
    }

    const curYear = templeYear();

    const [current] = await db.select({ tierId: membersTable.tierId, membershipYear: membersTable.membershipYear })
      .from(membersTable).where(eq(membersTable.id, id)).limit(1);
    if (!current) return sendGone(res, "member");
    if (current.membershipYear === LIFETIME_YEAR) {
      return res.status(400).json({ error: "A permanent membership never expires, so it does not need renewing." });
    }
    // The fee comes from the member's membership type in Settings.
    const configuredDue = annualFeeForMember(await loadFeeContext(), current.tierId);
    if (configuredDue === null && amountDue === undefined) {
      return res.status(503).json({ error: "The annual membership fee has not been set. An administrator can set it under Settings, Payments." });
    }
    const defaultDue = configuredDue ?? 0;

    const [member] = await db
      .update(membersTable)
      .set({
        // The year paid through makes the membership active; the date the member joined stays.
        createdAt: sql`COALESCE(${membersTable.createdAt}, NOW() AT TIME ZONE 'UTC')`,
        membershipYear: sql`GREATEST(COALESCE(${membersTable.membershipYear}, 0), ${curYear}::int)`,
      })
      .where(eq(membersTable.id, id))
      .returning();

    if (!member) return sendGone(res, "member");

    const hasPaymentData = [amountPaid, amountDue, paymentStatus, paymentMethod, receiptId, notes, paymentDate]
      .some(v => v !== undefined);

    if (hasPaymentData) {
      // Full upsert when payment details are provided
      await db
        .insert(membershipPaymentsTable)
        .values({
          memberId:       id,
          membershipYear: curYear,
          amountDue:      String(amountDue ?? defaultDue),
          amountPaid:     String(amountPaid ?? 0),
          paymentStatus:  paymentStatus ?? "Pending",
          paymentMethod:  paymentMethod ?? null,
          receiptId:      receiptId ?? null,
          paymentDate:    paymentDate ?? null,
          notes:          notes ?? null,
        })
        .onConflictDoUpdate({
          target: [membershipPaymentsTable.memberId, membershipPaymentsTable.membershipYear],
          set: {
            amountDue:     String(amountDue ?? defaultDue),
            amountPaid:    String(amountPaid ?? 0),
            paymentStatus: paymentStatus ?? "Pending",
            paymentMethod: paymentMethod ?? null,
            receiptId:     receiptId ?? null,
            paymentDate:   paymentDate ?? null,
            notes:         notes ?? null,
            ...(paymentStatus === "Paid" ? { pendingReason: null } : {}),
          },
        });
      if (paymentStatus === "Paid") await extendMembershipThrough(db, id, curYear);
    } else {
      // No payment details — ensure a default Pending record exists for this year
      // (ON CONFLICT DO NOTHING preserves an existing Paid record unchanged)
      await db
        .insert(membershipPaymentsTable)
        .values({
          memberId:       id,
          membershipYear: curYear,
          amountDue:      String(defaultDue),
          amountPaid:     "0.00",
          paymentStatus:  "Pending",
          paymentMethod:  null,
          receiptId:      null,
          paymentDate:    null,
          notes:          "Created on membership renewal",
        })
        .onConflictDoNothing();
    }

    res.json(member);
  } catch (err) {
    sendFailure(req, res, err, "The membership could not be renewed.");
  }
});

// GET /api/admin/members/:id/membership-payment — fetch current-year payment record
router.get("/:id/membership-payment", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: "This member could not be found. Refresh the page and open the member again." });
    if (!await getVerifiedOfficeStaff(req) && !await verifyPublicMemberAccess(req, id)) {
      return res.status(403).json({ error: "Your email verification has ended. Verify your email again to see these details.", code: "verify-again" });
    }

    const curYear = templeYear();
    const [payment] = await db
      .select()
      .from(membershipPaymentsTable)
      .where(and(eq(membershipPaymentsTable.memberId, id), eq(membershipPaymentsTable.membershipYear, curYear)))
      .limit(1);

    res.json(payment ?? null);
  } catch (err) {
    sendFailure(req, res, err, "The membership payment could not be loaded.");
  }
});

// POST /api/admin/members/:id/membership-payment — upsert payment record for given year
router.post("/:id/membership-payment", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: "This member could not be found. Refresh the page and open the member again." });
    if (!isSameOriginRequest(req)) return res.status(403).json({ error: WRONG_ORIGIN });
    if (!await requireOfficeStaff(req, res)) return;

    const {
      membershipYear,
      amountDue,
      amountPaid,
      paymentStatus,
      paymentMethod,
      receiptId,
      paymentDate,
      notes,
      cashAmount,
      checkAmount,
      creditAmount,
    } = req.body as {
      cashAmount?:    number | null;
      checkAmount?:   number | null;
      creditAmount?:  number | null;
      membershipYear?: number;
      amountDue?:     number;
      amountPaid?:    number;
      paymentStatus?: "Paid" | "Pending" | "Overdue";
      paymentMethod?: string | null;
      receiptId?:     string | null;
      paymentDate?:   string | null;
      notes?:         string | null;
    };

    const year = membershipYear ?? templeYear();
    // Amounts by method, as on the membership form. When given they must add up to the amount paid.
    const split = [cashAmount, checkAmount, creditAmount];
    if (split.some(amount => amount != null && (!Number.isFinite(amount) || amount < 0))) {
      return res.status(400).json({ error: "Cash, check and credit amounts must be zero or more." });
    }
    const splitGiven = split.some(amount => amount != null && amount > 0);
    if (splitGiven && Math.round(split.reduce<number>((sum, amount) => sum + (amount ?? 0), 0) * 100) !== Math.round((amountPaid ?? 0) * 100)) {
      return res.status(400).json({ error: "Cash, check and credit amounts must add up to the amount paid." });
    }
    const splitValues = {
      cashAmount:   splitGiven && cashAmount   ? cashAmount.toFixed(2)   : null,
      checkAmount:  splitGiven && checkAmount  ? checkAmount.toFixed(2)  : null,
      creditAmount: splitGiven && creditAmount ? creditAmount.toFixed(2) : null,
    };
    const [owner] = await db.select({ tierId: membersTable.tierId, pledgeAmount: membersTable.pledgeAmount })
      .from(membersTable).where(eq(membersTable.id, id)).limit(1);
    if (!owner) return sendGone(res, "member");
    const due = amountDue ?? suggestedFeeForMember(await loadFeeContext(), owner);
    if (due === null) return res.status(400).json({ error: "Enter the amount due: no fee is set for this membership type in Settings." });
    const adminName = staffOf(req)?.name ?? "Admin";

    const [payment] = await db
      .insert(membershipPaymentsTable)
      .values({
        memberId:           id,
        membershipYear:     year,
        amountDue:          String(due),
        amountPaid:         String(amountPaid ?? 0),
        paymentStatus:      paymentStatus ?? "Pending",
        paymentMethod:      paymentMethod ?? null,
        receiptId:          receiptId ?? null,
        paymentDate:        paymentDate ?? null,
        notes:              notes ?? null,
        ...splitValues,
        updatedByAdminName: adminName,
        updatedAt:          new Date(),
      })
      .onConflictDoUpdate({
        target: [membershipPaymentsTable.memberId, membershipPaymentsTable.membershipYear],
        set: {
          amountDue:          String(due),
          amountPaid:         String(amountPaid ?? 0),
          paymentStatus:      paymentStatus ?? "Pending",
          paymentMethod:      paymentMethod ?? null,
          receiptId:          receiptId ?? null,
          paymentDate:        paymentDate ?? null,
          notes:              notes ?? null,
          ...splitValues,
          updatedByAdminName: adminName,
          updatedAt:          new Date(),
          ...(paymentStatus === "Paid" ? { pendingReason: null } : {}),
        },
      })
      .returning();
    // Paying a year (including next year, in advance) extends membership through its December 31.
    if (paymentStatus === "Paid") await extendMembershipThrough(db, id, year);

    await writeAudit(req, {
      moduleName: "Member Management",
      actionType: "Edit",
      entityName: `Member #${id}`,
      entityId:   id,
      previousValue: null,
      newValue: { membershipYear: year, paymentStatus, amountPaid },
    });

    res.json(payment);
  } catch (err) {
    sendFailure(req, res, err, "The membership payment could not be saved.");
  }
});

// PATCH /api/admin/members/:id — partial update (policyAgreed, membershipYear, address)
router.patch("/:id", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: "This member could not be found. Refresh the page and open the member again." });
    if (!await authorizeMemberMutation(req, res, id)) return;
    const { policyAgreed, membershipYear, address } = req.body as { policyAgreed?: boolean; membershipYear?: number; address?: string };
    const officeStaff = await getVerifiedOfficeStaff(req);
    if (!officeStaff && (membershipYear !== undefined || (policyAgreed !== undefined && policyAgreed !== true))) {
      return res.status(403).json({ error: "Only an administrator can change the membership year or revoke policy agreement." });
    }
    const identity = officeStaff ? null : getVerifiedPublicIdentity(req);
    if (!officeStaff && !identity) {
      return res.status(403).json({ error: "Your email verification has ended. Verify your email again to change these details.", code: "verify-again" });
    }

    const updateData: Record<string, unknown> = {};
    if (policyAgreed  !== undefined) updateData.policyAgreed  = policyAgreed;
    if (membershipYear !== undefined) updateData.membershipYear = membershipYear;
    if (address !== undefined) {
      if (!isCompleteAddress(address)) return res.status(400).json({ error: "A complete address with street, city, 2-letter state and ZIP is required." });
      Object.assign(updateData, addressColumns(address), { address: address.trim() });
    }
    if (Object.keys(updateData).length === 0) {
      return res.status(400).json({ error: "Nothing was changed. Edit at least one detail before saving." });
    }

    const [member] = await db
      .update(membersTable)
      .set(updateData)
      .where(and(
        eq(membersTable.id, id),
        officeStaff ? sql`TRUE` : sql`
          REGEXP_REPLACE(COALESCE(${membersTable.phone}, ''), '[^0-9]', '', 'g') = ${identity!.phone}
          AND LOWER(TRIM(COALESCE(${membersTable.email}, ''))) = ${identity!.email}
        `,
      ))
      .returning();

    if (!member) return res.status(409).json({ error: "The membership details changed while you were working. Refresh the page and verify your email again." });
    res.json(member);
  } catch (err) {
    sendFailure(req, res, err, "The member's details could not be saved.");
  }
});

// GET /api/admin/members/:id/students — fetch all students linked to a member
router.get("/:id/students", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: "This member could not be found. Refresh the page and open the member again." });
    const officeStaff = await getVerifiedOfficeStaff(req);
    if (!officeStaff && !await verifyPublicMemberAccess(req, id)) {
      return res.status(403).json({ error: "Your email verification has ended. Verify your email again to see your students.", code: "verify-again" });
    }

    const students = await db
      .select({
        id:              studentsTable.id,
        studentCode:     studentsTable.studentCode,
        name:            studentsTable.name,
        dob:             studentsTable.dob,
        grade:           studentsTable.grade,
        curriculumYear:  studentsTable.curriculumYear,
        motherName:      studentsTable.motherName,
        motherPhone:     studentsTable.motherPhone,
        motherEmail:     studentsTable.motherEmail,
        motherEmployer:  studentsTable.motherEmployer,
        fatherName:      studentsTable.fatherName,
        fatherPhone:     studentsTable.fatherPhone,
        fatherEmail:     studentsTable.fatherEmail,
        fatherEmployer:  studentsTable.fatherEmployer,
        address:         studentsTable.address,
        volunteerParent: studentsTable.volunteerParent,
        volunteerArea:   studentsTable.volunteerArea,
        primaryMemberRole: studentsTable.primaryMemberRole,
      })
      .from(studentsTable)
      .where(eq(studentsTable.memberId, id))
      .orderBy(asc(studentsTable.studentCode));

    res.json(students);
  } catch (err) {
    sendFailure(req, res, err, "This member's students could not be loaded.");
  }
});

export default router;
