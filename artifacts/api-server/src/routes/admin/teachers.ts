import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import {
  teachersTable,
  portalUsersTable,
  sectionAssignmentsTable,
  courseSectionsTable,
  courseLevelsTable,
  coursesTable,
  teacherAssignmentsTable,
  adminUsersTable,
} from "@workspace/db/schema";
import { and, eq, sql, isNotNull } from "drizzle-orm";
import { randomInt } from "node:crypto";
import bcrypt from "bcryptjs";
import { writeAudit } from "../../lib/audit";
import { isValidMemberEmail } from "../../lib/member-phone";
import { staffOf, type Staff } from "../../lib/staff-session";
import { sendFailure, sendGone } from "../../lib/failure";

function generatePin(): string {
  return String(randomInt(1000, 10000));
}

const router: IRouter = Router();

const digits = (value: string | null | undefined) => (value ?? "").replace(/\D/g, "");
const invalidEmail = "Enter a valid email address. Sign-in codes are sent to it.";
const outsideCourse = "You can manage only staff who work in your course and no other. Ask an administrator.";

/** The courses each staff member works in, by course or section assignment. */
async function coursesByTeacher(): Promise<Map<number, Set<number>>> {
  const [byCourse, bySection] = await Promise.all([
    db.select({ teacherId: teacherAssignmentsTable.teacherId, courseId: teacherAssignmentsTable.courseId }).from(teacherAssignmentsTable),
    db.select({ teacherId: sectionAssignmentsTable.teacherId, courseId: courseLevelsTable.courseId })
      .from(sectionAssignmentsTable)
      .innerJoin(courseSectionsTable, eq(courseSectionsTable.id, sectionAssignmentsTable.sectionId))
      .innerJoin(courseLevelsTable, eq(courseLevelsTable.id, courseSectionsTable.courseLevelId)),
  ]);
  const result = new Map<number, Set<number>>();
  for (const { teacherId, courseId } of [...byCourse, ...bySection]) {
    if (!result.has(teacherId)) result.set(teacherId, new Set());
    result.get(teacherId)!.add(courseId);
  }
  return result;
}

/**
 * Whom a staff member may edit or give a new PIN. Admins: everyone. Coordinators: people who work in
 * their course and in no other, so they never gain a say over another course's teacher.
 */
async function manageable(staff: Staff): Promise<(teacherId: number) => boolean> {
  if (staff.isAdmin) return () => true;
  const own = staff.assignedCourseId;
  if (own === null) return () => false;
  const courses = await coursesByTeacher();
  return teacherId => {
    const works = courses.get(teacherId);
    return works?.size === 1 && works.has(own);
  };
}

// Build the full teacher list — combines section_assignments (specific section
// assignments) and teacher_assignments (course-level assignments) so something
// is always shown even before sections are individually assigned.
async function buildTeacherList() {
  const teachers = await db.select().from(teachersTable).orderBy(teachersTable.id);

  // Build set of teacher ids that are auto-linked to coordinator accounts
  const coordinatorRows = await db
    .select({ linkedTeacherId: adminUsersTable.linkedTeacherId })
    .from(adminUsersTable)
    .where(isNotNull(adminUsersTable.linkedTeacherId));
  const coordinatorLinkedIds = new Set(coordinatorRows.map((r) => r.linkedTeacherId!));

  // Fetch portal login data for last login timestamp (keyed by phone)
  const portalUsers = await db
    .select({ phone: portalUsersTable.phone, lastLoginAt: portalUsersTable.lastLoginAt, role: portalUsersTable.role })
    .from(portalUsersTable);
  const lastLoginByPhone = new Map(portalUsers.map((p) => [p.phone, p.lastLoginAt ?? null]));

  // Section-level assignments (Course Management UI)
  const sectionRows = await db
    .select({
      teacherId:   sectionAssignmentsTable.teacherId,
      role:        sectionAssignmentsTable.role,
      sectionId:   courseSectionsTable.id,
      sectionName: courseSectionsTable.sectionName,
      schedule:    coursesTable.schedule,   // a section meets at its course's class timing
      levelName:   courseLevelsTable.className,
      courseName:  coursesTable.name,
      courseId:    coursesTable.id,
    })
    .from(sectionAssignmentsTable)
    .leftJoin(courseSectionsTable, eq(sectionAssignmentsTable.sectionId, courseSectionsTable.id))
    .leftJoin(courseLevelsTable,   eq(courseSectionsTable.courseLevelId,  courseLevelsTable.id))
    .leftJoin(coursesTable,        eq(courseLevelsTable.courseId,          coursesTable.id));

  // Course-level assignments (teacher_assignments table)
  const courseRows = await db
    .select({
      teacherId:  teacherAssignmentsTable.teacherId,
      courseId:   teacherAssignmentsTable.courseId,
      courseName: coursesTable.name,
    })
    .from(teacherAssignmentsTable)
    .leftJoin(coursesTable, eq(teacherAssignmentsTable.courseId, coursesTable.id));

  // Build a lookup: id → name for all teachers
  const nameById = new Map(teachers.map((t) => [t.id, t.name]));

  return teachers.map((t) => {
    const mySectionRows = sectionRows.filter((r) => r.teacherId === t.id);

    // Courses already covered by section-level assignments
    const sectionCourseIds = new Set(mySectionRows.map((r) => r.courseId).filter(Boolean));

    // Course-level rows for courses NOT already represented in section assignments
    const myCourseRows = courseRows.filter(
      (r) => r.teacherId === t.id && r.courseId !== null && !sectionCourseIds.has(r.courseId)
    );

    const allCourseNames = [
      ...new Set([
        ...mySectionRows.map((r) => r.courseName),
        ...myCourseRows.map((r) => r.courseName),
      ].filter(Boolean)),
    ] as string[];

    // Combine into a single assignments array for display
    const assignments = [
      ...mySectionRows.map((r) => ({
        sectionId:   r.sectionId,
        sectionName: r.sectionName,
        schedule:    r.schedule   ?? null,
        levelName:   r.levelName,
        courseName:  r.courseName,
        role:        r.role,
      })),
      // Course-level entries shown without section/level detail
      ...myCourseRows.map((r) => ({
        sectionId:   null as number | null,
        sectionName: null as string | null,
        schedule:    null as string | null,
        levelName:   null as string | null,
        courseName:  r.courseName,
        role:        "lead",
      })),
    ];

    // For Teacher rows: which assistant is paired
    const assistantName = t.assistantId ? (nameById.get(t.assistantId) ?? null) : null;

    // For Assistant rows: which teacher they are paired with
    const linkedTeacher = teachers.find(
      (other) => other.category !== "Assistant" && other.assistantId === t.id
    );

    const cleanPhone = (t.phone ?? "").replace(/\D/g, "");

    return {
      id:                  t.id,
      name:                t.name,
      email:               t.email,
      phone:               t.phone ?? "",
      category:            t.category,
      status:              t.status,
      assistantId:         t.assistantId ?? null,
      assistantName,
      linkedTeacherId:     linkedTeacher?.id   ?? null,
      linkedTeacherName:   linkedTeacher?.name ?? null,
      isCoordinatorLinked: coordinatorLinkedIds.has(t.id),
      courseNames:         allCourseNames,
      assignments,
      curriculumYear:      t.curriculumYear ?? null,
      lastLoginAt:         cleanPhone ? (lastLoginByPhone.get(cleanPhone) ?? null) : null,
    };
  });
}

// GET /api/admin/teachers
router.get("/", async (req, res) => {
  try {
    const staff = staffOf(req)!;
    const list = await buildTeacherList();
    // Teachers and operations managers get names and courses, not colleagues' contact details.
    if (!staff.isAdmin && staff.role !== "course_coordinator") {
      return res.json(list.map(({ id, name, category, status, courseNames, email }) =>
        ({ id, name, category, status, courseNames, canMessage: !!email?.trim() })));
    }
    const canManage = await manageable(staff);
    return res.json(list.map(teacher => ({ ...teacher, canMessage: !!teacher.email?.trim(), canManage: canManage(teacher.id) })));
  } catch (err) {
    return sendFailure(req, res, err, "The staff list could not be loaded.");
  }
});

// GET /api/admin/teachers/assistants
router.get("/assistants", async (req, res) => {
  try {
    const rows = await db
      .select({ id: teachersTable.id, name: teachersTable.name })
      .from(teachersTable)
      .where(eq(teachersTable.category, "Assistant"))
      .orderBy(teachersTable.name);
    res.json(rows);
  } catch (err) {
    sendFailure(req, res, err, "The list of assistants could not be loaded.");
  }
});

/** Says who already uses this email or phone. Both sign a person in, so neither can be shared. */
async function staffConflict(email: string, cleanPhone: string, exceptId?: number): Promise<string | null> {
  const others = (await db.select({ id: teachersTable.id, name: teachersTable.name, email: teachersTable.email, phone: teachersTable.phone })
    .from(teachersTable)).filter(teacher => teacher.id !== exceptId);
  const sameEmail = email && others.find(teacher => teacher.email.trim().toLowerCase() === email.trim().toLowerCase());
  if (sameEmail) return `${sameEmail.name} already uses this email address. Each staff member needs their own, because the sign-in code is sent to it.`;
  const samePhone = cleanPhone && others.find(teacher => digits(teacher.phone) === cleanPhone);
  if (samePhone) return `${samePhone.name} already uses this phone number. Each staff member needs their own, because it is used to sign in.`;
  return null;
}

// POST /api/admin/teachers
// Body: { name, email, phone, category, assistantId?, linkedTeacherId?, curriculumYear? }
// Also creates / upserts a portal_users login entry with a fresh 4-digit PIN.
router.post("/", async (req, res) => {
  try {
    const { name, email, phone, category, assistantId, linkedTeacherId, curriculumYear } = req.body;

    if (!name?.trim())  return res.status(400).json({ error: "Enter a name." });
    if (!email?.trim()) return res.status(400).json({ error: "Enter an email address. The sign-in code is sent to it." });
    if (!phone?.trim()) return res.status(400).json({ error: "Enter a phone number. It is used to sign in." });
    if (!isValidMemberEmail(email)) return res.status(400).json({ error: invalidEmail });

    const cleanPhone    = phone.trim().replace(/\D/g, "");
    const isAssistant   = category === "Assistant";
    const parsedAssistantId = !isAssistant && assistantId ? parseInt(assistantId) : null;
    const conflict = await staffConflict(email, cleanPhone);
    if (conflict) return res.status(409).json({ error: conflict });

    const [teacher] = await db
      .insert(teachersTable)
      .values({
        name:           name.trim(),
        email:          email.trim(),
        phone:          phone.trim(),
        category:       category || "Teacher",
        status:         "Active",
        assistantId:    parsedAssistantId,
        curriculumYear: curriculumYear?.trim() || null,
      })
      .returning();

    // If creating an assistant and a teacher was selected, update that teacher's assistantId
    if (isAssistant && linkedTeacherId) {
      await db
        .update(teachersTable)
        .set({ assistantId: teacher.id })
        .where(eq(teachersTable.id, parseInt(linkedTeacherId)));
    }

    // Create (or replace) the portal login entry for this staff member
    const pin     = generatePin();
    const pinHash = await bcrypt.hash(pin, 10);
    const role    = isAssistant ? "assistant" : "teacher";

    await db
      .insert(portalUsersTable)
      .values({ name: name.trim(), phone: cleanPhone, pinHash, role })
      .onConflictDoUpdate({
        target: portalUsersTable.phone,
        set:    { name: name.trim(), pinHash, role },
      });

    const result = {
      ...(await buildTeacherList()).find((t) => t.id === teacher.id),
      generatedPin: pin,
    };
    await writeAudit(req, {
      moduleName: "Staff Management",
      actionType: "Add",
      entityName: name.trim(),
      entityId:   teacher.id,
      newValue:   { name: name.trim(), email: email.trim(), phone: phone.trim(), category: category || "Teacher" },
    });
    res.json(result);
  } catch (err) {
    sendFailure(req, res, err, "The staff member could not be added.");
  }
});

// GET /api/admin/teachers/:id/course-assignments — returns courseIds assigned via teacher_assignments
router.get("/:id/course-assignments", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const rows = await db
      .select({ courseId: teacherAssignmentsTable.courseId })
      .from(teacherAssignmentsTable)
      .where(eq(teacherAssignmentsTable.teacherId, id));
    res.json(rows.map((r) => r.courseId));
  } catch (err) {
    sendFailure(req, res, err, "The course assignments could not be loaded.");
  }
});

// PUT /api/admin/teachers/:id/course-assignments — replaces all teacher_assignments for this teacher
// Body: { courseIds: number[] }
router.put("/:id/course-assignments", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const courseIds: number[] = Array.isArray(req.body.courseIds) ? req.body.courseIds.map(Number) : [];

    // Coordinators add or remove their own course only; the teacher's other courses are kept.
    const staff = staffOf(req)!;
    if (!staff.isAdmin) {
      const ownCourse = staff.assignedCourseId;
      const current = await db.select({ courseId: teacherAssignmentsTable.courseId })
        .from(teacherAssignmentsTable).where(eq(teacherAssignmentsTable.teacherId, id));
      const kept = new Set(current.map(row => row.courseId));
      if (ownCourse === null || courseIds.some(courseId => courseId !== ownCourse && !kept.has(courseId))) {
        return res.status(403).json({ error: "You can assign staff to your own course only." });
      }
      const wanted = courseIds.includes(ownCourse);
      if (wanted && !kept.has(ownCourse)) {
        await db.insert(teacherAssignmentsTable).values({ teacherId: id, courseId: ownCourse, levelFrom: 1, levelTo: 99 });
      } else if (!wanted) {
        await db.delete(teacherAssignmentsTable)
          .where(and(eq(teacherAssignmentsTable.teacherId, id), eq(teacherAssignmentsTable.courseId, ownCourse)));
      }
      return res.json({ success: true });
    }

    // Delete existing assignments
    await db.delete(teacherAssignmentsTable).where(eq(teacherAssignmentsTable.teacherId, id));

    // Insert new ones — assign to all levels (levelFrom=1, levelTo=99)
    if (courseIds.length > 0) {
      await db.insert(teacherAssignmentsTable).values(
        courseIds.map((courseId) => ({ teacherId: id, courseId, levelFrom: 1, levelTo: 99 }))
      );
    }

    res.json({ success: true });
  } catch (err) {
    sendFailure(req, res, err, "The course assignments could not be saved.");
  }
});

// PUT /api/admin/teachers/:id
router.put("/:id", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const { name, email, phone, category, assistantId, linkedTeacherId, curriculumYear } = req.body;

    if (!name?.trim())  return res.status(400).json({ error: "Enter a name." });
    if (!email?.trim()) return res.status(400).json({ error: "Enter an email address. The sign-in code is sent to it." });
    if (!phone?.trim()) return res.status(400).json({ error: "Enter a phone number. It is used to sign in." });
    if (!isValidMemberEmail(email)) return res.status(400).json({ error: invalidEmail });

    const cleanPhone    = phone.trim().replace(/\D/g, "");
    const isAssistant   = category === "Assistant";
    const parsedAssistantId = !isAssistant && assistantId ? parseInt(assistantId) : null;

    // Get old phone so we can update the portal user record
    const [existing] = await db.select().from(teachersTable).where(eq(teachersTable.id, id));
    if (!existing) return sendGone(res, "staff member");
    const oldCleanPhone = existing.phone?.replace(/\D/g, "") ?? null;

    const staff = staffOf(req)!;
    if (!staff.isAdmin) {
      const canManage = await manageable(staff);
      if (!canManage(id)) return res.status(403).json({ error: outsideCourse });
      // The phone is the username and the email receives the sign-in code.
      if (cleanPhone !== digits(existing.phone) || email.trim().toLowerCase() !== existing.email?.trim().toLowerCase()) {
        return res.status(403).json({ error: "Only an administrator can change a staff member's phone or email, because they are used to sign in." });
      }
      const pairedId = isAssistant ? (linkedTeacherId ? parseInt(linkedTeacherId) : null)
        : parsedAssistantId !== existing.assistantId ? parsedAssistantId : null;
      if (pairedId !== null && !canManage(pairedId)) return res.status(403).json({ error: outsideCourse });
    }

    // Checked only when changed, so an older record that shares a phone can still be edited.
    if (cleanPhone !== oldCleanPhone || email.trim().toLowerCase() !== existing.email.trim().toLowerCase()) {
      const conflict = await staffConflict(
        email.trim().toLowerCase() === existing.email.trim().toLowerCase() ? "" : email,
        cleanPhone === oldCleanPhone ? "" : cleanPhone, id);
      if (conflict) return res.status(409).json({ error: conflict });
    }

    await db
      .update(teachersTable)
      .set({
        name:           name.trim(),
        email:          email.trim(),
        phone:          phone.trim(),
        category:       category || "Teacher",
        assistantId:    parsedAssistantId,
        curriculumYear: curriculumYear?.trim() || null,
      })
      .where(eq(teachersTable.id, id));

    // If editing an assistant, sync the teacher pairing:
    // 1. Clear any teacher that currently points to this assistant
    // 2. Set the newly selected teacher to point to this assistant
    if (isAssistant) {
      await db
        .update(teachersTable)
        .set({ assistantId: null })
        .where(sql`${teachersTable.assistantId} = ${id}`);

      if (linkedTeacherId) {
        await db
          .update(teachersTable)
          .set({ assistantId: id })
          .where(eq(teachersTable.id, parseInt(linkedTeacherId)));
      }
    }

    // Sync the name (and phone if changed) in portal_users
    const role = isAssistant ? "assistant" : "teacher";
    if (oldCleanPhone && oldCleanPhone !== cleanPhone) {
      // Phone changed — update the portal user row's phone
      await db
        .update(portalUsersTable)
        .set({ name: name.trim(), phone: cleanPhone, role })
        .where(eq(portalUsersTable.phone, oldCleanPhone));
    } else if (cleanPhone) {
      await db
        .update(portalUsersTable)
        .set({ name: name.trim(), role })
        .where(eq(portalUsersTable.phone, cleanPhone));
    }

    const updated = (await buildTeacherList()).find((t) => t.id === id);
    await writeAudit(req, {
      moduleName:     "Staff Management",
      actionType:     "Edit",
      entityName:     name.trim(),
      entityId:       id,
      previousValue:  { name: existing.name, email: existing.email, phone: existing.phone, category: existing.category },
      newValue:       { name: name.trim(), email: email.trim(), phone: phone.trim(), category: category || "Teacher" },
      curriculumYear: curriculumYear?.trim() || null,
    });
    res.json(updated);
  } catch (err) {
    sendFailure(req, res, err, "The staff member could not be saved.");
  }
});

// POST /api/admin/teachers/:id/reset-pin
// Generates a fresh 4-digit PIN for the given teacher/assistant.
router.post("/:id/reset-pin", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const [teacher] = await db.select().from(teachersTable).where(eq(teachersTable.id, id));
    if (!teacher) return sendGone(res, "staff member");
    if (!(await manageable(staffOf(req)!))(id)) return res.status(403).json({ error: outsideCourse });

    const cleanPhone = (teacher.phone ?? "").replace(/\D/g, "");
    if (!cleanPhone) return res.status(400).json({ error: "This staff member has no phone number on file. Add one first, because it is used to sign in with the PIN." });

    const pin     = generatePin();
    const pinHash = await bcrypt.hash(pin, 10);
    const role    = teacher.category === "Assistant" ? "assistant" : "teacher";

    await db
      .insert(portalUsersTable)
      .values({ name: teacher.name, phone: cleanPhone, pinHash, role })
      .onConflictDoUpdate({
        target: portalUsersTable.phone,
        set:    { pinHash, name: teacher.name, role, loginAttempts: 0, lockedUntil: null },
      });

    await writeAudit(req, { moduleName: "Staff Management", actionType: "Edit", entityName: teacher.name, entityId: id, newValue: { pinReset: true } });
    res.json({ pin });
  } catch (err) {
    sendFailure(req, res, err, "The PIN could not be reset.");
  }
});

// DELETE /api/admin/teachers/:id
router.delete("/:id", async (req, res) => {
  try {
    const id = parseInt(req.params.id);

    // Block deletion if this teacher is auto-linked to a coordinator account
    const [linkedCoordinator] = await db
      .select({ id: adminUsersTable.id, name: adminUsersTable.name })
      .from(adminUsersTable)
      .where(eq(adminUsersTable.linkedTeacherId, id))
      .limit(1);
    if (linkedCoordinator) {
      return res.status(409).json({
        error: `This staff record belongs to the course coordinator ${linkedCoordinator.name}. Remove the coordinator in User Management first.`,
      });
    }

    // Remove the portal login too
    const [teacher] = await db.select().from(teachersTable).where(eq(teachersTable.id, id));
    if (teacher?.phone) {
      const cleanPhone = teacher.phone.replace(/\D/g, "");
      await db.delete(portalUsersTable).where(eq(portalUsersTable.phone, cleanPhone));
    }

    await db.delete(teachersTable).where(eq(teachersTable.id, id));
    await writeAudit(req, {
      moduleName: "Staff Management",
      actionType: "Delete",
      entityName: teacher?.name ?? String(id),
      entityId:   id,
    });
    res.json({ success: true });
  } catch (err) {
    sendFailure(req, res, err, "The staff member could not be deleted.");
  }
});

export default router;
