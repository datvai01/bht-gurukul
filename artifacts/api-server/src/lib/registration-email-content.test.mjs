import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

// Bundled first because the module imports its helpers without file extensions.
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL("./registration-email-content.ts", import.meta.url))],
  bundle: true, write: false, format: "cjs", platform: "node", packages: "external",
});
const bundled = { exports: {} };
new Function("module", "exports", "require", outputFiles[0].text)(bundled, bundled.exports, createRequire(import.meta.url));
const { buildRegistrationEmail } = bundled.exports;

const item = (label, balance) => ({ kind: "course", id: 1, label, amountDue: balance, amountPaid: 0, balance, pendingReason: null });
const details = (overrides = {}) => ({
  memberName: "Nina Parent", memberCode: "BHT-1", isNewMember: true,
  studentName: "Asha Parent", studentCode: "GK-007", curriculumYear: "2027-2028", sessionStartDate: "2027-09-12",
  courses: [{ name: "Hindi", level: "Level 1", timing: "Sundays 10:00 AM" }, { name: "Tamil", level: "Level 2", timing: "Sundays 9:30 AM" }],
  balance: { items: [item("Hindi (Level 1)", 50), item("Bag & Supplies", 11), item("Already paid", 0)], total: 61, onlinePaymentEligible: false },
  contactEmail: "office@example.com", contactPhone: "(614) 555-0100",
  ...overrides,
});

test("lists the student, courses, fees due and contact details in both parts", () => {
  const { subject, text, html } = buildRegistrationEmail(details());
  assert.equal(subject, "BHT Gurukul registration: Asha Parent (GK-007)");
  for (const expected of ["Asha Parent", "GK-007", "2027-2028", "September 12, 2027", "BHT-1", "Hindi", "Level 2", "Sundays 9:30 AM", "$50.00", "$11.00", "$61.00", "office@example.com", "(614) 555-0100"]) {
    assert.ok(text.includes(expected), `text: ${expected}`);
    assert.ok(html.includes(expected), `html: ${expected}`);
  }
  assert.ok(!text.includes("Already paid"));
});

test("tells each kind of member how to pay", () => {
  const payable = { ...details().balance, onlinePaymentEligible: true };
  assert.match(buildRegistrationEmail(details()).text, /As a new member, please visit the Temple Administration Desk with your ID card/);
  assert.match(buildRegistrationEmail(details({ isNewMember: false })).text, /has not been validated yet/);
  assert.match(buildRegistrationEmail(details({ isNewMember: false, balance: payable })).text, /If you have not already paid online/);
  for (const balance of [null, { items: [], total: 0, onlinePaymentEligible: true }]) {
    const { text } = buildRegistrationEmail(details({ balance }));
    assert.match(text, /nothing to pay/);
    assert.ok(!text.includes("Total:"));
  }
});

test("escapes form input and keeps the subject on one line", () => {
  const { subject, html } = buildRegistrationEmail(details({ studentName: "<img src=x>\r\nBcc: a@example.com", memberName: "<script>x</script>" }));
  assert.ok(!/[\r\n]/.test(subject));
  assert.ok(!html.includes("<img") && !html.includes("<script>"));
});

test("leaves out details that are not configured", () => {
  const { text } = buildRegistrationEmail(details({ memberName: null, memberCode: null, sessionStartDate: "", contactPhone: "" }));
  assert.match(text, /^Namaste,\n/);
  assert.ok(!/Classes start|Member ID|undefined|null/.test(text));
  assert.match(text, /at office@example\.com\./);
});
