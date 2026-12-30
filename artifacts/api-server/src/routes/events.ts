import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import { eventsTable } from "@workspace/db/schema";
import { asc } from "drizzle-orm";
import { sendFailure } from "../lib/failure";

const router: IRouter = Router();

router.get("/", async (req, res) => {
  try {
    const events = await db
      .select()
      .from(eventsTable)
      .orderBy(asc(eventsTable.date));
    res.json(
      events.map((e) => ({
        id: e.id,
        title: e.title,
        description: e.description,
        date: e.date,
        time: e.time,
        location: e.location,
        category: e.category,
      }))
    );
  } catch (err) {
    sendFailure(req, res, err, "The calendar events could not be loaded.");
  }
});

export default router;
