CREATE TABLE users (id uuid PRIMARY KEY, email text NOT NULL UNIQUE, first_name text, last_name text, status text);
CREATE TABLE student_profiles (user_id uuid PRIMARY KEY REFERENCES users, student_number text UNIQUE);
CREATE TABLE teacher_profiles (user_id uuid PRIMARY KEY REFERENCES users);
CREATE TABLE courses (id uuid PRIMARY KEY, name text, academic_year text);
CREATE TABLE course_students (
  course_id uuid REFERENCES courses, student_id uuid REFERENCES student_profiles, PRIMARY KEY (course_id, student_id)
);
CREATE TABLE course_teachers (
  course_id uuid REFERENCES courses, teacher_id uuid REFERENCES teacher_profiles, PRIMARY KEY (course_id, teacher_id)
);
CREATE TABLE topic_pools (id uuid PRIMARY KEY, name text, description text);
CREATE TABLE topics (id uuid PRIMARY KEY, pool_id uuid REFERENCES topic_pools, name text, description text, metadata jsonb);
CREATE TABLE topic_materials (id uuid PRIMARY KEY, topic_id uuid REFERENCES topics, title text, content jsonb);
CREATE TABLE exams (
  id uuid PRIMARY KEY, course_id uuid NOT NULL REFERENCES courses, topic_pool_id uuid REFERENCES topic_pools,
  title text NOT NULL, description text, starts_at timestamptz NOT NULL, metadata jsonb
);
CREATE TABLE exam_students (
  exam_id uuid REFERENCES exams ON DELETE CASCADE, student_id uuid REFERENCES student_profiles, status text NOT NULL,
  PRIMARY KEY (exam_id, student_id)
);
CREATE TABLE grades (
  id uuid PRIMARY KEY, exam_id uuid, student_id uuid, score numeric, grade_value text NOT NULL,
  feedback text, graded_at timestamptz,
  UNIQUE (exam_id, student_id),
  FOREIGN KEY (exam_id, student_id) REFERENCES exam_students ON DELETE CASCADE
);

CREATE TABLE lessons (
  id uuid PRIMARY KEY, course_id uuid REFERENCES courses, teacher_id uuid REFERENCES teacher_profiles,
  starts_at timestamptz, ends_at timestamptz, location text, status text
);
CREATE TABLE lesson_feedback (
  id uuid PRIMARY KEY, lesson_id uuid REFERENCES lessons, student_id uuid REFERENCES student_profiles,
  rating smallint, comment text, created_at timestamptz DEFAULT now(), UNIQUE (lesson_id,student_id)
);
