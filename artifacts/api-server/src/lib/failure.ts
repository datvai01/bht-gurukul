import { randomBytes } from "node:crypto";
import type { ErrorRequestHandler, Request, Response } from "express";
// @ts-expect-error Node's strip-types test runner requires explicit TS extensions.
import { pgError } from "./pg-error.ts";

/**
 * Failure messages for people, not programmers: every one says what could not be done, why, and
 * what to do next. Routes call sendFailure() in their catch blocks. A cause the user can fix (a
 * duplicate, a record still in use, a missing value) is explained; anything else gets a short
 * reference that is also written to the server log, so support can find the real error.
 */

export const WRONG_ORIGIN =
  "For security, this was blocked because it did not come from the Gurukul website. Refresh the page and try again.";
export const ADMIN_SIGN_IN = "Your sign-in has ended or your account is not an administrator. Please sign in again.";

// One entry per unique rule in the database (lib/db/ddl/schema.sql).
const DUPLICATES: Record<string, string> = {
  teachers_email_unique: "Another staff member already uses this email address. Each staff member needs their own.",
  portal_users_phone_unique: "Another staff login already uses this phone number. Each staff member needs their own.",
  members_phone_uniq: "Another member already uses this phone number.",
  members_phone_normalized_uniq: "Another member already uses this phone number.",
  members_member_code_unique: "Another member was given the same member ID at the same moment. Please try again.",
  membership_tiers_name_unique: "A membership type with this name already exists.",
  membership_payments_member_year_uniq: "A payment is already on file for this member and year. Refresh the page to see it.",
  students_student_code_unique: "Another student was given the same student ID at the same moment. Please try again.",
  student_registrations_student_year_uniq: "This student is already registered for this school year.",
  enrollment_registration_level_uniq: "This student is already registered for this course level.",
  payments_enrollment_id_unique: "A payment record already exists for this course registration. Refresh the page to see it.",
  student_fees_student_type_uniq: "This fee is already on the student's record. Refresh the page to see it.",
};

// Records that cannot be deleted while something else depends on them.
const STILL_USED: Record<string, string> = {
  enrollments_course_level_id_course_levels_id_fk:
    "Students are, or were, registered in it, and their history must be kept. Archive the course or set the level to inactive instead.",
  students_member_id_members_id_fk: "Students are still linked to this member.",
};

const FIELDS: Record<string, string> = {
  title: "title", name: "name", content: "text", message: "message", description: "description", date: "date", time: "time",
  category: "category", email: "email address", phone: "phone number", quote: "testimonial text", detail: "description of the person",
  week_start: "week start date", week_end: "week end date", section_name: "section name", class_name: "level name",
  level_number: "level number", course_id: "course", course_level_id: "level", level_id: "level", section_id: "section",
  student_id: "student", member_id: "member", teacher_id: "staff member", assigned_to_id: "person it is assigned to", status: "status",
  tier_id: "membership type", fee: "fee", capacity: "class size",
};
const field = (column?: string) => column ? FIELDS[column] ?? column.replace(/_/g, " ") : null;

const UNREACHABLE = /^(ECONN|ETIMEDOUT|ENOTFOUND|EPIPE|EAI_AGAIN|08|57P0|53[23]00)/;

/** The reason in plain words when it is one we recognise, otherwise null. */
export function knownReason(err: unknown): { status: number; reason: string } | null {
  const known = pgError(err);
  if (!known) return null;
  const { code, constraint = "", column, message = "" } = known;
  if (code === "23505") {
    return { status: 409, reason: DUPLICATES[constraint] ?? "A record with the same details already exists." };
  }
  if (code === "23503" || code === "23001") {
    if (code === "23001" || message.startsWith("update or delete")) {
      return { status: 409, reason: STILL_USED[constraint] ?? "Other records still use it. Remove or change those first." };
    }
    const target = Object.keys(FIELDS).filter(key => key.endsWith("_id")).find(key => constraint.includes(`_${key}_`));
    return { status: 409, reason: `The ${field(target) ?? "record"} you chose no longer exists. Refresh the page and choose again.` };
  }
  if (code === "23502") return { status: 400, reason: `The ${field(column) ?? "required information"} is missing. Fill it in and try again.` };
  if (code === "23514") return { status: 400, reason: "One of the values is not allowed. Check what you entered and try again." };
  if (code === "22001") return { status: 400, reason: "One of the entries is too long. Shorten it and try again." };
  if (code === "22003") return { status: 400, reason: "One of the numbers is too large. Check the amounts and try again." };
  if (["22P02", "22007", "22008"].includes(code)) {
    return { status: 400, reason: "One of the values is not a valid number or date. Check what you entered and try again." };
  }
  if (["40001", "40P01", "55P03"].includes(code)) {
    return { status: 409, reason: "Someone else was changing the same record at that moment. Please try again." };
  }
  if (UNREACHABLE.test(code)) {
    return { status: 503, reason: "The system's database is not responding right now. Please try again in a few minutes." };
  }
  return null;
}

/** Answers a failed request. `what` is a full sentence: "The course could not be saved." */
export function failureBody(req: Request, err: unknown, what: string, advice = "Something unexpected went wrong in the system. Please try again."): { status: number; error: string; reference?: string } {
  const known = knownReason(err);
  if (known && known.status < 500) {
    req.log.warn({ err }, what);
    return { status: known.status, error: `${what} ${known.reason}` };
  }
  const reference = randomBytes(3).toString("hex").toUpperCase();
  req.log.error({ err, reference }, what);
  const reason = known?.reason ?? advice;
  return {
    status: known?.status ?? 500, reference,
    error: `${what} ${reason} If it keeps happening, tell the administrator and mention reference ${reference}.`,
  };
}

// Routes without their own catch block still say what failed.
const AREAS: readonly (readonly [RegExp, string])[] = [
  [/^\/api\/admin\/settings/, "The settings"],
  [/^\/api\/admin\/membership-tiers/, "The membership types and fees"],
  [/^\/api\/admin\/attendance/, "The attendance"],
  [/^\/api\/admin\/notifications/, "The parent notifications"],
  [/^\/api\/admin\/teacher-notes/, "Your notes"],
  [/^\/api\/admin\/records\/delete$/, "The records"],
  [/^\/api\/admin\/records/, "The members and students"],
  [/^\/api\/admin\/campaigns/, "The campaign"],
  [/^\/api\/surveys/, "Your answers"],
  [/^\/api\/settings/, "The website details"],
  [/^\/api\/payments/, "The payment details"],
];

/** Last stop for any /api error, so the browser always gets a readable message and never an HTML page. */
export const apiErrorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) return next(err);
  const type = (err as { type?: string } | null)?.type;
  if (type === "entity.too.large") {
    res.status(413).json({ error: "This is too large to send. Shorten the text or choose fewer records, and try again." });
    return;
  }
  if (type === "entity.parse.failed") {
    res.status(400).json({ error: "The information was damaged on its way to the server. Refresh the page and try again." });
    return;
  }
  const path = req.originalUrl.split("?")[0] ?? "";
  const area = AREAS.find(([pattern]) => pattern.test(path))?.[1] ?? "Your request";
  const action = area === "Your request" ? "completed" : req.method === "GET" || path.endsWith("/bulk/file") || path.endsWith("-preview") ? "loaded"
    : req.method === "DELETE" || path.endsWith("/delete") ? "deleted" : "saved";
  sendFailure(req, res, err, `${area} could not be ${action}.`);
};

export function sendFailure(req: Request, res: Response, err: unknown, what: string): void {
  if (res.headersSent) { req.log.error({ err }, what); res.end(); return; }
  const { status, ...body } = failureBody(req, err, what);
  res.status(status).json(body);
}

/** 404 for a record that was there when the page was loaded. `thing` reads after "This": "course". */
export function sendGone(res: Response, thing: string): void {
  res.status(404).json({
    error: `This ${thing} no longer exists. Someone may have deleted it. Refresh the page to see the latest list.`, code: "not-found",
  });
}
