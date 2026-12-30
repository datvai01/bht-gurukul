import { Router, type IRouter } from "express";
import { adminGate } from "./gate";
import adminUsersRouter from "./admin-users";
import teachersRouter from "./teachers";
import studentsRouter from "./students";
import membersRouter from "./members";
import inventoryRouter from "./inventory";
import announcementsRouter from "./announcements";
import eventsRouter from "./events";
import coursesRouter from "./courses";
import attendanceRouter from "./attendance";
import testimonialsRouter from "./testimonials";
import messagingRouter from "./messaging";
import settingsRouter from "./settings";
import weeklyUpdatesRouter from "./weekly-updates";
import portalUsersRouter from "./portal-users";
import teacherNotesRouter from "./teacher-notes";
import auditRouter from "./audit";
import adminTasksRouter from "./admin-tasks";
import dashboardStatsRouter from "./dashboard-stats";
import bulkEmailRouter from "./bulk-email";
import emailSettingsRouter from "./email-settings";
import membershipTiersRouter from "./membership-tiers";
import recordsRouter from "./records";
import campaignsRouter from "./campaigns";

const router: IRouter = Router();

// Every route below is closed unless lib/admin-access.ts opens it.
router.use(adminGate);

router.use("/dashboard", dashboardStatsRouter);
router.use("/admin-users", adminUsersRouter);
router.use("/teachers", teachersRouter);
router.use("/students", studentsRouter);
router.use("/members", membersRouter);
router.use("/inventory", inventoryRouter);
router.use("/announcements", announcementsRouter);
router.use("/events", eventsRouter);
router.use("/courses", coursesRouter);
router.use("/attendance", attendanceRouter);
router.use("/testimonials", testimonialsRouter);
router.use("/messaging", messagingRouter);
router.use("/settings", settingsRouter);
router.use("/weekly-updates", weeklyUpdatesRouter);
router.use("/portal-users", portalUsersRouter);
router.use("/teacher-notes", teacherNotesRouter);
router.use("/audit", auditRouter);
router.use("/tasks", adminTasksRouter);
router.use("/bulk-email", bulkEmailRouter);
router.use("/email-settings", emailSettingsRouter);
router.use("/membership-tiers", membershipTiersRouter);
router.use("/records", recordsRouter);
router.use("/campaigns", campaignsRouter);

export default router;
