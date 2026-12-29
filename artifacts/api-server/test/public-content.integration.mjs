/**
 * Integration tests for the public website contract against a running API.
 *
 *   DATABASE_URL=… TEST_BASE_URL=http://localhost:3001 API_LOG_FILE=../../../api-dev.log \
 *     node --test artifacts/api-server/test/public-content.integration.mjs
 *
 * Every fixture is tagged and removed afterwards; portal_settings rows added by the test are removed.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createRequire } from "node:module";

const pg = createRequire(new URL("../../../lib/db/package.json", import.meta.url))("pg");

const BASE = process.env.TEST_BASE_URL ?? "http://localhost:3001";
const TAG = `pubtest${Date.now().toString(36)}`;
const db = new pg.Client(process.env.DATABASE_URL);
const q = async (sql, params) => (await db.query(sql, params)).rows;
const id = async (sql, params) => (await q(`${sql} RETURNING id`, params))[0].id;

function client(extra = {}) {
  const cookies = {};
  const call = async (method, path, body, opts = {}) => {
    const headers = { Cookie: Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; "), ...extra, ...(opts.headers ?? {}) };
    if (body !== undefined && !opts.rawBody) headers["Content-Type"] = "application/json";
    if (!("Origin" in (opts.headers ?? {}))) headers.Origin = opts.origin ?? BASE;
    const response = await fetch(BASE + path, {
      method,
      headers,
      body: body === undefined ? undefined : opts.rawBody ? body : JSON.stringify(body),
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

const pub = client();
const FORGED = { "X-User-Role": "admin", "X-User-Email": "admin@gurukul.org", "X-User-Name": "Super Admin" };
const records = { announcements: [], events: [], courses: [], testimonials: [], settings: [] };
const phone = () => `640555${String(Math.floor(Math.random() * 9000) + 1000)}`;
let annBefore;
let evBefore;
let testBefore;
let links = [];
let deactivatedTestimonials = [];

before(async () => {
  await db.connect();
  annBefore = Number((await q("SELECT COALESCE(MAX(id), 0) AS m FROM announcements"))[0].m);
  evBefore = Number((await q("SELECT COALESCE(MAX(id), 0) AS m FROM events"))[0].m);
  testBefore = Number((await q("SELECT COALESCE(MAX(id), 0) AS m FROM testimonials"))[0].m);
  // Isolate the 3-active cap / ordering test without losing any pre-existing active quote.
  deactivatedTestimonials = (await q("SELECT id FROM testimonials WHERE is_active = true")).map(r => r.id);
  if (deactivatedTestimonials.length) {
    await q("UPDATE testimonials SET is_active = false WHERE id = ANY($1)", [deactivatedTestimonials]);
  }

  records.announcements.push(await id(
    "INSERT INTO announcements (title, content, date, is_active, is_urgent, category, expiry_date) VALUES ($1, $2, '2026-12-01', true, true, 'Urgent', '2027-01-01')",
    [`${TAG} active`, "active content"]));
  records.announcements.push(await id(
    "INSERT INTO announcements (title, content, date, is_active, is_urgent, category, expiry_date) VALUES ($1, $2, '2026-11-01', false, false, 'General', NULL)",
    [`${TAG} inactive`, "inactive content"]));

  records.events.push(await id(
    "INSERT INTO events (title, description, date, time, location, category, is_recurring) VALUES ($1, 'desc', '2099-05-02', '10:00 AM', 'Hall', 'Festival', true)",
    [`${TAG} later`]));
  records.events.push(await id(
    "INSERT INTO events (title, description, date, time, location, category, is_recurring) VALUES ($1, 'desc', '2099-05-01', '09:00 AM', 'Hall', 'Class', false)",
    [`${TAG} earlier`]));

  const activeCourse = await id(
    "INSERT INTO courses (name, description, age_group, level, schedule, instructor, icon) VALUES ($1, 'desc', '5+ years', 'All', 'Sun 10 AM', 'Teacher', '📚')",
    [`${TAG} Active Course`]);
  const archivedCourse = await id(
    "INSERT INTO courses (name, description, age_group, level, schedule, instructor, icon, archived_at) VALUES ($1, 'desc', '5+ years', 'All', 'Sun 10 AM', 'Teacher', '📚', NOW())",
    [`${TAG} Archived Course`]);
  records.courses.push(activeCourse, archivedCourse);
  const level = await id("INSERT INTO course_levels (course_id, level_number, class_name, capacity, enrolled) VALUES ($1, 1, 'Level 1', 20, 0)", [activeCourse]);
  const section = await id("INSERT INTO course_sections (course_level_id, section_name, capacity) VALUES ($1, 'Section A', 18)", [level]);
  links.push({ activeCourse, archivedCourse, level, section });
  // Even if an archived course had a section it must be hidden.

  await q("INSERT INTO testimonials (name, detail, quote, avatar_color, is_active, sort_order) VALUES ($1, 'd', 'q', 'bg-blue-500', true, 3)", [`${TAG} t4`]);
  await q("INSERT INTO testimonials (name, detail, quote, avatar_color, is_active, sort_order) VALUES ($1, 'd', 'q', 'bg-blue-500', true, 1)", [`${TAG} t2`]);
  await q("INSERT INTO testimonials (name, detail, quote, avatar_color, is_active, sort_order) VALUES ($1, 'd', 'q', 'bg-blue-500', true, 0)", [`${TAG} t1`]);
  await q("INSERT INTO testimonials (name, detail, quote, avatar_color, is_active, sort_order) VALUES ($1, 'd', 'q', 'bg-blue-500', true, 2)", [`${TAG} t3`]);
  await q("INSERT INTO testimonials (name, detail, quote, avatar_color, is_active, sort_order) VALUES ($1, 'd', 'q', 'bg-blue-500', false, 0)", [`${TAG} inactive`]);
});

after(async () => {
  await q("DELETE FROM testimonials WHERE name LIKE $1 OR id > $2", [`${TAG}%`, testBefore]);
  if (deactivatedTestimonials.length) {
    await q("UPDATE testimonials SET is_active = true WHERE id = ANY($1)", [deactivatedTestimonials]);
  }
  await q("DELETE FROM contacts WHERE sender_name LIKE $1", [`${TAG}%`]);
  await q("DELETE FROM announcements WHERE id = ANY($1)", [records.announcements]);
  await q("DELETE FROM events WHERE id = ANY($1)", [records.events]);
  await q("DELETE FROM portal_settings WHERE key LIKE $1", [`${TAG}%`]);
  for (const { activeCourse, archivedCourse } of links) {
    await q("DELETE FROM course_levels WHERE course_id = ANY($1)", [[activeCourse, archivedCourse]]);
  }
  await q("DELETE FROM courses WHERE name LIKE $1", [`${TAG}%`]);
  await db.end();
});

test("health check, unknown routes and malformed JSON behave sensibly", async () => {
  const health = await pub("GET", "/api/healthz");
  assert.equal(health.status, 200);
  assert.equal((await pub("GET", "/api/definitely-not-a-route")).status, 404);
  const malformed = await pub("POST", "/api/contact", "{not json", { rawBody: true, headers: { "Content-Type": "application/json" } });
  assert.ok(malformed.status >= 400 && malformed.status < 500, `malformed JSON gave ${malformed.status}`);
  // Public reads ignore forged identity headers and foreign origins.
  assert.equal((await client(FORGED)("GET", "/api/settings", undefined, { origin: "https://evil.example" })).status, 200);
});

test("announcements are publicly readable with exact fields and include inactive ones", async () => {
  const { status, body } = await pub("GET", "/api/announcements");
  assert.equal(status, 200);
  assert.ok(Array.isArray(body));
  const mine = body.filter(a => a.title.startsWith(TAG));
  assert.equal(mine.length, 2);
  const active = mine.find(a => a.title === `${TAG} active`);
  const inactive = mine.find(a => a.title === `${TAG} inactive`);
  assert.deepEqual(Object.keys(active).sort(), ["category", "content", "date", "expiryDate", "id", "isActive", "isUrgent", "title"]);
  assert.equal(active.content, "active content");
  assert.equal(active.date, "2026-12-01");
  assert.equal(active.isActive, true);
  assert.equal(active.isUrgent, true);
  assert.equal(active.category, "Urgent");
  assert.equal(active.expiryDate, "2027-01-01");
  assert.equal(inactive.isActive, false);
  assert.equal(inactive.isUrgent, false);
});

test("contact form validates required fields, trims input and persists the message", async () => {
  assert.equal((await pub("POST", "/api/contact", { message: "hello" })).status, 400);
  assert.equal((await pub("POST", "/api/contact", { name: "   ", message: "x" })).status, 400);
  assert.equal((await pub("POST", "/api/contact", { name: "Test" })).status, 400);
  assert.equal((await pub("POST", "/api/contact", { name: "Test", message: "   " })).status, 400);
  const created = await pub("POST", "/api/contact", {
    name: `  ${TAG} Parent  `, email: "  Parent@Example.com ", phone: " 614-555-0100 ", message: "  Please call me  ",
  });
  assert.equal(created.status, 200);
  assert.equal(created.body.success, true);
  assert.match(created.body.message, /Thank you/i);
  const [row] = await q("SELECT sender_name, sender_email, sender_phone, message, course_interest FROM contacts WHERE sender_name = $1", [`${TAG} Parent`]);
  assert.ok(row, "contact row was not persisted");
  assert.equal(row.sender_name, `${TAG} Parent`);
  assert.equal(row.sender_email, "Parent@Example.com");
  assert.equal(row.sender_phone, "614-555-0100");
  assert.equal(row.message, "Please call me");
  assert.equal(row.course_interest, null);
});

test("events are ordered by date and do not expose admin-only fields", async () => {
  const { status, body } = await pub("GET", "/api/events");
  assert.equal(status, 200);
  const mine = body.filter(e => e.title.startsWith(TAG));
  assert.equal(mine.length, 2);
  assert.deepEqual(mine.map(e => e.title), [`${TAG} earlier`, `${TAG} later`]);
  const first = mine[0];
  assert.deepEqual(Object.keys(first).sort(), ["category", "date", "description", "id", "location", "time", "title"]);
  assert.equal("isRecurring" in first, false);
  // Ascending across the whole list.
  for (let i = 1; i < body.length; i++) assert.ok(String(body[i - 1].date) <= String(body[i].date));
});

test("public courses expose only non-archived courses with their levels and sections", async () => {
  const { status, body } = await pub("GET", "/api/courses");
  assert.equal(status, 200);
  const names = body.map(c => c.name);
  assert.ok(names.includes(`${TAG} Active Course`));
  assert.ok(!names.includes(`${TAG} Archived Course`));
  const mine = body.find(c => c.name === `${TAG} Active Course`);
  assert.equal(mine.description, "desc");
  assert.equal(mine.ageGroup, "5+ years");
  assert.equal(mine.schedule, "Sun 10 AM");
  assert.equal(mine.instructor, "Teacher");
  assert.equal(mine.levels.length, 1);
  assert.equal(mine.levels[0].id, links[0].level);
  assert.equal(mine.levels[0].levelNumber, 1);
  assert.equal(mine.levels[0].className, "Level 1");
  assert.equal(mine.levels[0].capacity, 20);
  assert.deepEqual(mine.levels[0].sections, [{ id: links[0].section, sectionName: "Section A", capacity: 18 }]);
  assert.equal("archivedAt" in mine, false);
});

test("public testimonials show only the first three active quotes sorted by sortOrder", async () => {
  const { status, body } = await pub("GET", "/api/testimonials");
  assert.equal(status, 200);
  assert.equal(body.length, 3);
  const mine = body.filter(t => t.name.startsWith(TAG));
  assert.deepEqual(mine.map(t => t.name), [`${TAG} t1`, `${TAG} t2`, `${TAG} t3`]);
  assert.ok(!body.some(t => t.name === `${TAG} inactive`));
  assert.deepEqual(Object.keys(body[0]).sort(), ["avatarColor", "detail", "id", "name", "quote"]);
});

test("public settings expose only whitelisted keys and never secrets", async () => {
  const { status, body } = await pub("GET", "/api/settings");
  assert.equal(status, 200);
  assert.equal(typeof body, "object");
  // Known site content defaults and registration window keys.
  assert.ok("home_hero_headline" in body);
  assert.ok("contact_email" in body);
  assert.ok("registration_curriculum_year" in body);
  assert.ok("bag_supplies_fee" in body);
  assert.ok("stripe_membership_fee" in body);
  assert.equal(body.stripe_membership_fee !== undefined, true);
  // Secrets and non-public admin keys must never be returned.
  for (const key of ["stripe_secret_key", "stripe_publishable_key", "registration_membership_tier_id", "audit_retention_days"]) {
    assert.equal(key in body, false, `${key} leaked`);
  }
  // An arbitrary key written directly to portal_settings is not exposed either.
  const key = `${TAG}_secret`;
  await q("INSERT INTO portal_settings (key, value) VALUES ($1, 'nope')", [key]);
  records.settings.push(key);
  const again = await pub("GET", "/api/settings");
  assert.equal(key in again.body, false);
});

test("the Gurukul policies are public, and the page's data has only the text and its date", async () => {
  const { status, body } = await pub("GET", "/api/settings/policies");
  assert.equal(status, 200);
  assert.deepEqual(Object.keys(body).sort(), ["text", "updatedAt"]);
  assert.ok(body.text.trim().length > 0);
});

test("parent feeds reject unauthenticated visitors and forged identity", async () => {
  for (const call of [pub, client(FORGED), client({ Cookie: "public_member_access=forged.value" })]) {
    for (const path of ["/api/weekly-updates", "/api/weekly-updates?phone=6145550100", "/api/admin-messages"]) {
      const { status, body } = await call("GET", path);
      assert.equal(status, 401, `${path} → ${status}`);
      assert.equal(body.error !== undefined, true);
    }
  }
  // A parent session cookie has no meaning until the signed token verifies.
  assert.equal((await client({ Cookie: "public_member_access=" + "A".repeat(64) })("GET", "/api/weekly-updates")).status, 401);
});

test("payment config and endpoints enforce input validation and report placeholder gateway", async () => {
  const config = await pub("GET", "/api/payments/config");
  assert.equal(config.status, 200);
  assert.equal(typeof config.body.publishableKey, "string");

  assert.equal((await pub("POST", "/api/payments/create-intent", {})).status, 400);
  assert.equal((await pub("POST", "/api/payments/create-intent", { studentCode: 123 })).status, 400);
  assert.equal((await pub("POST", "/api/payments/create-intent", { studentCode: `${TAG}-missing` })).status, 404);

  assert.equal((await pub("POST", "/api/payments/record-membership", {})).status, 400);
  assert.equal((await pub("POST", "/api/payments/record-membership", { studentCode: `${TAG}-missing` })).status, 400);
  assert.equal((await pub("POST", "/api/payments/record-membership", { studentCode: `${TAG}-missing`, paymentIntentId: "pi_test_123" })).status, 503);
});

test("admin endpoints are closed without a verified admin session", async () => {
  for (const [method, path, body] of [
    ["GET", "/api/admin/settings", undefined],
    ["PUT", "/api/admin/settings", { key: "bag_supplies_fee", value: "0" }],
    ["GET", "/api/admin/members", undefined],
    ["GET", "/api/admin/students", undefined],
    ["GET", "/api/admin/audit", undefined],
    ["GET", "/api/admin/dashboard/summary", undefined],
    ["POST", "/api/admin/announcements", { title: "x", content: "x" }],
  ]) {
    const forged = await client(FORGED)(method, path, body);
    assert.equal(forged.status, 401, `${method} ${path} should be 401 for forged headers`);
    const anon = await pub(method, path, body);
    assert.equal(anon.status, 401, `${method} ${path} anonymous → ${anon.status}`);
  }
  // Member lookup is part of the public registration flow, so it is reachable without a login —
  // but without a verified phone cookie it reveals nothing and answers 403.
  for (const call of [pub, client(FORGED)]) {
    assert.equal((await call("POST", "/api/admin/members/lookup", { phone: "6145550100" })).status, 403);
  }
  // Admin mutations sent from another origin are refused even with a forged cookie.
  const evil = await client({ Cookie: "admin_session=forged.token" })("POST", "/api/admin/announcements", { title: "x", content: "x" }, { origin: "https://evil.example" });
  assert.equal(evil.status, 401);
});
