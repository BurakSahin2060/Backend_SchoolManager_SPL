# School Manager API

A Node.js REST API for the exam workflows in the School Manager PostgreSQL ER diagram. Course enrollment and teaching assignments control access. A user with both profiles can act in either capacity when the corresponding course assignment exists.

## Run locally

Requires Node.js 22.9+ and PostgreSQL 13+. The API uses the existing school schema. Start it on a machine that can reach the PostgreSQL host through the Labor Network VPN.

```sh
npm ci
cp .env.example .env
npm start
```

Set `DATABASE_URL` to the actual database name and credentials. The example uses TLS certificate and hostname verification. If the school uses a private certificate authority, configure its CA using `sslrootcert` in the connection URL. Set `FRONTEND_ORIGIN` to the browser application's origin, including its port. Leave it unset for same-origin requests. `GET /health` checks whether the HTTP process is running.

### Identity provider

Set `AUTH_ISSUER`, `AUTH_AUDIENCE`, and `AUTH_JWKS_URL` to the school's trusted identity provider settings. The frontend sends an RS256 access token for this API as `Authorization: Bearer <access-token>`. The token's `sub` claim must be the UUID of an existing `users.id`. If the school uses Google sign-in, its Google subject must be mapped to the school's user UUID by the identity provider or an authentication service that issues these API tokens.

The API expects the active account status to be `active` and writes the registration status `registered`. Confirm these values and the column constraints against the school SQL before deployment. The ER diagram was the schema reference for this implementation.

## Frontend endpoints

All paths in the table start with `/api/v1`. Request and response fields use snake_case. `/me` returns the user's profile flags, while course objects return the user's roles for that specific course.

| Method | Path | Access and response |
| --- | --- | --- |
| GET | `/me` | Signed-in user's ID, email, name, and student and teacher flags |
| GET | `/courses` | Courses the user belongs to |
| GET | `/courses/:courseId` | Course details and membership flags |
| GET | `/courses/:courseId/students` | Assigned teacher's class roster |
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

Topic pools and materials are managed outside this API and are shared across courses. Exam metadata and materials are visible to course members. The API uses course membership for registration eligibility and leaves scheduling limits such as slot capacity and registration deadlines to future school rules.

## Verify

`npm test` exercises the HTTP API against an isolated PGlite database built from the ER diagram. It covers course visibility, role restrictions, exam creation and rescheduling, materials, registration, grade privacy, and deletion safeguards. The test substitutes token verification so it can run without school identity infrastructure.
