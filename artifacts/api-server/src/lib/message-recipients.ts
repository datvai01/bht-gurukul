/**
 * The parents a staff member may write to. Both the recipient list on screen and the send itself use
 * this, so a message can only go to families the sender is allowed to reach: admins reach everyone,
 * teachers and coordinators the families in their own classes.
 */
import { asc, eq } from "drizzle-orm";
import { db } from "@workspace/db";
import { coursesTable, courseLevelsTable, enrollmentsTable, studentsTable } from "@workspace/db/schema";
import { levelScope, type Staff } from "./staff-session";

export interface ParentContact {
  name: string;
  email: string;
  phone: string;
  relation: "Mother" | "Father";
  studentName: string;      // all of this parent's children in the list
  studentCode: string;
  studentIds: number[];
  courses: string[];
}

/** Identifies a parent across children: their email, else their phone. */
export function contactKey(contact: { email?: unknown; phone?: unknown }): string {
  const text = (value: unknown) => (typeof value === "string" ? value.trim().toLowerCase() : "");
  return text(contact.email) || text(contact.phone);
}

/** Students the staff member works with, one row per enrollment. */
async function studentRows(staff: Staff) {
  const scope = await levelScope(staff);
  const rows = await db
    .select({
      courseLevelId:  enrollmentsTable.courseLevelId,
      studentId:      studentsTable.id,
      studentCode:    studentsTable.studentCode,
      studentName:    studentsTable.name,
      curriculumYear: studentsTable.curriculumYear,
      motherName:     studentsTable.motherName,
      motherEmail:    studentsTable.motherEmail,
      motherPhone:    studentsTable.motherPhone,
      motherEmployer: studentsTable.motherEmployer,
      fatherName:     studentsTable.fatherName,
      fatherEmail:    studentsTable.fatherEmail,
      fatherPhone:    studentsTable.fatherPhone,
      fatherEmployer: studentsTable.fatherEmployer,
      courseName:     coursesTable.name,
    })
    .from(studentsTable)
    .leftJoin(enrollmentsTable, eq(enrollmentsTable.studentId, studentsTable.id))
    .leftJoin(courseLevelsTable, eq(courseLevelsTable.id, enrollmentsTable.courseLevelId))
    .leftJoin(coursesTable, eq(coursesTable.id, courseLevelsTable.courseId))
    .orderBy(asc(studentsTable.studentCode));
  return scope === null ? rows : rows.filter(row => row.courseLevelId !== null && scope.has(row.courseLevelId));
}

export async function parentContacts(
  staff: Staff,
  filters: { course?: string; curricYear?: string; employer?: string } = {},
): Promise<Map<string, ParentContact>> {
  const chosen = (value?: string) => (value && value !== "All" ? value : null);
  const course = chosen(filters.course);
  const year = chosen(filters.curricYear);
  const employer = chosen(filters.employer)?.toLowerCase() ?? null;

  type Row = Awaited<ReturnType<typeof studentRows>>[number];
  const students = new Map<number, { row: Row; courses: Set<string> }>();
  for (const row of await studentRows(staff)) {
    const student = students.get(row.studentId) ?? { row, courses: new Set<string>() };
    if (row.courseName) student.courses.add(row.courseName);
    students.set(row.studentId, student);
  }

  const contacts = new Map<string, ParentContact>();
  for (const { row, courses } of students.values()) {
    if (course && !courses.has(course)) continue;
    if (year && row.curriculumYear !== year) continue;
    if (employer && ![row.motherEmployer, row.fatherEmployer].some(e => e?.toLowerCase().includes(employer))) continue;
    for (const [relation, name, email, phone] of [
      ["Mother", row.motherName, row.motherEmail, row.motherPhone],
      ["Father", row.fatherName, row.fatherEmail, row.fatherPhone],
    ] as const) {
      const key = contactKey({ email, phone });
      if (!key) continue;
      const known = contacts.get(key);
      if (known) {
        if (!known.studentIds.includes(row.studentId)) {
          known.studentIds.push(row.studentId);
          known.studentName += `, ${row.studentName}`;
        }
        for (const name of courses) if (!known.courses.includes(name)) known.courses.push(name);
      } else {
        contacts.set(key, {
          name: name ?? relation, email: email?.trim() ?? "", phone: phone?.trim() ?? "", relation,
          studentName: row.studentName, studentCode: row.studentCode, studentIds: [row.studentId], courses: [...courses],
        });
      }
    }
  }
  return contacts;
}

/** Employers of the parents the staff member may write to. */
export async function parentEmployers(staff: Staff): Promise<string[]> {
  const names = (await studentRows(staff)).flatMap(row => [row.motherEmployer?.trim(), row.fatherEmployer?.trim()]);
  return [...new Set(names.filter((name): name is string => !!name))].sort();
}
