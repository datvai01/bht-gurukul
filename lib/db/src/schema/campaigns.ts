import { boolean, date, index, integer, jsonb, pgTable, serial, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { adminUsersTable, membersTable } from "./gurukul";

// ─── Campaigns (interest surveys emailed to members) ─────────────────────────
// A campaign has questions and, once launched, one invitation per member. The invitation holds the
// member's personal link and their answers, so there is never more than one response per invitation.

export type CampaignAnswer = string | string[] | number;

export const campaignsTable = pgTable("campaigns", {
  id:             serial("id").primaryKey(),
  name:           text("name").notNull(),
  description:    text("description").notNull().default(""),
  startDate:      date("start_date", { mode: "string" }), // temple dates; may be blank in a draft
  endDate:        date("end_date", { mode: "string" }),   // last day the survey can be answered
  emailSubject:   text("email_subject").notNull().default(""),
  emailHtml:      text("email_html").notNull().default(""), // sanitized
  audience:       text("audience").notNull().default("all"), // "all" | "selected"
  memberIds:      integer("member_ids").array().notNull().default([]), // chosen members when "selected"
  status:         text("status").notNull().default("draft"), // draft | scheduled | active | completed
  siteUrl:        text("site_url"), // address of the website, for the links in scheduled emails
  createdById:    integer("created_by_id").references(() => adminUsersTable.id, { onDelete: "set null" }),
  createdByName:  text("created_by_name").notNull().default(""),
  createdAt:      timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt:      timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  launchedAt:     timestamp("launched_at", { withTimezone: true }),
  closedAt:       timestamp("closed_at", { withTimezone: true }),
  lastReminderAt: timestamp("last_reminder_at", { withTimezone: true }),
}, table => [
  index("campaigns_status_idx").on(table.status),
]);

export const campaignQuestionsTable = pgTable("campaign_questions", {
  id:         serial("id").primaryKey(),
  campaignId: integer("campaign_id").notNull().references(() => campaignsTable.id, { onDelete: "cascade" }),
  position:   integer("position").notNull(),
  text:       text("text").notNull(),
  type:       text("type").notNull(), // yes_no_maybe | single | multiple | text | number | date
  options:    text("options").array().notNull().default([]), // single and multiple choice only
  required:   boolean("required").notNull().default(false),
}, table => [
  index("campaign_questions_campaign_idx").on(table.campaignId, table.position),
]);

export const campaignInvitationsTable = pgTable("campaign_invitations", {
  id:            serial("id").primaryKey(),
  campaignId:    integer("campaign_id").notNull().references(() => campaignsTable.id, { onDelete: "cascade" }),
  // The name and address are copied, so past results survive when a member is changed or deleted.
  memberId:      integer("member_id").references(() => membersTable.id, { onDelete: "set null" }),
  memberName:    text("member_name").notNull(),
  email:         text("email").notNull(),
  token:         text("token").notNull(), // the secret in the member's personal link
  // Delivery of the latest email: the invitation, or a reminder.
  emailKind:     text("email_kind").notNull().default("invitation"),  // invitation | reminder
  emailStatus:   text("email_status").notNull().default("pending"),   // pending | sending | sent | failed
  emailError:    text("email_error"),
  emailClaimedAt: timestamp("email_claimed_at", { withTimezone: true }), // renewed while a server is sending it
  emailSentAt:   timestamp("email_sent_at", { withTimezone: true }),
  // Answers by question id. Null until the member responds.
  answers:       jsonb("answers").$type<Record<string, CampaignAnswer>>(),
  respondedAt:   timestamp("responded_at", { withTimezone: true }),
  answersUpdatedAt: timestamp("answers_updated_at", { withTimezone: true }),
}, table => [
  uniqueIndex("campaign_invitations_token_key").on(table.token),
  uniqueIndex("campaign_invitations_member_key").on(table.campaignId, table.memberId),
  index("campaign_invitations_email_idx").on(table.campaignId, table.emailStatus),
]);

export type Campaign = typeof campaignsTable.$inferSelect;
export type CampaignQuestion = typeof campaignQuestionsTable.$inferSelect;
export type CampaignInvitation = typeof campaignInvitationsTable.$inferSelect;
