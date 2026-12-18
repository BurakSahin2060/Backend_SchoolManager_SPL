-- One revision boundary per course for collaborative edits.
CREATE TABLE course_workspaces (
  course_id uuid PRIMARY KEY REFERENCES courses(id) ON DELETE CASCADE,
  pool_id uuid UNIQUE REFERENCES topic_pools(id),
  revision integer NOT NULL DEFAULT 0,
  state jsonb NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE student_plans (
  course_id uuid NOT NULL,
  student_id uuid NOT NULL,
  events jsonb NOT NULL DEFAULT '[]',
  PRIMARY KEY (course_id, student_id),
  FOREIGN KEY (course_id, student_id) REFERENCES course_students(course_id, student_id) ON DELETE CASCADE
);

-- Shared exam pools stay intact. A course can also own topics before its first exam.
CREATE VIEW visible_course_topics AS
SELECT DISTINCT c.id AS course_id, t.id AS topic_id
FROM courses c
LEFT JOIN course_workspaces w ON w.course_id=c.id
JOIN topics t ON t.pool_id=w.pool_id OR EXISTS (
  SELECT 1 FROM exams e WHERE e.course_id=c.id AND e.topic_pool_id=t.pool_id
)
WHERE NOT COALESCE(w.state->'hiddenTopics' ? t.id::text, false);
