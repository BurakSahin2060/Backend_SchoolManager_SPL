# School Manager API

A Node.js REST API for the exam workflows in the School Manager PostgreSQL ER diagram. Course enrollment and teaching assignments control access. A user with both profiles can act in either capacity when the corresponding course assignment exists.

## School passwords

The normal API supports password sign-in on its own or alongside configured external providers.
It uses the same active users, course assignments and session cookies as Microsoft and Google.
No sample accounts are created by the migration. Administrators provision credentials for an
existing user from the backend checkout.

1. Configure `DATABASE_URL` for the database containing the school schema. Set
   `FRONTEND_ORIGIN=http://localhost:5173` for local Vite and `PASSWORD_LOGIN=true`.
   Use HTTPS in deployment. Leave the external provider credentials and optional bearer
   settings unset for password-only use.
2. Run `npm run migrate` to apply pending migrations, including
   [002_password_login.sql](migrations/002_password_login.sql).
3. From an interactive terminal run `npm run set-password -- user@example.edu` with the
   active user's school email. Confirm the printed target database, then enter the password
   twice at the hidden prompts. Use at least 15 characters. Keep passwords out of command
   arguments and environment files.
4. Run `npm start` in the backend and `npm run dev` in the frontend.
   Sign in with the user's email and password. Assigned courses determine the available roles.

To use a custom username, run `npm run set-password -- user@example.edu username`.
The username replaces the email as the password login. It is case-insensitive.
Running the command again with only the email preserves the existing login name.
Resetting a password invalidates the previous password sessions for that identity.
OAuth identities and their sessions are unaffected.

Password login defaults to enabled when `FRONTEND_ORIGIN` is set. To disable it,
set `PASSWORD_LOGIN=false` and configure another login method. Each API process
limits failed attempts per minute by login and client address and allows two concurrent
scrypt operations. Configure shared ingress rate limits for multi-instance deployments.
The database stores only a versioned salted hash. Password credentials require a
trusted database connection and the browser origin must match the configured origin.

## Temporary password login

Install dependencies in both sibling repositories. Run `npm run test-login` in
`SchoolManager_Frontend` and open http://127.0.0.1:5175. Sign in as `teacher` or
`student` with the eight-digit password printed by the launcher. Each launch creates
a fresh in-memory PGlite database and a new password. No school credentials, OAuth
registration or migration of a school database is involved. The regular API never loads the temporary credentials or sample database.

## Run locally

Requires Node.js 22.9+ and PostgreSQL 13+. The API uses the existing school schema. Start it on a machine that can reach the PostgreSQL host through the Labor Network VPN.

```sh
npm ci
# Only for a new checkout without a .env file
cp -n .env.example .env
# Configure the database and providers below before continuing
npm run migrate
npm start
```

Set `DATABASE_URL` to the actual database name and credentials. The example uses TLS certificate and hostname verification. If the school uses a private certificate authority, configure its CA using `sslrootcert` in the connection URL. Set `FRONTEND_ORIGIN` even for same-origin browser login. `GET /health` checks whether the HTTP process is running.

### Course workspace

Run `npm run migrate` before using the full frontend. Migration 003 creates two tables and a view without importing sample data. The API checks requested roles against course membership. It reads existing enrollments, exams, exam grades, lessons, topic materials and files. Lesson times use Europe/Vienna. Each student can submit one feedback entry per lesson and revise it. Teacher views omit the author.

`course_workspaces.state` holds topic settings, groups, attendance, tasks, bookings, Markdown, assessments and numeric grades. These 1–5 grades are separate from exam registrations and original grade strings. Each edit sends a PATCH containing `revision` and `changes`. Course updates run in a transaction and reject stale revisions with HTTP 409. Reload before reapplying a conflicting change. A course can create topics before scheduling an exam. Course-specific edits leave other courses’ shared topics intact. Removed topics are hidden and their associated workspace records archived.

Each student's private calendar is in `student_plans`, linked to their enrollment. Student responses contain their own marks, shared tasks and masked bookings. Teachers can add new students with a unique email address. This creates a student profile and enrollment. It does not assign a password or modify existing accounts.

### Database and migration

Use the database containing the ER model. On the school server this is `postgres.public` (database `postgres`, schema `public`). The separate `app` database was empty during setup. The supplied URL template uses certificate verification. The school server declined PostgreSQL TLS during the migration. Arrange TLS with the administrator for normal use. The one-time migration used the school VPN and an explicitly approved connection override. Do not commit credentials.

Run `npm run migrate` before starting the API. This command requires the existing school schema and CREATE and REFERENCES privileges. It validates the base tables, then creates the identity, session, password, file, course workspace and migration history tables in one transaction. Repeating the command checks the recorded checksum. For an application rollback, revert the application version and retain the additive tables. Keep BYTEA data in the database backup.

### Browser login

Set `FRONTEND_ORIGIN` to the exact browser origin without a trailing slash. The default local value is `http://localhost:5173`. Use the Vite proxy for /api. For a separately served same-site API, set `API_ORIGIN` to its public origin and the frontend's `VITE_API_ORIGIN` to the same value. Use HTTPS for deployed origins. Cross-site deployments need a same-site proxy for the Lax session cookie.

1. In Microsoft Entra, register a single-tenant **Web** application. Add the redirect URI `http://localhost:5173/api/v1/auth/microsoft/callback`. Put the directory ID, application ID and secret value into `MICROSOFT_TENANT_ID`, `MICROSOFT_CLIENT_ID` and `MICROSOFT_CLIENT_SECRET` in the backend .env. Request school administrator consent if required.
2. For testing in a separate development database, register a Google web OAuth client. Add test users and the redirect URI `http://localhost:5173/api/v1/auth/google/callback`. Set `NODE_ENV=development`, `GOOGLE_TEST_LOGIN=true`, `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`. Google-only development works with all Microsoft settings empty. A production server refuses to start with Google testing enabled.
3. For each deployed environment replace the localhost origin in those callback URLs with the public API origin. Both providers use the authorization code flow with PKCE and scopes `openid profile`. Credentials belong only in the backend.
4. Link approved identities to existing active users. Use the user's **Object ID** in the configured Entra tenant or the **sub** from a verified Google ID token for a dedicated test identity. Never match on email. Replace the placeholders below.

```sh
npm run link-identity -- USER_UUID microsoft DIRECTORY_USER_OBJECT_ID
npm run link-identity -- TEST_USER_UUID google GOOGLE_SUB
```

The login service issues eight-hour HttpOnly cookies and stores only session hashes. HTTPS uses Secure host-only cookies. Changing a user's status blocks access on the next request. Removing an identity deletes its sessions. Logout revokes the browser session locally and leaves the provider session alone. Schedule periodic removal of expired session records according to school retention rules.

The optional legacy bearer API requires all three of `AUTH_ISSUER`, `AUTH_AUDIENCE` and `AUTH_JWKS_URL`. Existing RS256 API tokens still require the internal user UUID in `sub`. Leave these variables unset for browser-only login. The API expects account status `active` and registration status `registered`.

## Frontend endpoints

All paths in the table start with `/api/v1`. Request and response fields use snake_case. `/me` returns the user's profile flags, while course objects return the user's roles for that specific course.

| Method | Path | Access and response |
| --- | --- | --- |
| GET | `/auth/providers` | Enabled provider names, sample data flag and maximum upload size in bytes |
| POST | `/auth/password` | JSON with `username` and `password`. Requires the frontend Origin and `X-School-Request: 1`. Returns 204 and a session cookie, 401 for invalid credentials or 429 on throttling. |
| GET | `/auth/{microsoft,google}` | Start login with an enabled provider |
| GET | `/auth/{microsoft,google}/callback` | Validate response, create a session and redirect |
| POST | `/auth/logout` | Revoke current session and clear cookie |
| GET, POST | `/courses/:courseId/topics/:topicId/files` | Members list metadata, teachers upload a single multipart field named `file` |
| GET | `/files/:fileId/download` | Course members download an attachment |
| PATCH, DELETE | `/files/:fileId` | Assigned teachers change the display title with `{"title":"Example"}` or permanently remove the file |
| GET | `/me` | Signed-in user's ID, email, name, and student and teacher flags |
| GET | `/courses` | Courses the user belongs to |
| GET | `/courses/:courseId` | Course details and membership flags |
| GET | `/courses/:courseId/students` | Assigned teacher's class roster |
| GET, PATCH | `/courses/:courseId/workspace?role=teacher` or `?role=student` | Read the role-specific course or save a revision |
| GET | `/courses/:courseId/topic-pools` | Shared topic pool catalog for an assigned teacher |
| GET | `/courses/:courseId/exams` | Course member's exam calendar, optionally filtered by `from` (inclusive) and `to` (exclusive) |
| POST | `/courses/:courseId/exams` | Assigned teacher creates an exam. Returns 201 and a Location header |
| GET | `/exams/:examId` | Course member's exam details |
| PATCH | `/exams/:examId` | Assigned teacher edits or reschedules an exam |
| DELETE | `/exams/:examId` | Assigned teacher deletes an exam with no registrations. Returns 204 |
| GET | `/exams/:examId/topics` | Course member's topics with nested materials from the exam's pool |
| GET | `/exams/:examId/registrations/me` | Enrolled student's registration, or JSON `null` |
| PUT | `/exams/:examId/registrations/me` | Enrolled student registers themself. Repeated calls return the existing registration |
| DELETE | `/exams/:examId/registrations/me` | Enrolled student cancels an ungraded registration. Returns 204 |
| GET | `/exams/:examId/registrations` | Assigned teacher's registration list with names and grade fields |
| PUT | `/exams/:examId/grades/:studentId` | Assigned teacher records or replaces a registered student's grade |
| GET | `/grades/me` | Student's own grades with exam title and course ID |

Exam creation requires `title` and `starts_at`. Optional fields are `description`, `topic_pool_id`, and `metadata` (a JSON object). Send timestamps with a timezone offset or `Z`. PATCH accepts any subset of these fields and requires at least one. Set `topic_pool_id` to `null` to remove the pool.

```json
{
  "title": "SQL fundamentals",
  "starts_at": "2026-12-10T09:00:00+01:00",
  "metadata": { "duration_minutes": 20 }
}
```

Grading requires a text `grade_value`. Send an optional numeric `score` and text `feedback`. Omitting either optional field clears it when replacing a grade. PostgreSQL numeric scores are returned by the production driver as decimal strings or `null` to preserve precision.

Errors use `{ "error": "<code>" }`. Validation errors include an `issues` array with field paths and messages. Handle 401 by refreshing the session, 403 as a role or account restriction, 404 as an unavailable resource, and 409 as a conflict with current data such as an exam with registrations.

```js
const response = await fetch(`${apiOrigin}/api/v1/courses/${courseId}/exams`, {
  headers: { Authorization: `Bearer ${accessToken}` },
});
if (!response.ok) throw new Error((await response.json()).error);
const exams = await response.json();
```

Cookie-authenticated writes require the configured Origin and the header `X-School-Request: 1`. The client sends credentials with each request.

## Materials

Shared `topic_materials` remain available across courses. Exam topics also return a `files` array of course-specific metadata. Course members can access files through an exam pool or the course’s own topic pool. Hiding a topic removes file access in that course. Files remain stored when the last exam is removed and become visible again when the course reuses that pool.

The API buffers one upload in memory and stores it in PostgreSQL. `MAX_UPLOAD_BYTES` defaults to 10485760 (10 MiB) and is capped at 100 MiB. Allowed extensions are PDF, DOCX, XLSX, PPTX, ZIP, PNG, JPG/JPEG, TXT, CSV and SQL. Binary signatures are checked and text must be UTF-8. These checks do not scan for malware. For deployment, configure matching proxy limits, request rate limits and antivirus scanning appropriate to the school. Downloads use the original sanitized filename even if a teacher later changes the title.

## Verify

`npm test` exercises migrations, password assignment, login throttling, password rotation, signed Microsoft and Google responses using simulated provider HTTP endpoints, active accounts, session expiry, logout, CSRF, bearer verification, course permissions, file upload and download, and exam workflows against isolated PGlite databases. No provider secrets or school database connection are needed.
