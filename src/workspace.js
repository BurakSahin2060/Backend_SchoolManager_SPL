import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { fileMetadata } from './files.js';

const uuid = z.uuid();
const label = z.string().trim().min(1).max(300);
const date = z.iso.date();
const time = z.iso.datetime({ local: true, precision: -1 }).refine((value) => value.length === 16);
const timed = {
  id: uuid,
  start: time,
  end: time,
  teacherId: z.string(),
  room: z.string().max(200).optional(),
};
const validTime = (e) => e.start < e.end && e.start.slice(0, 10) === e.end.slice(0, 10);
const event = z.object({ ...timed, classId: uuid, topicId: uuid.optional(), title: label });
const slot = z
  .object({ ...timed, topicId: uuid, teacherId: uuid, bookedByStudentId: uuid.optional() })
  .refine(validTime);
const topic = z
  .object({
    id: uuid,
    classId: uuid,
    name: label,
    description: z.string().max(20000),
    learningGoals: z.array(label),
    order: z.number().int(),
    status: z.enum(['planned', 'current', 'next', 'done']),
    color: z.enum([
      'blue',
      'violet',
      'teal',
      'orange',
      'rose',
      'green',
      'indigo',
      'cyan',
      'pink',
      'brown',
      'lime',
      'slate',
    ]),
    sprint: z.object({ start: date, end: date }),
    checkAssessmentId: uuid.optional(),
  })
  .refine((t) => t.sprint.start <= t.sprint.end);
const assessment = z.object({
  id: uuid,
  topicId: uuid,
  title: label,
  date,
  kind: z.enum(['exercise', 'exam', 'check']),
  weight: z.number().positive().max(10000).optional(),
});
const material = z
  .object({
    id: uuid,
    topicId: uuid,
    title: label,
    type: z.enum(['markdown', 'link', 'video', 'onenote']),
    url: z.string().max(4096),
    content: z.string().max(1048576).optional(),
    sizeBytes: z.number().optional(),
    updatedAt: date,
  })
  .refine((m) => (m.type === 'markdown' ? m.url === '#' && !!m.content : /^https?:\/\//i.test(m.url)));
const teacherFields = z
  .strictObject({
    topics: z.array(topic),
    materials: z.array(material),
    assessments: z.array(assessment),
    grades: z.array(
      z.object({
        studentId: uuid,
        assessmentId: uuid,
        value: z.number().int().min(1).max(5).nullable(),
        feedback: z.string().max(10000).optional(),
      }),
    ),
    students: z.array(
      z.object({ id: uuid, firstName: label, lastName: label, email: z.email().max(254).toLowerCase() }),
    ),
    groups: z.array(z.object({ id: uuid, classId: uuid, name: label, studentIds: z.array(uuid) })),
    tasks: z.array(
      z.object({
        id: uuid,
        classId: uuid,
        title: label,
        done: z.boolean(),
        kind: z.enum(['issue', 'todo']),
        dueDate: date.optional(),
        visibility: z.enum(['teacher', 'class']).optional(),
      }),
    ),
    attendance: z.array(
      z.object({ eventId: uuid, absentStudentIds: z.array(uuid), recordedAt: z.iso.datetime().optional() }),
    ),
    lessons: z.array(event.extend({ kind: z.literal('lesson') }).refine(validTime)),
    removedLessons: z.array(uuid),
    slots: z.array(slot),
  })
  .partial();
const studentFields = z
  .strictObject({
    privateEvents: z.array(
      event.extend({ kind: z.literal('private'), ownerStudentId: uuid }).refine(validTime),
    ),
    booking: z.object({ id: uuid, book: z.boolean() }),
    responses: z.array(
      z.object({ eventId: uuid, rating: z.number().int().min(1).max(5), comment: z.string().max(2000) }),
    ),
  })
  .partial();

async function rows(db, sql, ...params) {
  return (await db.query(sql, params)).rows;
}
const localTime = (field) => `to_char((${field}) AT TIME ZONE 'Europe/Vienna','YYYY-MM-DD"T"HH24:MI')`;
const schoolDay = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Vienna' }).format(new Date());

async function readCourse(db, courseId, userId, teacher, record) {
  const { revision, state: s } = record;
  const today = schoolDay();
  const people = await rows(
    db,
    `SELECT u.id,u.first_name AS "firstName",u.last_name AS "lastName",
    left(u.first_name,1)||'. '||u.last_name AS "shortName",'teacher' AS role
    FROM users u JOIN course_teachers ct ON ct.teacher_id=u.id WHERE ct.course_id=$1
    ORDER BY (u.id=$2) DESC,u.last_name,u.id`,
    courseId,
    userId,
  );
  const students = await rows(
    db,
    `SELECT u.id,u.first_name AS "firstName",u.last_name AS "lastName",
    'student' AS role,c.course_id AS "classId" FROM users u JOIN course_students c ON c.student_id=u.id
    WHERE c.course_id=$1 AND ($2 OR u.id=$3) ORDER BY u.last_name,u.first_name`,
    courseId,
    teacher,
    userId,
  );
  const rawTopics = await rows(
    db,
    `SELECT t.id,t.name,coalesce(t.description,'') AS description FROM topics t
    JOIN visible_course_topics v ON v.topic_id=t.id WHERE v.course_id=$1 ORDER BY t.name,t.id`,
    courseId,
  );
  const topics = rawTopics.map(
    (t, i) =>
      s.topics?.find((x) => x.id === t.id) ?? {
        ...t,
        classId: courseId,
        order: i + 1,
        status: 'planned',
        color: ['blue', 'violet', 'teal', 'orange'][i % 4],
        learningGoals: [],
        sprint: { start: today, end: today },
      },
  );
  const visible = new Set(topics.map((t) => t.id));
  const associated = (item) => visible.has(item.topicId);
  const lessons = await rows(
    db,
    `SELECT id,teacher_id AS "teacherId",course_id AS "classId",
    ${localTime('starts_at')} AS start,${localTime('ends_at')} AS "end",location AS room
    FROM lessons WHERE course_id=$1 AND status IS DISTINCT FROM 'cancelled' ORDER BY starts_at`,
    courseId,
  );
  const events = lessons.map((l) => ({
    ...l,
    room: l.room ?? undefined,
    kind: 'lesson',
    title: 'Unterricht',
    ...s.lessonInfo?.[l.id],
  }));
  const exams = await rows(
    db,
    `SELECT id,title,'exam' AS kind,course_id AS "classId",
    ${localTime('starts_at')} AS start,
    ${localTime("starts_at + CASE WHEN metadata->>'duration_minutes' ~ '^[0-9]{1,4}$' THEN (metadata->>'duration_minutes')::int ELSE 60 END * interval '1 minute'")} AS "end"
    FROM exams WHERE course_id=$1 ORDER BY starts_at`,
    courseId,
  );
  events.push(...exams.map((e) => ({ ...e, teacherId: people[0]?.id ?? '' })));
  if (!teacher) {
    const [plan] = await rows(
      db,
      'SELECT events FROM student_plans WHERE course_id=$1 AND student_id=$2',
      courseId,
      userId,
    );
    events.push(...(plan?.events ?? []));
  }
  const responses = teacher
    ? await rows(
        db,
        `SELECT f.id,f.lesson_id AS "eventId",f.rating,coalesce(f.comment,'') AS comment
    FROM lesson_feedback f JOIN lessons l ON l.id=f.lesson_id WHERE l.course_id=$1 AND l.status IS DISTINCT FROM 'cancelled'
    ORDER BY f.created_at DESC`,
        courseId,
      )
    : [];
  const examGrades = await rows(
    db,
    `SELECT g.exam_id AS "examId",g.student_id AS "studentId",e.title,
    g.grade_value AS value,g.feedback,g.score FROM grades g JOIN exams e ON e.id=g.exam_id
    WHERE e.course_id=$1 AND ($2 OR g.student_id=$3) ORDER BY e.starts_at DESC`,
    courseId,
    teacher,
    userId,
  );
  const shared = await rows(
    db,
    `SELECT m.id,m.title,m.topic_id AS "topicId",m.content FROM topic_materials m
    JOIN visible_course_topics v ON v.topic_id=m.topic_id WHERE v.course_id=$1 ORDER BY m.title`,
    courseId,
  );
  const files = await rows(
    db,
    `SELECT ${fileMetadata} FROM topic_files WHERE course_id=$1 AND topic_id IN
    (SELECT topic_id FROM visible_course_topics WHERE course_id=$1) ORDER BY created_at DESC`,
    courseId,
  );
  const assessments = (s.assessments ?? []).filter(associated);
  const marks = new Map((s.grades ?? []).map((g) => [g.assessmentId + g.studentId, g]));
  const grades = assessments.flatMap((a) =>
    students.map((u) => marks.get(a.id + u.id) ?? { studentId: u.id, assessmentId: a.id, value: null }),
  );
  const slots = (s.slots ?? [])
    .filter(associated)
    .map((b) =>
      teacher || !b.bookedByStudentId || b.bookedByStudentId === userId
        ? b
        : { ...b, bookedByStudentId: 'occupied' },
    );
  return {
    revision,
    today,
    teachers: people,
    examGrades,
    files,
    shared,
    data: {
      students,
      topics,
      events,
      assessments,
      grades,
      slots,
      responses,
      groups: teacher ? (s.groups ?? []) : [],
      attendance: teacher ? (s.attendance ?? []) : [],
      materials: (s.materials ?? []).filter(associated),
      tasks: (s.tasks ?? []).filter((t) => teacher || t.visibility === 'class'),
    },
  };
}

export function installWorkspace(api, { pool, courseAccess, requireRole, ApiError }) {
  const path = '/courses/:courseId/workspace';
  function check(condition, code = 'invalid_workspace') {
    if (!condition) throw new ApiError(422, code);
  }

  api.get(path, async (req, res) => {
    const courseId = uuid.parse(req.params.courseId);
    const role = z.enum(['teacher', 'student']).parse(req.query.role);
    requireRole(await courseAccess(pool, courseId, req.user.id), role);
    const [record] = await rows(
      pool,
      'SELECT state,revision FROM course_workspaces WHERE course_id=$1',
      courseId,
    );
    res.json(
      await readCourse(pool, courseId, req.user.id, role === 'teacher', record ?? { revision: 0, state: {} }),
    );
  });

  api.patch(path, async (req, res) => {
    const courseId = uuid.parse(req.params.courseId);
    const userId = req.user.id;
    const role = z.enum(['teacher', 'student']).parse(req.query.role);
    const { revision, changes } = z
      .strictObject({
        revision: z.number().int().nonnegative(),
        changes: role === 'teacher' ? teacherFields : studentFields,
      })
      .parse(req.body);
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      requireRole(await courseAccess(db, courseId, userId), role);
      await db.query('INSERT INTO course_workspaces(course_id) VALUES ($1) ON CONFLICT DO NOTHING', [
        courseId,
      ]);
      const [record] = await rows(
        db,
        'SELECT * FROM course_workspaces WHERE course_id=$1 FOR UPDATE',
        courseId,
      );
      if (revision !== record.revision) throw new ApiError(409, 'workspace_changed');
      const s = record.state;
      const previousSlots = s.slots ?? [];
      const topicIds = new Set(
        (await rows(db, 'SELECT topic_id FROM visible_course_topics WHERE course_id=$1', courseId)).map(
          (t) => t.topic_id,
        ),
      );
      const lessons = await rows(
        db,
        `SELECT id,teacher_id FROM lessons WHERE course_id=$1 AND status IS DISTINCT FROM 'cancelled'`,
        courseId,
      );
      const lessonIds = new Set(lessons.map((l) => l.id));
      for (const list of Object.values(changes)) {
        if (!Array.isArray(list)) continue;
        check(list.every((x) => !x.classId || x.classId === courseId));
        if (list[0]?.id) check(new Set(list.map((x) => x.id)).size === list.length);
      }
      if (role === 'student') {
        if (changes.privateEvents) {
          check(
            changes.privateEvents.every(
              (e) => e.ownerStudentId === userId && (!e.topicId || topicIds.has(e.topicId)),
            ),
          );
          await db.query(
            `INSERT INTO student_plans(course_id,student_id,events) VALUES ($1,$2,$3)
            ON CONFLICT (course_id,student_id) DO UPDATE SET events=excluded.events`,
            [courseId, userId, JSON.stringify(changes.privateEvents)],
          );
        }
        for (const response of changes.responses ?? []) {
          check(lessonIds.has(response.eventId));
          await db.query(
            `INSERT INTO lesson_feedback(id,lesson_id,student_id,rating,comment)
            VALUES(gen_random_uuid(),$1,$2,$3,$4) ON CONFLICT(lesson_id,student_id)
            DO UPDATE SET rating=excluded.rating,comment=excluded.comment,created_at=now()`,
            [response.eventId, userId, response.rating, response.comment],
          );
        }
        if (changes.booking) {
          const slot = s.slots?.find((x) => x.id === changes.booking.id);
          check(
            slot && topicIds.has(slot.topicId) && slot.start.slice(0, 10) >= schoolDay(),
            'slot_unavailable',
          );
          if (changes.booking.book) {
            check(
              !slot.bookedByStudentId &&
                !s.slots.some((x) => x.bookedByStudentId === userId && x.topicId === slot.topicId),
              'slot_unavailable',
            );
            slot.bookedByStudentId = userId;
          } else {
            check(slot.bookedByStudentId === userId, 'slot_unavailable');
            delete slot.bookedByStudentId;
          }
        }
      } else {
        const roster = new Set(
          (await rows(db, 'SELECT student_id FROM course_students WHERE course_id=$1', courseId)).map(
            (x) => x.student_id,
          ),
        );
        for (const student of changes.students ?? []) {
          const inserted = await db.query(
            `INSERT INTO users(id,email,first_name,last_name,status)
 SELECT $1,$2,$3,$4,'active' WHERE NOT EXISTS(SELECT 1 FROM users WHERE lower(email)=$2)
 ON CONFLICT DO NOTHING RETURNING id`,
            [student.id, student.email, student.firstName, student.lastName],
          );
          if (!inserted.rows.length) throw new ApiError(409, 'email_in_use');
          await db.query('INSERT INTO student_profiles(user_id) VALUES ($1)', [student.id]);
          await db.query('INSERT INTO course_students(course_id,student_id) VALUES($1,$2)', [
            courseId,
            student.id,
          ]);
          roster.add(student.id);
        }
        if (changes.topics) {
          check(changes.topics.filter((t) => t.status === 'current').length <= 1);
          const retained = new Set(changes.topics.map((t) => t.id));
          const removed = [...topicIds].filter((id) => !retained.has(id));
          s.hiddenTopics = [...(s.hiddenTopics ?? []), ...removed];
          for (const t of changes.topics) {
            if (topicIds.has(t.id)) {
              // Shared pools are also used by other courses. Only change the native record in a course-owned pool.
              if (record.pool_id)
                await db.query(
                  'UPDATE topics SET name=$1,description=$2 WHERE id=$3 AND pool_id=$4 AND (name,description) IS DISTINCT FROM ($1,$2)',
                  [t.name, t.description, t.id, record.pool_id],
                );
              continue;
            }
            if (!record.pool_id) {
              const [pool] = await rows(
                db,
                `INSERT INTO topic_pools(id,name) SELECT gen_random_uuid(),name||' · Unterricht' FROM courses WHERE id=$1 RETURNING id`,
                courseId,
              );
              record.pool_id = pool.id;
            }
            await db.query('INSERT INTO topics(id,pool_id,name,description) VALUES ($1,$2,$3,$4)', [
              t.id,
              record.pool_id,
              t.name,
              t.description,
            ]);
            topicIds.add(t.id);
          }
          for (const id of removed) topicIds.delete(id);
          // Preserve the course history when a topic is hidden.
          if (removed.length) {
            const removedChecks = new Set(
              (s.assessments ?? []).filter((a) => removed.includes(a.topicId)).map((a) => a.id),
            );
            const archived = { topics: removed };
            for (const key of ['slots', 'materials', 'assessments', 'grades']) {
              const hidden = (item) =>
                key === 'grades' ? removedChecks.has(item.assessmentId) : removed.includes(item.topicId);
              archived[key] = (s[key] ?? []).filter(hidden);
              s[key] = (s[key] ?? []).filter((item) => !hidden(item));
            }
            (s.archived ??= []).push(archived);
          }
          s.topics = changes.topics;
        }
        for (const key of ['groups', 'tasks', 'materials', 'assessments', 'grades', 'attendance', 'slots']) {
          if (!changes[key]) continue;
          check(changes[key].every((x) => !x.topicId || topicIds.has(x.topicId)));
          s[key] = changes[key];
        }
        if (changes.groups) check(changes.groups.every((g) => g.studentIds.every((id) => roster.has(id))));
        if (changes.grades) {
          const ids = new Set((s.assessments ?? []).map((a) => a.id));
          check(s.grades.every((g) => ids.has(g.assessmentId) && roster.has(g.studentId)));
        }
        if (changes.slots) {
          const original = previousSlots;
          const added = changes.slots.filter((x) => !original.some((y) => y.id === x.id));
          check(original.every((y) => changes.slots.some((x) => isDeepStrictEqual(x, y))));
          for (const b of added) {
            check(
              b.teacherId === userId &&
                !b.bookedByStudentId &&
                b.start.slice(0, 10) >= schoolDay() &&
                Date.parse(b.end + 'Z') - Date.parse(b.start + 'Z') === 1200000,
            );
            check(
              !s.slots.some(
                (x) => x.id !== b.id && x.teacherId === userId && x.start < b.end && x.end > b.start,
              ),
              'slot_unavailable',
            );
          }
        }
        s.lessonInfo ??= {};
        for (const e of changes.lessons ?? []) {
          check(!e.topicId || topicIds.has(e.topicId));
          if (lessonIds.has(e.id)) {
            await db.query(
              `UPDATE lessons SET starts_at=$1::timestamp AT TIME ZONE 'Europe/Vienna',
              ends_at=$2::timestamp AT TIME ZONE 'Europe/Vienna',location=$3 WHERE id=$4 AND course_id=$5`,
              [e.start, e.end, e.room ?? null, e.id, courseId],
            );
          } else {
            await db.query(
              `INSERT INTO lessons(id,course_id,teacher_id,starts_at,ends_at,location,status)
              VALUES($1,$2,$3,$4::timestamp AT TIME ZONE 'Europe/Vienna',$5::timestamp AT TIME ZONE 'Europe/Vienna',$6,'scheduled')`,
              [e.id, courseId, userId, e.start, e.end, e.room ?? null],
            );
            lessonIds.add(e.id);
          }
          s.lessonInfo[e.id] = { title: e.title, topicId: e.topicId };
        }
        for (const id of changes.removedLessons ?? []) {
          check(lessonIds.has(id));
          await db.query("UPDATE lessons SET status='cancelled' WHERE course_id=$1 AND id=$2", [
            courseId,
            id,
          ]);
          delete s.lessonInfo[id];
          s.attendance = (s.attendance ?? []).filter((a) => a.eventId !== id);
        }
        if (changes.attendance) {
          const exams = await rows(db, 'SELECT id FROM exams WHERE course_id=$1', courseId);
          check(
            s.attendance.every(
              (a) =>
                (lessonIds.has(a.eventId) || exams.some((e) => e.id === a.eventId)) &&
                a.absentStudentIds.every((id) => roster.has(id)),
            ),
          );
        }
      }
      await db.query(
        `UPDATE course_workspaces SET revision=revision+1,state=$1,pool_id=$2,updated_at=now() WHERE course_id=$3`,
        [JSON.stringify(s), record.pool_id, courseId],
      );
      await db.query('COMMIT');
      res.json({ revision: revision + 1 });
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    } finally {
      db.release();
    }
  });
}
