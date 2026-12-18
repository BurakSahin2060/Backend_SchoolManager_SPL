import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { createApp } from '../src/app.js';
import { migrate } from '../src/migrate.js';

test('exam lifecycle, role restrictions, and grade privacy', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    CREATE TABLE users (id uuid PRIMARY KEY, email text UNIQUE, first_name text, last_name text, status text);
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
  `);
  assert.match(await migrate(db), /^Applied/);
  assert.equal(await migrate(db), 'Already applied');
  const [teacher, student, classmate, outsider, course, poolId, topic, material] =
    Array.from({ length: 8 }, () => randomUUID());
  for (const [name, id] of Object.entries({ teacher, student, classmate, outsider })) {
    await db.query("INSERT INTO users VALUES ($1, $2, $3, 'Example', 'active')", [id, `${name}@example.edu`, name]);
  }
  await db.query("INSERT INTO courses VALUES ($1, 'Computing', '2026/27')", [course]);
  await db.query('INSERT INTO teacher_profiles VALUES ($1), ($2)', [teacher, outsider]);
  await db.query('INSERT INTO course_teachers VALUES ($1, $2)', [course, teacher]);
  await db.query("INSERT INTO student_profiles VALUES ($1, 'S1'), ($2, 'S2')", [student, classmate]);
  await db.query('INSERT INTO course_students VALUES ($1, $2), ($1, $3)', [course, student, classmate]);
  await db.query("INSERT INTO topic_pools VALUES ($1, 'Databases', NULL)", [poolId]);
  await db.query("INSERT INTO topics VALUES ($1, $2, 'SQL', NULL, NULL)", [topic, poolId]);
  await db.query("INSERT INTO topic_materials VALUES ($1, $2, 'Practice', '{}')", [material, topic]);

  const app = createApp({
    pool: {
      query: db.query.bind(db),
      async connect() { return { query: db.query.bind(db), release() {} }; },
    },
    verifyToken: async token => token,
    uploadLimit: 80,
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));

  async function request(user, method, path, status, body) {
    const headers = {};
    if (user) headers.authorization = `Bearer ${user}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1${path}`, {
      method, headers, body: JSON.stringify(body),
    });
    const data = status === 204 ? await response.text() : await response.json();
    assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(data)}`);
    return data;
  }

  await request(null, 'GET', '/me', 401);
  assert.equal((await request(student, 'GET', '/courses', 200))[0].id, course);
  const schedule = `/courses/${course}/exams`;
  const examInput = { title: 'SQL basics', starts_at: '2026-12-10T09:00:00+01:00', topic_pool_id: poolId };
  await request(student, 'POST', schedule, 403, examInput);
  await request(teacher, 'POST', schedule, 400, { ...examInput, starts_at: 'tomorrow' });
  assert.equal((await request(teacher, 'GET', `/courses/${course}/topic-pools`, 200))[0].id, poolId);
  assert.equal((await request(teacher, 'GET', `/courses/${course}/students`, 200)).length, 2);
  const exam = await request(teacher, 'POST', schedule, 201, examInput);
  const path = `/exams/${exam.id}`;
  assert.equal((await request(student, 'GET', path, 200)).title, exam.title);
  await request(outsider, 'GET', path, 404);
  await request(outsider, 'PATCH', path, 404, { title: 'Unauthorized' });
  assert.equal((await request(student, 'GET', `${path}/topics`, 200))[0].materials[0].id, material);
  const endpoint = '/courses/' + course + '/topics/' + topic + '/files';
  const base = 'http://127.0.0.1:' + server.address().port + '/api/v1';
  const upload = (user, name, data) => {
    const form = new FormData();
    form.set('file', new Blob([data]), name);
    return fetch(base + endpoint, { method: 'POST', headers: { authorization: 'Bearer ' + user }, body: form });
  };
  assert.equal((await upload(student, 'file.txt', 'text')).status, 403);
  assert.equal((await upload(teacher, 'file.pdf', 'text')).status, 415);
  assert.equal((await upload(teacher, 'file.exe', 'text')).status, 415);
  assert.equal((await upload(teacher, 'file.txt', 'a'.repeat(81))).status, 413);
  const contents = 'SELECT 1; -- Übung';
  const response = await upload(teacher, 'Übung.sql', contents);
  const file = await response.json();
  assert.equal(response.status, 201, JSON.stringify(file));
  assert.equal(file.original_filename, 'Übung.sql');
  assert.equal(file.file_data, undefined);
  assert.equal((await request(student, 'GET', endpoint, 200))[0].id, file.id);
  const target = '/files/' + file.id;
  assert.equal((await request(student, 'GET', path + '/topics', 200))[0].files[0].id, file.id);
  await request(null, 'GET', target + '/download', 401);
  const otherCourse = randomUUID();
  await db.query("INSERT INTO courses VALUES ($1,'Other','2026/27')", [otherCourse]);
  await db.query('INSERT INTO course_teachers VALUES ($1,$2)', [otherCourse, outsider]);
  const shared = await request(outsider, 'POST', '/courses/' + otherCourse + '/exams', 201, examInput);
  assert.deepEqual((await request(outsider, 'GET', '/exams/' + shared.id + '/topics', 200))[0].files, []);
  await request(outsider, 'GET', target + '/download', 404);
  await request(student, 'PATCH', target, 403, { title: 'Denied' });
  await request(student, 'DELETE', target, 403);
  assert.equal((await request(teacher, 'PATCH', target, 200, { title: 'Renamed' })).title, 'Renamed');
  const download = await fetch(base + target + '/download', { headers: { authorization: 'Bearer ' + student } });
  assert.match(download.headers.get('content-disposition'), /attachment/);
  assert.equal(await download.text(), contents);
  await request(teacher, 'DELETE', target, 204);
  await request(student, 'GET', target + '/download', 404);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const picture = await upload(teacher, 'Bild.png', png);
  assert.equal(picture.status, 201);
  const pictureUrl = '/files/' + (await picture.json()).id + '/download';
  const binary = await fetch(base + pictureUrl, { headers: { authorization: 'Bearer ' + student } });
  assert.equal(binary.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await binary.arrayBuffer()), png);
  await request(teacher, 'PATCH', path, 200, { topic_pool_id: null });
  await request(student, 'GET', pictureUrl, 404);
  await request(teacher, 'PATCH', path, 200, { topic_pool_id: poolId });
  assert.deepEqual(await request(student, 'GET', `${schedule}?from=2026-12-11T00:00:00Z`, 200), []);
  const rescheduled = await request(teacher, 'PATCH', path, 200, { starts_at: '2026-12-11T09:00:00Z' });
  assert.equal(rescheduled.starts_at, '2026-12-11T09:00:00.000Z');
  assert.equal(rescheduled.title, exam.title);

  const self = `${path}/registrations/me`;
  assert.equal(await request(student, 'GET', self, 200), null);
  const registration = await request(student, 'PUT', self, 200);
  assert.deepEqual(await request(student, 'PUT', self, 200), registration);
  await request(classmate, 'PUT', self, 200);
  await request(classmate, 'DELETE', self, 204);
  await request(student, 'GET', `${path}/registrations`, 403);
  const gradePath = `${path}/grades/${student}`;
  await request(student, 'PUT', gradePath, 403, { grade_value: '1' });
  await request(teacher, 'PUT', `${path}/grades/${classmate}`, 404, { grade_value: '1' });
  const grade = await request(teacher, 'PUT', gradePath, 200, { grade_value: '2', score: 85.5 });
  const revised = await request(teacher, 'PUT', gradePath, 200, { grade_value: '1', feedback: 'Well done' });
  assert.equal(revised.id, grade.id);
  assert.equal((await request(student, 'GET', '/grades/me', 200))[0].grade_value, '1');
  assert.deepEqual(await request(classmate, 'GET', '/grades/me', 200), []);
  assert.equal((await request(teacher, 'GET', `${path}/registrations`, 200))[0].grade_id, grade.id);
  await request(student, 'DELETE', self, 409);
  await request(teacher, 'DELETE', path, 409);
  const disposable = await request(teacher, 'POST', schedule, 201, examInput);
  await request(teacher, 'DELETE', `/exams/${disposable.id}`, 204);
  await request(student, 'GET', `/exams/${disposable.id}`, 404);
});
