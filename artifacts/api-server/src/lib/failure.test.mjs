import assert from "node:assert/strict";
import { test } from "node:test";
import { failureBody, knownReason } from "./failure.ts";
import { missingValue } from "./required.ts";

const req = { log: { warn() {}, error() {} } };
const pg = (code, extra = {}) => ({ cause: { code, ...extra } });

test("a duplicate says what is duplicated", () => {
  const body = failureBody(req, pg("23505", { constraint: "teachers_email_unique" }), "The staff member could not be saved.");
  assert.equal(body.status, 409);
  assert.equal(body.error, "The staff member could not be saved. Another staff member already uses this email address. Each staff member needs their own.");
  assert.match(knownReason(pg("23505", { constraint: "never_heard_of" })).reason, /same details already exists/);
});

test("a record in use, a missing target and a missing value are told apart", () => {
  const inUse = knownReason(pg("23503", { constraint: "enrollments_course_level_id_course_levels_id_fk", message: "update or delete on table x violates foreign key" }));
  assert.match(inUse.reason, /Archive the course/);
  const target = knownReason(pg("23503", { constraint: "admin_tasks_assigned_to_id_admin_users_id_fk", message: "insert or update on table x violates foreign key" }));
  assert.equal(target.status, 409);
  assert.match(target.reason, /no longer exists/);
  assert.match(knownReason(pg("23502", { column: "week_start" })).reason, /^The week start date is missing/);
});

test("an unreachable database is a temporary problem", () => {
  assert.equal(knownReason(pg("ECONNREFUSED")).status, 503);
});

test("an unknown error hides the technical text and gives a reference", () => {
  const body = failureBody(req, new Error("relation \"secret_table\" does not exist"), "The course could not be saved.");
  assert.equal(body.status, 500);
  assert.match(body.reference, /^[0-9A-F]{6}$/);
  assert.ok(body.error.includes(body.reference) && body.error.startsWith("The course could not be saved."));
  assert.doesNotMatch(body.error, /secret_table|relation/);
});

test("a blank required value is named", () => {
  const labels = { title: "a title", date: "a date" };
  assert.match(missingValue({ title: "  ", date: "2026-01-01" }, labels), /Enter a title/);
  assert.equal(missingValue({ title: "Diwali", date: "2026-01-01" }, labels), null);
});
