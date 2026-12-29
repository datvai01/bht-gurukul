/**
 * Integration tests for academic and staff operations against a running API using the console
 * email provider (so admin sign-in codes appear in the API log).
 *
 *   DATABASE_URL=… TEST_BASE_URL=http://localhost:3001 API_LOG_FILE=../../../api-dev.log \
 *     node --test artifacts/api-server/test/admin-academic.integration.mjs
 *
 * Covers: courses/levels/sections/assignments and schedule conflicts, teachers and portal PIN
 * logins, attendance, inventory, teacher notes and limits, admin tasks and roles, and public
 * content administration (announcements, events, testimonials). All fixtures are tagged and
 * removed afterwards; initially active testimonials are restored.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const pg = createRequire(new URL("../../../lib/db/package.json", import.meta.url))("pg");

const BASE = process.env.TEST_BASE_URL ?? "http://localhost:3001";
const LOG = process.env.API_LOG_FILE ?? new URL("../../../../api-dev.log", import.meta.url).pathname;
const ADMIN_EMAIL = "admin@gurukul.org";
const ADMIN_PASSWORD = process.env.TEST_ADMIN_PASSWORD ?? "JaiHanuman2026$";
const TAG = `acadtest${Date.now().toString(36)}`;
const STARTED = new Date();

const db = new pg.Client(process.env.DATABASE_URL);
const q = async (sql, params) => (await db.query(sql, params)).rows;
const id = async (sql, params) => (await q(`${sql} RETURNING id`, params))[0].id;

function client() {
  const cookies = {};
  const call = async (method, path, body, opts = {}) => {
    const headers = {};
    headers.Cookie = Object.entries({ ...cookies, ...(opts.cookies ?? {}) }).map(([k, v]) => `${k}=${v}`).join("; ");
    if (body !== undefined) headers["Content-Type"] = "application/json";
    headers.Origin = opts.origin ?? BASE;
    const response = await fetch(BASE + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const header of response.headers.getSetCookie()) {
      const [pair] = header.split(";");
      const index = pair.indexOf("=");
      const name = pair.slice(0, index);
      if (/Max-Age=0/.test(header)) delete cookies[name]; else cookies[name] = pair.slice(index + 1);
    }
    const text = await response.text();
    let parsed = {};
    try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { text }; }
    return { status: response.status, body: parsed, headers: response.headers, text };
  };
  call.cookies = cookies;
  return call;
}

function loggedCodes(kind) {
  const splitter = new RegExp(`DEV: ${kind}[^\\n]*code`);
  return readFileSync(LOG, "utf8").split(splitter).slice(1)
    .map(part => part.slice(0, 500).match(/code[^:]*:\s*\S*"(\d{6})"/)?.[1])
    .filter(Boolean);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitForCode(kind, previousCount) {
  for (let i = 0; i < 80 && loggedCodes(kind).length === previousCount; i++) await sleep(100);
  const codes = loggedCodes(kind);
  assert.ok(codes.length > previousCount, `no ${kind} code was logged`);
  return codes.at(-1);
}

const twoDigits = () => String(Math.floor(Math.random() * 100)).padStart(2, "0");
const PHONE_PREFIX = `7${twoDigits()}5${twoDigits()}`;
let phoneCounter = 1000;
const nextPhone = () => `${PHONE_PREFIX}${phoneCounter++}`;
const FORGED = { "X-User-Role": "admin", "X-User-Email": ADMIN_EMAIL, "X-User-Name": "Super Admin" };

const admin = client();
const publicClient = client();
const fixtures = {};
let deactivatedTestimonials = [];

async function signInAdminWithPin(call, adminId, phone, pin) {
  await q("DELETE FROM member_access_challenges WHERE phone_hash = $1", [`admin-login:${adminId}`]);
  const before = loggedCodes("admin login").length;
  const started = await call("POST", "/api/auth/admin-login", { credential: phone, secret: pin });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.equal(started.body.verificationRequired, true);
  const code = await waitForCode("admin login", before);
  const verified = await call("POST", "/api/auth/admin-login/verify", { code });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  return verified.body;
}

// Teacher / assistant sign-in: phone + PIN, then the code emailed to the address in Staff Management.
async function signInPortal(call, phone, pin) {
  await q("DELETE FROM member_access_challenges WHERE phone_hash IN (SELECT 'portal-login:' || id FROM portal_users WHERE phone = $1)", [phone]);
  const seen = loggedCodes("staff login").length;
  const started = await call("POST", "/api/auth/pin-login", { phone, pin });
  assert.equal(started.status, 200, `pin-login → ${started.status} ${JSON.stringify(started.body)}`);
  assert.equal(started.body.verificationRequired, true);
  assert.equal(call.cookies.portal_session, undefined, "no staff session may exist before the emailed code");
  const code = await waitForCode("staff login", seen);
  return call("POST", "/api/auth/pin-login/verify", { code });
}

before(async () => {
  await db.connect();
  await q("DELETE FROM member_access_challenges WHERE phone_hash LIKE 'member-otp-rate:%'");
  await q("DELETE FROM member_access_challenges WHERE phone_hash LIKE 'admin-login:%'");

  // Super admin sign-in.
  const before = loggedCodes("admin login").length;
  const login = await admin("POST", "/api/auth/admin-login", { credential: ADMIN_EMAIL, secret: ADMIN_PASSWORD });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const code = await waitForCode("admin login", before);
  const verified = await admin("POST", "/api/auth/admin-login/verify", { code });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  fixtures.superAdmin = verified.body;

  // Isolate the 3-active-testimonial cap for the content tests.
  deactivatedTestimonials = (await q("SELECT id FROM testimonials WHERE is_active = true")).map(r => r.id);
  if (deactivatedTestimonials.length) {
    await q("UPDATE testimonials SET is_active = false WHERE id = ANY($1)", [deactivatedTestimonials]);
  }

  // Two real courses through the API so the fixtures exercise the same code paths as staff.
  const math = await admin("POST", "/api/admin/courses", {
    name: `${TAG} Mathematics`,
    description: "Math fixture",
    ageGroup: "5+ years",
    schedule: "Sun 10:00 AM – 11:00 AM",
    instructor: "TBD",
    curriculumYear: "2027-28",
    numLevels: 2,
    numSectionsPerLevel: 2,
  });
  assert.equal(math.status, 201, JSON.stringify(math.body));
  fixtures.math = math.body;

  const science = await admin("POST", "/api/admin/courses", {
    name: `${TAG} Science`,
    description: "Science fixture",
    ageGroup: "5+ years",
    schedule: "Tue 6:00 PM – 7:00 PM",
    instructor: "TBD",
    curriculumYear: "2027-28",
    numLevels: 1,
    numSectionsPerLevel: 1,
  });
  assert.equal(science.status, 201, JSON.stringify(science.body));
  fixtures.science = science.body;

  // Teacher fixture through the API (creates a portal login with a generated PIN).
  const teacher = await admin("POST", "/api/admin/teachers", {
    name: `${TAG} Teacher`,
    email: `teacher.${TAG}@example.com`,
    phone: nextPhone(),
    category: "Teacher",
    curriculumYear: "2027-28",
  });
  assert.equal(teacher.status, 200, JSON.stringify(teacher.body));
  fixtures.teacher = teacher.body;

  // Member + student + enrollment for guards, attendance and level rosters.
  fixtures.memberId = await id(
    `INSERT INTO members (first_name, last_name, name, email, phone, validation_status, membership_year, created_at, is_existing_member, policy_agreed, source, member_code)
     VALUES ('Fixture', 'Parent', $1, $2, $3, 'Validated', 2026, NOW(), true, true, 'temple_import', $4)`,
    [`Fixture Parent ${TAG}`, `member.${TAG}@example.com`, nextPhone(), `T-${TAG}-M`],
  );
  fixtures.studentCode = `${TAG}-S1`;
  fixtures.studentId = await id(
    "INSERT INTO students (student_code, name, member_id, primary_member_role, dob, curriculum_year) VALUES ($1, $2, $3, 'mother', '2016-05-10', '2027-2028')",
    [fixtures.studentCode, `Fixture Student ${TAG}`, fixtures.memberId],
  );
  fixtures.enrollmentId = await id(
    "INSERT INTO enrollments (student_id, course_level_id, section_id, status, enroll_date) VALUES ($1, $2, $3, 'Enrolled', CURRENT_DATE)",
    [fixtures.studentId, fixtures.math.levels[0].id, fixtures.math.levels[0].sections[0].id],
  );
});

after(async () => {
  try {
    // Content first.
    await q("DELETE FROM announcements WHERE title LIKE $1", [`${TAG}%`]);
    await q("DELETE FROM events WHERE title LIKE $1", [`${TAG}%`]);
    await q("DELETE FROM testimonials WHERE name LIKE $1", [`${TAG}%`]);
    if (deactivatedTestimonials.length) {
      await q("UPDATE testimonials SET is_active = true WHERE id = ANY($1)", [deactivatedTestimonials]);
    }

    // Academic fixtures.
    await q("DELETE FROM admin_tasks WHERE title LIKE $1", [`${TAG}%`]);
    await q("DELETE FROM teacher_notes WHERE content LIKE $1 OR owner_key LIKE $2", [`${TAG}%`, `${PHONE_PREFIX}%`]);
    await q("DELETE FROM inventory WHERE name LIKE $1", [`${TAG}%`]);
    await q("DELETE FROM attendance_records WHERE student_id = $1 OR course_level_id IN (SELECT id FROM course_levels WHERE course_id IN (SELECT id FROM courses WHERE name LIKE $2))", [fixtures.studentId ?? 0, `${TAG}%`]);
    await q("DELETE FROM enrollments WHERE student_id = $1 OR course_level_id IN (SELECT id FROM course_levels WHERE course_id IN (SELECT id FROM courses WHERE name LIKE $2))", [fixtures.studentId ?? 0, `${TAG}%`]);
    await q("DELETE FROM students WHERE id = $1 OR student_code LIKE $2 OR name LIKE $3", [fixtures.studentId ?? 0, `${TAG}%`, `${TAG}%`]);
    await q("DELETE FROM members WHERE email LIKE $1 OR member_code LIKE $2 OR phone LIKE $3", [`%.${TAG}@example.com`, `T-${TAG}-%`, `${PHONE_PREFIX}%`]);
    await q("DELETE FROM admin_users WHERE phone LIKE $1 OR email LIKE $2 OR name LIKE $3", [`${PHONE_PREFIX}%`, `%.${TAG}@example.com`, `${TAG}%`]);
    await q("DELETE FROM portal_users WHERE phone LIKE $1 OR name LIKE $2", [`${PHONE_PREFIX}%`, `${TAG}%`]);
    await q("DELETE FROM teachers WHERE phone LIKE $1 OR email LIKE $2 OR name LIKE $3", [`${PHONE_PREFIX}%`, `%.${TAG}@example.com`, `${TAG}%`]);
    await q("DELETE FROM courses WHERE name LIKE $1", [`${TAG}%`]);
    await q("DELETE FROM audit_logs WHERE created_at >= $1", [STARTED]);
    await q("DELETE FROM member_access_challenges WHERE phone_hash LIKE 'admin-login:%' OR phone_hash LIKE 'member-otp-rate:%' OR created_at >= $1", [STARTED]);
    await admin("POST", "/api/auth/admin-logout");
  } finally {
    await db.end();
  }
});

test("dashboard, course listings and admin routes enforce authentication and forged identities", async () => {
  for (const call of [publicClient, client()]) {
    const headers = call === publicClient ? undefined : {};
    const anon = await call("GET", "/api/admin/courses");
    assert.equal(anon.status, 401);
  }
  const forged = await fetch(BASE + "/api/admin/courses", { headers: FORGED });
  assert.equal(forged.status, 401);
  // Admin mutations from a foreign origin are rejected even with a valid session.
  const evil = await admin("POST", "/api/admin/courses", { name: `${TAG} Evil` }, { origin: "https://evil.example" });
  assert.equal(evil.status, 403);
  // Unknown routes are closed.
  assert.equal((await admin("GET", "/api/admin/not-a-route")).status, 404);
  assert.equal((await publicClient("GET", "/api/healthz")).status, 200);
});

test("course CRUD clamps levels/sections, enforces unique names, archives and guards enrolled deletes", async () => {
  // Create with oversized numbers clamps to 7 levels and 4 sections per level.
  const clamped = await admin("POST", "/api/admin/courses", {
    name: `${TAG} Clamped`,
    description: "Clamped course",
    ageGroup: "6+ years",
    schedule: "Wed 5:00 PM – 6:00 PM",
    instructor: "Tester",
    curriculumYear: "2027-28",
    numLevels: 99,
    numSectionsPerLevel: 99,
  });
  assert.equal(clamped.status, 201, JSON.stringify(clamped.body));
  assert.equal(clamped.body.name, `${TAG} Clamped`);
  assert.equal(clamped.body.levels.length, 7);
  assert.ok(clamped.body.levels.every(level => level.sections.length === 4));
  assert.deepEqual(clamped.body.levels[0].sections.map(s => s.sectionName), [
    "Level 1 – Section A", "Level 1 – Section B", "Level 1 – Section C", "Level 1 – Section D",
  ]);
  assert.equal(clamped.body.fee, null);
  const clampedId = clamped.body.id;

  // A requested zero clamps up to one level/section.
  const minimal = await admin("POST", "/api/admin/courses", {
    name: `${TAG} Minimal`, numLevels: 0, numSectionsPerLevel: 0, schedule: "Thu 5:00 PM – 6:00 PM",
  });
  assert.equal(minimal.status, 201, JSON.stringify(minimal.body));
  assert.equal(minimal.body.levels.length, 1);
  assert.equal(minimal.body.levels[0].sections.length, 1);

  // Validation and uniqueness.
  assert.equal((await admin("POST", "/api/admin/courses", { name: "   " })).status, 400);
  assert.equal((await admin("POST", "/api/admin/courses", { name: `${TAG} Mathematics` })).status, 409);
  const dupMinimal = await admin("PUT", `/api/admin/courses/${minimal.body.id}`, { name: `${TAG} Mathematics` });
  assert.equal(dupMinimal.status, 409);
  // DELETE of empty course works and audits.
  assert.equal((await admin("DELETE", `/api/admin/courses/${minimal.body.id}`)).status, 200);
  assert.equal((await q("SELECT COUNT(*)::int AS c FROM courses WHERE id = $1", [minimal.body.id]))[0].c, 0);

  // Metadata update including fee set and clear.
  const updated = await admin("PUT", `/api/admin/courses/${fixtures.math.id}`, {
    description: "Updated math description",
    fee: "55.5",
    schedule: "Sun 10:00 AM – 11:00 AM",
    curriculumYear: "2027-28",
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  assert.equal(updated.body.description, "Updated math description");
  assert.equal(updated.body.fee, 55.5);
  const cleared = await admin("PUT", `/api/admin/courses/${fixtures.math.id}`, { fee: "" });
  assert.equal(cleared.body.fee, null);
  assert.equal(cleared.body.description, "Updated math description");

  // Levels: duplicate guard, add, update, sections create/update/delete.
  const dupLevel = await admin("POST", `/api/admin/courses/${clampedId}/levels`, { levelNumber: 1, className: "Duplicate" });
  assert.equal(dupLevel.status, 409);
  const extraLevel = await admin("POST", `/api/admin/courses/${clampedId}/levels`, { levelNumber: 8, className: "Level 8", capacity: 12 });
  assert.equal(extraLevel.status, 201, JSON.stringify(extraLevel.body));
  assert.equal(extraLevel.body.levelNumber, 8);
  assert.equal(extraLevel.body.capacity, 12);
  const levelPut = await admin("PUT", `/api/admin/courses/levels/${extraLevel.body.id}`, { className: "Advanced 8", capacity: 14, status: "Active" });
  assert.equal(levelPut.status, 200);
  assert.equal(levelPut.body.className, "Advanced 8");
  assert.equal(levelPut.body.capacity, 14);

  assert.equal((await admin("POST", `/api/admin/courses/levels/${extraLevel.body.id}/sections`, { sectionName: "  " })).status, 400);
  const extraSection = await admin("POST", `/api/admin/courses/levels/${extraLevel.body.id}/sections`, { sectionName: "Section E", capacity: 16 });
  assert.equal(extraSection.status, 201, JSON.stringify(extraSection.body));
  assert.equal(extraSection.body.sectionName, "Section E");
  const sectionPut = await admin("PUT", `/api/admin/courses/sections/${extraSection.body.id}`, { sectionName: "Section E2", capacity: 18, status: "Inactive" });
  assert.equal(sectionPut.status, 200);
  assert.equal(sectionPut.body.sectionName, "Section E2");
  assert.equal(sectionPut.body.status, "Inactive");
  const sections = await admin("GET", `/api/admin/courses/levels/${extraLevel.body.id}/sections`);
  assert.equal(sections.status, 200);
  assert.equal(sections.body.length, 1);
  assert.equal(sections.body[0].sectionName, "Section E2");
  assert.equal((await admin("DELETE", `/api/admin/courses/sections/${extraSection.body.id}`)).status, 200);
  // Delete the extra level then the clamped course.
  assert.equal((await admin("DELETE", `/api/admin/courses/levels/${extraLevel.body.id}`)).status, 200);
  assert.equal((await admin("DELETE", `/api/admin/courses/${clampedId}`)).status, 200);

  // Enrolled guards on course and level deletion.
  const courseGuard = await admin("DELETE", `/api/admin/courses/${fixtures.math.id}`);
  assert.equal(courseGuard.status, 400);
  assert.match(courseGuard.body.error, /enrolled/i);
  const levelGuard = await admin("DELETE", `/api/admin/courses/levels/${fixtures.math.levels[0].id}`);
  assert.equal(levelGuard.status, 400);
  assert.match(levelGuard.body.error, /enrolled/i);
  // An un-enrolled level of the same course can be deleted (use a fresh clamped course to avoid breaking Math).
  const guardCourse = await admin("POST", "/api/admin/courses", { name: `${TAG} Guard`, numLevels: 1, numSectionsPerLevel: 1 });
  assert.equal(guardCourse.status, 201);
  assert.equal((await admin("DELETE", `/api/admin/courses/levels/${guardCourse.body.levels[0].id}`)).status, 200);
  assert.equal((await admin("DELETE", `/api/admin/courses/${guardCourse.body.id}`)).status, 200);

  // Archive toggles hide the course from public and default admin lists.
  const archived = await admin("PATCH", `/api/admin/courses/${fixtures.math.id}/archive`);
  assert.equal(archived.status, 200);
  assert.deepEqual(archived.body, { archived: true });
  const publicCourses = await publicClient("GET", "/api/courses");
  assert.equal(publicCourses.body.some(c => c.id === fixtures.math.id), false);
  const adminDefault = await admin("GET", "/api/admin/courses");
  assert.equal(adminDefault.body.some(c => c.id === fixtures.math.id), false);
  const adminAll = await admin("GET", "/api/admin/courses?includeArchived=true");
  assert.equal(adminAll.body.some(c => c.id === fixtures.math.id), true);
  const restored = await admin("PATCH", `/api/admin/courses/${fixtures.math.id}/archive`);
  assert.deepEqual(restored.body, { archived: false });
  assert.equal((await publicClient("GET", "/api/courses")).body.some(c => c.id === fixtures.math.id), true);
  assert.equal((await admin("PATCH", "/api/admin/courses/999999999/archive")).status, 404);

  // Academic year filter on level students endpoint.
  const roster = await admin("GET", `/api/admin/courses/levels/${fixtures.math.levels[0].id}/students`);
  assert.equal(roster.status, 200);
  const row = roster.body.find(r => r.studentCode === fixtures.studentCode);
  assert.ok(row, "fixture student missing from level roster");
  assert.equal(row.sectionName, "Level 1 – Section A");
  assert.equal(row.enrollStatus, "Enrolled");
  const filteredRoster = await admin("GET", `/api/admin/courses/levels/${fixtures.math.levels[0].id}/students?sectionId=${fixtures.math.levels[0].sections[1].id}`);
  assert.equal(filteredRoster.status, 200);
  assert.equal(filteredRoster.body.some(r => r.studentCode === fixtures.studentCode), false);

  // Audit trail records course mutations.
  const audits = await q("SELECT * FROM audit_logs WHERE module_name = 'Course Management' AND created_at >= $1 ORDER BY id DESC", [STARTED]);
  assert.ok(audits.some(a => a.action_type === "Add" && a.new_value?.includes?.(`${TAG} Clamped`) || JSON.stringify(a.new_value).includes(`${TAG} Clamped`)));
  assert.ok(audits.some(a => a.action_type === "Delete"));
});

test("section teacher assignments prevent schedule conflicts and support roles and unassigning", async () => {
  const [level1, level2] = fixtures.math.levels;
  const secA = level1.sections[0].id;
  const secB = level1.sections[1].id;
  const scienceSec = fixtures.science.levels[0].sections[0].id;

  assert.equal((await publicClient("POST", `/api/admin/courses/sections/${secA}/assign`, { teacherId: fixtures.teacher.id })).status, 401);
  const assign = await admin("POST", `/api/admin/courses/sections/${secA}/assign`, { teacherId: fixtures.teacher.id, role: "Teacher" });
  assert.equal(assign.status, 200, JSON.stringify(assign.body));
  assert.equal(assign.body.success, true);

  // Same course schedule → conflict.
  const conflict = await admin("POST", `/api/admin/courses/sections/${secB}/assign`, { teacherId: fixtures.teacher.id, role: "Teacher" });
  assert.equal(conflict.status, 409);
  assert.match(conflict.body.error, /Schedule conflict/i);
  assert.match(conflict.body.error, /Sun 10:00 AM/i);

  // Different time slot is fine.
  const scienceAssign = await admin("POST", `/api/admin/courses/sections/${scienceSec}/assign`, { teacherId: fixtures.teacher.id, role: "Assistant" });
  assert.equal(scienceAssign.status, 200, JSON.stringify(scienceAssign.body));

  // Sections endpoint reflects teacher names/roles; admin courses reflects TBD vs assigned.
  const sections = await admin("GET", `/api/admin/courses/levels/${level1.id}/sections`);
  const secARow = sections.body.find(s => s.id === secA);
  assert.deepEqual(secARow.teachers, [{ id: fixtures.teacher.id, name: fixtures.teacher.name, role: "Teacher" }]);
  const scienceSections = await admin("GET", `/api/admin/courses/levels/${fixtures.science.levels[0].id}/sections`);
  assert.equal(scienceSections.body[0].teachers[0].role, "Assistant");

  // Re-assigning the same teacher updates the role rather than duplicating.
  const roleUpdate = await admin("POST", `/api/admin/courses/sections/${secA}/assign`, { teacherId: fixtures.teacher.id, role: "Lead Teacher" });
  assert.equal(roleUpdate.status, 200);
  const afterRole = await admin("GET", `/api/admin/courses/levels/${level1.id}/sections`);
  assert.equal(afterRole.body.find(s => s.id === secA).teachers.length, 1);
  assert.equal(afterRole.body.find(s => s.id === secA).teachers[0].role, "Lead Teacher");
  const courseList = await admin("GET", "/api/admin/courses");
  const mathCourse = courseList.body.find(c => c.id === fixtures.math.id);
  // Section assignments appear on the section; the level "teacher" summary is driven by
  // course-level assignments (tested in the teachers test), not section assignments.
  assert.equal(mathCourse.levels[0].teacher, "TBD");
  assert.deepEqual(mathCourse.levels[0].sections.find(s => s.id === secA).teachers, [{
    id: fixtures.teacher.id, name: fixtures.teacher.name, role: "Lead Teacher",
  }]);
  assert.deepEqual(mathCourse.levels[1].sections[0].teachers, []);

  // Unassign removes the assignment and frees the slot.
  const unassign = await admin("DELETE", `/api/admin/courses/sections/${secA}/unassign/${fixtures.teacher.id}`);
  assert.equal(unassign.status, 200);
  const afterUnassign = await admin("GET", `/api/admin/courses/levels/${level1.id}/sections`);
  assert.deepEqual(afterUnassign.body.find(s => s.id === secA).teachers, []);
  const reassignB = await admin("POST", `/api/admin/courses/sections/${secB}/assign`, { teacherId: fixtures.teacher.id, role: "Teacher" });
  assert.equal(reassignB.status, 200);
  assert.equal((await admin("DELETE", `/api/admin/courses/sections/${scienceSec}/unassign/${fixtures.teacher.id}`)).status, 200);
  assert.equal((await admin("DELETE", `/api/admin/courses/sections/${secB}/unassign/${fixtures.teacher.id}`)).status, 200);
});

test("teachers CRUD syncs portal logins, course assignments, PIN reset and deletion guards", async () => {
  // Validation.
  assert.equal((await admin("POST", "/api/admin/teachers", { name: "", email: "a@b.co", phone: nextPhone() })).status, 400);
  assert.equal((await admin("POST", "/api/admin/teachers", { name: "X", email: "", phone: nextPhone() })).status, 400);
  assert.equal((await admin("POST", "/api/admin/teachers", { name: "X", email: "x@example.com", phone: "" })).status, 400);

  // Assistant linked to the fixture teacher.
  const assistantPhone = nextPhone();
  const assistant = await admin("POST", "/api/admin/teachers", {
    name: `${TAG} Assistant`, email: `assistant.${TAG}@example.com`, phone: assistantPhone,
    category: "Assistant", linkedTeacherId: fixtures.teacher.id, curriculumYear: "2027-28",
  });
  assert.equal(assistant.status, 200, JSON.stringify(assistant.body));
  assert.match(assistant.body.generatedPin, /^\d{4}$/);
  assert.equal(assistant.body.category, "Assistant");
  assert.equal(assistant.body.linkedTeacherId, fixtures.teacher.id);
  const assistants = await admin("GET", "/api/admin/teachers/assistants");
  assert.ok(assistants.body.some(a => a.id === assistant.body.id));

  const list = await admin("GET", "/api/admin/teachers");
  const teacherRow = list.body.find(t => t.id === fixtures.teacher.id);
  assert.equal(teacherRow.assistantId, assistant.body.id);
  assert.equal(teacherRow.assistantName, `${TAG} Assistant`);
  assert.match(teacherRow.phone, /^\d+$/);

  // Assistant's portal login works and has assistant role.
  const assistantLogin = await signInPortal(client(), assistantPhone, assistant.body.generatedPin);
  assert.equal(assistantLogin.status, 200, JSON.stringify(assistantLogin.body));
  assert.equal(assistantLogin.body.role, "assistant");
  assert.equal(assistantLogin.body.email, `assistant.${TAG}@example.com`);

  // Create a second teacher, then update its phone (portal login moves with it).
  const firstPhone = nextPhone();
  const secondPhone = nextPhone();
  const second = await admin("POST", "/api/admin/teachers", {
    name: `${TAG} Second`, email: `second.${TAG}@example.com`, phone: firstPhone, category: "Teacher",
  });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal((await q("SELECT COUNT(*)::int AS c FROM portal_users WHERE phone = $1", [firstPhone]))[0].c, 1);
  const updated = await admin("PUT", `/api/admin/teachers/${second.body.id}`, {
    name: `${TAG} Second Updated`, email: `second.${TAG}@example.com`, phone: secondPhone, category: "Teacher", curriculumYear: "2027-28",
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  assert.equal(updated.body.name, `${TAG} Second Updated`);
  assert.equal((await q("SELECT COUNT(*)::int AS c FROM portal_users WHERE phone = $1", [firstPhone]))[0].c, 0);
  const [movedLogin] = await q("SELECT * FROM portal_users WHERE phone = $1", [secondPhone]);
  assert.equal(movedLogin.name, `${TAG} Second Updated`);
  assert.equal(movedLogin.role, "teacher");
  assert.equal((await admin("PUT", `/api/admin/teachers/${second.body.id}`, { name: "", email: "x@y.co", phone: secondPhone })).status, 400);

  // Reset PIN invalidates the old one and the new one signs in.
  assert.equal((await admin("POST", "/api/admin/teachers/999999999/reset-pin")).status, 404);
  const reset = await admin("POST", `/api/admin/teachers/${second.body.id}/reset-pin`);
  assert.equal(reset.status, 200);
  assert.match(reset.body.pin, /^\d{4}$/);
  const teacherClient = client();
  const login = await signInPortal(teacherClient, secondPhone, reset.body.pin);
  assert.equal(login.status, 200, JSON.stringify(login.body));
  assert.equal(login.body.role, "teacher");
  assert.equal(login.body.email, `second.${TAG}@example.com`);

  // Course-level assignments scope the teacher's course list.
  assert.equal((await admin("GET", `/api/admin/teachers/${second.body.id}/course-assignments`)).body.length, 0);
  assert.equal((await admin("PUT", `/api/admin/teachers/${second.body.id}/course-assignments`, { courseIds: [fixtures.math.id, fixtures.science.id] })).status, 200);
  assert.deepEqual((await admin("GET", `/api/admin/teachers/${second.body.id}/course-assignments`)).body, [fixtures.math.id, fixtures.science.id]);
  const scoped = await teacherClient("GET", "/api/admin/courses");
  assert.equal(scoped.status, 200);
  assert.deepEqual(scoped.body.map(c => c.id).sort(), [fixtures.math.id, fixtures.science.id].sort());
  // Teachers cannot use admin-only management endpoints.
  assert.equal((await teacherClient("GET", "/api/admin/admin-users")).status, 403);
  assert.equal((await teacherClient("POST", "/api/admin/courses", { name: `${TAG} Nope` })).status, 403);
  assert.equal((await teacherClient("GET", "/api/admin/settings")).status, 403);
  assert.equal((await teacherClient("GET", "/api/admin/tasks")).status, 403);
  // Replace assignments with just Math.
  await admin("PUT", `/api/admin/teachers/${second.body.id}/course-assignments`, { courseIds: [fixtures.math.id] });
  const scopedAgain = await teacherClient("GET", "/api/admin/courses");
  assert.deepEqual(scopedAgain.body.map(c => c.id), [fixtures.math.id]);

  // Deleting a teacher removes its portal login too.
  const deleteSecond = await admin("DELETE", `/api/admin/teachers/${second.body.id}`);
  assert.equal(deleteSecond.status, 200);
  assert.equal((await q("SELECT COUNT(*)::int AS c FROM teachers WHERE id = $1", [second.body.id]))[0].c, 0);
  assert.equal((await q("SELECT COUNT(*)::int AS c FROM portal_users WHERE phone = $1", [secondPhone]))[0].c, 0);
  assert.equal((await client()("POST", "/api/auth/pin-login", { phone: secondPhone, pin: reset.body.pin })).status, 401);

  // A teacher auto-linked to a coordinator cannot be deleted directly.
  const coordPhone = nextPhone();
  const coord = await admin("POST", "/api/admin/admin-users", {
    name: `${TAG} Coordinator`, phone: coordPhone, email: `teacher.${TAG}@example.com`,
    role: "course_coordinator", assignedCourseId: fixtures.math.id,
  });
  assert.equal(coord.status, 201, JSON.stringify(coord.body));
  assert.equal(coord.body.linkedExistingTeacher, true);
  assert.equal(coord.body.admin.linkedTeacherId, fixtures.teacher.id);
  const linkedDelete = await admin("DELETE", `/api/admin/teachers/${fixtures.teacher.id}`);
  assert.equal(linkedDelete.status, 409);
  assert.match(linkedDelete.body.error, /coordinator/i);
  // Removing the coordinator account also removes its linked teacher record.
  const deleteCoord = await admin("DELETE", `/api/admin/admin-users/${coord.body.admin.id}`);
  assert.equal(deleteCoord.status, 200);
  assert.equal((await q("SELECT COUNT(*)::int AS c FROM teachers WHERE id = $1", [fixtures.teacher.id]))[0].c, 0);
  // Recreate teacher fixture data? Later tests do not rely on the teacher row itself.
});

test("attendance levels, history, summary and upsert/replace semantics work for staff", async () => {
  assert.equal((await publicClient("GET", "/api/admin/attendance/levels")).status, 401);
  const levels = await admin("GET", "/api/admin/attendance/levels");
  assert.equal(levels.status, 200);
  const level = levels.body.find(l => l.id === fixtures.math.levels[0].id);
  assert.ok(level);
  assert.equal(level.courseName, `${TAG} Mathematics`);
  assert.equal(level.schedule, "Sun 10:00 AM – 11:00 AM");
  assert.equal("levelNumber" in level, false);

  assert.equal((await admin("GET", "/api/admin/attendance")).status, 400);
  assert.equal((await admin("GET", "/api/admin/attendance/history")).status, 400);
  assert.equal((await admin("POST", "/api/admin/attendance", {})).status, 400);
  assert.equal((await admin("POST", "/api/admin/attendance", { courseLevelId: fixtures.math.levels[0].id, date: "2030-02-03", records: "nope" })).status, 400);

  // A second fixture student for multi-record tests.
  const secondStudentId = await id(
    `INSERT INTO students (student_code, name, member_id, primary_member_role, dob)
     VALUES ($1, $2, $3, 'mother', '2017-01-01')`,
    [`${TAG}-S2`, `Fixture Student Two ${TAG}`, fixtures.memberId],
  );
  const date = "2030-02-03";
  const save = await admin("POST", "/api/admin/attendance", {
    courseLevelId: fixtures.math.levels[0].id,
    date,
    records: [
      { studentId: fixtures.studentId, status: "Present" },
      { studentId: secondStudentId, status: "Absent" },
    ],
  });
  assert.equal(save.status, 200, JSON.stringify(save.body));
  assert.deepEqual(save.body, { success: true, count: 2 });

  const day = await admin("GET", `/api/admin/attendance?levelId=${fixtures.math.levels[0].id}&date=${date}`);
  assert.equal(day.status, 200);
  assert.equal(day.body.length, 2);
  const byStudent = new Map(day.body.map(r => [r.studentId, r]));
  assert.equal(byStudent.get(fixtures.studentId).status, "Present");
  assert.equal(byStudent.get(secondStudentId).status, "Absent");
  assert.equal(byStudent.get(fixtures.studentId).recordedBy, fixtures.superAdmin.name);

  const history = await admin("GET", `/api/admin/attendance/history?levelId=${fixtures.math.levels[0].id}`);
  assert.equal(history.status, 200);
  const historyRow = history.body.find(r => r.studentId === fixtures.studentId && r.date === date);
  assert.equal(historyRow.studentName, `Fixture Student ${TAG}`);
  assert.equal(historyRow.studentCode, fixtures.studentCode);
  assert.equal(historyRow.recordedBy, fixtures.superAdmin.name);

  const summary = await admin("GET", "/api/admin/attendance/summary");
  assert.equal(summary.status, 200);
  const entry = summary.body.find(e => e.date === date);
  assert.ok(entry, "date missing from attendance summary");
  assert.equal(entry.total, 2);
  assert.equal(entry.present, 1);
  assert.equal(entry.pct, 50);

  // Posting again replaces the records for that level+date.
  const replace = await admin("POST", "/api/admin/attendance", {
    courseLevelId: fixtures.math.levels[0].id,
    date,
    records: [{ studentId: fixtures.studentId, status: "Late" }],
  });
  assert.equal(replace.status, 200);
  assert.equal(replace.body.count, 1);
  const afterReplace = await admin("GET", `/api/admin/attendance?levelId=${fixtures.math.levels[0].id}&date=${date}`);
  assert.equal(afterReplace.body.length, 1);
  assert.equal(afterReplace.body[0].status, "Late");
  const summaryAgain = await admin("GET", "/api/admin/attendance/summary");
  assert.equal(summaryAgain.body.find(e => e.date === date).present, 0);
  // Empty records clears the day.
  assert.equal((await admin("POST", "/api/admin/attendance", { courseLevelId: fixtures.math.levels[0].id, date, records: [] })).body.count, 0);
  assert.equal((await admin("GET", `/api/admin/attendance?levelId=${fixtures.math.levels[0].id}&date=${date}`)).body.length, 0);
  await q("DELETE FROM students WHERE id = $1", [secondStudentId]);
});

test("inventory CRUD, replenishment, enrichment and audit trail", async () => {
  assert.equal((await publicClient("GET", "/api/admin/inventory")).status, 401);
  const created = await admin("POST", "/api/admin/inventory", {
    name: `${TAG} Notebooks`,
    category: "Supplies",
    dateProcured: "2026-12-01",
    quantityProcured: 10,
    currentStock: 7,
    reorderLevel: 3,
    vendor: "Temple Store",
    remarks: "Initial batch",
    curriculumYear: "2027-28",
    courseId: fixtures.math.id,
    levelId: fixtures.math.levels[0].id,
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.name, `${TAG} Notebooks`);
  assert.equal(created.body.currentStock, 7);
  assert.equal(created.body.quantityProcured, 10);
  assert.equal(created.body.reorderLevel, 3);
  assert.equal(created.body.courseName, `${TAG} Mathematics`);
  assert.equal(created.body.levelName, "Level 1");
  assert.equal(created.body.lastReplenishment, "2026-12-01");
  assert.equal(created.body.curriculumYear, "2027-28");

  const list = await admin("GET", "/api/admin/inventory");
  assert.equal(list.status, 200);
  const listed = list.body.find(i => i.id === created.body.id);
  assert.equal(listed.vendor, "Temple Store");
  assert.equal(listed.courseName, `${TAG} Mathematics`);

  const edited = await admin("PUT", `/api/admin/inventory/${created.body.id}`, {
    name: `${TAG} Notebooks Updated`,
    category: "Classroom",
    dateProcured: "2026-12-01",
    quantityProcured: 12,
    currentStock: 8,
    reorderLevel: 4,
    lastReplenishment: "2026-12-15",
    vendor: "New Vendor",
    remarks: "Edited",
    curriculumYear: "2027-28",
    courseId: "",
    levelId: "",
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.equal(edited.body.name, `${TAG} Notebooks Updated`);
  assert.equal(edited.body.currentStock, 8);
  assert.equal(edited.body.reorderLevel, 4);
  assert.equal(edited.body.vendor, "New Vendor");
  assert.equal(edited.body.courseId, null);
  assert.equal(edited.body.levelId, null);
  assert.equal(edited.body.courseName, null);

  const replenished = await admin("PATCH", `/api/admin/inventory/${created.body.id}/replenish`, { quantity: 5 });
  assert.equal(replenished.status, 200, JSON.stringify(replenished.body));
  assert.equal(replenished.body.currentStock, 13);
  assert.notEqual(replenished.body.lastReplenishment, "2026-12-15");
  assert.equal((await admin("PATCH", "/api/admin/inventory/999999999/replenish", { quantity: 1 })).status, 404);

  const audits = await q("SELECT * FROM audit_logs WHERE module_name = 'Inventory' AND entity_id = $1 ORDER BY id", [created.body.id]);
  assert.deepEqual(audits.map(a => a.action_type), ["Add", "Edit", "Delete"].slice(0, 2));
  assert.equal(JSON.parse(audits[1].previous_value).currentStock, 7);
  assert.equal(JSON.parse(audits[1].new_value).currentStock, 8);
  assert.equal(audits[0].curriculum_year, "2027-28");
  assert.equal(JSON.parse(audits[0].new_value).name, `${TAG} Notebooks`);

  const deleted = await admin("DELETE", `/api/admin/inventory/${created.body.id}`);
  assert.equal(deleted.status, 200);
  assert.equal((await admin("GET", "/api/admin/inventory")).body.some(i => i.id === created.body.id), false);
  const deleteAudit = await q("SELECT * FROM audit_logs WHERE module_name = 'Inventory' AND entity_id = $1 AND action_type = 'Delete'", [created.body.id]);
  assert.equal(deleteAudit.length, 1);
});

test("portal users, teacher notes ownership/isolation, note cap and change-PIN", async () => {
  // Portal user validation and creation.
  assert.equal((await admin("POST", "/api/admin/portal-users", { name: "", phone: "1234567890", role: "teacher" })).status, 400);
  assert.equal((await admin("POST", "/api/admin/portal-users", { name: "X", phone: "123", role: "teacher" })).status, 400);
  assert.equal((await admin("POST", "/api/admin/portal-users", { name: "X", phone: nextPhone(), role: "admin" })).status, 400);
  const portalPhone = nextPhone();
  const portalUser = await admin("POST", "/api/admin/portal-users", { name: `${TAG} Portal Teacher`, phone: portalPhone, role: "teacher" });
  assert.equal(portalUser.status, 201, JSON.stringify(portalUser.body));
  assert.match(portalUser.body.pin, /^\d{4}$/);
  assert.equal(portalUser.body.role, "teacher");
  assert.equal(portalUser.body.status, "active");
  const duplicate = await admin("POST", "/api/admin/portal-users", { name: "Dup", phone: portalPhone, role: "teacher" });
  assert.equal(duplicate.status, 409);

  const portalList = await admin("GET", "/api/admin/portal-users");
  const listed = portalList.body.find(u => u.id === portalUser.body.id);
  assert.ok(listed);
  assert.equal("pin" in listed, false);
  assert.equal("pinHash" in listed, false);
  assert.equal("pin_hash" in listed, false);

  // Status toggle validation and inactive login rejection.
  assert.equal((await admin("PATCH", `/api/admin/portal-users/${portalUser.body.id}/status`, { status: "paused" })).status, 400);
  assert.equal((await admin("PATCH", "/api/admin/portal-users/999999999/status", { status: "inactive" })).status, 404);
  assert.equal((await admin("PATCH", `/api/admin/portal-users/${portalUser.body.id}/status`, { status: "inactive" })).body.status, "inactive");
  assert.equal((await client()("POST", "/api/auth/pin-login", { phone: portalPhone, pin: portalUser.body.pin })).status, 403);
  assert.equal((await admin("PATCH", `/api/admin/portal-users/${portalUser.body.id}/status`, { status: "active" })).body.status, "active");

  // Reset PIN validation.
  assert.equal((await admin("PATCH", "/api/admin/portal-users/999999999/reset-pin")).status, 404);
  const reset = await admin("PATCH", `/api/admin/portal-users/${portalUser.body.id}/reset-pin`);
  assert.equal(reset.status, 200);
  assert.match(reset.body.pin, /^\d{4}$/);
  const teacherClient = client();
  // Without an email in Staff Management there is nowhere to send the sign-in code.
  assert.equal((await teacherClient("POST", "/api/auth/pin-login", { phone: portalPhone, pin: reset.body.pin })).status, 409);
  await q("INSERT INTO teachers (name, email, phone, category) VALUES ($1, $2, $3, 'Teacher')", [`${TAG} Portal Teacher`, `portal.${TAG}@example.com`, portalPhone]);
  const loginBody = (await signInPortal(teacherClient, portalPhone, reset.body.pin)).body;
  assert.equal(loginBody.phone, portalPhone);
  assert.equal(loginBody.role, "teacher");

  // An ordinary teacher cannot manage portal users or admin settings.
  assert.equal((await teacherClient("GET", "/api/admin/portal-users")).status, 403);

  // Teacher notes: validation, ownership, isolation.
  assert.equal((await publicClient("GET", "/api/admin/teacher-notes")).status, 401);
  assert.equal((await teacherClient("POST", "/api/admin/teacher-notes", { content: "", date: "2026-12-29" })).status, 400);
  assert.equal((await teacherClient("POST", "/api/admin/teacher-notes", { content: "No date" })).status, 400);
  const note = await teacherClient("POST", "/api/admin/teacher-notes", { content: `${TAG} first note`, date: "2026-12-29", color: "blue" });
  assert.equal(note.status, 200, JSON.stringify(note.body));
  assert.equal(note.body.ownerKey, `portal.${TAG}@example.com`);
  assert.equal(note.body.color, "blue");
  assert.equal(note.body.content, `${TAG} first note`);

  const teacherNotes = await teacherClient("GET", "/api/admin/teacher-notes");
  assert.equal(teacherNotes.status, 200);
  assert.ok(teacherNotes.body.some(n => n.id === note.body.id));
  // Admin notes are separate from the teacher's notes.
  const adminNotes = await admin("GET", "/api/admin/teacher-notes");
  assert.equal(adminNotes.status, 200);
  assert.equal(adminNotes.body.some(n => n.id === note.body.id), false);
  const adminNote = await admin("POST", "/api/admin/teacher-notes", { content: `${TAG} admin note`, date: "2026-12-29" });
  assert.equal(adminNote.status, 200);
  assert.equal(adminNote.body.ownerKey, fixtures.superAdmin.email);
  // Cross-owner update/delete cannot touch the other person's note.
  assert.equal((await admin("PUT", `/api/admin/teacher-notes/${note.body.id}`, { content: "hacked" })).status, 404);
  assert.equal((await admin("DELETE", `/api/admin/teacher-notes/${note.body.id}`)).body.success, true);
  const stillThere = await teacherClient("GET", "/api/admin/teacher-notes");
  assert.equal(stillThere.body.find(n => n.id === note.body.id).content, `${TAG} first note`);
  assert.equal((await teacherClient("PUT", `/api/admin/teacher-notes/${adminNote.body.id}`, { content: "hacked" })).status, 404);

  const update = await teacherClient("PUT", `/api/admin/teacher-notes/${note.body.id}`, { content: `${TAG} updated note`, color: "green" });
  assert.equal(update.status, 200);
  assert.equal(update.body.content, `${TAG} updated note`);
  assert.equal(update.body.color, "green");
  assert.equal((await teacherClient("PUT", "/api/admin/teacher-notes/999999999", { content: "x" })).status, 404);

  // The 25-note cap per owner.
  for (let i = 2; i <= 25; i++) {
    const r = await teacherClient("POST", "/api/admin/teacher-notes", { content: `${TAG} note ${i}`, date: "2026-12-29" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
  assert.equal((await teacherClient("GET", "/api/admin/teacher-notes")).body.length, 25);
  const over = await teacherClient("POST", "/api/admin/teacher-notes", { content: `${TAG} overflow`, date: "2026-12-29" });
  assert.equal(over.status, 422);
  // Deleting one frees a slot.
  assert.equal((await teacherClient("DELETE", `/api/admin/teacher-notes/${note.body.id}`)).status, 200);
  const refill = await teacherClient("POST", "/api/admin/teacher-notes", { content: `${TAG} refill`, date: "2026-12-30" });
  assert.equal(refill.status, 200);
  assert.equal((await teacherClient("GET", "/api/admin/teacher-notes")).body.length, 25);

  // Change PIN on the teacher's own account.
  assert.equal((await teacherClient("POST", "/api/auth/change-pin", { currentPin: reset.body.pin, newPin: "2468" }, { origin: "https://evil.example" })).status, 403);
  assert.equal((await teacherClient("POST", "/api/auth/change-pin", {})).status, 400);
  assert.equal((await teacherClient("POST", "/api/auth/change-pin", { currentPin: reset.body.pin, newPin: "12" })).status, 400);
  assert.equal((await teacherClient("POST", "/api/auth/change-pin", { currentPin: "0000", newPin: "2468" })).status, 403);
  assert.equal((await teacherClient("POST", "/api/auth/change-pin", { currentPin: reset.body.pin, newPin: reset.body.pin })).status, 400);
  const changed = await teacherClient("POST", "/api/auth/change-pin", { currentPin: reset.body.pin, newPin: "2468" });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.equal(changed.body.success, true);
  assert.equal((await client()("POST", "/api/auth/pin-login", { phone: portalPhone, pin: reset.body.pin })).status, 401);
  const withNewPin = await signInPortal(client(), portalPhone, "2468");
  assert.equal(withNewPin.status, 200, JSON.stringify(withNewPin.body));
  // The super admin has a password, not a PIN.
  assert.equal((await admin("POST", "/api/auth/change-pin", { currentPin: "0000", newPin: "2468" })).status, 400);

  // Deleting the portal user removes its login.
  assert.equal((await admin("DELETE", `/api/admin/portal-users/${portalUser.body.id}`)).status, 200);
  assert.equal((await client()("POST", "/api/auth/pin-login", { phone: portalPhone, pin: "2468" })).status, 401);
});

test("admin tasks enforce roles, spoofed creators, status completion and the 10-task limit", async () => {
  // Fixture admin user for non-super task permissions.
  const taskAdminPhone = nextPhone();
  const taskAdminEmail = `taskadmin.${TAG}@example.com`;
  const createdAdmin = await admin("POST", "/api/admin/admin-users", {
    name: `${TAG} Task Admin`, phone: taskAdminPhone, email: taskAdminEmail, role: "admin",
  });
  assert.equal(createdAdmin.status, 201, JSON.stringify(createdAdmin.body));
  const adminId = createdAdmin.body.admin.id;
  const taskAdmin = client();
  const session = await signInAdminWithPin(taskAdmin, adminId, taskAdminPhone, createdAdmin.body.pin);
  assert.equal(session.dbRole, "admin");
  assert.equal(session.isSuperAdmin, false);

  assert.equal((await publicClient("GET", "/api/admin/tasks")).status, 401);
  assert.equal((await taskAdmin("POST", "/api/admin/tasks", { title: "  " })).status, 400);
  assert.equal((await taskAdmin("POST", "/api/admin/tasks", { title: "x".repeat(501) })).status, 400);

  // Spoofed creator fields are ignored.
  const ownTask = await taskAdmin("POST", "/api/admin/tasks", {
    title: `${TAG} own task`,
    description: "Created by fixture admin",
    priority: "High",
    status: "todo",
    dueDate: "2030-01-01",
    reminderDate: "2029-12-25",
    createdById: fixtures.superAdmin.id,
    createdByName: "Spoofed Name",
  });
  assert.equal(ownTask.status, 200, JSON.stringify(ownTask.body));
  assert.equal(ownTask.body.createdById, adminId);
  assert.equal(ownTask.body.createdByName, `${TAG} Task Admin`);
  assert.equal(ownTask.body.priority, "High");
  assert.equal(ownTask.body.completedAt, null);

  // Super-admin task assigned to the fixture admin (name resolved server-side).
  const assignedTask = await admin("POST", "/api/admin/tasks", {
    title: `${TAG} assigned task`, assignedToId: adminId, priority: "Urgent",
  });
  assert.equal(assignedTask.status, 200, JSON.stringify(assignedTask.body));
  assert.equal(assignedTask.body.assignedToName, `${TAG} Task Admin`);
  assert.equal(assignedTask.body.createdById, fixtures.superAdmin.id);
  // Super-admin task not assigned to them.
  const unassignedTask = await admin("POST", "/api/admin/tasks", { title: `${TAG} hidden task` });
  assert.equal(unassignedTask.status, 200);

  // Fixture admin sees own + assigned only.
  const visible = await taskAdmin("GET", "/api/admin/tasks");
  assert.equal(visible.status, 200);
  const visibleIds = visible.body.map(t => t.id);
  assert.ok(visibleIds.includes(ownTask.body.id));
  assert.ok(visibleIds.includes(assignedTask.body.id));
  assert.ok(!visibleIds.includes(unassignedTask.body.id));
  // Super sees all.
  const all = await admin("GET", "/api/admin/tasks");
  assert.ok(all.body.some(t => t.id === unassignedTask.body.id));

  // Non-super can edit own task but not the super admin's task.
  const editOwn = await taskAdmin("PUT", `/api/admin/tasks/${ownTask.body.id}`, {
    title: `${TAG} own task edited`, description: "Edited", priority: "Low", status: "in_progress", dueDate: "2030-02-01", reminderDate: null,
  });
  assert.equal(editOwn.status, 200, JSON.stringify(editOwn.body));
  assert.equal(editOwn.body.title, `${TAG} own task edited`);
  assert.equal(editOwn.body.status, "in_progress");
  assert.equal(editOwn.body.completedAt, null);
  assert.equal((await taskAdmin("PUT", `/api/admin/tasks/${unassignedTask.body.id}`, { title: "Nope" })).status, 403);
  assert.equal((await taskAdmin("DELETE", `/api/admin/tasks/${unassignedTask.body.id}`)).status, 403);
  assert.equal((await taskAdmin("PATCH", `/api/admin/tasks/${unassignedTask.body.id}/status`, { status: "done" })).status, 403);

  // Assignee can update status; done sets completedAt and re-opening clears it.
  const done = await taskAdmin("PATCH", `/api/admin/tasks/${assignedTask.body.id}/status`, { status: "done" });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.status, "done");
  assert.ok(done.body.completedAt);
  const reopened = await taskAdmin("PATCH", `/api/admin/tasks/${assignedTask.body.id}/status`, { status: "todo" });
  assert.equal(reopened.status, 200);
  assert.equal(reopened.body.completedAt, null);

  // Super can edit any task; nonexistent update is 404.
  const superEdit = await admin("PUT", `/api/admin/tasks/${assignedTask.body.id}`, { title: `${TAG} assigned task`, status: "done", priority: "Medium" });
  assert.equal(superEdit.status, 200, JSON.stringify(superEdit.body));
  assert.ok(superEdit.body.completedAt);
  assert.equal((await admin("PUT", "/api/admin/tasks/999999999", { title: "Nope" })).status, 404);
  assert.equal((await admin("DELETE", `/api/admin/tasks/${ownTask.body.id}`)).status, 200);

  // Fill to the 10-task global cap and confirm the next create is refused.
  const [{ c: initialCount }] = await q("SELECT COUNT(*)::int AS c FROM admin_tasks");
  let count = Number(initialCount);
  let added = 0;
  while (count < 10 && added < 20) {
    const filler = await admin("POST", "/api/admin/tasks", { title: `${TAG} filler ${added}` });
    assert.equal(filler.status, 200, JSON.stringify(filler.body));
    count++;
    added++;
  }
  assert.ok(count >= 10, "could not fill tasks to limit");
  const blocked = await admin("POST", "/api/admin/tasks", { title: `${TAG} overflow` });
  assert.equal(blocked.status, 400);
  assert.match(blocked.body.error, /10 tasks/i);

  // Clean up this test's tasks so later local runs start below the cap.
  await q("DELETE FROM admin_tasks WHERE title LIKE $1", [`${TAG}%`]);
  // Fixture admin row is removed in after(); its session is no longer needed.
});

test("announcements, events and testimonials admin CRUD with active-testimonial cap", async () => {
  // ── Announcements ─────────────────────────────────────────────────────────
  assert.equal((await publicClient("POST", "/api/admin/announcements", { title: "x" })).status, 401);
  const ann = await admin("POST", "/api/admin/announcements", {
    title: `${TAG} Announcement`, content: "Body text", category: "General",
    publishDate: "2030-03-01", expiryDate: "2030-04-01", isActive: true, isUrgent: false,
  });
  assert.equal(ann.status, 200, JSON.stringify(ann.body));
  assert.equal(ann.body.title, `${TAG} Announcement`);
  assert.equal(ann.body.publishDate, "2030-03-01");
  assert.equal(ann.body.expiryDate, "2030-04-01");
  assert.equal(ann.body.isActive, true);
  assert.equal(ann.body.isUrgent, false);

  const annUpdate = await admin("PUT", `/api/admin/announcements/${ann.body.id}`, {
    title: `${TAG} Announcement Edited`, content: "New body", category: "Urgent",
    publishDate: "2030-03-02", expiryDate: "", isActive: false, isUrgent: true,
  });
  assert.equal(annUpdate.status, 200, JSON.stringify(annUpdate.body));
  assert.equal(annUpdate.body.title, `${TAG} Announcement Edited`);
  assert.equal(annUpdate.body.expiryDate, "");
  assert.equal(annUpdate.body.isActive, false);
  assert.equal(annUpdate.body.isUrgent, true);
  assert.equal((await admin("GET", "/api/admin/announcements")).body.some(a => a.id === ann.body.id && a.isActive === false), true);

  const toggled = await admin("PATCH", `/api/admin/announcements/${ann.body.id}/toggle`);
  assert.equal(toggled.status, 200);
  assert.equal(toggled.body.isActive, true);
  assert.equal((await admin("PATCH", "/api/admin/announcements/999999999/toggle")).status, 404);
  assert.equal((await admin("DELETE", `/api/admin/announcements/${ann.body.id}`)).status, 200);
  assert.equal((await admin("GET", "/api/admin/announcements")).body.some(a => a.id === ann.body.id), false);

  // ── Events ────────────────────────────────────────────────────────────────
  const ev = await admin("POST", "/api/admin/events", {
    title: `${TAG} Event`, description: "Event body", date: "2030-05-01", time: "10:00 AM",
    location: "Main Hall", category: "Festival", isRecurring: true,
  });
  assert.equal(ev.status, 200, JSON.stringify(ev.body));
  assert.equal(ev.body.isRecurring, true);
  assert.equal(ev.body.location, "Main Hall");
  const evUpdate = await admin("PUT", `/api/admin/events/${ev.body.id}`, {
    title: `${TAG} Event Edited`, description: "Changed", date: "2030-05-02", time: "11:00 AM",
    location: "Room 2", category: "Class", isRecurring: false,
  });
  assert.equal(evUpdate.status, 200, JSON.stringify(evUpdate.body));
  assert.equal(evUpdate.body.title, `${TAG} Event Edited`);
  assert.equal(evUpdate.body.isRecurring, false);
  assert.equal(evUpdate.body.date, "2030-05-02");
  const allEvents = await admin("GET", "/api/admin/events");
  assert.equal(allEvents.status, 200);
  for (let i = 1; i < allEvents.body.length; i++) assert.ok(allEvents.body[i - 1].date <= allEvents.body[i].date);
  assert.equal((await admin("DELETE", `/api/admin/events/${ev.body.id}`)).status, 200);
  assert.equal((await admin("GET", "/api/admin/events")).body.some(e => e.id === ev.body.id), false);

  // ── Testimonials (existing active quotes were deactivated in before) ──────
  assert.equal((await publicClient("GET", "/api/admin/testimonials")).status, 401);
  const created = [];
  for (let i = 1; i <= 3; i++) {
    const t = await admin("POST", "/api/admin/testimonials", {
      name: `${TAG} Quote ${i}`, detail: `Parent ${i}`, quote: `Quote ${i}`, sortOrder: i,
    });
    assert.equal(t.status, 200, JSON.stringify(t.body));
    assert.equal(t.body.isActive, true);
    assert.equal(t.body.avatarColor, "bg-orange-500");
    created.push(t.body);
  }
  const inactive = await admin("POST", "/api/admin/testimonials", {
    name: `${TAG} Quote 4`, detail: "Parent 4", quote: "Quote 4", avatarColor: "bg-blue-500", isActive: false, sortOrder: 0,
  });
  assert.equal(inactive.status, 200, JSON.stringify(inactive.body));
  assert.equal(inactive.body.isActive, false);
  assert.equal(inactive.body.avatarColor, "bg-blue-500");
  created.push(inactive.body);

  const fourthActive = await admin("POST", "/api/admin/testimonials", { name: `${TAG} Quote 5`, detail: "x", quote: "x" });
  assert.equal(fourthActive.status, 400);
  assert.match(fourthActive.body.error, /Maximum of 3/i);

  const testList = await admin("GET", "/api/admin/testimonials");
  assert.equal(testList.status, 200);
  const mine = testList.body.filter(t => t.name.startsWith(`${TAG} Quote `));
  assert.deepEqual(mine.map(t => t.name), [`${TAG} Quote 4`, `${TAG} Quote 1`, `${TAG} Quote 2`, `${TAG} Quote 3`]);
  assert.equal(mine.filter(t => t.isActive).length, 3);

  // A fourth active update is refused.
  const activate = await admin("PUT", `/api/admin/testimonials/${inactive.body.id}`, {
    name: `${TAG} Quote 4`, detail: "Parent 4", quote: "Quote 4", avatarColor: "bg-blue-500", isActive: true, sortOrder: 0,
  });
  assert.equal(activate.status, 400);
  assert.equal((await admin("PUT", "/api/admin/testimonials/999999999", { name: "X", quote: "Y" })).status, 404);

  // Updating an already-active quote keeps it active (self is excluded from the cap).
  const updateActive = await admin("PUT", `/api/admin/testimonials/${created[0].id}`, {
    name: `${TAG} Quote 1`, detail: "Parent 1 edited", quote: "Quote 1 edited", isActive: true, sortOrder: 1,
  });
  assert.equal(updateActive.status, 200, JSON.stringify(updateActive.body));
  assert.equal(updateActive.body.quote, "Quote 1 edited");

  // Deactivating one lets the inactive quote become active.
  assert.equal((await admin("PUT", `/api/admin/testimonials/${created[1].id}`, {
    name: `${TAG} Quote 2`, detail: "Parent 2", quote: "Quote 2", isActive: false, sortOrder: 2,
  })).status, 200);
  const activated = await admin("PUT", `/api/admin/testimonials/${inactive.body.id}`, {
    name: `${TAG} Quote 4`, detail: "Parent 4", quote: "Quote 4", avatarColor: "bg-blue-500", isActive: true, sortOrder: 0,
  });
  assert.equal(activated.status, 200, JSON.stringify(activated.body));
  assert.equal(activated.body.isActive, true);

  for (const t of created) {
    assert.equal((await admin("DELETE", `/api/admin/testimonials/${t.id}`)).status, 200);
  }
  assert.equal((await admin("GET", "/api/admin/testimonials")).body.some(t => t.name.startsWith(`${TAG} Quote `)), false);
});
