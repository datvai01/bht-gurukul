/**
 * Integration tests for membership types and fees, the member form, linked deletes and the bulk
 * update workbook, against a running API that uses MEMBER_EMAIL_PROVIDER=console.
 *
 *   DATABASE_URL=… TEST_BASE_URL=http://localhost:3001 API_LOG_FILE=../../../api-dev.log \
 *     node --test artifacts/api-server/test/member-records.integration.mjs
 *
 * Test records are created and removed; the registration fee settings are restored.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(new URL("../package.json", import.meta.url));
const pg = createRequire(new URL("../../../lib/db/package.json", import.meta.url))("pg");
const ExcelJS = require("exceljs");

const BASE = process.env.TEST_BASE_URL ?? "http://localhost:3001";
const LOG = process.env.API_LOG_FILE ?? new URL("../../../../api-dev.log", import.meta.url).pathname;
const ADMIN_PASSWORD = process.env.TEST_ADMIN_PASSWORD ?? "JaiHanuman2026$"; // local development default
const TAG = `rectest${Date.now().toString(36)}`;
const STARTED = new Date();
const YEAR = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric" }).format(new Date()));
const FEE_KEYS = ["stripe_membership_fee", "registration_membership_tier_id"];

const db = new pg.Client(process.env.DATABASE_URL);
const q = async (sql, params) => (await db.query(sql, params)).rows;

function client() {
  const cookies = {};
  return async function call(method, path, body, { raw = false } = {}) {
    const binary = Buffer.isBuffer(body);
    const response = await fetch(BASE + path, {
      method,
      headers: {
        "Content-Type": binary ? "application/octet-stream" : "application/json", Origin: BASE,
        Cookie: Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; "),
      },
      body: body === undefined ? undefined : binary ? body : JSON.stringify(body),
    });
    for (const header of response.headers.getSetCookie()) {
      const [pair] = header.split(";");
      const index = pair.indexOf("=");
      if (/Max-Age=0/.test(header)) delete cookies[pair.slice(0, index)]; else cookies[pair.slice(0, index)] = pair.slice(index + 1);
    }
    if (raw) return { status: response.status, body: Buffer.from(await response.arrayBuffer()) };
    return { status: response.status, body: await response.json().catch(() => ({})) };
  };
}
const admin = client();
const anonymous = client();

function latestAdminCode() {
  const lines = readFileSync(LOG, "utf8").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].includes("DEV: admin login verification code")) return lines.slice(i, i + 4).join("\n").match(/code[^:]*:\s*\S*"(\d{6})"/)?.[1];
  }
  return undefined;
}

let nextPhone = 100;
const phone = () => `7405558${nextPhone++}`;
const person = (firstName, extra = {}) => ({ firstName, lastName: `Bulk${TAG.replace(/\d/g, "")}`, email: `${firstName}.${TAG}@example.com`.toLowerCase(), phone: phone(), ...extra });
async function addMember(firstName, extra) {
  const { status, body } = await admin("POST", "/api/admin/members", person(firstName, extra));
  assert.equal(status, 201, JSON.stringify(body));
  return body;
}
let nextStudent = 1;
async function addStudent(memberId, name, role = "mother") {
  const code = `${TAG}-${nextStudent++}`;
  await q("INSERT INTO students (student_code, name, member_id, primary_member_role, dob, grade) VALUES ($1, $2, $3, $4, '2015-04-02', '4th')", [code, `${name} ${TAG}`, memberId, role]);
  return code;
}
const exists = async (table, id) => (await q(`SELECT 1 FROM ${table} WHERE id = $1`, [id])).length === 1;

let savedSettings;
const types = {};
before(async () => {
  await db.connect();
  savedSettings = await q("SELECT key, value FROM portal_settings WHERE key = ANY($1)", [FEE_KEYS]);
  await q("DELETE FROM member_access_challenges WHERE phone_hash LIKE 'admin-login:%'");
  const loggedCount = () => readFileSync(LOG, "utf8").split("DEV: admin login verification code").length;
  const seen = loggedCount();
  const login = await admin("POST", "/api/auth/admin-login", { credential: "admin@gurukul.org", secret: ADMIN_PASSWORD });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  // The API may take a moment to log this sign-in's code; an earlier code would be refused.
  for (let i = 0; i < 60 && loggedCount() === seen; i++) await new Promise(r => setTimeout(r, 100));
  await new Promise(r => setTimeout(r, 200));
  const verify = await admin("POST", "/api/auth/admin-login/verify", { code: latestAdminCode() });
  assert.equal(verify.status, 200, JSON.stringify(verify.body));
  for (const [key, data] of Object.entries({
    family: { name: `${TAG} Family`, category: "annual", fee: 120 },
    unpriced: { name: `${TAG} Unpriced`, category: "annual", fee: null },
    donor: { name: `${TAG} Donor`, category: "lifetime", fee: 5000, payableWithinYears: 5 },
  })) {
    const { status, body } = await admin("POST", "/api/admin/membership-tiers", data);
    assert.equal(status, 201, JSON.stringify(body));
    types[key] = body.tiers.find(type => type.name === data.name);
  }
});

after(async () => {
  await q("DELETE FROM students WHERE student_code LIKE $1 OR member_id IN (SELECT id FROM members WHERE email LIKE $2)", [`${TAG}-%`, `%.${TAG}@example.com`]);
  await q("DELETE FROM members WHERE email LIKE $1", [`%.${TAG}@example.com`]);
  await q("DELETE FROM portal_settings WHERE key = ANY($1)", [FEE_KEYS]);
  for (const row of savedSettings) await q("INSERT INTO portal_settings (key, value) VALUES ($1, $2)", [row.key, row.value]);
  await q("DELETE FROM membership_tiers WHERE name LIKE $1", [`${TAG}%`]);
  await q("DELETE FROM audit_logs WHERE created_at >= $1 AND module_name IN ('Member Management', 'Settings Management')", [STARTED]);
  await admin("POST", "/api/auth/admin-logout");
  await db.end();
});

test("only an admin can use fees, delete or bulk update", async () => {
  assert.equal((await anonymous("GET", "/api/admin/membership-tiers")).status, 401);
  assert.equal((await anonymous("PUT", "/api/admin/membership-tiers/registration", { tierId: types.family.id })).status, 401);
  assert.equal((await anonymous("POST", "/api/admin/records/delete-preview", { memberIds: [1] })).status, 401);
  assert.equal((await anonymous("POST", "/api/admin/records/delete", { memberIds: [1], confirmation: "x" })).status, 401);
  assert.equal((await anonymous("POST", "/api/admin/records/bulk/file", {})).status, 401);
  assert.equal((await anonymous("POST", "/api/admin/records/bulk/preview", Buffer.from("x"))).status, 401);
});

test("membership types are validated and the registration fee follows the chosen type", async () => {
  assert.equal((await admin("POST", "/api/admin/membership-tiers", { name: `${TAG} family`, category: "annual", fee: 1 })).status, 409);
  assert.equal((await admin("POST", "/api/admin/membership-tiers", { name: `${TAG} Bad`, category: "annual", fee: -5 })).status, 400);
  assert.equal((await admin("PUT", "/api/admin/membership-tiers/registration", { tierId: types.unpriced.id })).status, 400);
  assert.equal((await admin("PUT", "/api/admin/membership-tiers/registration", { tierId: types.donor.id })).status, 400);
  const chosen = await admin("PUT", "/api/admin/membership-tiers/registration", { tierId: types.family.id });
  assert.equal(chosen.body.registrationFee, 120);
  assert.equal((await anonymous("GET", "/api/settings")).body.stripe_membership_fee, "120");

  const raised = await admin("PUT", `/api/admin/membership-tiers/${types.family.id}`, { name: types.family.name, category: "annual", fee: 130 });
  assert.equal(raised.body.registrationFee, 130);
  assert.equal((await anonymous("GET", "/api/settings")).body.stripe_membership_fee, "130");
  // The type new members get cannot lose its fee or be deleted.
  assert.equal((await admin("PUT", `/api/admin/membership-tiers/${types.family.id}`, { name: types.family.name, category: "annual", fee: null })).status, 409);
  assert.equal((await admin("DELETE", `/api/admin/membership-tiers/${types.family.id}`)).status, 409);

  assert.equal((await admin("PUT", "/api/admin/membership-tiers/registration", { tierId: null, fixedFee: 99.5 })).body.registrationFee, 99.5);
  assert.equal((await anonymous("GET", "/api/settings")).body.stripe_membership_fee, "99.5");
});

test("the member form stores every paper form field and reports each problem", async () => {
  const member = await addMember("Full", {
    employer: "OhioHealth", tierId: types.donor.id, membershipYear: 2020, membershipStartDate: "2019-04-14",
    addressLine1: "123 Maple Dr", addressLine2: "Apt 4", city: "Powell", state: "oh", postalCode: "43065",
    spouseFirstName: "Rahul", spouseLastName: "Bulk", spouseEmail: "Rahul@Example.com", spousePhone: "+91 98765 43210",
    pledgeAmount: "5000", bylawsAffirmed: true, affirmationSignature: "Full Bulk", affirmationDate: "2026-01-10",
  });
  const { body } = await admin("GET", `/api/admin/members/${member.id}`);
  assert.equal(body.address, "123 Maple Dr, Apt 4, Powell, OH 43065");
  assert.equal(body.membershipYear, 2099); // permanent types never expire
  assert.equal(body.spousePhone, "919876543210");
  assert.equal(body.pledgeAmount, "5000.00");
  assert.equal(body.affirmationDate, "2026-01-10");
  assert.equal(body.tierName, types.donor.name);
  assert.equal(body.suggestedFee, 5000);
  assert.equal((await admin("PATCH", `/api/admin/members/${member.id}/renew`, {})).status, 400);

  const bad = await admin("POST", "/api/admin/members", person("Bad", { phone: "123", addressLine1: "12 Oak St", spouseEmail: "nope", affirmationDate: "2099-01-01" }));
  assert.equal(bad.status, 400);
  assert.deepEqual(Object.keys(bad.body.fields).sort(), ["affirmationDate", "city", "phone", "postalCode", "spouseEmail", "state"]);
  assert.equal((await admin("POST", "/api/admin/members", person("Twin", { phone: member.phone }))).status, 409);

  // Editing one field leaves the rest; a new address replaces all of it.
  assert.equal((await admin("PUT", `/api/admin/members/${member.id}`, { employer: "IBM" })).status, 200);
  const edited = (await admin("GET", `/api/admin/members/${member.id}`)).body;
  assert.equal(edited.employer, "IBM");
  assert.equal(edited.spouseFirstName, "Rahul");
  await admin("PATCH", `/api/admin/members/${member.id}`, { address: "9 Elm St, Dublin, OH 43016" });
  assert.equal((await q("SELECT city, address_line2 FROM members WHERE id = $1", [member.id]))[0].city, "Dublin");
});

test("a past membership year is not shown as active, and fees and split payments follow the type", async () => {
  const lapsed = await addMember("Lapsed", { membershipYear: YEAR - 2, tierId: types.family.id });
  const listed = (await admin("GET", "/api/admin/members?limit=9999")).body.data.find(row => row.id === lapsed.id);
  assert.equal(listed.isActive, false);
  assert.equal(listed.suggestedFee, 130);
  const lookup = await admin("POST", "/api/admin/members/lookup", { phone: lapsed.phone });
  assert.equal(lookup.body.membershipFee, 130);
  assert.equal((await admin("PATCH", `/api/admin/members/${lapsed.id}/renew`, {})).status, 200);
  assert.equal((await q("SELECT amount_due FROM membership_payments WHERE member_id = $1", [lapsed.id]))[0].amount_due, "130.00");

  const pay = split => admin("POST", `/api/admin/members/${lapsed.id}/membership-payment`, { amountDue: 130, amountPaid: 130, paymentStatus: "Paid", ...split });
  assert.equal((await pay({ cashAmount: 50, checkAmount: 50 })).status, 400);
  const paid = await pay({ cashAmount: 50, checkAmount: 80 });
  assert.equal(paid.body.cashAmount, "50.00");
  assert.equal(paid.body.checkAmount, "80.00");
  assert.equal(paid.body.creditAmount, null);
});

test("registration charges new members the chosen type and existing members their own", async () => {
  await admin("PUT", "/api/admin/membership-tiers/registration", { tierId: types.family.id });
  const [level] = await q(`SELECT l.id FROM course_levels l JOIN courses c ON c.id = l.course_id
    WHERE l.status = 'Active' AND c.archived_at IS NULL AND c.fee IS NOT NULL AND c.age_group LIKE '6+%' ORDER BY l.id LIMIT 1`);
  const parent = person("Joiner");
  const address = "123 Maple Dr, Powell, OH 43065";
  const student = extra => ({
    firstName: "Regkid", lastName: parent.lastName, dob: `${YEAR - 10}-04-02`, grade: "4th", primaryMemberRole: "mother", address, policyAccepted: true,
    enrollments: [{ courseLevelId: level.id, sectionId: null }], motherName: "Joiner Parent", motherPhone: parent.phone, motherEmail: parent.email, ...extra,
  });
  const registered = await admin("POST", "/api/admin/students", student({ newMember: parent }));
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  const [joined] = await q("SELECT * FROM members WHERE phone = $1", [parent.phone]);
  assert.deepEqual([joined.tier_id, joined.city, joined.postal_code], [types.family.id, "Powell", "43065"]);
  const due = async year => (await q("SELECT amount_due FROM membership_payments WHERE member_id = $1 AND membership_year = $2", [joined.id, year]))[0]?.amount_due;
  assert.equal(await due(YEAR), "130.00");

  // The default changes; this member still renews at the fee of their own type.
  await admin("PUT", "/api/admin/membership-tiers/registration", { tierId: null, fixedFee: 99 });
  const { body: found } = await admin("POST", "/api/admin/members/lookup", { phone: parent.phone });
  const renewed = await admin("POST", "/api/admin/students", student({ firstName: "Second", memberId: joined.id, memberContextToken: found.memberContextToken, advanceMembershipRenewal: true }));
  assert.equal(renewed.status, 201, JSON.stringify(renewed.body));
  assert.equal(await due(YEAR + 1), "130.00");

  // Without a fee, new memberships stop instead of assuming an amount.
  await q("DELETE FROM portal_settings WHERE key = ANY($1)", [FEE_KEYS]);
  assert.equal((await admin("POST", "/api/admin/students", student({ newMember: person("Nofee") }))).status, 503);
  await admin("PUT", "/api/admin/membership-tiers/registration", { tierId: types.family.id });
});

test("deleting a member deletes their students, after a review of the exact records", async () => {
  const parent = await addMember("Parent");
  await addStudent(parent.id, "One");
  await admin("POST", `/api/admin/members/${parent.id}/membership-payment`, { amountDue: 130, amountPaid: 40, paymentStatus: "Pending" });
  const reviewed = (await admin("POST", "/api/admin/records/delete-preview", { memberIds: [parent.id] })).body;
  assert.equal(reviewed.members.length, 1);
  assert.equal(reviewed.students.length, 1);
  assert.equal(reviewed.recordedPayments, 40);

  await addStudent(parent.id, "Two"); // added after the review
  const stale = await admin("POST", "/api/admin/records/delete", { memberIds: [parent.id], confirmation: reviewed.confirmation });
  assert.equal(stale.status, 409);
  assert.ok(await exists("members", parent.id));

  const again = (await admin("POST", "/api/admin/records/delete-preview", { memberIds: [parent.id] })).body;
  const done = await admin("POST", "/api/admin/records/delete", { memberIds: [parent.id], confirmation: again.confirmation });
  assert.deepEqual([done.status, done.body.deletedMembers, done.body.deletedStudents], [200, 1, 2]);
  assert.equal(await exists("members", parent.id), false);
  assert.equal((await q("SELECT 1 FROM students WHERE student_code = ANY($1)", [reviewed.students.map(s => s.studentCode)])).length, 0);
});

test("deleting a student deletes the member only when no other child is linked, unless told to keep them", async () => {
  const parent = await addMember("Sibling");
  const first = await addStudent(parent.id, "Elder");
  const second = await addStudent(parent.id, "Younger");
  const remove = async request => {
    const plan = (await admin("POST", "/api/admin/records/delete-preview", request)).body;
    const result = await admin("POST", "/api/admin/records/delete", { ...request, confirmation: plan.confirmation });
    return { plan, result };
  };
  const one = await remove({ studentCodes: [first] });
  assert.equal(one.plan.members.length, 0);
  assert.deepEqual(one.plan.keptMembers.map(member => member.otherStudents), [1]);
  assert.ok(await exists("members", parent.id));
  const last = await remove({ studentCodes: [second] });
  assert.equal(last.result.body.deletedMembers, 1);
  assert.equal(await exists("members", parent.id), false);

  const kept = await addMember("Kept");
  await remove({ studentCodes: [await addStudent(kept.id, "Only")], deleteLinkedMembers: false });
  assert.ok(await exists("members", kept.id));

  // Bulk: several members at once.
  const many = [await addMember("ManyA"), await addMember("ManyB")];
  assert.equal((await remove({ memberIds: many.map(member => member.id) })).result.body.deletedMembers, 2);
  assert.equal((await admin("POST", "/api/admin/records/delete-preview", { memberIds: [] })).status, 400);
});

async function download(body) {
  const file = await admin("POST", "/api/admin/records/bulk/file", body, { raw: true });
  assert.equal(file.status, 200);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(file.body);
  return workbook;
}
const column = (sheet, header) => sheet.getRow(1).values.findIndex(value => String(value ?? "").replace(" *", "") === header);
const set = (sheet, row, values) => Object.entries(values).forEach(([header, value]) => {
  const index = column(sheet, header);
  assert.ok(index > 0, `missing column ${header}`);
  sheet.getCell(row, index).value = value;
});
const bytes = async workbook => Buffer.from(await workbook.xlsx.writeBuffer());

test("bulk update: an untouched download changes nothing and carries the guidelines", async () => {
  const member = await addMember("Same", { addressLine1: "123 Maple Dr", city: "Powell", state: "OH", postalCode: "43065", tierId: types.family.id, pledgeAmount: "10" });
  await addStudent(member.id, "Same");
  const workbook = await download({ memberIds: [member.id] });
  assert.deepEqual(workbook.worksheets.map(sheet => sheet.name), ["Guidelines", "Lists", "Members", "Students"]);
  assert.match(String(workbook.getWorksheet("Members").getRow(1).values[2]), /First Name \*/);
  const { body } = await admin("POST", "/api/admin/records/bulk/preview", await bytes(workbook));
  assert.deepEqual(body.summary, { members: { add: 0, update: 0, none: 1, error: 0 }, students: { add: 0, update: 0, none: 1, error: 0 } });
  const guide = (await admin("GET", "/api/admin/records/bulk/guide")).body;
  assert.deepEqual(guide.members.filter(c => c.required).map(c => c.header), ["First Name", "Last Name", "Email", "Phone"]);
  assert.deepEqual(guide.students.filter(c => c.required).map(c => c.header), ["First Name", "Last Name", "Date of Birth", "Grade", "Primary Parent"]);
});

test("bulk update: updates, clears, additions and skipped errors are reviewed, then applied together", async () => {
  const member = await addMember("Edit", { employer: "IBM", spouseFirstName: "Asha" });
  const code = await addStudent(member.id, "Edit");
  const workbook = await download({ memberIds: [member.id] });
  const members = workbook.getWorksheet("Members");
  const students = workbook.getWorksheet("Students");
  const added = phone();
  const last = person("x").lastName;
  // Blank first name keeps it; CLEAR erases; numbers, dates and links as Excel stores them.
  set(members, 2, { "First Name": null, Employer: "CLEAR", "Membership Type": types.donor.name, "Street Address": "77 Oak St", City: "Columbus", State: "oh", ZIP: 43201, "Signature Date": new Date(Date.UTC(2026, 0, 10)), "Bylaws Affirmed": "yes", "ID Verified": "Yes" });
  set(members, 3, { "First Name": "Newbie", "Last Name": last, Email: { text: `newbie.${TAG}@example.com`, hyperlink: "mailto:x@example.com" }, Phone: Number(added), "Membership Year": YEAR });
  set(members, 4, { "First Name": "Broken", "Last Name": last, Email: "not-an-email", Phone: member.phone });
  set(students, 2, { Grade: "5th grade", "Date of Birth": "5/20/2016" });
  set(students, 3, { "Member Phone": Number(added), "First Name": "Kid", "Last Name": last, "Date of Birth": new Date(Date.UTC(2017, 1, 3)), Grade: "2", "Primary Parent": "mother", "Returning Student": "Yes" });
  set(students, 4, { "First Name": "Orphan", "Last Name": last, "Date of Birth": "2017-02-03", Grade: "2nd", "Primary Parent": "Mother" });
  const file = await bytes(workbook);

  const { status, body: preview } = await admin("POST", "/api/admin/records/bulk/preview", file);
  assert.equal(status, 200, JSON.stringify(preview));
  assert.deepEqual(preview.summary, { members: { add: 1, update: 1, none: 0, error: 1 }, students: { add: 1, update: 1, none: 0, error: 1 } }, JSON.stringify(preview.rows));
  const change = preview.rows.find(row => row.sheet === "Members" && row.row === 2).changes;
  assert.deepEqual(change.find(c => c.field === "Employer"), { field: "Employer", from: "IBM", to: "" });
  assert.equal(change.some(c => c.field === "First Name"), false);
  assert.equal(preview.rows.find(row => row.label.startsWith("Broken")).errors.length, 2);
  assert.equal((await q("SELECT employer FROM members WHERE id = $1", [member.id]))[0].employer, "IBM"); // nothing saved yet

  // Something changes in between: the reviewed plan no longer applies.
  await q("UPDATE members SET employer = 'Walmart' WHERE id = $1", [member.id]);
  assert.equal((await admin("POST", `/api/admin/records/bulk/apply?digest=${preview.digest}`, file)).status, 409);
  await q("UPDATE members SET employer = 'IBM' WHERE id = $1", [member.id]);

  const applied = await admin("POST", `/api/admin/records/bulk/apply?digest=${preview.digest}`, file);
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  const [updated] = await q("SELECT * FROM members WHERE id = $1", [member.id]);
  assert.equal(updated.first_name, "Edit");
  assert.equal(updated.employer, null);
  assert.equal(updated.spouse_first_name, "Asha");
  assert.equal(updated.address, "77 Oak St, Columbus, OH 43201");
  assert.equal(updated.membership_year, 2099);
  assert.equal(updated.bylaws_affirmed, true);
  assert.equal(updated.validation_status, "Validated");
  const [newbie] = await q("SELECT * FROM members WHERE phone = $1", [added]);
  assert.equal(newbie.email, `newbie.${TAG}@example.com`);
  assert.match(newbie.member_code, /^MEM-\d{4}-\d{4,}$/);
  const [kid] = await q("SELECT * FROM students WHERE member_id = $1", [newbie.id]);
  assert.deepEqual([kid.name, kid.dob, kid.grade, kid.primary_member_role, kid.mother_phone], [`Kid ${last}`, "2017-02-03", "2nd", "mother", added]);
  assert.equal(kid.is_new_student, false); // no new-student supplies fee
  const [student] = await q("SELECT grade, dob FROM students WHERE student_code = $1", [code]);
  assert.deepEqual([student.grade, student.dob], ["5th", "2016-05-20"]);
  assert.equal((await q("SELECT 1 FROM members WHERE first_name = 'Broken' AND last_name = $1", [last])).length, 0);
});

test("bulk update: conflicts are caught across rows, families and files", async () => {
  const member = await addMember("Rules");
  const code = await addStudent(member.id, "Rules", "mother");
  const other = await addMember("Other");
  const workbook = await download({ blank: true });
  const members = workbook.getWorksheet("Members");
  const students = workbook.getWorksheet("Students");
  const shared = phone();
  set(members, 2, { "First Name": "A", "Last Name": "Same", Email: `a.${TAG}@example.com`, Phone: shared });
  set(members, 3, { "First Name": "B", "Last Name": "Same", Email: `b.${TAG}@example.com`, Phone: shared });
  set(members, 4, { "Member ID": "MEM-0000-0000", Employer: "x" });
  set(members, 5, { "Member ID": other.memberCode, "Membership Type": "Gold", Email: "CLEAR" });
  set(students, 2, { "Member ID": member.memberCode, "First Name": "Rules", "Last Name": TAG, "Date of Birth": "2015-04-02", Grade: "4th", "Primary Parent": "Mother" }); // already on file
  set(students, 3, { "Member ID": member.memberCode, "First Name": "Next", "Last Name": "Child", "Date of Birth": "2016-04-02", Grade: "13th", "Primary Parent": "Father" });
  set(students, 4, { "Member ID": member.memberCode, "First Name": "Third", "Last Name": "Child", "Date of Birth": "2016-04-02", Grade: "3rd", "Primary Parent": "Father" }); // mother on the sibling
  set(students, 5, { "Student ID": code, "Member ID": other.memberCode });
  set(students, 6, { "Member Phone": shared, "First Name": "Late", "Last Name": "Child", "Date of Birth": "2016-04-02", Grade: "3rd", "Primary Parent": "Father" });
  const { body } = await admin("POST", "/api/admin/records/bulk/preview", await bytes(workbook));
  const errors = (sheet, row) => body.rows.find(entry => entry.sheet === sheet && entry.row === row).errors.join(" ");
  assert.match(errors("Members", 2), /same phone is on rows 2 and 3/);
  assert.match(errors("Members", 4), /was not found/);
  assert.match(errors("Members", 5), /"Gold" is not in Settings.*Email is required/);
  assert.match(errors("Students", 3), /Grade "13th" is not on the list/);
  assert.match(errors("Students", 4), /same for all of this member's children/);
  assert.match(errors("Students", 5), /cannot be moved to another member/);
  assert.match(errors("Students", 6), /Fix row \d on the Members sheet/);
  assert.equal(body.summary.members.error, 4);

  assert.match((await admin("POST", "/api/admin/records/bulk/preview", Buffer.from("name,phone"))).body.error, /not an Excel/);
  const renamed = await download({ blank: true });
  renamed.getWorksheet("Members").getCell(1, 1).value = "Identifier";
  assert.match((await admin("POST", "/api/admin/records/bulk/preview", await bytes(renamed))).body.error, /"Member ID" column is missing/);
});
