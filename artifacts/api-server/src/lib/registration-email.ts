/**
 * The confirmation emailed to the member after a student is registered (from the website or by
 * staff): what was registered, the fees due, and what to do next. It is sent after the registration
 * is saved and never affects it: a failed email is only logged.
 */
import { asc, eq, inArray } from "drizzle-orm";
import { db } from "@workspace/db";
import {
  courseLevelsTable, coursesTable, enrollmentsTable, membersTable, portalSettingsTable,
  studentRegistrationsTable, studentsTable,
} from "@workspace/db/schema";
import { sendEmail } from "./email";
import { logger } from "./logger";
import type { RegistrationBalance } from "./registration-balance";
import { buildRegistrationEmail } from "./registration-email-content";
import { SITE_CONTENT_DEFAULTS } from "./site-content";

/** Sends the confirmation for a saved registration. Never throws. */
export async function sendRegistrationConfirmation(
  registrationId: number,
  balance: RegistrationBalance | null,
  isNewMember: boolean,
): Promise<void> {
  try {
    const [saved] = await db.select({
      curriculumYear: studentRegistrationsTable.curriculumYear,
      studentName: studentsTable.name,
      studentCode: studentsTable.studentCode,
      memberName: membersTable.name,
      memberCode: membersTable.memberCode,
      memberEmail: membersTable.email,
    }).from(studentRegistrationsTable)
      .innerJoin(studentsTable, eq(studentsTable.id, studentRegistrationsTable.studentId))
      .innerJoin(membersTable, eq(membersTable.id, studentsTable.memberId))
      .where(eq(studentRegistrationsTable.id, registrationId));
    if (!saved?.memberEmail) {
      logger.warn({ registrationId }, "Registration confirmation not sent: the member has no email address");
      return;
    }
    const courses = await db.select({
      name: coursesTable.name, level: courseLevelsTable.className, schedule: coursesTable.schedule,
    }).from(enrollmentsTable)
      .innerJoin(courseLevelsTable, eq(courseLevelsTable.id, enrollmentsTable.courseLevelId))
      .innerJoin(coursesTable, eq(coursesTable.id, courseLevelsTable.courseId))
      .where(eq(enrollmentsTable.registrationId, registrationId))
      .orderBy(asc(coursesTable.name));
    const settings = await db.select({ key: portalSettingsTable.key, value: portalSettingsTable.value })
      .from(portalSettingsTable)
      .where(inArray(portalSettingsTable.key, ["session_start_date", "contact_email", "contact_phone"]));
    const setting = (key: string) => settings.find(item => item.key === key)?.value.trim() || SITE_CONTENT_DEFAULTS[key] || "";
    const sessionStartDate = setting("session_start_date");

    const message = buildRegistrationEmail({
      memberName: saved.memberName,
      memberCode: saved.memberCode,
      isNewMember,
      studentName: saved.studentName,
      studentCode: saved.studentCode,
      curriculumYear: saved.curriculumYear,
      sessionStartDate: /^\d{4}-\d{2}-\d{2}$/.test(sessionStartDate) ? sessionStartDate : "",
      courses: courses.map(course => ({
        name: course.name, level: course.level, timing: course.schedule?.trim() || "timing to be announced",
      })),
      balance,
      contactEmail: setting("contact_email"),
      contactPhone: setting("contact_phone"),
    });
    const result = await sendEmail({ to: saved.memberEmail, ...message });
    if (!result.ok) logger.error({ registrationId, error: result.error }, "Registration confirmation email failed");
  } catch (err) {
    logger.error({ err, registrationId }, "Registration confirmation email failed");
  }
}
