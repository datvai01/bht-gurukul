/**
 * Integration tests for Settings → Email (SMTP settings, super admin only) against a running API
 * that uses MEMBER_EMAIL_PROVIDER=console. A small SMTP server started here receives the mail sent
 * through the saved settings. Any saved email settings are restored afterwards.
 *
 *   DATABASE_URL=… TEST_BASE_URL=http://localhost:3001 API_LOG_FILE=../../../api-dev.log \
 *     node --test artifacts/api-server/test/email-settings.integration.mjs
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";

const require = createRequire(new URL("../package.json", import.meta.url));
const dbRequire = createRequire(new URL("../../../lib/db/package.json", import.meta.url));
const pg = dbRequire("pg");
const bcrypt = require("bcryptjs");

const BASE = process.env.TEST_BASE_URL ?? "http://localhost:3001";
const LOG = process.env.API_LOG_FILE ?? new URL("../../../../api-dev.log", import.meta.url).pathname;
const ADMIN_PASSWORD = process.env.TEST_ADMIN_PASSWORD ?? "JaiHanuman2026$"; // local development default
const SUPER_ADMIN_CODE_EMAIL = "vaibhavdatta@gmail.com";
const TAG = `smtptest${Date.now().toString(36)}`;
const STARTED = new Date();

const db = new pg.Client(process.env.DATABASE_URL);
const q = async (sql, params) => (await db.query(sql, params)).rows;

// ── Minimal SMTP server that records messages ────────────────────────────────
const received = [];
const sockets = new Set();
let smtpServer;
function startSmtp() {
  smtpServer = net.createServer(socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.setEncoding("utf8");
    const reply = line => socket.write(`${line}\r\n`);
    const state = { from: null, to: [], data: false, body: "", auth: null, step: null, user: "" };
    let pending = "";
    reply("220 test.local ESMTP");
    socket.on("data", chunk => {
      pending += chunk;
      for (let i = pending.indexOf("\r\n"); i >= 0; i = pending.indexOf("\r\n")) {
        const line = pending.slice(0, i);
        pending = pending.slice(i + 2);
        if (state.data) {
          if (line === ".") {
            received.push({ from: state.from, to: state.to, auth: state.auth, raw: state.body });
            Object.assign(state, { data: false, body: "", to: [] });
            reply("250 OK queued");
          } else {
            state.body += `${line.startsWith("..") ? line.slice(1) : line}\n`;
          }
          continue;
        }
        if (state.step === "user") { state.user = Buffer.from(line, "base64").toString(); state.step = "pass"; reply("334 UGFzc3dvcmQ6"); continue; }
        if (state.step === "pass") { state.auth = { user: state.user, pass: Buffer.from(line, "base64").toString() }; state.step = null; reply("235 OK"); continue; }
        const command = line.toUpperCase();
        if (command.startsWith("EHLO")) socket.write("250-test.local\r\n250-AUTH PLAIN LOGIN\r\n250 OK\r\n");
        else if (command.startsWith("AUTH PLAIN")) {
          const [, user, pass] = Buffer.from(line.split(" ")[2] ?? "", "base64").toString().split("\0");
          state.auth = { user, pass };
          reply("235 OK");
        } else if (command === "AUTH LOGIN") { state.step = "user"; reply("334 VXNlcm5hbWU6"); }
        else if (command.startsWith("MAIL FROM:")) { state.from = line.slice(10).trim(); reply("250 OK"); }
        else if (command.startsWith("RCPT TO:")) { state.to.push(line.slice(8).trim()); reply("250 OK"); }
        else if (command === "DATA") { state.data = true; reply("354 Go ahead"); }
        else if (command === "QUIT") { reply("221 Bye"); socket.end(); }
        else reply("250 OK");
      }
    });
    socket.on("error", () => {});
  });
  return new Promise(resolve => smtpServer.listen(0, "127.0.0.1", () => resolve(smtpServer.address().port)));
}

function client() {
  const cookies = {};
  return async function call(method, path, body) {
    const response = await fetch(BASE + path, {
      method,
      headers: {
        "Content-Type": "application/json",
        Origin: BASE,
        Cookie: Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; "),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const header of response.headers.getSetCookie()) {
      const [pair] = header.split(";");
      const index = pair.indexOf("=");
      const name = pair.slice(0, index);
      if (/Max-Age=0/.test(header)) delete cookies[name]; else cookies[name] = pair.slice(index + 1);
    }
    return { status: response.status, body: await response.json().catch(() => ({})) };
  };
}

function latestCodeFor(email) {
  const lines = readFileSync(LOG, "utf8").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].includes("DEV: admin login verification code")) {
      const block = lines.slice(i, i + 4).join("\n");
      if (!block.includes(`"${email}"`)) continue;
      return block.match(/code[^:]*:\s*\S*"(\d{6})"/)?.[1];
    }
  }
  return undefined;
}

async function signIn(call, credential, secret, codeEmail) {
  await q("DELETE FROM member_access_challenges WHERE phone_hash LIKE 'admin-login:%'");
  const login = await call("POST", "/api/auth/admin-login", { credential, secret });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  await new Promise(r => setTimeout(r, 800));
  const verify = await call("POST", "/api/auth/admin-login/verify", { code: latestCodeFor(codeEmail) });
  assert.equal(verify.status, 200, JSON.stringify(verify.body));
}

const superAdmin = client();
const regularAdmin = client();
const anonymous = client();
let smtpPort;
let savedSettings;
const REGULAR_PHONE = "7405559301";

const fullSettings = (overrides = {}) => ({
  enabled: true, smtpHost: "127.0.0.1", smtpPort, smtpSecure: false, smtpUser: "gurukul-smtp-user",
  smtpPassword: "s3cret-app-pass", fromEmail: "gurukul@bhtohio.org", fromName: "BHT Gurukul Office",
  ...overrides,
});

before(async () => {
  await db.connect();
  smtpPort = await startSmtp();
  savedSettings = await q("SELECT * FROM email_settings");
  await q("DELETE FROM email_settings");
  await q(
    `INSERT INTO admin_users (name, email, phone, pin_hash, role, status) VALUES ($1, $2, $3, $4, 'admin', 'active')`,
    [`${TAG} Admin`, `${TAG}@example.com`, REGULAR_PHONE, await bcrypt.hash("4321", 10)],
  );
  // Sign in while email still goes to the console log, where the codes can be read.
  await signIn(superAdmin, "admin@gurukul.org", ADMIN_PASSWORD, SUPER_ADMIN_CODE_EMAIL);
  await signIn(regularAdmin, REGULAR_PHONE, "4321", `${TAG}@example.com`);
});

after(async () => {
  await q("DELETE FROM email_settings");
  for (const row of savedSettings) {
    const columns = Object.keys(row);
    await q(`INSERT INTO email_settings (${columns.join(", ")}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")})`, Object.values(row));
  }
  // Make the API drop its 30-second settings cache by saving the restored state through it.
  const restored = savedSettings[0];
  await superAdmin("PUT", "/api/admin/email-settings", restored ? {
    enabled: restored.enabled, smtpHost: restored.smtp_host, smtpPort: restored.smtp_port, smtpSecure: restored.smtp_secure,
    smtpUser: restored.smtp_user, fromEmail: restored.from_email, fromName: restored.from_name,
  } : { enabled: false, smtpHost: "", smtpPort: 587, smtpSecure: false, smtpUser: "", fromEmail: "", fromName: "BHT Gurukul" });
  if (!restored) await q("DELETE FROM email_settings");
  await q("DELETE FROM audit_logs WHERE entity_name = 'Email (SMTP) settings' AND created_at >= $1", [STARTED]);
  await superAdmin("POST", "/api/auth/admin-logout");
  await regularAdmin("POST", "/api/auth/admin-logout");
  await q("DELETE FROM admin_users WHERE phone = $1", [REGULAR_PHONE]);
  await db.end();
  // The API keeps its SMTP connection open for reuse; close it so the server can stop.
  for (const socket of sockets) socket.destroy();
  smtpServer.close();
});

test("super admin sign-in codes always go to vaibhavdatta@gmail.com", () => {
  assert.ok(latestCodeFor(SUPER_ADMIN_CODE_EMAIL));
});

test("only the super admin can read or change email settings", async () => {
  for (const [call, expected] of [[anonymous, 401], [regularAdmin, 403]]) {
    assert.equal((await call("GET", "/api/admin/email-settings")).status, expected);
    assert.equal((await call("PUT", "/api/admin/email-settings", fullSettings())).status, expected);
    assert.equal((await call("POST", "/api/admin/email-settings/test", {})).status, expected);
  }
});

test("settings are validated; turning them on requires a complete configuration", async () => {
  const initial = await superAdmin("GET", "/api/admin/email-settings");
  assert.equal(initial.status, 200);
  assert.equal(initial.body.passwordSet, false);
  assert.equal(initial.body.superAdminCodeEmail, SUPER_ADMIN_CODE_EMAIL);
  assert.match(initial.body.activeRoute, /Console/);
  assert.equal((await superAdmin("PUT", "/api/admin/email-settings", fullSettings({ smtpPassword: "" }))).status, 400);
  assert.equal((await superAdmin("PUT", "/api/admin/email-settings", fullSettings({ smtpPort: 70000 }))).status, 400);
  assert.equal((await superAdmin("PUT", "/api/admin/email-settings", fullSettings({ fromEmail: "not-an-email" }))).status, 400);
  assert.equal((await superAdmin("PUT", "/api/admin/email-settings", fullSettings({ smtpHost: "smtp.x.org:25" }))).status, 400);
});

test("the password is stored encrypted, never returned, and kept when left blank", async () => {
  const saved = await superAdmin("PUT", "/api/admin/email-settings", fullSettings());
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.passwordSet, true);
  assert.equal(saved.body.problem, null);
  assert.ok(!JSON.stringify(saved.body).includes("s3cret-app-pass"));
  assert.match(saved.body.activeRoute, /these settings/);
  const [row] = await q("SELECT smtp_password_encrypted FROM email_settings WHERE id = 1");
  assert.ok(row.smtp_password_encrypted.startsWith("v1:"));
  assert.ok(!row.smtp_password_encrypted.includes("s3cret"));
  const audit = await q("SELECT new_value FROM audit_logs WHERE entity_name = 'Email (SMTP) settings' AND created_at >= $1", [STARTED]);
  assert.ok(audit.length >= 1);
  assert.ok(audit.every(entry => !entry.new_value.includes("s3cret")));

  const renamed = await superAdmin("PUT", "/api/admin/email-settings", fullSettings({ smtpPassword: "", fromName: "Gurukul Desk" }));
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.passwordSet, true);
  assert.equal(renamed.body.fromName, "Gurukul Desk");
});

test("email goes out through the saved SMTP server with the saved sender and credentials", async () => {
  received.length = 0;
  const result = await superAdmin("POST", "/api/admin/email-settings/test", {});
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.to, SUPER_ADMIN_CODE_EMAIL);
  assert.equal(received.length, 1);
  const [message] = received;
  assert.deepEqual(message.auth, { user: "gurukul-smtp-user", pass: "s3cret-app-pass" });
  assert.equal(message.from, "<gurukul@bhtohio.org>");
  assert.deepEqual(message.to, [`<${SUPER_ADMIN_CODE_EMAIL}>`]);
  assert.match(message.raw, /From: Gurukul Desk <gurukul@bhtohio.org>/);
  assert.match(message.raw, /Subject: BHT Gurukul test email/);

  // Sign-in codes use the same settings: the super admin's code reaches the fixed mailbox.
  received.length = 0;
  await q("DELETE FROM member_access_challenges WHERE phone_hash LIKE 'admin-login:%'");
  const login = await client()("POST", "/api/auth/admin-login", { credential: "admin@gurukul.org", secret: ADMIN_PASSWORD });
  assert.equal(login.status, 200);
  assert.equal(received.length, 1);
  assert.deepEqual(received[0].to, [`<${SUPER_ADMIN_CODE_EMAIL}>`]);
  assert.match(received[0].raw, /Your Gurukul admin sign-in code is \d{6}/);
});

test("a failing SMTP server is reported, and turning the settings off returns to the environment", async () => {
  await superAdmin("PUT", "/api/admin/email-settings", fullSettings({ smtpPassword: "", smtpPort: 1 }));
  const failed = await superAdmin("POST", "/api/admin/email-settings/test", {});
  assert.equal(failed.status, 502);
  assert.ok(failed.body.error);
  const off = await superAdmin("PUT", "/api/admin/email-settings", fullSettings({ smtpPassword: "", enabled: false }));
  assert.equal(off.status, 200);
  assert.match(off.body.activeRoute, /Console/);
});
