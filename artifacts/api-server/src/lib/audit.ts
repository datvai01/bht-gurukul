import { db } from "@workspace/db";
import { auditLogsTable } from "@workspace/db/schema";
import type { Request } from "express";
import { staffOf } from "./staff-session";

export type AuditModule =
  | "Student Registration"
  | "Staff Management"
  | "Communication Hub"
  | "Course Management"
  | "User Management"
  | "Member Management"
  | "Settings Management"
  | "Inventory"
  | "Academic Management"
  | "Operations"
  | "Campaigns";

export type AuditAction =
  | "Add"
  | "Edit"
  | "Delete"
  | "Validate"
  | "Status Change"
  | "Config Update";

export interface AuditOpts {
  moduleName:     AuditModule;
  actionType:     AuditAction;
  entityName:     string;
  entityId?:      string | number | null;
  previousValue?: unknown;
  newValue?:      unknown;
  curriculumYear?: string | null;
  // Overrides the signed-in staff member, for routes that already loaded the admin.
  actor?:         { name: string; role: string };
}

/** Who is acting: the signed-in staff member, or a parent using the registration form. */
export function getAdminInfo(req: Request): { adminName: string; adminRole: string } {
  const staff = staffOf(req);
  if (!staff) return { adminName: "Online registration", adminRole: "parent" };
  return { adminName: staff.name, adminRole: staff.role === "super_admin" ? "admin" : staff.role };
}

export async function writeAudit(req: Request, opts: AuditOpts): Promise<void> {
  try {
    const { adminName, adminRole } = opts.actor
      ? { adminName: opts.actor.name, adminRole: opts.actor.role }
      : getAdminInfo(req);
    const ip =
      (req.headers["x-forwarded-for"] as string | undefined)
        ?.split(",")[0]
        ?.trim() ?? (req.socket?.remoteAddress ?? null);

    const staff = staffOf(req);
    await db.insert(auditLogsTable).values({
      adminUserId:    staff?.kind === "admin" ? staff.id : null,
      adminName,
      userRole:       adminRole,
      moduleName:     opts.moduleName,
      actionType:     opts.actionType,
      entityName:     opts.entityName,
      entityId:       opts.entityId != null ? String(opts.entityId) : null,
      previousValue:  opts.previousValue != null ? JSON.stringify(opts.previousValue) : null,
      newValue:       opts.newValue      != null ? JSON.stringify(opts.newValue)      : null,
      curriculumYear: opts.curriculumYear ?? null,
      ipAddress:      ip,
      userAgent:      (req.headers["user-agent"] as string | undefined) ?? null,
    });
  } catch (err) {
    console.error("[audit] Failed to write audit record:", err);
  }
}
