/**
 * Integration tests for Campaigns against a running API that is not in production, where campaign
 * emails are only written to the log. Every member used here has an example.com or .invalid address,
 * and all records are removed afterwards.
 *
 *   DATABASE_URL=… TEST_BASE_URL=http://localhost:3001 API_LOG_FILE=../../../api-dev.log \
 *     node --test artifacts/api-server/test/campaigns.integration.mjs
 *
 * The schedule is tested by starting a second copy of the API, which checks it as soon as it starts.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const pg = createRequire(new URL("../../../lib/db/package.json", import.meta.url))("pg");
const ExcelJS = createRequire(new URL("../package.json", import.meta.url))("exceljs");

const BASE = process.env.TEST_BASE_URL ?? "http://localhost:3001";
const LOG = process.env.API_LOG_FILE ?? new URL("../../../../api-dev.log", import.meta.url).pathname;
const API = process.env.TEST_API_ENTRY ?? new URL("../dist/index.mjs", import.meta.url).pathname;
const ADMIN_PASSWORD = process.env.TEST_ADMIN_PASSWORD ?? "JaiHanuman2026$"; // local development default
const TAG = `camptest${Date.now().toString(36)}`;

const db = new pg.Client(process.env.DATABASE_URL);
const q = async (sql, params) => (await db.query(sql, params)).rows;
const cookies = {};
async function call(method, path, body, { origin = BASE, signedIn = true } = {}) {
  const response = await fetch(BASE + path, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: {
      "Content-Type": "application/json", ...(origin ? { Origin: origin } : {}),
      ...(signedIn ? { Cookie: Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ") } : {}),
    },
  });
  for (const header of response.headers.getSetCookie()) {
    const [, name, value] = header.match(/^([^=]+)=([^;]*)/);
    cookies[name] = value;
  }
  const raw = Buffer.from(await response.arrayBuffer());
  let json = {};
  try { json = JSON.parse(raw.toString()); } catch { /* a file */ }
  return { status: response.status, body: json, raw };
}
const campaigns = (method, path, body, options) => call(method, `/api/admin/campaigns${path}`, body, options);
const open = id => call("POST", "/api/surveys/open", { id }, { signedIn: false, origin: null });
const answer = (id, answers) => call("POST", "/api/surveys/answer", { id, answers }, { signedIn: false, origin: null });

const day = offset => {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
  const date = new Date(`${today}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
};

// The log is written shortly after the request is answered.
async function until(ready) { for (let i = 0; i < 60 && !ready(); i++) await new Promise(r => setTimeout(r, 100)); }
const latestAdminCode = () => [...readFileSync(LOG, "utf8").matchAll(/admin login verification code[\s\S]{0,200}?"(\d{6})"/g)].at(-1)?.[1];

const members = [];
const input = (part = {}) => ({
  name: `${TAG} Summer Camp`, description: "Help us plan.", startDate: day(5), endDate: day(35),
  emailSubject: `[${TAG}] Summer camp`, emailHtml: "<p>We are planning a summer camp.</p>",
  audience: "selected", memberIds: members,
  questions: [
    { text: "Are you interested in summer camp?", type: "yes_no_maybe", options: [], required: true },
    { text: "How many children will participate?", type: "number", options: [], required: true },
    { text: "Which month do you prefer?", type: "single", options: ["June", "July", "August"], required: false },
    { text: "Which activities are you interested in?", type: "multiple", options: ["Yoga", "Music", "Art"], required: false },
    { text: "Best first day?", type: "date", options: [], required: false },
    { text: "Any additional suggestions?", type: "text", options: [], required: false },
  ], ...part,
});
const create = async part => {
  const result = await campaigns("POST", "", input(part));
  assert.equal(result.status, 201, result.body.error);
  return result.body.id;
};
const status = async id => (await q("SELECT status FROM campaigns WHERE id = $1", [id]))[0].status;
async function delivered(id) {
  for (let i = 0; i < 60; i++) {
    const { body } = await campaigns("GET", `/${id}/results`);
    if (body.emailsWaiting === 0) return body;
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error("The emails did not finish in time");
}
const tokens = id => q("SELECT id, token, email, email_kind, email_status FROM campaign_invitations WHERE campaign_id = $1 ORDER BY email", [id]);

before(async () => {
  await db.connect();
  for (const [i, email] of [`a.${TAG}@example.com`, `b.${TAG}@example.com`, `c.${TAG}@delivery.invalid`, null, `a.${TAG}@example.com`].entries()) {
    const [row] = await q("INSERT INTO members (first_name, last_name, name, email, phone, created_at) VALUES ($1, 'Camp', $2, $3, $4, NOW()) RETURNING id",
      [`Test${i}`, `Test${i} Camp`, email, `740555${String(8100 + i)}`]);
    members.push(row.id);
  }
  // Admin sign-in: password, then the emailed (logged) code.
  await q("DELETE FROM member_access_challenges WHERE phone_hash LIKE 'admin-login:%'");
  const previousCode = latestAdminCode();
  const login = await call("POST", "/api/auth/admin-login", { credential: "admin@gurukul.org", secret: ADMIN_PASSWORD });
  assert.equal(login.status, 200, login.body.error);
  await until(() => latestAdminCode() !== previousCode);
  const verified = await call("POST", "/api/auth/admin-login/verify", { code: latestAdminCode() });
  assert.equal(verified.status, 200, verified.body.error);
});

after(async () => {
  await call("POST", "/api/auth/admin-logout");
  await q("DELETE FROM campaigns WHERE name LIKE $1", [`%${TAG}%`]);
  await q("DELETE FROM audit_logs WHERE module_name = 'Campaigns' AND entity_name LIKE $1", [`%${TAG}%`]);
  await q("DELETE FROM members WHERE id = ANY($1)", [members]);
  await db.end();
});

test("only a signed-in administrator on the website can use campaigns", async () => {
  const id = await create();
  for (const [method, path] of [["GET", ""], ["POST", ""], ["GET", "/members"], ["GET", `/${id}`], ["PUT", `/${id}`], ["DELETE", `/${id}`],
    ["POST", `/${id}/launch`], ["POST", `/${id}/remind`], ["POST", `/${id}/close`], ["GET", `/${id}/results`], ["GET", `/${id}/export`]]) {
    assert.equal((await campaigns(method, path, method === "GET" ? undefined : {}, { signedIn: false })).status, 401, `${method} ${path}`);
  }
  for (const action of ["launch", "remind", "close", "duplicate"]) {
    assert.equal((await campaigns("POST", `/${id}/${action}`, { when: "now" }, { origin: "https://elsewhere.example" })).status, 403);
  }
  assert.equal(await status(id), "draft");
  for (const path of ["/0", "/abc", "/99999999999", "/2147483647"]) assert.equal((await campaigns("GET", path)).status, 404);
});

test("a draft can be saved unfinished, edited, reordered, duplicated and deleted", async () => {
  const id = await create({ startDate: "", endDate: "", emailSubject: "", emailHtml: "", questions: [], audience: "all" });
  assert.match((await campaigns("POST", `/${id}/launch`, { when: "now" })).body.error, /start date/);
  const { questions } = input();
  assert.equal((await campaigns("PUT", `/${id}`, input({ questions: [...questions].reverse() }))).status, 200);
  const saved = (await campaigns("GET", `/${id}`)).body;
  assert.deepEqual(saved.questions.map(item => item.text), questions.map(item => item.text).reverse());
  assert.deepEqual(saved.memberIds, members);
  assert.match((await campaigns("PUT", `/${id}`, input({ name: "" }))).body.error, /campaign name/);

  const copy = (await campaigns("POST", `/${id}/duplicate`, {})).body.id;
  const copied = (await campaigns("GET", `/${copy}`)).body;
  assert.equal(copied.name, `Copy of ${TAG} Summer Camp`);
  assert.deepEqual([copied.status, copied.startDate, copied.questions.length], ["draft", null, 6]);
  assert.equal((await campaigns("DELETE", `/${copy}`)).status, 200);
  assert.equal((await campaigns("GET", `/${copy}`)).status, 404);
});

test("launch, answer, change the answer, remind, retry, extend, results, Excel, close", async () => {
  const id = await create();
  const check = (await campaigns("GET", `/${id}/launch`)).body;
  assert.deepEqual([check.problem, check.recipients, check.missing, check.canSchedule], [null, 4, ["Test3 Camp"], true]);

  // A double click launches once.
  const launches = await Promise.all([1, 2, 3].map(() => campaigns("POST", `/${id}/launch`, { when: "now" })));
  assert.deepEqual(launches.map(result => result.status).sort(), [202, 409, 409]);
  let results = await delivered(id);
  assert.deepEqual([results.invited, results.responded, results.emailsFailed, results.campaign.startDate], [4, 0, 1, day(0)]);
  const invitations = await tokens(id);
  assert.equal(new Set(invitations.map(row => row.token)).size, 4); // two members share an address: a link each
  const linkLogged = () => readFileSync(LOG, "utf8").includes(`/survey?id=${invitations[0].token}`);
  await until(linkLogged);
  assert.ok(linkLogged(), "the email holds the personal link");
  assert.ok((await campaigns("PUT", `/${id}`, input())).body.error.includes("can no longer be edited"));
  assert.equal((await campaigns("DELETE", `/${id}`)).status, 409);

  // Answering needs no sign-in.
  const { token } = invitations[0];
  const survey = (await open(token)).body;
  assert.equal(survey.questions.length, 6);
  assert.equal(survey.responded, false);
  assert.equal(JSON.stringify(survey).includes("@"), false, "the survey page shows no email address");
  const key = Object.fromEntries(survey.questions.map((question, i) => [i + 1, question.id]));
  const refused = await answer(token, { [key[1]]: "Yes", [key[3]]: "May" });
  assert.equal(refused.status, 400);
  assert.deepEqual(Object.keys(refused.body.fields).map(Number).sort(), [key[2], key[3]].sort());
  assert.equal((await answer(token, { [key[1]]: "Yes", [key[2]]: "2", [key[3]]: "June", [key[4]]: ["Yoga", "Art"], [key[5]]: day(200), [key[6]]: "=1+1 Thank you" })).status, 200);
  const updated = await answer(token, { [key[1]]: "Maybe", [key[2]]: "3", [key[4]]: ["Music"], [key[6]]: "=1+1 Thank you" });
  assert.equal(updated.body.updated, true);
  assert.deepEqual((await open(token)).body.answers, { [key[1]]: "Maybe", [key[2]]: 3, [key[4]]: ["Music"], [key[6]]: "=1+1 Thank you" });
  await answer(invitations[1].token, { [key[1]]: "Yes", [key[2]]: 1, [key[4]]: ["Music", "Yoga"] });
  for (const bad of ["", "x", "x".repeat(32), null, { a: 1 }, 5]) assert.equal((await open(bad)).status, 404);

  results = await delivered(id);
  assert.deepEqual([results.responded, results.pending, results.responsePercent], [2, 2, 50]);
  assert.deepEqual(results.questions[0].counts.map(row => [row.label, row.count]), [["Yes", 1], ["No", 0], ["Maybe", 1]]);
  assert.deepEqual([results.questions[1].total, results.questions[1].average], [4, 2]);
  assert.deepEqual(results.questions[3].counts.map(row => [row.label, row.percent]), [["Yoga", 50], ["Music", 100], ["Art", 0]]);
  assert.equal(results.questions[5].answers[0].text, "=1+1 Thank you");
  assert.deepEqual(results.trend, [{ date: day(0), responses: 2, total: 2 }]);

  // Failed only: the corrected address is used, and nobody else is emailed.
  await q("UPDATE members SET email = $1 WHERE id = $2", [`fixed.${TAG}@example.com`, members[2]]);
  assert.equal((await campaigns("POST", `/${id}/retry`, {})).body.count, 1);
  assert.equal((await delivered(id)).emailsFailed, 0);

  // The reminder goes only to the two members who have not answered, once.
  const reminders = await Promise.all([1, 2].map(() => campaigns("POST", `/${id}/remind`, {})));
  assert.deepEqual(reminders.map(result => result.status).sort(), [202, 409]);
  assert.equal(reminders.find(result => result.status === 202).body.count, 2);
  await delivered(id);
  const rows = await q("SELECT responded_at IS NOT NULL AS answered, email_kind, email_status FROM campaign_invitations WHERE campaign_id = $1", [id]);
  assert.ok(rows.every(row => row.email_kind === (row.answered ? "invitation" : "reminder") && row.email_status === "sent"));
  assert.match((await campaigns("POST", `/${id}/remind`, {})).body.error, /last hour/);

  assert.equal((await campaigns("POST", `/${id}/extend`, { endDate: day(35) })).status, 400);
  assert.equal((await campaigns("POST", `/${id}/extend`, { endDate: day(40) })).status, 200);
  assert.equal((await open(token)).body.endDate, day(40));

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load((await campaigns("GET", `/${id}/export`)).raw);
  assert.deepEqual(workbook.worksheets.map(sheet => sheet.name), ["Summary", "Question Results", "Responses", "Not Responded", "Daily Responses"]);
  assert.equal(workbook.getWorksheet("Responses").rowCount, 3);
  assert.equal(workbook.getWorksheet("Not Responded").rowCount, 3);
  const suggestions = workbook.getWorksheet("Responses").getColumn(10).values;
  assert.ok(suggestions.includes("=1+1 Thank you"), "an answer that looks like a formula stays text");

  // Results outlive the member; a closed survey takes no answers.
  await q("DELETE FROM members WHERE id = $1", [members[2]]);
  assert.equal((await campaigns("POST", `/${id}/close`, {})).status, 200);
  assert.equal((await campaigns("POST", `/${id}/close`, {})).status, 409);
  assert.equal((await open(token)).status, 410);
  assert.equal((await answer(token, { [key[1]]: "No", [key[2]]: 1 })).status, 410);
  assert.equal((await campaigns("POST", `/${id}/remind`, {})).status, 409);
  const kept = (await campaigns("GET", `/${id}/results`)).body;
  assert.deepEqual([kept.campaign.status, kept.invited, kept.responded], ["completed", 4, 2]);
  const row = (await campaigns("GET", "")).body.campaigns.find(item => item.id === id);
  assert.deepEqual([row.status, row.invited, row.responded], ["completed", 4, 2]);
});

test("scheduled campaigns launch and active ones close by themselves", async () => {
  const [due, later, expired, missed] = [await create(), await create(), await create(), await create()];
  for (const id of [due, later, missed]) assert.equal((await campaigns("POST", `/${id}/launch`, { when: "schedule" })).body.status, "scheduled");
  assert.equal((await campaigns("POST", `/${await create({ startDate: day(0) })}/launch`, { when: "schedule" })).status, 400);
  assert.match((await campaigns("PUT", `/${later}`, input({ questions: [] }))).body.error, /at least one question/);
  assert.equal((await campaigns("PUT", `/${later}`, input({ startDate: day(6) }))).status, 200);
  assert.equal(await status(later), "scheduled");
  await campaigns("POST", `/${expired}/launch`, { when: "now" });
  await delivered(expired);
  const [{ token }] = await tokens(expired);

  await q("UPDATE campaigns SET start_date = $1 WHERE id = $2", [day(-1), due]);
  await q("UPDATE campaigns SET start_date = $1, end_date = $2 WHERE id = $3", [day(-3), day(-1), missed]);
  await q("UPDATE campaigns SET end_date = $1 WHERE id = $2", [day(-1), expired]);
  // Even before the schedule runs, nothing is accepted after the end date.
  assert.equal((await open(token)).status, 410);

  const second = spawn("node", [API], { env: { ...process.env, PORT: "3199", NODE_ENV: "development", MEMBER_EMAIL_PROVIDER: "console" }, stdio: "ignore" });
  try {
    for (let i = 0; i < 100 && (await status(due) !== "active" || await status(expired) !== "completed"); i++) await new Promise(r => setTimeout(r, 200));
    assert.deepEqual([await status(due), await status(later), await status(expired), await status(missed)], ["active", "scheduled", "completed", "draft"]);
    const results = await delivered(due);
    assert.equal(results.invited, 3);
    assert.equal((await tokens(due)).length, 3); // one invitation each, although two servers are running
  } finally { second.kill(); }

  assert.equal((await campaigns("POST", `/${later}/unschedule`, {})).status, 200);
  assert.equal(await status(later), "draft");
});

test("campaign changes are in the audit log", async () => {
  const actions = (await q("SELECT DISTINCT action_type FROM audit_logs WHERE module_name = 'Campaigns' AND entity_name LIKE $1", [`%${TAG}%`])).map(row => row.action_type);
  for (const action of ["Add", "Edit", "Delete", "Status Change"]) assert.ok(actions.includes(action), action);
});
