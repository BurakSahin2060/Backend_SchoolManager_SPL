# ER Model

This diagram summarizes the tables and foreign-key relationships in the PostgreSQL schema. It uses Mermaid ER notation, which is rendered in Markdown viewers that support Mermaid (including GitHub).

## Connecting to the database

Connect to the Labor Network VPN before connecting to the database.

- Hostname: `labor3061.labor.ad.htldornbirn.at`
- IP address: `10.115.3.61`
- Port: `5432`

```mermaid
erDiagram
    USERS {
        UUID id PK
        TEXT email UK
        TEXT first_name
        TEXT last_name
        TEXT status
        TIMESTAMPTZ created_at
    }

    USER_IDENTITIES {
        UUID id PK
        UUID user_id FK
        TEXT provider
        TEXT issuer
        TEXT provider_subject
        TEXT password_hash
        TIMESTAMPTZ created_at
        TIMESTAMPTZ last_login_at
    }

    USER_SESSIONS {
        UUID id PK
        UUID identity_id FK
        UUID user_id FK
        TEXT token_hash UK
        TIMESTAMPTZ created_at
        TIMESTAMPTZ expires_at
        TIMESTAMPTZ revoked_at
    }

    TOPIC_FILES {
        UUID id PK
        UUID topic_id FK
        UUID course_id FK
        UUID uploaded_by FK
        TEXT title
        TEXT original_filename
        TEXT mime_type
        BIGINT file_size
        BYTEA file_data
        TIMESTAMPTZ created_at
    }

    STUDENT_PROFILES {
        UUID user_id PK, FK
        TEXT student_number UK
    }

    TEACHER_PROFILES {
        UUID user_id PK, FK
        TEXT employee_number UK
    }

    TOPIC_POOLS {
        UUID id PK
        TEXT name
        TEXT description
    }

    TOPICS {
        UUID id PK
        UUID pool_id FK
        TEXT name
        TEXT description
        JSONB metadata
    }

    TOPIC_MATERIALS {
        UUID id PK
        UUID topic_id FK
        TEXT title
        JSONB content
    }

    COURSE_WORKSPACES {
        uuid course_id PK,FK
        uuid pool_id FK,UK
        integer revision
        jsonb state
        timestamptz updated_at
    }
    STUDENT_PLANS {
        uuid course_id PK,FK
        uuid student_id PK,FK
        jsonb events
    }

    COURSES {
        UUID id PK
        TEXT name
        TEXT academic_year
    }

    COURSE_STUDENTS {
        UUID course_id PK, FK
        UUID student_id PK, FK
    }

    COURSE_TEACHERS {
        UUID course_id PK, FK
        UUID teacher_id PK, FK
    }

    LESSONS {
        UUID id PK
        UUID course_id FK
        UUID teacher_id FK
        TIMESTAMPTZ starts_at
        TIMESTAMPTZ ends_at
        TEXT location
        TEXT status
    }

    EXAMS {
        UUID id PK
        UUID course_id FK
        UUID topic_pool_id FK
        TEXT title
        TEXT description
        TIMESTAMPTZ starts_at
        JSONB metadata
    }

    EXAM_STUDENTS {
        UUID exam_id PK, FK
        UUID student_id PK, FK
        TEXT status
    }

    GRADES {
        UUID id PK
        UUID exam_id FK
        UUID student_id FK
        NUMERIC score
        TEXT grade_value
        TEXT feedback
        TIMESTAMPTZ graded_at
    }

    LESSON_NOTES {
        UUID id PK
        UUID lesson_id FK
        UUID teacher_id FK
        TEXT content
        JSONB metadata
        TIMESTAMPTZ created_at
    }

    LESSON_ISSUES {
        UUID id PK
        UUID lesson_id FK
        UUID teacher_id FK
        TEXT title
        TEXT description
        TEXT status
        TEXT priority
        TIMESTAMPTZ resolved_at
    }

    LESSON_FEEDBACK {
        UUID id PK
        UUID lesson_id FK
        UUID student_id FK
        SMALLINT rating
        TEXT comment
        JSONB answers
        TIMESTAMPTZ created_at
    }

    USERS ||--o{ USER_IDENTITIES : links
    USERS ||--o{ USER_SESSIONS : opens
    USER_IDENTITIES ||--o{ USER_SESSIONS : authenticates
    TOPICS ||--o{ TOPIC_FILES : contains
    COURSES ||--o| COURSE_WORKSPACES : configures
    TOPIC_POOLS o|--o| COURSE_WORKSPACES : supplies
    COURSE_STUDENTS ||--o| STUDENT_PLANS : owns
    COURSES ||--o{ TOPIC_FILES : restricts
    USERS ||--o{ TOPIC_FILES : uploads
    USERS ||--o| STUDENT_PROFILES : has
    USERS ||--o| TEACHER_PROFILES : has

    TOPIC_POOLS ||--o{ TOPICS : contains
    TOPICS ||--o{ TOPIC_MATERIALS : has

    COURSES ||--o{ COURSE_STUDENTS : enrolls
    STUDENT_PROFILES ||--o{ COURSE_STUDENTS : joins
    COURSES ||--o{ COURSE_TEACHERS : assigns
    TEACHER_PROFILES ||--o{ COURSE_TEACHERS : teaches

    COURSES ||--o{ LESSONS : schedules
    TEACHER_PROFILES ||--o{ LESSONS : teaches
    COURSES ||--o{ EXAMS : contains
    TOPIC_POOLS o|--o{ EXAMS : uses

    EXAMS ||--o{ EXAM_STUDENTS : has
    STUDENT_PROFILES ||--o{ EXAM_STUDENTS : registers
    EXAM_STUDENTS ||--o| GRADES : receives

    LESSONS ||--o{ LESSON_NOTES : has
    TEACHER_PROFILES ||--o{ LESSON_NOTES : writes
    LESSONS ||--o{ LESSON_ISSUES : has
    TEACHER_PROFILES ||--o{ LESSON_ISSUES : reports
    LESSONS ||--o{ LESSON_FEEDBACK : receives
    STUDENT_PROFILES ||--o{ LESSON_FEEDBACK : submits
```

## Reading the diagram

The migration in [001_auth_files.sql](migrations/001_auth_files.sql) adds identities, sessions and course files.
The unique identity key is `(provider, issuer, provider_subject)`. Microsoft uses the tenant object ID
of the user and Google uses the account subject. Removing an identity invalidates its sessions.
The [password migration](migrations/002_password_login.sql) adds a nullable `password_hash`.
Only password identities can have a hash. Each user has at most one password identity,
whose subject is the normalized login name and whose issuer is `urn:school-manager:password`.
Course files are separate from shared topic materials. Removing the last matching exam hides the
files until a course exam uses the pool again. The migration runner also maintains an internal
`school_manager_migrations` history with name, checksum and application time.

- `PK` marks a primary key, `FK` a foreign key, and `UK` a unique column. A pair of `PK` fields in a join table forms a composite primary key.
- `||` means exactly one, `o|` means zero or one, and `o{` means zero or many. For example, each course can have many student enrollments, while each enrollment belongs to exactly one course.
- Migration `003_course_workspace.sql` adds optional course data and a private plan per enrollment. The `visible_course_topics` view combines exam pools with the course-owned pool and excludes topics hidden in the course. The JSON fields and their access rules are described in [README.md](README.md#course-workspace).
- `course_students` and `course_teachers` resolve many-to-many relationships between courses and students or teachers. `exam_students` records exam registrations.
- A grade references an `exam_students` row by the composite `(exam_id, student_id)` foreign key. The schema allows at most one grade for each registration.
- A user may have no profile, a student profile, a teacher profile, or both; the schema does not enforce role exclusivity.
- `exams.topic_pool_id` is optional. Relationship lines show only constraints declared in the SQL; they do not imply additional business rules such as a lesson's teacher needing to be assigned to its course.

The diagram reflects the SQL schema provided for this project; update it when the schema changes.
