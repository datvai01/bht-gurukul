import { Router, type IRouter, type Request, type Response } from "express";
import { db } from "@workspace/db";
import {
  weeklyUpdatesTable,
  coursesTable,
  courseLevelsTable,
  courseSectionsTable,
} from "@workspace/db/schema";
import { eq, desc } from "drizzle-orm";
import { levelScope, staffKey, staffOf } from "../../lib/staff-session";
import { sendFailure, sendGone } from "../../lib/failure";
import { missingValue } from "../../lib/required";

const router: IRouter = Router();

function buildAudience(courseName: string, levelName: string, sectionName: string): string {
  if (!courseName) return "All Students";
  if (!levelName)  return `All ${courseName} Students`;
  if (!sectionName) return `${courseName} – ${levelName}`;
  return `${courseName} – ${levelName} – ${sectionName}`;
}

function mapUpdate(u: typeof weeklyUpdatesTable.$inferSelect) {
  return {
    id:             u.id,
    courseId:       u.courseId,
    courseName:     u.courseName,
    levelId:        u.levelId,
    levelName:      u.levelName,
    sectionId:      u.sectionId,
    sectionName:    u.sectionName,
    audience:       buildAudience(u.courseName, u.levelName, u.sectionName),
    weekStart:      u.weekStart,
    weekEnd:        u.weekEnd,
    title:          u.title,
    content:        u.content,
    topicsCovered:  u.topicsCovered ?? "",
    homework:       u.homework ?? "",
    upcomingPlan:   u.upcomingPlan ?? "",
    reminders:      u.reminders ?? "",
    attachmentLink: u.attachmentLink ?? "",
    priority:       u.priority ?? "Normal",
    status:         u.status,
    teacherName:    u.teacherName,
    createdBy:      u.createdBy,
    publishedAt:    u.publishedAt ? u.publishedAt.toISOString() : null,
    createdAt:      u.createdAt ? u.createdAt.toISOString() : null,
    updatedAt:      u.updatedAt ? u.updatedAt.toISOString() : null,
  };
}

/** Staff other than admins change only the updates they wrote. Answers 404 or 403 when not allowed. */
async function loadOwnUpdate(req: Request, res: Response) {
  const [existing] = await db.select().from(weeklyUpdatesTable).where(eq(weeklyUpdatesTable.id, Number(req.params.id)));
  if (!existing) { sendGone(res, "class update"); return null; }
  const staff = staffOf(req)!;
  if (!staff.isAdmin && existing.createdBy?.toLowerCase() !== staffKey(staff)) {
    res.status(403).json({ error: "You can change only the updates you wrote." });
    return null;
  }
  return existing;
}

/** An update must be for a class the author teaches. */
async function mayPostTo(req: Request, res: Response): Promise<boolean> {
  const scope = await levelScope(staffOf(req)!);
  if (scope === null) return true;
  const { courseId, levelId, sectionId } = req.body as { courseId?: unknown; levelId?: unknown; sectionId?: unknown };
  const levels = await db.select({ id: courseLevelsTable.id, courseId: courseLevelsTable.courseId }).from(courseLevelsTable);
  let allowed = levelId
    ? scope.has(Number(levelId)) && (!courseId || levels.some(l => l.id === Number(levelId) && l.courseId === Number(courseId)))
    : levels.some(l => l.courseId === Number(courseId) && scope.has(l.id));
  if (allowed && sectionId) {
    const [section] = await db.select({ levelId: courseSectionsTable.courseLevelId }).from(courseSectionsTable)
      .where(eq(courseSectionsTable.id, Number(sectionId)));
    allowed = section?.levelId === Number(levelId);
  }
  if (!allowed) res.status(403).json({ error: "You can post updates only for classes assigned to you. Choose one of your own classes." });
  return allowed;
}

// GET /api/admin/weekly-updates
// Admin → all; Teacher/Assistant → only their sections
router.get("/", async (req, res) => {
  try {
    const staff = staffOf(req)!;

    let rows = await db
      .select()
      .from(weeklyUpdatesTable)
      .orderBy(desc(weeklyUpdatesTable.createdAt));

    // Everyone except admins sees the updates they wrote
    if (!staff.isAdmin) rows = rows.filter((r) => r.createdBy?.toLowerCase() === staffKey(staff));

    res.json(rows.map(mapUpdate));
  } catch (err) {
    sendFailure(req, res, err, "The class updates could not be loaded.");
  }
});

// GET /api/admin/weekly-updates/form-meta
// Returns courses+levels+sections scoped by teacher role
router.get("/form-meta", async (req, res) => {
  try {
    const courses  = await db.select().from(coursesTable).orderBy(coursesTable.name);
    const levels   = await db.select().from(courseLevelsTable).orderBy(courseLevelsTable.levelNumber);
    const sections = await db.select().from(courseSectionsTable).orderBy(courseSectionsTable.id);

    const scope = await levelScope(staffOf(req)!);
    const filteredLevels = scope === null ? levels : levels.filter((l) => scope.has(l.id));
    const courseIds = new Set(filteredLevels.map((l) => l.courseId));
    const filteredCourses = scope === null ? courses : courses.filter((c) => courseIds.has(c.id));

    const allowedLevelIds = filteredLevels.map((l) => l.id);
    const filteredSections = sections.filter((s) => allowedLevelIds.includes(s.courseLevelId));

    res.json({
      courses:  filteredCourses.map((c) => ({ id: c.id, name: c.name })),
      levels:   filteredLevels.map((l) => ({ id: l.id, courseId: l.courseId, name: l.className })),
      sections: filteredSections.map((s) => ({ id: s.id, levelId: s.courseLevelId, name: s.sectionName })),
    });
  } catch (err) {
    sendFailure(req, res, err, "The courses, levels and sections could not be loaded.");
  }
});

// POST /api/admin/weekly-updates
router.post("/", async (req, res) => {
  try {
    const staff = staffOf(req)!;
    const missing = missingValue(req.body, { title: "a title", content: "the class update", weekStart: "the week start date", weekEnd: "the week end date" });
    if (missing) return res.status(400).json({ error: missing });
    if (!await mayPostTo(req, res)) return;
    const {
      courseId, courseName, levelId, levelName, sectionId, sectionName,
      weekStart, weekEnd, title, content,
      topicsCovered, homework, upcomingPlan, reminders, attachmentLink,
      status, teacherName,
    } = req.body;

    const [item] = await db
      .insert(weeklyUpdatesTable)
      .values({
        courseId:       courseId ?? null,
        courseName:     courseName ?? "",
        levelId:        levelId ?? null,
        levelName:      levelName ?? "",
        sectionId:      sectionId ?? null,
        sectionName:    sectionName ?? "",
        weekStart,
        weekEnd,
        title,
        content,
        topicsCovered:  topicsCovered || null,
        homework:       homework || null,
        upcomingPlan:   upcomingPlan || null,
        reminders:      reminders || null,
        attachmentLink: attachmentLink || null,
        status:         status === "Published" ? "Published" : "Draft",
        teacherName:    staff.isAdmin ? teacherName ?? staff.name : staff.name,
        createdBy:      staffKey(staff),
        publishedAt:    status === "Published" ? new Date() : null,
      })
      .returning();

    res.json(mapUpdate(item));
  } catch (err) {
    sendFailure(req, res, err, "The class update could not be saved.");
  }
});

// PUT /api/admin/weekly-updates/:id
router.put("/:id", async (req, res) => {
  try {
    const id    = parseInt(req.params.id);
    const staff = staffOf(req)!;
    const existing = await loadOwnUpdate(req, res);
    if (!existing || !await mayPostTo(req, res)) return;
    const {
      courseId, courseName, levelId, levelName, sectionId, sectionName,
      weekStart, weekEnd, title, content,
      topicsCovered, homework, upcomingPlan, reminders, attachmentLink,
      status, teacherName,
    } = req.body;

    const wasPublished = existing.status === "Published";
    const nowPublished = status === "Published";

    const [item] = await db
      .update(weeklyUpdatesTable)
      .set({
        courseId:       courseId ?? null,
        courseName:     courseName ?? "",
        levelId:        levelId ?? null,
        levelName:      levelName ?? "",
        sectionId:      sectionId ?? null,
        sectionName:    sectionName ?? "",
        weekStart,
        weekEnd,
        title,
        content,
        topicsCovered:  topicsCovered || null,
        homework:       homework || null,
        upcomingPlan:   upcomingPlan || null,
        reminders:      reminders || null,
        attachmentLink: attachmentLink || null,
        status:         nowPublished ? "Published" : "Draft",
        teacherName:    staff.isAdmin ? teacherName ?? staff.name : staff.name,
        publishedAt:    nowPublished ? (wasPublished ? existing.publishedAt : new Date()) : null,
        updatedAt:      new Date(),
      })
      .where(eq(weeklyUpdatesTable.id, id))
      .returning();

    res.json(mapUpdate(item));
  } catch (err) {
    sendFailure(req, res, err, "The class update could not be saved.");
  }
});

// PATCH /api/admin/weekly-updates/:id/publish
router.patch("/:id/publish", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (!await loadOwnUpdate(req, res)) return;
    const [item] = await db
      .update(weeklyUpdatesTable)
      .set({ status: "Published", publishedAt: new Date(), updatedAt: new Date() })
      .where(eq(weeklyUpdatesTable.id, id))
      .returning();
    if (!item) return sendGone(res, "class update");
    res.json(mapUpdate(item));
  } catch (err) {
    sendFailure(req, res, err, "The class update could not be published.");
  }
});

// DELETE /api/admin/weekly-updates/:id
router.delete("/:id", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (!await loadOwnUpdate(req, res)) return;
    await db.delete(weeklyUpdatesTable).where(eq(weeklyUpdatesTable.id, id));
    res.json({ success: true });
  } catch (err) {
    sendFailure(req, res, err, "The class update could not be deleted.");
  }
});

export default router;
