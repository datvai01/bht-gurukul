/**
 * Integration test for lib/email-lease.ts: two servers may run at once (during a release), be stopped
 * or crash while Send Email and Campaign emails are going out, and nobody is emailed twice.
 *
 *   pnpm --filter @workspace/api-server run build
 *   DATABASE_URL=… node --test artifacts/api-server/test/email-sharing.integration.mjs
 *
 * It creates its own empty database on that server and removes it afterwards. Emails go to a small,
 * slow mail server started here, so none leaves this computer.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import { after, before, test } from "node:test";

const pg = createRequire(new URL("../../../lib/db/package.json", import.meta.url))("pg");
const API = process.env.TEST_API_ENTRY ?? new URL("../dist/index.mjs", import.meta.url).pathname;
const SCHEMA = new URL("../../../lib/db/ddl/schema.sql", import.meta.url);
const DATABASE = `email_sharing_${Date.now().toString(36)}`;
const MAIL_TAKES_MS = 700;
const INTERRUPTED = /Interrupted/;

const address = name => { const url = new URL(process.env.DATABASE_URL); url.pathname = `/${name}`; return url.href; };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(what, check, maxMs = 30_000) {
  for (const end = Date.now() + maxMs; Date.now() < end; await wait(100)) if (await check()) return;
  assert.fail(`Timed out: ${what}`);
}

// ── A mail server that takes a moment to accept each message ─────────────────
const delivered = [];
const mailServer = net.createServer(socket => {
  let pending = "", inMessage = false, to = "";
  const reply = line => { if (!socket.destroyed) socket.write(`${line}\r\n`); };
  socket.setEncoding("utf8");
  socket.on("error", () => {});
  socket.on("data", chunk => {
    pending += chunk;
    for (let end = pending.indexOf("\r\n"); end >= 0; end = pending.indexOf("\r\n")) {
      const line = pending.slice(0, end);
      pending = pending.slice(end + 2);
      if (inMessage) {
        if (line !== ".") continue;
        inMessage = false;
        delivered.push(to); // accepted here, confirmed to the sender a moment later
        setTimeout(() => reply("250 OK"), MAIL_TAKES_MS);
      } else if (/^EHLO/i.test(line)) reply("250-test.local\r\n250 AUTH PLAIN");
      else if (/^AUTH/i.test(line)) reply("235 OK");
      else if (/^RCPT TO:/i.test(line)) { to = line.match(/<(.+)>/)[1]; reply("250 OK"); }
      else if (/^DATA/i.test(line)) { inMessage = true; reply("354 Go ahead"); }
      else reply("250 OK");
    }
  });
  reply("220 test.local ESMTP");
});

// ── Servers ──────────────────────────────────────────────────────────────────
const servers = [];
let nextPort = 3191;
async function startServer() {
  const port = nextPort++;
  const child = spawn("node", [API], {
    stdio: "ignore",
    env: {
      PATH: process.env.PATH, NODE_ENV: "production", PORT: String(port), DATABASE_URL: address(DATABASE),
      SESSION_SECRET: "t".repeat(64), MEMBER_EMAIL_PROVIDER: "smtp", SMTP_HOST: "127.0.0.1", SMTP_PORT: String(mailServer.address().port),
      SMTP_USER: "test", SMTP_PASS: "test", SMTP_FROM: "sender@example.com",
    },
  });
  child.exited = new Promise(resolve => child.once("exit", (code, signal) => resolve({ code, signal })));
  servers.push(child);
  await until(`server ${port} starts`, () => fetch(`http://localhost:${port}/api/settings`).then(r => r.ok, () => false));
  return child;
}
async function stop(child, signal) { child.kill(signal); return child.exited; }

const root = new pg.Client(address("postgres"));
const db = new pg.Client(address(DATABASE));
const q = async (sql, params) => (await db.query(sql, params)).rows;

before(async () => {
  await new Promise(resolve => mailServer.listen(0, "127.0.0.1", resolve));
  await root.connect();
  await root.query(`CREATE DATABASE ${DATABASE}`);
  await db.connect();
  await db.query(readFileSync(SCHEMA, "utf8"));
});
after(async () => {
  for (const child of servers) child.kill("SIGKILL");
  mailServer.close();
  await db.end().catch(() => {});
  await root.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
  await root.end();
});

// Both kinds of email go through the same story.
const KINDS = {
  "Send Email": {
    async queue(tag, count) {
      const [{ id }] = await q(`INSERT INTO bulk_emails (request_id, source, subject, body_html, sent_by_name, selected_count, recipient_count)
        VALUES ($1, 'members', 'Test', '<p>Test</p>', 'Test', $2, $2) RETURNING id`, [tag, count]);
      await q(`INSERT INTO bulk_email_recipients (bulk_email_id, email) SELECT $1, $2 || n || '@example.com' FROM generate_series(1, $3::int) n`, [id, tag, count]);
      return id;
    },
    rows: id => q("SELECT email, status, error FROM bulk_email_recipients WHERE bulk_email_id = $1", [id]),
    expire: id => q("UPDATE bulk_email_recipients SET claimed_at = NOW() - INTERVAL '6 minutes' WHERE bulk_email_id = $1 AND status = 'sending'", [id]),
  },
  Campaigns: {
    async queue(tag, count) {
      const [{ id }] = await q(`INSERT INTO campaigns (name, email_subject, email_html, status, end_date, site_url)
        VALUES ($1, 'Test', '<p>Test</p>', 'active', CURRENT_DATE + 30, 'https://example.com') RETURNING id`, [tag]);
      await q(`INSERT INTO campaign_invitations (campaign_id, member_name, email, token) SELECT $1, 'Test', $2 || n || '@example.com', $2 || n FROM generate_series(1, $3::int) n`, [id, tag, count]);
      return id;
    },
    rows: id => q("SELECT email, email_status AS status, email_error AS error FROM campaign_invitations WHERE campaign_id = $1", [id]),
    expire: id => q("UPDATE campaign_invitations SET email_claimed_at = NOW() - INTERVAL '6 minutes' WHERE campaign_id = $1 AND email_status = 'sending'", [id]),
  },
};

for (const [kind, { queue, rows, expire }] of Object.entries(KINDS)) {
  const tag = kind.replace(/\W/g, "").toLowerCase();
  const count = async (id, status) => (await rows(id)).filter(row => row.status === status).length;
  const finished = id => until("all emails finish", async () => (await rows(id)).every(row => row.status === "sent" || row.status === "failed"));
  const assertNobodyTwice = prefix => {
    const mine = delivered.filter(to => to.startsWith(prefix));
    assert.equal(new Set(mine).size, mine.length, "an address was emailed twice");
    return mine.length;
  };

  test(`${kind}: a release in the middle of sending loses nothing and emails nobody twice`, async () => {
    const id = await queue(`${tag}release`, 30);
    const oldVersion = await startServer();
    await until("sending starts", async () => await count(id, "sent") >= 3);
    const newVersion = await startServer();
    assert.equal(await count(id, "failed"), 0, "emails that the old version was sending were marked failed");
    await until("the new version helps", async () => await count(id, "sending") > 3);

    // Azure asks the old version to stop: it finishes its current emails and leaves the rest.
    assert.deepEqual(await stop(oldVersion, "SIGTERM"), { code: 0, signal: null });
    assert.ok(await count(id, "sending") <= 3, "the old version left emails unfinished");
    await finished(id);
    assert.equal(await count(id, "sent"), 30);
    assert.equal(assertNobodyTwice(`${tag}release`), 30);
    await stop(newVersion, "SIGTERM");
  });

  test(`${kind}: after a crash only the emails in progress are reported, once their claim expires`, async () => {
    const id = await queue(`${tag}crash`, 9);
    const crashing = await startServer();
    await until("sending starts", async () => await count(id, "sending") === 3 && await count(id, "sent") >= 3);
    await stop(crashing, "SIGKILL");
    const unfinished = (await rows(id)).filter(row => row.status === "sending").map(row => row.email).sort();
    assert.ok(unfinished.length > 0);

    // The next server sends what was waiting, but cannot yet know that the others were abandoned.
    const second = await startServer();
    await until("waiting emails are sent", async () => await count(id, "sent") === 9 - unfinished.length);
    assert.equal(await count(id, "sending"), unfinished.length);
    await stop(second, "SIGTERM");

    await expire(id);
    const third = await startServer();
    await finished(id);
    const failed = (await rows(id)).filter(row => row.status === "failed");
    assert.deepEqual(failed.map(row => row.email).sort(), unfinished);
    assert.ok(failed.every(row => INTERRUPTED.test(row.error)));
    assertNobodyTwice(`${tag}crash`);
    await stop(third, "SIGTERM");
  });
}
