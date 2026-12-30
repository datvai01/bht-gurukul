import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import { announcementsTable } from "@workspace/db/schema";
import { desc } from "drizzle-orm";
import { sendFailure } from "../lib/failure";

const router: IRouter = Router();

router.get("/", async (req, res) => {
  try {
    const announcements = await db
      .select()
      .from(announcementsTable)
      .orderBy(desc(announcementsTable.createdAt));
    res.json(
      announcements.map((a) => ({
        id: a.id,
        title: a.title,
        content: a.content,
        date: a.date,
        isUrgent: a.isUrgent,
        isActive: a.isActive,
        category: a.category,
        expiryDate: a.expiryDate,
      }))
    );
  } catch (err) {
    sendFailure(req, res, err, "The announcements could not be loaded.");
  }
});

export default router;
