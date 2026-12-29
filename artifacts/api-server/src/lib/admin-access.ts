/**
 * Who may call each /api/admin route. Pure data and matching, so it can be unit tested.
 *
 * Anything not listed here is for admins only, so a new route is closed until it is opened on
 * purpose. Paths are matched exactly (numeric ids only): an unusual spelling of a path falls
 * through to "admins only" instead of matching a more generous rule.
 * Keep the staff rules in step with artifacts/gurukul/src/admin/rbac.ts, which hides the screens.
 */
export type StaffRole =
  | "super_admin"
  | "admin"
  | "course_coordinator"
  | "operations_manager"
  | "teacher"
  | "assistant";

export type Access = "public" | readonly StaffRole[];

const ADMINS = ["super_admin", "admin"] as const;
const COORDINATORS = [...ADMINS, "course_coordinator"] as const;
const TEACHERS = [...COORDINATORS, "teacher"] as const;
const CLASSROOM = [...TEACHERS, "assistant"] as const;
const OFFICE = [...ADMINS, "operations_manager"] as const;
const ALL_STAFF = [...CLASSROOM, "operations_manager"] as const;

type Rule = readonly [methods: string, path: RegExp, access: Access];

// The parent registration form uses these without a staff login. Each handler checks the
// parent's emailed-code cookie itself before returning or changing a family's data.
const PUBLIC_RULES: readonly Rule[] = [
  ["POST", /^\/members\/(existing-email-hint|lookup)$/, "public"],
  ["POST", /^\/members\/(email-verification|phone-verification|access)\/(request|verify)$/, "public"],
  ["PATCH", /^\/members\/\d+(\/renew)?$/, "public"],
  ["GET", /^\/members\/\d+\/(students|membership-payment)$/, "public"],
  ["GET", /^\/students\/meta$/, "public"],
  ["POST", /^\/students(\/check-duplicate)?$/, "public"],
  ["GET", /^\/students\/[^/]+\/(payment-balance|current-registration)$/, "public"],
  ["POST", /^\/students\/[^/]+\/payment-choice$/, "public"],
  ["PATCH", /^\/students\/[^/]+\/current-registration$/, "public"],
];

const STAFF_RULES: readonly Rule[] = [
  ["GET", /^\/dashboard\/(summary|stats)$/, OFFICE],
  ["GET", /^\/(announcements|events|courses)$/, ALL_STAFF],

  // Student and Member Management for the office. Deleting, merging duplicates, linking old records,
  // bulk Excel updates and bulk email are not listed, so they stay with admins.
  ["GET", /^\/(students|members|members\/\d+|membership-tiers)$/, OFFICE],
  ["POST", /^\/members(\/\d+\/membership-payment)?$/, OFFICE],
  ["PUT", /^\/members\/\d+$/, OFFICE],
  ["PATCH", /^\/members\/\d+\/validate$/, OFFICE],
  ["PATCH", /^\/students\/(payments|fees)\/\d+$/, OFFICE],
  ["PATCH", /^\/students\/enrollments\/\d+\/section$/, OFFICE],
  ["PATCH", /^\/students\/[^/]+(\/(status|subjects))?$/, OFFICE],
  ["POST", /^\/students\/[^/]+\/mark-paid$/, OFFICE],

  // Staff Management. Adding and deleting staff stay with admins; the teachers router limits
  // coordinators to people who work only in their course, and hides contact details from teachers.
  ["GET", /^\/teachers$/, [...TEACHERS, "operations_manager"]],
  ["GET", /^\/teachers\/(assistants|\d+\/course-assignments)$/, COORDINATORS],
  ["POST", /^\/teachers\/\d+\/reset-pin$/, COORDINATORS],
  ["PUT", /^\/teachers\/\d+(\/course-assignments)?$/, COORDINATORS],

  // Course Management. Creating, archiving and deleting a course stay with admins; the courses
  // router limits coordinators to the course they are assigned to.
  ["GET", /^\/courses\/levels\/\d+\/(sections|students)$/, CLASSROOM],
  ["PUT", /^\/courses\/\d+$/, COORDINATORS],
  ["POST", /^\/courses\/\d+\/levels$/, COORDINATORS],
  ["PUT,DELETE", /^\/courses\/(levels|sections)\/\d+$/, COORDINATORS],
  ["POST", /^\/courses\/levels\/\d+\/sections$/, COORDINATORS],
  ["POST", /^\/courses\/sections\/\d+\/assign$/, COORDINATORS],
  ["DELETE", /^\/courses\/sections\/\d+\/unassign\/\d+$/, COORDINATORS],

  // Classroom
  ["GET", /^\/attendance\/summary$/, OFFICE],
  ["GET", /^\/attendance(\/levels|\/history)?$/, CLASSROOM],
  ["POST", /^\/attendance$/, CLASSROOM],
  ["GET", /^\/weekly-updates(\/form-meta)?$/, TEACHERS],
  ["POST", /^\/weekly-updates$/, TEACHERS],
  ["PUT,DELETE", /^\/weekly-updates\/\d+$/, TEACHERS],
  ["PATCH", /^\/weekly-updates\/\d+\/publish$/, TEACHERS],
  ["GET,POST", /^\/teacher-notes$/, TEACHERS],
  ["PUT,DELETE", /^\/teacher-notes\/\d+$/, TEACHERS],

  // Communication Hub. Teachers and coordinators write to the families in their own
  // classes only (lib/message-recipients.ts); the public website's content
  // and the contact inbox belong to admins and coordinators.
  ["GET", /^\/messaging\/(recipients|employers|daily-stats|teacher-inbox)$/, TEACHERS],
  ["POST", /^\/messaging\/send$/, TEACHERS],
  ["GET", /^\/messaging\/(messages|inbox)$/, COORDINATORS],
  ["PATCH", /^\/messaging\/inbox\/\d+\/read$/, COORDINATORS],
  ["DELETE", /^\/messaging\/inbox\/\d+$/, COORDINATORS],
  ["POST", /^\/(announcements|testimonials|events)$/, COORDINATORS],
  ["PUT,DELETE", /^\/(announcements|testimonials|events)\/\d+$/, COORDINATORS],
  ["PATCH", /^\/announcements\/\d+\/toggle$/, COORDINATORS],
  ["GET", /^\/testimonials$/, COORDINATORS],

  // Inventory (operations managers see the low-stock card on the dashboard)
  ["GET", /^\/inventory$/, [...COORDINATORS, "operations_manager"]],
  ["POST", /^\/inventory$/, COORDINATORS],
  ["PUT,DELETE", /^\/inventory\/\d+$/, COORDINATORS],
  ["PATCH", /^\/inventory\/\d+\/replenish$/, COORDINATORS],
];

export function accessFor(method: string, path: string): Access {
  const verb = method === "HEAD" ? "GET" : method.toUpperCase();
  const clean = path.length > 1 ? path.replace(/\/$/, "") : path;
  for (const [methods, pattern, access] of [...PUBLIC_RULES, ...STAFF_RULES]) {
    if (methods.split(",").includes(verb) && pattern.test(clean)) return access;
  }
  return ADMINS;
}
