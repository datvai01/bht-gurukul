/** Turns a campaign's invitations into the figures on the results page and in the Excel export. */
import ExcelJS from "exceljs";
import type { Campaign, CampaignInvitation, CampaignQuestion } from "@workspace/db/schema";
import { optionsOf, type Answer } from "./campaign-rules";
import { emailFailureReason } from "./email";
import { templeDate } from "./membership";

export type QuestionResult = {
  id: number; text: string; type: string; answered: number;
  counts: { label: string; count: number; percent: number }[]; // empty for text answers
  average: number | null; total: number | null;                // number questions only
  answers: { member: string; text: string }[];                 // text questions only
};

const percent = (part: number, whole: number) => whole ? Math.round(part / whole * 100) : 0;

export function answerText(answer: Answer | undefined): string {
  return answer === undefined ? "" : Array.isArray(answer) ? answer.join(", ") : String(answer);
}

function questionResult(question: CampaignQuestion, responses: CampaignInvitation[]): QuestionResult {
  const given = responses.flatMap(response => {
    const answer = response.answers?.[question.id];
    return answer === undefined ? [] : [{ member: response.memberName, answer }];
  });
  const result: QuestionResult = {
    id: question.id, text: question.text, type: question.type, answered: given.length,
    counts: [], average: null, total: null, answers: [],
  };
  if (question.type === "text") {
    result.answers = given.map(item => ({ member: item.member, text: answerText(item.answer) }));
    return result;
  }
  const tally = new Map<string, number>(optionsOf(question).map(option => [option, 0]));
  for (const { answer } of given) {
    for (const value of Array.isArray(answer) ? answer : [answer]) tally.set(String(value), (tally.get(String(value)) ?? 0) + 1);
  }
  const rows = [...tally];
  if (question.type === "number") rows.sort((a, b) => Number(a[0]) - Number(b[0]));
  if (question.type === "date") rows.sort((a, b) => a[0].localeCompare(b[0]));
  result.counts = rows.map(([label, count]) => ({ label, count, percent: percent(count, given.length) }));
  if (question.type === "number" && given.length) {
    result.total = given.reduce((sum, item) => sum + Number(item.answer), 0);
    result.average = Math.round(result.total / given.length * 10) / 10;
  }
  return result;
}

/** First responses per temple day, from the launch to today or the day it closed. */
function responseTrend(campaign: Campaign, responses: CampaignInvitation[]): { date: string; responses: number; total: number }[] {
  if (!campaign.launchedAt) return [];
  const perDay = new Map<string, number>();
  for (const response of responses) {
    const day = templeDate(response.respondedAt!);
    perDay.set(day, (perDay.get(day) ?? 0) + 1);
  }
  const trend = [];
  const last = templeDate(campaign.closedAt ?? new Date());
  let total = 0;
  for (const day = new Date(`${templeDate(campaign.launchedAt)}T00:00:00Z`); day.toISOString().slice(0, 10) <= last && trend.length < 1000; day.setUTCDate(day.getUTCDate() + 1)) {
    const date = day.toISOString().slice(0, 10);
    const count = perDay.get(date) ?? 0;
    total += count;
    trend.push({ date, responses: count, total });
  }
  return trend;
}

export function campaignResults(campaign: Campaign, questions: CampaignQuestion[], invitations: CampaignInvitation[]) {
  const responses = invitations.filter(invitation => invitation.respondedAt)
    .sort((a, b) => b.respondedAt!.getTime() - a.respondedAt!.getTime());
  const waiting = invitations.filter(invitation => !invitation.respondedAt);
  const emails = (statuses: string[]) => invitations.filter(invitation => statuses.includes(invitation.emailStatus)).length;
  return {
    invited: invitations.length,
    responded: responses.length,
    pending: waiting.length,
    responsePercent: percent(responses.length, invitations.length),
    emailsWaiting: emails(["pending", "sending"]),
    emailsFailed: emails(["failed"]),
    questions: questions.map(question => questionResult(question, responses)),
    trend: responseTrend(campaign, responses),
    responses: responses.map(response => ({
      id: response.id, name: response.memberName, email: response.email,
      respondedAt: response.respondedAt, updatedAt: response.answersUpdatedAt, answers: response.answers ?? {},
    })),
    notResponded: waiting.map(invitation => ({
      id: invitation.id, name: invitation.memberName, email: invitation.email,
      emailStatus: invitation.emailStatus,
      emailError: invitation.emailStatus === "failed" ? emailFailureReason(invitation.emailError) : null,
    })),
  };
}

const STATUS_TEXT: Record<string, string> = { sent: "Email sent", failed: "Email failed", pending: "Email waiting", sending: "Email waiting" };
const when = (date: Date | null) => date
  ? new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", dateStyle: "medium", timeStyle: "short" }).format(date) : "";

export async function resultsWorkbook(campaign: Campaign, questions: CampaignQuestion[], invitations: CampaignInvitation[]): Promise<Buffer> {
  const results = campaignResults(campaign, questions, invitations);
  const workbook = new ExcelJS.Workbook();
  const addTable = (name: string, headers: [string, number][], rows: (string | number)[][]) => {
    const sheet = workbook.addWorksheet(name, { views: [{ state: "frozen", ySplit: 1 }] });
    sheet.columns = headers.map(([, width]) => ({ width }));
    const header = sheet.addRow(headers.map(([title]) => title));
    header.eachCell(cell => {
      cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF475569" } };
    });
    for (const row of rows) sheet.addRow(row).alignment = { wrapText: true, vertical: "top" };
    header.alignment = { wrapText: true, vertical: "middle" };
  };
  addTable("Summary", [["Campaign", 28], [campaign.name, 60]], [
    ["Description", campaign.description],
    ["Start date", campaign.startDate ?? ""], ["End date", campaign.endDate ?? ""],
    ["Members invited", results.invited], ["Responses received", results.responded],
    ["Not responded", results.pending], ["Response percentage", `${results.responsePercent}%`],
  ]);
  addTable("Question Results", [["Question", 48], ["Answer", 32], ["Members", 12], ["Percent of answers", 20]],
    results.questions.flatMap(question => question.type === "text"
      ? [[question.text, "Text answers: see the Responses sheet", question.answered, ""]]
      : [
        ...question.counts.map(row => [question.text, row.label, row.count, `${row.percent}%`]),
        ...(question.total === null ? [] : [[question.text, "Total", question.total, ""], [question.text, "Average", question.average!, ""]]),
      ]));
  addTable("Responses", [["Member", 26], ["Email", 32], ["Responded", 24], ["Last changed", 24], ...questions.map(question => [question.text, 28] as [string, number])],
    results.responses.map(response => [
      response.name, response.email, when(response.respondedAt), when(response.updatedAt),
      ...questions.map(question => {
        const answer = response.answers[question.id];
        return typeof answer === "number" ? answer : answerText(answer);
      }),
    ]));
  addTable("Not Responded", [["Member", 26], ["Email", 32], ["Invitation", 20]],
    results.notResponded.map(member => [member.name, member.email, STATUS_TEXT[member.emailStatus] ?? ""]));
  addTable("Daily Responses", [["Date", 16], ["Responses", 14], ["Total so far", 14]], results.trend.map(day => [day.date, day.responses, day.total]));
  return Buffer.from(await workbook.xlsx.writeBuffer());
}
