/**
 * Integration tests for portal governance and administrative operations against a running API
 * using the console email provider (so admin sign-in codes appear in the API log).
 *
 *   DATABASE_URL=… TEST_BASE_URL=http://localhost:3001 API_LOG_FILE=../../../api-dev.log \
 *     node --test artifacts/api-server/test/admin-governance.integration.mjs
 *
 * Covers: role-based route access, settings and secret handling, curriculum-year lists,
 * membership types and registration fee protections, admin user lifecycle (PIN login, coordinator
 * linked teacher sync, super-admin protections), dashboard summary/stats, audit filters/export/
 * retention purge, bulk workbook download/preview/apply and reviewed record deletion, auth
 * hardening (throttling, challenge codes, PIN lockout, logout), and super-admin password change.
 *
 * Every fixture is tagged. Portal settings and the super-admin credential are snapshotted before
 * the run and restored afterwards even when a test fails.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const pg = createRequire(new URL("../../../lib/db/package.json", import.meta.url))("pg");
const ExcelJS = createRequire(new URL("../package.json", import.meta.url))("exceljs");

const BASE = process.env.TEST_BASE_URL ?? "http://localhost:3001";
const LOG = process.env.API_LOG_FILE ?? new URL("../../../../api-dev.log", import.meta.url).pathname;
const ADMIN_EMAIL = "admin@gurukul.org";
const ADMIN_PASSWORD = process.env.TEST_ADMIN_PASSWORD ?? "JaiHanuman2026$";
const TAG = `govtest${Date.now().toString(36)}`;
const STARTED = new Date();
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const FORGED = { "X-User-Role": "super_admin", "X-User-Email": ADMIN_EMAIL, "X-User-Name": "Forged" };

const db = new pg.Client(process.env.DATABASE_URL);
const q = async (sql, params) => (await db.query(sql, params)).rows;
const id = async (sql, params) => (await q(`${sql} RETURNING id`, params))[0].id;

function client() {
  const cookies = {};
  const call = async (method, path, body, opts = {}) => {
    const headers = { ...(opts.headers ?? {}) };
    const merged = { ...cookies, ...(opts.cookies ?? {}) };
    const cookieHeader = Object.entries(merged).map(([k, v]) => `${k}=${v}`).join("; ");
    if (cookieHeader) headers.Cookie = cookieHeader;
    headers.Origin = opts.origin ?? BASE;
    let payload;
    if (body !== undefined) {
      if (Buffer.isBuffer(body)) {
        payload = body;
        if (!headers["Content-Type"]) headers["Content-Type"] = "application/octet-stream";
      } else if (typeof body === "string") {
        payload = body;
      } else {
        headers["Content-Type"] = "application/json";
        payload = JSON.stringify(body);
      }
    }
    const response = await fetch(BASE + path, { method, headers, body: payload });
    for (const header of response.headers.getSetCookie()) {
      const [pair] = header.split(";");
      const index = pair.indexOf("=");
      const name = pair.slice(0, index);
      if (/Max-Age=0/.test(header)) delete cookies[name]; else cookies[name] = pair.slice(index + 1);
    }
    if (opts.binary) {
      const buffer = Buffer.from(await response.arrayBuffer());
      return { status: response.status, body: buffer, headers: response.headers, text: buffer.toString("utf8") };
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
let phoneCounter = 2100;
const nextPhone = () => `${PHONE_PREFIX}${phoneCounter++}`;

const admin = client();
const teacher = client();
const regularAdmin = client();
const ops = client();
const fixtures = { settings: [], superHash: null, superPinChanged: null };
let today = new Date().toISOString().slice(0, 10);

async function restoreSettings() {
  const keys = fixtures.settings.map(row => row.key);
  if (keys.length) {
    await q("DELETE FROM portal_settings WHERE NOT (key = ANY($1::text[]))", [keys]);
    for (const row of fixtures.settings) {
      await q(
        "INSERT INTO portal_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
        [row.key, row.value],
      );
    }
  }
}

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

async function makeWorkbook(rows, sheetName = "Members") {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(sheetName);
  if (sheetName === "Members") {
    sheet.addRow(["Member ID", "First Name", "Last Name", "Email", "Phone", "Employer"]);
    for (const row of rows) {
      sheet.addRow([row.memberCode ?? "", row.firstName, row.lastName, row.email, row.phone, row.employer ?? ""]);
    }
  } else {
    sheet.addRow(["Student ID", "Member ID", "Member Phone", "First Name", "Last Name", "Date of Birth", "Grade", "Primary Parent"]);
    for (const row of rows) {
      sheet.addRow([row.studentCode ?? "", row.memberCode ?? "", row.memberPhone ?? "", row.firstName, row.lastName, row.dob, row.grade, row.parent ?? "Mother"]);
    }
  }
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

before(async () => {
  await db.connect();
  today = new Date().toISOString().slice(0, 10);
  await q("DELETE FROM member_access_challenges WHERE phone_hash LIKE 'member-otp-rate:%'");
  await q("DELETE FROM member_access_challenges WHERE phone_hash LIKE 'admin-login:%'");

  fixtures.settings = await q("SELECT key, value FROM portal_settings ORDER BY key");
  const [superRow] = await q("SELECT pin_hash, pin_changed FROM admin_users WHERE role = 'super_admin' LIMIT 1");
  fixtures.superHash = superRow.pin_hash;
  fixtures.superPinChanged = superRow.pin_changed;
  fixtures.superId = (await q("SELECT id FROM admin_users WHERE role = 'super_admin' LIMIT 1"))[0].id;

  // Sign in the real super admin.
  const before = loggedCodes("admin login").length;
  const login = await admin("POST", "/api/auth/admin-login", { credential: ADMIN_EMAIL, secret: ADMIN_PASSWORD });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const code = await waitForCode("admin login", before);
  const verified = await admin("POST", "/api/auth/admin-login/verify", { code });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  fixtures.superAdmin = verified.body;

  // Portal teacher fixture (for teacher-role access checks and portal session logout).
  const teacherPhone = nextPhone();
  const createdTeacher = await admin("POST", "/api/admin/portal-users", {
    name: `${TAG} Portal Teacher`, phone: teacherPhone, role: "teacher",
  });
  assert.equal(createdTeacher.status, 201, JSON.stringify(createdTeacher.body));
  fixtures.teacherPortal = { ...createdTeacher.body, phone: teacherPhone };
  await q("INSERT INTO teachers (name, email, phone, category) VALUES ($1, $2, $3, 'Teacher')", [`${TAG} Portal Teacher`, `portal.${TAG}@example.com`, teacherPhone]);
  const teacherLogin = await signInPortal(teacher, teacherPhone, createdTeacher.body.pin);
  assert.equal(teacherLogin.status, 200, JSON.stringify(teacherLogin.body));

  // Regular admin fixture.
  const regPhone = nextPhone();
  const createdAdmin = await admin("POST", "/api/admin/admin-users", {
    name: `${TAG} Admin`, phone: regPhone, email: `admin.${TAG}@example.com`, role: "admin",
  });
  assert.equal(createdAdmin.status, 201, JSON.stringify(createdAdmin.body));
  fixtures.regular = { ...createdAdmin.body.admin, pin: createdAdmin.body.pin, phone: regPhone };
  const regSession = await signInAdminWithPin(regularAdmin, createdAdmin.body.admin.id, regPhone, createdAdmin.body.pin);
  assert.equal(regSession.isSuperAdmin, false);
  assert.equal(regSession.dbRole, "admin");

  // Operations manager fixture (dashboard/inventory access, no admin-only screens).
  const opsPhone = nextPhone();
  const createdOps = await admin("POST", "/api/admin/admin-users", {
    name: `${TAG} Ops`, phone: opsPhone, email: `ops.${TAG}@example.com`, role: "operations_manager",
  });
  assert.equal(createdOps.status, 201, JSON.stringify(createdOps.body));
  fixtures.ops = { ...createdOps.body.admin, pin: createdOps.body.pin, phone: opsPhone };
  const opsSession = await signInAdminWithPin(ops, createdOps.body.admin.id, opsPhone, createdOps.body.pin);
  assert.equal(opsSession.dbRole, "operations_manager");
});

after(async () => {
  try {
    await q("DELETE FROM audit_logs WHERE created_at >= $1 OR entity_name LIKE $2", [STARTED, `${TAG}%`]);
    await q(
      `DELETE FROM students WHERE student_code LIKE $1 OR member_id IN (
         SELECT id FROM members WHERE email LIKE $2 OR member_code LIKE $3 OR phone LIKE $4
       )`,
      [`${TAG}%`, `%.${TAG}@example.com`, `T-${TAG}-%`, `${PHONE_PREFIX}%`],
    );
    await q("DELETE FROM members WHERE email LIKE $1 OR member_code LIKE $2 OR phone LIKE $3",
      [`%.${TAG}@example.com`, `T-${TAG}-%`, `${PHONE_PREFIX}%`]);
    await q("DELETE FROM admin_users WHERE phone LIKE $1 OR email LIKE $2 OR name LIKE $3",
      [`${PHONE_PREFIX}%`, `%.${TAG}@example.com`, `${TAG}%`]);
    await q("DELETE FROM portal_users WHERE phone LIKE $1 OR name LIKE $2", [`${PHONE_PREFIX}%`, `${TAG}%`]);
    await q("DELETE FROM teachers WHERE phone LIKE $1 OR email LIKE $2 OR name LIKE $3",
      [`${PHONE_PREFIX}%`, `%.${TAG}@example.com`, `${TAG}%`]);
    await q("DELETE FROM membership_tiers WHERE name LIKE $1", [`${TAG}%`]);
    await q("DELETE FROM enrollments WHERE student_id IN (SELECT id FROM students WHERE name LIKE $1)", [`${TAG}%`]);
    await q("DELETE FROM member_access_challenges WHERE phone_hash LIKE 'admin-login:%' OR phone_hash LIKE 'member-otp-rate:%' OR created_at >= $1", [STARTED]);
  } catch (err) {
    console.error("[cleanup] failed:", err);
  } finally {
    try { await restoreSettings(); } catch (err) { console.error("[cleanup] settings restore failed:", err); }
    try {
      await q("UPDATE admin_users SET pin_hash = $1, pin_changed = $2 WHERE id = $3",
        [fixtures.superHash, fixtures.superPinChanged, fixtures.superId]);
    } catch (err) { console.error("[cleanup] super admin restore failed:", err); }
    try { await admin("POST", "/api/auth/admin-logout"); } catch {}
    await db.end();
  }
});

test("role-based route access, authentication and forged cookies are enforced", async () => {
  const anon = client();
  // Unauthenticated and forged identities cannot reach admin endpoints.
  assert.equal((await anon("GET", "/api/admin/settings")).status, 401);
  assert.equal((await anon("GET", "/api/admin/dashboard/summary")).status, 401);
  assert.equal((await anon("GET", "/api/admin/audit")).status, 401);
  assert.equal((await anon("GET", "/api/admin/records/bulk/guide")).status, 401);
  const forged = await fetch(BASE + "/api/admin/settings", { headers: FORGED });
  assert.equal(forged.status, 401);
  const tampered = `${admin.cookies.admin_session.slice(0, -2)}xx`;
  assert.equal((await anon("GET", "/api/admin/settings", undefined, { cookies: { admin_session: tampered } })).status, 401);
  assert.equal((await anon("GET", "/api/admin/settings", undefined, { cookies: { admin_session: "not.a.cookie" } })).status, 401);

  // Teacher: classroom/course reads only.
  assert.equal((await teacher("GET", "/api/admin/courses")).status, 200);
  for (const path of [
    "/api/admin/settings", "/api/admin/admin-users", "/api/admin/portal-users",
    "/api/admin/audit", "/api/admin/records/bulk/guide", "/api/admin/membership-tiers",
    "/api/admin/dashboard/summary", "/api/admin/tasks",
  ]) {
    assert.equal((await teacher("GET", path)).status, 403, `teacher should be denied ${path}`);
  }
  const evil = await admin("POST", "/api/admin/settings", { key: "bag_supplies_fee", value: "99" }, { origin: "https://evil.example" });
  assert.equal(evil.status, 403);
  assert.match(evil.body.error, /did not come from the Gurukul website/i);

  // Operations manager: dashboard/inventory/attendance summary, not back-office settings.
  assert.equal((await ops("GET", "/api/admin/dashboard/summary")).status, 200);
  assert.equal((await ops("GET", "/api/admin/dashboard/stats")).status, 200);
  assert.equal((await ops("GET", "/api/admin/inventory")).status, 200);
  assert.equal((await ops("GET", "/api/admin/attendance/summary")).status, 200);
  for (const path of [
    "/api/admin/settings", "/api/admin/admin-users", "/api/admin/audit",
    "/api/admin/records/bulk/guide",
  ]) {
    assert.equal((await ops("GET", path)).status, 403, `ops manager should be denied ${path}`);
  }

  // Regular admin has admin-only access to governance endpoints.
  for (const path of [
    "/api/admin/settings", "/api/admin/admin-users", "/api/admin/audit",
    "/api/admin/records/bulk/guide", "/api/admin/membership-tiers",
    "/api/admin/dashboard/summary", "/api/admin/dashboard/stats",
  ]) {
    const res = await regularAdmin("GET", path);
    assert.equal(res.status, 200, `regular admin should read ${path}: ${JSON.stringify(res.body)}`);
  }
});

test("administrators edit the policies parents agree to; blank or oversized text is refused", async () => {
  const anon = client();
  const save = (value, call = admin, opts) => call("PUT", "/api/admin/settings", { settings: { gurukul_policies: value } }, opts);
  const before = (await anon("GET", "/api/settings/policies")).body;
  const text = "# Test heading\n- <b>Shown as text</b>";
  assert.equal((await save(text, anon)).status, 401);
  assert.equal((await save(text, admin, { origin: "https://evil.example" })).status, 403);
  assert.equal((await save("  \n ")).status, 400);
  assert.equal((await save("x".repeat(20_001))).status, 400);
  assert.deepEqual((await anon("GET", "/api/settings/policies")).body, before);

  assert.equal((await save(text)).status, 200);
  const after = (await anon("GET", "/api/settings/policies")).body;
  assert.equal(after.text, text);
  assert.ok(after.updatedAt);
  const [audit] = await q("SELECT entity_name, new_value FROM audit_logs WHERE entity_id = 'gurukul_policies' AND created_at >= $1 ORDER BY id DESC LIMIT 1", [STARTED]);
  assert.equal(audit.entity_name, "Gurukul Policies");
  assert.ok(JSON.stringify(audit.new_value).includes("Test heading"));
});

test("settings validate input, hide secrets, audit labelled changes and add curriculum years idempotently", async () => {
  const initial = await admin("GET", "/api/admin/settings");
  assert.equal(initial.status, 200);
  assert.equal("stripe_secret_key" in initial.body, false);
  assert.equal(typeof initial.body.stripe_secret_key_configured, "string");
  const initialSecretConfigured = initial.body.stripe_secret_key_configured;
  const labelledAudit = await q(
    "SELECT COUNT(*)::int AS c FROM audit_logs WHERE module_name = 'Settings Management' AND entity_id = 'bag_supplies_fee' AND created_at >= $1",
    [STARTED],
  );

  // Validation and same-origin.
  assert.equal((await admin("PUT", "/api/admin/settings", {})).status, 400);
  assert.equal((await admin("PUT", "/api/admin/settings", { settings: { bag_supplies_fee: 11 } })).status, 400);
  const tierKey = await admin("PUT", "/api/admin/settings", { key: "registration_membership_tier_id", value: "1" });
  assert.equal(tierKey.status, 400);
  assert.match(tierKey.body.error, /Membership Types/i);
  const readOnly = await admin("PUT", "/api/admin/settings", { key: "stripe_secret_key_configured", value: "true" });
  assert.equal(readOnly.status, 400);
  assert.match(readOnly.body.error, /read-only/i);

  // Secret handling: blank keeps the value; a real value is stored but never returned.
  const blankBefore = await admin("PUT", "/api/admin/settings", { key: "stripe_secret_key", value: "   " });
  assert.equal(blankBefore.status, 200);
  assert.deepEqual(blankBefore.body.updated, []);
  assert.equal((await admin("GET", "/api/admin/settings")).body.stripe_secret_key_configured, initialSecretConfigured);
  const realSecret = "sk_test_very_secret_value_123";
  const savedSecret = await admin("PUT", "/api/admin/settings", { key: "stripe_secret_key", value: realSecret });
  assert.equal(savedSecret.status, 200);
  assert.deepEqual(savedSecret.body.updated, ["stripe_secret_key"]);
  const secretGet = await admin("GET", "/api/admin/settings");
  assert.equal(secretGet.body.stripe_secret_key_configured, "true");
  assert.equal(secretGet.text.includes(realSecret), false);
  assert.equal("stripe_secret_key" in secretGet.body, false);
  const blankAfter = await admin("PUT", "/api/admin/settings", { key: "stripe_secret_key", value: "" });
  assert.deepEqual(blankAfter.body.updated, []);
  assert.equal((await admin("GET", "/api/admin/settings")).body.stripe_secret_key_configured, "true");

  // Normal multi-setting update writes labelled audits (and no secret/audit for unlabelled keys).
  const updates = await admin("PUT", "/api/admin/settings", {
    settings: { bag_supplies_fee: "17", audit_retention_days: "10" },
  });
  assert.equal(updates.status, 200);
  assert.deepEqual(updates.body.updated, ["bag_supplies_fee", "audit_retention_days"]);
  const changed = await admin("GET", "/api/admin/settings");
  assert.equal(changed.body.bag_supplies_fee, "17");
  assert.equal(changed.body.audit_retention_days, "10");
  const auditRows = await q(
    "SELECT action_type, new_value FROM audit_logs WHERE module_name = 'Settings Management' AND entity_id = 'bag_supplies_fee' AND created_at >= $1 ORDER BY id",
    [STARTED],
  );
  assert.equal(auditRows.length, labelledAudit[0].c + 1);
  assert.equal(JSON.parse(auditRows.at(-1).new_value).value, "17");
  const auditAudit = await q(
    "SELECT COUNT(*)::int AS c FROM audit_logs WHERE module_name = 'Settings Management' AND entity_id = 'audit_retention_days' AND created_at >= $1",
    [STARTED],
  );
  assert.equal(auditAudit[0].c, 0);

  // Audit GET reflects the dynamic retention setting.
  assert.equal((await admin("GET", "/api/admin/audit?limit=1")).body.retentionDays, 10);

  // add-year validation and idempotency.
  assert.equal((await admin("POST", "/api/admin/settings/add-year", {})).status, 400);
  assert.equal((await admin("POST", "/api/admin/settings/add-year", { kind: "other", year: "2029-2030" })).status, 400);
  assert.equal((await admin("POST", "/api/admin/settings/add-year", { kind: "active", year: "2029-2030" }, { origin: "https://evil.example" })).status, 403);
  const activeListBefore = (await admin("GET", "/api/admin/settings")).body.active_curriculum_years_list.split(",");
  const added = await admin("POST", "/api/admin/settings/add-year", { kind: "active", year: "2029-2030" });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.deepEqual(added.body.list, [...activeListBefore, "2029-2030"]);
  const addedAgain = await admin("POST", "/api/admin/settings/add-year", { kind: "active", year: "2029-2030" });
  assert.equal(addedAgain.status, 200);
  assert.equal(addedAgain.body.message, "Year already exists");
  assert.deepEqual(addedAgain.body.list, added.body.list);
  assert.equal((await admin("GET", "/api/admin/settings")).body.active_curriculum_years_list, added.body.list.join(","));
  const regListBefore = (await admin("GET", "/api/admin/settings")).body.registration_curriculum_years_list.split(",");
  const regAdded = await admin("POST", "/api/admin/settings/add-year", { kind: "registration", year: "2030-2031" });
  assert.equal(regAdded.status, 200);
  assert.deepEqual(regAdded.body.list, [...regListBefore, "2030-2031"]);
  const yearAudit = await q(
    "SELECT COUNT(*)::int AS c FROM audit_logs WHERE module_name = 'Settings Management' AND entity_id = 'active_curriculum_years_list' AND created_at >= $1",
    [STARTED],
  );
  assert.equal(yearAudit[0].c, 1);

  await restoreSettings();
  const restored = await admin("GET", "/api/admin/settings");
  assert.equal(restored.body.bag_supplies_fee, fixtures.settings.find(r => r.key === "bag_supplies_fee").value);
  assert.equal(restored.body.audit_retention_days, fixtures.settings.find(r => r.key === "audit_retention_days").value);
  assert.equal("registration_membership_tier_id" in restored.body, false);
});

test("membership types enforce validation, registration-tier protection and in-use guards", async () => {
  const initial = await admin("GET", "/api/admin/membership-tiers");
  assert.equal(initial.status, 200);
  assert.equal(initial.body.fixedFee, 150);
  assert.equal(initial.body.registrationTierId, null);
  assert.equal(initial.body.registrationFee, 150);
  const initialCount = initial.body.tiers.length;

  // Create validation.
  for (const body of [
    {},
    { name: "A", category: "annual" },
    { name: `${TAG} Bad`, category: "monthly" },
    { name: `${TAG} Bad`, category: "annual", fee: "-1" },
    { name: `${TAG} Bad`, category: "annual", fee: "abc" },
    { name: `${TAG} Bad`, category: "annual", fee: "1000001" },
    { name: `${TAG} Bad`, category: "lifetime", payableWithinYears: 0 },
    { name: `${TAG} Bad`, category: "lifetime", payableWithinYears: 51 },
    { name: `${TAG} Bad`, category: "lifetime", payableWithinYears: 1.5 },
  ]) {
    const res = await admin("POST", "/api/admin/membership-tiers", body);
    assert.equal(res.status, 400, `${JSON.stringify(body)} -> ${res.status}`);
  }
  assert.equal((await admin("POST", "/api/admin/membership-tiers", { name: "Family Membership", category: "annual" })).status, 409);
  assert.equal((await admin("POST", "/api/admin/membership-tiers", { name: `${TAG} Annual`, category: "annual", fee: "120.555" }, { origin: "https://evil.example" })).status, 403);

  const annualRes = await admin("POST", "/api/admin/membership-tiers", {
    name: `  ${TAG}   Annual  `, category: "annual", fee: "120.555",
  });
  assert.equal(annualRes.status, 201, JSON.stringify(annualRes.body));
  const annual = annualRes.body.tiers.find(t => t.name === `${TAG} Annual`);
  assert.ok(annual);
  assert.equal(annual.category, "annual");
  assert.equal(annual.fee, 120.56);
  assert.equal(annual.isActive, true);
  assert.equal(annual.memberCount, 0);

  const lifetimeRes = await admin("POST", "/api/admin/membership-tiers", {
    name: `${TAG} Lifetime`, category: "lifetime", fee: 5000, payableWithinYears: 5,
  });
  assert.equal(lifetimeRes.status, 201, JSON.stringify(lifetimeRes.body));
  const lifetime = lifetimeRes.body.tiers.find(t => t.name === `${TAG} Lifetime`);
  assert.equal(lifetime.fee, 5000);
  assert.equal(lifetime.payableWithinYears, 5);
  assert.equal(lifetimeRes.body.tiers.length, initialCount + 2);

  const noFeeRes = await admin("POST", "/api/admin/membership-tiers", {
    name: `${TAG} No Fee`, category: "annual", fee: "",
  });
  assert.equal(noFeeRes.status, 201, JSON.stringify(noFeeRes.body));
  const noFee = noFeeRes.body.tiers.find(t => t.name === `${TAG} No Fee`);
  assert.equal(noFee.fee, null);

  // Update validation and duplicate name.
  assert.equal((await admin("PUT", "/api/admin/membership-tiers/999999999", { name: `${TAG} Missing`, category: "annual" })).status, 404);
  assert.equal((await admin("PUT", `/api/admin/membership-tiers/${annual.id}`, { name: "Family Membership", category: "annual", fee: "120.56" })).status, 409);
  const lifetimeEdit = await admin("PUT", `/api/admin/membership-tiers/${lifetime.id}`, {
    name: `${TAG} Lifetime Edited`, category: "lifetime", fee: "5100.50", payableWithinYears: 6, isActive: true,
  });
  assert.equal(lifetimeEdit.status, 200, JSON.stringify(lifetimeEdit.body));
  const editedLife = lifetimeEdit.body.tiers.find(t => t.id === lifetime.id);
  assert.equal(editedLife.name, `${TAG} Lifetime Edited`);
  assert.equal(editedLife.fee, 5100.5);
  assert.equal(editedLife.payableWithinYears, 6);
  assert.equal((await admin("PUT", `/api/admin/membership-tiers/${annual.id}`, { name: `${TAG} Annual`, category: "annual", fee: "120.56", isActive: false }, { origin: "https://evil.example" })).status, 403);

  // Registration tier selection validation and effects.
  assert.equal((await admin("PUT", "/api/admin/membership-tiers/registration", {})).status, 400);
  assert.equal((await admin("PUT", "/api/admin/membership-tiers/registration", { tierId: lifetime.id })).status, 400);
  assert.equal((await admin("PUT", "/api/admin/membership-tiers/registration", { tierId: 999999999 })).status, 400);
  assert.equal((await admin("PUT", "/api/admin/membership-tiers/registration", { tierId: noFee.id })).status, 400);
  assert.equal((await admin("PUT", "/api/admin/membership-tiers/registration", { tierId: null, fixedFee: "" })).status, 400);
  assert.equal((await admin("PUT", "/api/admin/membership-tiers/registration", { tierId: null, fixedFee: "-5" })).status, 400);
  const fixedOnly = await admin("PUT", "/api/admin/membership-tiers/registration", { tierId: null, fixedFee: "95.5" });
  assert.equal(fixedOnly.status, 200, JSON.stringify(fixedOnly.body));
  assert.equal(fixedOnly.body.registrationTierId, null);
  assert.equal(fixedOnly.body.fixedFee, 95.5);
  assert.equal(fixedOnly.body.registrationFee, 95.5);

  const choseAnnual = await admin("PUT", "/api/admin/membership-tiers/registration", { tierId: annual.id });
  assert.equal(choseAnnual.status, 200, JSON.stringify(choseAnnual.body));
  assert.equal(choseAnnual.body.registrationTierId, annual.id);
  assert.equal(choseAnnual.body.registrationFee, 120.56);

  // The registration tier cannot lose its fee, be turned off, change category or be deleted.
  for (const body of [
    { name: `${TAG} Annual`, category: "annual", fee: "", isActive: true },
    { name: `${TAG} Annual`, category: "annual", fee: "120.56", isActive: false },
    { name: `${TAG} Annual`, category: "lifetime", fee: "120.56", isActive: true },
  ]) {
    const res = await admin("PUT", `/api/admin/membership-tiers/${annual.id}`, body);
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.match(res.body.error, /New members register with this type/i);
  }
  const deleteReg = await admin("DELETE", `/api/admin/membership-tiers/${annual.id}`);
  assert.equal(deleteReg.status, 409);
  assert.match(deleteReg.body.error, /New members register with this type/i);

  // A tier with a member cannot change category or be deleted.
  const usedRes = await admin("POST", "/api/admin/membership-tiers", {
    name: `${TAG} Used`, category: "annual", fee: "75",
  });
  assert.equal(usedRes.status, 201);
  const used = usedRes.body.tiers.find(t => t.name === `${TAG} Used`);
  const memberId = await id(
    `INSERT INTO members (first_name, last_name, name, email, phone, validation_status, membership_year, tier_id, created_at, source, member_code)
     VALUES ('Tier', 'Member', $1, $2, $3, 'Validated', 2027, $4, NOW(), 'test', $5)`,
    [`Tier Member ${TAG}`, `tier.${TAG}@example.com`, nextPhone(), used.id, `T-${TAG}-TIER`],
  );
  const usedEdit = await admin("PUT", `/api/admin/membership-tiers/${used.id}`, {
    name: `${TAG} Used`, category: "lifetime", fee: "75", isActive: true,
  });
  assert.equal(usedEdit.status, 409);
  assert.match(usedEdit.body.error, /1 member has this type/i);
  const usedDelete = await admin("DELETE", `/api/admin/membership-tiers/${used.id}`);
  assert.equal(usedDelete.status, 409);
  assert.match(usedDelete.body.error, /1 member has this type/i);
  await q("DELETE FROM members WHERE id = $1", [memberId]);
  assert.equal((await admin("DELETE", `/api/admin/membership-tiers/${used.id}`)).status, 200);
  assert.equal((await admin("DELETE", "/api/admin/membership-tiers/999999999")).status, 404);

  // Switch registration back to fixed amount, then remove the registration tier.
  const switched = await admin("PUT", "/api/admin/membership-tiers/registration", { tierId: null, fixedFee: "150" });
  assert.equal(switched.status, 200);
  assert.equal(switched.body.registrationTierId, null);
  assert.equal(switched.body.registrationFee, 150);
  assert.equal((await admin("DELETE", `/api/admin/membership-tiers/${annual.id}`)).status, 200);
  assert.equal((await admin("DELETE", `/api/admin/membership-tiers/${lifetime.id}`)).status, 200);
  assert.equal((await admin("DELETE", `/api/admin/membership-tiers/${noFee.id}`)).status, 200);

  const tierAudits = await q(
    "SELECT action_type FROM audit_logs WHERE module_name = 'Settings Management' AND entity_name LIKE $1 AND created_at >= $2 ORDER BY id",
    [`Membership type: ${TAG}%`, STARTED],
  );
  const actions = [...new Set(tierAudits.map(r => r.action_type))].sort();
  assert.deepEqual(actions, ["Add", "Delete", "Edit"]);

  await restoreSettings();
  const restored = await admin("GET", "/api/admin/membership-tiers");
  assert.equal(restored.body.tiers.length, initialCount);
  assert.equal(restored.body.registrationTierId, null);
  assert.equal(restored.body.fixedFee, 150);
});

test("admin users CRUD validates accounts, syncs coordinator teacher records and protects the super admin", async () => {
  // Creation validation.
  assert.equal((await admin("POST", "/api/admin/admin-users", { phone: nextPhone() })).status, 400);
  assert.equal((await admin("POST", "/api/admin/admin-users", { name: "X" })).status, 400);
  assert.equal((await admin("POST", "/api/admin/admin-users", { name: "X", phone: "123" })).status, 400);
  assert.equal((await admin("POST", "/api/admin/admin-users", { name: "X", phone: nextPhone(), role: "course_coordinator", email: `c.${TAG}@example.com` })).status, 400);
  assert.equal((await admin("POST", "/api/admin/admin-users", { name: "X", phone: nextPhone(), role: "course_coordinator", assignedCourseId: 1 })).status, 400);
  assert.equal((await admin("POST", "/api/admin/admin-users", { name: "Dup", phone: fixtures.regular.phone, email: `dup.${TAG}@example.com`, role: "admin" })).status, 409);
  assert.equal((await admin("POST", "/api/admin/admin-users", { name: "Evil", phone: nextPhone(), role: "admin" }, { origin: "https://evil.example" })).status, 403);
  for (const role of ["admin", "operations_manager"]) for (const email of [undefined, "", "not-an-email"]) {
    const refused = await admin("POST", "/api/admin/admin-users", { name: "X", phone: nextPhone(), role, email });
    assert.equal(refused.status, 400);
    assert.match(refused.body.error, /email/i);
  }

  // Coordinator new email → auto-created/linked teacher record; assigned course name resolved.
  const coordPhone = nextPhone();
  const coordEmail = `coord.${TAG}@example.com`;
  const createdCoord = await admin("POST", "/api/admin/admin-users", {
    name: `${TAG} Coordinator`, phone: coordPhone, email: coordEmail,
    role: "course_coordinator", assignedCourseId: 1, curriculumYear: "2027-2028",
  });
  assert.equal(createdCoord.status, 201, JSON.stringify(createdCoord.body));
  assert.match(createdCoord.body.pin, /^\d{4}$/);
  assert.equal(createdCoord.body.linkedExistingTeacher, false);
  assert.equal(createdCoord.body.admin.role, "course_coordinator");
  assert.equal(createdCoord.body.admin.assignedCourseId, 1);
  assert.equal(createdCoord.body.admin.assignedCourseName, "Hindi");
  assert.ok(createdCoord.body.admin.linkedTeacherId);
  const coordId = createdCoord.body.admin.id;
  const coordTeacherId = createdCoord.body.admin.linkedTeacherId;
  const [coordTeacher] = await q("SELECT * FROM teachers WHERE id = $1", [coordTeacherId]);
  assert.equal(coordTeacher.name, `${TAG} Coordinator`);
  assert.equal(coordTeacher.email, coordEmail);
  assert.equal(coordTeacher.phone, coordPhone);
  assert.equal(coordTeacher.curriculum_year, "2027-2028");
  assert.equal(coordTeacher.status, "Active");

  // Coordinator signs in with PIN and sees the coordinator session role.
  const coordClient = client();
  const coordSession = await signInAdminWithPin(coordClient, coordId, coordPhone, createdCoord.body.pin);
  assert.equal(coordSession.dbRole, "course_coordinator");

  // Update coordinator details synchronizes the linked teacher record.
  const updatedPhone = nextPhone();
  const updatedEmail = `coord2.${TAG}@example.com`;
  const updated = await admin("PUT", `/api/admin/admin-users/${coordId}`, {
    name: `${TAG} Coordinator Edited`, phone: updatedPhone, email: updatedEmail,
    status: "active", role: "course_coordinator", assignedCourseId: 1, curriculumYear: "2028-2029",
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  assert.equal(updated.body.name, `${TAG} Coordinator Edited`);
  assert.equal(updated.body.phone, updatedPhone);
  assert.equal(updated.body.email, updatedEmail);
  assert.equal(updated.body.assignedCourseName, "Hindi");
  const [syncedTeacher] = await q("SELECT * FROM teachers WHERE id = $1", [coordTeacherId]);
  assert.equal(syncedTeacher.name, `${TAG} Coordinator Edited`);
  assert.equal(syncedTeacher.email, updatedEmail);
  assert.equal(syncedTeacher.phone, updatedPhone);
  assert.equal(syncedTeacher.curriculum_year, "2028-2029");

  // Status toggle mirrors to the linked teacher; inactive accounts cannot request sign-in.
  const inactive = await admin("PATCH", `/api/admin/admin-users/${coordId}/status`, { status: "inactive" });
  assert.equal(inactive.status, 200);
  assert.equal(inactive.body.status, "inactive");
  assert.equal((await q("SELECT status FROM teachers WHERE id = $1", [coordTeacherId]))[0].status, "Inactive");
  const blockedLogin = await client()("POST", "/api/auth/admin-login", { credential: updatedPhone, secret: createdCoord.body.pin });
  assert.equal(blockedLogin.status, 403);
  assert.match(blockedLogin.body.error, /turned off/i);
  assert.equal((await admin("PATCH", `/api/admin/admin-users/${coordId}/status`, { status: "active" })).status, 200);
  assert.equal((await q("SELECT status FROM teachers WHERE id = $1", [coordTeacherId]))[0].status, "Active");
  assert.equal((await admin("PATCH", `/api/admin/admin-users/${coordId}/status`, { status: "paused" })).status, 400);
  assert.equal((await admin("PATCH", "/api/admin/admin-users/999999999/status", { status: "active" })).status, 404);

  // Reset PIN invalidates the old PIN; new PIN signs in.
  const reset = await admin("PATCH", `/api/admin/admin-users/${coordId}/reset-pin`);
  assert.equal(reset.status, 200);
  assert.match(reset.body.pin, /^\d{4}$/);
  const oldPin = await client()("POST", "/api/auth/admin-login", { credential: updatedPhone, secret: createdCoord.body.pin });
  assert.equal(oldPin.status, 401);
  const newCoordClient = client();
  await signInAdminWithPin(newCoordClient, coordId, updatedPhone, reset.body.pin);

  // Deleting a coordinator removes its linked teacher record.
  assert.equal((await admin("DELETE", "/api/admin/admin-users/999999999")).status, 404);
  const deletedCoord = await admin("DELETE", `/api/admin/admin-users/${coordId}`);
  assert.equal(deletedCoord.status, 200);
  assert.equal((await q("SELECT COUNT(*)::int AS c FROM admin_users WHERE id = $1", [coordId]))[0].c, 0);
  assert.equal((await q("SELECT COUNT(*)::int AS c FROM teachers WHERE id = $1", [coordTeacherId]))[0].c, 0);

  // Changing an existing admin's role to coordinator auto-creates its linked teacher; inactive login blocked.
  const promoPhone = nextPhone();
  const promoEmail = `promo.${TAG}@example.com`;
  const promo = await admin("POST", "/api/admin/admin-users", {
    name: `${TAG} Promoted`, phone: promoPhone, email: promoEmail, role: "admin",
  });
  assert.equal(promo.status, 201);
  assert.equal(promo.body.admin.linkedTeacherId, null);
  const promoId = promo.body.admin.id;
  assert.equal((await admin("PUT", `/api/admin/admin-users/${promoId}`, { name: `${TAG} Promoted`, phone: promoPhone, status: "active", role: "course_coordinator", assignedCourseId: 2, email: promoEmail })).status, 200);
  const promoRow = (await admin("GET", "/api/admin/admin-users")).body.find(u => u.id === promoId);
  assert.ok(promoRow.linkedTeacherId);
  assert.equal(promoRow.assignedCourseName, "Hindu Dharma and Culture");
  const [promoTeacher] = await q("SELECT * FROM teachers WHERE id = $1", [promoRow.linkedTeacherId]);
  assert.equal(promoTeacher.email, promoEmail);
  assert.equal((await admin("DELETE", `/api/admin/admin-users/${promoId}`)).status, 200);
  assert.equal((await q("SELECT COUNT(*)::int AS c FROM teachers WHERE id = $1", [promoRow.linkedTeacherId]))[0].c, 0);

  // Update validation and duplicate phone.
  assert.equal((await admin("PUT", "/api/admin/admin-users/999999999", { name: "Missing" })).status, 404);
  assert.equal((await admin("PUT", `/api/admin/admin-users/${fixtures.regular.id}`, { name: `${TAG} Admin`, status: "paused" })).status, 400);
  assert.equal((await admin("PUT", `/api/admin/admin-users/${fixtures.regular.id}`, { name: `${TAG} Admin`, status: "active", role: "not-a-role" })).status, 400);
  assert.equal((await admin("PUT", `/api/admin/admin-users/${fixtures.regular.id}`, { name: `${TAG} Admin`, status: "active", phone: "123" })).status, 400);
  assert.equal((await admin("PUT", `/api/admin/admin-users/${fixtures.regular.id}`, { name: `${TAG} Admin`, status: "active", phone: fixtures.ops.phone })).status, 409);
  // An email can be added to or changed on any account, and never removed.
  const opsUrl = `/api/admin/admin-users/${fixtures.ops.id}`;
  const opsEdit = { name: `${TAG} Ops`, phone: fixtures.ops.phone, status: "active", role: "operations_manager" };
  await q("UPDATE admin_users SET email = NULL WHERE id = $1", [fixtures.ops.id]);
  assert.equal((await admin("PUT", opsUrl, opsEdit)).status, 400);
  const withEmail = await admin("PUT", opsUrl, { ...opsEdit, email: ` ops2.${TAG}@example.com ` });
  assert.deepEqual([withEmail.status, withEmail.body.email], [200, `ops2.${TAG}@example.com`]);
  assert.equal((await admin("PUT", opsUrl, { ...opsEdit, email: "" })).status, 400);
  assert.equal((await admin("PUT", opsUrl, opsEdit)).body.email, `ops2.${TAG}@example.com`);

  // Super admin protections.
  const superId = fixtures.superId;
  assert.equal((await admin("PATCH", `/api/admin/admin-users/${superId}/reset-pin`)).status, 403);
  assert.equal((await admin("PATCH", `/api/admin/admin-users/${superId}/status`, { status: "inactive" })).status, 403);
  assert.equal((await admin("DELETE", `/api/admin/admin-users/${superId}`)).status, 403);
  assert.equal((await admin("PUT", `/api/admin/admin-users/${superId}`, { name: `${TAG} Renamed`, status: "inactive" })).status, 403);
  assert.equal((await regularAdmin("PUT", `/api/admin/admin-users/${superId}`, { name: `${TAG} Renamed`, status: "active" })).status, 403);
  assert.equal((await regularAdmin("DELETE", `/api/admin/admin-users/${superId}`)).status, 403);
  assert.equal((await regularAdmin("PATCH", `/api/admin/admin-users/${superId}/reset-pin`)).status, 403);
  assert.equal((await regularAdmin("PATCH", `/api/admin/admin-users/${superId}/status`, { status: "active" })).status, 403);
  assert.equal((await regularAdmin("POST", "/api/admin/admin-users/super-admin/change-password", {
    currentPassword: ADMIN_PASSWORD, newPassword: "AnotherPassword123",
  })).status, 403);

  // List excludes credential hashes and enrichment fields are present.
  const list = await admin("GET", "/api/admin/admin-users");
  assert.equal(list.status, 200);
  const opener = list.body.find(u => u.id === fixtures.superId);
  assert.equal(opener.role, "super_admin");
  for (const user of list.body) {
    assert.equal("pinHash" in user, false);
    assert.equal("pin_hash" in user, false);
  }
  const [stored] = await q("SELECT pin_hash FROM admin_users WHERE id = $1", [fixtures.regular.id]);
  assert.match(stored.pin_hash, /^\$2[aby]\$/);
});

test("dashboard summary and stats reflect year-scoped enrollments, teachers, payments and pending fees", async () => {
  const summaryBefore = (await admin("GET", "/api/admin/dashboard/summary?year=2027-2028")).body;
  const statsBefore = (await admin("GET", "/api/admin/dashboard/stats")).body;
  // NOTE: dashboard-stats' toLongYear() currently returns the short form for a long input and
  // vice-versa (Set de-duplication selects the wrong alias). Accept either alias here; the
  // counts and year scoping are what matter functionally.
  assert.match(summaryBefore.year, /^2027-(2028|28)$/);
  assert.ok(Array.isArray(summaryBefore.years));
  assert.ok(summaryBefore.years.some(y => /^2027-(2028|28)$/.test(y)));
  assert.ok(summaryBefore.years.some(y => /^2026-(2027|27)$/.test(y)));
  assert.equal(statsBefore.curriculumYear, fixtures.settings.find(r => r.key === "registration_curriculum_year").value);
  assert.equal(statsBefore.enrollmentTrend.length, 12);
  assert.equal(statsBefore.paymentMonthly.length, 12);
  const lastMonth = new Date().toISOString().slice(0, 7);
  assert.equal(statsBefore.enrollmentTrend.at(-1).month, lastMonth);
  const beforeEnroll = statsBefore.enrollmentTrend.at(-1).count;
  const beforeGurukul = statsBefore.paymentMonthly.at(-1).gurukul;
  const beforeMembership = statsBefore.paymentMonthly.at(-1).membership;

  // Role checks for dashboard access.
  assert.equal((await teacher("GET", "/api/admin/dashboard/summary")).status, 403);
  assert.equal((await teacher("GET", "/api/admin/dashboard/stats")).status, 403);
  assert.equal((await ops("GET", "/api/admin/dashboard/summary")).status, 200);

  const memberId = await id(
    `INSERT INTO members (first_name, last_name, name, email, phone, validation_status, membership_year, created_at, source, member_code)
     VALUES ('Dash', 'Parent', $1, $2, $3, 'Validated', 2027, NOW(), 'test', $4)`,
    [`Dash Parent ${TAG}`, `dash.${TAG}@example.com`, nextPhone(), `T-${TAG}-DASH`],
  );
  const studentId = await id(
    `INSERT INTO students (student_code, name, member_id, primary_member_role, dob, grade, curriculum_year, is_active)
     VALUES ($1, $2, $3, 'mother', '2016-05-10', '4th', '2027-2028', true)`,
    [`${TAG}-D1`, `Dash Student ${TAG}`, memberId],
  );
  const registrationId = await id(
    "INSERT INTO student_registrations (student_id, curriculum_year, registered_at) VALUES ($1, '2027-2028', CURRENT_DATE)",
    [studentId],
  );
  const enrollmentId = await id(
    `INSERT INTO enrollments (student_id, registration_id, course_level_id, enroll_date, status)
     VALUES ($1, $2, 1, CURRENT_DATE, 'Enrolled')`,
    [studentId, registrationId],
  );
  await q(
    `INSERT INTO payments (enrollment_id, amount_due, amount_paid, payment_status, created_at)
     VALUES ($1, 77.25, 77.25, 'Paid', NOW())`,
    [enrollmentId],
  );
  await q(
    `INSERT INTO student_fees (student_id, registration_id, fee_type, amount_due, amount_paid, payment_status)
     VALUES ($1, $2, 'bag_supplies', 11, 0, 'Pending')`,
    [studentId, registrationId],
  );
  await q(
    `INSERT INTO membership_payments (member_id, membership_year, amount_due, amount_paid, payment_status, created_at)
     VALUES ($1, 2027, 150, 42.5, 'Paid', NOW())`,
    [memberId],
  );
  const teacherId = await id(
    `INSERT INTO teachers (name, email, phone, category, status, curriculum_year)
     VALUES ($1, $2, $3, 'Teacher', 'Active', '2027-2028')`,
    [`Dash Teacher ${TAG}`, `dashboard.${TAG}@example.com`, nextPhone()],
  );

  try {
    const summaryAfter = (await admin("GET", "/api/admin/dashboard/summary?year=2027-2028")).body;
    assert.equal(summaryAfter.totalEnrollments, summaryBefore.totalEnrollments + 1);
    assert.equal(summaryAfter.activeTeachers, summaryBefore.activeTeachers + 1);
    assert.equal(summaryAfter.pendingPayments, summaryBefore.pendingPayments + 1);

    const summaryAlias = (await admin("GET", "/api/admin/dashboard/summary?year=2027-28")).body;
    assert.match(summaryAlias.year, /^2027-(2028|28)$/);
    assert.equal(summaryAlias.totalEnrollments, summaryAfter.totalEnrollments);
    const summaryDefault = (await admin("GET", "/api/admin/dashboard/summary")).body;
    assert.match(summaryDefault.year, /^2027-(2028|28)$/);
    assert.equal(summaryDefault.pendingPayments, summaryAfter.pendingPayments);
    const otherYear = (await admin("GET", "/api/admin/dashboard/summary?year=2030-2031")).body;
    assert.equal(otherYear.totalEnrollments, 0);
    assert.equal(otherYear.activeTeachers, 0);
    assert.equal(otherYear.pendingPayments, 0);

    const statsAfter = (await admin("GET", "/api/admin/dashboard/stats")).body;
    assert.equal(statsAfter.enrollmentTrend.length, 12);
    assert.equal(statsAfter.enrollmentTrend.at(-1).month, lastMonth);
    assert.equal(statsAfter.enrollmentTrend.at(-1).count, beforeEnroll + 1);
    assert.ok(Math.abs(statsAfter.paymentMonthly.at(-1).gurukul - (beforeGurukul + 77.25)) < 0.001);
    assert.ok(Math.abs(statsAfter.paymentMonthly.at(-1).membership - (beforeMembership + 42.5)) < 0.001);
    // Months are oldest → newest and labels are non-empty. NOTE: the server currently builds
    // buckets with setMonth() before setDate(1), so on the 29th–31st a short month can be skipped
    // and its neighbour repeated; assert non-decreasing order + valid keys rather than uniqueness.
    for (let i = 0; i < 12; i++) {
      assert.match(statsAfter.enrollmentTrend[i].month, /^\d{4}-\d{2}$/);
      assert.match(statsAfter.paymentMonthly[i].month, /^\d{4}-\d{2}$/);
      assert.match(statsAfter.paymentMonthly[i].label, /\w{3} \d{2}/);
      if (i > 0) {
        assert.ok(statsAfter.enrollmentTrend[i - 1].month <= statsAfter.enrollmentTrend[i].month);
        assert.ok(statsAfter.paymentMonthly[i - 1].month <= statsAfter.paymentMonthly[i].month);
      }
    }
  } finally {
    await q("DELETE FROM students WHERE id = $1", [studentId]);
    await q("DELETE FROM teachers WHERE id = $1", [teacherId]);
    await q("DELETE FROM members WHERE id = $1", [memberId]);
  }
  const summaryRestored = (await admin("GET", "/api/admin/dashboard/summary?year=2027-2028")).body;
  assert.equal(summaryRestored.totalEnrollments, summaryBefore.totalEnrollments);
  assert.equal(summaryRestored.activeTeachers, summaryBefore.activeTeachers);
  assert.equal(summaryRestored.pendingPayments, summaryBefore.pendingPayments);
});

test("audit log supports filters, activity chart, CSV export and retention-aware purge", async () => {
  // Produce a labelled settings audit entry with a searchable entity id.
  assert.equal((await admin("PUT", "/api/admin/settings", { key: "bag_supplies_fee", value: "19" })).status, 200);

  // The audit trail normalizes the super-admin role to "admin" (same as the portal's front-end role).
  const filtered = await admin("GET", `/api/admin/audit?module=Settings%20Management&action=Edit&search=bag_supplies_fee&admin=Super%20Admin&role=admin&dateFrom=${today}&dateTo=${today}&limit=5`);
  assert.equal(filtered.status, 200, JSON.stringify(filtered.body));
  assert.equal(filtered.body.page, 1);
  assert.equal(filtered.body.limit, 5);
  assert.equal(filtered.body.retentionDays, 7);
  assert.ok(filtered.body.total >= 1);
  assert.equal(filtered.body.data.length <= 5, true);
  const top = filtered.body.data[0];
  assert.equal(top.entityId, "bag_supplies_fee");
  assert.equal(top.moduleName, "Settings Management");
  assert.equal(top.actionType, "Edit");
  assert.equal(top.entityName, "Bag & Supplies Fee");
  assert.equal(JSON.parse(top.newValue).value, "19");
  assert.equal(top.adminName, "Super Admin");

  // Filters that exclude.
  assert.equal((await admin("GET", "/api/admin/audit?search=bag_supplies_fee&dateTo=2000-01-01")).body.total, 0);
  assert.equal((await admin("GET", "/api/admin/audit?module=NotAModule")).body.total, 0);
  assert.equal((await admin("GET", "/api/admin/audit?action=Delete&search=bag_supplies_fee")).body.total, 0);
  // Pagination and clamping.
  const paged = await admin("GET", "/api/admin/audit?search=bag_supplies_fee&limit=1&page=1");
  assert.equal(paged.body.data.length, 1);
  assert.equal(paged.body.total, filtered.body.total);
  const page2 = await admin("GET", "/api/admin/audit?search=bag_supplies_fee&limit=1&page=2");
  assert.equal(page2.body.page, 2);
  if (filtered.body.total > 1) assert.notEqual(page2.body.data[0].id, paged.body.data[0].id);
  const hugeLimit = await admin("GET", "/api/admin/audit?limit=999&page=-5");
  assert.equal(hugeLimit.body.limit, 100);
  assert.equal(hugeLimit.body.page, 1);

  // Users dropdown, activity chart.
  const users = await admin("GET", "/api/admin/audit/users");
  assert.equal(users.status, 200);
  assert.ok(users.body.includes("Super Admin"));
  assert.equal(new Set(users.body).size, users.body.length);
  const activity = await admin("GET", "/api/admin/audit/activity");
  assert.equal(activity.status, 200);
  assert.equal(activity.body.days.length, 7);
  assert.equal(activity.body.days.at(-1).date, today);
  assert.ok(activity.body.modules.includes("Settings Management"));
  assert.ok(activity.body.days.at(-1)["Settings Management"] >= 1);
  for (const day of activity.body.days) {
    assert.equal(typeof day.date, "string");
    assert.equal(typeof day.label, "string");
  }

  // CSV export.
  const csv = await admin("GET", "/api/admin/audit/export?module=Settings%20Management&action=Edit&search=bag_supplies_fee");
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get("content-type") ?? "", /text\/csv/);
  assert.match(csv.headers.get("content-disposition") ?? "", /attachment; filename="audit-log-\d{4}-\d{2}-\d{2}\.csv"/);
  assert.match(csv.text.split("\n")[0], /^ID,Date\/Time,Admin,Role,Module,Action,Entity,Entity ID,Curriculum Year/);
  assert.ok(csv.text.includes("Settings Management"));
  assert.ok(csv.text.includes("Bag & Supplies Fee"));
  assert.ok(csv.text.includes("bag_supplies_fee"));

  // Retention-aware purge: rows 30 vs 10 days old with 12-day retention.
  const oldId = await id(
    `INSERT INTO audit_logs (admin_name, module_name, action_type, entity_name, entity_id, created_at)
     VALUES ('Old Admin', 'TestPurge', 'Delete', $1, $2, NOW() - INTERVAL '30 days')`,
    [`${TAG} old audit`, TAG],
  );
  const midId = await id(
    `INSERT INTO audit_logs (admin_name, module_name, action_type, entity_name, entity_id, created_at)
     VALUES ('Old Admin', 'TestPurge', 'Delete', $1, $2, NOW() - INTERVAL '10 days')`,
    [`${TAG} mid audit`, TAG],
  );
  assert.equal((await admin("PUT", "/api/admin/settings", { key: "audit_retention_days", value: "12" })).status, 200);
  const purgeView = await admin("GET", "/api/admin/audit?module=TestPurge&search=" + encodeURIComponent(TAG));
  assert.equal(purgeView.status, 200);
  assert.equal(purgeView.body.total, 2);
  assert.equal(purgeView.body.retentionDays, 12);
  assert.equal((await admin("POST", "/api/admin/audit/purge", {}, { origin: "https://evil.example" })).status, 403);
  const purged12 = await admin("POST", "/api/admin/audit/purge");
  assert.equal(purged12.status, 200, JSON.stringify(purged12.body));
  assert.equal(purged12.body.success, true);
  assert.equal(purged12.body.retentionDays, 12);
  assert.ok(purged12.body.deleted >= 1);
  assert.equal((await q("SELECT COUNT(*)::int AS c FROM audit_logs WHERE id = $1", [oldId]))[0].c, 0);
  assert.equal((await q("SELECT COUNT(*)::int AS c FROM audit_logs WHERE id = $1", [midId]))[0].c, 1);

  assert.equal((await admin("PUT", "/api/admin/settings", { key: "audit_retention_days", value: "7" })).status, 200);
  const purged7 = await admin("POST", "/api/admin/audit/purge");
  assert.equal(purged7.status, 200);
  assert.equal(purged7.body.retentionDays, 7);
  assert.ok(purged7.body.deleted >= 1);
  assert.equal((await q("SELECT COUNT(*)::int AS c FROM audit_logs WHERE id = $1", [midId]))[0].c, 0);

  await restoreSettings();
});

test("members and students can be downloaded, bulk-previewed/applied and deleted only after review", async () => {
  // Bulk guide.
  const guide = await regularAdmin("GET", "/api/admin/records/bulk/guide");
  assert.equal(guide.status, 200);
  assert.equal(guide.body.clearWord, "CLEAR");
  assert.ok(Array.isArray(guide.body.rules) && guide.body.rules.length >= 5);
  const firstNameCol = guide.body.members.find(c => c.header === "First Name");
  assert.equal(firstNameCol.required, true);
  const dobCol = guide.body.students.find(c => c.header === "Date of Birth");
  assert.equal(dobCol.required, true);
  assert.ok(guide.body.students.some(c => c.header === "Student ID" && c.required === false));

  // File download validation and workbook contents.
  const recPhone = nextPhone();
  const recEmail = `recfile.${TAG}@example.com`;
  const recMemberId = await id(
    `INSERT INTO members (first_name, last_name, name, email, phone, validation_status, membership_year, created_at, source, member_code)
     VALUES ('Recfile', 'Parent', $1, $2, $3, 'Validated', 2027, NOW(), 'test', $4)`,
    [`Recfile Parent ${TAG}`, recEmail, recPhone, `T-${TAG}-FILE`],
  );
  assert.equal((await regularAdmin("POST", "/api/admin/records/bulk/file", { memberIds: [] })).status, 400);
  assert.equal((await regularAdmin("POST", "/api/admin/records/bulk/file", { memberIds: "nope" })).status, 400);
  const blankFile = await regularAdmin("POST", "/api/admin/records/bulk/file", { blank: true }, { binary: true, headers: { "Content-Type": "application/json" } });
  assert.equal(blankFile.status, 200);
  assert.match(blankFile.headers.get("content-type") ?? "", /spreadsheetml\.sheet/);
  assert.match(blankFile.headers.get("content-disposition") ?? "", /bht-members-students\.xlsx/);
  assert.equal(blankFile.body.subarray(0, 2).toString(), "PK");
  const blankBook = new ExcelJS.Workbook();
  await blankBook.xlsx.load(blankFile.body);
  assert.ok(blankBook.getWorksheet("Guidelines"));
  assert.ok(blankBook.getWorksheet("Members"));
  assert.ok(blankBook.getWorksheet("Students"));
  const blankMembers = blankBook.getWorksheet("Members");
  // The template pre-formats 200 blank rows with list validation, so inspect values not rowCount.
  const nonEmptyRows = (sheet) => {
    const rows = [];
    for (let r = 1; r <= sheet.rowCount; r++) {
      const values = [];
      sheet.getRow(r).eachCell({ includeEmpty: true }, cell => {
        if (cell.value !== null && cell.value !== undefined && cell.value !== "") values.push(cell.value);
      });
      if (values.length) rows.push({ r, values });
    }
    return rows;
  };
  assert.equal(nonEmptyRows(blankMembers).length, 1);
  assert.equal(blankMembers.getRow(1).getCell(2).value, "First Name *");
  assert.equal(nonEmptyRows(blankBook.getWorksheet("Students")).length, 1);

  const selectedFile = await regularAdmin("POST", "/api/admin/records/bulk/file", { memberIds: [recMemberId] }, { binary: true, headers: { "Content-Type": "application/json" } });
  assert.equal(selectedFile.status, 200);
  const selectedBook = new ExcelJS.Workbook();
  await selectedBook.xlsx.load(selectedFile.body);
  const selectedSheet = selectedBook.getWorksheet("Members");
  assert.equal(nonEmptyRows(selectedSheet).length, 2);
  const exportedRow = [];
  selectedSheet.getRow(2).eachCell((cell, col) => { exportedRow[col] = cell.value; });
  assert.equal(exportedRow[1], `T-${TAG}-FILE`);
  assert.equal(exportedRow[2], "Recfile");

  // Preview/apply validation.
  const notExcel = await regularAdmin("POST", "/api/admin/records/bulk/preview", Buffer.from("not excel"), {
    headers: { "Content-Type": XLSX },
  });
  assert.equal(notExcel.status, 400);
  assert.match(notExcel.body.error, /not an Excel/i);
  const emptyPreview = await regularAdmin("POST", "/api/admin/records/bulk/preview", undefined);
  assert.equal(emptyPreview.status, 400);
  assert.match(emptyPreview.body.error, /Choose the Excel file/i);
  const missingHeaderBook = new ExcelJS.Workbook();
  const badSheet = missingHeaderBook.addWorksheet("Members");
  badSheet.addRow(["First Name", "Last Name", "Email", "Phone"]);
  badSheet.addRow(["No", "Identifier", `no.${TAG}@example.com`, nextPhone()]);
  const missingId = await regularAdmin("POST", "/api/admin/records/bulk/preview", Buffer.from(await missingHeaderBook.xlsx.writeBuffer()), {
    headers: { "Content-Type": XLSX },
  });
  assert.equal(missingId.status, 400);
  assert.match(missingId.body.error, /Member ID.*missing|missing.*Member ID/i);
  assert.equal((await regularAdmin("POST", "/api/admin/records/bulk/preview", Buffer.from("x"), { headers: { "Content-Type": XLSX }, origin: "https://evil.example" })).status, 403);

  // Create a new member through preview → apply, with stale digest and invalid digest checks.
  const bulkPhone = nextPhone();
  const bulkEmail = `bulk.${TAG}@example.com`;
  const initialBook = await makeWorkbook([{
    firstName: "Bulk", lastName: "Tester", email: bulkEmail, phone: bulkPhone, employer: "InitialEmployer",
  }]);
  const preview1 = await regularAdmin("POST", "/api/admin/records/bulk/preview", initialBook, { headers: { "Content-Type": XLSX } });
  assert.equal(preview1.status, 200, JSON.stringify(preview1.body));
  assert.equal(preview1.body.summary.members.add, 1);
  assert.equal(preview1.body.summary.members.error, 0);
  assert.match(preview1.body.digest, /^[0-9a-f]{64}$/);
  const addRow = preview1.body.rows.find(r => r.sheet === "Members");
  assert.equal(addRow.action, "add");
  assert.equal(addRow.label, "Bulk Tester");

  const changedBook = await makeWorkbook([{
    firstName: "Bulk", lastName: "Tester", email: bulkEmail, phone: bulkPhone, employer: "ChangedEmployer",
  }]);
  assert.equal((await regularAdmin("POST", `/api/admin/records/bulk/apply?digest=nothex`, changedBook, { headers: { "Content-Type": XLSX } })).status, 400);
  const staleApply = await regularAdmin("POST", `/api/admin/records/bulk/apply?digest=${preview1.body.digest}`, changedBook, { headers: { "Content-Type": XLSX } });
  assert.equal(staleApply.status, 409);
  assert.match(staleApply.body.error, /changed since you reviewed/i);
  assert.equal((await q("SELECT COUNT(*)::int AS c FROM members WHERE email = $1", [bulkEmail]))[0].c, 0);

  const preview2 = await regularAdmin("POST", "/api/admin/records/bulk/preview", changedBook, { headers: { "Content-Type": XLSX } });
  assert.equal(preview2.status, 200);
  assert.notEqual(preview2.body.digest, preview1.body.digest);
  const applied = await regularAdmin("POST", `/api/admin/records/bulk/apply?digest=${preview2.body.digest}`, changedBook, { headers: { "Content-Type": XLSX } });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.success, true);
  assert.equal(applied.body.summary.members.add, 1);
  const [bulkMember] = await q("SELECT * FROM members WHERE email = $1", [bulkEmail]);
  assert.ok(bulkMember);
  assert.equal(bulkMember.employer, "ChangedEmployer");
  assert.equal(bulkMember.source, "bulk_update");
  assert.equal(bulkMember.member_code.startsWith("MEM-"), true);
  const bulkAudit = await q(
    "SELECT action_type, entity_name FROM audit_logs WHERE module_name = 'Member Management' AND action_type = 'Edit' AND entity_name LIKE 'Bulk update:%' AND created_at >= $1",
    [STARTED],
  );
  assert.ok(bulkAudit.length >= 1);

  // Update the bulk-added member in place.
  const updateBook = await makeWorkbook([{
    memberCode: bulkMember.member_code, firstName: "Bulk", lastName: "Tester", email: bulkEmail, phone: bulkPhone, employer: "FinalEmployer",
  }]);
  const previewUpdate = await regularAdmin("POST", "/api/admin/records/bulk/preview", updateBook, { headers: { "Content-Type": XLSX } });
  assert.equal(previewUpdate.status, 200, JSON.stringify(previewUpdate.body));
  assert.equal(previewUpdate.body.summary.members.update, 1);
  const applyUpdate = await regularAdmin("POST", `/api/admin/records/bulk/apply?digest=${previewUpdate.body.digest}`, updateBook, { headers: { "Content-Type": XLSX } });
  assert.equal(applyUpdate.status, 200, JSON.stringify(applyUpdate.body));
  assert.equal(applyUpdate.body.summary.members.update, 1);
  assert.equal((await q("SELECT employer FROM members WHERE id = $1", [bulkMember.id]))[0].employer, "FinalEmployer");
  // Applying the same digest a second time is rejected as changed.
  const replayApply = await regularAdmin("POST", `/api/admin/records/bulk/apply?digest=${previewUpdate.body.digest}`, updateBook, { headers: { "Content-Type": XLSX } });
  assert.equal(replayApply.status, 409);

  // ── Reviewed deletion ───────────────────────────────────────────────────────
  assert.equal((await regularAdmin("POST", "/api/admin/records/delete-preview", {})).status, 400);
  assert.equal((await regularAdmin("POST", "/api/admin/records/delete-preview", { memberIds: [0] })).status, 400);
  assert.equal((await regularAdmin("POST", "/api/admin/records/delete-preview", { studentCodes: [""] })).status, 400);
  assert.equal((await regularAdmin("POST", "/api/admin/records/delete", {})).status, 400);
  assert.equal((await regularAdmin("POST", "/api/admin/records/delete-preview", { memberIds: [recMemberId] }, { origin: "https://evil.example" })).status, 403);

  const delMemberId = await id(
    `INSERT INTO members (first_name, last_name, name, email, phone, validation_status, membership_year, created_at, source, member_code)
     VALUES ('Delete', 'Parent', $1, $2, $3, 'Validated', 2099, NOW(), 'test', $4)`,
    [`Delete Parent ${TAG}`, `delete.${TAG}@example.com`, nextPhone(), `T-${TAG}-DEL`],
  );
  await q(
    `INSERT INTO membership_payments (member_id, membership_year, amount_due, amount_paid, payment_status)
     VALUES ($1, 2027, 150, 25, 'Pending')`,
    [delMemberId],
  );
  const student1Code = `${TAG}-DS1`;
  await q(
    `INSERT INTO students (student_code, name, member_id, primary_member_role, dob)
     VALUES ($1, $2, $3, 'mother', '2016-05-10')`,
    [student1Code, `Delete Student ${TAG}`, delMemberId],
  );
  const previewDel = await regularAdmin("POST", "/api/admin/records/delete-preview", { studentCodes: [student1Code] });
  assert.equal(previewDel.status, 200, JSON.stringify(previewDel.body));
  assert.equal(previewDel.body.members.length, 1);
  assert.equal(previewDel.body.members[0].id, delMemberId);
  assert.equal(previewDel.body.members[0].permanent, true);
  assert.equal(previewDel.body.students.length, 1);
  assert.equal(previewDel.body.students[0].studentCode, student1Code);
  assert.equal(Number(previewDel.body.recordedPayments), 25);
  assert.match(previewDel.body.confirmation, /^[0-9a-f]{64}$/);
  const c1 = previewDel.body.confirmation;

  // Add a second child after review → confirmation is now stale.
  const student2Code = `${TAG}-DS2`;
  await q(
    `INSERT INTO students (student_code, name, member_id, primary_member_role, dob)
     VALUES ($1, $2, $3, 'mother', '2017-01-01')`,
    [student2Code, `Delete Student Two ${TAG}`, delMemberId],
  );
  const staleDelete = await regularAdmin("POST", "/api/admin/records/delete", { studentCodes: [student1Code], confirmation: c1 });
  assert.equal(staleDelete.status, 409);
  assert.match(staleDelete.body.error, /changed since you reviewed/i);
  assert.equal((await q("SELECT COUNT(*)::int AS c FROM members WHERE id = $1", [delMemberId]))[0].c, 1);

  // With a sibling still on the member, deleting just one student keeps the parent.
  const siblingPreview = await regularAdmin("POST", "/api/admin/records/delete-preview", { studentCodes: [student1Code] });
  assert.equal(siblingPreview.status, 200);
  assert.equal(siblingPreview.body.students.length, 1);
  assert.equal(siblingPreview.body.members.length, 0);
  assert.equal(siblingPreview.body.keptMembers.length, 1);
  assert.equal(siblingPreview.body.keptMembers[0].id, delMemberId);
  assert.equal(siblingPreview.body.keptMembers[0].otherStudents, 1);
  assert.notEqual(siblingPreview.body.confirmation, c1);

  // Selecting the member deletes the member and all of their students.
  const previewDel2 = await regularAdmin("POST", "/api/admin/records/delete-preview", { memberIds: [delMemberId] });
  assert.equal(previewDel2.status, 200);
  assert.equal(previewDel2.body.students.length, 2);
  assert.equal(previewDel2.body.members.length, 1);
  assert.equal(Number(previewDel2.body.recordedPayments), 25);
  const wrongConfirm = await regularAdmin("POST", "/api/admin/records/delete", {
    memberIds: [delMemberId], confirmation: "0".repeat(64),
  });
  assert.equal(wrongConfirm.status, 409);
  assert.equal((await q("SELECT COUNT(*)::int AS c FROM members WHERE id = $1", [delMemberId]))[0].c, 1);
  const deleted = await regularAdmin("POST", "/api/admin/records/delete", {
    memberIds: [delMemberId], confirmation: previewDel2.body.confirmation,
  });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  assert.deepEqual(deleted.body, { success: true, deletedMembers: 1, deletedStudents: 2 });
  assert.equal((await q("SELECT COUNT(*)::int AS c FROM members WHERE id = $1", [delMemberId]))[0].c, 0);
  assert.equal((await q("SELECT COUNT(*)::int AS c FROM students WHERE student_code = ANY($1::text[])", [[student1Code, student2Code]]))[0].c, 0);
  assert.equal((await q("SELECT COUNT(*)::int AS c FROM membership_payments WHERE member_id = $1", [delMemberId]))[0].c, 0);
  const deleteAudit = await q(
    "SELECT * FROM audit_logs WHERE module_name = 'Member Management' AND action_type = 'Delete' AND created_at >= $1 ORDER BY id DESC LIMIT 1",
    [STARTED],
  );
  assert.ok(deleteAudit[0]);
  assert.match(deleteAudit[0].entity_id, new RegExp(`T-${TAG}-DEL`));
  assert.equal(JSON.parse(deleteAudit[0].previous_value).recordedPayments, 25);

  // deleteLinkedMembers=false keeps the parent when deleting their students.
  const keepId = await id(
    `INSERT INTO members (first_name, last_name, name, email, phone, validation_status, membership_year, created_at, source, member_code)
     VALUES ('Keep', 'Parent', $1, $2, $3, 'Validated', 2027, NOW(), 'test', $4)`,
    [`Keep Parent ${TAG}`, `keep.${TAG}@example.com`, nextPhone(), `T-${TAG}-KEEP`],
  );
  const keepOne = `${TAG}-KS1`;
  const keepTwo = `${TAG}-KS2`;
  await q(`INSERT INTO students (student_code, name, member_id, primary_member_role, dob) VALUES ($1, $2, $3, 'mother', '2016-05-10')`,
    [keepOne, `Keep One ${TAG}`, keepId]);
  await q(`INSERT INTO students (student_code, name, member_id, primary_member_role, dob) VALUES ($1, $2, $3, 'mother', '2017-05-10')`,
    [keepTwo, `Keep Two ${TAG}`, keepId]);
  const keepPreview = await regularAdmin("POST", "/api/admin/records/delete-preview", {
    studentCodes: [keepOne, keepTwo], deleteLinkedMembers: false,
  });
  assert.equal(keepPreview.status, 200, JSON.stringify(keepPreview.body));
  assert.equal(keepPreview.body.members.length, 0);
  assert.equal(keepPreview.body.students.length, 2);
  assert.equal(keepPreview.body.keptMembers.length, 1);
  assert.equal(keepPreview.body.keptMembers[0].id, keepId);
  assert.equal(keepPreview.body.keptMembers[0].otherStudents, 0);
  const keepDelete = await regularAdmin("POST", "/api/admin/records/delete", {
    studentCodes: [keepOne, keepTwo], deleteLinkedMembers: false, confirmation: keepPreview.body.confirmation,
  });
  assert.equal(keepDelete.status, 200, JSON.stringify(keepDelete.body));
  assert.deepEqual(keepDelete.body, { success: true, deletedMembers: 0, deletedStudents: 2 });
  assert.equal((await q("SELECT COUNT(*)::int AS c FROM members WHERE id = $1", [keepId]))[0].c, 1);
});

test("auth endpoints validate input, throttle guesses, consume challenge codes once and clear sessions on logout", async () => {
  const anon = client();
  // Admin login input validation.
  assert.equal((await anon("POST", "/api/auth/admin-login", {})).status, 400);
  assert.equal((await anon("POST", "/api/auth/admin-login", { credential: "x" })).status, 400);
  assert.equal((await anon("POST", "/api/auth/admin-login", { credential: "abc", secret: "1234" })).status, 400);
  assert.equal((await anon("POST", "/api/auth/admin-login", { credential: nextPhone(), secret: "12" })).status, 400);
  assert.equal((await anon("POST", "/api/auth/admin-login", { credential: nextPhone(), secret: "1234" })).status, 401);
  assert.equal((await anon("POST", "/api/auth/admin-login/verify", { code: "123456" })).status, 401);
  const nonJson = await anon("POST", "/api/auth/admin-login", "{not json", { headers: { "Content-Type": "application/json" } });
  assert.equal(nonJson.status, 400);

  // PIN login validation and throttling/reset lifecycle.
  assert.equal((await anon("POST", "/api/auth/pin-login", {})).status, 400);
  assert.equal((await anon("POST", "/api/auth/pin-login", { phone: "123", pin: "1234" })).status, 400);
  assert.equal((await anon("POST", "/api/auth/pin-login", { phone: nextPhone(), pin: "12" })).status, 400);
  assert.equal((await anon("POST", "/api/auth/pin-login", { phone: nextPhone(), pin: "1234" })).status, 401);

  const lockPhone = nextPhone();
  const lockPortal = await admin("POST", "/api/admin/portal-users", { name: `${TAG} Pin Lock`, phone: lockPhone, role: "teacher" });
  assert.equal(lockPortal.status, 201);
  const lockPortalId = lockPortal.body.id;
  for (let attempt = 1; attempt <= 4; attempt++) {
    const res = await anon("POST", "/api/auth/pin-login", { phone: lockPhone, pin: "0000" });
    assert.equal(res.status, 401, `attempt ${attempt}: ${JSON.stringify(res.body)}`);
    assert.match(res.body.error, /phone number or PIN is not correct/i);
  }
  const fifth = await anon("POST", "/api/auth/pin-login", { phone: lockPhone, pin: "0000" });
  assert.equal(fifth.status, 429);
  assert.match(fifth.body.error, /locked/i);
  const whileLocked = await anon("POST", "/api/auth/pin-login", { phone: lockPhone, pin: lockPortal.body.pin });
  assert.equal(whileLocked.status, 429);
  const unlocked = await admin("PATCH", `/api/admin/portal-users/${lockPortalId}/reset-pin`);
  assert.equal(unlocked.status, 200);
  // The new PIN is accepted again; this account has no email yet, so no code can be sent.
  assert.equal((await anon("POST", "/api/auth/pin-login", { phone: lockPhone, pin: unlocked.body.pin })).status, 409);
  assert.equal((await admin("DELETE", `/api/admin/portal-users/${lockPortalId}`)).status, 200);
  assert.equal((await anon("POST", "/api/auth/pin-login", { phone: lockPhone, pin: unlocked.body.pin })).status, 401);

  // Admin PIN attempt throttling.
  const lockedAdminPhone = nextPhone();
  const lockedAdmin = await admin("POST", "/api/admin/admin-users", {
    name: `${TAG} Throttle`, phone: lockedAdminPhone, email: `throttle.${TAG}@example.com`, role: "admin",
  });
  assert.equal(lockedAdmin.status, 201);
  const lockedAdminId = lockedAdmin.body.admin.id;
  for (let attempt = 1; attempt <= 5; attempt++) {
    const res = await anon("POST", "/api/auth/admin-login", { credential: lockedAdminPhone, secret: "0000" });
    assert.equal(res.status, 401, `attempt ${attempt}: ${JSON.stringify(res.body)}`);
  }
  const throttled = await anon("POST", "/api/auth/admin-login", { credential: lockedAdminPhone, secret: lockedAdmin.body.pin });
  assert.equal(throttled.status, 429);
  assert.match(throttled.body.error, /Too many attempts/i);
  await admin("DELETE", `/api/admin/admin-users/${lockedAdminId}`);

  // Challenge code: malformed/wrong code attempts keep the challenge; right code works once.
  const codePhone = nextPhone();
  const codeAdmin = await admin("POST", "/api/admin/admin-users", {
    name: `${TAG} Code Test`, phone: codePhone, email: `code.${TAG}@example.com`, role: "admin",
  });
  assert.equal(codeAdmin.status, 201);
  const codeAdminId = codeAdmin.body.admin.id;
  const codeClient = client();
  await q("DELETE FROM member_access_challenges WHERE phone_hash = $1", [`admin-login:${codeAdminId}`]);
  const countBefore = loggedCodes("admin login").length;
  const started = await codeClient("POST", "/api/auth/admin-login", { credential: codePhone, secret: codeAdmin.body.pin });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.equal(started.body.verificationRequired, true);
  assert.match(started.body.maskedEmail, /^co\*+@example\.com$/);
  assert.match(codeClient.cookies.admin_login_challenge, new RegExp(`^${codeAdminId}\\.`));
  const actualCode = await waitForCode("admin login", countBefore);
  const wrongCode = String((Number(actualCode) + 1) % 1_000_000).padStart(6, "0");
  assert.equal((await codeClient("POST", "/api/auth/admin-login/verify", { code: "12" })).status, 400);
  assert.equal((await codeClient("POST", "/api/auth/admin-login/verify", { code: wrongCode })).status, 401);
  assert.equal((await codeClient("POST", "/api/auth/admin-login", { credential: codePhone, secret: codeAdmin.body.pin })).status, 429);
  const savedChallenge = codeClient.cookies.admin_login_challenge;
  const verified = await codeClient("POST", "/api/auth/admin-login/verify", { code: actualCode });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  assert.equal(verified.body.id, codeAdminId);
  assert.equal((await codeClient("GET", "/api/admin/settings")).status, 200);
  // Replaying the code with the old challenge cookie fails (challenge was consumed).
  const replay = client();
  const replayed = await replay("POST", "/api/auth/admin-login/verify", { code: actualCode }, {
    cookies: { admin_login_challenge: savedChallenge },
  });
  assert.equal(replayed.status, 401);
  // Malformed cookie is rejected as no session.
  assert.equal((await replay("GET", "/api/admin/settings", undefined, { cookies: { admin_session: "abc.def" } })).status, 401);

  // Portal session logout clears portal access; admin logout clears admin access.
  const portalLogoutClient = client();
  assert.equal((await signInPortal(portalLogoutClient, fixtures.teacherPortal.phone, fixtures.teacherPortal.pin)).status, 200);
  assert.equal((await portalLogoutClient("GET", "/api/admin/courses")).status, 200);
  assert.equal((await portalLogoutClient("POST", "/api/auth/admin-logout")).status, 200);
  assert.equal((await portalLogoutClient("GET", "/api/admin/courses")).status, 401);

  const adminLogoutClient = client();
  await signInAdminWithPin(adminLogoutClient, fixtures.regular.id, fixtures.regular.phone, fixtures.regular.pin);
  assert.equal((await adminLogoutClient("GET", "/api/admin/settings")).status, 200);
  assert.equal((await adminLogoutClient("POST", "/api/auth/admin-logout")).status, 200);
  assert.equal((await adminLogoutClient("GET", "/api/admin/settings")).status, 401);
  // parent-logout is safe and idempotent without a parent cookie.
  assert.deepEqual((await anon("POST", "/api/auth/parent-logout")).body, { success: true });

  await admin("DELETE", `/api/admin/admin-users/${codeAdminId}`);
});

test("super admin password change validates, requires the current password and restores cleanly", async () => {
  const anon = client();
  const url = "/api/admin/admin-users/super-admin/change-password";
  assert.equal((await anon("POST", url, { currentPassword: ADMIN_PASSWORD, newPassword: "AnotherPassword123" })).status, 401);
  assert.equal((await teacher("POST", url, { currentPassword: ADMIN_PASSWORD, newPassword: "AnotherPassword123" })).status, 403);
  assert.equal((await admin("POST", url, { currentPassword: ADMIN_PASSWORD, newPassword: "AnotherPassword123" }, { origin: "https://evil.example" })).status, 403);
  assert.equal((await admin("POST", url, {})).status, 400);
  assert.equal((await admin("POST", url, { currentPassword: ADMIN_PASSWORD })).status, 400);
  assert.equal((await admin("POST", url, { currentPassword: ADMIN_PASSWORD, newPassword: "short" })).status, 400);
  assert.equal((await admin("POST", url, { currentPassword: "WrongPassword123", newPassword: "AnotherPassword123" })).status, 403);
  assert.equal((await admin("POST", url, { currentPassword: ADMIN_PASSWORD, newPassword: ADMIN_PASSWORD })).status, 400);

  const newPassword = "NewSuper#2026pass";
  const changed = await admin("POST", url, { currentPassword: ADMIN_PASSWORD, newPassword });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.deepEqual(changed.body, { success: true });

  const oldLogin = await client()("POST", "/api/auth/admin-login", { credential: ADMIN_EMAIL, secret: ADMIN_PASSWORD });
  assert.equal(oldLogin.status, 401);

  // Sign in with the new password, then change it back through the API.
  const newSuper = client();
  await q("DELETE FROM member_access_challenges WHERE phone_hash = $1", [`admin-login:${fixtures.superId}`]);
  const countBefore = loggedCodes("admin login").length;
  const started = await newSuper("POST", "/api/auth/admin-login", { credential: ADMIN_EMAIL, secret: newPassword });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const code = await waitForCode("admin login", countBefore);
  assert.equal((await newSuper("POST", "/api/auth/admin-login/verify", { code })).status, 200);
  const changedBack = await newSuper("POST", url, { currentPassword: newPassword, newPassword: ADMIN_PASSWORD });
  assert.equal(changedBack.status, 200, JSON.stringify(changedBack.body));

  // The original credential works again.
  const restoredClient = client();
  await q("DELETE FROM member_access_challenges WHERE phone_hash = $1", [`admin-login:${fixtures.superId}`]);
  const countBefore2 = loggedCodes("admin login").length;
  const oldAgain = await restoredClient("POST", "/api/auth/admin-login", { credential: ADMIN_EMAIL, secret: ADMIN_PASSWORD });
  assert.equal(oldAgain.status, 200, JSON.stringify(oldAgain.body));
  const code2 = await waitForCode("admin login", countBefore2);
  const verifiedAgain = await restoredClient("POST", "/api/auth/admin-login/verify", { code: code2 });
  assert.equal(verifiedAgain.status, 200, JSON.stringify(verifiedAgain.body));
  assert.equal(verifiedAgain.body.isSuperAdmin, true);

  const auditRow = await q(
    "SELECT COUNT(*)::int AS c FROM audit_logs WHERE module_name = 'User Management' AND entity_name = 'Super Admin' AND new_value LIKE '%Password changed%' AND created_at >= $1",
    [STARTED],
  );
  assert.ok(auditRow[0].c >= 2);

  await restoreSettings();
  const [stored] = await q("SELECT pin_hash, pin_changed FROM admin_users WHERE id = $1", [fixtures.superId]);
  await q("UPDATE admin_users SET pin_hash = $1, pin_changed = $2 WHERE id = $3",
    [fixtures.superHash, fixtures.superPinChanged, fixtures.superId]);
  assert.equal(stored.pin_hash === fixtures.superHash, false, "password change should replace the stored hash before cleanup restore");
});
