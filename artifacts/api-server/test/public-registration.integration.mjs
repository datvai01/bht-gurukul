/**
 * End-to-end integration tests for public member verification, registration, balances,
 * Temple Desk payments, current-registration editing and subjects changes.
 *
 *   DATABASE_URL=… TEST_BASE_URL=http://localhost:3001 API_LOG_FILE=../../../api-dev.log \
 *     node --test artifacts/api-server/test/public-registration.integration.mjs
 *
 * Runs against an API using MEMBER_EMAIL_PROVIDER=console and reads verification codes from the
 * server log. All test records are tagged and removed; registration-window settings are restored.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const pg = createRequire(new URL("../../../lib/db/package.json", import.meta.url))("pg");

const BASE = process.env.TEST_BASE_URL ?? "http://localhost:3001";
const LOG = process.env.API_LOG_FILE ?? new URL("../../../../api-dev.log", import.meta.url).pathname;
const ADMIN_PASSWORD = process.env.TEST_ADMIN_PASSWORD ?? "JaiHanuman2026$";
const TAG = `regtest${Date.now().toString(36)}`;
// Member names only allow letters/spaces/hyphens/apostrophes, so derive a letters-only suffix.
const NAME_SUFFIX = [...TAG].map(ch => (/[0-9]/.test(ch) ? String.fromCharCode(97 + Number(ch)) : ch)).join("");
const STARTED = new Date();
const TODAY = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date()); // YYYY-MM-DD
const CURRENT_YEAR = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric" }).format(new Date()));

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
    return { status: response.status, body: parsed, headers: response.headers, setCookies: response.headers.getSetCookie() };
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

// The console email provider logs each message's recipient and subject instead of sending it.
async function confirmationLogged(email, studentCode) {
  const pattern = new RegExp(`to[^:\\n]*:\\s*\\S*"${email.replace(/[.+]/g, "\\$&")}"[^]{0,80}subject[^:\\n]*:\\s*\\S*"BHT Gurukul registration: [^"\\n]*\\(${studentCode}\\)"`, "g");
  let found = 0;
  for (let i = 0; i < 30 && !found; i++) {
    found = [...readFileSync(LOG, "utf8").matchAll(pattern)].length;
    if (!found) await sleep(100);
  }
  return found;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function requestMemberCode(call, body, expectedStatus = 200, opts = {}) {
  const before = loggedCodes("member").length;
  const response = await call("POST", "/api/admin/members/email-verification/request", body, opts);
  assert.equal(response.status, expectedStatus, `request (${expectedStatus}) → ${response.status} ${JSON.stringify(response.body)}`);
  if (expectedStatus !== 200) return { response, code: undefined };
  for (let i = 0; i < 60 && loggedCodes("member").length === before; i++) await sleep(100);
  const codes = loggedCodes("member");
  assert.ok(codes.length > before, "no member verification code was logged");
  return { response, code: codes.at(-1) };
}

async function verifyMember(call, body, code) {
  return call("POST", "/api/admin/members/email-verification/verify", { ...body, code });
}

function wrongCodeFor(code) {
  return code === "000000" ? "111111" : "000000";
}

// A valid US number: 2-9 area code, 2-9 exchange, four digits. Random per run so reruns never collide.
const twoDigits = () => String(Math.floor(Math.random() * 100)).padStart(2, "0");
const PHONE_PREFIX = `7${twoDigits()}5${twoDigits()}`;
let phoneCounter = 1000;
const nextPhone = () => `${PHONE_PREFIX}${phoneCounter++}`;

const admin = client();
const anonymous = client();
const FORGED = { "X-User-Role": "admin", "X-User-Email": "admin@gurukul.org", "X-User-Name": "Super Admin" };

const ADDRESS = "1234 Temple View Dr, Powell, OH 43065";
const OTHER_ADDRESS = "5678 Other Lane, Dublin, OH 43017";
const fixtures = { members: {}, courses: {}, students: {} };
let membershipFee;
let bagFee;
let savedWindow;
let adminName;

async function createMember(key, label, extra = {}) {
  const phone = nextPhone();
  const email = extra.email === null ? null : `${key}.${TAG}@example.com`;
  const createdAt = extra.createdAt ?? "NOW()";
  const [row] = await q(
    `INSERT INTO members (first_name, last_name, name, email, phone, address, validation_status, membership_year, created_at, is_existing_member, policy_agreed, source, member_code)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, ${createdAt}, true, true, 'temple_import', $9) RETURNING *`,
    [label, `${TAG}`, `${label} ${TAG}`, email, phone, extra.address ?? ADDRESS, extra.validation ?? "Validated", extra.membershipYear ?? CURRENT_YEAR, `T-${TAG}-${key}`],
  );
  fixtures.members[key] = { ...row, phone, email, address: extra.address ?? ADDRESS };
  return fixtures.members[key];
}

async function createCourse(key, { name, fee = 50, ageGroup = "5+ years", archived = false, levelStatus = "Active", levels = 1 } = {}) {
  const courseId = await id(
    `INSERT INTO courses (name, description, age_group, level, schedule, instructor, icon, fee, curriculum_year${archived ? ", archived_at" : ""})
     VALUES ($1, 'test course', $2, 'All', 'Sun 10:00 AM – 11:00 AM', 'Tester', '📚', $3, '2027-28'${archived ? ", NOW()" : ""})`,
    [`${TAG} ${name}`, ageGroup, fee === null ? null : fee.toFixed(2)],
  );
  const levelIds = [];
  const sections = {};
  for (let n = 1; n <= levels; n++) {
    const levelId = await id(
      "INSERT INTO course_levels (course_id, level_number, class_name, capacity, enrolled, status) VALUES ($1, $2, $3, 20, 0, $4)",
      [courseId, n, `Level ${n}`, levelStatus],
    );
    levelIds.push(levelId);
    if (n === 1) {
      const a = await id("INSERT INTO course_sections (course_level_id, section_name, capacity, status) VALUES ($1, 'Section A', 15, 'Active')", [levelId]);
      const b = await id("INSERT INTO course_sections (course_level_id, section_name, capacity, status) VALUES ($1, 'Section B', 15, 'Active')", [levelId]);
      sections.A = a;
      sections.B = b;
    }
  }
  fixtures.courses[key] = { courseId, levelId: levelIds[0], level2: levelIds[1] ?? null, sectionA: sections.A, sectionB: sections.B };
  return fixtures.courses[key];
}

before(async () => {
  await db.connect();
  // Start with a clean OTP request budget so repeated local runs are deterministic.
  await q("DELETE FROM member_access_challenges WHERE phone_hash LIKE 'member-otp-rate:%'");
  savedWindow = await q("SELECT key, value FROM portal_settings WHERE key IN ('registration_open_date', 'registration_close_date')");
  const publicSettings = await (await fetch(`${BASE}/api/settings`)).json();
  membershipFee = Number(publicSettings.stripe_membership_fee);
  bagFee = Number(publicSettings.bag_supplies_fee);
  assert.ok(Number.isFinite(membershipFee) && membershipFee > 0, `membership fee not configured: ${publicSettings.stripe_membership_fee}`);
  assert.ok(Number.isFinite(bagFee) && bagFee >= 0, `bag fee invalid: ${publicSettings.bag_supplies_fee}`);

  // Admin session for admin-only operations and admin registration paths.
  await q("DELETE FROM member_access_challenges WHERE phone_hash LIKE 'admin-login:%'");
  const seenAdmin = loggedCodes("admin login").length;
  const login = await admin("POST", "/api/auth/admin-login", { credential: "admin@gurukul.org", secret: ADMIN_PASSWORD });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  for (let i = 0; i < 60 && loggedCodes("admin login").length === seenAdmin; i++) await sleep(100);
  const code = loggedCodes("admin login").at(-1);
  const verified = await admin("POST", "/api/auth/admin-login/verify", { code });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  adminName = verified.body.name;

  // Course fixtures.
  await createCourse("A", { name: "Course A", fee: 50, levels: 2 });
  await createCourse("B", { name: "Course B", fee: 30 });
  await createCourse("C", { name: "Course Unpriced", fee: null });
  await createCourse("D", { name: "Course Age 10", fee: 40, ageGroup: "10+ years" });
  await createCourse("E", { name: "Course Inactive Level", fee: 40, levelStatus: "Inactive" });
  await createCourse("F", { name: "Course Archived", fee: 40, archived: true });
  await createCourse("G", { name: "Course G", fee: 25 });

  // Member fixtures.
  await createMember("exist", "Existing Parent");
  await createMember("advance", "Advance Parent");
  await createMember("expired", "Expired Parent", { createdAt: "'2024-01-01T12:00:00Z'", membershipYear: 2024 });
  await createMember("permanent", "Permanent Parent", { membershipYear: 2099 });
  await createMember("noemail", "NoEmail Parent", { email: null });

  // Existing member already has a child with the member recorded as mother.
  fixtures.students.existingFixture = await id(
    "INSERT INTO students (student_code, name, member_id, primary_member_role, dob) VALUES ($1, 'Existing First Child', $2, 'mother', '2017-02-02')",
    [`${TAG}-fixture`, fixtures.members.exist.id],
  );
});

after(async () => {
  try {
    await q("DELETE FROM audit_logs WHERE created_at >= $1 AND module_name = 'Student Registration'", [STARTED]);
    await q(
      "DELETE FROM students WHERE member_id IN (SELECT id FROM members WHERE email LIKE $1 OR member_code LIKE $2) OR student_code LIKE $3",
      [`%.${TAG}@example.com`, `T-${TAG}-%`, `${TAG}%`],
    );
    await q("DELETE FROM members WHERE email LIKE $1 OR member_code LIKE $2", [`%.${TAG}@example.com`, `T-${TAG}-%`]);
    await q("DELETE FROM courses WHERE name LIKE $1", [`${TAG}%`]);
    await q("DELETE FROM member_access_challenges WHERE created_at >= $1 OR phone_hash LIKE 'admin-login:%' OR phone_hash LIKE 'member-otp-rate:%'", [STARTED]);
    await q("DELETE FROM portal_settings WHERE key IN ('registration_open_date', 'registration_close_date')");
    for (const row of savedWindow) {
      await q("INSERT INTO portal_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [row.key, row.value]);
    }
    await admin("POST", "/api/auth/admin-logout");
  } finally {
    await db.end();
  }
});

// ── Member verification (OTP) ────────────────────────────────────────────────

test("OTP requests enforce origin, input validation, membership lookup and collision checks", async () => {
  const c = client();
  // Wrong origin rejected.
  assert.equal((await c("POST", "/api/admin/members/email-verification/request", { phone: fixtures.members.exist.phone, memberType: "existing" }, { origin: "https://evil.example" })).status, 403);
  // Invalid inputs.
  assert.equal((await c("POST", "/api/admin/members/email-verification/request", {})).status, 400);
  assert.equal((await c("POST", "/api/admin/members/email-verification/request", { phone: "123", memberType: "existing" })).status, 400);
  assert.equal((await c("POST", "/api/admin/members/email-verification/request", { phone: fixtures.members.exist.phone, memberType: "other" })).status, 400);
  assert.equal((await c("POST", "/api/admin/members/email-verification/request", { phone: nextPhone(), memberType: "existing" })).status, 409);
  assert.equal((await c("POST", "/api/admin/members/email-verification/request", { phone: nextPhone(), email: "bad", memberType: "new" })).status, 400);
  assert.equal((await c("POST", "/api/admin/members/email-verification/request", { phone: fixtures.members.exist.phone, memberType: "existing" })).status, 200);
  // New-member collisions with an existing phone or email.
  const collidePhone = await c("POST", "/api/admin/members/email-verification/request", { phone: fixtures.members.exist.phone, email: `fresh.${TAG}@example.com`, memberType: "new" });
  assert.equal(collidePhone.status, 409);
  assert.equal(collidePhone.body.code, "identity-exists");
  const collideEmail = await c("POST", "/api/admin/members/email-verification/request", { phone: nextPhone(), email: fixtures.members.exist.email, memberType: "new" });
  assert.equal(collideEmail.status, 409);
  assert.equal(collideEmail.body.code, "identity-exists");
  // A member with no email on file cannot be verified.
  assert.equal((await c("POST", "/api/admin/members/email-verification/request", { phone: fixtures.members.noemail.phone, memberType: "existing" })).status, 409);
  // Existing hint endpoint.
  assert.equal((await c("POST", "/api/admin/members/existing-email-hint", { phone: "123" })).status, 400);
  assert.equal((await c("POST", "/api/admin/members/existing-email-hint", { phone: fixtures.members.exist.phone }, { origin: "https://evil.example" })).status, 403);
  assert.equal((await c("POST", "/api/admin/members/existing-email-hint", { phone: nextPhone() })).status, 404);
  const hint = await c("POST", "/api/admin/members/existing-email-hint", { phone: fixtures.members.exist.phone });
  assert.equal(hint.status, 200);
  assert.match(hint.body.maskedEmail, /^[^@]\*+@example\.com$/);
  assert.ok(!hint.body.maskedEmail.includes(TAG));
  // Legacy verification endpoints stay closed.
  for (const path of ["/access/request", "/access/verify", "/phone-verification/request", "/phone-verification/verify"]) {
    assert.equal((await c("POST", `/api/admin/members${path}`, { phone: fixtures.members.exist.phone })).status, 410, path);
  }
  // Allow the next test to request a fresh code for this identity (its 60-second resend window).
  await q("UPDATE member_access_challenges SET last_sent_at = NOW() - INTERVAL '2 minutes' WHERE created_at >= $1 AND phone_hash NOT LIKE 'admin-login:%' AND phone_hash NOT LIKE 'member-otp-rate:%'", [STARTED]);
});

test("existing-member OTP: wrong code counts, correct code signs in, duplicate request is throttled, code is single-use", async () => {
  const c = client();
  const body = { phone: fixtures.members.exist.phone, memberType: "existing" };
  const { response, code } = await requestMemberCode(c, body);
  assert.equal(response.body.success, true);
  assert.match(response.body.maskedEmail, /^[^\s@]\*+@example\.com$/);
  assert.ok(c.cookies.member_otp_session, "member OTP session cookie missing");
  assert.equal(c.cookies.public_member_access, undefined);

  // Immediate resend is rate-limited and does not invalidate the pending challenge.
  const throttled = await c("POST", "/api/admin/members/email-verification/request", body);
  assert.equal(throttled.status, 429);
  assert.ok(c.cookies.member_otp_session);

  // Wrong code fails without leaking details.
  const wrong = await verifyMember(c, body, wrongCodeFor(code));
  assert.equal(wrong.status, 400);
  // Correct code succeeds (OTP session cookie still present), sets public access and clears OTP session.
  const ok = await verifyMember(c, body, code);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(ok.body, { success: true, memberExists: true });
  assert.ok(c.cookies.public_member_access, "public_member_access cookie missing");
  assert.equal(c.cookies.member_otp_session, undefined);
  // Same code cannot be replayed: the challenge was consumed, and the failed attempt clears any access proof.
  const replay = client();
  replay.cookies.public_member_access = c.cookies.public_member_access;
  assert.equal((await verifyMember(replay, body, code)).status, 400);
  assert.equal(replay.cookies.public_member_access, undefined);

  // Lookup requires same-origin and the verified phone.
  const lookupBody = { phone: fixtures.members.exist.phone };
  assert.equal((await anonymous("POST", "/api/admin/members/lookup", lookupBody)).status, 403);
  assert.equal((await c("POST", "/api/admin/members/lookup", lookupBody, { origin: "https://evil.example" })).status, 403);
  assert.equal((await c("POST", "/api/admin/members/lookup", {})).status, 400);
  assert.equal((await c("POST", "/api/admin/members/lookup", { phone: nextPhone() })).status, 403);
  // A forged access cookie is ignored.
  assert.equal((await client()("POST", "/api/admin/members/lookup", lookupBody, { cookies: { public_member_access: "forged.token" } })).status, 403);

  const lookup = await c("POST", "/api/admin/members/lookup", lookupBody);
  assert.equal(lookup.status, 200, JSON.stringify(lookup.body));
  assert.equal(lookup.body.id, fixtures.members.exist.id);
  assert.equal(lookup.body.name, fixtures.members.exist.name);
  assert.equal(lookup.body.email, fixtures.members.exist.email);
  assert.equal(lookup.body.phone, fixtures.members.exist.phone);
  assert.equal(lookup.body.address, ADDRESS);
  assert.equal(lookup.body.membershipFee, membershipFee);
  assert.ok(typeof lookup.body.memberContextToken === "string" && lookup.body.memberContextToken.length > 20);
  assert.equal(lookup.body.memFeeStatus, null);
  assert.equal(lookup.body.memFeePaid, 0);
  assert.equal(lookup.body.memFeeDue, 0);
  fixtures.members.exist.token = lookup.body.memberContextToken;

  // Tampering with the signed cookie invalidates it.
  const tampered = client();
  tampered.cookies.public_member_access = c.cookies.public_member_access.slice(0, -2) + "xx";
  assert.equal((await tampered("POST", "/api/admin/members/lookup", lookupBody)).status, 403);

  // Store the signed-in client for later tests.
  fixtures.existClient = c;
});

test("new-member verification rotates codes, locks after five bad attempts, and creates no member yet", async () => {
  // Lockout on a dedicated identity.
  const locked = client();
  const lockBody = { phone: nextPhone(), email: `lock.${TAG}@example.com`, memberType: "new" };
  const lock = await requestMemberCode(locked, lockBody);
  for (let i = 0; i < 5; i++) {
    assert.equal((await verifyMember(locked, lockBody, wrongCodeFor(lock.code))).status, 400, `attempt ${i + 1}`);
  }
  // Even the correct code is refused once attempts are exhausted.
  assert.equal((await verifyMember(locked, lockBody, lock.code)).status, 400);
  // A fresh request after the resend interval starts over; simulate the interval by backdating the row.
  await q("UPDATE member_access_challenges SET last_sent_at = NOW() - INTERVAL '2 minutes' WHERE created_at >= $1 AND phone_hash NOT LIKE 'admin-login:%' AND phone_hash NOT LIKE 'member-otp-rate:%'", [STARTED]);
  const again = await requestMemberCode(locked, lockBody);
  assert.notEqual(again.code, undefined);
  const verified = await verifyMember(locked, lockBody, again.code);
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  assert.deepEqual(verified.body, { success: true, memberExists: false });
  assert.ok(locked.cookies.public_member_access);

  // Resend rotation: a second request replaces the challenge, and the old code is dead.
  const rotating = client();
  const rotateBody = { phone: nextPhone(), email: `rotate.${TAG}@example.com`, memberType: "new" };
  const first = await requestMemberCode(rotating, rotateBody);
  assert.equal((await rotating("POST", "/api/admin/members/email-verification/request", rotateBody)).status, 429);
  await q("UPDATE member_access_challenges SET last_sent_at = NOW() - INTERVAL '2 minutes' WHERE created_at >= $1 AND phone_hash NOT LIKE 'admin-login:%' AND phone_hash NOT LIKE 'member-otp-rate:%'", [STARTED]);
  const second = await requestMemberCode(rotating, rotateBody);
  assert.equal((await verifyMember(rotating, rotateBody, first.code === second.code ? wrongCodeFor(first.code) : first.code)).status, 400);
  assert.equal((await verifyMember(rotating, rotateBody, second.code)).status, 200);

  // Other verification rules.
  assert.equal((await anonymous("POST", "/api/admin/members/email-verification/verify", { ...rotateBody, code: "123456" })).status, 400);
  const noSession = client();
  assert.equal((await verifyMember(noSession, rotateBody, second.code)).status, 400);
});

test("new member can verify, then safely fail every invalid registration without creating anything", async () => {
  const c = client();
  const newPhone = nextPhone();
  const newEmail = `newparent.${TAG}@example.com`;
  const newBody = { phone: newPhone, email: newEmail, memberType: "new" };
  const { code } = await requestMemberCode(c, newBody);
  assert.equal((await verifyMember(c, newBody, wrongCodeFor(code))).status, 400);
  const verified = await verifyMember(c, newBody, code);
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  assert.deepEqual(verified.body, { success: true, memberExists: false });
  const payload = JSON.parse(Buffer.from(c.cookies.public_member_access.split(".")[0], "base64url").toString());
  assert.equal(payload.mode, "new");
  assert.equal(payload.phone, newPhone);
  assert.equal(payload.email, newEmail);
  assert.equal("memberId" in payload, false);

  // No member exists yet, so lookup says 404.
  assert.equal((await c("POST", "/api/admin/members/lookup", { phone: newPhone })).status, 404);

  const validBody = () => ({
    firstName: "Nikhil",
    lastName: `Newchild${NAME_SUFFIX}`,
    dob: "2016-05-10",
    grade: "5th",
    newMember: { firstName: "Nina", lastName: `Newparent${NAME_SUFFIX}`, email: newEmail, phone: newPhone, employer: "Acme" },
    primaryMemberRole: "mother",
    address: ADDRESS,
    policyAccepted: true,
    membershipFeeDecision: "New Member",
    enrollments: [{ courseLevelId: fixtures.courses.A.levelId, sectionId: fixtures.courses.A.sectionA }],
  });
  const post = (overrides = {}, opts = {}) => c("POST", "/api/admin/students", { ...validBody(), ...overrides }, opts);

  assert.equal((await post({}, { origin: "https://evil.example" })).status, 403);
  assert.equal((await post({ firstName: "" })).status, 400);
  assert.equal((await post({ lastName: "   " })).status, 400);
  assert.equal((await post({ dob: "2016-02-30" })).status, 400);
  assert.equal((await post({ dob: "2030-01-01" })).status, 400);
  assert.equal((await post({ enrollments: [] })).status, 400);
  assert.equal((await post({ enrollments: [{ courseLevelId: 0 }] })).status, 400);
  assert.equal((await post({ policyAccepted: false })).status, 400);
  // Same course twice.
  assert.equal((await post({ enrollments: [
    { courseLevelId: fixtures.courses.A.levelId, sectionId: fixtures.courses.A.sectionA },
    { courseLevelId: fixtures.courses.A.level2, sectionId: fixtures.courses.A.sectionA },
  ] })).status, 400);
  // Inactive level / archived course / unpriced course.
  assert.equal((await post({ enrollments: [{ courseLevelId: fixtures.courses.E.levelId, sectionId: null }] })).status, 400);
  assert.equal((await post({ enrollments: [{ courseLevelId: fixtures.courses.F.levelId, sectionId: null }] })).status, 400);
  assert.equal((await post({ enrollments: [{ courseLevelId: fixtures.courses.C.levelId, sectionId: null }] })).status, 400);
  // Section must belong to the selected level.
  assert.equal((await post({ enrollments: [{ courseLevelId: fixtures.courses.A.levelId, sectionId: fixtures.courses.B.sectionA }] })).status, 400);
  assert.equal((await post({ enrollments: [{ courseLevelId: fixtures.courses.A.levelId, sectionId: 999999999 }] })).status, 400);
  // Age limits.
  assert.equal((await post({ dob: "2022-01-01" })).status, 400); // too young on session start date
  assert.equal((await post({ dob: "2000-01-01" })).status, 400); // too old
  assert.equal((await post({ dob: "2018-01-01", enrollments: [{ courseLevelId: fixtures.courses.D.levelId, sectionId: fixtures.courses.D.sectionA }] })).status, 400); // course min age 10
  // Member-link and form rules.
  assert.equal((await post({ primaryMemberRole: "guardian" })).status, 400);
  assert.equal((await post({ address: "123 Main St" })).status, 400);
  assert.equal((await post({ memberId: fixtures.members.exist.id })).status, 400); // both newMember and memberId
  assert.equal((await post({ advanceMembershipRenewal: true })).status, 400);
  assert.equal((await post({ newMember: { firstName: "Nina", lastName: "X", phone: nextPhone(), email: newEmail } })).status, 401); // phone mismatch
  assert.equal((await post({ newMember: { firstName: "Nina", lastName: "X", phone: newPhone, email: `other.${TAG}@example.com` } })).status, 401); // email mismatch
  assert.equal((await post({ newMember: { firstName: "Nina", lastName: "X", phone: "123", email: newEmail } })).status, 400);
  assert.equal((await post({ newMember: { firstName: "Nina", lastName: "X", phone: newPhone, email: "bad" } })).status, 400);
  // Unverified browser is refused even with a perfectly valid body.
  assert.equal((await anonymous("POST", "/api/admin/students", validBody())).status, 401);

  // Still nothing created during all the failures.
  const [count] = await q("SELECT COUNT(*)::int AS c FROM members WHERE email = $1", [newEmail]);
  assert.equal(count.c, 0);

  fixtures.newClient = c;
  fixtures.newIdentity = { phone: newPhone, email: newEmail, suffix: "Newparent" + NAME_SUFFIX, employer: "Acme", dob: "2016-05-10", childFirst: "Nikhil", childLast: `Newchild${NAME_SUFFIX}`, grade: "5th" };
});

test("new member registration succeeds end to end and creates all fee rows", async () => {
  const c = fixtures.newClient;
  const identity = fixtures.newIdentity;
  const body = {
    firstName: identity.childFirst,
    lastName: identity.childLast,
    dob: identity.dob,
    grade: identity.grade,
    newMember: { firstName: "Nina", lastName: identity.suffix, email: identity.email, phone: identity.phone, employer: identity.employer },
    primaryMemberRole: "mother",
    address: ADDRESS,
    policyAccepted: true,
    membershipFeeDecision: "New Member",
    enrollments: [{ courseLevelId: fixtures.courses.A.levelId, sectionId: fixtures.courses.A.sectionA }],
  };
  const res = await c("POST", "/api/admin/students", body);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.success, true);
  assert.equal(res.body.isNewMember, true);
  assert.match(res.body.studentCode, /^GK-\d+$/);
  assert.ok(res.body.studentId > 0);
  assert.ok(res.body.memberId > 0);
  assert.ok(res.body.memberCode);
  assert.equal(res.body.confirmationEmail, identity.email);
  assert.equal(await confirmationLogged(identity.email, res.body.studentCode), 1);
  const expectedTotal = 50 + bagFee + membershipFee;
  assert.equal(res.body.balance.total, expectedTotal);
  assert.equal(res.body.balance.memberValidated, false);
  assert.equal(res.body.balance.onlinePaymentEligible, false);
  assert.deepEqual(res.body.balance.items.map(i => i.kind), ["membership", "course", "fee"]);
  for (const item of res.body.balance.items) {
    assert.equal(item.amountPaid, 0);
    assert.equal(item.balance, item.amountDue);
    assert.equal(item.pendingReason, "Temple Desk Validation/Payment");
  }
  assert.equal(res.body.balance.items.find(i => i.kind === "course").amountDue, 50);
  assert.equal(res.body.balance.items.find(i => i.kind === "fee").amountDue, bagFee);
  assert.equal(res.body.balance.items.find(i => i.kind === "membership").amountDue, membershipFee);

  fixtures.newMember = { id: res.body.memberId, code: res.body.memberCode, studentCode: res.body.studentCode, studentId: res.body.studentId };

  const [member] = await q("SELECT * FROM members WHERE id = $1", [res.body.memberId]);
  assert.equal(member.name, `Nina ${identity.suffix}`);
  assert.equal(member.first_name, "Nina");
  assert.equal(member.last_name, identity.suffix);
  assert.equal(member.email, identity.email);
  assert.equal(member.phone, identity.phone);
  assert.equal(member.employer, identity.employer);
  assert.equal(member.address, ADDRESS);
  assert.equal(member.policy_agreed, true);
  assert.equal(member.source, "registration");
  assert.equal(member.validation_status, "Invalidated");
  assert.equal(member.membership_year, CURRENT_YEAR);
  assert.equal(member.member_code, res.body.memberCode);
  assert.equal(member.is_existing_member, false);

  const [student] = await q("SELECT * FROM students WHERE id = $1", [res.body.studentId]);
  assert.equal(student.student_code, res.body.studentCode);
  assert.equal(student.name, `${identity.childFirst} ${identity.childLast}`);
  assert.equal(student.member_id, res.body.memberId);
  assert.equal(student.primary_member_role, "mother");
  assert.equal(student.registration_source, "public");
  assert.equal(student.curriculum_year, "2027-2028");
  assert.equal(student.membership_fee_decision, "New Member");
  assert.equal(student.mother_name, `Nina ${identity.suffix}`); // primary fallback from member
  assert.equal(student.mother_phone, identity.phone);
  assert.equal(student.mother_email, identity.email);

  const [registration] = await q("SELECT * FROM student_registrations WHERE student_id = $1", [res.body.studentId]);
  assert.equal(registration.curriculum_year, "2027-2028");
  assert.equal(registration.date_provenance, "recorded");
  const registeredAt = typeof registration.registered_at === "string"
    ? registration.registered_at.slice(0, 10)
    : registration.registered_at.toISOString().slice(0, 10);
  assert.equal(registeredAt, TODAY);

  const [enrollment] = await q("SELECT * FROM enrollments WHERE student_id = $1", [res.body.studentId]);
  assert.equal(enrollment.registration_id, registration.id);
  assert.equal(enrollment.course_level_id, fixtures.courses.A.levelId);
  assert.equal(enrollment.section_id, fixtures.courses.A.sectionA);
  assert.equal(enrollment.status, "Enrolled");

  const [payment] = await q("SELECT * FROM payments WHERE enrollment_id = $1", [enrollment.id]);
  assert.equal(Number(payment.amount_due), 50);
  assert.equal(Number(payment.amount_paid), 0);
  assert.equal(payment.payment_status, "Pending");
  assert.equal(payment.pending_reason, "Temple Desk Validation/Payment");

  const [fee] = await q("SELECT * FROM student_fees WHERE student_id = $1", [res.body.studentId]);
  assert.equal(fee.fee_type, "bag_supplies");
  assert.equal(Number(fee.amount_due), bagFee);
  assert.equal(fee.payment_status, "Pending");
  assert.equal(fee.pending_reason, "Temple Desk Validation/Payment");
  fixtures.newFeeId = fee.id;
  fixtures.newEnrollmentId = enrollment.id;

  const [membershipPayment] = await q("SELECT * FROM membership_payments WHERE member_id = $1", [res.body.memberId]);
  assert.equal(membershipPayment.membership_year, CURRENT_YEAR);
  assert.equal(Number(membershipPayment.amount_due), membershipFee);
  assert.equal(membershipPayment.payment_status, "Pending");
  assert.equal(membershipPayment.pending_reason, "Temple Desk Validation/Payment");

  // Response bound the access cookie to the new member.
  const payload = JSON.parse(Buffer.from(c.cookies.public_member_access.split(".")[0], "base64url").toString());
  assert.equal(payload.phone, identity.phone);
  assert.equal(payload.email, identity.email);
  assert.equal(payload.memberId, res.body.memberId);
});

test("lookup after registration returns the new member and context token; duplicates and siblings behave", async () => {
  const c = fixtures.newClient;
  const identity = fixtures.newIdentity;
  const lookup = await c("POST", "/api/admin/members/lookup", { phone: identity.phone });
  assert.equal(lookup.status, 200, JSON.stringify(lookup.body));
  assert.equal(lookup.body.id, fixtures.newMember.id);
  assert.equal(lookup.body.memberCode, fixtures.newMember.code);
  assert.ok(lookup.body.memberContextToken);
  const token = lookup.body.memberContextToken;
  fixtures.newMember.token = token;

  // check-duplicate finds the registered child and the current registration.
  assert.equal((await anonymous("POST", "/api/admin/students/check-duplicate", { memberId: fixtures.newMember.id, firstName: identity.childFirst, lastName: identity.childLast, dob: identity.dob })).status, 401);
  assert.equal((await c("POST", "/api/admin/students/check-duplicate", { memberId: fixtures.newMember.id, firstName: identity.childFirst, lastName: identity.childLast, dob: identity.dob }, { origin: "https://evil.example" })).status, 403);
  assert.equal((await c("POST", "/api/admin/students/check-duplicate", { memberId: fixtures.newMember.id, firstName: "", lastName: identity.childLast, dob: identity.dob })).status, 400);
  const dup = await c("POST", "/api/admin/students/check-duplicate", { memberId: fixtures.newMember.id, firstName: identity.childFirst, lastName: identity.childLast, dob: identity.dob });
  assert.equal(dup.status, 200, JSON.stringify(dup.body));
  assert.equal(dup.body.student.studentCode, fixtures.newMember.studentCode);
  assert.equal(dup.body.student.firstRegistration, false);
  assert.equal(dup.body.currentRegistration.curriculumYear, "2027-2028");
  assert.equal(dup.body.currentRegistration.subjects.length, 1);
  assert.equal(dup.body.currentRegistration.subjects[0].courseLevelId, fixtures.courses.A.levelId);
  const noMatch = await c("POST", "/api/admin/students/check-duplicate", { memberId: fixtures.newMember.id, firstName: identity.childFirst, lastName: identity.childLast, dob: "2012-01-01" });
  assert.equal(noMatch.status, 200);
  assert.deepEqual(noMatch.body, { student: null, currentRegistration: null, possibleDuplicate: null });

  const existingChildBody = (overrides = {}) => ({
    firstName: "Sibling",
    lastName: `Newchild${NAME_SUFFIX}`,
    dob: "2018-03-04",
    grade: "3rd",
    memberId: fixtures.newMember.id,
    memberContextToken: token,
    primaryMemberRole: "mother",
    address: ADDRESS,
    policyAccepted: true,
    enrollments: [{ courseLevelId: fixtures.courses.A.levelId, sectionId: fixtures.courses.A.sectionB }],
    ...overrides,
  });

  // Same student registering again in the same year is rejected.
  const dupe = await c("POST", "/api/admin/students", {
    firstName: identity.childFirst, lastName: identity.childLast, dob: identity.dob, grade: identity.grade,
    memberId: fixtures.newMember.id, memberContextToken: token, primaryMemberRole: "mother",
    address: ADDRESS, policyAccepted: true,
    enrollments: [{ courseLevelId: fixtures.courses.A.levelId, sectionId: fixtures.courses.A.sectionA }],
  });
  assert.equal(dupe.status, 409);
  assert.equal(dupe.body.code, "current-session-exists");

  // Tampered token, wrong address and conflicting primary role are refused.
  assert.equal((await c("POST", "/api/admin/students", existingChildBody({ memberContextToken: token.slice(0, -2) + "xx" }))).status, 401);
  assert.equal((await c("POST", "/api/admin/students", existingChildBody({ address: OTHER_ADDRESS }))).status, 400);
  assert.equal((await c("POST", "/api/admin/students", existingChildBody({ primaryMemberRole: "father" }))).status, 400);

  // A sibling under the same member succeeds and does not add a second membership charge.
  const sibling = await c("POST", "/api/admin/students", existingChildBody());
  assert.equal(sibling.status, 201, JSON.stringify(sibling.body));
  assert.equal(sibling.body.isNewMember, false);
  assert.equal(sibling.body.memberId, fixtures.newMember.id);
  assert.equal(sibling.body.balance.items.filter(i => i.kind === "membership").length, 1);
  assert.equal(sibling.body.balance.items.filter(i => i.kind === "course").length, 1);
  assert.equal(sibling.body.balance.items.filter(i => i.kind === "fee").length, 1);
  assert.equal(sibling.body.balance.total, expectedNewTotalFor("new"));
  fixtures.newSibling = { studentCode: sibling.body.studentCode, studentId: sibling.body.studentId };

  const membershipRows = await q("SELECT * FROM membership_payments WHERE member_id = $1", [fixtures.newMember.id]);
  assert.equal(membershipRows.length, 1);
  // Sibling's own Bag & Supplies fee exists and is pending.
  const [sibEnrollment] = await q("SELECT * FROM enrollments WHERE student_id = $1", [sibling.body.studentId]);
  assert.equal(sibEnrollment.section_id, fixtures.courses.A.sectionB);
  const [sibFee] = await q("SELECT * FROM student_fees WHERE student_id = $1", [sibling.body.studentId]);
  assert.equal(Number(sibFee.amount_due), bagFee);

  function expectedNewTotalFor() {
    return 50 + bagFee + membershipFee;
  }
});

// ── Existing member flows ────────────────────────────────────────────────────

test("existing validated member registers with context token; admin bypasses the public window", async () => {
  const c = fixtures.existClient;
  const member = fixtures.members.exist;
  const address = ADDRESS;
  const validBody = (overrides = {}) => ({
    firstName: "Existing",
    lastName: `Student${NAME_SUFFIX}`,
    dob: "2015-06-15",
    grade: "6th",
    memberId: member.id,
    memberContextToken: member.token,
    primaryMemberRole: "mother",
    address,
    policyAccepted: true,
    enrollments: [{ courseLevelId: fixtures.courses.A.levelId, sectionId: fixtures.courses.A.sectionA }],
    ...overrides,
  });

  // Wrong role for the member (already recorded as mother on the fixture child).
  assert.equal((await c("POST", "/api/admin/students", validBody({ primaryMemberRole: "father" }))).status, 400);
  // Address must match the member record exactly.
  assert.equal((await c("POST", "/api/admin/students", validBody({ address: OTHER_ADDRESS }))).status, 400);
  // Missing / tampered token requires verification.
  assert.equal((await c("POST", "/api/admin/students", validBody({ memberContextToken: undefined }))).status, 401);
  assert.equal((await c("POST", "/api/admin/students", validBody({ memberContextToken: member.token.slice(0, -2) + "xx" }))).status, 401);
  // Token from another member cannot be used with a different member id.
  const advanceLookup = await admin("POST", "/api/admin/members/lookup", { phone: fixtures.members.advance.phone });
  assert.equal(advanceLookup.status, 200, JSON.stringify(advanceLookup.body));
  fixtures.members.advance.token = advanceLookup.body.memberContextToken;
  assert.equal((await admin("POST", "/api/admin/students", validBody({ memberContextToken: fixtures.members.advance.token }))).status, 401);

  const res = await c("POST", "/api/admin/students", validBody());
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.isNewMember, false);
  assert.equal(res.body.memberId, member.id);
  assert.equal(res.body.balance.memberValidated, true);
  assert.equal(res.body.balance.onlinePaymentEligible, true);
  assert.equal(res.body.balance.total, 50 + bagFee);
  assert.deepEqual(res.body.balance.items.map(i => i.kind), ["course", "fee"]);
  for (const item of res.body.balance.items) assert.equal(item.pendingReason, null);
  fixtures.existingStudent = { studentCode: res.body.studentCode, studentId: res.body.studentId };
  const [enrollment] = await q("SELECT * FROM enrollments WHERE student_id = $1", [res.body.studentId]);
  const [fee] = await q("SELECT * FROM student_fees WHERE student_id = $1", [res.body.studentId]);
  fixtures.existingStudent.enrollmentId = enrollment.id;
  fixtures.existingStudent.feeId = fee.id;
  const [student] = await q("SELECT * FROM students WHERE id = $1", [res.body.studentId]);
  assert.equal(student.mother_name, member.name);
  assert.equal(student.mother_phone, member.phone);
  assert.equal(student.mother_email, member.email);
  assert.equal(student.registration_source, "public");

  // Expired and permanent memberships have specific registration rules.
  const expiredLookup = await admin("POST", "/api/admin/members/lookup", { phone: fixtures.members.expired.phone });
  assert.equal(expiredLookup.status, 200);
  assert.equal((await admin("POST", "/api/admin/students", validBody({
    firstName: "ExpiredChild", dob: "2015-06-16", memberId: fixtures.members.expired.id,
    memberContextToken: expiredLookup.body.memberContextToken, address: fixtures.members.expired.address,
  }))).status, 400);

  const permanentLookup = await admin("POST", "/api/admin/members/lookup", { phone: fixtures.members.permanent.phone });
  assert.equal(permanentLookup.status, 200);
  const permanent = await admin("POST", "/api/admin/students", validBody({
    firstName: "PermanentChild", dob: "2015-06-17", memberId: fixtures.members.permanent.id,
    memberContextToken: permanentLookup.body.memberContextToken, address: fixtures.members.permanent.address,
    advanceMembershipRenewal: true,
  }));
  assert.equal(permanent.status, 400);
  assert.match(permanent.body.error, /permanent/i);

  // Closing the public registration window blocks parents but not administrators.
  try {
    await q("UPDATE portal_settings SET value = '2099-01-01' WHERE key = 'registration_open_date'");
    await q("UPDATE portal_settings SET value = '2099-12-31' WHERE key = 'registration_close_date'");
    const closed = await c("POST", "/api/admin/students", validBody({ firstName: "ClosedChild", dob: "2015-06-18" }));
    assert.equal(closed.status, 403);
    assert.match(closed.body.error, /closed/i);

    // Admin registers an advance-renewal child while the public window is closed.
    const advance = fixtures.members.advance;
    const advanceRes = await admin("POST", "/api/admin/students", validBody({
      firstName: "AdvanceChild", dob: "2015-06-19", memberId: advance.id,
      memberContextToken: advance.token, address: advance.address, advanceMembershipRenewal: true,
    }));
    assert.equal(advanceRes.status, 201, JSON.stringify(advanceRes.body));
    assert.equal(advanceRes.body.isNewMember, false);
    assert.equal(advanceRes.body.balance.memberValidated, true);
    assert.equal(advanceRes.body.balance.total, 50 + bagFee + membershipFee);
    const kinds = advanceRes.body.balance.items.map(i => i.kind);
    assert.deepEqual(kinds, ["membership", "course", "fee"]);
    const membershipItem = advanceRes.body.balance.items.find(i => i.kind === "membership");
    assert.match(membershipItem.label, new RegExp(String(CURRENT_YEAR + 1)));
    assert.equal(membershipItem.amountDue, membershipFee);
    assert.equal(membershipItem.pendingReason, null);
    const mpRows = await q("SELECT * FROM membership_payments WHERE member_id = $1 ORDER BY membership_year", [advance.id]);
    assert.equal(mpRows.length, 1);
    assert.equal(mpRows[0].membership_year, CURRENT_YEAR + 1);
    assert.equal(Number(mpRows[0].amount_due), membershipFee);
    assert.equal(mpRows[0].payment_status, "Pending");
    assert.equal(mpRows[0].pending_reason, null);
    fixtures.advanceStudent = { studentCode: advanceRes.body.studentCode, studentId: advanceRes.body.studentId };
  } finally {
    for (const row of savedWindow) {
      await q("UPDATE portal_settings SET value = $1 WHERE key = $2", [row.value, row.key]);
    }
  }
});

// ── Balance, payment choice, online payment gating ───────────────────────────

test("payment balance, temple-desk choice and online intent gating work for parents", async () => {
  const c = fixtures.newClient;
  const memberId = fixtures.newMember.id;
  const studentCode = fixtures.newMember.studentCode;
  const expectedTotal = 50 + bagFee + membershipFee;

  assert.equal((await c("GET", `/api/admin/students/${studentCode}/payment-balance`)).status, 400);
  assert.equal((await anonymous("GET", `/api/admin/students/${studentCode}/payment-balance?memberId=${memberId}`)).status, 401);
  // Another verified member cannot peek at this family's balance: a valid member with no matching
  // registration gets 404, while a caller not allowed to act for that member gets 401.
  assert.equal((await fixtures.existClient("GET", `/api/admin/students/${studentCode}/payment-balance?memberId=${fixtures.members.exist.id}`)).status, 404);
  assert.equal((await c("GET", `/api/admin/students/${studentCode}/payment-balance?memberId=${fixtures.members.exist.id}`)).status, 401);
  assert.equal((await c("GET", `/api/admin/students/GK-NOPE/payment-balance?memberId=${memberId}`)).status, 404);

  const balance = await c("GET", `/api/admin/students/${studentCode}/payment-balance?memberId=${memberId}`);
  assert.equal(balance.status, 200, JSON.stringify(balance.body));
  assert.equal(balance.body.total, expectedTotal);
  assert.equal(balance.body.memberValidated, false);
  assert.equal(balance.body.onlinePaymentEligible, false);
  assert.equal(balance.body.curriculumYear, "2027-2028");
  assert.deepEqual(balance.body.items.map(i => i.kind), ["membership", "course", "fee"]);
  for (const item of balance.body.items) assert.equal(item.pendingReason, "Temple Desk Validation/Payment");

  // Payment choice validation and effect.
  assert.equal((await c("POST", `/api/admin/students/${studentCode}/payment-choice`, { memberId, choice: "temple_desk" }, { origin: "https://evil.example" })).status, 403);
  assert.equal((await c("POST", `/api/admin/students/${studentCode}/payment-choice`, { memberId })).status, 400);
  assert.equal((await c("POST", `/api/admin/students/${studentCode}/payment-choice`, { memberId, choice: "card" })).status, 400);
  assert.equal((await c("POST", `/api/admin/students/${studentCode}/payment-choice`, { memberId: fixtures.members.exist.id, choice: "temple_desk" })).status, 401);
  assert.equal((await anonymous("POST", `/api/admin/students/${studentCode}/payment-choice`, { memberId, choice: "temple_desk" })).status, 401);
  const choice = await c("POST", `/api/admin/students/${studentCode}/payment-choice`, { memberId, choice: "temple_desk" });
  assert.equal(choice.status, 200, JSON.stringify(choice.body));
  assert.equal(choice.body.success, true);
  assert.match(choice.body.paymentStatus, /Temple Desk Validation\/Payment/);
  assert.equal(choice.body.balance.total, expectedTotal);
  for (const item of choice.body.balance.items) assert.equal(item.pendingReason, "Temple Desk Validation/Payment");

  // Online payment is refused for unvalidated new members.
  const notEligible = await c("POST", "/api/payments/create-intent", { studentCode, studentName: "Nikhil", description: "fees" });
  assert.equal(notEligible.status, 403);
  assert.equal(notEligible.body.notEligible, true);

  // Existing verified family: eligible, balance >= $1, placeholder gateway -> 503 notConfigured.
  const existingCode = fixtures.existingStudent.studentCode;
  assert.equal((await fixtures.existClient("POST", "/api/payments/create-intent", { studentCode: existingCode, studentName: "Existing", description: "fees" })).status, 503);
  const eligibleAttempt = await fixtures.existClient("POST", "/api/payments/create-intent", { studentCode: existingCode, studentName: "Existing", description: "fees" });
  assert.equal(eligibleAttempt.body.notConfigured, true);
  // Another member cannot create an intent for this family's student (404 hides existence).
  assert.equal((await c("POST", "/api/payments/create-intent", { studentCode: existingCode, studentName: "x", description: "x" })).status, 404);
  assert.equal((await anonymous("POST", "/api/payments/create-intent", { studentCode: existingCode, studentName: "x", description: "x" })).status, 404);
});

// ── Mark paid at the Temple Desk ─────────────────────────────────────────────

test("Temple Desk mark-paid validates inputs, stamps the receiver, audits, and blocks double payment", async () => {
  const newCode = fixtures.newMember.studentCode;
  const existing = fixtures.existingStudent;
  const existingEnrollmentId = existing.enrollmentId;
  const existingFeeId = existing.feeId;
  const newEnrollmentId = fixtures.newEnrollmentId;
  const newFeeId = fixtures.newFeeId;

  // Only admins can mark paid.
  assert.equal((await fixtures.newClient("POST", `/api/admin/students/${newCode}/mark-paid`, { enrollmentIds: [newEnrollmentId], paymentMethod: "Cash" })).status, 401);
  assert.equal((await anonymous("POST", `/api/admin/students/${newCode}/mark-paid`, { enrollmentIds: [newEnrollmentId], paymentMethod: "Cash" })).status, 401);
  assert.equal((await admin("POST", `/api/admin/students/${newCode}/mark-paid`, { enrollmentIds: [newEnrollmentId], paymentMethod: "Cash" }, { origin: "https://evil.example" })).status, 403);

  // Input validation.
  assert.equal((await admin("POST", `/api/admin/students/${newCode}/mark-paid`, {})).status, 400);
  assert.equal((await admin("POST", `/api/admin/students/${newCode}/mark-paid`, { enrollmentIds: [newEnrollmentId], paymentMethod: "Crypto" })).status, 400);
  assert.equal((await admin("POST", `/api/admin/students/${newCode}/mark-paid`, { enrollmentIds: [newEnrollmentId], paymentMethod: "Cash", paymentDate: "2999-01-01" })).status, 400);
  assert.equal((await admin("POST", `/api/admin/students/${newCode}/mark-paid`, { enrollmentIds: [newEnrollmentId], paymentMethod: "Cash", paymentDate: "not-a-date" })).status, 400);
  assert.equal((await admin("POST", `/api/admin/students/${newCode}/mark-paid`, { enrollmentIds: [999999999], paymentMethod: "Cash" })).status, 400);
  // Enrollment belonging to another student is rejected.
  assert.equal((await admin("POST", `/api/admin/students/${newCode}/mark-paid`, { enrollmentIds: [existingEnrollmentId], paymentMethod: "Cash" })).status, 400);
  assert.equal((await admin("POST", `/api/admin/students/GK-UNKNOWN/mark-paid`, { enrollmentIds: [newEnrollmentId], paymentMethod: "Cash" })).status, 404);

  // Existing family: fee only first leaves the course fee outstanding.
  const feePaid = await admin("POST", `/api/admin/students/${existing.studentCode}/mark-paid`, {
    feeIds: [existingFeeId], paymentMethod: "Cash", receiptId: `R-${TAG}-1`,
  });
  assert.equal(feePaid.status, 200, JSON.stringify(feePaid.body));
  assert.equal(feePaid.body.success, true);
  assert.equal(feePaid.body.amountReceived, bagFee);
  assert.equal(feePaid.body.receivedBy, adminName);
  assert.ok(feePaid.body.receivedAt);
  const [feeRow] = await q("SELECT * FROM student_fees WHERE id = $1", [existingFeeId]);
  assert.equal(feeRow.payment_status, "Paid");
  assert.equal(feeRow.pending_reason, null);
  assert.equal(feeRow.payment_method, "Cash");
  assert.equal(feeRow.receipt_id, `R-${TAG}-1`);
  assert.equal(feeRow.payment_date, TODAY);
  assert.equal(feeRow.received_by_admin_name, adminName);
  assert.ok(feeRow.received_at);

  const midBalance = await fixtures.existClient("GET", `/api/admin/students/${existing.studentCode}/payment-balance?memberId=${fixtures.members.exist.id}`);
  assert.equal(midBalance.body.total, 50);
  assert.deepEqual(midBalance.body.items.map(i => i.kind), ["course"]);

  const coursePaid = await admin("POST", `/api/admin/students/${existing.studentCode}/mark-paid`, {
    enrollmentIds: [existingEnrollmentId], paymentMethod: "Zelle", receiptId: `R-${TAG}-2`, paymentDate: TODAY,
  });
  assert.equal(coursePaid.status, 200, JSON.stringify(coursePaid.body));
  assert.equal(coursePaid.body.amountReceived, 50);
  const zeroBalance = await fixtures.existClient("GET", `/api/admin/students/${existing.studentCode}/payment-balance?memberId=${fixtures.members.exist.id}`);
  assert.equal(zeroBalance.body.total, 0);
  // Paid course rows remain visible for the record with a zero balance; nothing is outstanding.
  assert.deepEqual(zeroBalance.body.items.filter(i => i.balance > 0), []);
  const paidCourseItem = zeroBalance.body.items.find(i => i.kind === "course");
  assert.equal(paidCourseItem.balance, 0);
  assert.equal(paidCourseItem.amountPaid, 50);
  assert.equal(paidCourseItem.pendingReason, null);
  // Nothing left to pay online -> 400 (amount below $1), even for a validated member.
  const nothingDue = await fixtures.existClient("POST", "/api/payments/create-intent", { studentCode: existing.studentCode, studentName: "x", description: "x" });
  assert.equal(nothingDue.status, 400);

  // Re-paying an already paid item is a conflict.
  assert.equal((await admin("POST", `/api/admin/students/${existing.studentCode}/mark-paid`, { enrollmentIds: [existingEnrollmentId], paymentMethod: "Cash" })).status, 409);
  // Cross-student mixed selection rejected atomically (no partial updates).
  assert.equal((await admin("POST", `/api/admin/students/${newCode}/mark-paid`, { enrollmentIds: [newEnrollmentId], feeIds: [existingFeeId], paymentMethod: "Cash" })).status, 400);

  // New unvalidated family: course + fee paid, membership remains pending.
  const newPaid = await admin("POST", `/api/admin/students/${newCode}/mark-paid`, {
    enrollmentIds: [newEnrollmentId], feeIds: [newFeeId], paymentMethod: "Check", receiptId: `R-${TAG}-3`,
  });
  assert.equal(newPaid.status, 200, JSON.stringify(newPaid.body));
  assert.equal(newPaid.body.amountReceived, 50 + bagFee);
  assert.equal(newPaid.body.receivedBy, adminName);
  const afterNew = await fixtures.newClient("GET", `/api/admin/students/${newCode}/payment-balance?memberId=${fixtures.newMember.id}`);
  assert.equal(afterNew.body.total, membershipFee);
  assert.deepEqual(afterNew.body.items.filter(i => i.balance > 0).map(i => i.kind), ["membership"]);
  assert.equal(afterNew.body.items.find(i => i.kind === "membership").pendingReason, "Temple Desk Validation/Payment");
  assert.equal(afterNew.body.items.find(i => i.kind === "course").balance, 0);
  assert.equal(afterNew.body.items.filter(i => i.kind === "fee").length, 0);
  assert.equal((await admin("POST", `/api/admin/students/${newCode}/mark-paid`, { enrollmentIds: [newEnrollmentId], paymentMethod: "Cash" })).status, 409);
  assert.equal((await admin("POST", `/api/admin/students/${newCode}/mark-paid`, { enrollmentIds: [newEnrollmentId], paymentMethod: "Cash" })).status, 409);

  // Audit entry records the receipt and receiver.
  const audit = await q(
    "SELECT * FROM audit_logs WHERE entity_id = $1 AND module_name = 'Student Registration' AND action_type = 'Edit' ORDER BY id DESC LIMIT 1",
    [newCode],
  );
  assert.equal(audit.length, 1);
  const detail = JSON.parse(audit[0].new_value);
  assert.equal(detail.paymentMethod, "Check");
  assert.equal(detail.receiptId, `R-${TAG}-3`);
  assert.equal(detail.receivedBy, adminName);
  assert.equal(detail.amountReceived, 50 + bagFee);
});

// ── Current registration editing and subjects ────────────────────────────────

test("current-registration supports snapshots, add/change modes, section swaps and withdrawals", async () => {
  const c = fixtures.newClient;
  const memberId = fixtures.newMember.id;
  const code = fixtures.newMember.studentCode;
  const existing = fixtures.existingStudent;

  assert.equal((await c("GET", `/api/admin/students/${code}/current-registration`)).status, 400);
  assert.equal((await anonymous("GET", `/api/admin/students/${code}/current-registration?memberId=${memberId}`)).status, 401);
  const summary = await c("GET", `/api/admin/students/${code}/current-registration?memberId=${memberId}`);
  assert.equal(summary.status, 200, JSON.stringify(summary.body));
  assert.equal(summary.body.studentCode, code);
  assert.equal(summary.body.curriculumYear, "2027-2028");
  assert.equal(summary.body.dateSource, "recorded");
  assert.equal(summary.body.subjects.length, 1);
  assert.equal(summary.body.subjects[0].courseLevelId, fixtures.courses.A.levelId);
  assert.equal(summary.body.subjects[0].sectionId, fixtures.courses.A.sectionA);
  assert.equal(summary.body.subjects[0].status, "Enrolled");

  // Public callers cannot edit.
  const validEdit = {
    memberId, mode: "change",
    subjects: [{ courseLevelId: fixtures.courses.A.levelId, sectionId: fixtures.courses.A.sectionA }],
    expectedEnrollments: [{ enrollmentId: fixtures.newEnrollmentId, courseLevelId: fixtures.courses.A.levelId, sectionId: fixtures.courses.A.sectionA }],
  };
  assert.equal((await c("PATCH", `/api/admin/students/${code}/current-registration`, validEdit)).status, 403);
  assert.equal((await anonymous("PATCH", `/api/admin/students/${code}/current-registration`, validEdit)).status, 401);
  assert.equal((await admin("PATCH", `/api/admin/students/${code}/current-registration`, validEdit, { origin: "https://evil.example" })).status, 403);

  // Admin validation.
  assert.equal((await admin("PATCH", `/api/admin/students/${code}/current-registration`, {})).status, 400);
  assert.equal((await admin("PATCH", `/api/admin/students/${code}/current-registration`, { memberId, mode: "replace", subjects: [] })).status, 400);
  assert.equal((await admin("PATCH", `/api/admin/students/${code}/current-registration`, { memberId, mode: "add" })).status, 400);
  assert.equal((await admin("PATCH", `/api/admin/students/${code}/current-registration`, { memberId, mode: "change", subjects: [] })).status, 400);
  assert.equal((await admin("PATCH", `/api/admin/students/${code}/current-registration`, { memberId, mode: "add", subjects: [{ courseLevelId: 0, sectionId: null }] })).status, 400);
  assert.equal((await admin("PATCH", `/api/admin/students/${code}/current-registration`, { memberId, mode: "add", subjects: [{ courseLevelId: fixtures.courses.A.levelId }] })).status, 400);
  assert.equal((await admin("PATCH", `/api/admin/students/${code}/current-registration`, {
    memberId, mode: "change", subjects: validEdit.subjects,
    expectedEnrollments: [{ enrollmentId: 0, courseLevelId: fixtures.courses.A.levelId, sectionId: null }],
  })).status, 400);
  assert.equal((await admin("PATCH", `/api/admin/students/${code}/current-registration`, {
    memberId, mode: "change", subjects: validEdit.subjects,
    expectedEnrollments: [validEdit.expectedEnrollments[0], validEdit.expectedEnrollments[0]],
  })).status, 400);
  assert.equal((await admin("PATCH", `/api/admin/students/${code}/current-registration`, {
    memberId, mode: "change",
    subjects: [{ courseLevelId: fixtures.courses.A.levelId, sectionId: null }, { courseLevelId: fixtures.courses.A.levelId, sectionId: null }],
    expectedEnrollments: validEdit.expectedEnrollments,
  })).status, 400);

  // Stale snapshot.
  assert.equal((await admin("PATCH", `/api/admin/students/${code}/current-registration`, {
    memberId, mode: "change", subjects: validEdit.subjects,
    expectedEnrollments: [{ enrollmentId: fixtures.newEnrollmentId, courseLevelId: fixtures.courses.A.levelId, sectionId: fixtures.courses.A.sectionB }],
  })).status, 409);

  // Add Course G in change mode.
  const change = await admin("PATCH", `/api/admin/students/${code}/current-registration`, {
    memberId, mode: "change",
    subjects: [
      { courseLevelId: fixtures.courses.A.levelId, sectionId: fixtures.courses.A.sectionA },
      { courseLevelId: fixtures.courses.G.levelId, sectionId: fixtures.courses.G.sectionA },
    ],
    expectedEnrollments: validEdit.expectedEnrollments,
  });
  assert.equal(change.status, 200, JSON.stringify(change.body));
  assert.equal(change.body.subjects.length, 2);
  const gSubject = change.body.subjects.find(s => s.courseLevelId === fixtures.courses.G.levelId);
  assert.equal(gSubject.status, "Enrolled");
  assert.equal(gSubject.sectionId, fixtures.courses.G.sectionA);
  const [gPayment] = await q("SELECT * FROM payments WHERE enrollment_id = $1", [gSubject.enrollmentId]);
  assert.equal(Number(gPayment.amount_due), 25);
  assert.equal(gPayment.payment_status, "Pending");
  assert.equal(gPayment.pending_reason, "Temple Desk Validation/Payment");

  // Snapshot changed -> old expected list is now stale.
  assert.equal((await admin("PATCH", `/api/admin/students/${code}/current-registration`, {
    memberId, mode: "change",
    subjects: [{ courseLevelId: fixtures.courses.A.levelId, sectionId: fixtures.courses.A.sectionA }],
    expectedEnrollments: validEdit.expectedEnrollments,
  })).status, 409);

  // Swap section for A (no new payment) and keep G.
  const latestExpected = [
    { enrollmentId: fixtures.newEnrollmentId, courseLevelId: fixtures.courses.A.levelId, sectionId: fixtures.courses.A.sectionA },
    { enrollmentId: gSubject.enrollmentId, courseLevelId: fixtures.courses.G.levelId, sectionId: fixtures.courses.G.sectionA },
  ];
  const swapped = await admin("PATCH", `/api/admin/students/${code}/current-registration`, {
    memberId, mode: "change",
    subjects: [
      { courseLevelId: fixtures.courses.A.levelId, sectionId: fixtures.courses.A.sectionB },
      { courseLevelId: fixtures.courses.G.levelId, sectionId: fixtures.courses.G.sectionA },
    ],
    expectedEnrollments: latestExpected,
  });
  assert.equal(swapped.status, 200, JSON.stringify(swapped.body));
  const aSubject = swapped.body.subjects.find(s => s.courseLevelId === fixtures.courses.A.levelId);
  assert.equal(aSubject.sectionId, fixtures.courses.A.sectionB);
  const aPayments = await q("SELECT * FROM payments WHERE enrollment_id = $1", [fixtures.newEnrollmentId]);
  assert.equal(aPayments.length, 1);
  assert.equal(aPayments[0].payment_status, "Paid");
  const [aEnrollment] = await q("SELECT section_id FROM enrollments WHERE id = $1", [fixtures.newEnrollmentId]);
  assert.equal(aEnrollment.section_id, fixtures.courses.A.sectionB);

  // Removing G withdraws it; its unpaid course payment no longer counts in the balance.
  const latest = [
    { enrollmentId: fixtures.newEnrollmentId, courseLevelId: fixtures.courses.A.levelId, sectionId: fixtures.courses.A.sectionB },
    { enrollmentId: gSubject.enrollmentId, courseLevelId: fixtures.courses.G.levelId, sectionId: fixtures.courses.G.sectionA },
  ];
  const removed = await admin("PATCH", `/api/admin/students/${code}/current-registration`, {
    memberId, mode: "change",
    subjects: [{ courseLevelId: fixtures.courses.A.levelId, sectionId: fixtures.courses.A.sectionB }],
    expectedEnrollments: latest,
  });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  const gAfter = removed.body.subjects.find(s => s.courseLevelId === fixtures.courses.G.levelId);
  assert.equal(gAfter.status, "Withdrawn");
  const balance = await c("GET", `/api/admin/students/${code}/payment-balance?memberId=${memberId}`);
  assert.equal(balance.body.total, membershipFee);
  assert.deepEqual(balance.body.items.filter(i => i.balance > 0).map(i => i.kind), ["membership"]);
  assert.equal(balance.body.items.some(i => i.label.includes("Course G")), false);

  // Add mode appends a new subject.
  const addMode = await admin("PATCH", `/api/admin/students/${code}/current-registration`, {
    memberId, mode: "add",
    subjects: [{ courseLevelId: fixtures.courses.B.levelId, sectionId: fixtures.courses.B.sectionA }],
  });
  assert.equal(addMode.status, 200, JSON.stringify(addMode.body));
  const bSubject = addMode.body.subjects.find(s => s.courseLevelId === fixtures.courses.B.levelId);
  assert.equal(bSubject.status, "Enrolled");
  const [bPayment] = await q("SELECT * FROM payments WHERE enrollment_id = $1", [bSubject.enrollmentId]);
  assert.equal(Number(bPayment.amount_due), 30);
  fixtures.currentBEnrollmentId = bSubject.enrollmentId;

  // Existing student's current registration is readable too.
  const existingSummary = await admin("GET", `/api/admin/students/${existing.studentCode}/current-registration?memberId=${fixtures.members.exist.id}`);
  assert.equal(existingSummary.status, 200);
  assert.equal(existingSummary.body.subjects.length, 1);
});

test("admin subjects replacement requires a reason, uses snapshots, and reuses withdrawn payments", async () => {
  const code = fixtures.newMember.studentCode;
  const enrollmentA = { enrollmentId: fixtures.newEnrollmentId, courseLevelId: fixtures.courses.A.levelId, sectionId: fixtures.courses.A.sectionB };
  const enrollmentB = { enrollmentId: fixtures.currentBEnrollmentId, courseLevelId: fixtures.courses.B.levelId, sectionId: fixtures.courses.B.sectionA };
  const desired = [
    { courseLevelId: fixtures.courses.A.levelId, sectionId: fixtures.courses.A.sectionA },
    { courseLevelId: fixtures.courses.B.levelId, sectionId: fixtures.courses.B.sectionB },
  ];
  assert.equal((await fixtures.newClient("PATCH", `/api/admin/students/${code}/subjects`, { subjects: desired, expectedEnrollments: [], reason: "x" })).status, 401);
  assert.equal((await anonymous("PATCH", `/api/admin/students/${code}/subjects`, { subjects: desired, expectedEnrollments: [], reason: "x" })).status, 401);
  assert.equal((await admin("PATCH", `/api/admin/students/${code}/subjects`, { subjects: desired, expectedEnrollments: [enrollmentA, enrollmentB] }, { origin: "https://evil.example" })).status, 403);
  assert.equal((await admin("PATCH", `/api/admin/students/${code}/subjects`, {})).status, 400);
  assert.equal((await admin("PATCH", `/api/admin/students/${code}/subjects`, { subjects: desired, expectedEnrollments: [enrollmentA, enrollmentB] })).status, 400);
  assert.equal((await admin("PATCH", `/api/admin/students/${code}/subjects`, {
    subjects: [{ courseLevelId: fixtures.courses.A.levelId, sectionId: null }],
    expectedEnrollments: [enrollmentA], reason: "   ",
  })).status, 400);
  assert.equal((await admin("PATCH", `/api/admin/students/${code}/subjects`, {
    subjects: desired, expectedEnrollments: [enrollmentA, enrollmentA], reason: "dupe expected",
  })).status, 400);
  assert.equal((await admin("PATCH", `/api/admin/students/${code}/subjects`, {
    subjects: [{ courseLevelId: fixtures.courses.A.levelId, sectionId: null }, { courseLevelId: fixtures.courses.A.levelId, sectionId: null }],
    expectedEnrollments: [enrollmentA], reason: "dupe subjects",
  })).status, 400);
  // Stale snapshot conflict.
  assert.equal((await admin("PATCH", `/api/admin/students/${code}/subjects`, {
    subjects: desired,
    expectedEnrollments: [{ ...enrollmentA, sectionId: fixtures.courses.A.sectionA }, enrollmentB],
    reason: "stale snapshot",
  })).status, 409);

  const updated = await admin("PATCH", `/api/admin/students/${code}/subjects`, {
    subjects: desired, expectedEnrollments: [enrollmentA, enrollmentB], reason: `Replace ${TAG}`,
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  assert.equal(updated.body.success, true);
  assert.equal(updated.body.enrollments.length, 2);
  const rows = await q(
    `SELECT e.id, e.status, e.section_id, e.course_level_id FROM enrollments e
     JOIN student_registrations r ON r.id = e.registration_id
     JOIN students s ON s.id = r.student_id
     WHERE s.student_code = $1 AND e.status = 'Enrolled' ORDER BY e.id`, [code]);
  assert.equal(rows.length, 2);
  assert.equal(rows.find(r => r.course_level_id === fixtures.courses.A.levelId).section_id, fixtures.courses.A.sectionA);
  assert.equal(rows.find(r => r.course_level_id === fixtures.courses.B.levelId).section_id, fixtures.courses.B.sectionB);

  const audit = await q(
    "SELECT * FROM audit_logs WHERE entity_id = $1 AND module_name = 'Student Registration' ORDER BY id DESC LIMIT 1", [code]);
  assert.equal(audit.length, 1);
  const detail = JSON.parse(audit[0].new_value);
  assert.equal(detail.reason, `Replace ${TAG}`);
  assert.equal(audit[0].action_type, "Edit");
});

test("subjects cannot be added to a student who is not registered for the current year", async () => {
  const code = `${TAG}-lastyear`;
  const studentId = await id(
    "INSERT INTO students (student_code, name, member_id, primary_member_role, dob, curriculum_year) VALUES ($1, 'Last Year Child', $2, 'mother', '2016-03-03', '2026-2027')",
    [code, fixtures.members.exist.id]);
  await q("INSERT INTO student_registrations (student_id, curriculum_year, registered_at, date_provenance) VALUES ($1, '2026-2027', '2026-08-20', 'recorded')", [studentId]);
  const add = () => admin("PATCH", `/api/admin/students/${code}/subjects`, {
    subjects: [{ courseLevelId: fixtures.courses.A.levelId, sectionId: null }], expectedEnrollments: [], reason: "Add a subject",
  });
  const listed = async studentCode => (await admin("GET", "/api/admin/students")).body.find(s => s.id === studentCode);

  for (const profileYear of ["2026-2027", "2027-2028"]) {
    await q("UPDATE students SET curriculum_year = $2 WHERE id = $1", [studentId, profileYear]);
    const refused = await add();
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.match(refused.body.error, /not registered for 2027-2028/);
  }
  assert.deepEqual(await q("SELECT id FROM enrollments WHERE student_id = $1", [studentId]), []);
  assert.equal((await listed(code)).registeredThisYear, false);
  assert.equal((await listed(code)).registrationYear, "2027-2028");
  assert.equal((await listed(fixtures.newMember.studentCode)).registeredThisYear, true);

  // Once registered for the year, a subject can be added and is listed.
  await q("INSERT INTO student_registrations (student_id, curriculum_year, registered_at, date_provenance) VALUES ($1, '2027-2028', '2026-12-01', 'recorded')", [studentId]);
  assert.equal((await add()).status, 200);
  assert.equal((await listed(code)).courseLevelId, fixtures.courses.A.levelId);
});

// ── Registration rules: duplicates, class size, returning students, level changes ─────────────

// Signs a new member fixture in and returns a function that registers a child for them.
async function familyFor(key, extra) {
  const member = await createMember(key, `${key} Parent`, extra);
  const c = client();
  const body = { phone: member.phone, memberType: "existing" };
  assert.equal((await verifyMember(c, body, (await requestMemberCode(c, body)).code)).status, 200);
  const lookup = await c("POST", "/api/admin/members/lookup", { phone: member.phone });
  assert.equal(lookup.status, 200, JSON.stringify(lookup.body));
  const register = (overrides = {}, call = c) => call("POST", "/api/admin/students", {
    firstName: "Rule", lastName: `Child${key}${NAME_SUFFIX}`, dob: "2015-05-05", grade: "6th",
    memberId: member.id, memberContextToken: lookup.body.memberContextToken, primaryMemberRole: "mother",
    address: ADDRESS, policyAccepted: true,
    enrollments: [{ courseLevelId: fixtures.courses.G.levelId, sectionId: null }], ...overrides,
  });
  return { member, c, register };
}

test("student and parent details are checked on the server", async () => {
  const { register } = await familyFor("checks");
  for (const overrides of [
    { firstName: "Asha2" }, { firstName: "@@@" }, { firstName: "<b>Asha</b>" }, { firstName: "Asha😀" }, { firstName: 12345 },
    { lastName: "A".repeat(3000) }, { grade: "" }, { grade: "99th" }, { fatherName: "<i>X</i>" }, { fatherPhone: "123" }, { fatherEmail: "nope" },
  ]) {
    const refused = await register(overrides);
    assert.equal(refused.status, 400, `${JSON.stringify(overrides).slice(0, 60)} → ${refused.status}`);
  }
  // An India mobile is fine for the other parent, and the enrollment date is always today.
  const saved = await register({
    firstName: "José", fatherName: "Ravi O'Neil", fatherPhone: "+91 98123 45670", fatherEmail: "Ravi@Example.com",
    enrollments: [{ courseLevelId: fixtures.courses.G.levelId, sectionId: null, enrollDate: "1990-01-01" }],
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const [row] = await q("SELECT s.father_phone, s.father_email, e.enroll_date FROM students s JOIN enrollments e ON e.student_id = s.id WHERE s.id = $1", [saved.body.studentId]);
  assert.deepEqual([row.father_phone, row.father_email], ["919812345670", "ravi@example.com"]);
  assert.ok(row.enroll_date.startsWith("20") && row.enroll_date > "2026");
});

test("a child already on file under another member is stopped and reported to staff", async () => {
  const mother = await familyFor("dupmother");
  const father = await familyFor("dupfather");
  const child = { firstName: "Same", lastName: `Kid${NAME_SUFFIX}`, dob: "2014-09-09" };
  const first = await mother.register(child);
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const again = { ...child, firstName: "  SAME " };
  const check = await father.c("POST", "/api/admin/students/check-duplicate", { memberId: father.member.id, ...again });
  assert.equal(check.status, 200);
  assert.match(check.body.possibleDuplicate, /already on file/);
  const refused = await father.register({ ...again, primaryMemberRole: "father" });
  assert.deepEqual([refused.status, refused.body.code], [409, "possible-duplicate"]);
  // The parent is not told whose membership it is; staff are, once.
  for (const text of [check.body.possibleDuplicate, refused.body.error]) assert.doesNotMatch(text, new RegExp(`dupmother|${first.body.studentCode}`));
  const tasks = await q("SELECT description FROM admin_tasks WHERE title = $1", [`Possible duplicate student: ${first.body.studentCode}`]);
  assert.equal(tasks.length, 1);
  assert.match(tasks[0].description, /dupmother/);
  await q("DELETE FROM admin_tasks WHERE title = $1", [`Possible duplicate student: ${first.body.studentCode}`]);
  // A parent cannot confirm it is a different child; staff can.
  assert.equal((await father.register({ ...again, primaryMemberRole: "father", allowPossibleDuplicate: true })).status, 409);
  const staff = await father.register({ ...again, primaryMemberRole: "father" }, admin);
  assert.equal(staff.status, 409);
  assert.match(staff.body.error, new RegExp(first.body.studentCode));
  assert.equal((await father.register({ ...again, primaryMemberRole: "father", allowPossibleDuplicate: true }, admin)).status, 201);
});

test("a full level is closed to parents and staff, even when two families submit together", async () => {
  const course = await createCourse("full", { name: "Course Full", fee: 20, levels: 2 });
  await q("UPDATE course_sections SET capacity = 1 WHERE id = $1", [course.sectionA]);
  await q("UPDATE course_sections SET status = 'Inactive' WHERE id = $1", [course.sectionB]);
  const [one, two] = [await familyFor("fullone"), await familyFor("fulltwo")];
  const pick = levelId => ({ enrollments: [{ courseLevelId: levelId, sectionId: null }] });
  const results = await Promise.all([one.register(pick(course.levelId)), two.register(pick(course.levelId))]);
  assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
  assert.match(results.find(r => r.status === 409).body.error, /is full \(1 of 1/);
  const meta = (await admin("GET", "/api/admin/students/meta")).body.courses.find(c => c.id === course.courseId);
  assert.deepEqual(meta.levels.map(l => l.full), [true, false]);

  const loser = results[0].status === 201 ? two : one;
  const other = await loser.register(pick(course.level2));
  assert.equal(other.status, 201, JSON.stringify(other.body));
  const [row] = await q("SELECT id FROM enrollments WHERE student_id = $1", [other.body.studentId]);
  const move = await admin("PATCH", `/api/admin/students/${other.body.studentCode}/subjects`, {
    subjects: [{ courseLevelId: course.levelId, sectionId: null }],
    expectedEnrollments: [{ enrollmentId: row.id, courseLevelId: course.level2, sectionId: null }], reason: "Move",
  });
  assert.equal(move.status, 409);
});

test("a course payment follows the student to another level, and one course must remain", async () => {
  const { register, member } = await familyFor("moves");
  const { levelId, level2 } = fixtures.courses.A;
  const joined = await register({ enrollments: [{ courseLevelId: levelId, sectionId: null }] });
  assert.equal(joined.status, 201, JSON.stringify(joined.body));
  await q("UPDATE payments SET amount_paid = amount_due, payment_status = 'Paid' WHERE enrollment_id IN (SELECT id FROM enrollments WHERE student_id = $1)", [joined.body.studentId]);
  const current = async () => (await q("SELECT id, course_level_id FROM enrollments WHERE student_id = $1 AND status = 'Enrolled'", [joined.body.studentId]))
    .map(row => ({ enrollmentId: row.id, courseLevelId: row.course_level_id, sectionId: null }));
  const code = joined.body.studentCode;
  const bySubjects = async levels => admin("PATCH", `/api/admin/students/${code}/subjects`, {
    subjects: levels.map(id => ({ courseLevelId: id, sectionId: null })), expectedEnrollments: await current(), reason: "Level change",
  });
  const byRegistration = async levels => admin("PATCH", `/api/admin/students/${code}/current-registration`, {
    memberId: member.id, mode: "change", subjects: levels.map(id => ({ courseLevelId: id, sectionId: null })), expectedEnrollments: await current(),
  });
  const payments = () => q("SELECT p.payment_status, e.course_level_id, e.status FROM payments p JOIN enrollments e ON e.id = p.enrollment_id WHERE e.student_id = $1", [joined.body.studentId]);
  // Level 1 → 2 → 1 → 2 with both staff screens: always the one paid course fee.
  for (const [change, level] of [[bySubjects, level2], [bySubjects, levelId], [byRegistration, level2]]) {
    const moved = await change([level]);
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.deepEqual(await payments(), [{ payment_status: "Paid", course_level_id: level, status: "Enrolled" }]);
  }
  for (const change of [bySubjects, byRegistration]) {
    const emptied = await change([]);
    assert.equal(emptied.status, 400);
    assert.match(emptied.body.error, /at least one course/);
  }
  assert.equal((await current()).length, 1);
});

test("a returning student is updated, made active and not charged as new", async () => {
  const { register, member } = await familyFor("returns");
  const lastName = `Return${NAME_SUFFIX}`;
  const studentId = await id(
    `INSERT INTO students (student_code, name, member_id, primary_member_role, dob, is_new_student, is_active, father_name, father_phone, father_email)
     VALUES ($1, $2, $3, 'mother', '2015-05-05', false, false, 'Ravi Old', '6145550100', 'old@example.com')`,
    [`${TAG}-returns`, `Rule ${lastName}`, member.id]);
  // A subject left over from before registrations were recorded.
  const leftover = await id("INSERT INTO enrollments (student_id, course_level_id, status, enroll_date) VALUES ($1, $2, 'Enrolled', '2026-01-01')", [studentId, fixtures.courses.B.levelId]);
  const result = await register({ lastName, fatherPhone: "(614) 555-0199", volunteerParent: true, volunteerArea: "Kitchen" });
  assert.equal(result.status, 201, JSON.stringify(result.body));
  assert.equal(result.body.studentId, studentId);
  assert.deepEqual(result.body.balance.items.map(i => i.kind), ["course"]); // no Bag & Supplies fee
  const [row] = await q("SELECT * FROM students WHERE id = $1", [studentId]);
  assert.deepEqual(
    [row.is_active, row.father_name, row.father_phone, row.father_email, row.volunteer_parent, row.volunteer_area],
    [true, "Ravi Old", "6145550199", "old@example.com", true, "Kitchen"]); // blank boxes keep what is on file
  assert.equal((await q("SELECT status FROM enrollments WHERE id = $1", [leftover]))[0].status, "Withdrawn");
});

test("renewing a membership keeps the date the member joined", async () => {
  const { id: memberId } = fixtures.members.expired;
  const joined = () => q("SELECT created_at::text AS joined, membership_year FROM members WHERE id = $1", [memberId]);
  const [before] = await joined();
  assert.equal((await admin("PATCH", `/api/admin/members/${memberId}/renew`, {})).status, 200);
  assert.deepEqual((await joined())[0], { joined: before.joined, membership_year: CURRENT_YEAR });
});

// ── Student record maintenance endpoints ─────────────────────────────────────

test("student edit, status, bulk status, payment/fee/section endpoints enforce validation and permissions", async () => {
  const code = fixtures.newMember.studentCode;
  assert.equal((await anonymous("PATCH", `/api/admin/students/${code}`, { grade: "6th" })).status, 401);
  assert.equal((await admin("PATCH", `/api/admin/students/${code}`, {})).status, 400);
  assert.equal((await admin("PATCH", "/api/admin/students/GK-NOPE", { grade: "6th" })).status, 404);
  const edited = await admin("PATCH", `/api/admin/students/${code}`, { grade: "6th", fatherName: "Test Father" });
  assert.equal(edited.status, 200);
  const [studentRow] = await q("SELECT grade, father_name FROM students WHERE student_code = $1", [code]);
  assert.equal(studentRow.grade, "6th");
  assert.equal(studentRow.father_name, "Test Father");

  assert.equal((await anonymous("PATCH", `/api/admin/students/${code}/status`, { isActive: false })).status, 401);
  assert.equal((await admin("PATCH", "/api/admin/students/GK-NOPE/status", { isActive: false })).status, 404);
  assert.equal((await admin("PATCH", `/api/admin/students/${code}/status`, { isActive: false })).status, 200);
  assert.equal((await q("SELECT is_active FROM students WHERE student_code = $1", [code]))[0].is_active, false);
  assert.equal((await admin("PATCH", `/api/admin/students/${code}/status`, { isActive: true })).status, 200);

  // Bulk status.
  assert.equal((await anonymous("PATCH", "/api/admin/students/bulk/status", { codes: [code], isActive: false })).status, 401);
  assert.equal((await admin("PATCH", "/api/admin/students/bulk/status", { codes: [], isActive: false })).status, 400);
  const bulk = await admin("PATCH", "/api/admin/students/bulk/status", { codes: [code], isActive: false });
  assert.equal(bulk.status, 200);
  assert.equal(bulk.body.success, true);
  assert.equal((await q("SELECT is_active FROM students WHERE student_code = $1", [code]))[0].is_active, false);
  assert.equal((await admin("PATCH", "/api/admin/students/bulk/status", { codes: [code], isActive: true })).status, 200);

  // Payment edit endpoint validations.
  assert.equal((await anonymous("PATCH", `/api/admin/students/payments/${fixtures.newEnrollmentId}`, { amountDue: 50 })).status, 401);
  assert.equal((await admin("PATCH", `/api/admin/students/payments/${fixtures.newEnrollmentId}`, { amountDue: 50 }, { origin: "https://evil.example" })).status, 403);
  assert.equal((await admin("PATCH", `/api/admin/students/payments/${fixtures.newEnrollmentId}`, {})).status, 400);
  assert.equal((await admin("PATCH", "/api/admin/students/payments/999999999", { amountDue: 50 })).status, 404);

  // Fee edit endpoint validations.
  assert.equal((await anonymous("PATCH", `/api/admin/students/fees/${fixtures.newFeeId}`, { amountPaid: 11 })).status, 401);
  assert.equal((await admin("PATCH", `/api/admin/students/fees/${fixtures.newFeeId}`, { amountPaid: 11 }, { origin: "https://evil.example" })).status, 403);
  assert.equal((await admin("PATCH", "/api/admin/students/fees/999999999", { amountPaid: 11 })).status, 404);

  // Section assignment endpoint validations and effect.
  assert.equal((await anonymous("PATCH", `/api/admin/students/enrollments/${fixtures.newEnrollmentId}/section`, { sectionId: null })).status, 401);
  assert.equal((await admin("PATCH", "/api/admin/students/enrollments/not-a-number/section", { sectionId: null })).status, 400);
  assert.equal((await admin("PATCH", `/api/admin/students/enrollments/${fixtures.newEnrollmentId}/section`, {})).status, 400);
  assert.equal((await admin("PATCH", "/api/admin/students/enrollments/${fixtures.newEnrollmentId}/section", { sectionId: -1 })).status, 400);
  assert.equal((await admin("PATCH", "/api/admin/students/enrollments/999999999/section", { sectionId: null })).status, 404);
  const sectionChange = await admin("PATCH", `/api/admin/students/enrollments/${fixtures.newEnrollmentId}/section`, { sectionId: fixtures.courses.A.sectionB });
  assert.equal(sectionChange.status, 200, JSON.stringify(sectionChange.body));
  assert.equal((await q("SELECT section_id FROM enrollments WHERE id = $1", [fixtures.newEnrollmentId]))[0].section_id, fixtures.courses.A.sectionB);

  // Duplicates listing and unlinked count are available to admins.
  assert.equal((await anonymous("GET", "/api/admin/students/duplicates")).status, 401);
  assert.equal((await admin("GET", "/api/admin/students/duplicates")).status, 200);
  assert.equal((await anonymous("GET", "/api/admin/students/unlinked-count")).status, 401);
  const unlinked = await admin("GET", "/api/admin/students/unlinked-count");
  assert.equal(unlinked.status, 200);
  assert.equal(typeof unlinked.body.unlinkedCount, "number");
  const meta = await anonymous("GET", "/api/admin/students/meta");
  assert.equal(meta.status, 200);
  assert.ok(Array.isArray(meta.body.courses));
  assert.equal("nextCode" in meta.body, false, "the next student ID is not public");
});
