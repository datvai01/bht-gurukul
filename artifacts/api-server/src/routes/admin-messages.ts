import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import { adminMessageRecipientsTable, adminMessagesTable, studentsTable } from "@workspace/db/schema";
import { desc, eq, inArray, or } from "drizzle-orm";
import { verifiedMember } from "../lib/public-member-access";
import { sendFailure } from "../lib/failure";

const router: IRouter = Router();

// ─── GET /api/admin-messages ──────────────────────────────────────────────────
// Messages sent to this parent's family, shown on the Parents Portal after the parent confirms the
// code emailed to their membership address (the public_member_access cookie). A message is the
// family's when it was sent about one of the member's own students, or to the member's own phone or
// email. Messages stored without recipients are shown to nobody.

router.get("/", async (req, res) => {
  try {
    const member = await verifiedMember(req);
    if (!member) {
      return res.status(401).json({ error: "Verify your membership to see messages." });
    }
    const msgs = await db
      .select()
      .from(adminMessagesTable)
      .where(inArray(adminMessagesTable.id, db
        .select({ id: adminMessageRecipientsTable.messageId })
        .from(adminMessageRecipientsTable)
        .innerJoin(studentsTable, eq(studentsTable.id, adminMessageRecipientsTable.studentId))
        .where(or(
          eq(studentsTable.memberId, member.memberId),
          eq(adminMessageRecipientsTable.phone, member.phone),
          eq(adminMessageRecipientsTable.email, member.email),
        ))))
      .orderBy(desc(adminMessagesTable.sentAt))
      .limit(50);

    return res.json(
      msgs.map(m => ({
        id:           m.id,
        subject:      m.subject,
        body:         m.body,
        sentAt:       m.sentAt,
        // Staff email addresses are not shown to parents.
        sentBy:       m.sentBy?.includes("@") ? null : m.sentBy,
        filterCourse: m.filterCourse,
      }))
    );
  } catch (err) {
    return sendFailure(req, res, err, "The messages could not be loaded.");
  }
});

export default router;
