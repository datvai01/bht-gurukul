import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import { contactsTable } from "@workspace/db/schema";
import { failureBody } from "../lib/failure";

const router: IRouter = Router();

router.post("/", async (req, res) => {
  try {
    const { name, email, phone, message } = req.body as {
      name?: string; email?: string; phone?: string; message?: string;
    };

    if (!name?.trim()) {
      return res.status(400).json({ success: false, message: "Enter your name." });
    }
    if (!message?.trim()) {
      return res.status(400).json({ success: false, message: "Write a message before sending." });
    }

    await db.insert(contactsTable).values({
      senderName:  name.trim(),
      senderEmail: email?.trim() || null,
      senderPhone: phone?.trim() || null,
      message:     message.trim(),
      courseInterest: null,
    });

    return res.json({
      success: true,
      message: "Thank you for reaching out! We will get back to you shortly.",
    });
  } catch (err) {
    const { status, error } = failureBody(req, err, "Your message could not be sent.");
    return res.status(status).json({ success: false, message: error });
  }
});

export default router;
