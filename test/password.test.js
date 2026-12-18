import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { createTestLogin } from '../dev/local-api.js';
import { createApp } from '../src/app.js';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { migrate } from '../src/migrate.js';
import { setPassword } from '../src/password.js';
import { providersFromEnv } from '../src/oidc.js';

test('password login is isolated, checks origin and credentials, and uses revocable sessions', async t => {
  const origin = 'http://127.0.0.1:5175';
  const { app, password, close } = await createTestLogin(origin);
  t.after(close);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port + '/api/v1';
  const headers = { origin, 'X-School-Request': '1', 'Content-Type': 'application/json' };
  const login = (username, secret, source = origin) => fetch(base + '/auth/password', {
    method: 'POST', headers: { ...headers, origin: source }, body: JSON.stringify({ username, password: secret }),
  });
  assert.deepEqual((await (await fetch(base + '/auth/providers')).json()).providers, ['password']);
  assert.equal((await login('teacher', password, 'https://other.example')).status, 403);
  assert.equal((await login('teacher', 'wrong')).status, 401);
  assert.equal((await login('unknown', password)).status, 401);
  for (const role of ['teacher', 'student']) {
    const response = await login(role, password);
    assert.equal(response.status, 204);
    const cookie = response.headers.get('set-cookie').split(';')[0];
    const get = path => fetch(base + path, { headers: { cookie } });
    const [course] = await (await get('/courses')).json();
    assert.equal(course.teacher, role === 'teacher');
    assert.equal(course.student, role === 'student');
    const [exam] = await (await get('/courses/' + course.id + '/exams')).json();
    const [topic] = await (await get('/exams/' + exam.id + '/topics')).json();
    assert.equal(topic.name, 'SQL');
    assert.equal((await fetch(base + '/auth/logout', {method:'POST', headers:{ ...headers, cookie }})).status, 204);
    assert.equal((await get('/me')).status, 401);
  }
});

test('password access can be disabled', async t => {
  const app = createApp({ pool: {}, frontendOrigin: 'http://127.0.0.1:5175' });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port + '/api/v1/auth/';
  assert.deepEqual((await (await fetch(base + 'providers')).json()).providers, []);
  assert.equal((await fetch(base + 'password', {method:'POST'})).status, 401);
});

test('school password login works without OAuth, keeps roles, and revokes sessions on reset', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(await readFile(new URL('../dev/schema.sql', import.meta.url), 'utf8'));
  await migrate(db);
  await db.exec(`
    INSERT INTO users VALUES
      (gen_random_uuid(),'ada@example.test','Ada','Example','active'),
      (gen_random_uuid(),'sam@example.test','Sam','Example','active');
    INSERT INTO teacher_profiles SELECT id FROM users WHERE first_name='Ada';
    INSERT INTO courses VALUES (gen_random_uuid(), 'SQL', '2026/27');
    INSERT INTO course_teachers SELECT id, user_id FROM courses CROSS JOIN teacher_profiles;
  `);
  const origin = 'https://school.example';
  const app = createApp({ pool: db, frontendOrigin: origin, passwordLogin: true });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port + '/api/v1';
  const login = (username,password) => fetch(base + '/auth/password', {
    method:'POST', headers:{ origin, 'X-School-Request':'1', 'Content-Type':'application/json' },
    body:JSON.stringify({username,password}),
  });
  const config = await (await fetch(base + '/auth/providers')).json();
  assert.equal(config.sampleData, false);
  assert.deepEqual(config.providers, ['password']);
  const secret = 'a test passphrase for Ada';
  const email = 'ada@example.test';
  await assert.rejects(setPassword(db,email,'short'), /15 characters/);
  assert.equal(await setPassword(db,email,secret),email);
  await assert.rejects(setPassword(db,'sam@example.test',secret,email), /already assigned/);
  const stored = (await db.query('SELECT password_hash FROM user_identities')).rows[0];
  assert.ok(stored.password_hash.startsWith('scrypt-v1:'));
  assert.ok(!stored.password_hash.includes(secret));
  assert.equal((await login(email,'wrong')).status,401);
  const response = await login(email.toUpperCase(),secret);
  assert.equal(response.status,204);
  assert.match(response.headers.get('set-cookie'), /HttpOnly; Secure; SameSite=Lax/);
  const cookie = response.headers.get('set-cookie').split(';')[0];
  const courses = () => fetch(base + '/courses',{headers:{cookie}});
  const [course] = await (await courses()).json();
  assert.equal(course.teacher,true);
  assert.equal(course.student,false);
  const next = 'a different test password for Ada';
  assert.equal(await setPassword(db,email,next,'Ada'), 'ada');
  assert.equal((await courses()).status,401);
  assert.equal((await login('ada',secret)).status,401);
  assert.equal((await login('ada',next)).status,204);
  await db.exec("UPDATE users SET status='inactive' WHERE first_name='Ada'");
  assert.equal((await login('ada',next)).status,401);
  for (let n=0;n<8;n++) assert.equal((await login('missing','wrong')).status,401);
  assert.equal((await login('missing','wrong')).status,429);
});

test('password can coexist with both configured providers', async t => {
  const providers = providersFromEnv({ NODE_ENV:'test', GOOGLE_TEST_LOGIN:'true', GOOGLE_CLIENT_ID:'test',
    GOOGLE_CLIENT_SECRET:'test', MICROSOFT_CLIENT_ID:'test', MICROSOFT_CLIENT_SECRET:'test',
    MICROSOFT_TENANT_ID:'00000000-0000-0000-0000-000000000001' });
  const app = createApp({pool:{}, providers, passwordLogin:true, frontendOrigin:'https://school.example'});
  const server = app.listen(0, '127.0.0.1');
  await once(server,'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/v1/auth/providers');
  assert.deepEqual((await response.json()).providers, ['microsoft','google','password']);
});
