import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import pg from 'pg';

export async function migrate(client) {
  const applied = [];
  await client.query('BEGIN');
  try {
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('school_manager_migrations'))");
    // Resolve the same tables and columns that the API needs before any DDL.
    await client.query(`SELECT u.status, u.email, s.student_id, c.id, ct.teacher_id, t.pool_id, m.content, e.topic_pool_id
      FROM users u JOIN course_students s ON s.student_id=u.id JOIN courses c ON c.id=s.course_id
      JOIN course_teachers ct ON ct.course_id=c.id JOIN exams e ON e.course_id=c.id
      JOIN topics t ON t.pool_id=e.topic_pool_id JOIN topic_materials m ON m.topic_id=t.id LIMIT 0`);
    await client.query(`CREATE TABLE IF NOT EXISTS school_manager_migrations (
      name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
    for (const name of ['001_auth_files.sql', '002_password_login.sql', '003_course_workspace.sql']) {
      const sql = await readFile(new URL('../migrations/' + name, import.meta.url), 'utf8');
      const checksum = createHash('sha256').update(sql.replaceAll('\r\n', '\n')).digest('hex');
      const { rows } = await client.query('SELECT checksum FROM school_manager_migrations WHERE name=$1', [name]);
      if (rows.length) {
        if (rows[0].checksum !== checksum) throw new Error('Migration checksum mismatch: ' + name);
        continue;
      }
      if (client.exec) await client.exec(sql);
      else await client.query(sql);
      await client.query('INSERT INTO school_manager_migrations(name, checksum) VALUES ($1,$2)', [name, checksum]);
      applied.push(name);
    }
    await client.query('COMMIT');
    return applied.length ? 'Applied ' + applied.join(', ') : 'Already applied';
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL in .env');
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 8000 });
  try {
    await client.connect();
    console.log((await client.query('SELECT current_database(), current_schema()')).rows[0]);
    console.log(await migrate(client));
  } finally {
    await client.end();
  }
}
