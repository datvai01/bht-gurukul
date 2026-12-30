/**
 * Integration tests for what people read when something fails, against a running API that uses the
 * console email provider (so the admin sign-in code appears in the API log).
 *
 *   DATABASE_URL=… TEST_BASE_URL=http://localhost:3001 API_LOG_FILE=../../../api-dev.log \
 *     TEST_ADMIN_PASSWORD=… \
 *     node --test artifacts/api-server/test/failure-messages.integration.mjs
 *
 * Every refusal must say what is wrong in business terms and never show technical text. Set
 * SHOW_MESSAGES=1 to print every message. Fixtures are tagged and removed afterwards.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";

const pg = createRequire(new URL("../../../lib/db/package.json", import.meta.url))("pg");
const BASE = process.env.TEST_BASE_URL ?? "http://localhost:3001";
const LOG = process.env.API_LOG_FILE ?? new URL("../../../../api-dev.log", import.meta.url).pathname;
const TAG = `failtest${Date.now().toString(36)}`;
const PHONES = `6145${String(Date.now()).slice(-3)}`; // a valid US number once three digits are added
const phone = n => `${PHONES}${100 + n}`;
const email = name => `${name}.${TAG}@example.com`;
const MISSING_ID = 2_000_000_000;

const db = new pg.Client(process.env.DATABASE_URL);
const cookies = {};
async function api(method, path, body, raw) {
  const response = await fetch(BASE + path, {
    method,
    headers: { Origin: BASE, "Content-Type": "application/json", Cookie: Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ") },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  for (const header of response.headers.getSetCookie()) {
    const [name, ...value] = header.split(";")[0].split("=");
    cookies[name] = value.join("=");
  }
  const text = await response.text();
  assert.match(response.headers.get("content-type") ?? "", /json/, `${method} ${path} answered ${text.slice(0, 80)}`);
  return { status: response.status, body: JSON.parse(text) };
}

const TECHNICAL = /\b(null|undefined|constraint|foreign key|column|relation|syntax|JSON|query|SQL|NaN|500)\b|_id\b|[a-z][A-Z][a-z]+Id\b/;
function refused(result, status, pattern) {
  const message = result.body.error;
  if (process.env.SHOW_MESSAGES) console.log(`   ${result.status} ${message}`);
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.match(message, pattern);
  assert.match(message, /[.!?)]$/, "a full sentence");
  assert.doesNotMatch(message, TECHNICAL);
  return result.body;
}
const codes = () => [...readFileSync(LOG, "utf8").matchAll(/DEV: admin login[^\n]*code[\s\S]{0,300}?"(\d{6})"/g)].map(match => match[1]);
const made = {};

before(async () => {
  await db.connect();
  await db.query("DELETE FROM member_access_challenges WHERE phone_hash LIKE 'admin-login:%'");
  const seen = codes().length;
  const login = await api("POST", "/api/auth/admin-login", { credential: "admin@gurukul.org", secret: process.env.TEST_ADMIN_PASSWORD });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  for (let i = 0; i < 80 && codes().length === seen; i++) await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal((await api("POST", "/api/auth/admin-login/verify", { code: codes().at(-1) })).status, 200);

  for (const [key, n] of [["first", 1], ["second", 2]]) {
    const staff = await api("POST", "/api/admin/teachers", { name: `${TAG} ${key}`, email: email(key), phone: phone(n), category: "Teacher", curriculumYear: "2027-2028" });
    assert.ok(staff.status < 300, JSON.stringify(staff.body));
    made[key] = staff.body.id;
  }
});

after(async () => {
  try {
    await db.query("DELETE FROM enrollments WHERE student_id IN (SELECT id FROM students WHERE name LIKE $1)", [`${TAG}%`]);
    await db.query("DELETE FROM students WHERE name LIKE $1", [`${TAG}%`]);
    await db.query("DELETE FROM courses WHERE name LIKE $1", [`${TAG}%`]);
    await db.query("DELETE FROM members WHERE phone LIKE $1", [`${PHONES}%`]);
    await db.query("DELETE FROM portal_users WHERE phone LIKE $1", [`${PHONES}%`]);
    await db.query("DELETE FROM teachers WHERE phone LIKE $1", [`${PHONES}%`]);
    await db.query("DELETE FROM membership_tiers WHERE name LIKE $1", [`${TAG}%`]);
  } finally {
    await db.end();
  }
});

test("a duplicate names who or what already has the value", async () => {
  const staff = { name: `${TAG} third`, category: "Teacher", curriculumYear: "2027-2028" };
  refused(await api("POST", "/api/admin/teachers", { ...staff, email: email("third"), phone: phone(1) }), 409, new RegExp(`${TAG} first.*phone`, "i"));
  refused(await api("POST", "/api/admin/teachers", { ...staff, email: email("first").toUpperCase(), phone: phone(3) }), 409, new RegExp(`${TAG} first.*email`, "i"));
  refused(await api("PUT", `/api/admin/teachers/${made.second}`, { ...staff, name: `${TAG} second`, email: email("second"), phone: phone(1) }), 409, new RegExp(`${TAG} first`));
  // The refused edit left the first person's sign-in alone.
  const { rows } = await db.query("SELECT name FROM portal_users WHERE phone = $1", [phone(1)]);
  assert.deepEqual(rows, [{ name: `${TAG} first` }]);

  const tier = { name: `${TAG} type`, category: "annual", fee: 10, payableWithinYears: null, isActive: true };
  assert.ok((await api("POST", "/api/admin/membership-tiers", tier)).status < 300);
  refused(await api("POST", "/api/admin/membership-tiers", tier), 409, /already/i);
});

test("a member's phone that is taken names the other member", async () => {
  const member = n => ({ firstName: "Fail", lastName: `Member${"abc"[n]}`, email: email(`member${n}`), phone: phone(20), isExistingMember: true, policyAgreed: true });
  const first = await api("POST", "/api/admin/members", member(0));
  assert.ok(first.status < 300, JSON.stringify(first.body));
  refused(await api("POST", "/api/admin/members", member(1)), 409, /Fail Membera/);
});

test("a course that is in use, or already exists, says so", async () => {
  const course = await api("POST", "/api/admin/courses", { name: `${TAG} course`, numLevels: 1, curriculumYear: "2027-28" });
  assert.ok(course.status < 300, JSON.stringify(course.body));
  refused(await api("POST", "/api/admin/courses", { name: `${TAG} course`, numLevels: 1, curriculumYear: "2027-28" }), 409, new RegExp(`${TAG} course.*already`, "i"));
  const { rows: [level] } = await db.query("SELECT id, level_number FROM course_levels WHERE course_id = $1", [course.body.id]);
  refused(await api("POST", `/api/admin/courses/${course.body.id}/levels`, { levelNumber: level.level_number, className: "Again" }), 409, /already has a Level/);

  const { rows: [student] } = await db.query("INSERT INTO students (student_code, name) VALUES ($1, $1) RETURNING id", [TAG]);
  await db.query("INSERT INTO enrollments (student_id, course_level_id, status, enroll_date) VALUES ($1, $2, 'Enrolled', '2027-08-15')", [student.id, level.id]);
  refused(await api("DELETE", `/api/admin/courses/${course.body.id}`), 400, /1 student is.*Archive/i);
  // Past students block it too; only the database notices that.
  await db.query("UPDATE enrollments SET status = 'Completed' WHERE student_id = $1", [student.id]);
  refused(await api("DELETE", `/api/admin/courses/levels/${level.id}`), 409, /could not be deleted.*(history|Archive)/i);
});

test("blank required values are named", async () => {
  refused(await api("POST", "/api/admin/events", { title: " ", date: "2027-10-10", time: "10:00" }), 400, /title/i);
  refused(await api("POST", "/api/admin/announcements", { title: "x", content: "" }), 400, /enter/i);
  refused(await api("POST", "/api/admin/inventory", {}), 400, /name/i);
  refused(await api("POST", "/api/admin/courses", {}), 400, /name/i);
});

test("records deleted by someone else are explained", async () => {
  for (const [method, path, body] of [
    ["PUT", `/api/admin/events/${MISSING_ID}`, { title: "x", date: "2027-10-10", time: "10:00" }],
    ["PATCH", `/api/admin/announcements/${MISSING_ID}/toggle`, {}],
    ["PUT", `/api/admin/inventory/${MISSING_ID}`, { name: "x" }],
    ["PUT", `/api/admin/courses/levels/${MISSING_ID}`, { className: "x" }],
    ["PATCH", `/api/admin/admin-users/${MISSING_ID}/status`, { status: "active" }],
  ]) refused(await api(method, path, body), 404, /no longer exists/);
});

test("requests that never reach a page's own code still get a readable answer", async () => {
  refused(await api("POST", "/api/admin/events", undefined, "{broken"), 400, /Refresh the page/);
  refused(await api("POST", "/api/admin/events", undefined, JSON.stringify({ title: "x".repeat(200_000) })), 413, /too large/);
  refused(await api("GET", "/api/no-such-thing"), 404, /could not be found/);
  const badId = await api("GET", "/api/admin/members/not-a-number");
  assert.ok(badId.status >= 400 && badId.status < 500, JSON.stringify(badId.body));
  assert.doesNotMatch(badId.body.error, TECHNICAL);
});

test("the website can tell situations apart by code, not by wording", async () => {
  assert.equal(refused(await api("POST", "/api/admin/members/lookup", { phone: phone(99) }), 404, /No member is on file/).code, "member-not-found");
  const saved = { ...cookies };
  for (const key of Object.keys(cookies)) delete cookies[key];
  assert.equal(refused(await api("GET", "/api/admin/events"), 401, /sign in/i).code, "session-required");
  Object.assign(cookies, saved);
});
