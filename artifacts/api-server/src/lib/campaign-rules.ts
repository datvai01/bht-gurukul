/** Campaign rules without a database: what may be saved, launched and answered. */
// @ts-expect-error Node's strip-types test runner requires explicit TS extensions.
import { checkMessage, escapeHtml, htmlToText, MAX_BODY_LENGTH, MAX_SUBJECT_LENGTH, renderEmailHtml, renderEmailText, sanitizeEmailHtml } from "./bulk-email-content.ts";

export const QUESTION_TYPES = ["yes_no_maybe", "single", "multiple", "text", "number", "date"] as const;
export type QuestionType = (typeof QUESTION_TYPES)[number];
export type Answer = string | string[] | number;
export type Question = { id: number; text: string; type: string; options: string[]; required: boolean };
export type QuestionInput = Omit<Question, "id" | "type"> & { type: QuestionType };

export const YES_NO_MAYBE = ["Yes", "No", "Maybe"];
const MAX_QUESTIONS = 50;
const MAX_OPTIONS = 20;
const MAX_ANSWER = 2000;
// Scheduled campaigns are launched from this hour (temple time), not in the middle of the night.
export const SEND_HOUR = 8;

const hasOptions = (type: string) => type === "single" || type === "multiple";
export const optionsOf = (question: Pick<Question, "type" | "options">) =>
  question.type === "yes_no_maybe" ? YES_NO_MAYBE : question.options;

export function isDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^[12]\d{3}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function longDate(isoDate: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", year: "numeric", month: "long", day: "numeric" })
    .format(new Date(`${isoDate}T00:00:00Z`));
}

export type CampaignDraft = {
  name: string; description: string; startDate: string | null; endDate: string | null;
  emailSubject: string; emailHtml: string; audience: "all" | "selected"; memberIds: number[];
  questions: QuestionInput[];
};

const clean = (value: unknown) => typeof value === "string" ? value.trim() : "";

/** A draft may be incomplete, but whatever it holds must be usable. Launching checks the rest. */
export function readDraft(body: unknown): { ok: true; draft: CampaignDraft } | { ok: false; error: string } {
  const input = (body ?? {}) as Record<string, unknown>;
  const fail = (error: string) => ({ ok: false as const, error });
  const name = clean(input.name);
  if (!name) return fail("Enter a campaign name.");
  if (name.length > 150) return fail("The campaign name must be 150 characters or fewer.");
  const description = clean(input.description);
  if (description.length > 2000) return fail("The description must be 2,000 characters or fewer.");

  const startDate = input.startDate || null;
  const endDate = input.endDate || null;
  if (startDate && !isDate(startDate)) return fail("The start date is not a valid date.");
  if (endDate && !isDate(endDate)) return fail("The end date is not a valid date.");
  if (startDate && endDate && (endDate as string) < (startDate as string)) return fail("The end date must be on or after the start date.");

  const emailSubject = clean(input.emailSubject).replace(/[\r\n]+/g, " ");
  if (emailSubject.length > MAX_SUBJECT_LENGTH) return fail(`The email subject must be ${MAX_SUBJECT_LENGTH} characters or fewer.`);
  const html = typeof input.emailHtml === "string" ? input.emailHtml : "";
  if (html.length > MAX_BODY_LENGTH) return fail("The email message is too long.");

  if (input.audience !== "all" && input.audience !== "selected") return fail("Choose who receives the campaign.");
  const memberIds = input.audience === "selected" && Array.isArray(input.memberIds) ? input.memberIds : [];
  if (memberIds.length > 10_000 || !memberIds.every(id => Number.isInteger(id) && id > 0 && id <= 2_147_483_647)) {
    return fail("The list of selected members is not valid. Refresh the page and select them again.");
  }

  const list = Array.isArray(input.questions) ? input.questions as Record<string, unknown>[] : [];
  if (list.length > MAX_QUESTIONS) return fail(`A survey can have up to ${MAX_QUESTIONS} questions.`);
  const questions: QuestionInput[] = [];
  for (const [index, item] of list.entries()) {
    const label = `Question ${index + 1}`;
    const text = clean(item?.text);
    const type = item?.type as QuestionType;
    if (!text) return fail(`${label}: enter the question, or delete it.`);
    if (text.length > 300) return fail(`${label}: the question must be 300 characters or fewer.`);
    if (!QUESTION_TYPES.includes(type)) return fail(`${label}: choose an answer type.`);
    const options = hasOptions(type) && Array.isArray(item.options) ? item.options.map(clean).filter(Boolean) : [];
    if (hasOptions(type)) {
      if (options.length < 2) return fail(`${label}: add at least two choices.`);
      if (options.length > MAX_OPTIONS) return fail(`${label}: use ${MAX_OPTIONS} choices or fewer.`);
      if (options.some(option => option.length > 150)) return fail(`${label}: each choice must be 150 characters or fewer.`);
      if (new Set(options.map(option => option.toLowerCase())).size !== options.length) return fail(`${label}: two choices are the same. Change or remove one.`);
    }
    questions.push({ text, type, options, required: item.required === true });
  }
  return {
    ok: true,
    draft: {
      name, description, startDate: startDate as string | null, endDate: endDate as string | null,
      emailSubject, emailHtml: sanitizeEmailHtml(html), audience: input.audience, memberIds: [...new Set(memberIds as number[])], questions,
    },
  };
}

/** Why a campaign cannot be launched yet, or null when it is ready. */
export function launchProblem(
  campaign: Pick<CampaignDraft, "startDate" | "endDate" | "emailSubject" | "emailHtml" | "audience" | "memberIds">,
  questionCount: number, today: string,
): string | null {
  if (!campaign.startDate || !campaign.endDate) return "Enter the start date and the end date first.";
  if (campaign.endDate < today) return "The end date has already passed. Choose a later end date.";
  const message = checkMessage(campaign.emailSubject, campaign.emailHtml);
  if (!message.ok) return campaign.emailSubject ? "Write the email message first." : "Enter the email subject first.";
  if (!questionCount) return "Add at least one question first.";
  if (campaign.audience === "selected" && !campaign.memberIds.length) return "Select at least one member first.";
  return null;
}

/** Checks a member's answers. Errors are listed by question id. */
export function checkAnswers(questions: Question[], input: unknown):
  { ok: true; answers: Record<string, Answer> } | { ok: false; fields: Record<string, string> } {
  const given = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const answers: Record<string, Answer> = {};
  const fields: Record<string, string> = {};
  for (const question of questions) {
    const key = String(question.id);
    const raw = Object.hasOwn(given, key) ? given[key] : undefined;
    const value = typeof raw === "string" ? raw.trim() : raw;
    if (value === undefined || value === null || value === "" || (Array.isArray(value) && !value.length)) {
      if (question.required) fields[key] = "Please answer this question.";
      continue;
    }
    if (question.type === "multiple") {
      const chosen = Array.isArray(value) ? question.options.filter(option => value.includes(option)) : [];
      if (!Array.isArray(value) || chosen.length !== new Set(value).size) fields[key] = "Choose from the list.";
      else answers[key] = chosen;
    } else if (question.type === "number") {
      const number = typeof value === "number" ? value : typeof value === "string" && /^\d+(\.\d+)?$/.test(value) ? Number(value) : NaN;
      if (!Number.isFinite(number) || number < 0 || number > 1_000_000_000) fields[key] = "Enter a number, such as 2.";
      else answers[key] = number;
    } else if (question.type === "date") {
      if (isDate(value)) answers[key] = value; else fields[key] = "Enter a valid date.";
    } else if (question.type === "text") {
      if (typeof value !== "string") fields[key] = "Enter your answer as text.";
      else if (value.length > MAX_ANSWER) fields[key] = `Please use ${MAX_ANSWER.toLocaleString("en-US")} characters or fewer.`;
      else answers[key] = value;
    } else if (typeof value === "string" && optionsOf(question).includes(value)) {
      answers[key] = value;
    } else {
      fields[key] = "Choose one of the answers.";
    }
  }
  return Object.keys(fields).length ? { ok: false, fields } : { ok: true, answers };
}

/** One member's email. The administrator's message sits between the greeting and the survey button. */
export function buildCampaignEmail(
  campaign: { emailSubject: string; emailHtml: string; endDate: string },
  memberName: string, link: string, reminder = false,
): { subject: string; html: string; text: string } {
  const subject = reminder ? `Reminder: ${campaign.emailSubject}` : campaign.emailSubject;
  const greeting = `Namaste ${memberName},`;
  const note = `Please answer by ${longDate(campaign.endDate)}. You do not need to sign in, and you can change your answers until then. This link is only for you, so please do not forward it.`;
  const html = [
    `<p>${escapeHtml(greeting)}</p>`,
    reminder ? "<p>We have not received your answer yet, and we would love to hear from you.</p>" : "",
    campaign.emailHtml,
    `<p style="margin:24px 0"><a href="${escapeHtml(link)}" style="display:inline-block;background:#c2410c;color:#ffffff;text-decoration:none;font-weight:bold;padding:12px 24px;border-radius:8px">Answer the survey</a></p>`,
    `<p style="font-size:13px;color:#555555">${escapeHtml(note)}</p>`,
  ].join("");
  const text = [
    greeting, "",
    ...(reminder ? ["We have not received your answer yet, and we would love to hear from you.", ""] : []),
    htmlToText(campaign.emailHtml), "", `Answer the survey: ${link}`, "", note,
  ].join("\n");
  return { subject, html: renderEmailHtml(subject, html), text: renderEmailText(text) };
}
