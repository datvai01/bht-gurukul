import { Router, type IRouter } from "express";
import bcrypt from "bcryptjs";
import { writeAudit } from "../../lib/audit";
import { db } from "@workspace/db";
import {
  adminMessageRecipientsTable,
  adminMessagesTable,
  adminUsersTable,
  contactsTable,
  teachersTable,
} from "@workspace/db/schema";
import { eq, isNotNull, sql, desc } from "drizzle-orm";
import { adminAttemptKey, clearAttempts, startAttempt, throttleMessage } from "../../lib/login-throttle";
import { contactKey, parentContacts, parentEmployers, type ParentContact } from "../../lib/message-recipients";
import { staffOf, type Staff } from "../../lib/staff-session";
import { sendFailure, sendGone } from "../../lib/failure";

const router: IRouter = Router();

const BROADCAST_SUPER_ADMIN_EMAIL = "admin@gurukul.org";

/**
 * Second approval for large broadcasts: another active admin enters their own sign-in
 * (admin@gurukul.org + password, or phone + 4-digit PIN). The sender cannot approve themselves.
 * Returns null when approved, otherwise the message to show.
 */
async function secondApprovalError(sender: Staff, credential: string, secret: string): Promise<string | null> {
  const failed = "Additional admin verification failed. Please enter valid credentials for another active admin.";
  const isSuper = credential.toLowerCase() === BROADCAST_SUPER_ADMIN_EMAIL;
  const phone = credential.replace(/\D/g, "");
  if (!isSuper && (phone.length !== 10 || !/^\d{4}$/.test(secret))) return failed;

  // Shares the sign-in limit, so this cannot be used to guess another admin's PIN.
  const key = adminAttemptKey(isSuper ? "super" : phone);
  const wait = startAttempt(key);
  if (wait) return throttleMessage(wait);

  const [approver] = await db.select().from(adminUsersTable)
    .where(isSuper ? eq(adminUsersTable.role, "super_admin") : eq(adminUsersTable.phone, phone)).limit(1);
  if (!approver || approver.status !== "active") return failed;
  if (approver.role !== "admin" && approver.role !== "super_admin") return failed;
  if (sender.kind === "admin" && sender.id === approver.id) return failed;
  // The same person signed in with a teacher account is still the sender.
  if (sender.phone && sender.phone === approver.phone?.replace(/\D/g, "")) return failed;
  if (!await bcrypt.compare(secret, approver.pinHash)) return failed;
  clearAttempts(key);
  return null;
}

// ─── GET /api/admin/messaging/recipients ─────────────────────────────────────
// Parents the signed-in person may write to, with email and phone

router.get("/recipients", async (req, res) => {
  const { course, curricYear, employer } = req.query as Record<string, string | undefined>;
  try {
    const contacts = await parentContacts(staffOf(req)!, { course, curricYear, employer });
    return res.json([...contacts.values()].map(({ studentIds: _ids, courses: _courses, ...contact }) => contact));
  } catch (err) {
    return sendFailure(req, res, err, "The recipients could not be loaded.");
  }
});

// ─── GET /api/admin/messaging/employers ─────────────────────────────────────

router.get("/employers", async (req, res) => {
  try {
    return res.json(await parentEmployers(staffOf(req)!));
  } catch (err) {
    return sendFailure(req, res, err, "The employer list could not be loaded.");
  }
});

// ─── POST /api/admin/messaging/send ─────────────────────────────────────────
// In-app messaging: stores message to DB (no SMTP). Visible in teacher portal
// and parent portal once delivered.

// The browser only says which parents and teachers were ticked. Who may be written to, how many
// parents that is, and whether a second admin must approve are all worked out here.

router.post("/send", async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  const subject = text(body.subject);
  const message = text(body.body);
  const audience = body.audienceType ?? "parents";
  const sender = staffOf(req)!;
  const sentBy = sender.email ?? sender.name;

  if (!subject || !message) {
    return res.status(400).json({ error: "Enter a subject and a message." });
  }
  if (audience !== "parents" && audience !== "teachers" && audience !== "both") {
    return res.status(400).json({ error: "Choose parents, teachers or both." });
  }

  const parents: ParentContact[] = [];
  let teacherTotal = 0;
  let teacherEmails: string | null = null;   // null = every teacher
  try {
    if (audience !== "teachers") {
      const ticked = Array.isArray(body.recipients) ? body.recipients : [];
      const allowed = await parentContacts(sender);
      for (const key of new Set(ticked.map(entry => contactKey((entry ?? {}) as Record<string, unknown>)))) {
        const contact = allowed.get(key);
        if (!contact) {
          return res.status(403).json({ error: "Some of the selected parents are not in your classes. Refresh the recipient list and try again." });
        }
        parents.push(contact);
      }
    }
    if (audience !== "parents") {
      const ticked = new Set(Array.isArray(body.teacherIds) ? body.teacherIds : []);
      const reachable = (await db.select({ id: teachersTable.id, email: teachersTable.email }).from(teachersTable))
        .filter(teacher => teacher.email?.trim());
      const chosen = reachable.filter(teacher => ticked.has(teacher.id));
      if (chosen.length !== ticked.size) {
        return res.status(400).json({ error: "Some of the staff you selected have no email address on file or were removed. Refresh the page and select again." });
      }
      teacherTotal = chosen.length;
      if (chosen.length < reachable.length) teacherEmails = chosen.map(teacher => teacher.email.trim()).join(",");
    }
  } catch (err) {
    return sendFailure(req, res, err, "The message could not be sent.");
  }
  const total = parents.length + teacherTotal;
  if (!total) return res.status(400).json({ error: "Select at least one person to send the message to." });
  // Without this, "both" with no teacher ticked would be stored as "every teacher".
  const audienceType = !teacherTotal ? "parents" : !parents.length ? "teachers" : "both";

  const DAILY_LIMIT = 10;
  const TOTAL_CAP   = 100;

  try {
    const [{ todayCount, totalCount }] = await db
      .select({
        todayCount: sql<number>`COUNT(*) FILTER (WHERE ${adminMessagesTable.sentAt} >= NOW() - INTERVAL '24 hours')`,
        totalCount: sql<number>`COUNT(*)`,
      })
      .from(adminMessagesTable);

    // Hard cap — system must not exceed TOTAL_CAP messages at any time
    if (Number(totalCount) >= TOTAL_CAP) {
      return res.status(429).json({
        error: `The message history is full: it holds at most ${TOTAL_CAP} messages. Delete old messages from History, then send this one again.`,
      });
    }

    // Daily rate limit — max DAILY_LIMIT messages per rolling 24-hour window
    if (Number(todayCount) >= DAILY_LIMIT) {
      return res.status(429).json({
        error: `${DAILY_LIMIT} messages have already been sent in the last 24 hours, which is the daily limit. Please send this one tomorrow.`,
      });
    }
  } catch {
    // Non-fatal — proceed even if count check fails
  }

  // ── Broadcast security check: more than 10 parents needs a second admin's sign-in ──
  if (parents.length > 10) {
    const credential = text(body.secondaryAdminCredential);
    const secret = text(body.secondaryAdminSecret);
    if (!credential || !secret) {
      return res.status(403).json({
        error: "A message to more than 10 parents needs a second administrator to approve it. Ask them to enter their sign-in details.", code: "second-approval",
      });
    }
    const problem = await secondApprovalError(sender, credential, secret);
    if (problem) return res.status(403).json({ error: problem, code: "second-approval" });
  }

  // Shown to parents as a label, so only a course the recipients really attend is kept.
  const course = text(body.filterCourse);
  const filterCourse = parents.some(parent => parent.courses.includes(course)) ? course : null;
  const filterCurricYear = parents.length ? text(body.filterCurricYear) || null : null;

  try {
    await db.transaction(async tx => {
      const [saved] = await tx.insert(adminMessagesTable).values({
        subject,
        body:           message,
        audienceType,
        sentBy,
        recipientCount: total,
        teacherEmails,
        filterCourse,
        filterCurricYear,
        filterEmployer: parents.length ? text(body.filterEmployer) || null : null,
      }).returning({ id: adminMessagesTable.id });
      const rows = parents.flatMap(parent => parent.studentIds.map(studentId => ({
        messageId: saved.id,
        studentId,
        email: parent.email.toLowerCase() || null,
        phone: parent.phone.replace(/\D/g, "") || null,
      })));
      for (let i = 0; i < rows.length; i += 1000) {
        await tx.insert(adminMessageRecipientsTable).values(rows.slice(i, i + 1000));
      }
    });

    await writeAudit(req, {
      moduleName: "Communication Hub",
      actionType: "Add",
      entityName: subject,
      newValue:   { subject, audienceType, recipientCount: total, filterCourse, filterCurricYear },
    });
    return res.json({
      success: true,
      sent: total,
      failed: 0,
      smtpConfigured: false,
      message: `Message delivered to ${total} recipient${total !== 1 ? "s" : ""} in-portal.`,
    });
  } catch (err) {
    return sendFailure(req, res, err, "The message could not be sent.");
  }
});

// ─── GET /api/admin/messaging/messages ───────────────────────────────────────
// Returns all sent in-app messages (admin history view)

router.get("/messages", async (req, res) => {
  try {
    const msgs = await db
      .select()
      .from(adminMessagesTable)
      .orderBy(desc(adminMessagesTable.sentAt))
      .limit(100);
    return res.json(msgs);
  } catch (err) {
    return sendFailure(req, res, err, "The messages could not be loaded.");
  }
});

// ─── GET /api/admin/messaging/daily-stats ────────────────────────────────────
// Returns today's send count, the daily cap, total stored count, and total cap.

router.get("/daily-stats", async (req, res) => {
  const DAILY_LIMIT = 10;
  const TOTAL_CAP   = 100;
  try {
    const [{ todayCount, totalCount }] = await db
      .select({
        todayCount: sql<number>`COUNT(*) FILTER (WHERE ${adminMessagesTable.sentAt} >= NOW() - INTERVAL '24 hours')`,
        totalCount: sql<number>`COUNT(*)`,
      })
      .from(adminMessagesTable);
    return res.json({
      sentToday:     Number(todayCount),
      limit:         DAILY_LIMIT,
      totalMessages: Number(totalCount),
      totalLimit:    TOTAL_CAP,
    });
  } catch (err) {
    return sendFailure(req, res, err, "The number of messages sent today could not be loaded.");
  }
});

// ─── DELETE /api/admin/messaging/messages/:id ─────────────────────────────────
// Permanently removes a sent message from history. Admin/super_admin only.

router.delete("/messages/:id", async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) return res.status(400).json({ error: "This message could not be found. Refresh the page and try again." });

  try {
    const [deleted] = await db
      .delete(adminMessagesTable)
      .where(eq(adminMessagesTable.id, id))
      .returning();
    if (!deleted) return sendGone(res, "message");

    await writeAudit(req, {
      moduleName: "Communication Hub",
      actionType: "Delete",
      entityName: deleted.subject,
      entityId:   id,
      previousValue: { subject: deleted.subject, sentAt: deleted.sentAt, recipientCount: deleted.recipientCount },
    });
    return res.json({ success: true });
  } catch (err) {
    return sendFailure(req, res, err, "The message could not be deleted.");
  }
});

// ─── GET /api/admin/messaging/teacher-inbox ──────────────────────────────────
// Returns in-app messages for the signed-in teacher, matched by their email address.

router.get("/teacher-inbox", async (req, res) => {
  const userEmail = staffOf(req)?.email;

  try {
    const all = await db
      .select()
      .from(adminMessagesTable)
      .where(sql`${adminMessagesTable.audienceType} IN ('teachers', 'both')`)
      .orderBy(desc(adminMessagesTable.sentAt));

    // Filter to messages where this teacher's email appears in teacherEmails.
    // If teacherEmails is null the message was broadcast to all teachers.
    const filtered = all.filter(m => {
      if (!m.teacherEmails) return true;   // broadcast to all teachers
      if (!userEmail)        return false;  // can't identify teacher
      const list = m.teacherEmails.split(",").map(e => e.trim().toLowerCase());
      return list.includes(userEmail);
    });

    return res.json(filtered);
  } catch (err) {
    return sendFailure(req, res, err, "Your messages could not be loaded.");
  }
});

// ─── GET /api/admin/messaging/inbox ──────────────────────────────────────────
// Contact-form submissions from the public Contact Us page

router.get("/inbox", async (req, res) => {
  try {
    const messages = await db
      .select({
        id:          contactsTable.id,
        senderName:  contactsTable.senderName,
        senderEmail: contactsTable.senderEmail,
        senderPhone: contactsTable.senderPhone,
        message:     contactsTable.message,
        isRead:      contactsTable.isRead,
        createdAt:   contactsTable.createdAt,
      })
      .from(contactsTable)
      .where(isNotNull(contactsTable.senderName))
      .orderBy(desc(contactsTable.createdAt))
      .limit(200);
    return res.json(messages);
  } catch (err) {
    return sendFailure(req, res, err, "The inbox could not be loaded.");
  }
});

// ─── PATCH /api/admin/messaging/inbox/:id/read ───────────────────────────────

router.patch("/inbox/:id/read", async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) return res.status(400).json({ error: "This message could not be found. Refresh the page and try again." });
  try {
    await db.update(contactsTable).set({ isRead: true }).where(eq(contactsTable.id, id));
    return res.json({ success: true });
  } catch (err) {
    return sendFailure(req, res, err, "The message could not be marked as read.");
  }
});

// ─── DELETE /api/admin/messaging/inbox/:id ────────────────────────────────────

router.delete("/inbox/:id", async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) return res.status(400).json({ error: "This message could not be found. Refresh the page and try again." });
  try {
    await db.delete(contactsTable).where(eq(contactsTable.id, id));
    return res.json({ success: true });
  } catch (err) {
    return sendFailure(req, res, err, "The message could not be deleted.");
  }
});

export default router;
