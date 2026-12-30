import { Router, type IRouter, type Request } from "express";
import { db } from "@workspace/db";
import { adminUsersTable, adminTasksTable } from "@workspace/db/schema";
import { eq, or, desc, sql } from "drizzle-orm";
import { staffOf } from "../../lib/staff-session";
import { sendFailure, sendGone } from "../../lib/failure";

const router: IRouter = Router();

export const MAX_ADMIN_TASKS = 10;

// The signed-in admin account. Tasks reference admin_users ids, so teacher logins never match.
function resolveActor(req: Request): { id: number; name: string; role: string } | null {
  const staff = staffOf(req);
  return staff?.kind === "admin" ? { id: staff.id, name: staff.name, role: staff.role } : null;
}

function isSuperAdmin(actor: { role: string } | null): boolean {
  return actor?.role === "super_admin";
}

// Only "admin" and "super_admin" DB roles may access task endpoints.
function hasAdminTasksAccess(actor: { role: string } | null): boolean {
  return actor?.role === "super_admin" || actor?.role === "admin";
}

// ── Mapper ────────────────────────────────────────────────────────────────────

function mapTask(t: typeof adminTasksTable.$inferSelect) {
  return {
    id:             t.id,
    title:          t.title,
    description:    t.description,
    assignedToId:   t.assignedToId,
    assignedToName: t.assignedToName,
    createdById:    t.createdById,
    createdByName:  t.createdByName,
    priority:       t.priority,
    status:         t.status,
    dueDate:        t.dueDate,
    reminderDate:   t.reminderDate,
    completedAt:    t.completedAt ? t.completedAt.toISOString() : null,
    createdAt:      t.createdAt  ? t.createdAt.toISOString()   : null,
    updatedAt:      t.updatedAt  ? t.updatedAt.toISOString()   : null,
  };
}

// ── GET /api/admin/tasks ──────────────────────────────────────────────────────
// super_admin (DB role) → all tasks
// others                → tasks they created or are assigned to

router.get("/", async (req, res) => {
  try {
    const actor = resolveActor(req);

    if (!hasAdminTasksAccess(actor)) {
      return res.status(403).json({ error: "Only administrators can use tasks." });
    }

    let rows: typeof adminTasksTable.$inferSelect[];

    if (isSuperAdmin(actor)) {
      rows = await db
        .select()
        .from(adminTasksTable)
        .orderBy(desc(adminTasksTable.createdAt));
    } else if (actor) {
      rows = await db
        .select()
        .from(adminTasksTable)
        .where(
          or(
            eq(adminTasksTable.createdById, actor.id),
            eq(adminTasksTable.assignedToId, actor.id),
          ),
        )
        .orderBy(desc(adminTasksTable.createdAt));
    } else {
      rows = [];
    }

    res.json(rows.map(mapTask));
  } catch (err) {
    sendFailure(req, res, err, "The tasks could not be loaded.");
  }
});

// ── POST /api/admin/tasks ─────────────────────────────────────────────────────
// Creator identity set server-side from resolved actor — never from request body.

router.post("/", async (req, res) => {
  try {
    const actor = resolveActor(req);

    if (!actor) {
      return res.status(401).json({ error: "Please sign in again before adding a task." });
    }
    if (!hasAdminTasksAccess(actor)) {
      return res.status(403).json({ error: "Only administrators can use tasks." });
    }

    const { title, description, assignedToId, assignedToName, priority, status, dueDate, reminderDate } = req.body;

    if (!title?.trim()) {
      return res.status(400).json({ error: "Enter a title for the task." });
    }
    if (title.trim().length > 500) {
      return res.status(400).json({ error: "The title is too long. Keep it to 500 characters or fewer." });
    }

    // Enforce 10-task limit (count all non-deleted tasks regardless of status)
    const [{ count }] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(adminTasksTable);
    if (count >= MAX_ADMIN_TASKS) {
      return res.status(400).json({ error: "The task list is full: it holds at most 10 tasks, including finished ones. Delete a task before adding a new one." });
    }

    // Resolve assignee name server-side if id given but name missing
    let resolvedAssigneeName = assignedToName ?? null;
    if (assignedToId && !resolvedAssigneeName) {
      try {
        const [aRow] = await db
          .select({ name: adminUsersTable.name })
          .from(adminUsersTable)
          .where(eq(adminUsersTable.id, Number(assignedToId)));
        if (aRow) resolvedAssigneeName = aRow.name;
      } catch { /* ignore */ }
    }

    const [item] = await db
      .insert(adminTasksTable)
      .values({
        title:          title.trim(),
        description:    description   ?? null,
        assignedToId:   assignedToId  ? Number(assignedToId) : null,
        assignedToName: resolvedAssigneeName,
        createdById:    actor?.id    ?? null,    // server-derived — never from body
        createdByName:  actor?.name  ?? null,    // server-derived — never from body
        priority:       priority ?? "Medium",
        status:         status   ?? "todo",
        dueDate:        dueDate       ?? null,
        reminderDate:   reminderDate  ?? null,
      })
      .returning();

    res.json(mapTask(item));
  } catch (err) {
    sendFailure(req, res, err, "The task could not be added.");
  }
});

// ── Authorization helpers ─────────────────────────────────────────────────────

// canEdit: super_admin can edit any task; others can only edit tasks they CREATED.
async function canEdit(taskId: number, actor: { id: number; role: string } | null): Promise<boolean> {
  if (isSuperAdmin(actor)) return true;
  if (!actor) return false;

  const [task] = await db
    .select({ createdById: adminTasksTable.createdById })
    .from(adminTasksTable)
    .where(eq(adminTasksTable.id, taskId));

  if (!task) return false;
  return task.createdById === actor.id;
}

// canUpdateStatus: super_admin, the creator, OR the assignee can update status.
async function canUpdateStatus(taskId: number, actor: { id: number; role: string } | null): Promise<boolean> {
  if (isSuperAdmin(actor)) return true;
  if (!actor) return false;

  const [task] = await db
    .select({ createdById: adminTasksTable.createdById, assignedToId: adminTasksTable.assignedToId })
    .from(adminTasksTable)
    .where(eq(adminTasksTable.id, taskId));

  if (!task) return false;
  return task.createdById === actor.id || task.assignedToId === actor.id;
}

// ── PUT /api/admin/tasks/:id ──────────────────────────────────────────────────

router.put("/:id", async (req, res) => {
  try {
    const id    = parseInt(req.params.id);
    const actor = resolveActor(req);

    if (!hasAdminTasksAccess(actor)) {
      return res.status(403).json({ error: "Only administrators can use tasks." });
    }
    if (!(await canEdit(id, actor))) {
      return res.status(403).json({ error: "Only the person who created this task, or the super admin, can change it." });
    }

    const { title, description, assignedToId, assignedToName, priority, status, dueDate, reminderDate } = req.body;
    const completedAt = status === "done" ? new Date() : null;

    let resolvedAssigneeName = assignedToName ?? null;
    if (assignedToId && !resolvedAssigneeName) {
      try {
        const [aRow] = await db
          .select({ name: adminUsersTable.name })
          .from(adminUsersTable)
          .where(eq(adminUsersTable.id, Number(assignedToId)));
        if (aRow) resolvedAssigneeName = aRow.name;
      } catch { /* ignore */ }
    }

    const [item] = await db
      .update(adminTasksTable)
      .set({
        title:          title?.trim() ?? undefined,
        description:    description   ?? null,
        assignedToId:   assignedToId  ? Number(assignedToId) : null,
        assignedToName: resolvedAssigneeName,
        priority:       priority      ?? "Medium",
        status:         status        ?? "todo",
        dueDate:        dueDate       ?? null,
        reminderDate:   reminderDate  ?? null,
        completedAt,
        updatedAt:      new Date(),
      })
      .where(eq(adminTasksTable.id, id))
      .returning();

    if (!item) return sendGone(res, "task");
    res.json(mapTask(item));
  } catch (err) {
    sendFailure(req, res, err, "The task could not be saved.");
  }
});

// ── PATCH /api/admin/tasks/:id/status ────────────────────────────────────────
// Creator, assignee, AND super_admin may update status.

router.patch("/:id/status", async (req, res) => {
  try {
    const id    = parseInt(req.params.id);
    const actor = resolveActor(req);

    if (!hasAdminTasksAccess(actor)) {
      return res.status(403).json({ error: "Only administrators can use tasks." });
    }
    if (!(await canUpdateStatus(id, actor))) {
      return res.status(403).json({ error: "Only the person who created this task, the person it is assigned to, or the super admin can change its status." });
    }

    const { status } = req.body;
    const completedAt = status === "done" ? new Date() : null;

    const [item] = await db
      .update(adminTasksTable)
      .set({ status, completedAt, updatedAt: new Date() })
      .where(eq(adminTasksTable.id, id))
      .returning();

    if (!item) return sendGone(res, "task");
    res.json(mapTask(item));
  } catch (err) {
    sendFailure(req, res, err, "The task's status could not be changed.");
  }
});

// ── DELETE /api/admin/tasks/:id ───────────────────────────────────────────────

router.delete("/:id", async (req, res) => {
  try {
    const id    = parseInt(req.params.id);
    const actor = resolveActor(req);

    if (!hasAdminTasksAccess(actor)) {
      return res.status(403).json({ error: "Only administrators can use tasks." });
    }
    if (!(await canEdit(id, actor))) {
      return res.status(403).json({ error: "Only the person who created this task, or the super admin, can delete it." });
    }

    await db.delete(adminTasksTable).where(eq(adminTasksTable.id, id));
    res.json({ success: true });
  } catch (err) {
    sendFailure(req, res, err, "The task could not be deleted.");
  }
});

export default router;
