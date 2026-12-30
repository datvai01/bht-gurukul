import { Router, type Request } from "express";
import { db } from "@workspace/db";
import { teacherNotesTable } from "@workspace/db/schema";
import { and, eq, desc, count } from "drizzle-orm";
import { staffKey, staffOf } from "../../lib/staff-session";
import { sendGone } from "../../lib/failure";

const NOTE_LIMIT = 25;

const router = Router();

/** Notes belong to the signed-in person, by email or else phone digits. */
function ownerKeyOf(req: Request): string | null {
  const staff = staffOf(req);
  return staff ? staffKey(staff) : null;
}

// GET /api/admin/teacher-notes  — all notes for the authenticated teacher
router.get("/", async (req, res) => {
  const ownerKey = ownerKeyOf(req);
  if (!ownerKey) return res.status(401).json({ error: "Please sign in again to use your notes." });

  const notes = await db
    .select()
    .from(teacherNotesTable)
    .where(eq(teacherNotesTable.ownerKey, ownerKey))
    .orderBy(desc(teacherNotesTable.date), desc(teacherNotesTable.createdAt));

  return res.json(notes);
});

// POST /api/admin/teacher-notes  — create a note
router.post("/", async (req, res) => {
  const ownerKey = ownerKeyOf(req);
  if (!ownerKey) return res.status(401).json({ error: "Please sign in again to use your notes." });

  const { content, date, color } = req.body as {
    content: string; date: string; color?: string;
  };
  if (!content?.trim() || !date) return res.status(400).json({ error: "Write something in the note and choose a date." });

  const [{ total }] = await db
    .select({ total: count() })
    .from(teacherNotesTable)
    .where(eq(teacherNotesTable.ownerKey, ownerKey));

  if (total >= NOTE_LIMIT) {
    return res.status(422).json({ error: `You can save at most ${NOTE_LIMIT} sticky notes. Delete one to add a new note.` });
  }

  const [note] = await db
    .insert(teacherNotesTable)
    .values({ ownerKey, content: content.trim(), date, color: color ?? "yellow" })
    .returning();

  return res.json(note);
});

// PUT /api/admin/teacher-notes/:id  — update content / color
router.put("/:id", async (req, res) => {
  const ownerKey = ownerKeyOf(req);
  if (!ownerKey) return res.status(401).json({ error: "Please sign in again to use your notes." });

  const id = Number(req.params.id);
  const { content, color } = req.body as { content?: string; color?: string };

  const updates: Partial<typeof teacherNotesTable.$inferInsert> = {
    updatedAt: new Date(),
  };
  if (content !== undefined) updates.content = content.trim();
  if (color   !== undefined) updates.color   = color;

  const [updated] = await db
    .update(teacherNotesTable)
    .set(updates)
    .where(and(eq(teacherNotesTable.id, id), eq(teacherNotesTable.ownerKey, ownerKey)))
    .returning();

  if (!updated) return sendGone(res, "note");
  return res.json(updated);
});

// DELETE /api/admin/teacher-notes/:id
router.delete("/:id", async (req, res) => {
  const ownerKey = ownerKeyOf(req);
  if (!ownerKey) return res.status(401).json({ error: "Please sign in again to use your notes." });

  const id = Number(req.params.id);
  await db
    .delete(teacherNotesTable)
    .where(and(eq(teacherNotesTable.id, id), eq(teacherNotesTable.ownerKey, ownerKey)));

  return res.json({ success: true });
});

export default router;
