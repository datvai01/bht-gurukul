/**
 * Members and students are deleted together: deleting a member deletes every linked student, and
 * deleting a student also deletes the linked member once no other student is linked to them.
 * Everything that belongs to them (registrations, enrollments, attendance, payments) goes too.
 */
import { createHash } from "node:crypto";
import { inArray, or, sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { membersTable, studentsTable } from "@workspace/db/schema";
import { LIFETIME_YEAR } from "./membership-fees";

export type DeletionRequest = {
  memberIds: number[];
  studentCodes: string[];
  /** When false, deleting students keeps their members. */
  deleteLinkedMembers: boolean;
};

export type DeletionPlan = {
  members: { id: number; memberCode: string | null; name: string; permanent: boolean }[];
  students: { id: number; studentCode: string; name: string; memberId: number | null }[];
  /** Members of deleted students who stay because other students are still linked. */
  keptMembers: { id: number; name: string; otherStudents: number }[];
  /** Total of the payments recorded on the records being deleted. */
  recordedPayments: number;
  /** Identifies exactly this set of records; deleting requires the one that was reviewed. */
  confirmation: string;
};

type Executor = Pick<typeof db, "select" | "execute">;

export async function planDeletion(executor: Executor, request: DeletionRequest): Promise<DeletionPlan> {
  const chosen = request.studentCodes.length
    ? await executor.select({ id: studentsTable.id, memberId: studentsTable.memberId }).from(studentsTable)
      .where(inArray(studentsTable.studentCode, request.studentCodes))
    : [];
  const chosenIds = new Set(chosen.map(student => student.id));
  const memberIds = new Set(request.memberIds);
  const linkedIds = [...new Set(chosen.map(student => student.memberId).filter((id): id is number => id !== null))];

  const affected = memberIds.size || linkedIds.length || chosenIds.size
    ? await executor.select({
      id: studentsTable.id, studentCode: studentsTable.studentCode, name: studentsTable.name, memberId: studentsTable.memberId,
    }).from(studentsTable).where(or(
      memberIds.size || linkedIds.length ? inArray(studentsTable.memberId, [...memberIds, ...linkedIds]) : undefined,
      chosenIds.size ? inArray(studentsTable.id, [...chosenIds]) : undefined,
    ))
    : [];
  const remaining = new Map<number, number>();
  for (const id of linkedIds) {
    if (memberIds.has(id)) continue;
    const others = affected.filter(student => student.memberId === id && !chosenIds.has(student.id)).length;
    if (others || !request.deleteLinkedMembers) remaining.set(id, others);
    else memberIds.add(id);
  }
  const students = affected
    .filter(student => chosenIds.has(student.id) || (student.memberId !== null && memberIds.has(student.memberId)))
    .sort((a, b) => a.id - b.id);

  const lookupIds = [...memberIds, ...remaining.keys()];
  const rows = lookupIds.length ? await executor.select({
    id: membersTable.id, memberCode: membersTable.memberCode, name: membersTable.name, membershipYear: membersTable.membershipYear,
  }).from(membersTable).where(inArray(membersTable.id, lookupIds)) : [];
  const members = rows.filter(row => memberIds.has(row.id)).sort((a, b) => a.id - b.id)
    .map(row => ({ id: row.id, memberCode: row.memberCode, name: row.name ?? `Member ${row.id}`, permanent: row.membershipYear === LIFETIME_YEAR }));

  let recordedPayments = 0;
  if (members.length || students.length) {
    const memberList = sql.join([sql`0`, ...members.map(member => sql`${member.id}`)], sql`, `);
    const studentList = sql.join([sql`0`, ...students.map(student => sql`${student.id}`)], sql`, `);
    const result = await executor.execute(sql`SELECT
      COALESCE((SELECT SUM(amount_paid) FROM membership_payments WHERE member_id IN (${memberList})), 0)
      + COALESCE((SELECT SUM(p.amount_paid) FROM payments p JOIN enrollments e ON e.id = p.enrollment_id WHERE e.student_id IN (${studentList})), 0)
      + COALESCE((SELECT SUM(amount_paid) FROM student_fees WHERE student_id IN (${studentList})), 0) AS total`);
    recordedPayments = Number((result.rows[0] as { total: string }).total);
  }
  return {
    members, students, recordedPayments,
    keptMembers: rows.filter(row => remaining.has(row.id)).map(row => ({ id: row.id, name: row.name ?? `Member ${row.id}`, otherStudents: remaining.get(row.id)! })),
    confirmation: createHash("sha256")
      .update(`members:${members.map(member => member.id).join(",")};students:${students.map(student => student.id).join(",")}`).digest("hex"),
  };
}

/** Deletes exactly the reviewed records, or returns null when they changed since the review. */
export async function deleteRecords(request: DeletionRequest, confirmation: string): Promise<DeletionPlan | null> {
  return db.transaction(async tx => {
    // Locking the members stops a student being registered to them while this runs.
    const preview = await planDeletion(tx, request);
    const memberIds = preview.members.map(member => member.id);
    if (memberIds.length) await tx.select({ id: membersTable.id }).from(membersTable).where(inArray(membersTable.id, memberIds)).for("update");
    const plan = await planDeletion(tx, request);
    if (plan.confirmation !== confirmation) return null;
    if (plan.students.length) await tx.delete(studentsTable).where(inArray(studentsTable.id, plan.students.map(student => student.id)));
    if (plan.members.length) await tx.delete(membersTable).where(inArray(membersTable.id, plan.members.map(member => member.id)));
    return plan;
  });
}
