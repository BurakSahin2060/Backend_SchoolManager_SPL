import test from 'node:test';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { createTestLogin } from '../dev/local-api.js';
import { randomUUID as id } from 'node:crypto';

test('workspace persists course changes and protects private course data', async (t) => {
  const origin = 'http://127.0.0.1:5175';
  const { app, password, close } = await createTestLogin(origin);
  t.after(close);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port + '/api/v1';
  const headers = { origin, 'X-School-Request': '1', 'Content-Type': 'application/json' };
  async function login(username) {
    const res = await fetch(base + '/auth/password', {
      method: 'POST',
      headers,
      body: JSON.stringify({ username, password }),
    });
    assert.equal(res.status, 204);
    return res.headers.get('set-cookie').split(';')[0];
  }
  const teacher = await login('teacher'),
    student = await login('student');
  const [course] = await (await fetch(base + '/courses', { headers: { cookie: teacher } })).json();
  const url = base + '/courses/' + course.id + '/workspace?role=';
  async function call(cookie, role, body, status = 200) {
    const res = await fetch(url + role, {
      headers: { ...headers, cookie },
      method: body ? 'PATCH' : 'GET',
      body: JSON.stringify(body),
    });
    const data = await res.json();
    assert.equal(res.status, status, JSON.stringify(data).slice(0, 500));
    return data;
  }
  const first = await call(teacher, 'teacher');
  await call(student, 'teacher', undefined, 403);
  await call(student, 'student', { revision: 0, changes: { grades: [] } }, 400);
  const classId = course.id,
    studentId = first.data.students[0].id,
    teacherId = first.teachers[0].id;
  const topic = { ...first.data.topics[0], id: id(), name: 'New', status: 'current', order: 2 };
  const topicId = topic.id;
  const lesson = {
    id: id(),
    classId,
    kind: 'lesson',
    teacherId,
    topicId,
    title: 'Lesson',
    start: '2099-01-05T09:00',
    end: '2099-01-05T10:00',
  };
  const slot = { id: id(), topicId, teacherId, start: '2099-01-05T10:00', end: '2099-01-05T10:20' };
  const assessment = { id: id(), topicId, title: 'Check', kind: 'check', date: '2099-01-05', weight: 1 };
  const added = id();
  await call(teacher, 'teacher', {
    revision: 0,
    changes: {
      topics: [...first.data.topics, topic],
      lessons: [lesson],
      slots: [slot],
      assessments: [assessment],
      students: [{ id: added, email: 'added@example.test', firstName: 'New', lastName: 'Student' }],
      groups: [{ id: id(), classId, name: 'Team', studentIds: [studentId, added] }],
      grades: [
        { studentId, assessmentId: assessment.id, value: 2 },
        { studentId: added, assessmentId: assessment.id, value: 4 },
      ],
      tasks: [
        { id: id(), classId, title: 'Staff only', done: false, kind: 'issue' },
        { id: id(), classId, title: 'News', visibility: 'class', done: false, kind: 'todo' },
      ],
      materials: [
        {
          id: id(),
          topicId,
          title: 'Note',
          content: '# Text',
          type: 'markdown',
          url: '#',
          updatedAt: '2026-01-01',
        },
      ],
      attendance: [{ eventId: lesson.id, absentStudentIds: [studentId] }],
    },
  });
  await call(
    teacher,
    'teacher',
    {
      revision: 1,
      changes: {
        students: [{ id: id(), email: 'ADDED@example.test', firstName: 'New', lastName: 'Duplicate' }],
      },
    },
    409,
  );
  const form = new FormData();
  form.set('file', new Blob(['SELECT 1;']), 'course.sql');
  const file = await fetch(base + '/courses/' + classId + '/topics/' + topicId + '/files', {
    method: 'POST',
    headers: { origin, 'X-School-Request': '1', cookie: teacher },
    body: form,
  });
  assert.equal(file.status, 201);
  const view = await call(student, 'student');
  assert.equal(view.data.students.length, 1);
  assert.equal(view.data.tasks.length, 1);
  assert.equal(view.data.attendance.length, 0);
  assert.equal(view.data.groups.length, 0);
  assert.deepEqual(
    view.data.grades.map((g) => g.value),
    [2],
  );
  assert.equal(view.files[0].title, 'course.sql');
  assert.equal(view.data.materials[0].content, '# Text');
  assert.equal(view.data.events.find((x) => x.id === lesson.id).start, lesson.start);
  const privateEvent = { ...lesson, id: id(), kind: 'private', ownerStudentId: studentId };
  await call(student, 'student', { revision: 0, changes: { booking: { id: slot.id, book: true } } }, 409);
  await call(
    student,
    'student',
    { revision: 1, changes: { privateEvents: [{ ...privateEvent, ownerStudentId: added }] } },
    422,
  );
  await call(student, 'student', {
    revision: 1,
    changes: {
      booking: { id: slot.id, book: true },
      privateEvents: [privateEvent],
      responses: [{ eventId: lesson.id, rating: 2, comment: 'Helpful' }],
    },
  });
  const result = await call(teacher, 'teacher');
  assert.equal(result.data.slots[0].bookedByStudentId, studentId);
  assert.equal(result.data.responses[0].comment, 'Helpful');
  assert.equal(
    result.data.events.some((x) => x.kind === 'private'),
    false,
  );
  assert.equal(result.data.groups.length, 1);
  assert.equal(result.data.attendance.length, 1);
  assert.equal(result.data.students.length, 2);
  assert.equal(result.data.responses[0].studentId, undefined);
  const mine = await call(student, 'student');
  assert.ok(mine.data.events.some((x) => x.kind === 'private'));
  assert.equal(mine.data.responses.length, 0);
  await call(student, 'student', { revision: 2, changes: { booking: { id: slot.id, book: false } } });
  await call(teacher, 'teacher', {
    revision: 3,
    changes: { removedLessons: [lesson.id], topics: first.data.topics },
  });
  assert.equal((await call(student, 'student')).files.length, 0);
});
