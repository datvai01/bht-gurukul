/**
 * Plans and applies a bulk update workbook. The plan lists what every row would do and is shown to
 * staff first; applying recomputes it inside a transaction and stops if it no longer matches.
 */
import { createHash } from "node:crypto";
import { asc, eq, sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { membersTable, studentsTable, type MembershipTier } from "@workspace/db/schema";
import { MEMBER_COLUMNS, STUDENT_COLUMNS, GRADES, type ParsedWorkbook, type RawRow, type SheetName } from "./bulk-workbook";
import { resolvePrimaryParentContacts, type PrimaryMemberRole } from "./member-context";
import { insertMember } from "./member-identity";
import { isValidMemberNamePart } from "./member-name";
import { isValidMemberEmail, normalizeMemberPhone } from "./member-phone";
import {
  checkMemberInput, effectiveStart, isIsoDate, memberAddressParts, type MemberInput, type MemberRow, type MemberValues,
} from "./member-record";
import { loadFeeContext } from "./membership-fees";
import { templeDate, templeYear } from "./membership";
import { formatStudentCode } from "./student-code";

type StudentRow = typeof studentsTable.$inferSelect;
type StudentValues = Partial<typeof studentsTable.$inferInsert>;
type Executor = Pick<typeof db, "select">;

export type PlannedRow = {
  sheet: SheetName;
  row: number;
  label: string;
  action: "add" | "update" | "none" | "error";
  changes: { field: string; from: string; to: string }[];
  errors: string[];
  warnings: string[];
};
type MemberPlan = PlannedRow & { existing: MemberRow | null; values: MemberValues };
type StudentPlan = PlannedRow & { existing: StudentRow | null; values: StudentValues; member: MemberRow | null; memberRow: MemberPlan | null };
export type BulkPlan = { rows: PlannedRow[]; members: MemberPlan[]; students: StudentPlan[]; digest: string };

const YES_NO = (value: boolean | null | undefined) => value === true ? "Yes" : value === false ? "No" : "";

function phoneCell(phone: string | null | undefined): string {
  const digits = (phone ?? "").replace(/\D/g, "");
  if (digits.length === 10) return `${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6)}`;
  return /^91\d{10}$/.test(digits) ? `+91 ${digits.slice(2, 7)} ${digits.slice(7)}` : phone ?? "";
}

function splitName(name: string | null | undefined): [string, string] {
  const parts = (name ?? "").trim().split(/\s+/);
  return [parts[0] ?? "", parts.slice(1).join(" ")];
}

const validated = (status: string | null | undefined) => status?.trim().toLowerCase() === "validated";

/** A member as the cells of the Members sheet. */
export function memberCells(member: Partial<MemberRow>, tiers: MembershipTier[]): Record<string, string> {
  const [first, last] = splitName(member.name);
  const address = memberAddressParts(member as MemberRow);
  return {
    memberCode: member.memberCode ?? "",
    firstName: member.firstName ?? first, lastName: member.lastName ?? last,
    email: member.email ?? "", phone: phoneCell(member.phone), employer: member.employer ?? "",
    tier: tiers.find(tier => tier.id === member.tierId)?.name ?? "",
    membershipYear: member.membershipYear ? String(member.membershipYear) : "",
    membershipStartDate: member.membershipStartDate ?? "",
    addressLine1: address.addressLine1 ?? "", addressLine2: address.addressLine2 ?? "", city: address.city ?? "",
    state: address.state ?? "", postalCode: address.postalCode ?? "",
    spouseFirstName: member.spouseFirstName ?? "", spouseLastName: member.spouseLastName ?? "",
    spouseEmail: member.spouseEmail ?? "", spousePhone: phoneCell(member.spousePhone),
    pledgeAmount: member.pledgeAmount ?? "", bylawsAffirmed: YES_NO(member.bylawsAffirmed),
    affirmationSignature: member.affirmationSignature ?? "", affirmationDate: member.affirmationDate ?? "",
    verified: YES_NO(validated(member.validationStatus)),
  };
}

/** A student as the cells of the Students sheet. */
export function studentCells(student: Partial<StudentRow>, memberCode: string | null | undefined): Record<string, string> {
  const [firstName, lastName] = splitName(student.name);
  const role = student.primaryMemberRole;
  return {
    studentCode: student.studentCode ?? "", memberCode: memberCode ?? "", memberPhone: "",
    firstName, lastName, dob: student.dob ?? "", grade: student.grade ?? "",
    primaryParent: role === "mother" ? "Mother" : role === "father" ? "Father" : "",
    motherName: student.motherName ?? "", motherPhone: phoneCell(student.motherPhone), motherEmail: student.motherEmail ?? "", motherEmployer: student.motherEmployer ?? "",
    fatherName: student.fatherName ?? "", fatherPhone: phoneCell(student.fatherPhone), fatherEmail: student.fatherEmail ?? "", fatherEmployer: student.fatherEmployer ?? "",
    active: YES_NO(student.isActive ?? true), returning: YES_NO(!(student.isNewStudent ?? true)),
  };
}

function yesNo(value: string | null): boolean | null | undefined {
  if (value === null) return null;
  if (/^(yes|y|true)$/i.test(value)) return true;
  return /^(no|n|false)$/i.test(value) ? false : undefined;
}

function gradeOf(value: string): string | null {
  const cleaned = value.toLowerCase().replace(/grade|\s/g, "");
  if (cleaned === "k" || cleaned === "kg") return "Kindergarten";
  return GRADES.find(grade => grade.toLowerCase() === cleaned || grade.replace(/\D/g, "") === cleaned && /^\d+$/.test(cleaned)) ?? null;
}

/** Cells that differ from the current record; an untouched value is never re-checked or rewritten. */
function touchedCells(raw: RawRow, current: Record<string, string> | null): Record<string, string | null> {
  const touched: Record<string, string | null> = {};
  for (const [key, value] of Object.entries(raw.cells)) {
    if (value === undefined) continue;
    if (current && (value ?? "") === current[key]) continue;
    touched[key] = value;
  }
  return touched;
}

function diff(columns: { key: string; header: string }[], from: Record<string, string>, to: Record<string, string>) {
  return columns.filter(column => (from[column.key] ?? "") !== (to[column.key] ?? ""))
    .map(column => ({ field: column.header, from: from[column.key] ?? "", to: to[column.key] ?? "" }));
}

function duplicated(rows: RawRow[], key: string): Set<string> {
  const seen = new Set<string>(), repeated = new Set<string>();
  for (const { cells } of rows) {
    const value = cells[key]?.toUpperCase();
    if (!value) continue;
    if (seen.has(value)) repeated.add(value);
    seen.add(value);
  }
  return repeated;
}

const headerOf = (columns: { key: string; header: string }[], key: string) => columns.find(column => column.key === key)?.header ?? key;

export async function planBulkUpdate(executor: Executor, workbook: ParsedWorkbook, adminName: string): Promise<BulkPlan> {
  const { tiers } = await loadFeeContext(executor);
  const allMembers = await executor.select().from(membersTable).orderBy(asc(membersTable.id));
  const allStudents = await executor.select().from(studentsTable).orderBy(asc(studentsTable.id));
  const memberByCode = new Map(allMembers.filter(member => member.memberCode).map(member => [member.memberCode!.toUpperCase(), member]));
  const memberById = new Map(allMembers.map(member => [member.id, member]));
  const phoneOwner = new Map(allMembers.filter(member => member.phone).map(member => [member.phone!.replace(/\D/g, ""), member]));

  // ── Members ──
  const repeatedMembers = duplicated(workbook.members, "memberCode");
  const members = workbook.members.map((raw): MemberPlan => {
    const code = raw.cells.memberCode;
    const existing = code ? memberByCode.get(code.toUpperCase()) ?? null : null;
    const plan: MemberPlan = {
      sheet: "Members", row: raw.row, existing, values: {}, changes: [], errors: [], warnings: [], action: "error",
      label: existing?.name ?? [raw.cells.firstName, raw.cells.lastName].filter(Boolean).join(" ") ?? "",
    };
    if (code === null) plan.errors.push("Member ID cannot be cleared.");
    if (code && !existing) plan.errors.push(`Member ID ${code} was not found. Leave the ID blank to add a new member.`);
    if (code && repeatedMembers.has(code.toUpperCase())) plan.errors.push(`Member ID ${code} appears more than once in the file.`);
    if (plan.errors.length) return plan;

    const current = existing ? memberCells(existing, tiers) : null;
    const { tier, verified, bylawsAffirmed, memberCode: _code, ...rest } = touchedCells(raw, current);
    const input = rest as MemberInput;
    if (tier !== undefined) {
      const match = tier === null ? null : tiers.find(candidate => candidate.name.toLowerCase() === tier.toLowerCase());
      if (match === undefined) plan.errors.push(`Membership Type "${tier}" is not in Settings. Choose one from the list.`);
      else input.tierId = match?.id ?? null;
    }
    if (bylawsAffirmed !== undefined) {
      const answer = yesNo(bylawsAffirmed);
      if (answer === undefined) plan.errors.push("Bylaws Affirmed must be Yes or No.");
      else input.bylawsAffirmed = answer;
    }
    const checked = checkMemberInput(input, { existing, tiers });
    plan.errors.push(...Object.values(checked.errors));
    plan.values = checked.values;
    if (verified !== undefined) {
      const answer = verified === null ? undefined : yesNo(verified);
      if (answer === true) {
        Object.assign(plan.values, {
          validationStatus: "Validated", validationDate: new Date(), validatedByAdminName: adminName,
          validationNotes: "Marked verified in a bulk update",
        });
      } else if (answer === undefined || existing) plan.errors.push(existing && answer === false ? "ID Verified cannot be changed back to No here." : "ID Verified must be Yes or No.");
    }
    const phone = plan.values.phone;
    if (phone) {
      const owner = phoneOwner.get(phone);
      if (owner && owner.id !== existing?.id) plan.errors.push(`Phone already belongs to ${owner.name ?? "another member"} (${owner.memberCode ?? `#${owner.id}`}).`);
    }
    const email = plan.values.email;
    const sameEmail = email && allMembers.find(member => member.id !== existing?.id && member.email?.trim().toLowerCase() === email);
    if (sameEmail) plan.warnings.push(`Email is also used by ${sameEmail.name ?? "another member"} (${sameEmail.memberCode ?? `#${sameEmail.id}`}).`);
    const year = plan.values.membershipYear;
    if (existing?.createdAt && year && year < templeYear(existing.createdAt)) {
      plan.warnings.push(`The membership stays active through ${templeYear(existing.createdAt)}, the year it last started.`);
    }
    plan.changes = diff(MEMBER_COLUMNS, current ?? {}, memberCells({ ...(existing ?? {}), ...plan.values }, tiers))
      .filter(change => existing || change.field !== "ID Verified" || change.to === "Yes");
    plan.action = plan.errors.length ? "error" : !existing ? "add" : plan.changes.length ? "update" : "none";
    if (plan.values.name) plan.label = plan.values.name;
    return plan;
  });
  const rowsByPhone = new Map<string, MemberPlan[]>();
  for (const plan of members) if (plan.values.phone) rowsByPhone.set(plan.values.phone, [...(rowsByPhone.get(plan.values.phone) ?? []), plan]);
  for (const [, plans] of rowsByPhone) {
    if (plans.length < 2) continue;
    for (const plan of plans) { plan.errors.push(`The same phone is on rows ${plans.map(other => other.row).join(" and ")}.`); plan.action = "error"; }
  }
  const memberPlanById = new Map(members.filter(plan => plan.existing).map(plan => [plan.existing!.id, plan]));

  // ── Students ──
  const studentByCode = new Map(allStudents.map(student => [student.studentCode.toUpperCase(), student]));
  const repeatedStudents = duplicated(workbook.students, "studentCode");
  const identity = (memberKey: string, name: string, dob: string) => `${memberKey}|${name.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase()}|${dob}`;
  const identities = new Map(allStudents.map(student => [identity(String(student.memberId), student.name, student.dob ?? ""), student.studentCode]));
  const students = workbook.students.map((raw): StudentPlan => {
    const { cells } = raw;
    const existing = cells.studentCode ? studentByCode.get(cells.studentCode.toUpperCase()) ?? null : null;
    const plan: StudentPlan = {
      sheet: "Students", row: raw.row, existing, values: {}, member: null, memberRow: null, changes: [], errors: [], warnings: [], action: "error",
      label: existing?.name ?? [cells.firstName, cells.lastName].filter(Boolean).join(" ") ?? "",
    };
    const { errors, values } = plan;
    if (cells.studentCode === null) errors.push("Student ID cannot be cleared.");
    if (cells.studentCode && !existing) errors.push(`Student ID ${cells.studentCode} was not found. Leave the ID blank to add a new student.`);
    if (cells.studentCode && repeatedStudents.has(cells.studentCode.toUpperCase())) errors.push(`Student ID ${cells.studentCode} appears more than once in the file.`);
    if (errors.length) return plan;

    // The member this student belongs to.
    if (existing) {
      plan.member = existing.memberId ? memberById.get(existing.memberId) ?? null : null;
      const code = cells.memberCode;
      if (code !== undefined && code?.toUpperCase() !== (plan.member?.memberCode ?? "").toUpperCase()) errors.push("A student cannot be moved to another member here.");
      if (cells.memberPhone) plan.warnings.push("Member Phone is only used for new students and was ignored.");
    } else {
      const byCode = cells.memberCode ? memberByCode.get(cells.memberCode.toUpperCase()) ?? null : null;
      const phone = cells.memberPhone ? normalizeMemberPhone(cells.memberPhone) : null;
      const byPhone = phone ? phoneOwner.get(phone) ?? null : null;
      if (cells.memberCode && !byCode) errors.push(`Member ID ${cells.memberCode} was not found.`);
      else if (cells.memberPhone && !phone) errors.push("Member Phone is not a valid phone number.");
      else if (byCode && byPhone && byCode.id !== byPhone.id) errors.push("Member ID and Member Phone belong to different members.");
      else {
        plan.member = byCode ?? byPhone;
        if (!plan.member && phone) plan.memberRow = members.find(row => !row.existing && row.values.phone === phone) ?? null;
        if (!plan.member && !plan.memberRow) errors.push(phone ? "No member has this Member Phone, on file or on the Members sheet." : "Enter the parent's Member ID or Member Phone.");
      }
    }
    if (plan.member) {
      // An existing member's row that is skipped for errors does not hold up their children.
      const row = memberPlanById.get(plan.member.id);
      plan.memberRow = row && row.action !== "error" ? row : null;
    }
    if (plan.memberRow?.action === "error") errors.push(`Fix row ${plan.memberRow.row} on the Members sheet first.`);
    const member: Partial<MemberRow> = { ...(plan.member ?? {}), ...(plan.memberRow?.values ?? {}) };

    const current = existing ? studentCells(existing, plan.member?.memberCode) : null;
    const touched = touchedCells(raw, current);
    const given = (key: string) => key in touched || !existing;
    const names = splitName(existing?.name);
    (["firstName", "lastName"] as const).forEach((key, index) => {
      if (!given(key)) return;
      const value = touched[key]?.replace(/\s+/g, " ");
      if (!value) errors.push(`${headerOf(STUDENT_COLUMNS, key)} is required.`);
      else if (!isValidMemberNamePart(value)) errors.push(`${headerOf(STUDENT_COLUMNS, key)} can contain letters, spaces, hyphens and apostrophes only.`);
      else names[index] = value;
    });
    if (given("firstName") || given("lastName")) values.name = names.join(" ").trim();
    if (given("dob")) {
      const dob = touched.dob;
      const today = templeDate();
      if (!dob) errors.push("Date of Birth is required.");
      else if (!isIsoDate(dob) || dob >= today) errors.push("Date of Birth must be a past date, such as 2016-05-20.");
      else if (Number(today.slice(0, 4)) - Number(dob.slice(0, 4)) - (today.slice(5) < dob.slice(5) ? 1 : 0) > 22) errors.push("Students must be 22 years old or younger.");
      else {
        values.dob = dob;
        if (Number(today.slice(0, 4)) - Number(dob.slice(0, 4)) - (today.slice(5) < dob.slice(5) ? 1 : 0) < 6) plan.warnings.push("Under 6 today: cannot register for courses until old enough on the session start date.");
      }
    }
    if (given("grade")) {
      const grade = touched.grade ? gradeOf(touched.grade) : null;
      if (!touched.grade) errors.push("Grade is required.");
      else if (!grade) errors.push(`Grade "${touched.grade}" is not on the list (Kindergarten to 12th).`);
      else values.grade = grade;
    }
    if (given("primaryParent")) {
      const role = touched.primaryParent?.toLowerCase();
      if (role === "mother" || role === "father") values.primaryMemberRole = role;
      else errors.push("Primary Parent must be Mother or Father.");
    }
    for (const parent of ["mother", "father"] as const) {
      const label = parent === "mother" ? "Mother" : "Father";
      const name = touched[`${parent}Name`];
      if (name !== undefined) {
        if (name && !isValidMemberNamePart(name.replace(/\s+/g, " "))) errors.push(`${label} Name can contain letters, spaces, hyphens and apostrophes only.`);
        else values[`${parent}Name`] = name?.replace(/\s+/g, " ") ?? null;
      }
      const phone = touched[`${parent}Phone`];
      if (phone !== undefined) {
        const digits = phone ? normalizeMemberPhone(phone) : null;
        if (phone && !digits) errors.push(`${label} Phone is not a valid phone number.`);
        else values[`${parent}Phone`] = digits;
      }
      const email = touched[`${parent}Email`];
      if (email !== undefined) {
        if (email && !isValidMemberEmail(email)) errors.push(`${label} Email is not a valid email address.`);
        else values[`${parent}Email`] = email?.toLowerCase() ?? null;
      }
      const employer = touched[`${parent}Employer`];
      if (employer !== undefined) values[`${parent}Employer`] = employer;
    }
    if ("active" in touched) {
      const active = touched.active === null ? undefined : yesNo(touched.active);
      if (typeof active !== "boolean") errors.push("Active must be Yes or No.");
      else values.isActive = active;
    }
    if ("returning" in touched) {
      const returning = touched.returning === null ? undefined : yesNo(touched.returning);
      if (typeof returning !== "boolean") errors.push("Returning Student must be Yes or No.");
      else values.isNewStudent = !returning;
    }
    // The primary parent's name, phone and email come from the member when left blank.
    const role = (values.primaryMemberRole ?? existing?.primaryMemberRole) as PrimaryMemberRole | null | undefined;
    const contactsTouched = !existing || values.primaryMemberRole !== undefined || (role && ["Name", "Phone", "Email"].some(part => `${role}${part}` in touched));
    if (role && contactsTouched && !errors.length) {
      const merged = { ...(existing ?? {}), ...values };
      const contacts = resolvePrimaryParentContacts(role, {
        motherName: merged.motherName ?? undefined, motherPhone: merged.motherPhone ?? undefined, motherEmail: merged.motherEmail ?? undefined, motherEmployer: merged.motherEmployer ?? undefined,
        fatherName: merged.fatherName ?? undefined, fatherPhone: merged.fatherPhone ?? undefined, fatherEmail: merged.fatherEmail ?? undefined, fatherEmployer: merged.fatherEmployer ?? undefined,
      }, { name: member.name ?? null, phone: member.phone ?? null, email: member.email ?? null, employer: member.employer ?? null });
      if (!contacts.ok) errors.push(`Enter a valid ${contacts.field} for the primary parent.`);
      else Object.assign(values, contacts.fields);
    }
    if (!existing && !errors.length) {
      const key = identity(plan.member ? String(plan.member.id) : `new-${plan.memberRow!.row}`, values.name!, values.dob!);
      const match = identities.get(key);
      if (match) errors.push(`This student is already ${match.startsWith("row ") ? `on ${match}` : `on file as ${match}`} for the same member.`);
      else identities.set(key, `row ${raw.row}`);
      values.address = member.address ?? null;
    }
    const memberCode = plan.member?.memberCode ?? (plan.memberRow ? `(new member, row ${plan.memberRow.row})` : "");
    plan.changes = diff(STUDENT_COLUMNS, current ?? {}, studentCells({ ...(existing ?? {}), ...values }, memberCode));
    plan.action = errors.length ? "error" : !existing ? "add" : plan.changes.length ? "update" : "none";
    if (values.name) plan.label = values.name;
    return plan;
  });

  // The member is the same parent (Mother or Father) for all of their children.
  const familyOf = (plan: StudentPlan) => plan.member ? `m${plan.member.id}` : plan.memberRow ? `r${plan.memberRow.row}` : null;
  const planned = new Map(students.filter(plan => plan.existing).map(plan => [plan.existing!.id, plan]));
  const roles = new Map<string, Set<string>>();
  const addRole = (family: string | null, role: string | null | undefined) => {
    if (family && role) roles.set(family, (roles.get(family) ?? new Set()).add(role));
  };
  for (const student of allStudents) {
    const plan = planned.get(student.id);
    addRole(student.memberId ? `m${student.memberId}` : null, plan && plan.action !== "error" ? plan.values.primaryMemberRole ?? student.primaryMemberRole : student.primaryMemberRole);
  }
  for (const plan of students) if (!plan.existing && plan.action === "add") addRole(familyOf(plan), plan.values.primaryMemberRole);
  for (const plan of students) {
    if (plan.action === "error" || !plan.values.primaryMemberRole || plan.existing?.primaryMemberRole === plan.values.primaryMemberRole) continue;
    if ((roles.get(familyOf(plan) ?? "")?.size ?? 0) > 1) {
      plan.errors.push("Primary Parent must be the same for all of this member's children.");
      plan.action = "error";
    }
  }

  const rows = [...members, ...students].map(({ sheet, row, label, action, changes, errors, warnings }) => ({ sheet, row, label, action, changes, errors, warnings }));
  return { rows, members, students, digest: createHash("sha256").update(JSON.stringify(rows)).digest("hex") };
}

export class PlanChangedError extends Error {}

/** Applies every row without errors, all or nothing. */
export async function applyBulkUpdate(workbook: ParsedWorkbook, digest: string, adminName: string): Promise<BulkPlan> {
  return db.transaction(async tx => {
    // Nothing else may change members or students between the check and the update.
    await tx.execute(sql`LOCK TABLE members, students IN SHARE ROW EXCLUSIVE MODE`);
    const plan = await planBulkUpdate(tx, workbook, adminName);
    if (plan.digest !== digest) throw new PlanChangedError();
    const newMembers = new Map<MemberPlan, MemberRow>();
    for (const row of plan.members) {
      if (row.action === "update") await tx.update(membersTable).set(row.values).where(eq(membersTable.id, row.existing!.id));
      if (row.action !== "add") continue;
      const { values } = row;
      newMembers.set(row, await insertMember(tx, {
        ...values, ...effectiveStart(values.membershipYear),
        firstName: values.firstName!, lastName: values.lastName!, name: values.name!, email: values.email!, phone: values.phone!,
        address: values.address ?? null, employer: values.employer ?? null, membershipYear: values.membershipYear ?? null,
        isExistingMember: true, policyAgreed: false, source: "bulk_update",
      }));
    }
    await tx.execute(sql`SELECT pg_advisory_xact_lock(74239, 1)`); // same lock as registration when numbering students
    const [last] = await tx.select({
      number: sql<number>`COALESCE(MAX(CASE WHEN ${studentsTable.studentCode} ~ '^GK-[0-9]+$' THEN substring(${studentsTable.studentCode} FROM 4)::int END), 0)`,
    }).from(studentsTable);
    let number = Number(last.number);
    for (const row of plan.students) {
      if (row.action === "update") await tx.update(studentsTable).set(row.values).where(eq(studentsTable.id, row.existing!.id));
      if (row.action !== "add") continue;
      await tx.insert(studentsTable).values({
        ...row.values, name: row.values.name!, studentCode: formatStudentCode(++number),
        memberId: row.member?.id ?? newMembers.get(row.memberRow!)!.id, isNewStudent: row.values.isNewStudent ?? true, registrationSource: "admin",
      });
    }
    return plan;
  });
}
