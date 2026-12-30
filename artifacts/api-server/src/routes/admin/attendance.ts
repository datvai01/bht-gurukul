import { Router, type Request, type Response } from "express";
import { db } from "@workspace/db";
import { attendanceRecordsTable, courseLevelsTable, coursesTable, studentsTable } from "@workspace/db/schema";
import { and, eq } from "drizzle-orm";
import { levelScope, staffOf } from "../../lib/staff-session";
import { sendFailure } from "../../lib/failure";

const router = Router();

/** True when the caller teaches (or manages) the level; otherwise answers 403. */
async function mayUseLevel(req: Request, res: Response, levelId: number): Promise<boolean> {
  const scope = await levelScope(staffOf(req)!);
  if (scope === null || scope.has(levelId)) return true;
  res.status(403).json({ error: "This class is not assigned to you. Ask an administrator to assign it in Course Management." });
  return false;
}

// GET /api/admin/attendance/levels — course levels with course names (for dropdown)
router.get("/levels", async (req, res) => {
  const levels = await db
    .select({
      id:          courseLevelsTable.id,
      className:   courseLevelsTable.className,
      schedule:    coursesTable.schedule,   // class timing is set per course
      courseName:  coursesTable.name,
      courseId:    coursesTable.id,
      levelNumber: courseLevelsTable.levelNumber,
    })
    .from(courseLevelsTable)
    .innerJoin(coursesTable, eq(courseLevelsTable.courseId, coursesTable.id))
    .orderBy(coursesTable.name, courseLevelsTable.levelNumber);

  const scope = await levelScope(staffOf(req)!);
  const filtered = scope === null ? levels : levels.filter(l => scope.has(l.id));

  return res.json(filtered.map(({ levelNumber: _n, ...rest }) => rest));
});

// GET /api/admin/attendance/summary — aggregated % per session date (dashboard chart)
router.get("/summary", async (req, res) => {
  try {
    const rows = await db
      .select({
        date:   attendanceRecordsTable.date,
        status: attendanceRecordsTable.status,
      })
      .from(attendanceRecordsTable)
      .orderBy(attendanceRecordsTable.date);

    const byDate: Record<string, { total: number; present: number }> = {};
    for (const row of rows) {
      if (!byDate[row.date]) byDate[row.date] = { total: 0, present: 0 };
      byDate[row.date].total++;
      if (row.status === "Present") byDate[row.date].present++;
    }

    const dates = Object.keys(byDate).sort();
    const last8 = dates.slice(-8);
    return res.json(
      last8.map((date) => ({
        date,
        total:   byDate[date].total,
        present: byDate[date].present,
        pct:     byDate[date].total > 0
          ? Math.round((byDate[date].present / byDate[date].total) * 100)
          : 0,
      }))
    );
  } catch (err) {
    return sendFailure(req, res, err, "The attendance summary could not be loaded.");
  }
});

// GET /api/admin/attendance/history?levelId=X
router.get("/history", async (req, res) => {
  const levelId = Number(req.query.levelId);
  if (!levelId) return res.status(400).json({ error: "Choose a class first." });
  if (!await mayUseLevel(req, res, levelId)) return;

  const rows = await db
    .select({
      id:          attendanceRecordsTable.id,
      studentId:   attendanceRecordsTable.studentId,
      studentName: studentsTable.name,
      studentCode: studentsTable.studentCode,
      date:        attendanceRecordsTable.date,
      status:      attendanceRecordsTable.status,
      recordedBy:  attendanceRecordsTable.recordedBy,
    })
    .from(attendanceRecordsTable)
    .innerJoin(studentsTable, eq(attendanceRecordsTable.studentId, studentsTable.id))
    .where(eq(attendanceRecordsTable.courseLevelId, levelId))
    .orderBy(attendanceRecordsTable.date, studentsTable.name);

  return res.json(rows);
});

// GET /api/admin/attendance?levelId=X&date=Y — records for one level+date
router.get("/", async (req, res) => {
  const levelId = Number(req.query.levelId);
  const date    = String(req.query.date ?? "");
  if (!levelId || !date) return res.status(400).json({ error: "Choose a class and a date first." });
  if (!await mayUseLevel(req, res, levelId)) return;

  const rows = await db
    .select({
      id:         attendanceRecordsTable.id,
      studentId:  attendanceRecordsTable.studentId,
      status:     attendanceRecordsTable.status,
      recordedBy: attendanceRecordsTable.recordedBy,
    })
    .from(attendanceRecordsTable)
    .where(
      and(
        eq(attendanceRecordsTable.courseLevelId, levelId),
        eq(attendanceRecordsTable.date, date),
      ),
    );

  return res.json(rows);
});

// POST /api/admin/attendance — upsert all records for (levelId, date)
router.post("/", async (req, res) => {
  const { courseLevelId, date, records } = req.body as {
    courseLevelId: number;
    date:          string;
    records:       { studentId: number; status: "Present" | "Absent" | "Late" }[];
  };

  if (!courseLevelId || !date || !Array.isArray(records)) {
    return res.status(400).json({ error: "Choose a class and a date, and mark the students, before saving attendance." });
  }
  if (!await mayUseLevel(req, res, Number(courseLevelId))) return;
  const recordedBy = staffOf(req)!.name;

  try {
    // One transaction, so a failure never loses the attendance that was saved before.
    await db.transaction(async tx => {
      await tx
        .delete(attendanceRecordsTable)
        .where(
          and(
            eq(attendanceRecordsTable.courseLevelId, courseLevelId),
            eq(attendanceRecordsTable.date, date),
          ),
        );
      if (records.length > 0) {
        await tx.insert(attendanceRecordsTable).values(
          records.map(r => ({
            courseLevelId,
            date,
            studentId:  r.studentId,
            status:     r.status,
            recordedBy,
          })),
        );
      }
    });
  } catch (err) {
    return sendFailure(req, res, err, "The attendance could not be saved, and nothing was changed.");
  }

  return res.json({ success: true, count: records.length });
});

export default router;
