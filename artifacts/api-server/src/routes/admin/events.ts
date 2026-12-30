import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import { eventsTable } from "@workspace/db/schema";
import { eq, asc } from "drizzle-orm";
import { sendFailure, sendGone } from "../../lib/failure";
import { missingValue } from "../../lib/required";

const router: IRouter = Router();
const REQUIRED = { title: "a title", date: "a date", time: "a time" };

function mapEvent(e: typeof eventsTable.$inferSelect) {
  return {
    id: e.id,
    title: e.title,
    description: e.description,
    date: e.date,
    time: e.time,
    location: e.location,
    category: e.category,
    isRecurring: e.isRecurring,
  };
}

// GET /api/admin/events
router.get("/", async (req, res) => {
  try {
    const items = await db.select().from(eventsTable).orderBy(asc(eventsTable.date));
    res.json(items.map(mapEvent));
  } catch (err) {
    sendFailure(req, res, err, "The calendar events could not be loaded.");
  }
});

// POST /api/admin/events
router.post("/", async (req, res) => {
  try {
    const missing = missingValue(req.body, REQUIRED);
    if (missing) return res.status(400).json({ error: missing });
    const { title, description, date, time, location, category, isRecurring } = req.body;
    const [item] = await db
      .insert(eventsTable)
      .values({ title, description: description || "", date, time, location: location || "", category: category || "General", isRecurring: Boolean(isRecurring) })
      .returning();
    res.json(mapEvent(item));
  } catch (err) {
    sendFailure(req, res, err, "The event could not be added.");
  }
});

// PUT /api/admin/events/:id
router.put("/:id", async (req, res) => {
  try {
    const missing = missingValue(req.body, REQUIRED, true);
    if (missing) return res.status(400).json({ error: missing });
    const id = parseInt(req.params.id);
    const { title, description, date, time, location, category, isRecurring } = req.body;
    const [item] = await db
      .update(eventsTable)
      .set({ title, description, date, time, location, category, isRecurring: Boolean(isRecurring) })
      .where(eq(eventsTable.id, id))
      .returning();
    if (!item) return sendGone(res, "event");
    res.json(mapEvent(item));
  } catch (err) {
    sendFailure(req, res, err, "The event could not be saved.");
  }
});

// DELETE /api/admin/events/:id
router.delete("/:id", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    await db.delete(eventsTable).where(eq(eventsTable.id, id));
    res.json({ success: true });
  } catch (err) {
    sendFailure(req, res, err, "The event could not be deleted.");
  }
});

export default router;
