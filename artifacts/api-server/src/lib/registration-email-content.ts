/** Builds the registration confirmation email (sent by ./registration-email). */
import { escapeHtml, renderEmailHtml, renderEmailText } from "./bulk-email-content";
import type { OutgoingEmail } from "./email";
import type { RegistrationBalance } from "./registration-balance";

export type RegistrationEmailDetails = {
  memberName: string | null;
  memberCode: string | null;
  isNewMember: boolean;
  studentName: string;
  studentCode: string;
  curriculumYear: string;
  sessionStartDate: string; // YYYY-MM-DD, or blank when not configured
  courses: { name: string; level: string; timing: string }[];
  balance: Pick<RegistrationBalance, "items" | "total" | "onlinePaymentEligible"> | null;
  contactEmail: string;
  contactPhone: string;
};

const money = (value: number) => `$${value.toFixed(2)}`;

function longDate(isoDate: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", year: "numeric", month: "long", day: "numeric" })
    .format(new Date(`${isoDate}T00:00:00Z`));
}

/** Builds the message without its recipient. Everything that came from a form is escaped in the HTML part. */
export function buildRegistrationEmail(details: RegistrationEmailDetails): Pick<OutgoingEmail, "subject" | "text" | "html"> {
  const { balance, courses } = details;
  const due = balance?.items.filter(item => item.balance > 0) ?? [];
  const facts: [string, string][] = [
    ["Student", details.studentName],
    ["Student ID", details.studentCode],
    ["Academic year", details.curriculumYear],
    ...(details.sessionStartDate ? [["Classes start", longDate(details.sessionStartDate)] as [string, string]] : []),
    ...(details.memberName ? [["Member", details.memberName] as [string, string]] : []),
    ...(details.memberCode ? [["Member ID", details.memberCode] as [string, string]] : []),
  ];
  const payment = due.length === 0
    ? "There is nothing to pay for this registration."
    : balance!.onlinePaymentEligible
      ? "If you have not already paid online, please pay at the Temple Administration Desk by Zelle, check or cash."
      : details.isNewMember
        ? "As a new member, please visit the Temple Administration Desk with your ID card (driver's license, passport or state ID) to validate your membership and pay the fees by Zelle, check or cash."
        : "Please pay at the Temple Administration Desk by Zelle, check or cash. Bring your ID card (driver's license, passport or state ID): your membership has not been validated yet.";
  const greeting = `Namaste${details.memberName ? ` ${details.memberName}` : ""},`;
  const intro = `Thank you. ${details.studentName} is registered at the BHT Gurukul for ${details.curriculumYear}.`;
  const changes = "Courses cannot be changed on the website after registration. For any change or question, contact the Gurukul Administration"
    + ` at ${details.contactEmail}${details.contactPhone ? ` or ${details.contactPhone}` : ""}.`;

  const text = [
    greeting, "", intro, "",
    ...facts.map(([label, value]) => `${label}: ${value}`), "",
    "Courses",
    ...courses.map(course => `- ${course.name}, ${course.level} (${course.timing})`), "",
    ...(due.length ? [
      "Fees due when you registered",
      ...due.map(item => `- ${item.label}: ${money(item.balance)}`),
      `Total: ${money(balance!.total)}`, "",
    ] : []),
    payment, "", changes,
  ].join("\n");

  const cell = "padding:4px 0;vertical-align:top";
  const row = (left: string, right: string, extra = "") =>
    `<tr><td style="${cell};padding-right:16px${extra}">${escapeHtml(left)}</td><td style="${cell};text-align:right${extra}">${escapeHtml(right)}</td></tr>`;
  const table = (rows: string) => `<table role="presentation" style="width:100%;border-collapse:collapse;font-size:14px">${rows}</table>`;
  const heading = (title: string) => `<h3 style="font-size:15px;margin:20px 0 6px">${title}</h3>`;
  const body = [
    `<p>${escapeHtml(greeting)}</p><p>${escapeHtml(intro)}</p>`,
    table(facts.map(([label, value]) => row(label, value)).join("")),
    heading("Courses"),
    `<ul style="margin:0;padding-left:20px">${courses.map(course =>
      `<li><strong>${escapeHtml(course.name)}</strong>, ${escapeHtml(course.level)} (${escapeHtml(course.timing)})</li>`).join("")}</ul>`,
    ...(due.length ? [
      heading("Fees due when you registered"),
      table(due.map(item => row(item.label, money(item.balance))).join("")
        + row("Total", money(balance!.total), ";font-weight:bold;border-top:1px solid #e5e5e5")),
    ] : []),
    `<p>${escapeHtml(payment)}</p><p>${escapeHtml(changes)}</p>`,
  ].join("");

  // A name is form input, so line breaks are removed before it goes into the subject header.
  const subject = `BHT Gurukul registration: ${details.studentName} (${details.studentCode})`.replace(/\s+/g, " ");
  return { subject, text: renderEmailText(text), html: renderEmailHtml(subject, body) };
}
