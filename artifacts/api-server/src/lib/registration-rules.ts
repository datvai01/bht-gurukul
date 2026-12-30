/** Checks shared by student registration and by staff changes to a registration. */
import { db } from "@workspace/db";
import {
  coursesTable, courseLevelsTable, courseSectionsTable, enrollmentsTable, paymentsTable, studentRegistrationsTable,
} from "@workspace/db/schema";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { GRADES } from "./bulk-workbook";
import { isValidMemberEmail, normalizeMemberPhone } from "./member-phone";
import type { PrimaryMemberRole, PrimaryParentFields } from "./member-context";

type Executor = Pick<typeof db, "select" | "update" | "delete">;

const MAX_NAME_LENGTH = 80;

/** Trimmed, single-spaced text; "" for anything that is not text. */
export function cleanText(value: unknown): string {
  return typeof value === "string" ? value.normalize("NFC").trim().replace(/\s+/g, " ") : "";
}

/** Letters (any language), spaces, hyphens, apostrophes and periods, as on the registration form. */
export function isPersonName(value: string): boolean {
  return value.length <= MAX_NAME_LENGTH && /\p{L}/u.test(value) && /^[\p{L}\p{M}\s\-'’.]+$/u.test(value);
}

export function isGrade(value: unknown): value is string {
  return typeof value === "string" && GRADES.includes(value);
}

const NAME_RULE = "can contain letters, spaces, hyphens, apostrophes and periods only (at most 80 characters).";
export const nameError = (label: string) => `${label} ${NAME_RULE}`;

/**
 * The parent who is not the member is optional, but what is entered must be valid. Only entered
 * values are returned, so a blank box never erases details already on a returning student's record.
 */
export function otherParentContacts(
  role: PrimaryMemberRole,
  body: Record<string, unknown>,
): { ok: true; fields: PrimaryParentFields } | { ok: false; error: string } {
  const other = role === "mother" ? "father" : "mother";
  const label = other === "mother" ? "Mother" : "Father";
  const fields: PrimaryParentFields = {};
  const name = cleanText(body[`${other}Name`]);
  if (name) {
    if (!isPersonName(name)) return { ok: false, error: nameError(`${label}'s name`) };
    fields[`${other}Name`] = name;
  }
  const phone = cleanText(body[`${other}Phone`]);
  if (phone) {
    const digits = normalizeMemberPhone(phone);
    if (!digits) return { ok: false, error: `${label}'s phone number is not valid.` };
    fields[`${other}Phone`] = digits;
  }
  const email = cleanText(body[`${other}Email`]);
  if (email) {
    if (!isValidMemberEmail(email)) return { ok: false, error: `${label}'s email address is not valid.` };
    fields[`${other}Email`] = email.toLowerCase();
  }
  const employer = cleanText(body[`${other}Employer`]);
  if (employer) fields[`${other}Employer`] = employer.slice(0, 200);
  return { ok: true, fields };
}

/** A level with sections holds the total of its active sections; otherwise its own class size. */
export function classSize(levelCapacity: number, sections: { capacity: number; status?: string | null }[]): number {
  const active = sections.filter(section => (section.status ?? "Active") === "Active");
  return active.length ? active.reduce((sum, section) => sum + section.capacity, 0) : levelCapacity;
}

export type ClassPlaces = { levelId: number; label: string; size: number; taken: number };

/** Class size and places taken in one curriculum year (given in each way the year may be written). */
export async function classPlaces(executor: Pick<typeof db, "select">, levelIds: number[], yearAliases: string[]): Promise<ClassPlaces[]> {
  if (!levelIds.length) return [];
  const levels = await executor.select({
    id: courseLevelsTable.id, className: courseLevelsTable.className, capacity: courseLevelsTable.capacity, course: coursesTable.name,
  }).from(courseLevelsTable).innerJoin(coursesTable, eq(coursesTable.id, courseLevelsTable.courseId))
    .where(inArray(courseLevelsTable.id, levelIds));
  const sections = await executor.select({
    levelId: courseSectionsTable.courseLevelId, capacity: courseSectionsTable.capacity, status: courseSectionsTable.status,
  }).from(courseSectionsTable).where(inArray(courseSectionsTable.courseLevelId, levelIds));
  const counts = yearAliases.length ? await executor.select({
    levelId: enrollmentsTable.courseLevelId, taken: sql<number>`count(*)::int`,
  }).from(enrollmentsTable)
    .innerJoin(studentRegistrationsTable, eq(studentRegistrationsTable.id, enrollmentsTable.registrationId))
    .where(and(
      inArray(enrollmentsTable.courseLevelId, levelIds),
      eq(enrollmentsTable.status, "Enrolled"),
      inArray(studentRegistrationsTable.curriculumYear, yearAliases),
    )).groupBy(enrollmentsTable.courseLevelId) : [];
  return levels.map(level => ({
    levelId: level.id,
    label: `${level.course} ${level.className}`,
    size: classSize(level.capacity, sections.filter(section => section.levelId === level.id)),
    taken: counts.find(row => row.levelId === level.id)?.taken ?? 0,
  }));
}

/**
 * Message when one of these levels has no place left, or null. The levels stay locked until the
 * transaction ends, so two families cannot both take the last place.
 */
export async function fullClassMessage(tx: Pick<typeof db, "select">, levelIds: number[], yearAliases: string[]): Promise<string | null> {
  if (!levelIds.length) return null;
  await tx.select({ id: courseLevelsTable.id }).from(courseLevelsTable)
    .where(inArray(courseLevelsTable.id, levelIds)).orderBy(asc(courseLevelsTable.id)).for("update");
  const full = (await classPlaces(tx, levelIds, yearAliases)).find(level => level.taken >= level.size);
  return full
    ? `${full.label} is full (${full.taken} of ${full.size} places taken). Choose another level or course, or contact the Gurukul Administration.`
    : null;
}

/**
 * Moving a student to another level of the same course keeps the course payment: it goes to the new
 * level's enrollment. That enrollment may have its own payment from an earlier stay in the level: an
 * unpaid one is replaced, and one with money on it is kept and used instead.
 */
export async function moveCoursePayment(tx: Executor, fromEnrollmentId: number, toEnrollmentId: number): Promise<boolean> {
  const rows = await tx.select({
    id: paymentsTable.id, enrollmentId: paymentsTable.enrollmentId,
    amountPaid: paymentsTable.amountPaid, status: paymentsTable.paymentStatus,
  }).from(paymentsTable)
    .where(inArray(paymentsTable.enrollmentId, [fromEnrollmentId, toEnrollmentId])).for("update");
  const payment = rows.find(row => row.enrollmentId === fromEnrollmentId);
  const replaced = rows.find(row => row.enrollmentId === toEnrollmentId);
  if (!payment || (replaced && (replaced.status === "Paid" || Number(replaced.amountPaid) > 0))) return Boolean(replaced);
  if (replaced) await tx.delete(paymentsTable).where(eq(paymentsTable.id, replaced.id)); // one payment per enrollment
  await tx.update(paymentsTable).set({ enrollmentId: toEnrollmentId }).where(eq(paymentsTable.id, payment.id));
  return true;
}
