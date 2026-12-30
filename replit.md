# Workspace

## Overview

pnpm workspace monorepo using TypeScript. Each package manages its own dependencies.

## Stack

- **Monorepo tool**: pnpm workspaces
- **Node.js version**: 24
- **Package manager**: pnpm
- **TypeScript version**: 5.9
- **API framework**: Express 5
- **Database**: PostgreSQL + Drizzle ORM
- **Validation**: Zod (`zod/v4`), `drizzle-zod`
- **API codegen**: Orval (from OpenAPI spec)
- **Build**: esbuild (CJS bundle)

## Gurukul Admin Portal

Accessible at `/admin`. Three roles with role-based access control.

**Login system:**
- **Super admin**: `admin@gurukul.org` + password; **admins**: 10-digit phone + 4-digit PIN (both in `admin_users`)
- **Admin sign-in has three checks**: math CAPTCHA → password/PIN → 6-digit code emailed to the admin
  (`POST /api/auth/admin-login`, then `POST /api/auth/admin-login/verify`). The code expires in 10 minutes,
  allows 5 tries, can be resent after 60 seconds, and at most 5 codes are sent per hour. The super admin's code
  always goes to vaibhavdatta@gmail.com (`SUPER_ADMIN_CODE_EMAIL` in `routes/auth.ts`); other admins' codes go
  to their own email. An admin without a valid email cannot sign in. With `MEMBER_EMAIL_PROVIDER=console` (local only) the code is printed to the API log
  as "DEV: admin login verification code".
- **Who can call what is decided on the server.** Every `/api/admin` route passes `routes/admin/gate.ts`, which
  identifies the caller from a signed HttpOnly cookie (`admin_session` for admins, coordinators and operations
  managers; `portal_session` for teachers and assistants) and checks `lib/admin-access.ts`. Routes not listed there
  are for admins only, so list a new route there if other roles need it. Never read identity from headers or the
  request body: use `staffOf(req)`, and `levelScope(staff)` to limit data to the person's own classes.
- Five wrong passwords or PINs lock sign-in for that account for 15 minutes.
- Parents Portal class updates and messages need the code emailed to the member's address.
- **Admin sessions last 2 hours** from sign-in (signed HttpOnly `admin_session` cookie); the UI signs the admin
  out when it ends.
- **Teachers & Assistants** sign in the same way: phone number (10 digits) + 4-digit PIN (`POST /api/auth/pin-login`),
  then a 6-digit code (`/pin-login/verify`) emailed to their address in Staff Management. Without a valid email there
  they cannot sign in. The console provider prints it as "DEV: staff login verification code".
- **Coordinators** edit and reset PINs only for staff who work in their course and no other; only admins add or delete
  staff or change a staff member's phone or email. Teachers see colleagues' names and courses, not contact details, and
  never see payment amounts.
- **Operations managers** run Student Registration, Student Management and Member Management: add and edit records,
  change subjects, validate, renew and record payments (`getVerifiedOfficeStaff`). Deleting,
  bulk Excel updates and bulk email are for admins (`getVerifiedAdmin`).
- **Messages to parents**: the server works out who the sender may write to (`lib/message-recipients.ts`), stores each
  recipient in `admin_message_recipients`, and the Parents Portal shows a family only its own messages. More than 10
  parents needs a second admin's sign-in.
- **Verification code limits** (`routes/admin/members.ts`): 5 an hour per email, 60 an hour per visitor address (100
  membership checks), and site-wide backstops counted apart for new and existing members. The per-address limits need
  `TRUST_PROXY_HOPS` in production (`lib/client-address.ts`).

**PIN auth features:**
- Admin creates users at `/admin/roles` (User Management) with a required email, where sign-in codes go — system generates a random 4-digit PIN shown once
- Admin can reset any user's PIN (new PIN displayed once, old one instantly invalid)
- Max 5 failed attempts → 15-minute account lock
- Users can change their own PIN in Settings → Change PIN section
- PINs stored as bcrypt hashes in `portal_users` table

Auth is localStorage-based (structured for production backend integration). **All admin data is live from PostgreSQL.**

### RBAC Files
- `artifacts/gurukul/src/admin/rbac.ts` — role permissions model (admin/teacher/assistant)
- `artifacts/gurukul/src/admin/AuthContext.tsx` — React auth context (wraps AdminApp)
- `artifacts/gurukul/src/admin/auth.ts` — multi-user login + localStorage
- `artifacts/gurukul/src/admin/AdminApp.tsx` — ProtectedRoute with permission checks
- `artifacts/gurukul/src/admin/AdminLayout.tsx` — role-filtered sidebar + user badge in header
- `artifacts/gurukul/src/admin/components/AccessDenied.tsx` — shown for unauthorized routes

### Admin Pages
- Dashboard, Announcements, Calendar, **Course Management** (full CRUD), Teacher Assignment, Students & Payments, Inventory, Settings, Role Management — **Admin only**
- Course Documents, Attendance, Parent Notifications, **Courses & Classes (read-only)** — **Admin + Teacher + Assistant**
- Course Management features: create/edit/archive/delete courses; add/remove levels (up to 7); add/edit/delete sections per level; teacher-to-section assignment; section chips visible on level rows

### Curriculum Year Governance
All four core modules are tied to a curriculum year (filtered + stored per record):
- **Students**: `curriculum_year` (long format "2027-2028"); filter defaults to `activeCurriculumYearLong`
- **Courses**: `curriculum_year` (short format "2027-28"); filter defaults to `activeCurriculumYear`
- **Teachers**: `curriculum_year` (long format "2027-2028"); filter defaults to `activeCurriculumYearLong` ← added
- **Inventory**: `curriculum_year` (long format "2027-2028"); filter defaults to `activeCurriculumYearLong` ← added

Year filter on each page is a dropdown (with a calendar icon) that auto-selects the active curriculum year on load via `useEffect`. New records default to the page-level selected year. "All Years" option shows all records.

### Audit Log (`/admin/audit` — admin-only)
- DB: `audit_logs` table with columns: adminName, **userRole**, moduleName, actionType, entityName, entityId, previousValue, newValue, **curriculumYear**, ipAddress, userAgent, createdAt
- Retention: 7 days default (max 15); auto-purge scheduler runs every 6 h
- Modules tracked: Student Registration, Staff Management, Course Management, **Inventory** (new), Communication Hub, User Management, Member Management, Settings Management, Academic Management, Operations
- Actions: Add, Edit, Delete, **Validate**, **Status Change**, **Config Update**
- Filters: Module, Action, Role, Username (from /audit/users dropdown), Curriculum Year, Date range, Search
- Chart: Recharts BarChart (7-day activity per user, grouped bars, custom tooltip with module breakdown)
- Edit detail view: 3-column diff table (Field | Original | Updated) with changed fields highlighted in yellow
- API: GET /audit (list+filters), GET /audit/users, GET /audit/activity, POST /audit/purge, GET /audit/export (CSV)
- writeAudit records the signed-in staff member (name, role, admin id) from the session + curriculumYear context
- Inventory ADD/EDIT/DELETE now emit audit records; teachers PUT + students PATCH now capture full previousValue before update

### DB Tables (PostgreSQL, managed by Drizzle ORM)
- `courses` — course master (`archivedAt` column for soft delete); has `curriculum_year`
- `course_levels` — levels 1-7 per course, with class name, schedule, capacity
- `course_sections` — sections within a level (Morning Batch, Section A, etc.); cascades on level delete
- `section_assignments` — teacher↔section assignment with role (Teacher/Assistant); cascades on section delete
- `teacher_assignments` — teacher↔course assignment with level range
- `enrollments` — includes nullable `section_id` FK → `course_sections.id` (onDelete: set null); a student is assigned to the full Course → Level → Section hierarchy
- `students` — extended fields: `dob`, `grade`, `is_new_student`, `mother_name/phone/email`, `father_name/phone/email`, `address`, `registration_source` ("public"|"admin"), `curriculum_year` (all nullable)
- `teachers` — has `curriculum_year` (long format); year-filtered in Staff Management page
- `inventory` — supplies/materials tracking; has `curriculum_year` (long format); year-filtered in Inventory page
- `members` — temple member records; includes validation columns: `validation_status` (default "Invalidated"), `validation_date`, `validated_by_admin_name`, `id_card_type_seen`, `id_card_number_last4`, `id_card_issuing_authority`, `validation_notes`
- `attendance_records` — per student per level per date attendance (Present/Absent/Late)
- `parent_notifications` — audience-targeted notifications with Draft/Published/Sent status

### Admin API Routes (`/api/admin/`)
- `GET/POST /teachers` — teacher list with course assignments; `PUT/DELETE /teachers/:id`
- `GET /students` — students joined with enrollments, courses, payments (1 row per enrollment)
- `GET/POST /inventory` — inventory items; `PUT/DELETE /inventory/:id`; `PATCH /inventory/:id/replenish`
- `GET/POST /announcements` — `PUT/DELETE /announcements/:id`; `PATCH /announcements/:id/toggle`
- `GET/POST /events` — `PUT/DELETE /events/:id`
- `GET /courses` — courses with levels, sections, and live enrollment counts (`?includeArchived=true` to include archived)
- `POST /courses` — create course with N levels (auto-generates level rows)
- `PUT /courses/:id` — update course metadata
- `PATCH /courses/:id/archive` — toggle archive (soft delete)
- `DELETE /courses/:id` — delete course (blocked if enrolled students exist)
- `POST /courses/:id/levels` — add a level; `PUT /courses/levels/:id` — update; `DELETE /courses/levels/:id` — remove
- `GET /courses/levels/:id/sections` — list sections; `POST /courses/levels/:id/sections` — add section
- `PUT /courses/sections/:id` — update section; `DELETE /courses/sections/:id` — remove section
- `POST /courses/sections/:id/assign` — assign teacher to section; `DELETE /courses/sections/:id/unassign/:teacherId`
- `GET /courses/levels/:id/students` — enrolled students for a level; supports `?sectionId=X` to filter to a specific section
- `GET /students` — all students with enrollment/payment details (flat rows)
- `GET /students/meta` — returns available courses/levels/sections for registration form
- `GET /members` — list all members with validation fields; default sort is overdue-first, then invalidated, then validated
- `PATCH /members/:id/validate` — (admin-only) mark member as identity-verified; body: `{ idCardTypeSeen, idCardNumberLast4?, idCardIssuingAuthority?, validationNotes? }`; writes audit log to "Member Management" module
- `POST /students` — register a new student; body includes `registrationSource?: "public"|"admin"`. Public submissions are validated against the registration window (403 if outside window or no window configured); admin submissions bypass the window check. Stores `registrationSource` on the student record.
- `POST /records/delete-preview`, `POST /records/delete` — delete members and students together (see Members below)
- `PATCH /students/enrollments/:enrollmentId/section` — assign student to section
- `PATCH /students/payments/:enrollmentId` — (admin-only) update a payment record; body: `{ amountDue?, amountPaid?, paymentStatus?, paymentMethod?, receiptId?, paymentDate? }`; writes audit log. Online Stripe payments do NOT auto-update this table — admin must record manually.
- `GET /attendance/levels` — all course levels with course names (for Attendance dropdown)
- `GET /attendance?levelId&date` — records for one level+date
- `GET /attendance/history?levelId` — full history for a level
- `POST /attendance` — upsert attendance records (delete+insert for levelId+date)
- `GET/POST /notifications` — parent notifications
- `PATCH /notifications/:id/status` — update notification status

### DB Schema (`lib/db/src/schema/gurukul.ts`)
Tables: courses, course_levels, teachers, teacher_assignments, students, enrollments, payments, inventory, announcements, events, contacts, attendance_records, parent_notifications.
Enums: teacher_status, course_level_status, enrollment_status, payment_status, attendance_status, notification_status, notification_priority.

Push schema: `cd lib/db && pnpm run push-force`.

## Public Student Registration (`/register`)

Implements "BHT Gurukul Student Registration Flow & Validations" (v4/v6).

**Flow:** choose Existing BHT Member / New Member → email OTP (existing members see only a masked email
before OTP; new members' phone and email must not exist anywhere in BHT records) → new members complete
membership (first and last name stored separately) → student details, checked for age (≥ 6 on the Session
Start Date), duplicate student (first + last name + DOB, under this or any other member) and duplicate current-year registration →
course selection (one level per course, course-specific fees) → policy acceptance → submit.

**Admin registration** (`/admin/register` and Students → Register Student) uses the same
form and the same server rules. Administrators differ only in that: no email code is sent to the parent,
the registration window does not apply (age falls back to today if the Session Start Date is not set),
and they can change subjects on a student's existing current-year registration. Fees always come from
Course Management, policy acceptance and at least one course are required, the curriculum year is the
configured one, and a new member's phone and email must not already exist in BHT records.

**Rules enforced on the server** (`routes/admin/students.ts`, `routes/admin/members.ts`, `routes/payments.ts`):
- One registration per student per curriculum year; parents cannot change subjects after submission
  (admins can, with a required reason recorded in the audit log).
- The same name and date of birth under another member stops the registration (`code: "possible-duplicate"`).
  Parents get a neutral message and staff get a dashboard task; staff can confirm it is a different student.
- A level is full when its active sections are full (or its own `capacity` if it has no sections). Full levels
  cannot be chosen by parents or staff; staff change the class size of a section in Course Management.
- Changing level within a course moves the course payment to the new level. A registration keeps at least one course.
- Student and parent details are checked again on the server (`lib/registration-rules.ts`); the enrollment date is always today.
- Fees come only from administrator configuration — nothing is hard-coded. A course with no fee cannot be
  selected, and new memberships are blocked if the membership fee is not configured.
- Membership ends December 31 of its year; a paid advance renewal (next year's `membership_payments` row
  marked Paid) extends it through December 31 of the following year (`members.membership_year`).
  Renewing moves `membership_year` only; `members.created_at` stays the date the member joined.
- Payment never blocks registration. Validated members choose Pay Online or Temple Desk; new/unvalidated
  members pay at the Temple Desk only. Unpaid rows carry `pending_reason`
  ("Temple Desk Payment" or "Temple Desk Validation/Payment").

**v7 additions:**
- Primary Member details are pre-filled from the verified member record and stay editable; edits are
  validated and saved on the student registration (the membership record is not changed).
- Class timing exists only on the course (`courses.schedule`, "Class Timing" in Course Management);
  levels and sections have no timing of their own. Parents see it during course selection, and teacher
  section assignments are blocked when two courses meet at the same time. Parents choose course and
  level only; administrators assign sections. Choosing two courses at the same time shows a warning but is allowed. Each course shows its course coordinator.
- New students (first registration with BHT Gurukul) pay a one-time Bag & Supplies fee, stored in
  `student_fees` (one per student). Students uploaded with "Returning Student" = Yes (`is_new_student = false`)
  are not charged. The amount is the `bag_supplies_fee` setting ($11.00 by default);
  admins record its payment in the student's Payment Details drawer.

**Policies:** administrators edit the policies in Settings → Policies (setting `gurukul_policies`, plain text
with `# ` headings and `- ` bullets, never blank, changes audited). Until the first save the starter text in
`lib/policies.ts` is shown. The public page `/policies` reads `GET /api/settings/policies`, and the agreement on
the registration form links to it in a new tab.

**Confirmation email:** every saved registration (website or staff) emails the member the student ID, courses,
timing, fees due and next step (`lib/registration-email.ts`, wording in `lib/registration-email-content.ts`). It
is sent in the background with the settings under "Email delivery"; a failure is logged and never affects the
registration.

**Admin configuration required before public registration opens** (Settings + Course Management):
Registration curriculum year, Registration Open/Close dates, **Session Start/End dates**, annual
membership fee (Settings → Payments), and a **fee on every course**. Missing values block registration with a clear message.

**Schema additions:** `members.first_name`, `members.last_name` (existing names are split automatically
at API startup), `payments.pending_reason`, `membership_payments.pending_reason`, `student_fees`. Apply with
`pnpm --filter @workspace/db run push`.

**Reference data & deployment:** `pnpm --filter @workspace/scripts run bootstrap` loads settings, the
course catalogue, membership tiers and the super admin from `scripts/reference-data/`;
`reset-transactional -- --yes` clears transactional data. Demo data is only seeded at startup when
`SEED_DEMO_DATA=true`. Azure steps are in `DEPLOYMENT.md`.

**Local development (outside Replit):** the Vite dev server proxies `/api` when `API_PROXY_TARGET` is set,
e.g. `PORT=5173 BASE_PATH=/ API_PROXY_TARGET=http://localhost:3001 pnpm --filter @workspace/gurukul run dev`.
With `MEMBER_EMAIL_PROVIDER=console` (development only, ignored in production) verification codes are
written to the API log instead of being emailed.

## Members: types and fees, membership form, bulk update, delete

- **Types and fees** (Settings → Payments; `routes/admin/membership-tiers.ts`, table `membership_tiers`): admins
  add and price annual and permanent types. `lib/membership-fees.ts` is the only place fees are resolved: a
  member pays their own type's fee; new members get the type chosen for registration
  (`registration_membership_tier_id`), or the fixed amount (`stripe_membership_fee`) when none is chosen.
  Public `/api/settings` returns the resolved fee. Permanent types set `membership_year` to 2099.
- **Member form**: every field on the paper membership form. The rules live in `lib/member-record.ts` and are
  shared by the Add/Edit screen and bulk update. A membership payment can be split into cash, check and credit;
  the parts must add up to the amount paid.
- **Bulk update** (Member Management; `lib/bulk-workbook.ts`, `lib/bulk-update.ts`): an Excel file with
  Guidelines, Members and Students sheets. Blank cells keep the current value, `CLEAR` erases an optional
  one, and a blank ID adds a record. Upload shows a plan; applying recomputes it in one transaction and is
  refused if records changed since. Rows with errors are skipped. New students get a profile only, no courses.
- **Delete** (`lib/delete-records.ts`): deleting a member deletes their students; deleting a student deletes the
  member once no other student is linked (optional in the dialog). The confirmation is tied to the exact
  records reviewed.
- Tests, against a running API: `node --test artifacts/api-server/test/member-records.integration.mjs`.

## Email delivery and Settings → Email

All email (member verification codes, admin sign-in codes, Send Email) goes through
`lib/email.ts`. The SMTP server in **Settings → Email** (super admin only; `routes/admin/email-settings.ts`,
table `email_settings`) is used when enabled: host, port, security, username, password and sender
email/name. The password is write-only and stored encrypted (AES-256-GCM, key derived from
`SESSION_SECRET`; `lib/secret-box.ts`). When those settings are off, the environment is used
(`MEMBER_EMAIL_PROVIDER`, `SMTP_*`). Tests: `node --test artifacts/api-server/src/lib/secret-box.test.mjs`
and, against a running API, `node --test artifacts/api-server/test/email-settings.integration.mjs`
(starts its own small SMTP server).

## Send Email (Student and Member Management)

Admins (admin / super admin session) can tick rows on Student Management or Member Management and
choose **Send Email**. Selections are kept by record id across pages, sorting and filters; **Select all
N filtered results** selects every matching record on every page.

- Recipients are resolved on the server from the selected ids (`routes/admin/bulk-email.ts`):
  members → member email; students → the primary parent's email on the student record, or the linked
  member's email when it is missing. Addresses are deduplicated case-insensitively; records without a
  valid email are excluded and reported.
- Each address gets its own email (no shared To/CC/BCC). Delivery runs in the background
  (`lib/bulk-email-delivery.ts`); each recipient row is claimed before sending, so nobody is emailed
  twice. A repeated submission with the same request id returns the original send.
- `bulk_emails` is the email audit log (sender, time, page, subject, counts, status) and
  `bulk_email_recipients` holds per-address status; **Retry failed** resends only failed addresses.
  Each send is also written to the audit log (Communication Hub).
- The message is sanitized with `sanitize-html` (paragraphs, bold/italic/underline, lists, links).
- Local testing: with `MEMBER_EMAIL_PROVIDER=console`, messages are logged as "DEV: email (not sent)",
  and addresses ending in `.invalid` fail on purpose. Tests:
  `node --test artifacts/api-server/src/lib/bulk-email-content.test.mjs`,
  `node --test artifacts/gurukul/src/admin/components/email/selection.test.mjs`, and against a running
  API `node --test artifacts/api-server/test/bulk-email.integration.mjs` (needs `DATABASE_URL`,
  `TEST_BASE_URL`, `API_LOG_FILE`).

## Campaigns (interest surveys)

Admins create a survey under **Campaigns**, email each member a personal link, and see the results.

- Tables: `campaigns`, `campaign_questions`, `campaign_invitations` (one row per member: link, email status and answers,
  so there is one response per invitation). Name and email are copied, so results survive a deleted member.
- Rules without a database are in `lib/campaign-rules.ts`; launching, sending and the schedule in
  `lib/campaign-delivery.ts`; figures and Excel in `lib/campaign-results.ts`; routes in `routes/admin/campaigns.ts`
  (admins only) and `routes/surveys.ts` (the member's page `/survey?id=…`, no sign-in; the id travels in the request body).
- The API checks every minute: scheduled campaigns launch from 8:00 AM temple time on the start date, and active ones close
  after the end date. The API must therefore keep running (see `DEPLOYMENT.md`).
- Status: draft → scheduled → active → completed. Questions and email are locked after launch.
- **Campaign emails are only sent when `NODE_ENV=production`.** Everywhere else they are written to the API log, whatever
  email settings are saved, and the results page shows an "Open survey (test only)" link for each member.
- Tests: `node --test artifacts/api-server/src/lib/campaign-rules.test.mjs`, and against a running API
  `node --test artifacts/api-server/test/campaigns.integration.mjs`.

## Failure messages

Every failure must say, in plain words, what could not be done, why, and what to do next.

- Server: catch blocks call `sendFailure(req, res, err, "The course could not be saved.")` from `lib/failure.ts`. It
  explains duplicates, records in use and missing values; add a sentence to `DUPLICATES` or `STILL_USED` there when a
  table gets a new unique rule or foreign key. Unknown errors show a reference that is also in the server log. Use
  `sendGone()` for deleted records and `missingValue()` (`lib/required.ts`) for blank required fields.
- Website: catch blocks call `showError`, `showLoadError` or `errorMessage` from `lib/errors.ts`. Never leave a catch
  empty. To react to one particular failure, compare the error's `code`, never its wording.
- Tests: `src/lib/failure.test.mjs`, and against a running API
  `node --test artifacts/api-server/test/failure-messages.integration.mjs` (`SHOW_MESSAGES=1` prints every message).

## Structure

```text
artifacts-monorepo/
├── artifacts/              # Deployable applications
│   └── api-server/         # Express API server
├── lib/                    # Shared libraries
│   ├── api-spec/           # OpenAPI spec + Orval codegen config
│   ├── api-client-react/   # Generated React Query hooks
│   ├── api-zod/            # Generated Zod schemas from OpenAPI
│   └── db/                 # Drizzle ORM schema + DB connection
├── scripts/                # Utility scripts (single workspace package)
│   └── src/                # Individual .ts scripts, run via `pnpm --filter @workspace/scripts run <script>`
├── pnpm-workspace.yaml     # pnpm workspace (artifacts/*, lib/*, lib/integrations/*, scripts)
├── tsconfig.base.json      # Shared TS options (composite, bundler resolution, es2022)
├── tsconfig.json           # Root TS project references
└── package.json            # Root package with hoisted devDeps
```

## TypeScript & Composite Projects

Every package extends `tsconfig.base.json` which sets `composite: true`. The root `tsconfig.json` lists all packages as project references. This means:

- **Always typecheck from the root** — run `pnpm run typecheck` (which runs `tsc --build --emitDeclarationOnly`). This builds the full dependency graph so that cross-package imports resolve correctly. Running `tsc` inside a single package will fail if its dependencies haven't been built yet.
- **`emitDeclarationOnly`** — we only emit `.d.ts` files during typecheck; actual JS bundling is handled by esbuild/tsx/vite...etc, not `tsc`.
- **Project references** — when package A depends on package B, A's `tsconfig.json` must list B in its `references` array. `tsc --build` uses this to determine build order and skip up-to-date packages.

## Root Scripts

- `pnpm run build` — runs `typecheck` first, then recursively runs `build` in all packages that define it
- `pnpm run typecheck` — runs `tsc --build --emitDeclarationOnly` using project references

## Packages

### `artifacts/api-server` (`@workspace/api-server`)

Express 5 API server. Routes live in `src/routes/` and use `@workspace/api-zod` for request and response validation and `@workspace/db` for persistence.

- Entry: `src/index.ts` — reads `PORT`, starts Express
- App setup: `src/app.ts` — mounts CORS, JSON/urlencoded parsing, routes at `/api`
- Routes: `src/routes/index.ts` mounts sub-routers; `src/routes/health.ts` exposes `GET /health` (full path: `/api/health`)
- Depends on: `@workspace/db`, `@workspace/api-zod`
- `pnpm --filter @workspace/api-server run dev` — run the dev server
- `pnpm --filter @workspace/api-server run build` — production esbuild bundle (`dist/index.cjs`)
- Build bundles an allowlist of deps (express, cors, pg, drizzle-orm, zod, etc.) and externalizes the rest

### `lib/db` (`@workspace/db`)

Database layer using Drizzle ORM with PostgreSQL. Exports a Drizzle client instance and schema models.

- `src/index.ts` — creates a `Pool` + Drizzle instance, exports schema
- `src/schema/index.ts` — barrel re-export of all models
- `src/schema/<modelname>.ts` — table definitions with `drizzle-zod` insert schemas (no models definitions exist right now)
- `drizzle.config.ts` — Drizzle Kit config (requires `DATABASE_URL`, automatically provided by Replit)
- Exports: `.` (pool, db, schema), `./schema` (schema only)

Production migrations are handled by Replit when publishing. In development, we just use `pnpm --filter @workspace/db run push`, and we fallback to `pnpm --filter @workspace/db run push-force`.

### `lib/api-spec` (`@workspace/api-spec`)

Owns the OpenAPI 3.1 spec (`openapi.yaml`) and the Orval config (`orval.config.ts`). Running codegen produces output into two sibling packages:

1. `lib/api-client-react/src/generated/` — React Query hooks + fetch client
2. `lib/api-zod/src/generated/` — Zod schemas

Run codegen: `pnpm --filter @workspace/api-spec run codegen`

### `lib/api-zod` (`@workspace/api-zod`)

Generated Zod schemas from the OpenAPI spec (e.g. `HealthCheckResponse`). Used by `api-server` for response validation.

### `lib/api-client-react` (`@workspace/api-client-react`)

Generated React Query hooks and fetch client from the OpenAPI spec (e.g. `useHealthCheck`, `healthCheck`).

### `scripts` (`@workspace/scripts`)

Utility scripts package. Each script is a `.ts` file in `src/` with a corresponding npm script in `package.json`. Run scripts via `pnpm --filter @workspace/scripts run <script>`. Scripts can import any workspace package (e.g., `@workspace/db`) by adding it as a dependency in `scripts/package.json`.
