import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID, createHash } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { customFetch } from 'openid-client';
import { generateKeyPair, SignJWT, exportJWK } from 'jose';
import { createApp } from '../src/app.js';
import { providersFromEnv } from '../src/oidc.js';
import { migrate } from '../src/migrate.js';

const tenant = randomUUID();
const env = { NODE_ENV: 'test', MICROSOFT_TENANT_ID: tenant, MICROSOFT_CLIENT_ID: 'school',
  MICROSOFT_CLIENT_SECRET: 'secret', GOOGLE_TEST_LOGIN: 'true', GOOGLE_CLIENT_ID: 'test', GOOGLE_CLIENT_SECRET: 'secret' };

test('Google test sign-in is unavailable in production', () => {
  assert.throws(() => providersFromEnv({ ...env, NODE_ENV: 'production' }));
  assert.deepEqual([...providersFromEnv({ ...env, NODE_ENV: 'production', GOOGLE_TEST_LOGIN: 'false' }).keys()], ['microsoft']);
});

test('OIDC redirects, validated signed tokens, account linking, session and CSRF checks', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    CREATE TABLE users(id uuid PRIMARY KEY,email text,first_name text,last_name text,status text);
    CREATE TABLE student_profiles(user_id uuid);
    CREATE TABLE teacher_profiles(user_id uuid);
    CREATE TABLE courses(id uuid PRIMARY KEY);
    CREATE TABLE course_students(course_id uuid,student_id uuid, PRIMARY KEY(course_id,student_id));
    CREATE TABLE topic_pools(id uuid PRIMARY KEY);
    CREATE TABLE course_teachers(course_id uuid,teacher_id uuid);
    CREATE TABLE topics(id uuid PRIMARY KEY,pool_id uuid);
    CREATE TABLE topic_materials(topic_id uuid, content jsonb);
    CREATE TABLE exams(course_id uuid, topic_pool_id uuid);
  `);
  await migrate(db);
  const user = randomUUID();
  await db.query("INSERT INTO users VALUES ($1,'student@example.org','Eva','Test','active')", [user]);
  const providers = providersFromEnv(env);
  const origin = 'https://school.example';
  const server = createApp({ pool: db, providers, frontendOrigin: origin }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const call = (path, headers = {}, method = 'GET') => fetch('http://127.0.0.1:' + server.address().port + '/api/v1' + path,
    { method, headers, redirect: 'manual' });
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = { ...await exportJWK(publicKey), kid: 'sample', alg: 'RS256' };
  const cookieOf = response => response.headers.getSetCookie().at(-1).split(';')[0];
  for (const [provider, config] of providers) {
    const issuer = config.serverMetadata().issuer;
    const subject = randomUUID();
    await db.query('INSERT INTO user_identities(user_id,provider,issuer,provider_subject) VALUES ($1,$2,$3,$4)',
      [user, provider, issuer, subject]);
    async function login(overrides = {}, invalidState = false) {
      const start = await call('/auth/' + provider);
      const params = new URL(start.headers.get('location')).searchParams;
      assert.equal(params.get('redirect_uri'), origin + '/api/v1/auth/' + provider + '/callback');
      assert.equal(params.get('code_challenge_method'), 'S256');
      config[customFetch] = async (url, options) => {
        if (url.toString() === config.serverMetadata().jwks_uri) return Response.json({ keys: [jwk] });
        assert.equal(url.toString(), config.serverMetadata().token_endpoint);
        const verifier = new URLSearchParams(options.body).get('code_verifier');
        assert.equal(createHash('sha256').update(verifier).digest('base64url'), params.get('code_challenge'));
        const id_token = await new SignJWT({
          sub: provider === 'google' ? subject : 'pairwise', oid: subject, tid: tenant,
          nonce: params.get('nonce'), ...overrides,
        }).setProtectedHeader({ alg: 'RS256', kid: 'sample' }).setIssuer(issuer)
          .setAudience(params.get('client_id')).setIssuedAt().setExpirationTime('5m').sign(privateKey);
        return Response.json({ id_token, access_token: 'unused', token_type: 'Bearer' });
      };
      const state = invalidState ? 'wrong' : params.get('state');
      return call('/auth/' + provider + '/callback?code=example&state=' + state, { cookie: cookieOf(start) });
    }
    assert.equal((await login({}, true)).headers.get('location'), origin + '/?login=failed');
    assert.equal((await login({ nonce: 'wrong' })).headers.get('location'), origin + '/?login=failed');
    if (provider === 'microsoft') {
      assert.equal((await login({ tid: randomUUID() })).headers.get('location'), origin + '/?login=failed');
    }
    assert.equal((await login({ oid: randomUUID(), sub: 'unlinked' })).headers.get('location'), origin + '/?login=denied');
    const success = await login();
    assert.equal(success.headers.get('location'), origin + '/');
    assert.match(success.headers.getSetCookie().at(-1), /HttpOnly; Secure; SameSite=Lax/);
    const cookie = cookieOf(success);
    assert.equal((await (await call('/me', { cookie })).json()).id, user);
    await db.query("UPDATE users SET status='inactive'");
    assert.equal((await call('/me', { cookie })).status, 403);
    assert.equal((await login()).headers.get('location'), origin + '/?login=denied');
    await db.query("UPDATE users SET status='active'");
    assert.equal((await call('/auth/logout', { cookie, origin }, 'POST')).status, 403);
    assert.equal((await call('/auth/logout', { cookie, origin: 'https://other.example', 'X-School-Request': '1' }, 'POST')).status, 403);
    assert.equal((await call('/auth/logout', { cookie, origin, 'X-School-Request': '1' }, 'POST')).status, 204);
    assert.equal((await call('/me', { cookie })).status, 401);
    const expired = cookieOf(await login());
    await db.query("UPDATE user_sessions SET expires_at=now()-interval '1 minute'");
    assert.equal((await call('/me', { cookie: expired })).status, 401);
  }
});
