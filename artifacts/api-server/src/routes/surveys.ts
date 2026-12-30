/**
 * The member's side of a campaign. No sign-in: the unguessable id in the emailed link is the key to
 * that one invitation. It travels in the request body, so it never appears in the server log.
 *
 *   POST /api/surveys/open    { id }            the questions and any answers already given
 *   POST /api/surveys/answer  { id, answers }   save or change the answers until the campaign closes
 */
import { Router, type IRouter, type Response } from "express";
import { and, eq, gte, inArray, sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { campaignInvitationsTable, campaignsTable } from "@workspace/db/schema";
import { loadQuestions } from "../lib/campaign-delivery";
import { checkAnswers } from "../lib/campaign-rules";
import { sendFailure } from "../lib/failure";
import { templeDate } from "../lib/membership";

const router: IRouter = Router();

async function findInvitation(id: unknown) {
  if (typeof id !== "string" || !/^[\w-]{32}$/.test(id)) return null;
  const [found] = await db.select({ invitation: campaignInvitationsTable, campaign: campaignsTable }).from(campaignInvitationsTable)
    .innerJoin(campaignsTable, eq(campaignsTable.id, campaignInvitationsTable.campaignId))
    .where(eq(campaignInvitationsTable.token, id));
  return found ?? null;
}

const badLink = (res: Response) => void res.status(404).json({
  error: "This survey link does not work. Please open the link in your email again, or contact the Gurukul office.", code: "bad-link",
});
const closed = (res: Response, name: string) => void res.status(410).json({
  error: `The survey “${name}” has closed and is no longer taking answers. Thank you for your interest.`, code: "closed",
});

router.post("/open", async (req, res) => {
  try {
    const found = await findInvitation(req.body?.id);
    if (!found) return badLink(res);
    const { campaign, invitation } = found;
    if (campaign.status !== "active" || campaign.endDate! < templeDate()) return closed(res, campaign.name);
    const questions = await loadQuestions(campaign.id);
    res.json({
      name: campaign.name, description: campaign.description, endDate: campaign.endDate, memberName: invitation.memberName,
      responded: !!invitation.respondedAt, answers: invitation.answers ?? {},
      questions: questions.map(({ id, text, type, options, required }) => ({ id, text, type, options, required })),
    });
  } catch (err) {
    sendFailure(req, res, err, "The survey could not be opened.");
  }
});

router.post("/answer", async (req, res) => {
  try {
    const found = await findInvitation(req.body?.id);
    if (!found) return badLink(res);
    const { campaign, invitation } = found;
    const checked = checkAnswers(await loadQuestions(campaign.id), req.body?.answers);
    if (!checked.ok) {
      res.status(400).json({ error: "Some answers need your attention. Please check the questions marked in red.", fields: checked.fields });
      return;
    }
    // One row per invitation: answering again replaces the earlier answers. The campaign must
    // still be open at the moment of saving.
    const open = db.select({ id: campaignsTable.id }).from(campaignsTable)
      .where(and(eq(campaignsTable.status, "active"), gte(campaignsTable.endDate, templeDate())));
    const saved = await db.update(campaignInvitationsTable).set({
      answers: checked.answers, respondedAt: sql`COALESCE(${campaignInvitationsTable.respondedAt}, NOW())`, answersUpdatedAt: new Date(),
    }).where(and(eq(campaignInvitationsTable.id, invitation.id), inArray(campaignInvitationsTable.campaignId, open)))
      .returning({ id: campaignInvitationsTable.id });
    if (!saved.length) return closed(res, campaign.name);
    res.json({ success: true, updated: !!invitation.respondedAt });
  } catch (err) {
    sendFailure(req, res, err, "Your answers could not be saved.");
  }
});

export default router;
