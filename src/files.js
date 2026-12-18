import multer from 'multer';
import { extname } from 'node:path';
import { fileTypeFromBuffer } from 'file-type';
import { z } from 'zod';

export const fileMetadata = 'id, topic_id, course_id, title, original_filename, mime_type, file_size, created_at';
const title = z.string().trim().min(1).max(200);
const binary = new Set(['pdf', 'docx', 'xlsx', 'pptx', 'zip', 'png', 'jpg']);
const belongsToCourse = `EXISTS (
  SELECT 1 FROM topics t JOIN exams e ON t.pool_id=e.topic_pool_id
  WHERE t.id=$1 AND e.course_id=$2)`;

async function detectType(filename, bytes) {
  const ext = extname(filename).slice(1).toLowerCase().replace(/^jpeg$/, 'jpg');
  if (['txt', 'sql', 'csv'].includes(ext)) {
    if (bytes.includes(0)) return;
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      return 'text/plain';
    } catch { return; }
  }
  if (!binary.has(ext)) return;
  const type = await fileTypeFromBuffer(bytes).catch(() => undefined);
  if (type?.ext === ext) return type.mime;
}

export function installFiles(api, { pool, uploadLimit, courseAccess, requireRole, ApiError }) {
  z.number().int().positive().max(100 * 1024 * 1024).parse(uploadLimit);
  const parse = multer({
    storage: multer.memoryStorage(), defParamCharset: 'utf8',
    limits: { fileSize: uploadLimit, files: 1, fields: 0, parts: 1 },
  }).single('file');
  const route = '/courses/:courseId/topics/:topicId/files';
  async function checkTopic(req, _res, next) {
    const course = z.uuid().parse(req.params.courseId);
    const topic = z.uuid().parse(req.params.topicId);
    const access = await courseAccess(pool, course, req.user.id);
    if (req.method === 'POST') requireRole(access, 'teacher');
    const { rows } = await pool.query('SELECT 1 WHERE ' + belongsToCourse, [topic, course]);
    if (!rows.length) throw new ApiError(404, 'topic_not_found');
    next();
  }

  api.get(route, checkTopic, async (req, res) => {
    const { rows } = await pool.query(`SELECT ${fileMetadata} FROM topic_files
      WHERE topic_id=$1 AND course_id=$2 ORDER BY title,id`, [req.params.topicId, req.params.courseId]);
    res.json(rows);
  });

  api.post(route, checkTopic, (req, res, next) => {
    parse(req, res, error => {
      if (!error) return next();
      next(error.code === 'LIMIT_FILE_SIZE' ? new ApiError(413, 'file_too_large') : new ApiError(400, 'invalid_upload'));
    });
  }, async (req, res) => {
    if (!req.file?.size) throw new ApiError(400, 'invalid_upload');
    const filename = title.parse(req.file.originalname.replace(/[<>:"/\\|?*\p{Cc}\p{Cf}]/gu, '_'));
    const mime = await detectType(filename, req.file.buffer);
    if (!mime) throw new ApiError(415, 'unsupported_file');
    const { rows } = await pool.query(`
      INSERT INTO topic_files(topic_id,course_id,uploaded_by,title,original_filename,mime_type,file_size,file_data)
      SELECT $1,$2,$3,$4,$4,$5,$6,$7 WHERE ${belongsToCourse}
      AND EXISTS (SELECT 1 FROM course_teachers WHERE course_id=$2 AND teacher_id=$3)
      RETURNING ${fileMetadata}`,
    [req.params.topicId, req.params.courseId, req.user.id, filename, mime, req.file.size, req.file.buffer]);
    if (!rows.length) throw new ApiError(404, 'topic_not_found');
    res.status(201).json(rows[0]);
  });

  // Resolve the course from the stored record, never from client-supplied metadata.
  async function checkFile(req, _res, next) {
    const { rows } = await pool.query(`SELECT f.course_id FROM topic_files f
      JOIN topics t ON t.id=f.topic_id WHERE f.id=$1 AND EXISTS (
        SELECT 1 FROM exams e WHERE e.course_id=f.course_id AND e.topic_pool_id=t.pool_id)`,
    [z.uuid().parse(req.params.fileId)]);
    if (!rows.length) throw new ApiError(404, 'file_not_found');
    const access = await courseAccess(pool, rows[0].course_id, req.user.id);
    if (!['GET', 'HEAD'].includes(req.method)) requireRole(access, 'teacher');
    next();
  }
  api.get('/files/:fileId/download', checkFile, async (req, res) => {
    const { rows } = await pool.query('SELECT original_filename,mime_type,file_data FROM topic_files WHERE id=$1',
      [req.params.fileId]);
    if (!rows.length) throw new ApiError(404, 'file_not_found');
    const file = rows[0];
    res.attachment(file.original_filename).type(file.mime_type)
      .set('X-Content-Type-Options', 'nosniff').send(Buffer.from(file.file_data));
  });
  api.patch('/files/:fileId', checkFile, async (req, res) => {
    const input = z.strictObject({ title }).parse(req.body);
    const { rows } = await pool.query(`UPDATE topic_files SET title=$2 WHERE id=$1 RETURNING ${fileMetadata}`,
      [req.params.fileId, input.title]);
    if (!rows.length) throw new ApiError(404, 'file_not_found');
    res.json(rows[0]);
  });
  api.delete('/files/:fileId', checkFile, async (req, res) => {
    await pool.query('DELETE FROM topic_files WHERE id=$1', [req.params.fileId]);
    res.status(204).end();
  });
}
