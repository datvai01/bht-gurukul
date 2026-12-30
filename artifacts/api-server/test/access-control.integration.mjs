/**
 * Integration tests for who can reach what under /api/admin, against a running API that uses
 * MEMBER_EMAIL_PROVIDER=console. Every route in src/routes/admin is found from the source, so a
 * route added later is covered without changing this file.
 *
 *   DATABASE_URL=… TEST_BASE_URL=http://localhost:3001 API_LOG_FILE=../../../api-dev.log \
 *     node --test artifacts/api-server/test/access-control.integration.mjs
 *
 * Test accounts, courses and records are created and removed.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { accessFor } from "../src/lib/admin-access.ts";

const require = createRequire(new URL("../package.json", import.meta.url));
const pg = createRequire(new URL("../../../lib/db/package.json", import.meta.url))("pg");
const bcrypt = require("bcryptjs");

const BASE = process.env.TEST_BASE_URL ?? "http://localhost:3001";
const LOG = process.env.API_LOG_FILE ?? new URL("../../../../api-dev.log", import.meta.url).pathname;
const TAG = `acctest${Date.now().toString(36)}`;
const FORGED = { "X-User-Role": "admin", "X-User-Email": "admin@gurukul.org", "X-User-Phone": "", "X-User-Name": "Super Admin" };

const db = new pg.Client(process.env.DATABASE_URL);
const q = async (sql, params) => (await db.query(sql, params)).rows;
const id = async (sql, params) => (await q(`${sql} RETURNING id`, params))[0].id;

function client(extraHeaders = {}) {
  const cookies = {};
  const call = async (method, path, body, headers = {}) => {
    const response = await fetch(BASE + path, {
      method,
      headers: { "Content-Type": "application/json", Origin: BASE, Cookie: Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; "), ...extraHeaders, ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const header of response.headers.getSetCookie()) {
      const [pair] = header.split(";");
      const index = pair.indexOf("=");
      if (/Max-Age=0/.test(header)) delete cookies[pair.slice(0, index)]; else cookies[pair.slice(0, index)] = pair.slice(index + 1);
    }
    return { status: response.status, body: await response.json().catch(() => ({})) };
  };
  call.cookies = cookies;
  return call;
}

// Every METHOD + path registered under routes/admin, with ids that do not exist.
function allRoutes() {
  const dir = new URL("../src/routes/admin/", import.meta.url);
  const index = readFileSync(new URL("index.ts", dir), "utf8");
  const files = Object.fromEntries([...index.matchAll(/import (\w+) from "\.\/([\w-]+)"/g)].map(m => [m[1], m[2]]));
  const routes = [];
  for (const [, mount, name] of index.matchAll(/router\.use\("([^"]+)", (\w+)\)/g)) {
    const source = readFileSync(new URL(`${files[name]}.ts`, dir), "utf8");
    for (const [, method, path] of source.matchAll(/^router\.(get|post|put|patch|delete)\("([^"]+)"/gm)) {
      routes.push([method.toUpperCase(), (mount + path).replace(/:\w+/g, "999999999").replace(/\/$/, "")]);
    }
  }
  assert.ok(readdirSync(dir).length > 20 && routes.length > 100, `only ${routes.length} routes found`);
  return routes;
}

let nextPhone = Number(String(Date.now()).slice(-5));
const phone = () => `61455${String(nextPhone++ % 100000).padStart(5, "0")}`;
const ids = {};
const who = {};

async function addTeacher(name, category = "Teacher") {
  const number = phone();
  const pin = "4826";
  const written = `(${number.slice(0, 3)}) ${number.slice(3, 6)}-${number.slice(6)}`;
  const teacherId = await id("INSERT INTO teachers (name, email, phone, category, status) VALUES ($1, $2, $3, $4, 'Active')", [`${TAG} ${name}`, `${name}.${TAG}@example.com`.toLowerCase(), written, category]);
  const userId = await id("INSERT INTO portal_users (name, phone, pin_hash, role) VALUES ($1, $2, $3, $4)", [`${TAG} ${name}`, number, await bcrypt.hash(pin, 4), category === "Assistant" ? "assistant" : "teacher"]);
  const call = client();
  const seen = loggedCodes("staff login").length;
  const started = await call("POST", "/api/auth/pin-login", { phone: number, pin });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.equal(call.cookies.portal_session, undefined);   // the PIN alone opens nothing
  for (let i = 0; i < 50 && loggedCodes("staff login").length === seen; i++) await new Promise(r => setTimeout(r, 100));
  const login = await call("POST", "/api/auth/pin-login/verify", { code: loggedCodes("staff login").at(-1) });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  assert.ok(Date.parse(login.body.sessionExpiresAt) > Date.now() + 7_000_000);
  return { teacherId, userId, phone: number, pin, call };
}

const loggedCodes = (kind = "admin login") => readFileSync(LOG, "utf8").split(new RegExp(`DEV: ${kind}[^\\n]*code`)).slice(1)
  .map(part => part.slice(0, 400).match(/code[^:]*:\s*\S*"(\d{6})"/)?.[1]).filter(Boolean);

async function addAdmin(name, role, extra = {}) {
  const number = phone();
  const pin = "4826";
  const adminId = await id("INSERT INTO admin_users (name, email, phone, pin_hash, role, status, assigned_course_id, linked_teacher_id) VALUES ($1, $2, $3, $4, $5, 'active', $6, $7)",
    [`${TAG} ${name}`, `${name}.${TAG}@example.com`.toLowerCase(), number, await bcrypt.hash(pin, 4), role, extra.courseId ?? null, extra.teacherId ?? null]);
  const call = client();
  const seen = loggedCodes().length;
  assert.equal((await call("POST", "/api/auth/admin-login", { credential: number, secret: pin })).status, 200);
  for (let i = 0; i < 50 && loggedCodes().length === seen; i++) await new Promise(r => setTimeout(r, 100));
  const code = loggedCodes().at(-1);
  const verify = await call("POST", "/api/auth/admin-login/verify", { code });
  assert.equal(verify.status, 200, JSON.stringify(verify.body));
  return { adminId, phone: number, pin, call };
}

async function addCourse(name) {
  const courseId = await id("INSERT INTO courses (name, description, level, age_group, schedule, instructor, icon) VALUES ($1, '', 'All', 'All', '', 'TBD', 'x')", [`${TAG} ${name}`]);
  const levelId = await id("INSERT INTO course_levels (course_id, level_number, class_name, capacity, enrolled) VALUES ($1, 1, 'Level 1', 20, 0)", [courseId]);
  const sectionId = await id("INSERT INTO course_sections (course_level_id, section_name, capacity) VALUES ($1, 'A', 20)", [levelId]);
  const studentId = await id("INSERT INTO students (student_code, name, dob, grade, mother_name, mother_email, mother_phone) VALUES ($1, $2, '2015-04-02', '4th', 'Parent', $3, $4)", [`${TAG}-${name}`, `${TAG} ${name} child`, `${name}.parent.${TAG}@example.com`.toLowerCase(), phone()]);
  await q("INSERT INTO enrollments (student_id, course_level_id, section_id, status, enroll_date) VALUES ($1, $2, $3, 'Enrolled', '2026-01-01')", [studentId, levelId, sectionId]);
  return { courseId, levelId, sectionId, studentId };
}

before(async () => {
  await db.connect();
  ids.mine = await addCourse("Mine");
  ids.other = await addCourse("Other");
  who.teacher = await addTeacher("Teacher");
  who.unassigned = await addTeacher("Unassigned");
  who.assistant = await addTeacher("Assistant", "Assistant");
  await q("INSERT INTO teacher_assignments (teacher_id, course_id, level_from, level_to) VALUES ($1, $2, 1, 99)", [who.teacher.teacherId, ids.mine.courseId]);
  await q("INSERT INTO section_assignments (teacher_id, section_id, role) VALUES ($1, $2, 'Assistant')", [who.assistant.teacherId, ids.mine.sectionId]);
  who.coordinator = await addAdmin("Coordinator", "course_coordinator", { courseId: ids.mine.courseId });
  who.operations = await addAdmin("Operations", "operations_manager");
  who.admin = await addAdmin("Admin", "admin");
});

after(async () => {
  const like = [`${TAG}%`];
  await q("DELETE FROM weekly_updates WHERE title LIKE $1", like);
  await q("DELETE FROM admin_messages WHERE subject LIKE $1", like);
  await q("DELETE FROM students WHERE name LIKE $1", like);
  const family = [`family.${TAG}@example.com`];
  await q("DELETE FROM students WHERE member_id IN (SELECT id FROM members WHERE email = $1)", family);
  await q("DELETE FROM members WHERE name LIKE $1 OR email = $2", [...like, ...family]);
  await q("DELETE FROM courses WHERE name LIKE $1", like);
  await q("DELETE FROM portal_users WHERE name LIKE $1", like);
  await q("DELETE FROM audit_logs WHERE admin_name LIKE $1", like);
  await q("DELETE FROM member_access_challenges WHERE phone_hash = ANY($1)", [[who.coordinator, who.operations, who.admin].filter(Boolean).map(a => `admin-login:${a.adminId}`)]);
  await q("DELETE FROM member_access_challenges WHERE phone_hash = ANY($1)", [[who.teacher, who.unassigned, who.assistant].filter(Boolean).map(t => `portal-login:${t.userId}`)]);
  await q("DELETE FROM admin_users WHERE name LIKE $1", like);
  await q("DELETE FROM teachers WHERE name LIKE $1", like);
  await db.end();
});

test("no admin route answers without a login, even with forged identity headers", async () => {
  const forged = client(FORGED);
  const badCookie = client({ ...FORGED, Cookie: "admin_session=eyJhZG1pbklkIjoxLCJleHBpcmVzQXQiOjk5OTk5OTk5OTl9.AAAA; portal_session=eyJ1c2VySWQiOjF9.AAAA" });
  for (const [method, path] of allRoutes()) {
    const body = method === "GET" ? undefined : {};
    for (const call of [forged, badCookie]) {
      const { status, body: answer } = await call(method, `/api/admin${path}`, body);
      if (accessFor(method, path) === "public") {
        if (path !== "/students/meta") assert.ok(status >= 400 && status < 500, `${method} ${path} → ${status}`);
      } else {
        assert.equal(status, 401, `${method} ${path} → ${status}`);
        assert.equal(answer.code, "session-required");
      }
    }
  }
});

test("each role reaches only its own routes", async () => {
  const roles = { teacher: "teacher", assistant: "assistant", coordinator: "course_coordinator", operations: "operations_manager" };
  for (const [method, path] of allRoutes()) {
    const access = accessFor(method, path);
    if (access === "public") continue;
    for (const [key, role] of Object.entries(roles)) {
      // Forged headers must not raise a real session either.
      if (access.includes(role)) continue;
      const { status } = await who[key].call(method, `/api/admin${path}`, method === "GET" ? undefined : {}, FORGED);
      assert.equal(status, 403, `${role} ${method} ${path} → ${status}`);
    }
  }
});

test("the screens each role uses still load", async () => {
  const pages = {
    teacher: ["/courses", "/attendance/levels", "/weekly-updates", "/weekly-updates/form-meta", "/teacher-notes", "/announcements", "/events", "/teachers", "/messaging/recipients", "/messaging/employers", "/messaging/daily-stats", "/messaging/teacher-inbox"],
    assistant: ["/courses", "/attendance/levels"],
    coordinator: ["/courses", "/teachers", "/teachers/assistants", "/inventory", "/events", "/announcements", "/testimonials", "/attendance/levels", "/weekly-updates", "/messaging/inbox", "/messaging/messages"],
    operations: ["/dashboard/summary", "/dashboard/stats", "/announcements", "/events", "/courses", "/teachers", "/inventory", "/attendance/summary", "/members", "/students", "/membership-tiers"],
    admin: ["/dashboard/stats", "/admin-users", "/portal-users", "/audit", "/settings", "/members", "/students", "/tasks", "/teachers", "/membership-tiers"],
  };
  for (const [key, paths] of Object.entries(pages)) for (const path of paths) {
    const { status, body } = await who[key].call("GET", `/api/admin${path}`);
    assert.equal(status, 200, `${key} ${path} → ${status} ${JSON.stringify(body)}`);
  }
});

test("teachers and assistants see only their own classes and families", async () => {
  for (const key of ["teacher", "assistant"]) {
    const { call } = who[key];
    assert.deepEqual((await call("GET", "/api/admin/courses")).body.map(c => c.id), [ids.mine.courseId], key);
    assert.deepEqual((await call("GET", "/api/admin/attendance/levels")).body.map(l => l.id), [ids.mine.levelId], key);
    for (const path of [l => `/courses/levels/${l}/students`, l => `/courses/levels/${l}/sections`, l => `/attendance?levelId=${l}&date=2026-01-01`, l => `/attendance/history?levelId=${l}`]) {
      assert.equal((await call("GET", `/api/admin${path(ids.mine.levelId)}`)).status, 200);
      assert.equal((await call("GET", `/api/admin${path(ids.other.levelId)}`)).status, 403);
    }
  }
  const recipients = (await who.teacher.call("GET", "/api/admin/messaging/recipients")).body;
  assert.deepEqual(recipients.map(r => r.studentCode), [`${TAG}-Mine`]);
  // No assignment means nothing, not everything.
  const none = who.unassigned.call;
  for (const path of ["/courses", "/attendance/levels", "/messaging/recipients"]) assert.deepEqual((await none("GET", `/api/admin${path}`)).body, []);
  assert.deepEqual((await none("GET", "/api/admin/weekly-updates/form-meta")).body, { courses: [], levels: [], sections: [] });
});

test("attendance and weekly updates are recorded under the signed-in name", async () => {
  const record = levelId => ({ courseLevelId: levelId, date: "2026-01-04", records: [{ studentId: ids.mine.studentId, status: "Present" }], recordedBy: "Someone else" });
  assert.equal((await who.teacher.call("POST", "/api/admin/attendance", record(ids.other.levelId))).status, 403);
  assert.equal((await who.teacher.call("POST", "/api/admin/attendance", record(ids.mine.levelId))).status, 200);
  const [saved] = await q("SELECT recorded_by FROM attendance_records WHERE course_level_id = $1", [ids.mine.levelId]);
  assert.equal(saved.recorded_by, `${TAG} Teacher`);

  const update = level => ({ courseId: level.courseId, levelId: level.levelId, courseName: "x", levelName: "x", weekStart: "2026-01-04", weekEnd: "2026-01-10", title: `${TAG} update`, content: "x", status: "Published", teacherName: "Someone else" });
  assert.equal((await who.teacher.call("POST", "/api/admin/weekly-updates", update(ids.other))).status, 403);
  const created = await who.teacher.call("POST", "/api/admin/weekly-updates", update(ids.mine));
  assert.equal(created.status, 200);
  assert.equal(created.body.teacherName, `${TAG} Teacher`);
  for (const [method, path, body] of [["PUT", "", update(ids.mine)], ["PATCH", "/publish", {}], ["DELETE", "", undefined]]) {
    assert.equal((await who.coordinator.call(method, `/api/admin/weekly-updates/${created.body.id}${path}`, body)).status, 403, method);
  }
  assert.equal((await who.teacher.call("PUT", `/api/admin/weekly-updates/${created.body.id}`, update(ids.mine))).status, 200);
});

test("coordinators change only their own course and cannot widen their access", async () => {
  const { call } = who.coordinator;
  assert.equal((await call("PUT", `/api/admin/courses/levels/${ids.mine.levelId}`, { className: "Level 1" })).status, 200);
  assert.equal((await call("PUT", `/api/admin/courses/levels/${ids.other.levelId}`, { className: "x" })).status, 403);
  assert.equal((await call("DELETE", `/api/admin/courses/sections/${ids.other.sectionId}`)).status, 403);
  assert.equal((await call("PUT", `/api/admin/courses/${ids.other.courseId}`, { name: "x" })).status, 403);
  const path = `/api/admin/teachers/${who.unassigned.teacherId}/course-assignments`;
  assert.equal((await call("PUT", path, { courseIds: [ids.other.courseId] })).status, 403);
  assert.equal((await call("PUT", path, { courseIds: [ids.mine.courseId] })).status, 200);
  assert.equal((await call("PUT", path, { courseIds: [] })).status, 200);
});

test("an operations manager looks after students and members under their own name", async () => {
  const { call } = who.operations;
  const by = `${TAG} Operations`;
  const family = { firstName: "Office", lastName: "Family", email: `family.${TAG}@example.com`, phone: phone() };
  const added = await call("POST", "/api/admin/members", family);
  assert.equal(added.status, 201, JSON.stringify(added.body));
  const member = `/api/admin/members/${added.body.id}`;
  assert.equal((await call("PUT", member, { employer: "Temple" })).status, 200);
  assert.equal((await call("PATCH", `${member}/validate`, { idCardTypeSeen: "Passport" })).status, 200);
  const paid = await call("POST", `${member}/membership-payment`, { amountDue: 20, amountPaid: 20, paymentStatus: "Paid", paymentMethod: "Cash" });
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  assert.equal(paid.body.updatedByAdminName, by);
  assert.equal((await call("PATCH", `${member}/renew`, { amountDue: 20, amountPaid: 20, paymentStatus: "Paid" })).status, 200);
  const detail = await call("GET", member);
  assert.deepEqual([detail.status, detail.body.employer, detail.body.validatedByAdminName], [200, "Temple", by]);

  // Registering a child needs no code from the parent, as for admins.
  const lookup = await call("POST", "/api/admin/members/lookup", { phone: family.phone });
  assert.equal(lookup.status, 200, JSON.stringify(lookup.body));
  assert.equal((await who.coordinator.call("POST", "/api/admin/members/lookup", { phone: family.phone })).status, 403);
  const [level] = await q(`SELECT l.id FROM course_levels l JOIN courses c ON c.id = l.course_id
    WHERE l.status = 'Active' AND c.archived_at IS NULL AND c.fee IS NOT NULL AND c.age_group LIKE '6+%' ORDER BY l.id LIMIT 1`);
  const address = "123 Maple Dr, Powell, OH 43065";
  assert.equal((await call("PATCH", member, { address })).status, 200);
  const registered = await call("POST", "/api/admin/students", {
    firstName: "Office", lastName: "Child", dob: `${new Date().getFullYear() - 10}-04-02`, grade: "4th", primaryMemberRole: "mother",
    address, policyAccepted: true, enrollments: [{ courseLevelId: level.id, sectionId: null }],
    motherName: "Office Family", motherPhone: family.phone, motherEmail: family.email,
    memberId: added.body.id, memberContextToken: lookup.body.memberContextToken,
  });
  assert.equal(registered.status, 201, JSON.stringify(registered.body));

  const student = `/api/admin/students/${TAG}-Mine`;
  assert.ok((await call("GET", "/api/admin/students")).body.some(row => JSON.stringify(row).includes(`${TAG}-Mine`)));
  assert.equal((await call("PATCH", student, { grade: "5th" })).status, 200);
  for (const isActive of [false, true]) assert.equal((await call("PATCH", `${student}/status`, { isActive })).status, 200);
  const [enrollment] = await q("SELECT id FROM enrollments WHERE student_id = $1", [ids.mine.studentId]);
  await q("INSERT INTO payments (enrollment_id, amount_due, amount_paid, payment_status) VALUES ($1, 35, 0, 'Pending')", [enrollment.id]);
  const received = await call("POST", `${student}/mark-paid`, { enrollmentIds: [enrollment.id], paymentMethod: "Cash" });
  assert.equal(received.status, 200, JSON.stringify(received.body));
  const [payment] = await q("SELECT payment_status, received_by_admin_name FROM payments WHERE enrollment_id = $1", [enrollment.id]);
  assert.deepEqual(payment, { payment_status: "Paid", received_by_admin_name: by });
  const [{ n }] = await q("SELECT COUNT(*)::int AS n FROM audit_logs WHERE admin_name = $1", [by]);
  assert.ok(n >= 6, `only ${n} audit entries`);

  // Coordinators and teachers stay out, also on the routes parents use.
  for (const key of ["coordinator", "teacher"]) {
    for (const path of ["/api/admin/members", member, "/api/admin/students", `${member}/students`]) {
      assert.equal((await who[key].call("GET", path)).status, 403, `${key} ${path}`);
    }
    assert.equal((await who[key].call("PATCH", member, { policyAgreed: true })).status, 403, key);
  }
  for (const [method, path] of [["POST", "/records/delete"], ["GET", "/records/bulk/guide"], ["POST", "/bulk-email/send"], ["GET", "/campaigns"], ["POST", "/campaigns/1/launch"], ["GET", "/campaigns/1/results"], ["POST", "/membership-tiers"]]) {
    assert.equal((await call(method, `/api/admin${path}`, method === "GET" ? undefined : {})).status, 403, path);
  }
});

test("changes from another website are refused", async () => {
  const { status } = await who.admin.call("POST", "/api/admin/announcements", { title: `${TAG}`, content: "x" }, { Origin: "https://evil.example" });
  assert.equal(status, 403);
});

test("a large parent broadcast needs a second admin, whatever the browser says", async () => {
  const recipients = [];
  for (let i = 0; i < 11; i++) {
    const email = `p${i}.${TAG}@example.com`;
    const studentId = await id("INSERT INTO students (student_code, name, dob, grade, mother_name, mother_email) VALUES ($1, $2, '2015-04-02', '4th', 'Parent', $3)", [`${TAG}-B${i}`, `${TAG} child ${i}`, email]);
    await q("INSERT INTO enrollments (student_id, course_level_id, status, enroll_date) VALUES ($1, $2, 'Enrolled', '2026-01-01')", [studentId, ids.mine.levelId]);
    recipients.push({ name: "x", email, studentName: "x" });
  }
  const message = { subject: `${TAG} hello`, body: "x", recipients, audienceType: "parents", parentRecipientCount: 0 };
  assert.equal((await who.teacher.call("POST", "/api/admin/messaging/send", message)).status, 403);
  const self = await who.admin.call("POST", "/api/admin/messaging/send", { ...message, secondaryAdminCredential: who.admin.phone, secondaryAdminSecret: who.admin.pin });
  assert.equal(self.status, 403);
  // Calling the parents "teachers" does not avoid the approval either.
  const disguised = { ...message, audienceType: "both", teacherIds: [who.assistant.teacherId], teacherEmails: recipients.map(r => r.email).join(",") };
  assert.equal((await who.teacher.call("POST", "/api/admin/messaging/send", disguised)).status, 403);
  const approved = await who.teacher.call("POST", "/api/admin/messaging/send", { ...message, secondaryAdminCredential: who.admin.phone, secondaryAdminSecret: who.admin.pin });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.sent, 11);
  await q("DELETE FROM students WHERE student_code LIKE $1", [`${TAG}-B%`]);
});

test("a message goes to the chosen staff only, and only parents in the list are stored", async () => {
  const send = body => who.teacher.call("POST", "/api/admin/messaging/send", { subject: `${TAG} staff`, body: "x", ...body });
  assert.equal((await send({ audienceType: "everyone", recipients: [] })).status, 400);
  assert.equal((await send({ audienceType: "teachers", teacherIds: [999999999] })).status, 400);
  assert.equal((await send({ audienceType: "teachers", teacherIds: [] })).status, 400);
  // "Both" with no teacher ticked must not turn into a message to every teacher.
  const [family] = (await who.teacher.call("GET", "/api/admin/messaging/recipients")).body;
  assert.equal((await send({ audienceType: "both", recipients: [family], teacherIds: [] })).status, 200);
  assert.equal((await q("SELECT audience_type FROM admin_messages WHERE subject = $1", [`${TAG} staff`]))[0].audience_type, "parents");
  await q("DELETE FROM admin_messages WHERE subject = $1", [`${TAG} staff`]);
  assert.equal((await send({ audienceType: "teachers", teacherIds: [who.unassigned.teacherId] })).status, 200);
  const has = async key => (await who[key].call("GET", "/api/admin/messaging/teacher-inbox")).body.some(m => m.subject === `${TAG} staff`);
  assert.equal(await has("unassigned"), true);
  assert.equal(await has("teacher"), false);
});

test("the super admin account and password are out of reach of everyone else", async () => {
  const [root] = await q("SELECT id, name, pin_hash FROM admin_users WHERE role = 'super_admin'");
  const attempts = [
    ["POST", "/admin-users/super-admin/change-password", { overridePin: "0000000000", currentPassword: "x", newPassword: "a-long-new-password" }],
    ["PUT", `/admin-users/${root.id}`, { name: "x", status: "inactive" }],
    ["PATCH", `/admin-users/${root.id}/reset-pin`, {}], ["DELETE", `/admin-users/${root.id}`, undefined],
  ];
  for (const [method, path, body] of attempts) assert.equal((await who.admin.call(method, `/api/admin${path}`, body)).status, 403, path);
  assert.deepEqual((await q("SELECT id, name, pin_hash FROM admin_users WHERE role = 'super_admin'"))[0], root);
});

test("parents' feeds and payment amounts need a verified membership", async () => {
  const anyone = client(FORGED);
  for (const path of ["/api/weekly-updates", "/api/weekly-updates?phone=6145550100", "/api/admin-messages"]) assert.equal((await anyone("GET", path)).status, 401, path);
  assert.equal((await anyone("POST", "/api/payments/create-intent", { studentCode: `${TAG}-Mine` })).status, 404);
});

test("a parent who confirms the emailed code sees updates for their own children's classes only", async () => {
  const number = phone();
  const memberId = await id("INSERT INTO members (name, first_name, last_name, email, phone) VALUES ($1, $1, 'Parent', $2, $3)", [`${TAG} Member`, `member.${TAG}@example.com`, number]);
  await q("UPDATE students SET member_id = $1 WHERE id = $2", [memberId, ids.mine.studentId]);
  for (const level of [ids.mine, ids.other]) {
    await q("INSERT INTO weekly_updates (course_id, course_name, level_id, level_name, week_start, week_end, title, content, status, teacher_name, created_by, published_at) VALUES ($1, 'x', $2, 'x', '2026-02-01', '2026-02-07', $3, 'x', 'Published', 'T', 'nobody', NOW())", [level.courseId, level.levelId, `${TAG} feed ${level.levelId}`]);
  }
  const parent = client();
  const seen = loggedCodes("member").length;
  const request = await parent("POST", "/api/admin/members/email-verification/request", { phone: number, memberType: "existing" });
  assert.equal(request.status, 200, JSON.stringify(request.body));
  for (let i = 0; i < 50 && loggedCodes("member").length === seen; i++) await new Promise(r => setTimeout(r, 100));
  assert.equal((await parent("POST", "/api/admin/members/email-verification/verify", { phone: number, memberType: "existing", code: loggedCodes("member").at(-1) })).status, 200);
  const feed = await parent("GET", "/api/weekly-updates");
  assert.equal(feed.status, 200);
  assert.deepEqual(feed.body.map(u => u.title).filter(t => t.includes("feed")), [`${TAG} feed ${ids.mine.levelId}`]);
  assert.equal((await parent("GET", "/api/admin-messages")).status, 200);
  assert.equal((await parent("GET", "/api/admin/members")).status, 401);
  await parent("POST", "/api/auth/parent-logout");
  assert.equal((await parent("GET", "/api/weekly-updates")).status, 401);
});

test("a PIN is changed only from the owner's own session", async () => {
  const change = { phone: who.assistant.phone, currentPin: who.assistant.pin, newPin: "7351" };
  assert.equal((await client()("POST", "/api/auth/change-pin", change)).status, 401);
  assert.equal((await client()("POST", "/api/auth/change-admin-pin", change)).status, 404);
  assert.equal((await who.assistant.call("POST", "/api/auth/change-pin", { currentPin: "0000", newPin: "7351" })).status, 403);
  assert.equal((await who.assistant.call("POST", "/api/auth/change-pin", change)).status, 200);
  await q("DELETE FROM member_access_challenges WHERE phone_hash = $1", [`portal-login:${who.assistant.userId}`]);
  assert.equal((await client()("POST", "/api/auth/pin-login", { phone: who.assistant.phone, pin: "7351" })).status, 200);
  assert.equal((await who.coordinator.call("POST", "/api/auth/change-pin", { currentPin: who.coordinator.pin, newPin: "7351" })).status, 200);
});

test("guessing a PIN is stopped after five tries, also when sent all at once", async () => {
  const guess = pin => client()("POST", "/api/auth/pin-login", { phone: who.unassigned.phone, pin });
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => guess(String(1000 + i))));
  assert.equal(results.filter(r => r.status === 401).length, 4);
  assert.equal(results.filter(r => r.status === 429).length, 16);
  assert.equal((await guess(who.unassigned.pin)).status, 429);
  await q("UPDATE portal_users SET locked_until = NOW() AT TIME ZONE 'UTC' - INTERVAL '1 minute' WHERE id = $1", [who.unassigned.userId]);
  await q("DELETE FROM member_access_challenges WHERE phone_hash = $1", [`portal-login:${who.unassigned.userId}`]);
  assert.equal((await guess(who.unassigned.pin)).status, 200);

  const admin = pin => client()("POST", "/api/auth/admin-login", { credential: who.operations.phone, secret: pin });
  const tries = await Promise.all(Array.from({ length: 12 }, (_, i) => admin(String(1000 + i))));
  assert.equal(tries.filter(r => r.status === 401).length, 5);
  assert.equal((await admin(who.operations.pin)).status, 429);
});

test("signing out and deactivation end access at once", async () => {
  await q("UPDATE portal_users SET status = 'inactive' WHERE id = $1", [who.teacher.userId]);
  assert.equal((await who.teacher.call("GET", "/api/admin/courses")).status, 401);
  await q("UPDATE admin_users SET status = 'inactive' WHERE id = $1", [who.coordinator.adminId]);
  assert.equal((await who.coordinator.call("GET", "/api/admin/courses")).status, 401);
  await who.assistant.call("POST", "/api/auth/admin-logout");
  assert.deepEqual(Object.keys(who.assistant.call.cookies), []);
  assert.equal((await who.assistant.call("GET", "/api/admin/courses")).status, 401);
});
