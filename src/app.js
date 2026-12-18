import cors from 'cors';
import express from 'express';
import { z, ZodError } from 'zod';
import { installWorkspace } from './workspace.js';
import { installLogin } from './oidc.js';
import { installFiles, fileMetadata } from './files.js';

const uuid = z.uuid();
const timestamp = z.iso.datetime({ offset: true });
const label = z.string().trim().min(1).max(200);
const description = z.string().max(10000).nullable();
const metadata = z.record(z.string(), z.json());
const examInput = z.strictObject({
  title: label,
  description: description.optional(),
  starts_at: timestamp,
  topic_pool_id: uuid.nullable().optional(),
  metadata: metadata.optional(),
});
const examPatch = examInput.partial().refine(value => Object.keys(value).length > 0);
const gradeInput = z.strictObject({
  score: z.number().finite().nullable().optional(),
  grade_value: label,
  feedback: description.optional(),
});
const calendarInput = z.strictObject({ from: timestamp.optional(), to: timestamp.optional() })
  .refine(({ from, to }) => !from || !to || Date.parse(from) < Date.parse(to), {
    message: 'from must precede to',
  });

class ApiError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
  }
}

const one = async (db, sql, params) => (await db.query(sql, params)).rows[0];
const list = async (db, sql, params) => (await db.query(sql, params)).rows;
const examFields = 'id, course_id, topic_pool_id, title, description, starts_at, metadata';
const gradeFields = 'id, exam_id, student_id, score, grade_value, feedback, graded_at';

async function courseAccess(db, courseId, userId) {
  const access = await one(db, `
    SELECT c.id, c.name, c.academic_year,
      EXISTS (SELECT 1 FROM course_students WHERE course_id = c.id AND student_id = $2) AS student,
      EXISTS (SELECT 1 FROM course_teachers WHERE course_id = c.id AND teacher_id = $2) AS teacher
    FROM courses c WHERE c.id = $1`, [courseId, userId]);
  if (!access || (!access.student && !access.teacher)) throw new ApiError(404, 'course_not_found');
  return access;
}

function requireRole(access, role) {
  if (!access[role]) throw new ApiError(403, 'role_required');
}

async function examAccess(db, examId, userId, lock = false) {
  const exam = await one(db, `
    SELECT ${examFields} FROM exams e WHERE id = $1 AND (
      EXISTS (SELECT 1 FROM course_students WHERE course_id = e.course_id AND student_id = $2)
      OR EXISTS (SELECT 1 FROM course_teachers WHERE course_id = e.course_id AND teacher_id = $2)
    ) ${lock ? 'FOR UPDATE' : ''}
  `, [examId, userId]);
  if (!exam) throw new ApiError(404, 'exam_not_found');
  const access = await courseAccess(db, exam.course_id, userId);
  return { exam, access };
}

export function createApp({ pool, verifyToken, frontendOrigin, apiOrigin = frontendOrigin,
  providers = new Map(), passwordLogin = false, sampleData = false, uploadLimit = 10485760 }) {
  const app = express();
  app.disable('x-powered-by');
  if (frontendOrigin) app.use(cors({ origin: frontendOrigin, credentials: true }));
  app.use('/api/v1/courses/:courseId/workspace', express.json({ limit: '6mb' }));
  app.use(express.json({ limit: '100kb' }));

  app.get('/health', (_req, res) => res.json({ status: 'ok' }));
  const api = express.Router();
  app.use('/api/v1', api);
  api.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  const sessionUser = frontendOrigin && installLogin(api, {
    pool, providers, passwordLogin, sampleData, frontendOrigin, apiOrigin, uploadLimit,
  });
  api.use(async (req, res, next) => {
    const token = req.get('authorization')?.match(/^Bearer (\S+)$/i)?.[1];
    let userId;
    try {
      if (token) userId = uuid.parse(await verifyToken(token));
    } catch {
      throw new ApiError(401, 'invalid_token');
    }
    if (!userId && sessionUser) userId = await sessionUser(req);
    if (!userId) throw new ApiError(401, 'token_required');

    req.user = await one(pool, `
      SELECT u.id, u.email, u.first_name, u.last_name,
        EXISTS (SELECT 1 FROM student_profiles WHERE user_id = u.id) AS student,
        EXISTS (SELECT 1 FROM teacher_profiles WHERE user_id = u.id) AS teacher
      FROM users u WHERE u.id = $1 AND u.status = 'active'`, [userId]);
    if (!req.user) throw new ApiError(403, 'account_unavailable');
    next();
  });

  async function changeExam(req, change) {
    const db = await pool.connect();
    let discard = false;
    try {
      await db.query('BEGIN');
      const examId = uuid.parse(req.params.examId);
      const { exam, access } = await examAccess(db, examId, req.user.id, true);
      const result = await change(db, exam, access);
      await db.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await db.query('ROLLBACK');
      } catch {
        discard = true;
      }
      throw error;
    } finally {
      db.release(discard);
    }
  }

  api.get('/me', (req, res) => res.json(req.user));
  installWorkspace(api, { pool, courseAccess, requireRole, ApiError });
  installFiles(api, { pool, uploadLimit, courseAccess, requireRole, ApiError });

  api.get('/courses', async (req, res) => {
    res.json(await list(pool, `
      SELECT c.id, c.name, c.academic_year,
        cs.student_id IS NOT NULL AS student, ct.teacher_id IS NOT NULL AS teacher
      FROM courses c
      LEFT JOIN course_students cs ON cs.course_id = c.id AND cs.student_id = $1
      LEFT JOIN course_teachers ct ON ct.course_id = c.id AND ct.teacher_id = $1
      WHERE cs.student_id IS NOT NULL OR ct.teacher_id IS NOT NULL
      ORDER BY c.academic_year DESC, c.name, c.id`, [req.user.id]));
  });

  api.get('/courses/:courseId', async (req, res) => {
    res.json(await courseAccess(pool, uuid.parse(req.params.courseId), req.user.id));
  });

  api.get('/courses/:courseId/topic-pools', async (req, res) => {
    const courseId = uuid.parse(req.params.courseId);
    requireRole(await courseAccess(pool, courseId, req.user.id), 'teacher');
    res.json(await list(pool, `SELECT p.id, p.name, p.description FROM topic_pools p
      LEFT JOIN course_workspaces w ON p.id=w.pool_id
      WHERE w.course_id IS NULL OR w.course_id=$1 ORDER BY p.name,p.id`, [courseId]));
  });

  api.get('/courses/:courseId/students', async (req, res) => {
    const courseId = uuid.parse(req.params.courseId);
    requireRole(await courseAccess(pool, courseId, req.user.id), 'teacher');
    res.json(await list(pool, `
      SELECT u.id AS student_id, u.first_name, u.last_name, s.student_number
      FROM course_students cs JOIN student_profiles s ON s.user_id = cs.student_id
      JOIN users u ON u.id = s.user_id
      WHERE cs.course_id = $1 ORDER BY u.last_name, u.first_name, u.id`, [courseId]));
  });

  api.get('/courses/:courseId/exams', async (req, res) => {
    const courseId = uuid.parse(req.params.courseId);
    const { from, to } = calendarInput.parse(req.query);
    await courseAccess(pool, courseId, req.user.id);
    res.json(await list(pool, `
      SELECT ${examFields} FROM exams
      WHERE course_id = $1
        AND ($2::timestamptz IS NULL OR starts_at >= $2)
        AND ($3::timestamptz IS NULL OR starts_at < $3)
      ORDER BY starts_at, id`, [courseId, from ?? null, to ?? null]));
  });

  async function checkPool(db, poolId, courseId) {
    if (poolId && await one(db, 'SELECT 1 FROM course_workspaces WHERE pool_id=$1 AND course_id<>$2', [poolId,courseId])) {
      throw new ApiError(403, 'role_required');
    }
  }

  api.post('/courses/:courseId/exams', async (req, res) => {
    const courseId = uuid.parse(req.params.courseId);
    const body = examInput.parse(req.body);
    requireRole(await courseAccess(pool, courseId, req.user.id), 'teacher');
    await checkPool(pool, body.topic_pool_id, courseId);
    const exam = await one(pool, `
      INSERT INTO exams (id, course_id, topic_pool_id, title, description, starts_at, metadata)
      VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6)
      RETURNING ${examFields}`,
    [courseId, body.topic_pool_id ?? null, body.title, body.description ?? null,
      body.starts_at, JSON.stringify(body.metadata ?? {})]);
    res.location(`/api/v1/exams/${exam.id}`).status(201).json(exam);
  });

  api.get('/exams/:examId', async (req, res) => {
    const { exam } = await examAccess(pool, uuid.parse(req.params.examId), req.user.id);
    res.json(exam);
  });

  api.patch('/exams/:examId', async (req, res) => {
    const body = examPatch.parse(req.body);
    const exam = await changeExam(req, async (db, exam, access) => {
      requireRole(access, 'teacher');
      await checkPool(db, body.topic_pool_id, exam.course_id);
      // Field names come from the strict examPatch schema.
      const fields = Object.entries(body);
      const assignments = fields.map(([field], index) => `${field} = $${index + 2}`);
      const values = fields.map(([field, value]) => field === 'metadata' ? JSON.stringify(value) : value);
      return one(db, `
        UPDATE exams SET ${assignments.join(', ')} WHERE id = $1 RETURNING ${examFields}
      `, [exam.id, ...values]);
    });
    res.json(exam);
  });

  api.delete('/exams/:examId', async (req, res) => {
    await changeExam(req, async (db, exam, access) => {
      requireRole(access, 'teacher');
      if (await one(db, 'SELECT 1 FROM exam_students WHERE exam_id = $1 LIMIT 1', [exam.id])) {
        throw new ApiError(409, 'exam_has_registrations');
      }
      await db.query('DELETE FROM exams WHERE id = $1', [exam.id]);
    });
    res.status(204).end();
  });

  api.get('/exams/:examId/topics', async (req, res) => {
    const { exam } = await examAccess(pool, uuid.parse(req.params.examId), req.user.id);
    const topics = await list(pool, `
      SELECT t.id, t.pool_id, coalesce(local_topic->>'name', t.name) AS name,
        coalesce(local_topic->>'description', t.description) AS description, t.metadata,
        COALESCE((
          SELECT jsonb_agg(jsonb_build_object('id', m.id, 'title', m.title, 'content', m.content)
                           ORDER BY m.title, m.id)
          FROM topic_materials m WHERE m.topic_id = t.id
        ), '[]'::jsonb) AS materials,
        COALESCE((
          SELECT jsonb_agg(f ORDER BY f.title, f.id)
          FROM (SELECT ${fileMetadata} FROM topic_files WHERE topic_id=t.id AND course_id=$2) f
        ), '[]'::jsonb) AS files
      FROM topics t JOIN visible_course_topics v ON v.topic_id=t.id AND v.course_id=$2
      LEFT JOIN course_workspaces w ON w.course_id=$2
      LEFT JOIN LATERAL jsonb_array_elements(w.state->'topics') local_topic ON local_topic->>'id'=t.id::text
      WHERE t.pool_id = $1 ORDER BY t.name, t.id`, [exam.topic_pool_id, exam.course_id]);
    res.json(topics);
  });

  api.get('/exams/:examId/registrations/me', async (req, res) => {
    const { exam, access } = await examAccess(pool, uuid.parse(req.params.examId), req.user.id);
    requireRole(access, 'student');
    const registration = await one(pool, `
      SELECT exam_id, student_id, status FROM exam_students WHERE exam_id = $1 AND student_id = $2
    `, [exam.id, req.user.id]);
    res.json(registration ?? null);
  });

  api.put('/exams/:examId/registrations/me', async (req, res) => {
    const registration = await changeExam(req, async (db, exam, access) => {
      requireRole(access, 'student');
      const params = [exam.id, req.user.id];
      await db.query(`
        INSERT INTO exam_students (exam_id, student_id, status) VALUES ($1, $2, 'registered')
        ON CONFLICT (exam_id, student_id) DO NOTHING`, params);
      return one(db, `
        SELECT exam_id, student_id, status FROM exam_students WHERE exam_id = $1 AND student_id = $2
      `, params);
    });
    res.json(registration);
  });

  api.delete('/exams/:examId/registrations/me', async (req, res) => {
    await changeExam(req, async (db, exam, access) => {
      requireRole(access, 'student');
      const params = [exam.id, req.user.id];
      if (await one(db, 'SELECT 1 FROM grades WHERE exam_id = $1 AND student_id = $2', params)) {
        throw new ApiError(409, 'registration_has_grade');
      }
      await db.query('DELETE FROM exam_students WHERE exam_id = $1 AND student_id = $2', params);
    });
    res.status(204).end();
  });

  api.get('/exams/:examId/registrations', async (req, res) => {
    const { exam, access } = await examAccess(pool, uuid.parse(req.params.examId), req.user.id);
    requireRole(access, 'teacher');
    res.json(await list(pool, `
      SELECT r.exam_id, r.student_id, r.status, u.first_name, u.last_name,
        g.id AS grade_id, g.score, g.grade_value, g.feedback, g.graded_at
      FROM exam_students r JOIN users u ON u.id = r.student_id
      LEFT JOIN grades g USING (exam_id, student_id)
      WHERE r.exam_id = $1 ORDER BY u.last_name, u.first_name, u.id`, [exam.id]));
  });

  api.get('/grades/me', async (req, res) => {
    requireRole(req.user, 'student');
    res.json(await list(pool, `
      SELECT g.id, g.exam_id, g.student_id, g.score, g.grade_value, g.feedback, g.graded_at,
        e.title AS exam_title, e.course_id
      FROM grades g JOIN exams e ON e.id = g.exam_id
      WHERE g.student_id = $1 ORDER BY g.graded_at DESC, g.id`, [req.user.id]));
  });

  api.put('/exams/:examId/grades/:studentId', async (req, res) => {
    const studentId = uuid.parse(req.params.studentId);
    const body = gradeInput.parse(req.body);
    const grade = await changeExam(req, async (db, exam, access) => {
      requireRole(access, 'teacher');
      const params = [exam.id, studentId];
      if (!await one(db, 'SELECT 1 FROM exam_students WHERE exam_id = $1 AND student_id = $2', params)) {
        throw new ApiError(404, 'registration_not_found');
      }
      return one(db, `
        INSERT INTO grades (id, exam_id, student_id, score, grade_value, feedback, graded_at)
        VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, now())
        ON CONFLICT (exam_id, student_id) DO UPDATE SET
          score = EXCLUDED.score, grade_value = EXCLUDED.grade_value,
          feedback = EXCLUDED.feedback, graded_at = EXCLUDED.graded_at
        RETURNING ${gradeFields}`,
      [...params, body.score ?? null, body.grade_value, body.feedback ?? null]);
    });
    res.json(grade);
  });

  app.use((_req, res) => res.status(404).json({ error: 'route_not_found' }));
  app.use((error, _req, res, _next) => {
    if (error instanceof ApiError) {
      if (error.status === 401) res.set('WWW-Authenticate', 'Bearer');
      return res.status(error.status).json({ error: error.message });
    }
    if (error instanceof ZodError) {
      return res.status(400).json({
        error: 'validation_failed',
        issues: error.issues.map(({ path, message }) => ({ path, message })),
      });
    }
    if (error.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid_json' });
    if (error.type === 'entity.too.large') return res.status(413).json({ error: 'body_too_large' });
    if (['23503', '23505'].includes(error.code)) return res.status(409).json({ error: 'database_conflict' });
    if (['23502', '23514', '22003'].includes(error.code)) {
      return res.status(422).json({ error: 'database_constraint' });
    }
    console.error('Request failed', error.code ?? error.name);
    res.status(500).json({ error: 'internal_error' });
  });
  return app;
}
