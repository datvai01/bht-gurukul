import assert from "node:assert/strict";
import { test } from "node:test";
import { accessFor } from "./admin-access.ts";
import { clearAttempts, startAttempt } from "./login-throttle.ts";

const admins = ["super_admin", "admin"];

test("anything not listed is for admins only", () => {
  for (const [method, path] of [
    ["GET", "/audit"], ["POST", "/audit/purge"], ["GET", "/admin-users"], ["POST", "/portal-users"],
    ["POST", "/records/delete"],
    ["PUT", "/settings"], ["DELETE", "/courses/5"], ["GET", "/a-route-added-later"], ["GET", "/"],
    ["POST", "/teachers"], ["DELETE", "/teachers/5"],
  ]) assert.deepEqual([...accessFor(method, path)], admins, `${method} ${path}`);
});

test("unusual spellings of a path never match a more generous rule", () => {
  for (const [method, path] of [
    ["PATCH", "/members/%35"], ["PATCH", "/Members/5"], ["GET", "//students/meta"],
    ["DELETE", "/courses/%35"], ["DELETE", "/members/5"], ["GET", "/members/5/students/x"],
  ]) assert.deepEqual([...accessFor(method, path)], admins, `${method} ${path}`);
});

test("operations managers run students and members, but not deletes, merges, bulk changes or email", () => {
  const office = [...admins, "operations_manager"];
  for (const [method, path] of [
    ["GET", "/members"], ["GET", "/members/5"], ["POST", "/members"], ["PUT", "/members/5"], ["PATCH", "/members/5/validate"],
    ["POST", "/members/5/membership-payment"], ["GET", "/membership-tiers"], ["GET", "/students"], ["PATCH", "/students/S-1"],
    ["PATCH", "/students/S-1/status"], ["PATCH", "/students/bulk/status"], ["PATCH", "/students/S-1/subjects"],
    ["POST", "/students/S-1/mark-paid"], ["PATCH", "/students/payments/5"], ["PATCH", "/students/fees/5"], ["PATCH", "/students/enrollments/5/section"],
  ]) assert.deepEqual([...accessFor(method, path)], office, `${method} ${path}`);
  for (const [method, path] of [
    ["DELETE", "/members/5"], ["DELETE", "/students/S-1"], ["GET", "/students/duplicates"], ["GET", "/students/unlinked-count"],
    ["POST", "/students/merge"], ["POST", "/backfill/members"], ["POST", "/records/delete-preview"], ["GET", "/records/bulk/guide"],
    ["POST", "/records/bulk/file"], ["POST", "/records/bulk/apply"], ["POST", "/bulk-email/send"], ["POST", "/membership-tiers"],
    ["PUT", "/membership-tiers/5"], ["PUT", "/settings"], ["POST", "/admin-users"],
  ]) assert.deepEqual([...accessFor(method, path)], admins, `${method} ${path}`);
});

test("registration routes stay open to parents, including HEAD and a trailing slash", () => {
  assert.equal(accessFor("POST", "/members/lookup"), "public");
  assert.equal(accessFor("GET", "/students/meta/"), "public");
  assert.equal(accessFor("HEAD", "/students/meta"), "public");
  assert.equal(accessFor("PATCH", "/members/12/renew"), "public");
});

test("sign-in attempts stop after five and open again after the window or a correct password", () => {
  for (let i = 0; i < 5; i++) assert.equal(startAttempt("a", 0), 0);
  assert.equal(startAttempt("a", 1), 15);
  assert.equal(startAttempt("b", 1), 0);
  assert.equal(startAttempt("a", 15 * 60_000 + 1), 0);
  for (let i = 0; i < 4; i++) startAttempt("a", 15 * 60_000 + 2);
  assert.ok(startAttempt("a", 15 * 60_000 + 3) > 0);
  clearAttempts("a");
  assert.equal(startAttempt("a", 15 * 60_000 + 4), 0);
});
