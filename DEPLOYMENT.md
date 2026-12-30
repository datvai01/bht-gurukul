# Deploying BHT Gurukul to Azure

The app runs as one Node.js process: the Express API also serves the built website when
`NODE_ENV=production`. It needs a PostgreSQL database.

## 1. Azure resources

- **Azure Database for PostgreSQL – Flexible Server**, PostgreSQL 16. Create an empty database
  (for example `gurukul`) and allow the app's outbound IPs in the server firewall.
- **Azure App Service** (Linux, Node 24 LTS) or a container host. Set the startup command to
  `node --enable-source-maps artifacts/api-server/dist/index.mjs`.

## 2. Environment variables (App Service → Configuration)

| Variable | Value |
|---|---|
| `NODE_ENV` | `production` |
| `DATABASE_URL` | `postgres://USER:PASSWORD@SERVER.postgres.database.azure.com:5432/gurukul?sslmode=require` |
| `SESSION_SECRET` | A long random value (for example `openssl rand -hex 32`). Keep it secret; changing it signs everyone out. |
| `PORT` | Set automatically by App Service. |
| `TRUST_PROXY_HOPS` | `1` on App Service (`2` if Front Door or Application Gateway is in front of it). Needed to limit how many verification codes one visitor can request; without it that limit is off and the API logs a warning at startup. |
| `SUPER_ADMIN_INITIAL_PASSWORD` | Initial super admin password (12+ characters). Used only when the account does not exist yet. |
| `MEMBER_EMAIL_PROVIDER` | `smtp` |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` | Mail server for every email. For Gmail: `smtp.gmail.com`, `465`, `true`, the Gmail address, a Google [app password](https://myaccount.google.com/apppasswords), the Gmail address again. `deploy/azure/04-email.sh` sets all of them and keeps the password in Key Vault. |

The same email settings are used for **Send Email** on Student and Member Management, which sends one
message per recipient; make sure the SMTP account's sending limits suit your number of families (regular Gmail: about 500 emails a day). Sign-in and
registration codes use the same account, so a mailbox with a small daily limit can stop people signing in.

**Campaigns** email one message per member with the same settings, and need `NODE_ENV=production` to send at all. Turn on
**Always On** (App Service → Configuration → General settings): scheduled campaigns launch and close by themselves only
while the API is running, and App Service stops an idle app without it.

Releasing while emails are being sent is safe: servers share the work, and a server that is asked to stop finishes the
emails it is sending (`artifacts/api-server/src/lib/email-lease.ts`). Update the database tables before the new version starts.

**Browser protections** (which outside services pages may load, no display inside other websites, HTTPS only) are set in
`artifacts/api-server/src/lib/security-headers.ts`. Add an address there before using a new outside service on a page.

Do **not** set `SEED_DEMO_DATA` in production. The `gmail`/`resend` providers use Replit connectors
and do not work on Azure; use `smtp`.

## 3. Build

```bash
pnpm install --frozen-lockfile
pnpm --filter @workspace/api-server run build
PORT=3000 BASE_PATH=/ pnpm --filter @workspace/gurukul run build
```

The website build is written to `artifacts/gurukul/dist/public`, which the API serves.

## 4. Database schema and reference data (first deployment)

Run these once against the production database, with `DATABASE_URL` set:

```bash
pnpm --filter @workspace/db run push
SUPER_ADMIN_INITIAL_PASSWORD='…' pnpm --filter @workspace/scripts run bootstrap
```

- `push` creates the tables. On an existing database, answer **No** if it ever offers to truncate
  or delete data.
- `bootstrap` loads reference data from `scripts/reference-data/`: portal settings, the course
  catalogue with levels, membership tiers, and the super admin account. It only adds what is
  missing, so it is safe to run again. Edit the JSON files first to change course details or to
  pre-set course fees. `--overwrite-settings` and `--update-courses` reapply the files to existing rows.

## 5. After the first deployment (administrator)

1. Log in at `/admin` as `admin@gurukul.org` and change the password. Admin sign-in emails a
   6-digit code; the super admin's code always goes to **vaibhavdatta@gmail.com**. The very first
   sign-in therefore needs the `SMTP_*` environment variables above to work. Every admin, teacher
   and assistant needs a valid email address to sign in, because each sign-in emails a code. Sessions last 2 hours for admins and teachers. Change the
   password under **Settings → Account**; it asks for the current password (12+ characters for the new one).
2. **Settings → Email** (super admin only): optionally enter the SMTP server, username, password
   and sender email/name there. When enabled, these settings are used for all email instead of the
   `SMTP_*` variables; the password is stored encrypted with `SESSION_SECRET` (changing
   `SESSION_SECRET` means re-entering it). Use **Send Test Email** to check delivery.
3. **Settings:** registration curriculum year, registration open/close dates, session start/end
   dates, Bag & Supplies fee (defaults to $11.00), and Stripe keys for online payment. Under
   **Payments → Membership Types and Fees**, set each type's fee and choose the one new members pay.
4. **Course Management:** set each course's fee and confirm its class timing. Courses without a
   fee cannot be selected by parents.
5. **Settings → Policies:** review the starter policies and save them. Parents agree to this text
   when they register a student.
6. Create sections and add teachers and staff as needed.

Public registration stays closed until the session start date and registration window are set.

## Starting over on a non-production database

`reset-transactional` deletes all members, students, registrations, payments, staff, content and
logs, and keeps settings, courses, levels, sections, membership tiers and the super admin.
Take a backup first.

```bash
pnpm --filter @workspace/scripts run reset-transactional -- --yes
```

It refuses to run when `NODE_ENV=production` unless `--production` is also passed.
