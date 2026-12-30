import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import { announcementsTable } from "@workspace/db/schema";
import { eq, desc } from "drizzle-orm";
import { sendFailure, sendGone } from "../../lib/failure";
import { missingValue } from "../../lib/required";

const router: IRouter = Router();
const REQUIRED = { title: "a title", content: "the announcement text", publishDate: "the date to publish it" };

function mapAnnouncement(a: typeof announcementsTable.$inferSelect) {
  return {
    id: a.id,
    title: a.title,
    content: a.content,
    category: a.category,
    publishDate: a.date,
    expiryDate: a.expiryDate ?? "",
    isActive: a.isActive,
    isUrgent: a.isUrgent,
  };
}

// GET /api/admin/announcements
router.get("/", async (req, res) => {
  try {
    const items = await db
      .select()
      .from(announcementsTable)
      .orderBy(desc(announcementsTable.createdAt));
    res.json(items.map(mapAnnouncement));
  } catch (err) {
    sendFailure(req, res, err, "The announcements could not be loaded.");
  }
});

// POST /api/admin/announcements
router.post("/", async (req, res) => {
  try {
    const missing = missingValue(req.body, REQUIRED);
    if (missing) return res.status(400).json({ error: missing });
    const { title, content, category, publishDate, expiryDate, isActive, isUrgent } = req.body;
    const [item] = await db
      .insert(announcementsTable)
      .values({
        title,
        content,
        category: category || "General",
        date: publishDate,
        expiryDate: expiryDate || null,
        isActive: Boolean(isActive),
        isUrgent: Boolean(isUrgent),
      })
      .returning();
    res.json(mapAnnouncement(item));
  } catch (err) {
    sendFailure(req, res, err, "The announcement could not be added.");
  }
});

// PUT /api/admin/announcements/:id
router.put("/:id", async (req, res) => {
  try {
    const missing = missingValue(req.body, REQUIRED, true);
    if (missing) return res.status(400).json({ error: missing });
    const id = parseInt(req.params.id);
    const { title, content, category, publishDate, expiryDate, isActive, isUrgent } = req.body;
    const [item] = await db
      .update(announcementsTable)
      .set({
        title,
        content,
        category,
        date: publishDate,
        expiryDate: expiryDate || null,
        isActive: Boolean(isActive),
        isUrgent: Boolean(isUrgent),
      })
      .where(eq(announcementsTable.id, id))
      .returning();
    if (!item) return sendGone(res, "announcement");
    res.json(mapAnnouncement(item));
  } catch (err) {
    sendFailure(req, res, err, "The announcement could not be saved.");
  }
});

// PATCH /api/admin/announcements/:id/toggle
router.patch("/:id/toggle", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const [current] = await db
      .select()
      .from(announcementsTable)
      .where(eq(announcementsTable.id, id));
    if (!current) return sendGone(res, "announcement");
    const [item] = await db
      .update(announcementsTable)
      .set({ isActive: !current.isActive })
      .where(eq(announcementsTable.id, id))
      .returning();
    if (!item) return sendGone(res, "announcement");
    res.json(mapAnnouncement(item));
  } catch (err) {
    sendFailure(req, res, err, "The announcement could not be switched on or off.");
  }
});

// DELETE /api/admin/announcements/:id
router.delete("/:id", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    await db.delete(announcementsTable).where(eq(announcementsTable.id, id));
    res.json({ success: true });
  } catch (err) {
    sendFailure(req, res, err, "The announcement could not be deleted.");
  }
});

export default router;
