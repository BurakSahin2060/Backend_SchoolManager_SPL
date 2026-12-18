import { randomInt } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { createApp } from '../src/app.js';
import { migrate } from '../src/migrate.js';
import { hashPassword, passwordIssuer } from '../src/password.js';

// This entry point never loads .env or connects to an external database.
export async function createTestLogin(frontendOrigin) {
  if (process.env.NODE_ENV === 'production') throw new Error('Local test login disabled in production');
  const db = new PGlite();
  await db.exec(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'));
  await migrate(db);
  await db.exec(`
    INSERT INTO users VALUES
      (gen_random_uuid(),'teacher@example.test','Eva','Lehrkraft','active'),
      (gen_random_uuid(),'student@example.test','Alex','Schüler','active');
    INSERT INTO teacher_profiles SELECT id FROM users WHERE email='teacher@example.test';
    INSERT INTO student_profiles SELECT id,'S1' FROM users WHERE email='student@example.test';
    INSERT INTO courses VALUES (gen_random_uuid(),'Datenbanken','2026/27');
    INSERT INTO course_teachers SELECT id,user_id FROM courses CROSS JOIN teacher_profiles;
    INSERT INTO course_students SELECT id,user_id FROM courses CROSS JOIN student_profiles;
    INSERT INTO topic_pools VALUES (gen_random_uuid(),'Datenbanken',NULL);
    INSERT INTO topics SELECT gen_random_uuid(),id,'SQL','Abfragen mit SELECT und JOIN','{}' FROM topic_pools;
    INSERT INTO topic_materials SELECT gen_random_uuid(),id,'Aufgabe','"Zeige alle Kurse nach Namen sortiert."' FROM topics;
    INSERT INTO exams SELECT gen_random_uuid(),c.id,p.id,'SQL-Grundlagen',NULL,
      date_trunc('day',now()) + interval '7 days 9 hours','{}' FROM courses c CROSS JOIN topic_pools p;
  `);
  const password = String(randomInt(10000000, 100000000));
  for (const login of ['student', 'teacher']) {
    await db.query(`INSERT INTO user_identities (user_id, provider, issuer, provider_subject, password_hash)
      SELECT id, 'password', $1, $2, $3 FROM users WHERE email = $4`,
    [passwordIssuer, login, await hashPassword(password), login + '@example.test']);
  }
  const pool = {
    query: db.query.bind(db),
    async connect() { return { query: db.query.bind(db), release() {} }; },
  };
  return { app: createApp({ pool, frontendOrigin, passwordLogin: true, sampleData: true }), password, close: () => db.close() };
}
