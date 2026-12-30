import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import { testimonialsTable } from "@workspace/db/schema";
import { eq, asc } from "drizzle-orm";
import { sendFailure, sendGone } from "../../lib/failure";
import { missingValue } from "../../lib/required";

const router: IRouter = Router();
const REQUIRED = { name: "the person's name", detail: "who the person is, for example Parent of a Level 2 student", quote: "the testimonial" };

function map(t: typeof testimonialsTable.$inferSelect) {
  return {
    id:          t.id,
    name:        t.name,
    detail:      t.detail,
    quote:       t.quote,
    avatarColor: t.avatarColor,
    isActive:    t.isActive,
    sortOrder:   t.sortOrder,
  };
}

// GET /api/admin/testimonials
router.get("/", async (req, res) => {
  try {
    const rows = await db.select().from(testimonialsTable).orderBy(asc(testimonialsTable.sortOrder), asc(testimonialsTable.createdAt));
    res.json(rows.map(map));
  } catch (err) {
    sendFailure(req, res, err, "The testimonials could not be loaded.");
  }
});

// POST /api/admin/testimonials — max 3 active at a time
router.post("/", async (req, res) => {
  try {
    const missing = missingValue(req.body, REQUIRED);
    if (missing) return res.status(400).json({ error: missing });
    const { name, detail, quote, avatarColor, isActive, sortOrder } = req.body;
    if (isActive !== false) {
      const existing = await db.select().from(testimonialsTable).where(eq(testimonialsTable.isActive, true));
      if (existing.length >= 3) {
        return res.status(400).json({ error: "The website shows at most 3 testimonials, and 3 are already active. Turn one off first, or save this one as inactive." });
      }
    }
    const [row] = await db.insert(testimonialsTable).values({
      name, detail, quote,
      avatarColor: avatarColor || "bg-orange-500",
      isActive:    isActive !== false,
      sortOrder:   Number(sortOrder) || 0,
    }).returning();
    res.json(map(row));
  } catch (err) {
    sendFailure(req, res, err, "The testimonial could not be added.");
  }
});

// PUT /api/admin/testimonials/:id
router.put("/:id", async (req, res) => {
  try {
    const missing = missingValue(req.body, REQUIRED, true);
    if (missing) return res.status(400).json({ error: missing });
    const id = parseInt(req.params.id);
    const { name, detail, quote, avatarColor, isActive, sortOrder } = req.body;
    if (isActive) {
      const existing = await db.select().from(testimonialsTable).where(eq(testimonialsTable.isActive, true));
      const othersActive = existing.filter(r => r.id !== id);
      if (othersActive.length >= 3) {
        return res.status(400).json({ error: "The website shows at most 3 testimonials, and 3 others are already active. Turn one of them off first." });
      }
    }
    const [row] = await db.update(testimonialsTable).set({
      name, detail, quote,
      avatarColor: avatarColor || "bg-orange-500",
      isActive:    Boolean(isActive),
      sortOrder:   Number(sortOrder) || 0,
    }).where(eq(testimonialsTable.id, id)).returning();
    if (!row) return sendGone(res, "testimonial");
    res.json(map(row));
  } catch (err) {
    sendFailure(req, res, err, "The testimonial could not be saved.");
  }
});

// DELETE /api/admin/testimonials/:id
router.delete("/:id", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    await db.delete(testimonialsTable).where(eq(testimonialsTable.id, id));
    res.json({ success: true });
  } catch (err) {
    sendFailure(req, res, err, "The testimonial could not be deleted.");
  }
});

export default router;
