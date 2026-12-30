/**
 * Launches campaigns, sends their emails and closes them on time.
 *
 * Campaign emails go to families only from the live website (NODE_ENV=production). Everywhere else
 * they are written to the server log, whatever email settings are saved, so trying out a campaign
 * can never email a member.
 */
import { randomBytes } from "node:crypto";
import { and, asc, eq, gte, inArray, lt, lte, sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { campaignInvitationsTable, campaignQuestionsTable, campaignsTable, membersTable } from "@workspace/db/schema";
import { buildCampaignEmail, SEND_HOUR } from "./campaign-rules";
import { sendEmail, type EmailResult } from "./email";
import { CLAIM_EXPIRES_MINUTES, holdClaim, INTERRUPTED, isStopping } from "./email-lease";
import { logger } from "./logger";
import { isValidMemberEmail } from "./member-phone";
import { templeDate } from "./membership";

const WORKERS = 3;
const running = new Set<number>();

export const isTestMode = () => process.env.NODE_ENV !== "production";
export const surveyLink = (siteUrl: string, token: string) => `${siteUrl}/survey?id=${token}`;

export type AudienceMember = { id: number; name: string; memberCode: string | null; email: string | null };

/** Every member, or the chosen ones, with a usable email address or null. */
export async function loadAudience(memberIds?: number[]): Promise<AudienceMember[]> {
  if (memberIds && !memberIds.length) return [];
  const rows = await db.select({
    id: membersTable.id, name: membersTable.name, firstName: membersTable.firstName, lastName: membersTable.lastName,
    memberCode: membersTable.memberCode, email: membersTable.email,
  }).from(membersTable).where(memberIds ? inArray(membersTable.id, memberIds) : undefined).orderBy(asc(membersTable.name), asc(membersTable.id));
  return rows.map(row => {
    const email = row.email?.trim().toLowerCase() ?? "";
    return {
      id: row.id, memberCode: row.memberCode,
      name: row.name?.trim() || [row.firstName, row.lastName].filter(Boolean).join(" ") || `Member ${row.id}`,
      email: isValidMemberEmail(email) ? email : null,
    };
  });
}

/**
 * Makes a draft or scheduled campaign active and creates one invitation per member. Returns the
 * number of invitations: 0 when nobody has an email address, null when it was already launched.
 */
export async function launchCampaign(id: number, from: "draft" | "scheduled", siteUrl: string, startDate: string): Promise<number | null> {
  const invited = await db.transaction(async tx => {
    // The lock lets only one launch win, however many servers or clicks there are.
    const [campaign] = await tx.select().from(campaignsTable).where(eq(campaignsTable.id, id)).for("update");
    if (campaign?.status !== from) return null;
    const members = (await loadAudience(campaign.audience === "selected" ? campaign.memberIds : undefined)).filter(member => member.email);
    if (!members.length) return 0;
    await tx.update(campaignsTable)
      .set({ status: "active", siteUrl, startDate, launchedAt: new Date(), updatedAt: new Date() }).where(eq(campaignsTable.id, id));
    for (let i = 0; i < members.length; i += 1000) {
      await tx.insert(campaignInvitationsTable).values(members.slice(i, i + 1000).map(member => ({
        campaignId: id, memberId: member.id, memberName: member.name, email: member.email!,
        token: randomBytes(24).toString("base64url"),
      })));
    }
    return members.length;
  });
  if (invited) void deliverCampaign(id);
  return invited;
}

async function claimNext(campaignId: number) {
  if (isStopping()) return undefined;
  const { rows } = await db.execute(sql`
    UPDATE campaign_invitations SET email_status = 'sending', email_error = NULL, email_claimed_at = NOW()
    WHERE id = (
      SELECT i.id FROM campaign_invitations i JOIN campaigns c ON c.id = i.campaign_id
      WHERE i.campaign_id = ${campaignId} AND i.email_status = 'pending' AND c.status = 'active'
      ORDER BY i.id LIMIT 1 FOR UPDATE OF i SKIP LOCKED
    )
    RETURNING id, email, member_name AS "memberName", token, email_kind AS kind`);
  return rows[0] as { id: number; email: string; memberName: string; token: string; kind: string } | undefined;
}

/** Sends every waiting email of a campaign. Each row is claimed first, so nobody is emailed twice. */
export async function deliverCampaign(campaignId: number): Promise<void> {
  if (running.has(campaignId)) return;
  running.add(campaignId);
  try {
    const [campaign] = await db.select().from(campaignsTable).where(eq(campaignsTable.id, campaignId));
    if (!campaign?.siteUrl || !campaign.endDate) return;
    const { siteUrl, emailSubject, emailHtml, endDate } = campaign;
    const worker = async () => {
      for (let next = await claimNext(campaignId); next; next = await claimNext(campaignId)) {
        const { id, email, memberName, token, kind } = next;
        const renew = () => db.update(campaignInvitationsTable).set({ emailClaimedAt: sql`NOW()` }).where(eq(campaignInvitationsTable.id, id));
        await holdClaim(renew, async () => {
          let result: EmailResult;
          try {
            const link = surveyLink(siteUrl, token);
            const message = buildCampaignEmail({ emailSubject, emailHtml, endDate }, memberName, link, kind === "reminder");
            if (!isTestMode()) result = await sendEmail({ to: email, ...message, fromName: "BHT Gurukul" });
            else if (email.endsWith(".invalid")) result = { ok: false, error: "Simulated delivery failure (.invalid address)" };
            else {
              logger.info({ to: email, subject: message.subject, link }, "DEV: campaign email (not sent)");
              result = { ok: true };
            }
          } catch (err) {
            result = { ok: false, error: err instanceof Error ? err.message : "Send failed" };
          }
          await db.update(campaignInvitationsTable).set(result.ok
            ? { emailStatus: "sent", emailError: null, emailSentAt: new Date() }
            : { emailStatus: "failed", emailError: result.error.slice(0, 300) },
          ).where(eq(campaignInvitationsTable.id, id));
        });
      }
    };
    await Promise.all(Array.from({ length: WORKERS }, worker));
  } catch (err) {
    logger.error({ err, campaignId }, "Campaign delivery failed");
  } finally {
    running.delete(campaignId);
  }
}

const templeHour = (date: Date) => Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", hourCycle: "h23" }).format(date));

/** Runs every minute: launches scheduled campaigns that are due, closes the ones past their end date and sends waiting emails. */
export async function runCampaignSchedule(now = new Date()): Promise<void> {
  const today = templeDate(now);
  const closed = await db.update(campaignsTable).set({ status: "completed", closedAt: now, updatedAt: now })
    .where(and(eq(campaignsTable.status, "active"), lt(campaignsTable.endDate, today)))
    .returning({ id: campaignsTable.id });
  if (closed.length) logger.info({ campaigns: closed.map(row => row.id) }, "Campaigns closed on their end date");

  // The website was not running for the whole period: hand it back instead of emailing a closed survey.
  const missed = await db.update(campaignsTable).set({ status: "draft", updatedAt: now })
    .where(and(eq(campaignsTable.status, "scheduled"), lt(campaignsTable.endDate, today)))
    .returning({ id: campaignsTable.id });
  if (missed.length) logger.warn({ campaigns: missed.map(row => row.id) }, "Scheduled campaigns missed their dates and are drafts again");

  const due = templeHour(now) < SEND_HOUR ? lt(campaignsTable.startDate, today) : lte(campaignsTable.startDate, today);
  for (const campaign of await db.select().from(campaignsTable).where(and(eq(campaignsTable.status, "scheduled"), due, gte(campaignsTable.endDate, today)))) {
    const invited = await launchCampaign(campaign.id, "scheduled", campaign.siteUrl!, campaign.startDate!);
    logger.info({ campaignId: campaign.id, invited }, "Scheduled campaign launch");
  }

  // Emails left behind by a server that stopped midway. The ones a server is still sending are left alone.
  await db.update(campaignInvitationsTable).set({ emailStatus: "failed", emailError: INTERRUPTED })
    .where(and(eq(campaignInvitationsTable.emailStatus, "sending"),
      sql`COALESCE(${campaignInvitationsTable.emailClaimedAt}, 'epoch') < NOW() - make_interval(mins => ${CLAIM_EXPIRES_MINUTES})`));

  const waiting = await db.selectDistinct({ id: campaignInvitationsTable.campaignId }).from(campaignInvitationsTable)
    .innerJoin(campaignsTable, eq(campaignsTable.id, campaignInvitationsTable.campaignId))
    .where(and(eq(campaignsTable.status, "active"), eq(campaignInvitationsTable.emailStatus, "pending")));
  for (const { id } of waiting) void deliverCampaign(id);
}

export async function loadQuestions(campaignId: number) {
  return db.select().from(campaignQuestionsTable).where(eq(campaignQuestionsTable.campaignId, campaignId)).orderBy(asc(campaignQuestionsTable.position));
}
