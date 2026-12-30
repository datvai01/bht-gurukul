import { Router, type IRouter, type Request, type Response } from "express";
import { db } from "@workspace/db";
import {
  studentsTable,
  studentRegistrationsTable,
  enrollmentsTable,
  courseLevelsTable,
  coursesTable,
  courseSectionsTable,
  paymentsTable,
  studentFeesTable,
  membersTable,
  membershipPaymentsTable,
  portalSettingsTable,
  auditLogsTable,
  adminTasksTable,
} from "@workspace/db/schema";
import { eq, asc, desc, and, sql, inArray, isNull, count } from "drizzle-orm";
import { writeAudit } from "../../lib/audit";
import { isCompleteAddress } from "../../lib/address";
import { membershipStatus, templeDate, templeYear } from "../../lib/membership";
import {
  BAG_SUPPLIES_FEE,
  TEMPLE_DESK_VALIDATION_PAYMENT,
  configuredFee,
  isValidatedMember,
  markTempleDeskPending,
  registrationBalance,
} from "../../lib/registration-balance";
import { MAX_ADMIN_TASKS } from "./admin-tasks";
import { sendRegistrationConfirmation } from "../../lib/registration-email";
import { allocateStudentCode } from "../../lib/student-code";
import { pgErrorInfo } from "../../lib/pg-error";
import {
  resolvePrimaryParentContacts,
  verifyVerifiedMemberContextToken,
  type PrimaryMemberRole,
} from "../../lib/member-context";
import { getVerifiedAdmin, getVerifiedOfficeStaff, isSameOriginRequest, type VerifiedOfficeStaff } from "../../lib/admin-session";
import {
  getVerifiedPublicIdentity,
  setPublicMemberAccessCookie,
  verifyPublicMemberAccess,
} from "../../lib/public-member-access";
import {
  genericIdentityError,
  hasIdentityCollision,
  identityExistsError,
  insertMember,
  lockIdentity,
  type NewMemberValues,
} from "../../lib/member-identity";
import { isValidMemberNamePart } from "../../lib/member-name";
import { annualFeeForMember, LIFETIME_YEAR, loadFeeContext } from "../../lib/membership-fees";
import { isValidMemberEmail, normalizeMemberPhone } from "../../lib/member-phone";
import {
  classPlaces, cleanText, fullClassMessage, isGrade, isPersonName, moveCoursePayment, nameError, otherParentContacts,
} from "../../lib/registration-rules";
import { ADMIN_SIGN_IN, WRONG_ORIGIN, sendFailure, sendGone } from "../../lib/failure";

const router: IRouter = Router();
// Students must be at least 6 on the administrator-configured Session Start Date.
const MIN_STUDENT_AGE = 6;
const MAX_STUDENT_AGE = 22;
const highestStudentNumber = sql<number>`COALESCE(MAX(CASE WHEN ${studentsTable.studentCode} ~ '^GK-[0-9]+$' THEN substring(${studentsTable.studentCode} FROM '^GK-([0-9]+)$')::int END), 0)`;

function parseDateOfBirth(value: unknown): Date | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day
    && value <= templeDate()
    ? date
    : null;
}

function getAgeOnDate(dateOfBirth: Date, today = templeDate()): number {
  const [todayYear, todayMonth, todayDay] = today.split("-").map(Number);
  let age = todayYear - dateOfBirth.getUTCFullYear();
  if (
    todayMonth - 1 < dateOfBirth.getUTCMonth()
    || (todayMonth - 1 === dateOfBirth.getUTCMonth() && todayDay < dateOfBirth.getUTCDate())
  ) {
    age -= 1;
  }
  return age;
}

function getMinimumCourseAge(ageGroup: string | null | undefined): number {
  if (!ageGroup) return 5;

  // Course Management publishes values such as "5+ years", "7+ years
  // (recommended)", and "Ages 5–18". Unknown labels retain the baseline age.
  const plusAge = ageGroup.match(/^\s*(?:ages?\s*)?(\d{1,2})\s*\+/i);
  if (plusAge) return Number(plusAge[1]);

  const rangeAge = ageGroup.match(/^\s*ages?\s*(\d{1,2})\s*(?:-|–|—|to)\s*\d{1,2}\b/i);
  if (rangeAge) return Number(rangeAge[1]);

  return 5;
}

function normalizeCurriculumYear(value: string | null | undefined): string {
  const match = value?.trim().match(/^(\d{4})\s*[-/]\s*(\d{2}|\d{4})$/);
  if (!match) return value?.trim() ?? "";
  const start = Number(match[1]);
  let end = match[2].length === 2
    ? Math.floor(start / 100) * 100 + Number(match[2])
    : Number(match[2]);
  if (match[2].length === 2 && end < start) end += 100;
  return `${start}-${end}`;
}

function curriculumYearAliases(value: string): string[] {
  const normalized = normalizeCurriculumYear(value);
  const match = normalized.match(/^(\d{4})-(\d{4})$/);
  const compact = match ? `${match[1]}-${match[2].slice(-2)}` : normalized;
  return Array.from(new Set([value.trim(), normalized, compact]));
}

function curriculumYearsClearlyMatch(studentYear: string | null | undefined, configuredYear: string): boolean {
  const studentKey = normalizeCurriculumYear(studentYear);
  const configuredKey = normalizeCurriculumYear(configuredYear);
  return /^\d{4}-\d{4}$/.test(configuredKey) && studentKey === configuredKey;
}

function isIsoCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day;
}

async function requireOfficeStaff(req: Request, res: Response): Promise<boolean> {
  try {
    if (await getVerifiedOfficeStaff(req)) return true;
  } catch (err) {
    sendFailure(req, res, err, "We could not check your sign-in.");
    return false;
  }
  res.status(401).json({ error: ADMIN_SIGN_IN });
  return false;
}

// Merging duplicates and linking old records change many families at once, so they need an admin.
async function requireAdmin(req: Request, res: Response): Promise<boolean> {
  if (await getVerifiedAdmin(req)) return true;
  res.status(403).json({ error: "Only an administrator can do this." });
  return false;
}

async function buildStudentList() {
  const [yearSetting] = await db.select({ value: portalSettingsTable.value })
    .from(portalSettingsTable).where(eq(portalSettingsTable.key, "registration_curriculum_year"));
  const activeYear = yearSetting?.value?.trim();
  const activeYearAliases = activeYear ? curriculumYearAliases(activeYear) : [];
  const inActiveYear = sql`sr.curriculum_year IN (${activeYearAliases[0]}, ${activeYearAliases[1] ?? activeYearAliases[0]}, ${activeYearAliases[2] ?? activeYearAliases[0]})`;
  const sessionEnrollmentJoin = activeYear
    ? and(
      eq(enrollmentsTable.studentId, studentsTable.id),
      sql`EXISTS (SELECT 1 FROM student_registrations sr WHERE sr.id = ${enrollmentsTable.registrationId} AND ${inActiveYear})`,
    )
    : eq(enrollmentsTable.studentId, studentsTable.id);
  const rows = await db
    .select({
      // Student core
      studentId:      studentsTable.id,
      studentCode:    studentsTable.studentCode,
      studentName:    studentsTable.name,
      dob:            studentsTable.dob,
      grade:          studentsTable.grade,
      curriculumYear: studentsTable.curriculumYear,
      isNewStudent:   studentsTable.isNewStudent,
      isActive:       studentsTable.isActive,
      primaryMemberRole: studentsTable.primaryMemberRole,
      // Subjects belong to a year's registration, so they can be edited only once this is true.
      registeredThisYear: activeYear
        ? sql<boolean>`EXISTS (SELECT 1 FROM student_registrations sr WHERE sr.student_id = students.id AND ${inActiveYear})`
        : sql<boolean>`false`,
      // Temple membership
      memberId:       studentsTable.memberId,
      memberName:     membersTable.name,
      memberPhone:    membersTable.phone,
      memberEmail:    membersTable.email,
       memFeeStatus:   sql<string | null>`(SELECT mp.payment_status FROM membership_payments mp WHERE mp.member_id = students.member_id AND mp.membership_year = EXTRACT(YEAR FROM NOW() AT TIME ZONE 'America/New_York')::int LIMIT 1)`.as("mem_fee_status"),
      // Parent contacts
      motherName:     studentsTable.motherName,
      motherPhone:    studentsTable.motherPhone,
      motherEmail:    studentsTable.motherEmail,
      fatherName:     studentsTable.fatherName,
      fatherPhone:    studentsTable.fatherPhone,
      fatherEmail:    studentsTable.fatherEmail,
      address:        studentsTable.address,
      createdAt:      studentsTable.createdAt,
      // Enrollment
      enrollmentId:   enrollmentsTable.id,
      enrollDate:     enrollmentsTable.enrollDate,
      enrollStatus:   enrollmentsTable.status,
      courseId:       courseLevelsTable.courseId,
      courseLevelId:  enrollmentsTable.courseLevelId,
      levelNumber:    courseLevelsTable.levelNumber,
      schedule:       coursesTable.schedule,   // subject timing (same for every level)
      courseName:     coursesTable.name,
      courseIcon:     coursesTable.icon,
      sectionName:    courseSectionsTable.sectionName,
      sectionId:      courseSectionsTable.id,
      // Payment
      paymentId:      paymentsTable.id,
      paymentStatus:  paymentsTable.paymentStatus,
      pendingReason:  paymentsTable.pendingReason,
      amountDue:      paymentsTable.amountDue,
      amountPaid:     paymentsTable.amountPaid,
      paymentMethod:  paymentsTable.paymentMethod,
      receiptId:      paymentsTable.receiptId,
      paymentDate:    paymentsTable.paymentDate,
      receivedBy:     paymentsTable.receivedByAdminName,
      receivedAt:     paymentsTable.receivedAt,
      // One-time Bag & Supplies fee (new students)
      bagFeeId:       studentFeesTable.id,
      bagFeeDue:      studentFeesTable.amountDue,
      bagFeePaid:     studentFeesTable.amountPaid,
      bagFeeStatus:   studentFeesTable.paymentStatus,
      bagFeeReason:   studentFeesTable.pendingReason,
      bagFeeMethod:   studentFeesTable.paymentMethod,
      bagFeeReceipt:  studentFeesTable.receiptId,
      bagFeeDate:     studentFeesTable.paymentDate,
      bagFeeReceivedBy: studentFeesTable.receivedByAdminName,
      bagFeeReceivedAt: studentFeesTable.receivedAt,
    })
    .from(studentsTable)
    .leftJoin(membersTable, eq(membersTable.id, studentsTable.memberId))
    .leftJoin(enrollmentsTable, sessionEnrollmentJoin)
    .leftJoin(courseLevelsTable, eq(courseLevelsTable.id, enrollmentsTable.courseLevelId))
    .leftJoin(coursesTable, eq(coursesTable.id, courseLevelsTable.courseId))
    .leftJoin(courseSectionsTable, eq(courseSectionsTable.id, enrollmentsTable.sectionId))
    .leftJoin(paymentsTable, eq(paymentsTable.enrollmentId, enrollmentsTable.id))
    .leftJoin(studentFeesTable, and(eq(studentFeesTable.studentId, studentsTable.id), eq(studentFeesTable.feeType, BAG_SUPPLIES_FEE)))
    .orderBy(asc(studentsTable.studentCode), asc(enrollmentsTable.id));

  return rows.map((r) => ({
    id:             r.studentCode,
    studentDbId:    r.studentId,
    name:           r.studentName,
    dob:            r.dob ?? "",
    grade:          r.grade ?? "",
    curriculumYear: r.curriculumYear ?? "",
    isNewStudent:   r.isNewStudent ?? true,
    isActive:       r.isActive ?? true,
    primaryMemberRole: r.primaryMemberRole ?? null,
    registeredThisYear: r.registeredThisYear,
    registrationYear: activeYear ?? "",
    memberId:       r.memberId ?? null,
    memberName:     r.memberName ?? null,
    memberPhone:    r.memberPhone ?? null,
    memberEmail:    r.memberEmail ?? null,
    memFeeStatus:   r.memFeeStatus ?? null,
    motherName:     r.motherName ?? "",
    motherPhone:    r.motherPhone ?? "",
    motherEmail:    r.motherEmail ?? "",
    fatherName:     r.fatherName ?? "",
    fatherPhone:    r.fatherPhone ?? "",
    fatherEmail:    r.fatherEmail ?? "",
    address:        r.address ?? "",
    enrollmentId:   r.enrollmentId ?? null,
    enrollDate:     r.enrollDate ?? "",
    enrollStatus:   r.enrollStatus ?? "Enrolled",
    courseId:       r.courseId ?? null,
    courseLevelId:  r.courseLevelId ?? null,
    sectionId:      r.sectionId ?? null,
    course:         r.courseName ?? "",
    courseIcon:     r.courseIcon ?? "",
    level:          r.levelNumber != null ? `Level ${r.levelNumber}` : "",
    levelNum:       r.levelNumber ?? 0,
    section:        r.sectionName ?? "",
    timing:         r.schedule ?? "",
    paymentId:      r.paymentId ?? null,
    paymentStatus:  (r.paymentStatus ?? "Pending") as "Paid" | "Pending" | "Overdue",
    pendingReason:  r.pendingReason ?? null,
    amountDue:      parseFloat(r.amountDue ?? "0"),
    amountPaid:     parseFloat(r.amountPaid ?? "0"),
    paymentMethod:  r.paymentMethod ?? "-",
    receiptId:      r.receiptId ?? "-",
    paymentDate:    r.paymentDate ?? null,
    receivedBy:     r.receivedBy ?? null,
    receivedAt:     r.receivedAt ?? null,
    bagFee: r.bagFeeId == null ? null : {
      id:            r.bagFeeId,
      amountDue:     parseFloat(r.bagFeeDue ?? "0"),
      amountPaid:    parseFloat(r.bagFeePaid ?? "0"),
      paymentStatus: (r.bagFeeStatus ?? "Pending") as "Paid" | "Pending" | "Overdue",
      pendingReason: r.bagFeeReason ?? null,
      paymentMethod: r.bagFeeMethod ?? "",
      receiptId:     r.bagFeeReceipt ?? "",
      paymentDate:   r.bagFeeDate ?? null,
      receivedBy:    r.bagFeeReceivedBy ?? null,
      receivedAt:    r.bagFeeReceivedAt ?? null,
    },
  }));
}

// GET /api/admin/students/meta
router.get("/meta", async (req, res) => {
  try {
    const rows = await db
      .select({
        courseId:    coursesTable.id,
        courseName:  coursesTable.name,
        courseIcon:  coursesTable.icon,
        courseFee:   coursesTable.fee,
        courseSchedule: coursesTable.schedule,   // subject timing shown to parents
        ageGroup:    coursesTable.ageGroup,
        levelId:     courseLevelsTable.id,
        levelNumber: courseLevelsTable.levelNumber,
        className:   courseLevelsTable.className,
        sectionId:   courseSectionsTable.id,
        sectionName: courseSectionsTable.sectionName,
      })
      .from(coursesTable)
      .innerJoin(courseLevelsTable, eq(courseLevelsTable.courseId, coursesTable.id))
      .leftJoin(courseSectionsTable, and(
        eq(courseSectionsTable.courseLevelId, courseLevelsTable.id),
        eq(courseSectionsTable.status, "Active"),
      ))
      .where(and(
        isNull(coursesTable.archivedAt),
        eq(courseLevelsTable.status, "Active"),
      ))
      .orderBy(asc(coursesTable.name), asc(courseLevelsTable.levelNumber), asc(courseSectionsTable.sectionName));

    const courseMap = new Map<number, { id: number; name: string; icon: string; fee: number | null; schedule: string; ageGroup: string; levels: Map<number, { id: number; levelNumber: number; className: string; sections: { id: number; sectionName: string }[] }> }>();
    for (const r of rows) {
      if (!courseMap.has(r.courseId)) {
        courseMap.set(r.courseId, { id: r.courseId, name: r.courseName, icon: r.courseIcon ?? "", fee: r.courseFee != null ? parseFloat(r.courseFee) : null, schedule: r.courseSchedule?.trim() ?? "", ageGroup: r.ageGroup, levels: new Map() });
      }
      const course = courseMap.get(r.courseId)!;
      if (!course.levels.has(r.levelId)) {
        course.levels.set(r.levelId, { id: r.levelId, levelNumber: r.levelNumber, className: r.className, sections: [] });
      }
      if (r.sectionId) {
        course.levels.get(r.levelId)!.sections.push({ id: r.sectionId, sectionName: r.sectionName! });
      }
    }

    const [year] = await db.select({ value: portalSettingsTable.value })
      .from(portalSettingsTable).where(eq(portalSettingsTable.key, "registration_curriculum_year"));
    const places = await classPlaces(db, [...new Set(rows.map(row => row.levelId))], year?.value?.trim() ? curriculumYearAliases(year.value) : []);
    const fullLevels = new Set(places.filter(level => level.taken >= level.size).map(level => level.levelId));
    const courses = Array.from(courseMap.values()).map(c => ({
      ...c,
      levels: Array.from(c.levels.values()).map(level => ({ ...level, full: fullLevels.has(level.id) })),
    }));

    res.json({ courses });
  } catch (err) {
    sendFailure(req, res, err, "The courses and levels could not be loaded.");
  }
});

// GET /api/admin/students/unlinked-count — how many students have no member record
router.get("/unlinked-count", async (req, res) => {
  if (!await requireAdmin(req, res)) return;
  try {
    const [{ value }] = await db
      .select({ value: count() })
      .from(studentsTable)
      .where(isNull(studentsTable.memberId));
    res.json({ unlinkedCount: Number(value) });
  } catch (err) {
    sendFailure(req, res, err, "The number of students without a member could not be loaded.");
  }
});

// GET /api/admin/students
router.get("/", async (req, res) => {
  if (!await requireOfficeStaff(req, res)) return;
  try {
    res.json(await buildStudentList());
  } catch (err) {
    sendFailure(req, res, err, "The students could not be loaded.");
  }
});

// POST /api/admin/students — register new student
router.post("/", async (req, res) => {
  if (!isSameOriginRequest(req)) {
    return res.status(403).json({ error: WRONG_ORIGIN });
  }
  try {
    const verifiedAdmin = await getVerifiedOfficeStaff(req);
    const {
      studentCode, dob, grade,
      memberId: submittedMemberId, newMember, primaryMemberRole, memberContextToken,
      motherName, motherPhone, motherEmail, motherEmployer,
      fatherName, fatherPhone, fatherEmail, fatherEmployer,
      address, volunteerParent, volunteerArea,
      membershipFeeDecision, advanceMembershipRenewal, policyAccepted, allowPossibleDuplicate,
      enrollments = [],
    } = req.body as {
      studentCode?: string;
      firstName?: unknown; lastName?: unknown;
      dob?: string; grade?: unknown;
      curriculumYear?: string; memberId?: number;
      // A new member is created together with the student, in one transaction.
      newMember?: { firstName?: unknown; lastName?: unknown; email?: unknown; phone?: unknown; employer?: unknown };
      primaryMemberRole?: string; memberContextToken?: string;
      motherName?: string; motherPhone?: string; motherEmail?: string; motherEmployer?: string;
      fatherName?: string; fatherPhone?: string; fatherEmail?: string; fatherEmployer?: string;
      address?: string; volunteerParent?: unknown; volunteerArea?: unknown;
      membershipFeeDecision?: unknown;
      advanceMembershipRenewal?: boolean;
      policyAccepted?: boolean;
      // Staff only: the same child under another member was reviewed and is a different student.
      allowPossibleDuplicate?: unknown;
      enrollments: { courseLevelId: number; sectionId?: number | null }[];
    };
    const firstName = cleanText(req.body?.firstName);
    const lastName = cleanText(req.body?.lastName);

    const settingRows = await db.select({ key: portalSettingsTable.key, value: portalSettingsTable.value })
      .from(portalSettingsTable)
      .where(inArray(portalSettingsTable.key, ["session_start_date", "stripe_course_fee", "bag_supplies_fee"]));
    const setting = (key: string) => settingRows.find(row => row.key === key)?.value?.trim() || "";
    const sessionStartDate = setting("session_start_date");
    if (!verifiedAdmin && !isIsoCalendarDate(sessionStartDate)) {
      return res.status(503).json({ error: "Registration is not ready yet because the first day of classes has not been set. Please contact the administration." });
    }
    // Fees come only from administrator configuration; nothing is assumed.
    const fees = await loadFeeContext();
    let membershipFee = fees.defaultFee; // an existing member's own type replaces this below
    // Bag & Supplies fee for new students: $11.00 until the administrator sets it.
    const bagSuppliesRow = settingRows.find(row => row.key === "bag_supplies_fee");
    const bagSuppliesFee = bagSuppliesRow ? configuredFee(bagSuppliesRow.value) : 11;

    // The curriculum year is server-owned: every registration is for the configured year.
    const [configuredYear] = await db
      .select({ value: portalSettingsTable.value })
      .from(portalSettingsTable)
      .where(eq(portalSettingsTable.key, "registration_curriculum_year"));
    const effectiveCurriculumYear = configuredYear?.value?.trim() || "";
    if (!effectiveCurriculumYear) {
      return res.status(503).json({ error: "Registration is not ready yet because the school year has not been set. Please contact the administration." });
    }

    // ── Registration window validation for public submissions ────────────────
    if (!verifiedAdmin) {
      const [openRow] = await db
        .select()
        .from(portalSettingsTable)
        .where(eq(portalSettingsTable.key, "registration_open_date"));
      const [closeRow] = await db
        .select()
        .from(portalSettingsTable)
        .where(eq(portalSettingsTable.key, "registration_close_date"));
      const openDate  = openRow?.value  || "";
      const closeDate = closeRow?.value || "";

      if (!openDate || !closeDate) {
        return res.status(403).json({ error: "Registration is currently closed. Please contact the administration for assistance." });
      }
      const today = templeDate(); // Ohio time, so the last day runs until midnight here
      if (today < openDate || today > closeDate) {
        return res.status(403).json({ error: "Registration is currently closed. Please contact the administration for assistance." });
      }
    }
    // ─────────────────────────────────────────────────────────────────────────

    if (!firstName || !lastName) {
      return res.status(400).json({ error: "Enter the student's first name and last name." });
    }
    if (!isPersonName(firstName)) return res.status(400).json({ error: nameError("First name") });
    if (!isPersonName(lastName)) return res.status(400).json({ error: nameError("Last name") });
    if (!isGrade(grade)) {
      return res.status(400).json({ error: "Choose the student's school grade, Kindergarten to 12th." });
    }
    const dateOfBirth = parseDateOfBirth(dob);
    if (!dateOfBirth) {
      return res.status(400).json({ error: "Enter the student's date of birth." });
    }
    if (!Array.isArray(enrollments) || enrollments.some(enrollment =>
      !enrollment || !Number.isInteger(enrollment.courseLevelId) || enrollment.courseLevelId < 1
    )) {
      return res.status(400).json({ error: "Choose a course and a level for each class." });
    }
    // Admin and public registrations follow the same rules; administrators are only exempt from
    // the registration window and the parent's email verification.
    if (enrollments.length === 0) {
      return res.status(400).json({ error: "Select at least one course." });
    }
    if (policyAccepted !== true) {
      return res.status(400).json({ error: "Please accept the BHT Gurukul policies before submitting the registration." });
    }

    const submittedLevelIds = enrollments.map(enrollment => enrollment.courseLevelId);
    const selectedCourses = submittedLevelIds.length
      ? await db
        .select({
          levelId: courseLevelsTable.id,
          courseId: coursesTable.id,
          courseName: coursesTable.name,
          ageGroup: coursesTable.ageGroup,
          fee: coursesTable.fee,
        })
        .from(courseLevelsTable)
        .innerJoin(coursesTable, eq(coursesTable.id, courseLevelsTable.courseId))
        .where(and(
          inArray(courseLevelsTable.id, submittedLevelIds),
          eq(courseLevelsTable.status, "Active"),
          isNull(coursesTable.archivedAt),
        ))
      : [];
    const courseByLevelId = new Map(selectedCourses.map(course => [course.levelId, course]));
    if (submittedLevelIds.some(levelId => !courseByLevelId.has(levelId))) {
      return res.status(400).json({ error: "One of the levels you chose is no longer offered. Refresh the page and choose again." });
    }
    if (new Set(selectedCourses.map(course => course.courseId)).size !== submittedLevelIds.length) {
      return res.status(400).json({ error: "The same course was chosen twice. Keep each course only once." });
    }
    // Every course needs its own fee set in Course Management.
    const unpricedCourse = enrollments.find(enrollment =>
      configuredFee(courseByLevelId.get(enrollment.courseLevelId)!.fee) === null);
    if (unpricedCourse) {
      const name = courseByLevelId.get(unpricedCourse.courseLevelId)!.courseName;
      return res.status(400).json({ error: `${name} cannot be chosen yet because its fee has not been set. Please contact the administration.` });
    }
    const requestedSections = enrollments.filter(enrollment => enrollment.sectionId != null);
    const activeSections = requestedSections.length ? await db.select({
      id: courseSectionsTable.id, courseLevelId: courseSectionsTable.courseLevelId,
    }).from(courseSectionsTable).where(and(
      inArray(courseSectionsTable.id, requestedSections.map(enrollment => enrollment.sectionId!)),
      eq(courseSectionsTable.status, "Active"),
    )) : [];
    const activeSectionLevels = new Map(activeSections.map(section => [section.id, section.courseLevelId]));
    if (requestedSections.some(enrollment => activeSectionLevels.get(enrollment.sectionId!) !== enrollment.courseLevelId)) {
      return res.status(400).json({ error: "One of the sections you chose is no longer available for that level. Refresh the page and choose again." });
    }

    // Age is measured on the Session Start Date (admin registrations fall back to today if unset).
    const ageReferenceDate = isIsoCalendarDate(sessionStartDate) ? sessionStartDate : templeDate();
    const age = getAgeOnDate(dateOfBirth, ageReferenceDate);
    if (age < MIN_STUDENT_AGE) {
      return res.status(400).json({ error: `Student must be at least ${MIN_STUDENT_AGE} years old on the session start date (${ageReferenceDate}).` });
    }
    if (age > MAX_STUDENT_AGE) {
      return res.status(400).json({ error: `Students must be ${MAX_STUDENT_AGE} years old or younger to register.` });
    }
    for (const levelId of submittedLevelIds) {
      const ageGroup = courseByLevelId.get(levelId)!.ageGroup;
      const minimumAge = getMinimumCourseAge(ageGroup);
      if (age < minimumAge) {
        return res.status(400).json({
          error: `Student must be at least ${minimumAge} years old on the session start date for this course (${ageGroup}).`,
        });
      }
    }
    if (Boolean(newMember) === Boolean(submittedMemberId)) {
      return res.status(400).json({ error: "Choose the temple member (parent) for this student first." });
    }
    if (primaryMemberRole !== "mother" && primaryMemberRole !== "father") {
      return res.status(400).json({ error: "Choose whether the linked member is the mother or father." });
    }
    if (!isCompleteAddress(address)) {
      return res.status(400).json({ error: "A complete confirmed or updated home address with street, city, state and ZIP is required before registering a student." });
    }
    const isNewMember = Boolean(newMember);
    if (advanceMembershipRenewal && isNewMember) {
      return res.status(400).json({ error: "Advance membership renewal is available to existing members only." });
    }

    // The member the student is linked to: an existing record, or the one created below.
    let memberId = 0;
    let newMemberValues: NewMemberValues | null = null;
    let memberCheck: {
      address: string | null; createdAt: Date | null; name: string | null; phone: string | null;
      email: string | null; employer: string | null; membershipYear: number | null; validationStatus: string | null;
    };
    if (newMember) {
      const memberFirstName = typeof newMember.firstName === "string" ? newMember.firstName.trim() : "";
      const memberLastName = typeof newMember.lastName === "string" ? newMember.lastName.trim() : "";
      if (!isValidMemberNamePart(memberFirstName) || !isValidMemberNamePart(memberLastName)) {
        return res.status(400).json({ error: "Enter the member's first name and last name." });
      }
      const memberPhone = normalizeMemberPhone(newMember.phone);
      if (!memberPhone) {
        return res.status(400).json({ error: "Enter a valid 10-digit US phone number for the member." });
      }
      const memberEmail = typeof newMember.email === "string" ? newMember.email.trim().toLowerCase() : "";
      if (!isValidMemberEmail(memberEmail)) {
        return res.status(400).json({ error: "Enter a valid email address for the member." });
      }
      // Parents must have verified this phone and email for new-member registration.
      if (!verifiedAdmin) {
        const identity = getVerifiedPublicIdentity(req);
        if (!identity || identity.mode !== "new" || identity.phone !== memberPhone || identity.email !== memberEmail) {
          return res.status(401).json({ error: "Your email verification has ended. Verify your email again to register a student." });
        }
      }
      newMemberValues = {
        firstName: memberFirstName,
        lastName: memberLastName,
        name: `${memberFirstName} ${memberLastName}`,
        email: memberEmail,
        phone: memberPhone,
        address: address.trim(),
        employer: typeof newMember.employer === "string" ? newMember.employer.trim() || null : null,
        isExistingMember: false,
        policyAgreed: true,
        membershipYear: templeYear(),
        tierId: fees.registrationTier?.id ?? null,
        source: "registration",
      };
      memberCheck = { ...newMemberValues, createdAt: new Date(), validationStatus: null };
    } else {
      memberId = Number(submittedMemberId);
      if (!Number.isSafeInteger(memberId) || memberId < 1) {
        return res.status(400).json({ error: "Choose the temple member (parent) for this student first." });
      }
      // The member must have been looked up in this registration. Parents also need their
      // verified-email cookie; an admin session stands in for it.
      const sessionSecret = process.env.SESSION_SECRET;
      if (!sessionSecret) {
        return res.status(500).json({ error: "The registration cannot be completed because the website is not fully set up. Please contact the temple office." });
      }
      const validMemberContext = verifyVerifiedMemberContextToken(memberContextToken, memberId, sessionSecret);
      const hasMemberAccess = verifiedAdmin ? true : await verifyPublicMemberAccess(req, memberId);
      if (!validMemberContext || !hasMemberAccess) {
        return res.status(401).json({ error: "Your email verification has ended. Verify your email again to register a student." });
      }
      const [existingMember] = await db
        .select({
          id: membersTable.id,
          address: membersTable.address,
          createdAt: membersTable.createdAt,
          name: membersTable.name,
          phone: membersTable.phone,
          email: membersTable.email,
          employer: membersTable.employer,
          membershipYear: membersTable.membershipYear,
          validationStatus: membersTable.validationStatus,
          tierId: membersTable.tierId,
        })
        .from(membersTable)
        .where(eq(membersTable.id, memberId));
      if (!existingMember) {
        return res.status(400).json({ error: "This member is no longer on file. Search for the member again." });
      }
      if (advanceMembershipRenewal && existingMember.membershipYear === LIFETIME_YEAR) {
        return res.status(400).json({ error: "A permanent membership never expires, so it does not need renewing." });
      }
      membershipFee = annualFeeForMember(fees, existingMember.tierId);
      if (!membershipStatus(existingMember.createdAt, undefined, existingMember.membershipYear).isActive) {
        return res.status(400).json({ error: "This membership expired on December 31. Renew it for the current calendar year before registering a student." });
      }
      if (!isCompleteAddress(existingMember.address) || existingMember.address.trim() !== address.trim()) {
        return res.status(400).json({ error: "The home address must match the address on the member record. Confirm or update the member address before registering." });
      }
      memberCheck = existingMember;
    }
    if ((isNewMember || advanceMembershipRenewal) && membershipFee === null) {
      return res.status(503).json({ error: "The annual membership fee has not been set, so the registration cannot be completed. Please contact the administration." });
    }
    const primaryContacts = resolvePrimaryParentContacts(
      primaryMemberRole as PrimaryMemberRole,
      { motherName, motherPhone, motherEmail, motherEmployer, fatherName, fatherPhone, fatherEmail, fatherEmployer },
      memberCheck,
    );
    if (!primaryContacts.ok) {
      return res.status(400).json({
        error: `Enter a valid ${primaryContacts.field} for the Primary Member.`,
      });
    }
    const primaryName = cleanText(primaryMemberRole === "mother" ? motherName : fatherName);
    if (primaryName && !isPersonName(primaryName)) {
      return res.status(400).json({ error: nameError(primaryMemberRole === "mother" ? "Mother's name" : "Father's name") });
    }
    const otherContacts = otherParentContacts(primaryMemberRole, req.body as Record<string, unknown>);
    if (!otherContacts.ok) return res.status(400).json({ error: otherContacts.error });
    const volunteer = {
      volunteerParent: volunteerParent === true,
      volunteerArea: volunteerParent === true ? cleanText(volunteerArea).slice(0, 200) || null : null,
    };
    const feeDecision = cleanText(membershipFeeDecision).slice(0, 200) || null;
    // The verified member is the same parent (Mother or Father) on all of their students.
    const recordedRoles = isNewMember ? [] : await db.selectDistinct({ role: studentsTable.primaryMemberRole })
      .from(studentsTable)
      .where(and(eq(studentsTable.memberId, memberId), sql`${studentsTable.primaryMemberRole} IN ('mother', 'father')`));
    const recordedRole = recordedRoles.length === 1 ? recordedRoles[0]!.role : null;
    if (recordedRole && recordedRole !== primaryMemberRole) {
      return res.status(400).json({
        error: `The verified member is recorded as the ${recordedRole === "mother" ? "Mother" : "Father"} on your other students. Select ${recordedRole === "mother" ? "Mother" : "Father"} as the Primary Member.`,
      });
    }

    // ── Smart dedup: reuse existing student profile under same member ─────────
    const fullName = `${firstName} ${lastName}`;
    const identityName = studentIdentityName(fullName);
    const effectiveDob = dob!.trim();
    const today = templeDate();
    const yearAliases = curriculumYearAliases(effectiveCurriculumYear);
    // Unvalidated members (every new member) must pay at the Temple Desk after validation.
    const unpaidReason = isValidatedMember(memberCheck.validationStatus) ? null : TEMPLE_DESK_VALIDATION_PAYMENT;
    const newRegistration = await db.transaction(async tx => {
      if (!verifiedAdmin) {
        const windowRows = await tx.select({
          key: portalSettingsTable.key,
          value: portalSettingsTable.value,
        }).from(portalSettingsTable)
          .where(inArray(portalSettingsTable.key, ["registration_open_date", "registration_close_date"]));
        const openDate = windowRows.find(row => row.key === "registration_open_date")?.value || "";
        const closeDate = windowRows.find(row => row.key === "registration_close_date")?.value || "";
        const transactionDate = templeDate();
        if (!openDate || !closeDate || transactionDate < openDate || transactionDate > closeDate) {
          throw new StudentSubjectsError(403, "Registration is currently closed. Please contact the administration for assistance.");
        }
      }
      let createdMemberCode: string | null = null;
      if (newMemberValues) {
        // Create the member only now, with the student, so an abandoned registration saves nothing.
        await lockIdentity(tx, newMemberValues.phone, newMemberValues.email);
        if (await hasIdentityCollision(tx, newMemberValues.phone, newMemberValues.email)) {
          throw new StudentSubjectsError(409, "identity-exists");
        }
        const member = await insertMember(tx, newMemberValues);
        memberId = member.id;
        createdMemberCode = member.memberCode;
      } else {
        await tx.update(membersTable).set({ policyAgreed: true }).where(eq(membersTable.id, memberId));
      }
      // Serialize concurrent submissions for one member/identity, then lock the matched profile.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`gurukul-registration-member:${memberId}`}))`);
      let candidates;
      if (studentCode?.trim()) {
        candidates = await tx.select({
          id: studentsTable.id, studentCode: studentsTable.studentCode, name: studentsTable.name,
          curriculumYear: studentsTable.curriculumYear, isNewStudent: studentsTable.isNewStudent,
        }).from(studentsTable).where(and(
          eq(studentsTable.memberId, memberId),
          eq(studentsTable.studentCode, studentCode.trim()),
        )).for("update");
      } else {
        candidates = await tx.select({
          id: studentsTable.id, studentCode: studentsTable.studentCode, name: studentsTable.name,
          curriculumYear: studentsTable.curriculumYear, isNewStudent: studentsTable.isNewStudent,
        }).from(studentsTable).where(and(
          eq(studentsTable.memberId, memberId),
          sql`lower(regexp_replace(trim(${studentsTable.name}), '\\s+', ' ', 'g')) = ${identityName}`,
          eq(studentsTable.dob, effectiveDob),
        )).for("update");
      }
      if (candidates.length > 1) throw new StudentSubjectsError(409, "ambiguous-student-match");
      if (studentCode?.trim() && !candidates.length) throw new StudentSubjectsError(400, "The selected student ID does not belong to this member.");
      let student: { id: number; studentCode: string; name: string; curriculumYear: string | null } | undefined = candidates[0];
      if (!student && !(verifiedAdmin && allowPossibleDuplicate === true)) {
        // The other parent may be a member too. Two parents submitting together wait for each other here.
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`gurukul-student-identity:${identityName}|${effectiveDob}`}))`);
        const [match] = await studentsUnderOtherMembers(tx, identityName, effectiveDob, memberId);
        if (match) throw new PossibleDuplicateError(match);
      }
      const fullClass = await fullClassMessage(tx, submittedLevelIds, yearAliases);
      if (fullClass) throw new StudentSubjectsError(409, fullClass);
      // A new student is registering with BHT Gurukul for the first time.
      let firstRegistration = !student;
      if (student) {
        const registrations = await tx.select({
          id: studentRegistrationsTable.id,
          curriculumYear: studentRegistrationsTable.curriculumYear,
        })
          .from(studentRegistrationsTable)
          .where(eq(studentRegistrationsTable.studentId, student.id))
          .for("update");
        const currentYearKey = normalizeCurriculumYear(effectiveCurriculumYear);
        const existingRegistration = registrations.find(row =>
          normalizeCurriculumYear(row.curriculumYear) === currentYearKey,
        );
        if (existingRegistration) throw new StudentSubjectsError(409, "current-session-exists");
        const [anyEnrollment] = await tx.select({ id: enrollmentsTable.id }).from(enrollmentsTable)
          .where(eq(enrollmentsTable.studentId, student.id)).limit(1);
        // A student uploaded as returning has no registration on file but was here before.
        firstRegistration = registrations.length === 0 && !anyEnrollment && candidates[0]!.isNewStudent !== false;
        const profileYearKey = normalizeCurriculumYear(student.curriculumYear);
        const unregisteredSubjects = and(
          eq(enrollmentsTable.studentId, student.id),
          isNull(enrollmentsTable.registrationId),
          eq(enrollmentsTable.status, "Enrolled"),
        );
        // Subjects without a registration are this year's own (imported records) only when the profile says
        // so and no registration was ever recorded. Otherwise they are leftovers that belong to no year:
        // they must not block or be charged, unless money was received for them.
        const importedThisYear = profileYearKey === currentYearKey && registrations.length === 0;
        const [kept] = await tx.select({ id: enrollmentsTable.id }).from(enrollmentsTable)
          .leftJoin(paymentsTable, eq(paymentsTable.enrollmentId, enrollmentsTable.id))
          .where(importedThisYear ? unregisteredSubjects : and(unregisteredSubjects, sql`${paymentsTable.amountPaid} > 0`)).limit(1);
        if (profileYearKey === currentYearKey || !profileYearKey) {
          if (kept) {
            throw new StudentSubjectsError(409, `${student.name} has subjects on file without a registration. Please contact the Gurukul Administration to review them.`);
          }
          await tx.update(enrollmentsTable).set({ status: "Withdrawn" }).where(unregisteredSubjects);
        }
        await tx.update(studentsTable).set({
          name: fullName,
          dob: effectiveDob,
          grade,
          isNewStudent: firstRegistration,
          curriculumYear: effectiveCurriculumYear,
          memberId,
          primaryMemberRole: primaryMemberRole as PrimaryMemberRole,
          address: address.trim(),
          isActive: true, // registering brings an inactive student back
          ...otherContacts.fields,
          ...primaryContacts.fields,
          ...volunteer,
          membershipFeeDecision: feeDecision,
        }).where(eq(studentsTable.id, student.id));
      } else {
        student = await allocateStudentCode(
          studentCode?.trim(),
          async () => { await tx.execute(sql`SELECT pg_advisory_xact_lock(74239, 1)`); },
          async () => {
            const [last] = await tx.select({ number: highestStudentNumber }).from(studentsTable);
            return last.number;
          },
          async code => {
            const [created] = await tx.insert(studentsTable).values({
              studentCode: code, name: fullName, dob: effectiveDob, grade,
              isNewStudent: true, curriculumYear: effectiveCurriculumYear,
              memberId, primaryMemberRole: primaryMemberRole as PrimaryMemberRole,
              ...otherContacts.fields, ...primaryContacts.fields, address: address.trim(),
              ...volunteer,
              registrationSource: verifiedAdmin ? "admin" : "public",
              membershipFeeDecision: feeDecision,
            }).returning({
              id: studentsTable.id,
              studentCode: studentsTable.studentCode,
              name: studentsTable.name,
              curriculumYear: studentsTable.curriculumYear,
            });
            return created;
          },
        );
      }
      const [registration] = await tx.insert(studentRegistrationsTable).values({
        studentId: student.id,
        curriculumYear: effectiveCurriculumYear,
        registeredAt: today,
        dateProvenance: "recorded",
        updatedAt: new Date(),
      }).returning({ id: studentRegistrationsTable.id });
      for (const enr of enrollments) {
        const [enrollment] = await tx.insert(enrollmentsTable).values({
          studentId: student.id, registrationId: registration.id,
          courseLevelId: enr.courseLevelId, sectionId: enr.sectionId ?? null, enrollDate: today,
        }).returning({ id: enrollmentsTable.id });
        // Course fees come from Course Management (checked above); discounts are applied on the payment record.
        const courseFeeDue = configuredFee(courseByLevelId.get(enr.courseLevelId)?.fee);
        await tx.insert(paymentsTable).values({
          enrollmentId: enrollment.id,
          amountDue: (courseFeeDue ?? 0).toFixed(2),
          amountPaid: "0.00", paymentStatus: "Pending", pendingReason: unpaidReason,
        });
      }
      // One-time Bag & Supplies fee; the unique (student, fee type) key prevents a second charge.
      if (firstRegistration) {
        if (bagSuppliesFee === null) {
          throw new StudentSubjectsError(503, "The Bag & Supplies fee has not been set, so the registration cannot be completed. Please contact the administration.");
        }
        if (bagSuppliesFee > 0) {
          await tx.insert(studentFeesTable).values({
            studentId: student.id,
            registrationId: registration.id,
            feeType: BAG_SUPPLIES_FEE,
            amountDue: bagSuppliesFee.toFixed(2),
            amountPaid: "0.00",
            paymentStatus: "Pending",
            pendingReason: unpaidReason,
          }).onConflictDoNothing();
        }
      }
      const currentYear = templeYear();
      const membershipYears = [
        ...(isNewMember ? [currentYear] : []),
        ...(advanceMembershipRenewal ? [currentYear + 1] : []),
      ];
      for (const membershipYear of membershipYears) {
        await tx.insert(membershipPaymentsTable).values({
          memberId,
          membershipYear,
          amountDue: (membershipFee ?? 0).toFixed(2),
          amountPaid: "0.00",
          paymentStatus: "Pending",
          pendingReason: unpaidReason,
          notes: membershipYear > currentYear
            ? "Advance renewal selected during student registration"
            : "New membership created during student registration",
        }).onConflictDoNothing();
      }
      return { ...student, registrationId: registration.id, memberCode: createdMemberCode };
    });
    // The parent's verified identity now belongs to the new member (for the payment step).
    if (newMemberValues && !verifiedAdmin) {
      setPublicMemberAccessCookie(res, newMemberValues.phone, newMemberValues.email, "new", memberId);
    }

    await writeAudit(req, {
      moduleName: "Student Registration",
      actionType: "Add",
      entityName: fullName,
      entityId: newRegistration.studentCode,
      newValue: { name: fullName, grade, curriculumYear: effectiveCurriculumYear, memberId },
    });
    const balance = await registrationBalance(db, newRegistration.studentCode, memberId);
    // Sent in the background: a slow or failing mail server must not hold up a saved registration.
    void sendRegistrationConfirmation(newRegistration.registrationId, balance, isNewMember);
    res.status(201).json({
      success: true,
      studentCode: newRegistration.studentCode,
      studentId: newRegistration.id,
      memberId,
      memberCode: newRegistration.memberCode,
      isNewMember,
      balance,
      confirmationEmail: memberCheck.email,
    });
  } catch (err: unknown) {
    if (err instanceof PossibleDuplicateError) {
      const staff = await getVerifiedOfficeStaff(req);
      if (!staff) await reportPossibleDuplicate(req, err.match, `${cleanText(req.body?.firstName)} ${cleanText(req.body?.lastName)}`, cleanText(req.body?.newMember?.phone) || Number(req.body?.memberId));
      return res.status(409).json({ error: possibleDuplicateMessage(err.match, Boolean(staff)), code: "possible-duplicate" });
    }
    if (err instanceof StudentSubjectsError) {
      if (err.message === "current-session-exists") {
        return res.status(409).json({ error: "This student is already registered for this school year.", code: "current-session-exists" });
      }
      if (err.message === "identity-exists") {
        // Admins get the specific reason; parents get a generic message that reveals nothing.
        return res.status(409).json({
          error: await getVerifiedOfficeStaff(req) ? identityExistsError : genericIdentityError,
          code: "identity-exists",
        });
      }
      if (err.message === "ambiguous-student-match") {
        return res.status(409).json({ error: "This student is on file more than once, with the same parent, name and date of birth. The Gurukul office needs to merge the duplicate records first." });
      }
      return res.status(err.statusCode).json({ error: err.message, code: err.code });
    }
    const pg = pgErrorInfo(err);
    if (pg?.code === "23505") {
      req.log.warn({ constraint: pg.constraint }, "Student registration conflict");
      if (pg.constraint === "student_registrations_student_year_uniq") {
        return res.status(409).json({ error: "This student is already registered for this school year.", code: "current-session-exists" });
      }
      if (pg.constraint?.startsWith("members_")) {
        return res.status(409).json({ error: genericIdentityError, code: "identity-exists" });
      }
      if (pg.constraint === "students_student_code_unique") {
        return res.status(409).json({ error: "That student ID is already in use. Please try registering again to receive a new ID." });
      }
      return res.status(409).json({ error: "This student is already registered for one of the courses you chose. Remove that course and try again." });
    }
    sendFailure(req, res, err, "The registration could not be completed.");
  }
});

// PATCH /api/admin/students/bulk/status — bulk activate/deactivate
router.patch("/bulk/status", async (req, res) => {
  if (!await requireOfficeStaff(req, res)) return;
  try {
    const { codes, isActive } = req.body as { codes: string[]; isActive: boolean };
    if (!Array.isArray(codes) || codes.length === 0) {
      return res.status(400).json({ error: "Select at least one student." });
    }
    await db
      .update(studentsTable)
      .set({ isActive })
      .where(inArray(studentsTable.studentCode, codes));
    await writeAudit(req, {
      moduleName: "Student Registration",
      actionType: "Edit",
      entityName: `Bulk ${isActive ? "Activate" : "Deactivate"} (${codes.length} students)`,
      entityId:   codes.join(", "),
      newValue:   { isActive, codes },
    });
    res.json({ success: true, updated: codes.length });
  } catch (err) {
    sendFailure(req, res, err, "The students' status could not be changed.");
  }
});

// GET /api/admin/students/duplicates — find duplicate student profiles under same member
router.get("/duplicates", async (req, res) => {
  if (!await requireAdmin(req, res)) return;
  try {
    const rows = await db
      .select({
        studentCode:    studentsTable.studentCode,
        studentId:      studentsTable.id,
        name:           studentsTable.name,
        grade:          studentsTable.grade,
        memberId:       studentsTable.memberId,
        memberName:     membersTable.name,
        curriculumYear: studentsTable.curriculumYear,
        enrollCount:    count(enrollmentsTable.id),
      })
      .from(studentsTable)
      .leftJoin(membersTable,     eq(membersTable.id,      studentsTable.memberId))
      .leftJoin(enrollmentsTable, eq(enrollmentsTable.studentId, studentsTable.id))
      .groupBy(studentsTable.id, membersTable.id)
      .orderBy(asc(studentsTable.memberId), asc(studentsTable.name));

    const groups = new Map<string, typeof rows>();
    for (const r of rows) {
      const key = `${r.memberId ?? ""}|${r.name.toLowerCase().trim()}|${(r.grade || "").toLowerCase().trim()}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(r);
    }

    const duplicates = Array.from(groups.values()).filter(g => g.length > 1);
    res.json(duplicates);
  } catch (err) {
    sendFailure(req, res, err, "The check for duplicate students could not be completed.");
  }
});

// POST /api/admin/students/merge — merge duplicate student records into one canonical record
router.post("/merge", async (req, res) => {
  if (!await requireAdmin(req, res)) return;
  try {
    const { canonicalCode, duplicateCodes } = req.body as { canonicalCode: string; duplicateCodes: string[] };
    if (!canonicalCode || !Array.isArray(duplicateCodes) || duplicateCodes.length === 0) {
      return res.status(400).json({ error: "Choose which student record to keep and which ones to merge into it." });
    }

    const [canonical] = await db
      .select({ id: studentsTable.id })
      .from(studentsTable)
      .where(eq(studentsTable.studentCode, canonicalCode));
    if (!canonical) return sendGone(res, "student");

    const duplicates = await db
      .select({ id: studentsTable.id })
      .from(studentsTable)
      .where(inArray(studentsTable.studentCode, duplicateCodes));

    const dupIds = duplicates.map(d => d.id);
    if (dupIds.length > 0) {
      await db
        .update(enrollmentsTable)
        .set({ studentId: canonical.id })
        .where(inArray(enrollmentsTable.studentId, dupIds));
      await db
        .delete(studentsTable)
        .where(inArray(studentsTable.studentCode, duplicateCodes));
    }

    await writeAudit(req, {
      moduleName: "Student Management",
      actionType: "Edit",
      entityName: `Merge duplicates → ${canonicalCode}`,
      entityId:   canonicalCode,
      newValue:   { merged: duplicateCodes },
    });

    res.json({ success: true, merged: duplicateCodes.length });
  } catch (err) {
    sendFailure(req, res, err, "The duplicate students could not be merged.");
  }
});

class StudentSubjectsError extends Error {
  constructor(public statusCode: number, message: string, public code?: string) {
    super(message);
  }
}

type OtherMemberStudent = { studentCode: string; name: string; memberName: string | null; memberCode: string | null };

class PossibleDuplicateError extends Error {
  constructor(public match: OtherMemberStudent) {
    super("possible-duplicate");
  }
}

function studentIdentityName(name: string): string {
  return name.normalize("NFKC").trim().replace(/\s+/g, " ").toLocaleLowerCase();
}

/** Students with this name and date of birth who are linked to another member (often the other parent). */
function studentsUnderOtherMembers(
  executor: Pick<typeof db, "select">, identityName: string, dob: string, memberId: number,
): Promise<OtherMemberStudent[]> {
  return executor.select({
    studentCode: studentsTable.studentCode, name: studentsTable.name,
    memberName: membersTable.name, memberCode: membersTable.memberCode,
  }).from(studentsTable)
    .leftJoin(membersTable, eq(membersTable.id, studentsTable.memberId))
    .where(and(
      sql`${studentsTable.memberId} IS DISTINCT FROM ${memberId}`,
      sql`lower(regexp_replace(trim(${studentsTable.name}), '\\s+', ' ', 'g')) = ${identityName}`,
      eq(studentsTable.dob, dob),
    )).orderBy(asc(studentsTable.id)).limit(1);
}

/** Gives staff a task (once per student, while the list has room) and an audit entry to follow up on. */
async function reportPossibleDuplicate(req: Request, match: OtherMemberStudent, studentName: string, triedBy: string | number): Promise<void> {
  try {
    const [member] = typeof triedBy === "number" && Number.isSafeInteger(triedBy)
      ? await db.select({ name: membersTable.name, code: membersTable.memberCode }).from(membersTable).where(eq(membersTable.id, triedBy)) : [];
    const parent = member ? `${member.name}${member.code ? ` (${member.code})` : ""}` : `a new member, phone ${normalizeMemberPhone(String(triedBy)) ?? "unknown"}`;
    const title = `Possible duplicate student: ${match.studentCode}`;
    const tasks = await db.select({ title: adminTasksTable.title, status: adminTasksTable.status }).from(adminTasksTable);
    if (tasks.some(task => task.title === title && task.status !== "done")) return;
    if (tasks.length < MAX_ADMIN_TASKS) {
      await db.insert(adminTasksTable).values({
        title, priority: "High", createdByName: "Online registration",
        description: `${parent} tried to register ${studentName}. The same name and date of birth is on file as ${match.studentCode} under ${match.memberName ?? "no member"}${match.memberCode ? ` (${match.memberCode})` : ""}. The registration was stopped. Contact the family to register the student under one membership.`,
      });
    }
    await writeAudit(req, {
      moduleName: "Student Registration", actionType: "Validate", entityName: title, entityId: match.studentCode,
      newValue: { alreadyUnder: match.memberName, attemptedBy: parent },
    });
  } catch (err) {
    req.log.error({ err }, "Failed to report a possible duplicate student");
  }
}

// Parents are not told whose membership the child is under.
function possibleDuplicateMessage(match: OtherMemberStudent, staff: boolean): string {
  return staff
    ? `${match.name} with this date of birth is already on file as ${match.studentCode} under ${match.memberName ?? "no member"}${match.memberCode ? ` (${match.memberCode})` : ""}. Register the student under that member instead.`
    : "A student with this name and date of birth is already on file, possibly under the other parent's membership. Please register with that membership, or contact the Gurukul Administration at gurukul@bhtohio.org.";
}

const EDITOR_OUT_OF_DATE = "This student's courses were changed by someone else after you opened this window. Refresh the page and make your changes again.";
const keepOneCourse = "Keep at least one course. To stop all classes, mark the student inactive instead.";

/**
 * For each newly chosen level, the enrollment in another level of the same course whose payment
 * should follow the student: the level being left now, or one withdrawn earlier this year.
 */
async function enrollmentsByNewLevel(
  executor: Pick<typeof db, "select">,
  left: { id: number; courseLevelId: number }[],
  chosen: { id: number; courseId: number }[],
): Promise<Map<number, number>> {
  if (!left.length) return new Map();
  const paid = await executor.select({
    enrollmentId: enrollmentsTable.id, levelId: enrollmentsTable.courseLevelId, courseId: courseLevelsTable.courseId,
  }).from(enrollmentsTable)
    .innerJoin(courseLevelsTable, eq(courseLevelsTable.id, enrollmentsTable.courseLevelId))
    .innerJoin(paymentsTable, eq(paymentsTable.enrollmentId, enrollmentsTable.id))
    .where(inArray(enrollmentsTable.id, left.map(row => row.id)))
    .orderBy(desc(paymentsTable.amountPaid), desc(enrollmentsTable.id));
  return new Map(chosen.flatMap(level => {
    const old = paid.find(row => row.courseId === level.courseId && row.levelId !== level.id);
    return old ? [[level.id, old.enrollmentId] as const] : [];
  }));
}

async function publicRegistrationWindowOpen(): Promise<boolean> {
  const rows = await db.select({ key: portalSettingsTable.key, value: portalSettingsTable.value })
    .from(portalSettingsTable)
    .where(inArray(portalSettingsTable.key, ["registration_open_date", "registration_close_date"]));
  const openDate = rows.find(row => row.key === "registration_open_date")?.value || "";
  const closeDate = rows.find(row => row.key === "registration_close_date")?.value || "";
  const today = templeDate();
  return Boolean(openDate && closeDate && today >= openDate && today <= closeDate);
}

async function reconcileLegacyRegistration(studentCode: string, memberId: number, verifiedAdmin: boolean): Promise<void> {
  await db.transaction(async tx => {
    if (!verifiedAdmin) {
      const windowRows = await tx.select({
        key: portalSettingsTable.key,
        value: portalSettingsTable.value,
      }).from(portalSettingsTable)
        .where(inArray(portalSettingsTable.key, ["registration_open_date", "registration_close_date"]));
      const openDate = windowRows.find(row => row.key === "registration_open_date")?.value || "";
      const closeDate = windowRows.find(row => row.key === "registration_close_date")?.value || "";
      const today = templeDate();
      if (!openDate || !closeDate || today < openDate || today > closeDate) return;
    }
    const [student] = await tx.select({
      id: studentsTable.id,
      curriculumYear: studentsTable.curriculumYear,
    }).from(studentsTable).where(and(
      eq(studentsTable.studentCode, studentCode),
      eq(studentsTable.memberId, memberId),
    )).for("update");
    if (!student) return;
    const [yearSetting] = await tx.select({ value: portalSettingsTable.value })
      .from(portalSettingsTable).where(eq(portalSettingsTable.key, "registration_curriculum_year"));
    const configuredYear = yearSetting?.value?.trim();
    if (!configuredYear || !curriculumYearsClearlyMatch(student.curriculumYear, configuredYear)) return;

    const registrations = await tx.select({
      id: studentRegistrationsTable.id,
      curriculumYear: studentRegistrationsTable.curriculumYear,
    }).from(studentRegistrationsTable).where(eq(studentRegistrationsTable.studentId, student.id)).for("update");
    const currentYearKey = normalizeCurriculumYear(configuredYear);
    const existingRegistration = registrations.find(row =>
      normalizeCurriculumYear(row.curriculumYear) === currentYearKey,
    );

    const legacyRows = await tx.select({
      id: enrollmentsTable.id,
      enrollDate: enrollmentsTable.enrollDate,
      courseId: courseLevelsTable.courseId,
      courseLevelId: enrollmentsTable.courseLevelId,
      courseYear: coursesTable.curriculumYear,
    }).from(enrollmentsTable)
      .innerJoin(courseLevelsTable, eq(courseLevelsTable.id, enrollmentsTable.courseLevelId))
      .innerJoin(coursesTable, eq(coursesTable.id, courseLevelsTable.courseId))
      .where(and(eq(enrollmentsTable.studentId, student.id), isNull(enrollmentsTable.registrationId)))
      .for("update");
    if (!legacyRows.length) return;

    const linkedLevels = existingRegistration ? await tx.select({
      courseId: courseLevelsTable.courseId,
    }).from(enrollmentsTable)
      .innerJoin(courseLevelsTable, eq(courseLevelsTable.id, enrollmentsTable.courseLevelId))
      .where(eq(enrollmentsTable.registrationId, existingRegistration.id)) : [];
    const existingCourseIds = new Set(linkedLevels.map(row => row.courseId));
    const enrollmentDates = new Set(legacyRows.map(row => row.enrollDate));
    const onlyDate = enrollmentDates.size === 1 ? legacyRows[0]!.enrollDate : "";
    if (!isIsoCalendarDate(onlyDate) ||
        new Set(legacyRows.map(row => row.courseId)).size !== legacyRows.length ||
        new Set(legacyRows.map(row => row.courseLevelId)).size !== legacyRows.length ||
        legacyRows.some(row => !curriculumYearsClearlyMatch(row.courseYear, configuredYear)) ||
        legacyRows.some(row => existingCourseIds.has(row.courseId))) {
      throw new StudentSubjectsError(409, "This student has older course records without a clear date or school year, so they cannot be changed automatically. Please contact the Gurukul office to review them.");
    }

    const registration = existingRegistration ?? (await tx.insert(studentRegistrationsTable).values({
      studentId: student.id,
      curriculumYear: configuredYear,
      registeredAt: onlyDate,
      dateProvenance: "first_enrollment",
      updatedAt: new Date(),
    }).returning({ id: studentRegistrationsTable.id }))[0]!;
    await tx.update(enrollmentsTable).set({ registrationId: registration.id })
      .where(and(
        eq(enrollmentsTable.studentId, student.id),
        isNull(enrollmentsTable.registrationId),
        inArray(enrollmentsTable.id, legacyRows.map(row => row.id)),
      ));
  });
}

async function currentRegistrationSummary(
  studentCode: string,
  memberId: number,
  reconcile = false,
  verifiedAdmin = false,
) {
  if (reconcile) await reconcileLegacyRegistration(studentCode, memberId, verifiedAdmin);
  const [currentYear] = await db.select({ value: portalSettingsTable.value })
    .from(portalSettingsTable).where(eq(portalSettingsTable.key, "registration_curriculum_year"));
  if (!currentYear?.value?.trim()) return null;
  const currentYearKey = normalizeCurriculumYear(currentYear.value);
  const registrations = await db
    .select({
      id: studentRegistrationsTable.id,
      studentId: studentsTable.id,
      studentCode: studentsTable.studentCode,
      studentName: studentsTable.name,
      memberId: studentsTable.memberId,
      curriculumYear: studentRegistrationsTable.curriculumYear,
      registeredAt: studentRegistrationsTable.registeredAt,
      dateProvenance: studentRegistrationsTable.dateProvenance,
      updatedAt: studentRegistrationsTable.updatedAt,
    })
    .from(studentRegistrationsTable)
    .innerJoin(studentsTable, eq(studentsTable.id, studentRegistrationsTable.studentId))
    .where(and(eq(studentsTable.studentCode, studentCode), eq(studentsTable.memberId, memberId)));
  const registration = registrations.find(row =>
    normalizeCurriculumYear(row.curriculumYear) === currentYearKey,
  );
  if (!registration) {
    const [student] = await db.select({
      id: studentsTable.id,
      name: studentsTable.name,
      curriculumYear: studentsTable.curriculumYear,
    }).from(studentsTable).where(and(
      eq(studentsTable.studentCode, studentCode),
      eq(studentsTable.memberId, memberId),
    ));
    if (!student ||
        !curriculumYearsClearlyMatch(student.curriculumYear, currentYear.value) ||
        await publicRegistrationWindowOpen()) return null;
    const legacyRows = await db.select({
      id: enrollmentsTable.id,
      enrollDate: enrollmentsTable.enrollDate,
      courseId: coursesTable.id,
      courseYear: coursesTable.curriculumYear,
      courseName: coursesTable.name,
      courseLevelId: courseLevelsTable.id,
      levelNumber: courseLevelsTable.levelNumber,
      className: courseLevelsTable.className,
      sectionId: courseSectionsTable.id,
      sectionName: courseSectionsTable.sectionName,
      status: enrollmentsTable.status,
    }).from(enrollmentsTable)
      .innerJoin(courseLevelsTable, eq(courseLevelsTable.id, enrollmentsTable.courseLevelId))
      .innerJoin(coursesTable, eq(coursesTable.id, courseLevelsTable.courseId))
      .leftJoin(courseSectionsTable, eq(courseSectionsTable.id, enrollmentsTable.sectionId))
      .where(and(eq(enrollmentsTable.studentId, student.id), isNull(enrollmentsTable.registrationId)));
    if (!legacyRows.length) return null;
    const dates = new Set(legacyRows.map(row => row.enrollDate));
    if (dates.size !== 1 ||
        !isIsoCalendarDate(legacyRows[0]!.enrollDate) ||
        new Set(legacyRows.map(row => row.courseId)).size !== legacyRows.length ||
        legacyRows.some(row => !curriculumYearsClearlyMatch(row.courseYear, currentYear.value))) {
      throw new StudentSubjectsError(409, "This student has older course records without a clear date or school year, so they cannot be changed automatically. Please contact the Gurukul office to review them.");
    }
    return {
      id: null,
      studentCode,
      studentName: student.name,
      curriculumYear: currentYear.value.trim(),
      registeredAt: legacyRows[0]!.enrollDate,
      dateSource: "first_enrollment" as const,
      updatedAt: null,
      subjects: legacyRows.map(row => ({
        enrollmentId: row.id,
        courseId: row.courseId,
        courseName: row.courseName,
        courseLevelId: row.courseLevelId,
        levelNumber: row.levelNumber,
        className: row.className,
        sectionId: row.sectionId,
        sectionName: row.sectionName,
        status: row.status,
      })),
    };
  }
  const subjects = await db
    .select({
      enrollmentId: enrollmentsTable.id,
      courseId: coursesTable.id,
      courseName: coursesTable.name,
      courseLevelId: courseLevelsTable.id,
      levelNumber: courseLevelsTable.levelNumber,
      className: courseLevelsTable.className,
      sectionId: courseSectionsTable.id,
      sectionName: courseSectionsTable.sectionName,
      status: enrollmentsTable.status,
    })
    .from(enrollmentsTable)
    .innerJoin(courseLevelsTable, eq(courseLevelsTable.id, enrollmentsTable.courseLevelId))
    .innerJoin(coursesTable, eq(coursesTable.id, courseLevelsTable.courseId))
    .leftJoin(courseSectionsTable, eq(courseSectionsTable.id, enrollmentsTable.sectionId))
    .where(eq(enrollmentsTable.registrationId, registration.id))
    .orderBy(asc(coursesTable.name), asc(courseLevelsTable.levelNumber), asc(enrollmentsTable.id));
  const { memberId: _memberId, studentId: _studentId, ...publicRegistration } = registration;
  return {
    ...publicRegistration,
    dateSource: registration.dateProvenance === "first_enrollment" ? "first_enrollment" as const : "recorded" as const,
    subjects,
  };
}

async function publicOrAdminMemberAuthorized(req: Parameters<typeof verifyPublicMemberAccess>[0], memberId: number) {
  const admin = await getVerifiedOfficeStaff(req);
  return Boolean(admin) || await verifyPublicMemberAccess(req, memberId);
}

// POST /api/admin/students/check-duplicate — before course selection, find an existing
// student under the verified member (Member ID + first name + last name + date of birth)
// and that student's registration for the current curriculum year, if any.
router.post("/check-duplicate", async (req, res): Promise<void> => {
  if (!isSameOriginRequest(req)) {
    res.status(403).json({ error: WRONG_ORIGIN });
    return;
  }
  const { memberId, firstName, lastName, dob } = (req.body ?? {}) as {
    memberId?: unknown; firstName?: unknown; lastName?: unknown; dob?: unknown;
  };
  const memberNumber = Number(memberId);
  if (!Number.isSafeInteger(memberNumber) || memberNumber < 1 ||
      typeof firstName !== "string" || !firstName.trim() ||
      typeof lastName !== "string" || !lastName.trim() ||
      typeof dob !== "string" || !parseDateOfBirth(dob)) {
    res.status(400).json({ error: "Enter the student's first name, last name and date of birth." });
    return;
  }
  try {
    if (!await publicOrAdminMemberAuthorized(req, memberNumber)) {
      res.status(401).json({ error: "Your email verification has ended. Verify your email again to continue." });
      return;
    }
    const identityName = studentIdentityName(`${firstName} ${lastName}`);
    const matches = await db.select({
      studentCode: studentsTable.studentCode,
      name: studentsTable.name,
      dob: studentsTable.dob,
      grade: studentsTable.grade,
      isNewStudent: studentsTable.isNewStudent,
    }).from(studentsTable).where(and(
      eq(studentsTable.memberId, memberNumber),
      sql`lower(regexp_replace(trim(${studentsTable.name}), '\\s+', ' ', 'g')) = ${identityName}`,
      eq(studentsTable.dob, dob.trim()),
    )).limit(2);
    if (matches.length > 1) {
      res.status(409).json({ error: "This student is on file more than once, with the same parent, name and date of birth. The Gurukul office needs to merge the duplicate records first." });
      return;
    }
    const admin = await getVerifiedOfficeStaff(req);
    if (!matches[0]) {
      const [other] = await studentsUnderOtherMembers(db, identityName, dob.trim(), memberNumber);
      if (other && !admin) await reportPossibleDuplicate(req, other, `${firstName.trim()} ${lastName.trim()}`, memberNumber);
      res.json({
        student: null, currentRegistration: null,
        possibleDuplicate: other ? possibleDuplicateMessage(other, Boolean(admin)) : null,
      });
      return;
    }
    const { isNewStudent, ...student } = matches[0];
    const canReconcile = Boolean(admin) || await publicRegistrationWindowOpen();
    const currentRegistration = await currentRegistrationSummary(student.studentCode, memberNumber, canReconcile, Boolean(admin));
    // A student with no earlier registration or enrollment is still a new student (Bag & Supplies fee).
    const [history] = await db.select({
      registrations: sql<number>`(SELECT COUNT(*)::int FROM student_registrations sr JOIN students s ON s.id = sr.student_id WHERE s.student_code = ${student.studentCode})`,
      enrollments: sql<number>`(SELECT COUNT(*)::int FROM enrollments e JOIN students s ON s.id = e.student_id WHERE s.student_code = ${student.studentCode})`,
    }).from(sql`(SELECT 1) AS one`);
    res.json({
      student: {
        ...student,
        firstRegistration: isNewStudent !== false && Number(history?.registrations ?? 0) === 0 && Number(history?.enrollments ?? 0) === 0,
      },
      possibleDuplicate: null,
      currentRegistration,
    });
  } catch (err) {
    if (err instanceof StudentSubjectsError) {
      res.status(err.statusCode).json({ error: err.message, code: err.code });
      return;
    }
    sendFailure(req, res, err, "We could not check whether this student is already on file.");
  }
});

// GET /api/admin/students/:code/payment-balance?memberId=N — outstanding fees after registration
router.get("/:code/payment-balance", async (req, res): Promise<void> => {
  const memberId = Number(req.query.memberId);
  if (!Number.isSafeInteger(memberId) || memberId < 1) {
    res.status(400).json({ error: "The member could not be identified. Refresh the page and try again." });
    return;
  }
  try {
    if (!await publicOrAdminMemberAuthorized(req, memberId)) {
      res.status(401).json({ error: "Your email verification has ended. Verify your email again to continue." });
      return;
    }
    const balance = await registrationBalance(db, req.params.code, memberId);
    if (!balance) {
      res.status(404).json({ error: "This student has no registration under this member." });
      return;
    }
    res.json(balance);
  } catch (err) {
    sendFailure(req, res, err, "The payment balance could not be loaded.");
  }
});

// POST /api/admin/students/:code/payment-choice — the parent chose to pay at the Temple
// Administration Desk. Registration stays submitted; unpaid rows record why they are pending.
router.post("/:code/payment-choice", async (req, res): Promise<void> => {
  if (!isSameOriginRequest(req)) {
    res.status(403).json({ error: WRONG_ORIGIN });
    return;
  }
  const { memberId, choice } = (req.body ?? {}) as { memberId?: unknown; choice?: unknown };
  const memberNumber = Number(memberId);
  if (!Number.isSafeInteger(memberNumber) || memberNumber < 1 || choice !== "temple_desk") {
    res.status(400).json({ error: "Choose how you want to pay." });
    return;
  }
  try {
    if (!await publicOrAdminMemberAuthorized(req, memberNumber)) {
      res.status(401).json({ error: "Your email verification has ended. Verify your email again to continue." });
      return;
    }
    const result = await db.transaction(async tx => {
      const balance = await registrationBalance(tx, req.params.code, memberNumber);
      if (!balance) return null;
      const reason = await markTempleDeskPending(tx, balance);
      return { balance: await registrationBalance(tx, req.params.code, memberNumber), reason };
    });
    if (!result) {
      res.status(404).json({ error: "This student has no registration under this member." });
      return;
    }
    res.json({ success: true, paymentStatus: `Pending – ${result.reason}`, balance: result.balance });
  } catch (err) {
    sendFailure(req, res, err, "Your payment choice could not be saved.");
  }
});

// POST /api/admin/students/:code/mark-paid — the Temple Desk received payment in full for the
// selected course fees and Bag & Supplies fee. Each item is stamped with the verified admin who
// received it, and one audit entry lists every item with its previous status.
const RECEIVED_PAYMENT_METHODS = new Set(["Cash", "Check", "Zelle"]);
function positiveIds(value: unknown): number[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some(id => !Number.isSafeInteger(id) || id < 1)) return null;
  return [...new Set(value as number[])];
}
router.post("/:code/mark-paid", async (req, res): Promise<void> => {
  if (!isSameOriginRequest(req)) {
    res.status(403).json({ error: WRONG_ORIGIN });
    return;
  }
  try {
    const admin = await getVerifiedOfficeStaff(req);
    if (!admin) {
      res.status(401).json({ error: ADMIN_SIGN_IN });
      return;
    }
    const body = (req.body ?? {}) as {
      enrollmentIds?: unknown; feeIds?: unknown; paymentMethod?: unknown; receiptId?: unknown; paymentDate?: unknown;
    };
    const enrollmentIds = positiveIds(body.enrollmentIds);
    const feeIds = positiveIds(body.feeIds);
    if (!enrollmentIds || !feeIds || enrollmentIds.length + feeIds.length === 0) {
      res.status(400).json({ error: "Select at least one fee to mark as paid." });
      return;
    }
    if (typeof body.paymentMethod !== "string" || !RECEIVED_PAYMENT_METHODS.has(body.paymentMethod)) {
      res.status(400).json({ error: "Choose how the payment was received: Cash, Check or Zelle." });
      return;
    }
    const paymentMethod = body.paymentMethod;
    const receiptId = typeof body.receiptId === "string" ? body.receiptId.trim().slice(0, 100) || null : null;
    const today = templeDate();
    const paymentDate = body.paymentDate === undefined || body.paymentDate === "" ? today : body.paymentDate;
    if (typeof paymentDate !== "string" || !isIsoCalendarDate(paymentDate) || paymentDate > today) {
      res.status(400).json({ error: "The payment date must be a valid date that is not in the future." });
      return;
    }
    const receivedAt = new Date();
    const received = {
      paymentStatus: "Paid" as const,
      pendingReason: null,
      paymentMethod,
      receiptId,
      paymentDate,
      receivedByAdminId: admin.id,
      receivedByAdminName: admin.name,
      receivedAt,
    };

    const result = await db.transaction(async tx => {
      const [student] = await tx.select({ id: studentsTable.id, name: studentsTable.name })
        .from(studentsTable).where(eq(studentsTable.studentCode, req.params.code));
      if (!student) throw new StudentSubjectsError(404, "This student is no longer on file. Refresh the page.");

      const courses = enrollmentIds.length ? await tx.select({
        paymentId: paymentsTable.id,
        enrollmentId: paymentsTable.enrollmentId,
        amountDue: paymentsTable.amountDue,
        amountPaid: paymentsTable.amountPaid,
        paymentStatus: paymentsTable.paymentStatus,
      }).from(paymentsTable)
        .innerJoin(enrollmentsTable, eq(enrollmentsTable.id, paymentsTable.enrollmentId))
        .where(and(inArray(paymentsTable.enrollmentId, enrollmentIds), eq(enrollmentsTable.studentId, student.id)))
        .for("update") : [];
      const fees = feeIds.length ? await tx.select({
        id: studentFeesTable.id,
        feeType: studentFeesTable.feeType,
        amountDue: studentFeesTable.amountDue,
        amountPaid: studentFeesTable.amountPaid,
        paymentStatus: studentFeesTable.paymentStatus,
      }).from(studentFeesTable)
        .where(and(inArray(studentFeesTable.id, feeIds), eq(studentFeesTable.studentId, student.id)))
        .for("update") : [];
      if (courses.length !== enrollmentIds.length || fees.length !== feeIds.length) {
        throw new StudentSubjectsError(400, "One of the fees you selected is not on this student's record. Refresh the page and select again.");
      }
      // A stale screen must not overwrite a payment someone else already recorded.
      if ([...courses, ...fees].some(item => item.paymentStatus === "Paid")) {
        throw new StudentSubjectsError(409, "One of the fees you selected has already been paid. Refresh the page to see the latest balance.");
      }

      const items: { item: string; amount: number; previousStatus: string; previousPaid: number }[] = [];
      for (const course of courses) {
        await tx.update(paymentsTable).set({ ...received, amountPaid: course.amountDue })
          .where(eq(paymentsTable.id, course.paymentId));
        items.push({
          item: `Course enrollment #${course.enrollmentId}`,
          amount: parseFloat(course.amountDue),
          previousStatus: course.paymentStatus,
          previousPaid: parseFloat(course.amountPaid),
        });
      }
      for (const fee of fees) {
        await tx.update(studentFeesTable).set({ ...received, amountPaid: fee.amountDue })
          .where(eq(studentFeesTable.id, fee.id));
        items.push({
          item: `${fee.feeType} (fee #${fee.id})`,
          amount: parseFloat(fee.amountDue),
          previousStatus: fee.paymentStatus,
          previousPaid: parseFloat(fee.amountPaid),
        });
      }
      const total = items.reduce((sum, item) => sum + item.amount - item.previousPaid, 0);
      return { student, items, total };
    });

    await writeAudit(req, {
      moduleName: "Student Registration",
      actionType: "Edit",
      entityName: `Payment received — ${result.student.name} (${req.params.code})`,
      entityId: req.params.code,
      previousValue: result.items.map(({ item, previousStatus, previousPaid }) => ({ item, status: previousStatus, amountPaid: previousPaid })),
      newValue: {
        items: result.items.map(({ item, amount }) => ({ item, status: "Paid", amountPaid: amount })),
        amountReceived: result.total,
        paymentMethod, receiptId, paymentDate,
        receivedBy: admin.name,
      },
      actor: { name: admin.name, role: admin.role },
    });
    res.json({ success: true, amountReceived: result.total, receivedBy: admin.name, receivedAt });
  } catch (err) {
    if (err instanceof StudentSubjectsError) {
      res.status(err.statusCode).json({ error: err.message, code: err.code });
      return;
    }
    sendFailure(req, res, err, "The payment could not be recorded.");
  }
});

// GET /api/admin/students/:code/current-registration?memberId=N
router.get("/:code/current-registration", async (req, res): Promise<void> => {
  const memberId = Number(req.query.memberId);
  if (!Number.isSafeInteger(memberId) || memberId < 1) {
    res.status(400).json({ error: "The member could not be identified. Refresh the page and try again." });
    return;
  }
  try {
    if (!await publicOrAdminMemberAuthorized(req, memberId)) {
      res.status(401).json({ error: "Your email verification has ended. Verify your email again to continue." });
      return;
    }
    const admin = await getVerifiedOfficeStaff(req);
    const canReconcile = Boolean(admin) || await publicRegistrationWindowOpen();
    const summary = await currentRegistrationSummary(req.params.code, memberId, canReconcile, Boolean(admin));
    if (!summary) {
      res.status(404).json({ error: "This student has no registration under this member." });
      return;
    }
    res.json(summary);
  } catch (err) {
    if (err instanceof StudentSubjectsError) {
      res.status(err.statusCode).json({ error: err.message, code: err.code });
      return;
    }
    sendFailure(req, res, err, "The student's current registration could not be loaded.");
  }
});

// PATCH /api/admin/students/:code/current-registration
router.patch("/:code/current-registration", async (req, res): Promise<void> => {
  if (!isSameOriginRequest(req)) {
    res.status(403).json({ error: WRONG_ORIGIN });
    return;
  }
  const { memberId, mode, subjects, expectedEnrollments } = (req.body ?? {}) as {
    memberId?: unknown;
    mode?: unknown;
    subjects?: unknown;
    expectedEnrollments?: unknown;
  };
  if (!Number.isSafeInteger(memberId) || Number(memberId) < 1 ||
      (mode !== "add" && mode !== "change") || !Array.isArray(subjects) ||
      (mode === "change" && !Array.isArray(expectedEnrollments))) {
    res.status(400).json({ error: "The course changes were incomplete. Refresh the page and choose the courses again." });
    return;
  }
  const memberNumber = Number(memberId);
  try {
    if (!await publicOrAdminMemberAuthorized(req, memberNumber)) {
      res.status(401).json({ error: "Your email verification has ended. Verify your email again to continue." });
      return;
    }
    const admin = await getVerifiedOfficeStaff(req);
    if (!admin) {
      res.status(403).json({ error: "Subjects cannot be changed from the public site after registration. Please request changes through the Gurukul Administration." });
      return;
    }
    const requested: { courseLevelId: number; sectionId: number | null }[] = [];
    for (const row of subjects) {
      if (!row || typeof row !== "object" || Array.isArray(row) ||
          !Number.isSafeInteger((row as { courseLevelId?: unknown }).courseLevelId) ||
          (row as { courseLevelId: number }).courseLevelId < 1 ||
          !("sectionId" in row) ||
          ((row as { sectionId?: unknown }).sectionId !== null &&
            (!Number.isSafeInteger((row as { sectionId?: unknown }).sectionId) ||
             (row as { sectionId: number }).sectionId < 1))) {
        res.status(400).json({ error: "Choose a level for each course." });
        return;
      }
      requested.push({
        courseLevelId: (row as { courseLevelId: number }).courseLevelId,
        sectionId: (row as { sectionId: number | null }).sectionId,
      });
    }
    if (new Set(requested.map(row => row.courseLevelId)).size !== requested.length) {
      res.status(400).json({ error: "The same level was chosen twice. Keep each course only once." });
      return;
    }
    if (mode === "change" && !requested.length) {
      res.status(400).json({ error: keepOneCourse });
      return;
    }
    const expected = Array.isArray(expectedEnrollments) ? expectedEnrollments.map(row => row as {
      enrollmentId?: unknown; courseLevelId?: unknown; sectionId?: unknown;
    }) : [];
    if (mode === "change" && expected.some(row =>
      !row || typeof row !== "object" ||
      !Number.isSafeInteger(row.enrollmentId) || Number(row.enrollmentId) < 1 ||
      !Number.isSafeInteger(row.courseLevelId) || Number(row.courseLevelId) < 1 ||
      !(row.sectionId === null || (Number.isSafeInteger(row.sectionId) && Number(row.sectionId) > 0))
    )) {
      res.status(400).json({ error: EDITOR_OUT_OF_DATE });
      return;
    }
    if (mode === "change" && new Set(expected.map(row => row.enrollmentId)).size !== expected.length) {
      res.status(400).json({ error: EDITOR_OUT_OF_DATE });
      return;
    }
    await db.transaction(async tx => {
      if (!admin) {
        const windowRows = await tx.select({
          key: portalSettingsTable.key,
          value: portalSettingsTable.value,
        }).from(portalSettingsTable)
          .where(inArray(portalSettingsTable.key, ["registration_open_date", "registration_close_date"]));
        const openDate = windowRows.find(row => row.key === "registration_open_date")?.value || "";
        const closeDate = windowRows.find(row => row.key === "registration_close_date")?.value || "";
        const today = templeDate();
        if (!openDate || !closeDate || today < openDate || today > closeDate) {
          throw new StudentSubjectsError(403, "Registration is currently closed. Please contact the administration for assistance.");
        }
      }
      const [configuredYear] = await tx.select({ value: portalSettingsTable.value })
        .from(portalSettingsTable).where(eq(portalSettingsTable.key, "registration_curriculum_year"));
      if (!configuredYear?.value?.trim()) throw new StudentSubjectsError(503, "Registration is not ready yet because the school year has not been set. Please contact the administration.");
      const [legacyStudent] = await tx.select({
        id: studentsTable.id,
        curriculumYear: studentsTable.curriculumYear,
      }).from(studentsTable).where(and(
        eq(studentsTable.studentCode, req.params.code),
        eq(studentsTable.memberId, memberNumber),
      )).for("update");
      if (!legacyStudent) throw new StudentSubjectsError(404, "This student has no registration under this member.");
      const currentYearKey = normalizeCurriculumYear(configuredYear.value);
      const existingYearRegistrations = await tx.select({
        id: studentRegistrationsTable.id,
        curriculumYear: studentRegistrationsTable.curriculumYear,
      }).from(studentRegistrationsTable).where(eq(studentRegistrationsTable.studentId, legacyStudent.id)).for("update");
      const existingYearRegistration = existingYearRegistrations.find(row =>
        normalizeCurriculumYear(row.curriculumYear) === currentYearKey,
      );
      if (curriculumYearsClearlyMatch(legacyStudent.curriculumYear, configuredYear.value)) {
        const legacyEnrollments = await tx.select({
          id: enrollmentsTable.id,
          enrollDate: enrollmentsTable.enrollDate,
          courseId: courseLevelsTable.courseId,
          courseLevelId: enrollmentsTable.courseLevelId,
          courseYear: coursesTable.curriculumYear,
        }).from(enrollmentsTable)
          .innerJoin(courseLevelsTable, eq(courseLevelsTable.id, enrollmentsTable.courseLevelId))
          .innerJoin(coursesTable, eq(coursesTable.id, courseLevelsTable.courseId))
          .where(and(
            eq(enrollmentsTable.studentId, legacyStudent.id),
            isNull(enrollmentsTable.registrationId),
          )).for("update");
        if (legacyEnrollments.length) {
          const existingRegistrationCourses = existingYearRegistration ? await tx.select({
            courseId: courseLevelsTable.courseId,
          }).from(enrollmentsTable)
            .innerJoin(courseLevelsTable, eq(courseLevelsTable.id, enrollmentsTable.courseLevelId))
            .where(eq(enrollmentsTable.registrationId, existingYearRegistration.id)) : [];
          const linkedCourseIds = new Set(existingRegistrationCourses.map(row => row.courseId));
          const legacyDates = new Set(legacyEnrollments.map(row => row.enrollDate));
          const firstEnrollmentDate = legacyEnrollments[0]!.enrollDate;
          if (legacyDates.size !== 1 ||
              !isIsoCalendarDate(firstEnrollmentDate) ||
              new Set(legacyEnrollments.map(row => row.courseId)).size !== legacyEnrollments.length ||
              new Set(legacyEnrollments.map(row => row.courseLevelId)).size !== legacyEnrollments.length ||
              legacyEnrollments.some(row => !curriculumYearsClearlyMatch(row.courseYear, configuredYear.value)) ||
              legacyEnrollments.some(row => linkedCourseIds.has(row.courseId))) {
            throw new StudentSubjectsError(409, "This student has older course records without a clear date or school year, so they cannot be changed automatically. Please contact the Gurukul office to review them.");
          }
          const registrationId = existingYearRegistration?.id ?? (await tx.insert(studentRegistrationsTable).values({
              studentId: legacyStudent.id,
              curriculumYear: configuredYear.value.trim(),
              registeredAt: firstEnrollmentDate,
              dateProvenance: "first_enrollment",
              updatedAt: new Date(),
            }).returning({ id: studentRegistrationsTable.id }))[0]!.id;
          await tx.update(enrollmentsTable).set({ registrationId })
            .where(and(
              eq(enrollmentsTable.studentId, legacyStudent.id),
              isNull(enrollmentsTable.registrationId),
              inArray(enrollmentsTable.id, legacyEnrollments.map(row => row.id)),
            ));
        }
      }
      const registrationRows = await tx.select({
        id: studentRegistrationsTable.id,
        studentId: studentsTable.id,
        name: studentsTable.name,
        dob: studentsTable.dob,
        memberId: studentsTable.memberId,
        curriculumYear: studentRegistrationsTable.curriculumYear,
      }).from(studentRegistrationsTable)
        .innerJoin(studentsTable, eq(studentsTable.id, studentRegistrationsTable.studentId))
        .where(and(
          eq(studentsTable.studentCode, req.params.code),
          eq(studentsTable.memberId, memberNumber),
        )).for("update");
      const activeYearKey = normalizeCurriculumYear(configuredYear.value);
      const registration = registrationRows.find(row =>
        normalizeCurriculumYear(row.curriculumYear) === activeYearKey,
      );
      if (!registration) throw new StudentSubjectsError(404, "This student has no registration under this member.");
      const member = await tx.select({ id: membersTable.id, validationStatus: membersTable.validationStatus })
        .from(membersTable).where(eq(membersTable.id, memberNumber)).limit(1);
      if (!member.length) throw new StudentSubjectsError(404, "The member linked to this student is no longer on file.");
      // Same payment rule as a new registration: unvalidated members pay at the Temple Desk.
      const unpaidReason = isValidatedMember(member[0].validationStatus) ? null : TEMPLE_DESK_VALIDATION_PAYMENT;
      const enrolledRows = await tx.select({
        id: enrollmentsTable.id, courseLevelId: enrollmentsTable.courseLevelId,
        sectionId: enrollmentsTable.sectionId, status: enrollmentsTable.status,
      }).from(enrollmentsTable).where(and(
        eq(enrollmentsTable.registrationId, registration.id),
        eq(enrollmentsTable.status, "Enrolled"),
      )).for("update");
      if (mode === "change") {
        const snapshot = enrolledRows.map(row => `${row.id}|${row.courseLevelId}|${row.sectionId ?? "null"}`).sort();
        const sent = expected.map(row => `${row.enrollmentId}|${row.courseLevelId}|${row.sectionId === null ? "null" : row.sectionId}`).sort();
        if (snapshot.length !== sent.length || snapshot.some((entry, index) => entry !== sent[index])) {
          throw new StudentSubjectsError(409, EDITOR_OUT_OF_DATE, "records-changed");
        }
      }
      const currentDesired = mode === "add"
        ? [...enrolledRows.map(row => ({ courseLevelId: row.courseLevelId, sectionId: row.sectionId })), ...requested]
        : requested;
      if (new Set(currentDesired.map(row => row.courseLevelId)).size !== currentDesired.length) {
        throw new StudentSubjectsError(400, "The same level was chosen twice. Keep each course only once.");
      }
      const levelIds = currentDesired.map(row => row.courseLevelId);
      const levelRows = levelIds.length ? await tx.select({
        id: courseLevelsTable.id, courseId: courseLevelsTable.courseId,
        ageGroup: coursesTable.ageGroup, courseFee: coursesTable.fee,
      }).from(courseLevelsTable).innerJoin(coursesTable, eq(coursesTable.id, courseLevelsTable.courseId))
        .where(and(inArray(courseLevelsTable.id, levelIds), eq(courseLevelsTable.status, "Active"), isNull(coursesTable.archivedAt)))
        : [];
      if (levelRows.length !== levelIds.length || new Set(levelRows.map(row => row.courseId)).size !== levelRows.length) {
        throw new StudentSubjectsError(400, "One of the levels you chose is no longer offered, or two levels of the same course were chosen. Keep one available level per course.");
      }
      const dobDate = parseDateOfBirth(registration.dob);
      if (!dobDate) throw new StudentSubjectsError(400, "The student's date of birth is missing or not valid. Correct it on the student's record first.");
      // Age is measured on the Session Start Date, as in a new registration (today if not set).
      const [sessionStartRow] = await tx.select({ value: portalSettingsTable.value }).from(portalSettingsTable)
        .where(eq(portalSettingsTable.key, "session_start_date"));
      const sessionStartDate = sessionStartRow?.value?.trim() || "";
      const ageReferenceDate = isIsoCalendarDate(sessionStartDate) ? sessionStartDate : templeDate();
      const age = getAgeOnDate(dobDate, ageReferenceDate);
      if (age > MAX_STUDENT_AGE) throw new StudentSubjectsError(400, `Students must be ${MAX_STUDENT_AGE} years old or younger to register.`);
      for (const level of levelRows) {
        const minimumAge = getMinimumCourseAge(level.ageGroup);
        if (age < minimumAge) {
          throw new StudentSubjectsError(400, `Student must be at least ${minimumAge} years old on the session start date for this course (${level.ageGroup}).`);
        }
      }
      // A subject that needs a new payment must have its fee set in Course Management.
      const courseFeeDue = (levelId: number) => {
        const fee = configuredFee(levelRows.find(level => level.id === levelId)?.courseFee);
        if (fee === null) {
          throw new StudentSubjectsError(400, "One of the courses you chose has no fee set. Set the course fee in Course Management first.");
        }
        return fee.toFixed(2);
      };
      const withSection = currentDesired.filter(row => row.sectionId !== null);
      const sections = withSection.length ? await tx.select({
        id: courseSectionsTable.id, courseLevelId: courseSectionsTable.courseLevelId,
      }).from(courseSectionsTable).where(and(
        inArray(courseSectionsTable.id, withSection.map(row => row.sectionId!)),
        eq(courseSectionsTable.status, "Active"),
      )) : [];
      const sectionLevelMap = new Map(sections.map(row => [row.id, row.courseLevelId]));
      if (withSection.some(row => sectionLevelMap.get(row.sectionId!) !== row.courseLevelId)) {
        throw new StudentSubjectsError(400, "One of the sections you chose is no longer available for that level. Refresh the page and choose again.");
      }
      const existingByLevel = await tx.select({
        id: enrollmentsTable.id, courseLevelId: enrollmentsTable.courseLevelId,
        sectionId: enrollmentsTable.sectionId, status: enrollmentsTable.status, enrollDate: enrollmentsTable.enrollDate,
      }).from(enrollmentsTable).where(eq(enrollmentsTable.registrationId, registration.id)).for("update");
      const existingMap = new Map(existingByLevel.map(row => [row.courseLevelId, row]));
      if (currentDesired.some(row => existingMap.get(row.courseLevelId)?.status === "Completed")) {
        throw new StudentSubjectsError(409, "The student has already completed one of these levels, so it cannot be added again. Choose another level.");
      }
      const enrolledLevelIds = new Set(enrolledRows.map(row => row.courseLevelId));
      const fullClass = await fullClassMessage(tx, levelIds.filter(levelId => !enrolledLevelIds.has(levelId)), curriculumYearAliases(configuredYear.value));
      if (fullClass) throw new StudentSubjectsError(409, fullClass);
      const removed = mode === "change"
        ? enrolledRows.filter(row => !currentDesired.some(subject => subject.courseLevelId === row.courseLevelId)) : [];
      if (removed.length) {
        await tx.update(enrollmentsTable).set({ status: "Withdrawn" }).where(inArray(enrollmentsTable.id, removed.map(row => row.id)));
      }
      const levelMoves = await enrollmentsByNewLevel(tx, [...removed, ...existingByLevel.filter(row => row.status === "Withdrawn")], levelRows);
      for (const subject of currentDesired) {
        const old = existingMap.get(subject.courseLevelId);
        if (old?.status === "Enrolled") {
          if (old.sectionId !== subject.sectionId) await tx.update(enrollmentsTable)
            .set({ sectionId: subject.sectionId }).where(eq(enrollmentsTable.id, old.id));
          continue;
        }
        if (old?.status === "Withdrawn") {
          await tx.update(enrollmentsTable).set({ status: "Enrolled", sectionId: subject.sectionId })
            .where(eq(enrollmentsTable.id, old.id));
          const movedFrom = levelMoves.get(subject.courseLevelId);
          if (movedFrom && await moveCoursePayment(tx, movedFrom, old.id)) continue;
          const [payment] = await tx.select({ id: paymentsTable.id }).from(paymentsTable)
            .where(eq(paymentsTable.enrollmentId, old.id)).limit(1);
          if (!payment) await tx.insert(paymentsTable).values({
            enrollmentId: old.id,
            amountDue: courseFeeDue(subject.courseLevelId),
            amountPaid: "0.00", paymentStatus: "Pending", pendingReason: unpaidReason,
          });
          continue;
        }
        const [enrollment] = await tx.insert(enrollmentsTable).values({
          studentId: registration.studentId, registrationId: registration.id,
          courseLevelId: subject.courseLevelId, sectionId: subject.sectionId, enrollDate: templeDate(),
        }).returning({ id: enrollmentsTable.id });
        const movedFrom = levelMoves.get(subject.courseLevelId);
        if (movedFrom && await moveCoursePayment(tx, movedFrom, enrollment.id)) continue;
        await tx.insert(paymentsTable).values({
          enrollmentId: enrollment.id,
          amountDue: courseFeeDue(subject.courseLevelId),
          amountPaid: "0.00", paymentStatus: "Pending", pendingReason: unpaidReason,
        });
      }
      await tx.update(studentRegistrationsTable).set({ updatedAt: new Date() })
        .where(eq(studentRegistrationsTable.id, registration.id));
    });
    const fresh = await currentRegistrationSummary(req.params.code, memberNumber);
    if (!fresh) {
      res.status(404).json({ error: "This registration is no longer on file. Refresh the page." });
      return;
    }
    res.json(fresh);
  } catch (err) {
    if (err instanceof StudentSubjectsError) {
      res.status(err.statusCode).json({ error: err.message, code: err.code });
      return;
    }
    sendFailure(req, res, err, "The student's courses could not be changed.");
  }
});

// PATCH /api/admin/students/:code/subjects — replace current course registrations.
router.patch("/:code/subjects", async (req, res): Promise<void> => {
  if (!isSameOriginRequest(req)) {
    res.status(403).json({ error: WRONG_ORIGIN });
    return;
  }

  let admin;
  try {
    admin = await getVerifiedOfficeStaff(req);
  } catch (err) {
    sendFailure(req, res, err, "We could not check your sign-in.");
    return;
  }
  if (!admin) {
    res.status(401).json({ error: ADMIN_SIGN_IN });
    return;
  }

  const { subjects, expectedEnrollments, reason } = (req.body ?? {}) as {
    subjects?: unknown;
    expectedEnrollments?: unknown;
    reason?: unknown;
  };
  if (!Array.isArray(subjects) || !Array.isArray(expectedEnrollments)) {
    res.status(400).json({ error: EDITOR_OUT_OF_DATE });
    return;
  }
  const changeReason = typeof reason === "string" ? reason.trim() : "";
  if (!changeReason || changeReason.length > 500) {
    res.status(400).json({ error: "Enter the reason for this subject change (up to 500 characters)." });
    return;
  }
  const expectedSnapshot: { enrollmentId: number; courseLevelId: number; sectionId: number | null }[] = [];
  for (const row of expectedEnrollments) {
    if (
      row == null ||
      typeof row !== "object" ||
      Array.isArray(row) ||
      !Number.isSafeInteger((row as { enrollmentId?: unknown }).enrollmentId) ||
      (row as { enrollmentId: number }).enrollmentId < 1 ||
      !Number.isSafeInteger((row as { courseLevelId?: unknown }).courseLevelId) ||
      (row as { courseLevelId: number }).courseLevelId < 1 ||
      !("sectionId" in row) ||
      ((row as { sectionId?: unknown }).sectionId !== null &&
        (!Number.isSafeInteger((row as { sectionId?: unknown }).sectionId) ||
          (row as { sectionId: number }).sectionId < 1))
    ) {
      res.status(400).json({ error: EDITOR_OUT_OF_DATE });
      return;
    }
    expectedSnapshot.push({
      enrollmentId: (row as { enrollmentId: number }).enrollmentId,
      courseLevelId: (row as { courseLevelId: number }).courseLevelId,
      sectionId: (row as { sectionId: number | null }).sectionId,
    });
  }
  if (new Set(expectedSnapshot.map(row => row.enrollmentId)).size !== expectedSnapshot.length) {
    res.status(400).json({ error: EDITOR_OUT_OF_DATE });
    return;
  }
  if (new Set(expectedSnapshot.map(row => row.courseLevelId)).size !== expectedSnapshot.length) {
    res.status(400).json({ error: EDITOR_OUT_OF_DATE });
    return;
  }

  const desiredSubjects: { courseLevelId: number; sectionId: number | null }[] = [];
  for (const subject of subjects) {
    if (
      subject == null ||
      typeof subject !== "object" ||
      !Number.isSafeInteger((subject as { courseLevelId?: unknown }).courseLevelId) ||
      (subject as { courseLevelId: number }).courseLevelId < 1 ||
      !("sectionId" in subject) ||
      ((subject as { sectionId?: unknown }).sectionId !== null &&
        (!Number.isSafeInteger((subject as { sectionId?: unknown }).sectionId) ||
          (subject as { sectionId: number }).sectionId < 1))
    ) {
      res.status(400).json({ error: "Choose a level for each course." });
      return;
    }
    desiredSubjects.push({
      courseLevelId: (subject as { courseLevelId: number }).courseLevelId,
      sectionId: (subject as { sectionId: number | null }).sectionId,
    });
  }
  if (!desiredSubjects.length) {
    res.status(400).json({ error: keepOneCourse });
    return;
  }
  const desiredLevelIds = desiredSubjects.map(subject => subject.courseLevelId);
  if (new Set(desiredLevelIds).size !== desiredLevelIds.length) {
    res.status(400).json({ error: "The same level was chosen twice. Keep each course only once." });
    return;
  }

  try {
    const updated = await db.transaction(async tx => {
      const [student] = await tx
        .select({
          id: studentsTable.id,
          name: studentsTable.name,
          curriculumYear: studentsTable.curriculumYear,
        })
        .from(studentsTable)
        .where(eq(studentsTable.studentCode, req.params.code))
        .for("update");
      if (!student) throw new StudentSubjectsError(404, "This student is no longer on file. Refresh the page.");

      const [yearSetting] = await tx.select({ value: portalSettingsTable.value })
        .from(portalSettingsTable).where(eq(portalSettingsTable.key, "registration_curriculum_year"));
      const activeYear = yearSetting?.value?.trim() || "";
      const currentYearAliases = activeYear ? curriculumYearAliases(activeYear) : [];
      const [currentRegistration] = activeYear ? await tx.select({ id: studentRegistrationsTable.id })
        .from(studentRegistrationsTable)
        .where(and(
          eq(studentRegistrationsTable.studentId, student.id),
          inArray(studentRegistrationsTable.curriculumYear, currentYearAliases),
        )).limit(1).for("update") : [];
      // Subjects saved without a registration would belong to no year and never be shown. Registering
      // also applies the membership, age, policy and fee rules, so it cannot be skipped here.
      if (!currentRegistration) {
        throw new StudentSubjectsError(409, activeYear
          ? `${student.name} is not registered for ${activeYear} yet. Register the student for ${activeYear} and choose the courses there.`
          : "The registration curriculum year is not configured in Settings.");
      }
      const sessionEnrollmentCondition = eq(enrollmentsTable.registrationId, currentRegistration.id);
      const enrollmentRows = await tx
        .select({
          id: enrollmentsTable.id,
          courseLevelId: enrollmentsTable.courseLevelId,
          sectionId: enrollmentsTable.sectionId,
          status: enrollmentsTable.status,
        })
        .from(enrollmentsTable)
        .where(sessionEnrollmentCondition);
      const currentEnrolled = enrollmentRows.filter(row => row.status === "Enrolled");
      const currentSnapshot = currentEnrolled
        .map(row => ({
          enrollmentId: row.id,
          courseLevelId: row.courseLevelId,
          sectionId: row.sectionId,
        }))
        .sort((a, b) => a.enrollmentId - b.enrollmentId);
      const expectedSorted = expectedSnapshot.slice().sort((a, b) => a.enrollmentId - b.enrollmentId);
      if (
        currentSnapshot.length !== expectedSorted.length ||
        currentSnapshot.some((row, i) =>
          row.enrollmentId !== expectedSorted[i].enrollmentId ||
          row.courseLevelId !== expectedSorted[i].courseLevelId ||
          row.sectionId !== expectedSorted[i].sectionId
        )
      ) {
        throw new StudentSubjectsError(409, EDITOR_OUT_OF_DATE, "records-changed");
      }

      const levelRows = desiredLevelIds.length
        ? await tx
          .select({
            id: courseLevelsTable.id,
            courseId: courseLevelsTable.courseId,
            courseFee: coursesTable.fee,
          })
          .from(courseLevelsTable)
          .innerJoin(coursesTable, eq(coursesTable.id, courseLevelsTable.courseId))
          .where(and(
            inArray(courseLevelsTable.id, desiredLevelIds),
            eq(courseLevelsTable.status, "Active"),
            isNull(coursesTable.archivedAt),
          ))
        : [];
      if (levelRows.length !== desiredLevelIds.length) {
        throw new StudentSubjectsError(400, "One of the levels you chose is no longer offered. Refresh the page and choose again.");
      }
      if (new Set(levelRows.map(row => row.courseId)).size !== levelRows.length) {
        throw new StudentSubjectsError(400, "A student can be in only one level of each course. Keep one level per course.");
      }

      const requestedSections = desiredSubjects.filter(subject => subject.sectionId !== null);
      if (requestedSections.length) {
        const sections = await tx
          .select({
            id: courseSectionsTable.id,
            courseLevelId: courseSectionsTable.courseLevelId,
          })
          .from(courseSectionsTable)
          .where(and(
            inArray(courseSectionsTable.id, requestedSections.map(subject => subject.sectionId!)),
            eq(courseSectionsTable.status, "Active"),
          ));
        const sectionLevels = new Map(sections.map(section => [section.id, section.courseLevelId]));
        for (const subject of requestedSections) {
          if (sectionLevels.get(subject.sectionId!) !== subject.courseLevelId) {
            throw new StudentSubjectsError(400, "One of the sections you chose is no longer available for that level. Refresh the page and choose again.");
          }
        }
      }

      const existingByLevel = new Map(enrollmentRows.map(row => [row.courseLevelId, row]));
      for (const levelId of desiredLevelIds) {
        if (existingByLevel.get(levelId)?.status === "Completed") {
          throw new StudentSubjectsError(409, "The student has already completed one of these levels, so it cannot be added again. Choose another level.");
        }
      }

      const unchanged = desiredSubjects.length === currentEnrolled.length &&
        desiredSubjects.every(subject => {
          const current = currentEnrolled.find(row => row.courseLevelId === subject.courseLevelId);
          return current?.sectionId === subject.sectionId;
        });
      if (unchanged) {
        return currentEnrolled.map(row => ({
          enrollmentId: row.id,
          courseLevelId: row.courseLevelId,
          sectionId: row.sectionId,
        }));
      }

      const fullClass = await fullClassMessage(
        tx, desiredLevelIds.filter(levelId => !currentEnrolled.some(row => row.courseLevelId === levelId)), currentYearAliases,
      );
      if (fullClass) throw new StudentSubjectsError(409, fullClass);
      const removed = currentEnrolled.filter(row => !desiredLevelIds.includes(row.courseLevelId));
      if (removed.length) {
        await tx.update(enrollmentsTable).set({ status: "Withdrawn" }).where(inArray(enrollmentsTable.id, removed.map(row => row.id)));
      }
      const levelMoves = await enrollmentsByNewLevel(tx, [...removed, ...enrollmentRows.filter(row => row.status === "Withdrawn")], levelRows);

      const withdrawnPaymentIds = enrollmentRows
        .filter(row => row.status === "Withdrawn" && desiredLevelIds.includes(row.courseLevelId))
        .map(row => row.id);
      const existingPayments = withdrawnPaymentIds.length
        ? await tx
          .select({
            enrollmentId: paymentsTable.enrollmentId,
          })
          .from(paymentsTable)
          .where(inArray(paymentsTable.enrollmentId, withdrawnPaymentIds))
        : [];
      const paymentEnrollmentIds = new Set(existingPayments.map(payment => payment.enrollmentId));
      const paymentNeededLevels = desiredSubjects.filter(subject => {
        const existing = existingByLevel.get(subject.courseLevelId);
        return !existing || (existing.status === "Withdrawn" && !paymentEnrollmentIds.has(existing.id));
      });
      // A new subject must have its own configured course fee; fees are never assumed.
      if (paymentNeededLevels.some(subject => levelRows.find(level => level.id === subject.courseLevelId)?.courseFee == null)) {
        throw new StudentSubjectsError(400, "One of the courses you chose has no fee set. Set the course fee in Course Management first.");
      }

      const feeForLevel = (levelId: number) => {
        const courseFee = levelRows.find(level => level.id === levelId)?.courseFee;
        return courseFee!;
      };
      const today = templeDate();
      for (const subject of desiredSubjects) {
        const existing = existingByLevel.get(subject.courseLevelId);
        if (existing?.status === "Enrolled") {
          if (existing.sectionId !== subject.sectionId) {
            await tx.update(enrollmentsTable)
              .set({ sectionId: subject.sectionId })
              .where(eq(enrollmentsTable.id, existing.id));
          }
          continue;
        }
        if (existing?.status === "Withdrawn") {
          await tx.update(enrollmentsTable)
            .set({ status: "Enrolled", sectionId: subject.sectionId })
            .where(eq(enrollmentsTable.id, existing.id));
          const movedFrom = levelMoves.get(subject.courseLevelId);
          if (movedFrom && await moveCoursePayment(tx, movedFrom, existing.id)) continue;
          if (!paymentEnrollmentIds.has(existing.id)) {
            await tx.insert(paymentsTable).values({
              enrollmentId: existing.id,
              amountDue: feeForLevel(subject.courseLevelId),
              amountPaid: "0.00",
              paymentStatus: "Pending",
            });
          }
          continue;
        }

        const [enrollment] = await tx.insert(enrollmentsTable).values({
          studentId: student.id,
          registrationId: currentRegistration.id,
          courseLevelId: subject.courseLevelId,
          sectionId: subject.sectionId,
          enrollDate: today,
        }).returning({ id: enrollmentsTable.id });
        const movedFrom = levelMoves.get(subject.courseLevelId);
        if (movedFrom && await moveCoursePayment(tx, movedFrom, enrollment.id)) continue;
        await tx.insert(paymentsTable).values({
          enrollmentId: enrollment.id,
          amountDue: feeForLevel(subject.courseLevelId),
          amountPaid: "0.00",
          paymentStatus: "Pending",
        });
      }

      const after = await tx
        .select({
          id: enrollmentsTable.id,
          courseLevelId: enrollmentsTable.courseLevelId,
          sectionId: enrollmentsTable.sectionId,
        })
        .from(enrollmentsTable)
        .where(and(
          sessionEnrollmentCondition,
          eq(enrollmentsTable.status, "Enrolled"),
        ));
      const beforeValue = currentEnrolled.map(row => ({
        enrollmentId: row.id,
        courseLevelId: row.courseLevelId,
        sectionId: row.sectionId,
      }));
      const afterValue = after.map(row => ({
        enrollmentId: row.id,
        courseLevelId: row.courseLevelId,
        sectionId: row.sectionId,
      }));
      await tx.insert(auditLogsTable).values({
        adminUserId: admin.id,
        adminName: admin.name,
        userRole: admin.role,
        moduleName: "Student Registration",
        actionType: "Edit",
        entityName: student.name,
        entityId: req.params.code,
        previousValue: JSON.stringify(beforeValue),
        newValue: JSON.stringify({ subjects: afterValue, reason: changeReason }),
        curriculumYear: activeYear,
        ipAddress: req.socket?.remoteAddress ?? null,
        userAgent: req.get("user-agent") ?? null,
        createdAt: new Date(),
      });
      return afterValue;
    });

    res.json({ success: true, enrollments: updated });
  } catch (err) {
    if (err instanceof StudentSubjectsError) {
      res.status(err.statusCode).json({ error: err.message, code: err.code });
      return;
    }
    sendFailure(req, res, err, "The student's courses could not be changed.");
  }
});

// PATCH /api/admin/students/:code — edit student details
router.patch("/:code", async (req, res) => {
  if (!await requireOfficeStaff(req, res)) return;
  try {
    const { code } = req.params;
    const {
      firstName, lastName, dob, grade, curriculumYear, isNewStudent,
      motherName, motherPhone, motherEmail,
      fatherName, fatherPhone, fatherEmail,
      address,
    } = req.body as {
      firstName?: string; lastName?: string;
      dob?: string; grade?: string; curriculumYear?: string; isNewStudent?: boolean;
      motherName?: string; motherPhone?: string; motherEmail?: string;
      fatherName?: string; fatherPhone?: string; fatherEmail?: string;
      address?: string;
    };

    const [existing] = await db
      .select({
        id: studentsTable.id, name: studentsTable.name,
        dob: studentsTable.dob, grade: studentsTable.grade,
        curriculumYear: studentsTable.curriculumYear, isNewStudent: studentsTable.isNewStudent,
        motherName: studentsTable.motherName, motherPhone: studentsTable.motherPhone, motherEmail: studentsTable.motherEmail,
        fatherName: studentsTable.fatherName, fatherPhone: studentsTable.fatherPhone, fatherEmail: studentsTable.fatherEmail,
        address: studentsTable.address,
      })
      .from(studentsTable)
      .where(eq(studentsTable.studentCode, code));

    if (!existing) return sendGone(res, "student");

    const updates: Record<string, unknown> = {};

    // Name update
    if (firstName !== undefined || lastName !== undefined) {
      const parts = existing.name.split(" ");
      const currentFirst = parts[0] ?? "";
      const currentLast  = parts.slice(1).join(" ");
      const newFirst = firstName?.trim() ?? currentFirst;
      const newLast  = lastName?.trim()  ?? currentLast;
      updates.name = `${newFirst} ${newLast}`.trim();
    }
    if (dob             !== undefined) updates.dob            = dob || null;
    if (grade           !== undefined) updates.grade          = grade || null;
    if (curriculumYear  !== undefined) updates.curriculumYear = curriculumYear || null;
    if (isNewStudent    !== undefined) updates.isNewStudent   = isNewStudent;
    if (motherName      !== undefined) updates.motherName     = motherName.trim() || null;
    if (motherPhone     !== undefined) updates.motherPhone    = motherPhone.trim() || null;
    if (motherEmail     !== undefined) updates.motherEmail    = motherEmail.trim() || null;
    if (fatherName      !== undefined) updates.fatherName     = fatherName.trim() || null;
    if (fatherPhone     !== undefined) updates.fatherPhone    = fatherPhone.trim() || null;
    if (fatherEmail     !== undefined) updates.fatherEmail    = fatherEmail.trim() || null;
    if (address         !== undefined) updates.address        = address.trim() || null;

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ error: "Nothing was changed. Edit at least one detail before saving." });
    }

    // Build previousValue using only the fields that are being changed
    const previousValue: Record<string, unknown> = {};
    for (const key of Object.keys(updates)) {
      previousValue[key] = (existing as Record<string, unknown>)[key] ?? null;
    }

    await db.update(studentsTable).set(updates).where(eq(studentsTable.id, existing.id));
    await writeAudit(req, {
      moduleName:     "Student Registration",
      actionType:     "Edit",
      entityName:     existing.name,
      entityId:       code,
      previousValue,
      newValue:       updates,
      curriculumYear: (updates.curriculumYear ?? existing.curriculumYear) as string | null,
    });
    res.json({ success: true });
  } catch (err) {
    sendFailure(req, res, err, "The student's details could not be saved.");
  }
});

// PATCH /api/admin/students/:code/status — single activate/deactivate
router.patch("/:code/status", async (req, res) => {
  if (!await requireOfficeStaff(req, res)) return;
  try {
    const { isActive } = req.body as { isActive: boolean };
    const [existing] = await db
      .select({ id: studentsTable.id })
      .from(studentsTable)
      .where(eq(studentsTable.studentCode, req.params.code));
    if (!existing) return sendGone(res, "student");
    await db.update(studentsTable).set({ isActive }).where(eq(studentsTable.id, existing.id));
    await writeAudit(req, {
      moduleName: "Student Registration",
      actionType: "Edit",
      entityName: req.params.code,
      entityId:   req.params.code,
      newValue:   { isActive },
    });
    res.json({ success: true });
  } catch (err) {
    sendFailure(req, res, err, "The student's status could not be changed.");
  }
});

// Who received a payment: set when an admin marks it Paid, cleared when it is no longer Paid.
function receivedStamp(admin: VerifiedOfficeStaff, paymentStatus: string | undefined) {
  if (paymentStatus === undefined) return {};
  if (paymentStatus !== "Paid") return { receivedByAdminId: null, receivedByAdminName: null, receivedAt: null };
  return { receivedByAdminId: admin.id, receivedByAdminName: admin.name, receivedAt: new Date() };
}

// PATCH /api/admin/students/payments/:enrollmentId — update payment details
router.patch("/payments/:enrollmentId", async (req, res) => {
  if (!isSameOriginRequest(req)) return res.status(403).json({ error: WRONG_ORIGIN });
  if (!await requireOfficeStaff(req, res)) return;
  try {
    const enrollmentId = parseInt(req.params.enrollmentId);
    if (isNaN(enrollmentId)) return res.status(400).json({ error: "This course registration could not be found. Refresh the page and try again." });

    const { amountDue, amountPaid, paymentStatus, paymentMethod, receiptId, paymentDate } = req.body as {
      amountDue?:     number;
      amountPaid?:    number;
      paymentStatus?: "Paid" | "Pending" | "Overdue";
      paymentMethod?: string | null;
      receiptId?:     string | null;
      paymentDate?:   string | null;
    };

    const [existing] = await db
      .select({ id: paymentsTable.id })
      .from(paymentsTable)
      .where(eq(paymentsTable.enrollmentId, enrollmentId));
    if (!existing) return sendGone(res, "payment record");

    const updates: Record<string, unknown> = {};
    if (amountDue     !== undefined) updates.amountDue     = String(amountDue);
    if (amountPaid    !== undefined) updates.amountPaid    = String(amountPaid);
    if (paymentStatus !== undefined) updates.paymentStatus = paymentStatus;
    if (paymentStatus === "Paid") updates.pendingReason = null;
    if (paymentMethod !== undefined) updates.paymentMethod = paymentMethod || null;
    if (receiptId     !== undefined) updates.receiptId     = receiptId     || null;
    if (paymentDate   !== undefined) updates.paymentDate   = paymentDate   || null;

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ error: "Nothing was changed. Edit at least one detail before saving." });
    }
    const admin = await getVerifiedOfficeStaff(req);
    if (!admin) return res.status(401).json({ error: ADMIN_SIGN_IN });
    const stamp = receivedStamp(admin, paymentStatus);

    await db.update(paymentsTable).set({ ...updates, ...stamp }).where(eq(paymentsTable.id, existing.id));
    await writeAudit(req, {
      moduleName: "Student Registration",
      actionType: "Edit",
      entityName: `Payment — enrollment #${enrollmentId}`,
      entityId:   String(enrollmentId),
      newValue:   { ...updates, ...(paymentStatus === "Paid" ? { receivedBy: admin.name } : {}) },
      actor:      { name: admin.name, role: admin.role },
    });
    res.json({ success: true });
  } catch (err) {
    sendFailure(req, res, err, "The payment could not be saved.");
  }
});

// PATCH /api/admin/students/fees/:feeId — (admin) record payment of a one-time student fee
router.patch("/fees/:feeId", async (req, res) => {
  if (!isSameOriginRequest(req)) return res.status(403).json({ error: WRONG_ORIGIN });
  if (!await requireOfficeStaff(req, res)) return;
  try {
    const feeId = parseInt(req.params.feeId);
    if (isNaN(feeId)) return res.status(400).json({ error: "This fee could not be found. Refresh the page and try again." });
    const { amountDue, amountPaid, paymentStatus, paymentMethod, receiptId, paymentDate } = req.body as {
      amountDue?: number; amountPaid?: number; paymentStatus?: "Paid" | "Pending" | "Overdue";
      paymentMethod?: string | null; receiptId?: string | null; paymentDate?: string | null;
    };
    const updates: Partial<typeof studentFeesTable.$inferInsert> = {};
    if (amountDue !== undefined) updates.amountDue = String(amountDue);
    if (amountPaid !== undefined) updates.amountPaid = String(amountPaid);
    if (paymentStatus !== undefined) updates.paymentStatus = paymentStatus;
    if (paymentStatus === "Paid") updates.pendingReason = null;
    if (paymentMethod !== undefined) updates.paymentMethod = paymentMethod || null;
    if (receiptId !== undefined) updates.receiptId = receiptId || null;
    if (paymentDate !== undefined) updates.paymentDate = paymentDate || null;
    const admin = await getVerifiedOfficeStaff(req);
    if (!admin) return res.status(401).json({ error: ADMIN_SIGN_IN });
    const stamp = receivedStamp(admin, paymentStatus);
    const [fee] = await db.update(studentFeesTable).set({ ...updates, ...stamp }).where(eq(studentFeesTable.id, feeId)).returning();
    if (!fee) return sendGone(res, "fee");
    await writeAudit(req, {
      moduleName: "Student Registration",
      actionType: "Edit",
      entityName: `Student fee #${feeId} (${fee.feeType})`,
      entityId: feeId,
      newValue: { ...updates, ...(paymentStatus === "Paid" ? { receivedBy: admin.name } : {}) },
      actor: { name: admin.name, role: admin.role },
    });
    res.json(fee);
  } catch (err) {
    sendFailure(req, res, err, "The fee payment could not be saved.");
  }
});

// PATCH /api/admin/students/enrollments/:id/section
router.patch("/enrollments/:id/section", async (req, res): Promise<void> => {
  if (!isSameOriginRequest(req)) {
    res.status(403).json({ error: WRONG_ORIGIN });
    return;
  }

  let admin;
  try {
    admin = await getVerifiedOfficeStaff(req);
  } catch (err) {
    sendFailure(req, res, err, "We could not check your sign-in.");
    return;
  }
  if (!admin) {
    res.status(401).json({ error: ADMIN_SIGN_IN });
    return;
  }

  const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  if (!/^[1-9]\d*$/.test(rawId)) {
    res.status(400).json({ error: "This course registration could not be found. Refresh the page and try again." });
    return;
  }
  const enrollmentId = Number(rawId);
  if (!Number.isSafeInteger(enrollmentId)) {
    res.status(400).json({ error: "This course registration could not be found. Refresh the page and try again." });
    return;
  }

  const body = req.body ?? {};
  if (!Object.prototype.hasOwnProperty.call(body, "sectionId")) {
    res.status(400).json({ error: "Choose a section from the list." });
    return;
  }
  const sectionIdValue: unknown = body.sectionId;
  if (
    sectionIdValue !== null &&
    (typeof sectionIdValue !== "number" || !Number.isSafeInteger(sectionIdValue) || sectionIdValue < 1)
  ) {
    res.status(400).json({ error: "Choose a section from the list." });
    return;
  }
  const sectionId = sectionIdValue as number | null;

  try {
    const result = await db.transaction(async tx => {
      // Discover the parent first, then use the same student → enrollment lock order as subjects edits.
      const [initialEnrollment] = await tx
        .select({ studentId: enrollmentsTable.studentId })
        .from(enrollmentsTable)
        .where(eq(enrollmentsTable.id, enrollmentId));
      if (!initialEnrollment) throw new StudentSubjectsError(404, "This course registration is no longer on file. Refresh the page.");

      const [student] = await tx
        .select({ id: studentsTable.id })
        .from(studentsTable)
        .where(eq(studentsTable.id, initialEnrollment.studentId))
        .for("update");
      if (!student) throw new StudentSubjectsError(404, "This student is no longer on file. Refresh the page.");

      const [enrollment] = await tx
        .select({
          studentId: enrollmentsTable.studentId,
          courseLevelId: enrollmentsTable.courseLevelId,
          status: enrollmentsTable.status,
          sectionId: enrollmentsTable.sectionId,
        })
        .from(enrollmentsTable)
        .where(eq(enrollmentsTable.id, enrollmentId))
        .for("update");
      if (!enrollment || enrollment.studentId !== student.id) {
        throw new StudentSubjectsError(404, "This course registration is no longer on file. Refresh the page.");
      }
      if (enrollment.status !== "Enrolled") {
        throw new StudentSubjectsError(409, "This student is not currently enrolled in this course, so a section cannot be chosen.");
      }

      if (sectionId != null) {
        const [section] = await tx
          .select({
            courseLevelId: courseSectionsTable.courseLevelId,
            status: courseSectionsTable.status,
          })
          .from(courseSectionsTable)
          .where(eq(courseSectionsTable.id, sectionId));
        if (!section || section.status !== "Active") {
          throw new StudentSubjectsError(400, "This section is no longer available. Refresh the page and choose another.");
        }
        if (section.courseLevelId !== enrollment.courseLevelId) {
          throw new StudentSubjectsError(400, "This section belongs to a different level. Choose a section of the student's own level.");
        }
      }

      if (enrollment.sectionId === sectionId) {
        return { changed: false };
      }

      const [updated] = await tx.update(enrollmentsTable)
        .set({ sectionId: sectionId ?? null })
        .where(eq(enrollmentsTable.id, enrollmentId))
        .returning({
          id: enrollmentsTable.id,
          courseLevelId: enrollmentsTable.courseLevelId,
          sectionId: enrollmentsTable.sectionId,
          status: enrollmentsTable.status,
        });
      await tx.insert(auditLogsTable).values({
        adminUserId: admin.id,
        adminName: admin.name,
        userRole: admin.role,
        moduleName: "Student Registration",
        actionType: "Edit",
        entityName: `Enrollment #${enrollmentId}`,
        entityId: String(enrollmentId),
        previousValue: JSON.stringify({
          enrollmentId,
          courseLevelId: enrollment.courseLevelId,
          sectionId: enrollment.sectionId,
          status: enrollment.status,
        }),
        newValue: JSON.stringify({
          enrollmentId: updated.id,
          courseLevelId: updated.courseLevelId,
          sectionId: updated.sectionId,
          status: updated.status,
        }),
        ipAddress: req.socket?.remoteAddress ?? null,
        userAgent: req.get("user-agent") ?? null,
        createdAt: new Date(),
      });
      return { changed: true };
    });
    res.json({ success: true, changed: result.changed });
  } catch (err) {
    if (err instanceof StudentSubjectsError) {
      res.status(err.statusCode).json({ error: err.message, code: err.code });
      return;
    }
    sendFailure(req, res, err, "The student's section could not be changed.");
  }
});

export default router;
