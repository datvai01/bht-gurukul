/**
 * Bulk work on members and students from the admin portal (any admin).
 *
 *   POST /api/admin/records/delete-preview   exactly what a delete would remove
 *   POST /api/admin/records/delete           delete the reviewed records
 *   GET  /api/admin/records/bulk/guide       columns, required fields and rules
 *   POST /api/admin/records/bulk/file        workbook with the chosen (or all) members and students
 *   POST /api/admin/records/bulk/preview     what an uploaded workbook would change
 *   POST /api/admin/records/bulk/apply       apply it (?digest= from the preview)
 */
import express, { Router, type IRouter, type Request, type Response } from "express";
import { asc, inArray } from "drizzle-orm";
import { db } from "@workspace/db";
import { membersTable, studentsTable } from "@workspace/db/schema";
import { getVerifiedAdmin, isSameOriginRequest, type VerifiedAdmin } from "../../lib/admin-session";
import { writeAudit } from "../../lib/audit";
import { applyBulkUpdate, memberCells, planBulkUpdate, PlanChangedError, studentCells, type BulkPlan } from "../../lib/bulk-update";
import {
  CLEAR, GENERAL_GUIDELINES, MEMBER_COLUMNS, readWorkbook, STUDENT_COLUMNS, WorkbookError, writeWorkbook,
} from "../../lib/bulk-workbook";
import { deleteRecords, planDeletion, type DeletionRequest } from "../../lib/delete-records";
import { loadFeeContext } from "../../lib/membership-fees";
import { pgErrorInfo } from "../../lib/pg-error";

const router: IRouter = Router();
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const MAX_IDS = 10_000;

async function requireAdmin(req: Request, res: Response): Promise<VerifiedAdmin | null> {
  if (req.method !== "GET" && !isSameOriginRequest(req)) {
    res.status(403).json({ error: "A same-origin request is required." });
    return null;
  }
  const admin = await getVerifiedAdmin(req);
  if (!admin) res.status(401).json({ error: "An active admin session is required." });
  return admin;
}

function parseIds(value: unknown): number[] | null {
  return Array.isArray(value) && value.length <= MAX_IDS && value.every(id => Number.isSafeInteger(id) && id > 0) ? [...new Set(value as number[])] : null;
}

// ── Delete ────────────────────────────────────────────────────────────────────
function parseDeletion(body: unknown): DeletionRequest | null {
  const { memberIds = [], studentCodes = [], deleteLinkedMembers = true } = (body ?? {}) as Record<string, unknown>;
  const ids = parseIds(memberIds);
  if (!ids || !Array.isArray(studentCodes) || studentCodes.length > MAX_IDS || !studentCodes.every(code => typeof code === "string" && code)) return null;
  if (!ids.length && !studentCodes.length) return null;
  return { memberIds: ids, studentCodes: [...new Set(studentCodes as string[])], deleteLinkedMembers: deleteLinkedMembers !== false };
}

router.post("/delete-preview", async (req, res) => {
  if (!await requireAdmin(req, res)) return;
  const request = parseDeletion(req.body);
  if (!request) return void res.status(400).json({ error: "Select at least one member or student to delete." });
  res.json(await planDeletion(db, request));
});

router.post("/delete", async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const request = parseDeletion(req.body);
  const confirmation = (req.body as { confirmation?: unknown })?.confirmation;
  if (!request || typeof confirmation !== "string") return void res.status(400).json({ error: "Review what will be deleted first." });
  const plan = await deleteRecords(request, confirmation);
  if (!plan) return void res.status(409).json({ error: "These records changed since you reviewed them. Review the list again before deleting." });
  await writeAudit(req, {
    moduleName: "Member Management", actionType: "Delete",
    entityName: `${plan.members.length} member(s), ${plan.students.length} student(s)`,
    entityId: [...plan.members.map(member => member.memberCode ?? `#${member.id}`), ...plan.students.map(student => student.studentCode)].slice(0, 50).join(", "),
    previousValue: { members: plan.members, students: plan.students, recordedPayments: plan.recordedPayments, deletedBy: admin.name },
  });
  res.json({ success: true, deletedMembers: plan.members.length, deletedStudents: plan.students.length });
});

// ── Bulk update ───────────────────────────────────────────────────────────────
router.get("/bulk/guide", async (req, res) => {
  if (!await requireAdmin(req, res)) return;
  const columns = (list: typeof MEMBER_COLUMNS) => list.map(({ header, required, guide, example }) => ({ header, required, guide, example }));
  res.json({ rules: GENERAL_GUIDELINES, clearWord: CLEAR, members: columns(MEMBER_COLUMNS), students: columns(STUDENT_COLUMNS) });
});

router.post("/bulk/file", async (req, res) => {
  if (!await requireAdmin(req, res)) return;
  const { memberIds, blank } = (req.body ?? {}) as { memberIds?: unknown; blank?: boolean };
  const ids = memberIds === undefined ? null : parseIds(memberIds);
  if (memberIds !== undefined && !ids?.length) return void res.status(400).json({ error: "Select at least one member." });
  const { tiers } = await loadFeeContext();
  const members = blank ? [] : await db.select().from(membersTable).where(ids ? inArray(membersTable.id, ids) : undefined).orderBy(asc(membersTable.id));
  const students = blank ? [] : await db.select().from(studentsTable).where(ids ? inArray(studentsTable.memberId, ids) : undefined).orderBy(asc(studentsTable.id));
  const codes = new Map(members.map(member => [member.id, member.memberCode]));
  const file = await writeWorkbook({
    members: members.map(member => memberCells(member, tiers)),
    students: students.map(student => studentCells(student, codes.get(student.memberId ?? 0))),
    tierNames: tiers.filter(tier => tier.isActive).map(tier => tier.name),
  });
  res.setHeader("Content-Type", XLSX);
  res.setHeader("Content-Disposition", 'attachment; filename="bht-members-students.xlsx"');
  res.send(file);
});

function summary(plan: BulkPlan) {
  const total = (sheet: string, action: string) => plan.rows.filter(row => row.sheet === sheet && row.action === action).length;
  const counts = (sheet: string) => ({ add: total(sheet, "add"), update: total(sheet, "update"), none: total(sheet, "none"), error: total(sheet, "error") });
  return { members: counts("Members"), students: counts("Students") };
}

const upload = express.raw({ type: [XLSX, "application/octet-stream"], limit: "10mb" });

// Checks access before the file is read, then turns known problems into messages for staff.
function withWorkbook(handler: (admin: VerifiedAdmin, file: Buffer, req: Request, res: Response) => Promise<void>) {
  return async (req: Request, res: Response) => {
    const admin = await requireAdmin(req, res);
    if (!admin) return;
    await new Promise<void>((resolve, reject) => upload(req, res, err => err ? reject(err) : resolve())).then(async () => {
      if (!Buffer.isBuffer(req.body) || !req.body.length) return void res.status(400).json({ error: "Choose the Excel file to upload." });
      await handler(admin, req.body, req, res);
    }).catch(err => {
      if (err instanceof WorkbookError) return void res.status(400).json({ error: err.message });
      if (err instanceof PlanChangedError) return void res.status(409).json({ error: "Records changed since you reviewed this file. Check the changes again before applying." });
      if ((err as { type?: string }).type === "entity.too.large") return void res.status(413).json({ error: "The file is larger than 10 MB." });
      if (pgErrorInfo(err)?.code === "23505") return void res.status(409).json({ error: "A phone number is being swapped between members. Update them in two separate files. Nothing was changed." });
      req.log.error({ err }, "Bulk update failed");
      res.status(500).json({ error: "The bulk update could not be completed. Nothing was changed." });
    });
  };
}

router.post("/bulk/preview", withWorkbook(async (admin, file, _req, res) => {
  const workbook = await readWorkbook(file);
  const plan = await planBulkUpdate(db, workbook, admin.name);
  res.json({ summary: summary(plan), rows: plan.rows.filter(row => row.action !== "none" || row.warnings.length), notes: workbook.notes, digest: plan.digest });
}));

router.post("/bulk/apply", withWorkbook(async (admin, file, req, res) => {
  const digest = typeof req.query.digest === "string" ? req.query.digest : "";
  if (!/^[0-9a-f]{64}$/.test(digest)) return void res.status(400).json({ error: "Review the changes before applying them." });
  const plan = await applyBulkUpdate(await readWorkbook(file), digest, admin.name);
  const counts = summary(plan);
  await writeAudit(req, {
    moduleName: "Member Management", actionType: "Edit",
    entityName: `Bulk update: ${counts.members.add + counts.students.add} added, ${counts.members.update + counts.students.update} updated`,
    newValue: {
      appliedBy: admin.name, summary: counts,
      rows: plan.rows.filter(row => row.action === "add" || row.action === "update").slice(0, 1000)
        .map(row => ({ sheet: row.sheet, action: row.action, name: row.label, changes: row.changes })),
    },
  });
  res.json({ success: true, summary: counts });
}));

export default router;
