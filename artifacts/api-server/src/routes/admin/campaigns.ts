/**
 * Campaigns: interest surveys emailed to members. Admin and super admin sessions only.
 *
 *   GET    /api/admin/campaigns                 list with response counts
 *   POST   /api/admin/campaigns                 save a new draft
 *   GET    /api/admin/campaigns/members         members to choose from, with their email
 *   GET    /api/admin/campaigns/:id             one campaign with its questions
 *   PUT    /api/admin/campaigns/:id             change a draft or scheduled campaign
 *   DELETE /api/admin/campaigns/:id             delete a draft
 *   POST   /api/admin/campaigns/preview-email   the email as a member will see it
 *   GET    /api/admin/campaigns/:id/launch      who would be invited, and anything still missing
 *   POST   /api/admin/campaigns/:id/launch      { when: "now" | "schedule" }
 *   POST   /api/admin/campaigns/:id/unschedule  back to draft
 *   POST   /api/admin/campaigns/:id/duplicate   copy as a new draft
 *   POST   /api/admin/campaigns/:id/remind      email everyone who has not responded
 *   POST   /api/admin/campaigns/:id/retry       resend failed emails only
 *   POST   /api/admin/campaigns/:id/extend      { endDate }
 *   POST   /api/admin/campaigns/:id/close       close early
 *   GET    /api/admin/campaigns/:id/results     figures, charts and member lists
 *   GET    /api/admin/campaigns/:id/export      the same as an Excel file
 */
import { Router, type IRouter, type Request, type Response } from "express";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { campaignInvitationsTable, campaignQuestionsTable, campaignsTable, type Campaign } from "@workspace/db/schema";
import { getVerifiedAdmin, isSameOriginRequest, type VerifiedAdmin } from "../../lib/admin-session";
import { writeAudit, type AuditAction } from "../../lib/audit";
import { checkMessage } from "../../lib/bulk-email-content";
import { deliverCampaign, isTestMode, launchCampaign, loadAudience, loadQuestions, surveyLink } from "../../lib/campaign-delivery";
import { campaignResults, resultsWorkbook } from "../../lib/campaign-results";
import { buildCampaignEmail, isDate, launchProblem, longDate, readDraft, type CampaignDraft } from "../../lib/campaign-rules";
import { ADMIN_SIGN_IN, WRONG_ORIGIN, sendFailure, sendGone } from "../../lib/failure";
import { templeDate } from "../../lib/membership";

const router: IRouter = Router();
const REMINDER_GAP_MS = 60 * 60 * 1000;

type Handler = (req: Request, res: Response, admin: VerifiedAdmin, campaign: Campaign) => Promise<unknown>;

async function requireAdmin(req: Request, res: Response): Promise<VerifiedAdmin | null> {
  if (req.method !== "GET" && !isSameOriginRequest(req)) {
    res.status(403).json({ error: WRONG_ORIGIN });
    return null;
  }
  const admin = await getVerifiedAdmin(req);
  if (!admin) res.status(401).json({ error: ADMIN_SIGN_IN });
  return admin ?? null;
}

/** A route for one campaign: checks the admin, loads the campaign and explains a failure. */
const withCampaign = (failure: string, handler: Handler) => async (req: Request, res: Response) => {
  try {
    const admin = await requireAdmin(req, res);
    if (!admin) return;
    const id = Number(req.params.id);
    const [campaign] = Number.isInteger(id) && id > 0 && id <= 2_147_483_647
      ? await db.select().from(campaignsTable).where(eq(campaignsTable.id, id)) : [];
    if (!campaign) return sendGone(res, "campaign");
    await handler(req, res, admin, campaign);
  } catch (err) {
    sendFailure(req, res, err, failure);
  }
};

const refuse = (res: Response, error: string, status = 409) => void res.status(status).json({ error });
const CHANGED = "This campaign was changed or launched a moment ago. Refresh the page to see it.";

const audit = (req: Request, actionType: AuditAction, campaign: { id: number; name: string }, newValue: unknown) =>
  writeAudit(req, { moduleName: "Campaigns", actionType, entityName: campaign.name, entityId: campaign.id, newValue });

function asDraft(campaign: Campaign): Pick<CampaignDraft, "startDate" | "endDate" | "emailSubject" | "emailHtml" | "audience" | "memberIds"> {
  return { ...campaign, audience: campaign.audience === "selected" ? "selected" : "all" };
}

const questionRows = (campaignId: number, questions: CampaignDraft["questions"]) =>
  questions.map((question, position) => ({ campaignId, position, ...question }));

router.get("/", async (req, res) => {
  try {
    if (!await requireAdmin(req, res)) return;
    const campaigns = await db.select({
      id: campaignsTable.id, name: campaignsTable.name, status: campaignsTable.status,
      startDate: campaignsTable.startDate, endDate: campaignsTable.endDate,
      invited: sql<number>`COUNT(${campaignInvitationsTable.id})::int`,
      responded: sql<number>`COUNT(${campaignInvitationsTable.respondedAt})::int`,
    }).from(campaignsTable)
      .leftJoin(campaignInvitationsTable, eq(campaignInvitationsTable.campaignId, campaignsTable.id))
      .groupBy(campaignsTable.id).orderBy(desc(campaignsTable.id));
    res.json({ campaigns, testMode: isTestMode() });
  } catch (err) {
    sendFailure(req, res, err, "The campaigns could not be loaded.");
  }
});

router.get("/members", async (req, res) => {
  try {
    if (!await requireAdmin(req, res)) return;
    res.json(await loadAudience());
  } catch (err) {
    sendFailure(req, res, err, "The members could not be loaded.");
  }
});

router.post("/preview-email", async (req, res) => {
  try {
    if (!await requireAdmin(req, res)) return;
    const { emailSubject, emailHtml, endDate } = (req.body ?? {}) as Record<string, unknown>;
    const message = checkMessage(emailSubject, emailHtml);
    if (!message.ok) return refuse(res, message.error, 400);
    const preview = buildCampaignEmail(
      { emailSubject: message.subject, emailHtml: message.bodyHtml, endDate: isDate(endDate) ? endDate : templeDate() }, "Member Name", "#");
    res.json({ subject: preview.subject, html: preview.html });
  } catch (err) {
    sendFailure(req, res, err, "The email preview could not be shown.");
  }
});

router.post("/", async (req, res) => {
  try {
    const admin = await requireAdmin(req, res);
    if (!admin) return;
    const checked = readDraft(req.body);
    if (!checked.ok) return refuse(res, checked.error, 400);
    const { questions, ...values } = checked.draft;
    const campaign = await db.transaction(async tx => {
      const [created] = await tx.insert(campaignsTable).values({ ...values, createdById: admin.id, createdByName: admin.name }).returning();
      if (questions.length) await tx.insert(campaignQuestionsTable).values(questionRows(created.id, questions));
      return created;
    });
    await audit(req, "Add", campaign, { status: "draft", questions: questions.length });
    res.status(201).json({ id: campaign.id });
  } catch (err) {
    sendFailure(req, res, err, "The campaign could not be saved.");
  }
});

router.get("/:id", withCampaign("The campaign could not be loaded.", async (_req, res, _admin, campaign) => {
  res.json({ ...campaign, questions: await loadQuestions(campaign.id) });
}));

router.put("/:id", withCampaign("The campaign could not be saved.", async (req, res, _admin, campaign) => {
  const checked = readDraft(req.body);
  if (!checked.ok) return refuse(res, checked.error, 400);
  const { questions, ...values } = checked.draft;
  if (campaign.status === "scheduled") {
    const problem = launchProblem(values, questions.length, templeDate())
      ?? (values.startDate! <= templeDate() ? "A scheduled campaign needs a start date after today." : null);
    if (problem) return refuse(res, `${problem} Or change the campaign back to a draft.`, 400);
  }
  const saved = await db.transaction(async tx => {
    const [updated] = await tx.update(campaignsTable).set({ ...values, updatedAt: new Date() })
      .where(and(eq(campaignsTable.id, campaign.id), eq(campaignsTable.status, campaign.status), inArray(campaignsTable.status, ["draft", "scheduled"])))
      .returning();
    if (!updated) return null;
    await tx.delete(campaignQuestionsTable).where(eq(campaignQuestionsTable.campaignId, campaign.id));
    if (questions.length) await tx.insert(campaignQuestionsTable).values(questionRows(campaign.id, questions));
    return updated;
  });
  if (!saved) return refuse(res, "This campaign has been launched, so it can no longer be edited. You can still extend it, close it or duplicate it.");
  await audit(req, "Edit", saved, { status: saved.status, questions: questions.length });
  res.json({ id: saved.id });
}));

router.delete("/:id", withCampaign("The campaign could not be deleted.", async (req, res, _admin, campaign) => {
  const deleted = await db.delete(campaignsTable)
    .where(and(eq(campaignsTable.id, campaign.id), eq(campaignsTable.status, "draft"))).returning({ id: campaignsTable.id });
  if (!deleted.length) return refuse(res, "Only a draft can be deleted. Launched campaigns are kept with their results.");
  await audit(req, "Delete", campaign, null);
  res.json({ success: true });
}));

router.get("/:id/launch", withCampaign("The campaign could not be checked.", async (_req, res, _admin, campaign) => {
  const today = templeDate();
  const questions = await loadQuestions(campaign.id);
  const members = await loadAudience(campaign.audience === "selected" ? campaign.memberIds : undefined);
  const recipients = members.filter(member => member.email).length;
  res.json({
    problem: launchProblem(asDraft(campaign), questions.length, today) ?? (recipients ? null : "None of the chosen members has a valid email address."),
    recipients,
    missing: members.filter(member => !member.email).map(member => member.name),
    canSchedule: !!campaign.startDate && campaign.startDate > today,
    startDate: campaign.startDate, endDate: campaign.endDate, testMode: isTestMode(),
  });
}));

router.post("/:id/launch", withCampaign("The campaign could not be launched.", async (req, res, _admin, campaign) => {
  if (campaign.status !== "draft" && campaign.status !== "scheduled") return refuse(res, "This campaign has already been launched.");
  const today = templeDate();
  const problem = launchProblem(asDraft(campaign), (await loadQuestions(campaign.id)).length, today);
  if (problem) return refuse(res, problem, 400);
  // The survey links use the address the administrator is working on (checked by isSameOriginRequest).
  const siteUrl = new URL(req.get("origin") || req.get("referer")!).origin;

  if (req.body?.when === "schedule") {
    if (campaign.startDate! <= today) return refuse(res, "To schedule a campaign, choose a start date after today. Otherwise launch it now.", 400);
    const [scheduled] = await db.update(campaignsTable).set({ status: "scheduled", siteUrl, updatedAt: new Date() })
      .where(and(eq(campaignsTable.id, campaign.id), eq(campaignsTable.status, "draft"))).returning({ id: campaignsTable.id });
    if (!scheduled) return refuse(res, CHANGED);
    await audit(req, "Status Change", campaign, { status: "scheduled", startDate: campaign.startDate });
    return res.json({ status: "scheduled" });
  }
  if (req.body?.when !== "now") return refuse(res, "Choose whether to launch now or on the start date.", 400);
  const invited = await launchCampaign(campaign.id, campaign.status, siteUrl, today);
  if (invited === null) return refuse(res, CHANGED);
  if (!invited) return refuse(res, "None of the chosen members has a valid email address, so there is nobody to invite.", 400);
  await audit(req, "Status Change", campaign, { status: "active", invited });
  return res.status(202).json({ status: "active", invited });
}));

router.post("/:id/unschedule", withCampaign("The campaign could not be changed back to a draft.", async (req, res, _admin, campaign) => {
  const [draft] = await db.update(campaignsTable).set({ status: "draft", updatedAt: new Date() })
    .where(and(eq(campaignsTable.id, campaign.id), eq(campaignsTable.status, "scheduled"))).returning({ id: campaignsTable.id });
  if (!draft) return refuse(res, CHANGED);
  await audit(req, "Status Change", campaign, { status: "draft" });
  res.json({ success: true });
}));

router.post("/:id/duplicate", withCampaign("The campaign could not be duplicated.", async (req, res, admin, campaign) => {
  const questions = await loadQuestions(campaign.id);
  const copy = await db.transaction(async tx => {
    // The dates are left blank on purpose: the copy is for another season.
    const [created] = await tx.insert(campaignsTable).values({
      name: `Copy of ${campaign.name}`.slice(0, 150), description: campaign.description,
      emailSubject: campaign.emailSubject, emailHtml: campaign.emailHtml, audience: campaign.audience, memberIds: campaign.memberIds,
      createdById: admin.id, createdByName: admin.name,
    }).returning();
    if (questions.length) {
      await tx.insert(campaignQuestionsTable).values(questions.map(({ id: _id, ...question }) => ({ ...question, campaignId: created.id })));
    }
    return created;
  });
  await audit(req, "Add", copy, { copiedFrom: campaign.id });
  res.status(201).json({ id: copy.id });
}));

/** Queues an email for some invitations, using each member's current address, and starts sending. */
async function queueEmails(campaignId: number, onlyFailed: boolean): Promise<number> {
  const { rowCount } = await db.execute(sql`
    UPDATE campaign_invitations i
    SET email = COALESCE((SELECT LOWER(TRIM(m.email)) FROM members m WHERE m.id = i.member_id AND m.email LIKE '%_@_%'), i.email),
        email_kind = CASE WHEN i.email_status = 'failed' THEN i.email_kind ELSE 'reminder' END,
        email_status = 'pending', email_error = NULL
    WHERE i.campaign_id = ${campaignId} AND i.responded_at IS NULL
      AND i.email_status IN ('failed', ${onlyFailed ? "failed" : "sent"})`);
  void deliverCampaign(campaignId);
  return rowCount ?? 0;
}

async function emailsWaiting(campaignId: number): Promise<boolean> {
  const [row] = await db.select({ id: campaignInvitationsTable.id }).from(campaignInvitationsTable)
    .where(and(eq(campaignInvitationsTable.campaignId, campaignId), inArray(campaignInvitationsTable.emailStatus, ["pending", "sending"]))).limit(1);
  return !!row;
}

router.post("/:id/remind", withCampaign("The reminder could not be sent.", async (req, res, _admin, campaign) => {
  if (campaign.status !== "active") return refuse(res, "Reminders can only be sent while a campaign is active.");
  if (await emailsWaiting(campaign.id)) return refuse(res, "Emails for this campaign are still being sent. Wait until they are finished, then send the reminder.");
  const now = new Date();
  // One conditional update, so a double click cannot send two reminders.
  const [claimed] = await db.update(campaignsTable).set({ lastReminderAt: now }).where(and(
    eq(campaignsTable.id, campaign.id), eq(campaignsTable.status, "active"),
    sql`COALESCE(${campaignsTable.lastReminderAt}, 'epoch') < ${new Date(now.getTime() - REMINDER_GAP_MS).toISOString()}::timestamptz`,
  )).returning({ id: campaignsTable.id });
  if (!claimed) return refuse(res, "A reminder was already sent in the last hour. Please give members some time to answer.");
  const count = await queueEmails(campaign.id, false);
  if (!count) return refuse(res, "Every invited member has already responded, so there is nobody to remind.");
  await audit(req, "Edit", campaign, { remindersSent: count });
  res.status(202).json({ count });
}));

router.post("/:id/retry", withCampaign("The emails could not be sent again.", async (req, res, _admin, campaign) => {
  if (campaign.status !== "active") return refuse(res, "Emails can only be sent while a campaign is active.");
  const count = await queueEmails(campaign.id, true);
  if (count) await audit(req, "Edit", campaign, { emailsRetried: count });
  res.status(202).json({ count });
}));

router.post("/:id/extend", withCampaign("The end date could not be changed.", async (req, res, _admin, campaign) => {
  const { endDate } = (req.body ?? {}) as Record<string, unknown>;
  if (campaign.status !== "active") return refuse(res, "Only an active campaign can be extended.");
  if (!isDate(endDate)) return refuse(res, "Choose the new end date.", 400);
  if (endDate <= campaign.endDate!) return refuse(res, `Choose a date after the current end date, ${longDate(campaign.endDate!)}. To end sooner, close the campaign.`, 400);
  const [extended] = await db.update(campaignsTable).set({ endDate, updatedAt: new Date() })
    .where(and(eq(campaignsTable.id, campaign.id), eq(campaignsTable.status, "active"))).returning({ id: campaignsTable.id });
  if (!extended) return refuse(res, "This campaign has just closed, so it can no longer be extended.");
  await audit(req, "Edit", campaign, { endDate, previousEndDate: campaign.endDate });
  res.json({ success: true });
}));

router.post("/:id/close", withCampaign("The campaign could not be closed.", async (req, res, _admin, campaign) => {
  const now = new Date();
  const [closed] = await db.update(campaignsTable).set({ status: "completed", closedAt: now, updatedAt: now })
    .where(and(eq(campaignsTable.id, campaign.id), eq(campaignsTable.status, "active"))).returning({ id: campaignsTable.id });
  if (!closed) return refuse(res, campaign.status === "completed" ? "This campaign is already closed." : "Only an active campaign can be closed.");
  await audit(req, "Status Change", campaign, { status: "completed" });
  res.json({ success: true });
}));

const loadInvitations = (campaignId: number) => db.select().from(campaignInvitationsTable)
  .where(eq(campaignInvitationsTable.campaignId, campaignId)).orderBy(asc(campaignInvitationsTable.memberName), asc(campaignInvitationsTable.id));

router.get("/:id/results", withCampaign("The results could not be loaded.", async (_req, res, _admin, campaign) => {
  const [questions, invitations] = await Promise.all([loadQuestions(campaign.id), loadInvitations(campaign.id)]);
  const results = campaignResults(campaign, questions, invitations);
  const tokens = new Map(invitations.map(invitation => [invitation.id, invitation.token]));
  const { id, name, description, status, startDate, endDate, closedAt, lastReminderAt } = campaign;
  res.json({
    campaign: { id, name, description, status, startDate, endDate, closedAt, lastReminderAt },
    ...results, testMode: isTestMode(),
    // No email arrives on a test system, so the survey can be opened from the results page there.
    // On the live website a member's personal link is never shown to staff.
    notResponded: isTestMode() && campaign.status === "active"
      ? results.notResponded.map(member => ({ ...member, link: surveyLink(campaign.siteUrl!, tokens.get(member.id)!) }))
      : results.notResponded,
  });
}));

router.get("/:id/export", withCampaign("The Excel file could not be created.", async (_req, res, _admin, campaign) => {
  const file = await resultsWorkbook(campaign, await loadQuestions(campaign.id), await loadInvitations(campaign.id));
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", 'attachment; filename="campaign-results.xlsx"');
  res.send(file);
}));

export default router;
