import { Router, type IRouter } from "express";
import { writeAudit } from "../../lib/audit";
import { db } from "@workspace/db";
import {
  coursesTable,
  courseLevelsTable,
  courseSectionsTable,
  sectionAssignmentsTable,
  teacherAssignmentsTable,
  teachersTable,
  enrollmentsTable,
  studentsTable,
  paymentsTable,
} from "@workspace/db/schema";
import { eq, sql, isNull, and } from "drizzle-orm";
import { levelScope, staffOf } from "../../lib/staff-session";
import { classSize } from "../../lib/registration-rules";
import { sendFailure, sendGone } from "../../lib/failure";

const router: IRouter = Router();

// ─── Scoping helpers ──────────────────────────────────────────────────────────

/** Course a /courses/... path refers to, or null when there is none. */
async function courseIdForPath(path: string): Promise<number | null> {
  const [, kind, id] = path.match(/^\/(?:(levels|sections)\/)?(\d+)(?:\/|$)/) ?? [];
  if (!id) return null;
  if (!kind) return Number(id);
  const [row] = kind === "levels"
    ? await db.select({ courseId: courseLevelsTable.courseId }).from(courseLevelsTable).where(eq(courseLevelsTable.id, Number(id)))
    : await db.select({ courseId: courseLevelsTable.courseId }).from(courseSectionsTable)
      .innerJoin(courseLevelsTable, eq(courseLevelsTable.id, courseSectionsTable.courseLevelId))
      .where(eq(courseSectionsTable.id, Number(id)));
  return row?.courseId ?? null;
}

// Staff other than admins read only the classes they teach, and coordinators change only the
// course assigned to them. The course list itself is filtered in its own handler.
router.use(async (req, res, next) => {
  try {
    const staff = staffOf(req)!;
    if (staff.isAdmin || req.path === "/") return next();
    let allowed: boolean;
    if (req.method === "GET" || req.method === "HEAD") {
      const levelId = Number(req.path.match(/^\/levels\/(\d+)\//)?.[1]);
      allowed = (await levelScope(staff))?.has(levelId) ?? true;
    } else {
      allowed = staff.assignedCourseId !== null && await courseIdForPath(req.path) === staff.assignedCourseId;
    }
    if (allowed) return next();
    res.status(403).json({ error: "You can change only the course assigned to you. Ask an administrator for help with other courses." });
  } catch (err) {
    sendFailure(req, res, err, "We could not check which course is assigned to you.");
  }
});

/** "1 student is" / "3 students are" */
const studentsAre = (count: number) => count === 1 ? "1 student is" : `${count} students are`;

// ─── Build helpers ────────────────────────────────────────────────────────────

async function buildAdminCourses(includeArchived = false, teacherCourseIds?: number[]) {
  let courseRows = await db
    .select()
    .from(coursesTable)
    .where(includeArchived ? undefined : isNull(coursesTable.archivedAt))
    .orderBy(coursesTable.id);

  // Scope to teacher's assigned courses when filter is provided
  if (teacherCourseIds !== undefined) {
    courseRows = courseRows.filter((c) => teacherCourseIds.includes(c.id));
  }

  const levels = await db.select().from(courseLevelsTable).orderBy(courseLevelsTable.levelNumber);
  const sections = await db.select().from(courseSectionsTable).orderBy(courseSectionsTable.id);

  // Teacher → section assignments (granular)
  const sectionTeachers = await db
    .select({
      sectionId:   sectionAssignmentsTable.sectionId,
      teacherId:   teachersTable.id,
      teacherName: teachersTable.name,
      role:        sectionAssignmentsTable.role,
    })
    .from(sectionAssignmentsTable)
    .leftJoin(teachersTable, eq(sectionAssignmentsTable.teacherId, teachersTable.id));

  const assignments = await db
    .select({
      courseId: teacherAssignmentsTable.courseId,
      levelFrom: teacherAssignmentsTable.levelFrom,
      levelTo: teacherAssignmentsTable.levelTo,
      teacherName: teachersTable.name,
      teacherStatus: teachersTable.status,
    })
    .from(teacherAssignmentsTable)
    .leftJoin(teachersTable, eq(teacherAssignmentsTable.teacherId, teachersTable.id));

  const enrollmentCounts = await db
    .select({
      courseLevelId: enrollmentsTable.courseLevelId,
      count: sql<number>`cast(count(*) as int)`,
    })
    .from(enrollmentsTable)
    .where(sql`${enrollmentsTable.status} = 'Enrolled'`)
    .groupBy(enrollmentsTable.courseLevelId);

  const countMap: Record<number, number> = {};
  for (const row of enrollmentCounts) countMap[row.courseLevelId] = row.count;

  return courseRows.map((course) => {
    const courseLevels = levels
      .filter((l) => l.courseId === course.id)
      .map((l) => {
        const teacherNames = assignments
          .filter(
            (a) =>
              a.courseId === course.id &&
              a.levelFrom <= l.levelNumber &&
              a.levelTo >= l.levelNumber &&
              a.teacherStatus === "Active",
          )
          .map((a) => a.teacherName)
          .filter(Boolean);

        const levelSections = sections
          .filter((s) => s.courseLevelId === l.id)
          .map((s) => ({
            id:          s.id,
            sectionName: s.sectionName,
            capacity:    s.capacity,
            status:      s.status,
            teachers:    sectionTeachers
              .filter((t) => t.sectionId === s.id && t.teacherId != null)
              .map((t) => ({ id: t.teacherId!, name: t.teacherName!, role: t.role })),
          }));

        return {
          id:        l.id,
          level:     l.levelNumber,
          className: l.className,
          teacher:   teacherNames.join(" / ") || "TBD",
          enrolled:  countMap[l.id] ?? 0,
          capacity:  classSize(l.capacity, sections.filter((s) => s.courseLevelId === l.id)),
          status:    l.status,
          sections:  levelSections,
        };
      });

    return {
      id:             course.id,
      name:           course.name,
      icon:           course.icon,
      description:    course.description,
      schedule:       course.schedule,
      ageGroup:       course.ageGroup,
      instructor:     course.instructor,
      curriculumYear: course.curriculumYear ?? null,
      fee:            course.fee != null ? parseFloat(course.fee) : null,
      archivedAt:     course.archivedAt,
      levels:         courseLevels,
    };
  });
}

// ─── Course CRUD ──────────────────────────────────────────────────────────────

// GET /api/admin/courses?includeArchived=true
router.get("/", async (req, res) => {
  try {
    const includeArchived = req.query.includeArchived === "true";
    const staff = staffOf(req)!;

    // Admins, and the operations manager's dashboard, see every course. Everyone else sees the
    // courses they teach or coordinate, which may be none.
    const scope = staff.role === "operations_manager" ? null : await levelScope(staff);
    if (scope !== null) {
      const levels = await db.select({ id: courseLevelsTable.id, courseId: courseLevelsTable.courseId }).from(courseLevelsTable);
      const ids = new Set(levels.filter(level => scope.has(level.id)).map(level => level.courseId));
      if (staff.assignedCourseId !== null) ids.add(staff.assignedCourseId);
      return res.json(await buildAdminCourses(includeArchived, [...ids]));
    }

    res.json(await buildAdminCourses(includeArchived, undefined));
  } catch (err) {
    sendFailure(req, res, err, "The courses could not be loaded.");
  }
});

// POST /api/admin/courses — create a new course with initial levels and sections
router.post("/", async (req, res) => {
  try {
    const {
      name, description, icon, ageGroup, schedule, instructor,
      numLevels, numSectionsPerLevel, curriculumYear,
    } = req.body as {
      name: string; description: string; icon: string; ageGroup: string;
      schedule: string; instructor: string; numLevels: number;
      numSectionsPerLevel?: number; curriculumYear?: string;
    };

    if (!name?.trim()) return res.status(400).json({ error: "Enter a name for the course." });

    const existing = await db.select().from(coursesTable).where(eq(coursesTable.name, name.trim()));
    if (existing.length > 0) return res.status(409).json({ error: `A course named "${name.trim()}" already exists. Choose another name, or change the existing course.` });

    const [course] = await db
      .insert(coursesTable)
      .values({
        name:           name.trim(),
        description:    description ?? "",
        icon:           icon ?? "📚",
        ageGroup:       ageGroup ?? "All Ages",
        level:          "Beginner to Advanced",
        schedule:       schedule ?? "",
        instructor:     instructor ?? "TBD",
        curriculumYear: curriculumYear?.trim() || null,
      })
      .returning();

    const sectionLabels = ["A", "B", "C", "D"];
    const levelCount    = Math.min(Math.max(1, numLevels ?? 6), 7);
    const sectionCount  = Math.min(Math.max(1, numSectionsPerLevel ?? 1), 4);

    for (let i = 1; i <= levelCount; i++) {
      const [level] = await db.insert(courseLevelsTable).values({
        courseId:    course.id,
        levelNumber: i,
        className:   `Level ${i}`,
        capacity:    20,
        enrolled:    0,
      }).returning();

      for (let s = 0; s < sectionCount; s++) {
        await db.insert(courseSectionsTable).values({
          courseLevelId: level.id,
          sectionName:   sectionCount === 1 ? `Level ${i} – Section A` : `Level ${i} – Section ${sectionLabels[s]}`,
          capacity:      20,
        });
      }
    }

    const created = (await buildAdminCourses(true)).find((c) => c.id === course.id);
    await writeAudit(req, {
      moduleName: "Course Management",
      actionType: "Add",
      entityName: name.trim(),
      entityId:   course.id,
      newValue:   { name: name.trim(), numLevels, numSectionsPerLevel, curriculumYear },
    });
    res.status(201).json(created);
  } catch (err) {
    sendFailure(req, res, err, "The course could not be added.");
  }
});

// PUT /api/admin/courses/:id — update course metadata
router.put("/:id", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const { name, description, icon, ageGroup, schedule, instructor, curriculumYear, fee } = req.body;

    if (name) {
      const conflict = await db
        .select()
        .from(coursesTable)
        .where(and(eq(coursesTable.name, name.trim()), sql`id != ${id}`));
      if (conflict.length > 0) return res.status(409).json({ error: `A course named "${name.trim()}" already exists. Choose another name, or change the existing course.` });
    }

    // Resolve fee: empty string or null clears it; a valid number sets it
    let feeValue: string | null | undefined = undefined;
    if (fee !== undefined) {
      const parsed = fee === "" || fee === null ? null : parseFloat(fee);
      feeValue = (parsed === null || isNaN(parsed)) ? null : String(parsed);
    }

    await db
      .update(coursesTable)
      .set({
        name:           name?.trim() || undefined,
        description:    description ?? undefined,
        icon:           icon ?? undefined,
        ageGroup:       ageGroup ?? undefined,
        schedule:       schedule ?? undefined,
        instructor:     instructor ?? undefined,
        curriculumYear: curriculumYear !== undefined ? (curriculumYear?.trim() || null) : undefined,
        fee:            feeValue,
      })
      .where(eq(coursesTable.id, id));

    const updated = (await buildAdminCourses(true)).find((c) => c.id === id);
    if (!updated) return sendGone(res, "course");
    await writeAudit(req, {
      moduleName: "Course Management",
      actionType: "Edit",
      entityName: name?.trim() ?? String(id),
      entityId:   id,
      newValue:   { name, description, icon, ageGroup, schedule, instructor, curriculumYear, fee },
    });
    res.json(updated);
  } catch (err) {
    sendFailure(req, res, err, "The course could not be saved.");
  }
});

// PATCH /api/admin/courses/:id/archive — toggle archive
router.patch("/:id/archive", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const course = await db.select().from(coursesTable).where(eq(coursesTable.id, id));
    if (!course[0]) return sendGone(res, "course");

    const isArchived = course[0].archivedAt !== null;
    await db
      .update(coursesTable)
      .set({ archivedAt: isArchived ? null : new Date() })
      .where(eq(coursesTable.id, id));
    await writeAudit(req, {
      moduleName: "Course Management",
      actionType: "Edit",
      entityName: course[0].name,
      entityId:   id,
      newValue:   { archived: !isArchived },
    });
    res.json({ archived: !isArchived });
  } catch (err) {
    sendFailure(req, res, err, "The course could not be archived or restored.");
  }
});

// DELETE /api/admin/courses/:id
router.delete("/:id", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    // Check if any students are enrolled
    const levels = await db.select().from(courseLevelsTable).where(eq(courseLevelsTable.courseId, id));
    const levelIds = levels.map((l) => l.id);

    if (levelIds.length > 0) {
      const enrolled = await db
        .select({ count: sql<number>`cast(count(*) as int)` })
        .from(enrollmentsTable)
        .where(sql`${enrollmentsTable.courseLevelId} = ANY(ARRAY[${sql.raw(levelIds.join(","))}]::int[]) AND ${enrollmentsTable.status} = 'Enrolled'`);
      if ((enrolled[0]?.count ?? 0) > 0) {
        return res.status(400).json({ error: `This course cannot be deleted because ${studentsAre(enrolled[0].count)} enrolled in it. Archive the course instead: it is hidden but nothing is lost.` });
      }
    }

    const [courseRow] = await db.select({ name: coursesTable.name }).from(coursesTable).where(eq(coursesTable.id, id));
    await db.delete(coursesTable).where(eq(coursesTable.id, id));
    await writeAudit(req, {
      moduleName: "Course Management",
      actionType: "Delete",
      entityName: courseRow?.name ?? String(id),
      entityId:   id,
    });
    res.json({ success: true });
  } catch (err) {
    sendFailure(req, res, err, "The course could not be deleted.");
  }
});

// ─── Level CRUD ───────────────────────────────────────────────────────────────

// POST /api/admin/courses/:id/levels — add a level
router.post("/:id/levels", async (req, res) => {
  try {
    const courseId = parseInt(req.params.id);
    const { levelNumber, className, capacity } = req.body;

    const existing = await db
      .select()
      .from(courseLevelsTable)
      .where(and(eq(courseLevelsTable.courseId, courseId), eq(courseLevelsTable.levelNumber, levelNumber)));
    if (existing.length > 0) return res.status(409).json({ error: `This course already has a Level ${levelNumber}. Choose another level number.` });

    const [level] = await db
      .insert(courseLevelsTable)
      .values({ courseId, levelNumber, className: className || `Level ${levelNumber}`, capacity: capacity || 20, enrolled: 0 })
      .returning();
    await writeAudit(req, {
      moduleName: "Course Management",
      actionType: "Add",
      entityName: className || `Level ${levelNumber}`,
      entityId:   level.id,
      newValue:   { courseId, levelNumber, className, capacity },
    });
    res.status(201).json(level);
  } catch (err) {
    sendFailure(req, res, err, "The level could not be added.");
  }
});

// PUT /api/admin/courses/levels/:id
router.put("/levels/:id", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const { className, capacity, status } = req.body;
    const [level] = await db
      .update(courseLevelsTable)
      .set({
        // Levels have no timing of their own; class timing is set on the course.
        className: className || undefined,
        capacity:  capacity !== undefined ? parseInt(capacity) : undefined,
        status:    status || undefined,
      })
      .where(eq(courseLevelsTable.id, id))
      .returning();
    if (!level) return sendGone(res, "level");
    await writeAudit(req, {
      moduleName: "Course Management",
      actionType: "Edit",
      entityName: className || `Level ${id}`,
      entityId:   id,
      newValue:   { className, capacity, status },
    });
    res.json(level);
  } catch (err) {
    sendFailure(req, res, err, "The level could not be saved.");
  }
});

// DELETE /api/admin/courses/levels/:id
router.delete("/levels/:id", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const enrolled = await db
      .select({ count: sql<number>`cast(count(*) as int)` })
      .from(enrollmentsTable)
      .where(and(eq(enrollmentsTable.courseLevelId, id), sql`${enrollmentsTable.status} = 'Enrolled'`));

    if ((enrolled[0]?.count ?? 0) > 0) {
      return res.status(400).json({ error: `This level cannot be deleted because ${studentsAre(enrolled[0].count)} enrolled in it. Move them to another level first.` });
    }

    await db.delete(courseLevelsTable).where(eq(courseLevelsTable.id, id));
    await writeAudit(req, {
      moduleName: "Course Management",
      actionType: "Delete",
      entityName: `Level ID ${id}`,
      entityId:   id,
    });
    res.json({ success: true });
  } catch (err) {
    sendFailure(req, res, err, "The level could not be deleted.");
  }
});

// ─── Section CRUD ─────────────────────────────────────────────────────────────

// GET /api/admin/courses/levels/:id/sections
router.get("/levels/:id/sections", async (req, res) => {
  try {
    const levelId = parseInt(req.params.id);
    const sectionRows = await db
      .select({
        id:          courseSectionsTable.id,
        sectionName: courseSectionsTable.sectionName,
        capacity:    courseSectionsTable.capacity,
        status:      courseSectionsTable.status,
        teachers: sql<string>`
          coalesce(
            (SELECT json_agg(json_build_object('id', t.id, 'name', t.name, 'role', sa.role))
             FROM section_assignments sa
             JOIN teachers t ON t.id = sa.teacher_id
             WHERE sa.section_id = course_sections.id),
            '[]'::json
          )
        `,
      })
      .from(courseSectionsTable)
      .where(eq(courseSectionsTable.courseLevelId, levelId))
      .orderBy(courseSectionsTable.id);

    res.json(sectionRows);
  } catch (err) {
    sendFailure(req, res, err, "The sections could not be loaded.");
  }
});

// POST /api/admin/courses/levels/:id/sections
router.post("/levels/:id/sections", async (req, res) => {
  try {
    const levelId = parseInt(req.params.id);
    // Sections have no timing of their own; class timing is set on the course.
    const { sectionName, capacity } = req.body;
    if (!sectionName?.trim()) return res.status(400).json({ error: "Enter a name for the section." });

    const [section] = await db
      .insert(courseSectionsTable)
      .values({ courseLevelId: levelId, sectionName: sectionName.trim(), capacity: capacity || 20 })
      .returning();
    await writeAudit(req, {
      moduleName: "Course Management",
      actionType: "Add",
      entityName: sectionName.trim(),
      entityId:   section.id,
      newValue:   { levelId, sectionName: sectionName.trim(), capacity },
    });
    res.status(201).json(section);
  } catch (err) {
    sendFailure(req, res, err, "The section could not be added.");
  }
});

// PUT /api/admin/courses/sections/:id
router.put("/sections/:id", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const { sectionName, capacity, status } = req.body;
    const [section] = await db
      .update(courseSectionsTable)
      .set({
        sectionName: sectionName?.trim() || undefined,
        capacity:    capacity !== undefined ? parseInt(capacity) : undefined,
        status:      status || undefined,
      })
      .where(eq(courseSectionsTable.id, id))
      .returning();
    if (!section) return sendGone(res, "section");
    await writeAudit(req, {
      moduleName: "Course Management",
      actionType: "Edit",
      entityName: sectionName?.trim() || `Section ${id}`,
      entityId:   id,
      newValue:   { sectionName, capacity, status },
    });
    res.json(section);
  } catch (err) {
    sendFailure(req, res, err, "The section could not be saved.");
  }
});

// DELETE /api/admin/courses/sections/:id
router.delete("/sections/:id", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    await db.delete(courseSectionsTable).where(eq(courseSectionsTable.id, id));
    await writeAudit(req, {
      moduleName: "Course Management",
      actionType: "Delete",
      entityName: `Section ID ${id}`,
      entityId:   id,
    });
    res.json({ success: true });
  } catch (err) {
    sendFailure(req, res, err, "The section could not be deleted.");
  }
});

// ─── Section Teacher Assignments ──────────────────────────────────────────────

// ─── Schedule conflict helpers ────────────────────────────────────────────────

function parseTimeToMinutes(timeStr: string): number | null {
  const m = timeStr.trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if (!m) return null;
  let h = parseInt(m[1]);
  const min = parseInt(m[2]);
  const period = m[3].toUpperCase();
  if (period === "PM" && h !== 12) h += 12;
  if (period === "AM" && h === 12) h = 0;
  return h * 60 + min;
}

function parseScheduleRange(schedule: string | null): { start: number; end: number } | null {
  if (!schedule) return null;
  const m = schedule.match(/(\d{1,2}:\d{2}\s*(?:AM|PM))\s*[–\-]\s*(\d{1,2}:\d{2}\s*(?:AM|PM))/i);
  if (!m) return null;
  const start = parseTimeToMinutes(m[1]);
  const end   = parseTimeToMinutes(m[2]);
  if (start === null || end === null) return null;
  return { start, end };
}

function timesOverlap(a: { start: number; end: number }, b: { start: number; end: number }): boolean {
  return a.start < b.end && b.start < a.end;
}

// POST /api/admin/courses/sections/:id/assign
router.post("/sections/:id/assign", async (req, res) => {
  try {
    const sectionId = parseInt(req.params.id);
    const { teacherId, role } = req.body;

    // ── Conflict check: one teacher, one place at a time ──────────────────────
    // A section meets at its course's class timing (timing is set per course).
    const [targetSection] = await db
      .select({ schedule: coursesTable.schedule })
      .from(courseSectionsTable)
      .innerJoin(courseLevelsTable, eq(courseLevelsTable.id, courseSectionsTable.courseLevelId))
      .innerJoin(coursesTable, eq(coursesTable.id, courseLevelsTable.courseId))
      .where(eq(courseSectionsTable.id, sectionId));

    const targetRange = parseScheduleRange(targetSection?.schedule ?? null);

    if (targetRange) {
      // Find all other sections this teacher is already assigned to
      const otherAssignments = await db
        .select({
          sectionName: courseSectionsTable.sectionName,
          courseName:  coursesTable.name,
          schedule:    coursesTable.schedule,
        })
        .from(sectionAssignmentsTable)
        .innerJoin(courseSectionsTable, eq(sectionAssignmentsTable.sectionId, courseSectionsTable.id))
        .innerJoin(courseLevelsTable, eq(courseLevelsTable.id, courseSectionsTable.courseLevelId))
        .innerJoin(coursesTable, eq(coursesTable.id, courseLevelsTable.courseId))
        .where(
          and(
            eq(sectionAssignmentsTable.teacherId, teacherId),
            // exclude the section being assigned (for re-assigns/role updates)
            sql`${sectionAssignmentsTable.sectionId} != ${sectionId}`
          )
        );

      for (const other of otherAssignments) {
        const otherRange = parseScheduleRange(other.schedule);
        if (otherRange && timesOverlap(targetRange, otherRange)) {
          return res.status(409).json({
            error: `Schedule conflict: this person already teaches "${other.sectionName}" in ${other.courseName} (${other.schedule}), which meets at the same time. Choose someone else, or remove them from that section first.`,
          });
        }
      }
    }
    // ─────────────────────────────────────────────────────────────────────────

    const existing = await db
      .select()
      .from(sectionAssignmentsTable)
      .where(and(eq(sectionAssignmentsTable.sectionId, sectionId), eq(sectionAssignmentsTable.teacherId, teacherId)));

    if (existing.length > 0) {
      await db
        .update(sectionAssignmentsTable)
        .set({ role: role || "Teacher" })
        .where(and(eq(sectionAssignmentsTable.sectionId, sectionId), eq(sectionAssignmentsTable.teacherId, teacherId)));
    } else {
      await db.insert(sectionAssignmentsTable).values({ sectionId, teacherId, role: role || "Teacher" });
    }

    res.json({ success: true });
  } catch (err) {
    sendFailure(req, res, err, "The staff member could not be assigned to this section.");
  }
});

// DELETE /api/admin/courses/sections/:sectionId/unassign/:teacherId
router.delete("/sections/:sectionId/unassign/:teacherId", async (req, res) => {
  try {
    const sectionId  = parseInt(req.params.sectionId);
    const teacherId  = parseInt(req.params.teacherId);
    await db
      .delete(sectionAssignmentsTable)
      .where(and(eq(sectionAssignmentsTable.sectionId, sectionId), eq(sectionAssignmentsTable.teacherId, teacherId)));
    res.json({ success: true });
  } catch (err) {
    sendFailure(req, res, err, "The staff member could not be removed from this section.");
  }
});

// ─── Level students (existing endpoint) ──────────────────────────────────────

router.get("/levels/:id/students", async (req, res) => {
  try {
    const levelId  = parseInt(req.params.id);
    const sectionId = req.query.sectionId ? parseInt(req.query.sectionId as string) : null;

    const whereClause = sectionId
      ? and(eq(enrollmentsTable.courseLevelId, levelId), eq(enrollmentsTable.sectionId, sectionId))
      : eq(enrollmentsTable.courseLevelId, levelId);

    const rows = await db
      .select({
        enrollmentId:  enrollmentsTable.id,
        enrollDate:    enrollmentsTable.enrollDate,
        enrollStatus:  enrollmentsTable.status,
        studentId:     studentsTable.id,
        studentCode:   studentsTable.studentCode,
        studentName:   studentsTable.name,
        motherName:    studentsTable.motherName,
        motherPhone:   studentsTable.motherPhone,
        motherEmail:   studentsTable.motherEmail,
        fatherName:    studentsTable.fatherName,
        fatherPhone:   studentsTable.fatherPhone,
        fatherEmail:   studentsTable.fatherEmail,
        sectionId:     enrollmentsTable.sectionId,
        sectionName:   courseSectionsTable.sectionName,
        paymentStatus: paymentsTable.paymentStatus,
        amountDue:     paymentsTable.amountDue,
        amountPaid:    paymentsTable.amountPaid,
        paymentDate:   paymentsTable.paymentDate,
      })
      .from(enrollmentsTable)
      .innerJoin(studentsTable, eq(enrollmentsTable.studentId, studentsTable.id))
      .leftJoin(courseSectionsTable, eq(courseSectionsTable.id, enrollmentsTable.sectionId))
      .leftJoin(paymentsTable, eq(paymentsTable.enrollmentId, enrollmentsTable.id))
      .where(whereClause)
      .orderBy(courseSectionsTable.sectionName, studentsTable.name);

    // Teachers and assistants need the class list, not what each family has paid.
    const showPayments = staffOf(req)!.kind !== "portal";
    res.json(showPayments ? rows
      : rows.map(({ paymentStatus: _s, amountDue: _d, amountPaid: _p, paymentDate: _t, ...student }) => student));
  } catch (err) {
    sendFailure(req, res, err, "The students in this class could not be loaded.");
  }
});

export default router;
