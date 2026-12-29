/**
 * The signed-in staff member for a request, taken only from signed HttpOnly cookies and checked
 * against the database every time, so a deactivated account loses access at once.
 *
 *   admin_session   admins, coordinators and operations managers (see admin-session.ts)
 *   portal_session  teachers and assistants (this file), issued by /api/auth/pin-login/verify
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { Request, Response } from "express";
import { eq, or, sql } from "drizzle-orm";
import { db } from "@workspace/db";
import {
  adminUsersTable,
  courseLevelsTable,
  courseSectionsTable,
  portalUsersTable,
  sectionAssignmentsTable,
  teacherAssignmentsTable,
  teachersTable,
} from "@workspace/db/schema";
import type { StaffRole } from "./admin-access";
import { readAdminSession, SESSION_SECONDS } from "./admin-session";

const COOKIE_NAME = "portal_session";

export interface Staff {
  kind: "admin" | "portal";   // which table `id` belongs to
  id: number;
  name: string;
  email: string | null;
  phone: string | null;       // digits only
  role: StaffRole;
  isAdmin: boolean;           // admin or super admin: not limited to assigned courses
  teacherId: number | null;
  assignedCourseId: number | null;
}

function signature(payload: string, secret: string): string {
  return createHmac("sha256", secret).update("gurukul-portal-session-v1\0").update(payload).digest("base64url");
}

const cookieSuffix = () => (process.env.NODE_ENV === "production" ? "; Secure" : "");

export function setPortalSessionCookie(res: Response, userId: number): Date {
  const secret = process.env.SESSION_SECRET;
  if (!secret) throw new Error("SESSION_SECRET is not configured");
  const expiresAt = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  const payload = Buffer.from(JSON.stringify({ userId, expiresAt })).toString("base64url");
  res.append("Set-Cookie", `${COOKIE_NAME}=${payload}.${signature(payload, secret)}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=${SESSION_SECONDS}${cookieSuffix()}`);
  return new Date(expiresAt * 1000);
}

export function clearPortalSessionCookie(res: Response): void {
  res.append("Set-Cookie", `${COOKIE_NAME}=; Path=/api; HttpOnly; SameSite=Strict; Max-Age=0${cookieSuffix()}`);
}

function readPortalSession(req: Request): number | null {
  const secret = process.env.SESSION_SECRET;
  const token = req.headers.cookie?.split(";").map(v => v.trim())
    .find(v => v.startsWith(`${COOKIE_NAME}=`))?.slice(COOKIE_NAME.length + 1);
  if (!secret || !token) return null;
  const [payload, supplied, extra] = token.split(".");
  if (!payload || !supplied || extra !== undefined) return null;
  const expectedBuffer = Buffer.from(signature(payload, secret));
  const suppliedBuffer = Buffer.from(supplied);
  if (expectedBuffer.length !== suppliedBuffer.length || !timingSafeEqual(expectedBuffer, suppliedBuffer)) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { userId?: unknown; expiresAt?: unknown };
    return Number.isSafeInteger(claims.userId) && typeof claims.expiresAt === "number" &&
      claims.expiresAt > Math.floor(Date.now() / 1000) ? claims.userId as number : null;
  } catch {
    return null;
  }
}

const digits = (value: string | null | undefined) => (value ?? "").replace(/\D/g, "");

/** The teacher record with this phone number, however the number is written. */
export async function teacherByPhone(phone: string): Promise<{ id: number; email: string | null } | null> {
  if (!digits(phone)) return null;
  const [teacher] = await db.select({ id: teachersTable.id, email: teachersTable.email }).from(teachersTable)
    .where(sql`regexp_replace(${teachersTable.phone}, '[^0-9]', '', 'g') = ${digits(phone)}`)
    .orderBy(teachersTable.id).limit(1);
  return teacher ?? null;
}

/** Reads the session cookies and loads the account. Returns null when nobody is signed in. */
export async function loadStaff(req: Request): Promise<Staff | null> {
  const adminId = readAdminSession(req);
  if (adminId !== null) {
    const [admin] = await db.select().from(adminUsersTable).where(eq(adminUsersTable.id, adminId)).limit(1);
    if (admin && admin.status === "active") {
      const role = admin.role as StaffRole;
      return {
        kind: "admin", id: admin.id, name: admin.name, email: admin.email?.trim().toLowerCase() || null,
        phone: digits(admin.phone) || null, role, isAdmin: role === "admin" || role === "super_admin",
        teacherId: admin.linkedTeacherId ?? null,
        assignedCourseId: role === "course_coordinator" ? admin.assignedCourseId ?? null : null,
      };
    }
  }
  const userId = readPortalSession(req);
  if (userId === null) return null;
  const [user] = await db.select().from(portalUsersTable).where(eq(portalUsersTable.id, userId)).limit(1);
  if (!user || user.status !== "active") return null;
  const teacher = await teacherByPhone(user.phone);
  return {
    kind: "portal", id: user.id, name: user.name, email: teacher?.email?.trim().toLowerCase() || null,
    phone: digits(user.phone) || null, role: user.role, isAdmin: false,
    teacherId: teacher?.id ?? null, assignedCourseId: null,
  };
}

// Set by the /api/admin gate, so handlers can read the caller without another lookup.
const staffByRequest = new WeakMap<Request, Staff>();
export function rememberStaff(req: Request, staff: Staff): void { staffByRequest.set(req, staff); }
export function staffOf(req: Request): Staff | null { return staffByRequest.get(req) ?? null; }

/** Label stored with records a staff member creates: their email, else phone. */
export function staffKey(staff: Staff): string { return staff.email ?? staff.phone ?? `${staff.kind}-${staff.id}`; }

/**
 * The course levels a staff member works with: null means every level (admins). Teachers and
 * assistants get the levels and sections they are assigned to; coordinators also get every level
 * of their own course. No assignment means no levels, never all of them.
 */
export async function levelScope(staff: Staff): Promise<Set<number> | null> {
  if (staff.isAdmin) return null;
  const { teacherId, assignedCourseId } = staff;
  const inScope = [];
  if (assignedCourseId !== null) inScope.push(eq(courseLevelsTable.courseId, assignedCourseId));
  if (teacherId !== null) {
    inScope.push(
      sql`EXISTS (SELECT 1 FROM ${teacherAssignmentsTable} ta WHERE ta.teacher_id = ${teacherId}
        AND ta.course_id = ${courseLevelsTable.courseId}
        AND ${courseLevelsTable.levelNumber} BETWEEN ta.level_from AND ta.level_to)`,
      sql`EXISTS (SELECT 1 FROM ${sectionAssignmentsTable} sa JOIN ${courseSectionsTable} cs ON cs.id = sa.section_id
        WHERE sa.teacher_id = ${teacherId} AND cs.course_level_id = ${courseLevelsTable.id})`,
    );
  }
  if (!inScope.length) return new Set();
  const rows = await db.select({ id: courseLevelsTable.id }).from(courseLevelsTable).where(or(...inScope));
  return new Set(rows.map(row => row.id));
}
