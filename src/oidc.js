import * as oidc from 'openid-client';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { passwordHandler, passwordIssuer } from './password.js';

const digest = value => createHash('sha256').update(value).digest('base64url');
const sessionLifetime = 8 * 60 * 60 * 1000;

export function issuerFor(provider, env) {
  if (provider === 'microsoft') {
    const tenant = z.guid().parse(env.MICROSOFT_TENANT_ID).toLowerCase();
    return 'https://login.microsoftonline.com/' + tenant + '/v2.0';
  }
  if (provider === 'google' && ['development', 'test'].includes(env.NODE_ENV)
    && env.GOOGLE_TEST_LOGIN === 'true') return 'https://accounts.google.com';
  throw new Error('Provider unavailable');
}

export function providersFromEnv(env) {
  const providers = new Map();
  function add(name, clientId, secret, endpoints) {
    if (!clientId || !secret) throw new Error('Missing credentials for ' + name);
    const issuer = issuerFor(name, env);
    const config = new oidc.Configuration({ issuer, ...endpoints }, clientId, {
      client_secret: secret, id_token_signed_response_alg: 'RS256',
    });
    oidc.enableNonRepudiationChecks(config);
    providers.set(name, config);
  }
  if (env.MICROSOFT_TENANT_ID || env.MICROSOFT_CLIENT_ID || env.MICROSOFT_CLIENT_SECRET) {
    const base = issuerFor('microsoft', env).replace(/\/v2\.0$/, '');
    add('microsoft', env.MICROSOFT_CLIENT_ID, env.MICROSOFT_CLIENT_SECRET, {
      authorization_endpoint: base + '/oauth2/v2.0/authorize',
      token_endpoint: base + '/oauth2/v2.0/token',
      jwks_uri: base + '/discovery/v2.0/keys',
    });
  }
  if (env.GOOGLE_TEST_LOGIN === 'true') {
    add('google', env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET, {
      authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
      token_endpoint: 'https://oauth2.googleapis.com/token',
      jwks_uri: 'https://www.googleapis.com/oauth2/v3/certs',
    });
  }
  return providers;
}

function readCookie(req, name) {
  return req.get('cookie')?.split(/;\s*/).find(pair => pair.startsWith(name + '='))?.slice(name.length + 1);
}

export function installLogin(api, { pool, providers, passwordLogin, sampleData, frontendOrigin, apiOrigin, uploadLimit }) {
  for (const origin of [frontendOrigin, apiOrigin]) {
    const url = new URL(origin);
    if (url.origin !== origin || (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)))) {
      throw new Error('Use an HTTPS origin or HTTP localhost without a trailing slash');
    }
  }
  const secure = apiOrigin.startsWith('https:');
  const cookie = { httpOnly: true, secure, sameSite: 'lax', path: '/' };
  const prefix = secure ? '__Host-school-' : 'school-';
  const sessionName = prefix + (sampleData ? 'test-session' : 'session');
  const issuers = [...providers.values()].map(config => config.serverMetadata().issuer);
  const callback = name => apiOrigin + '/api/v1/auth/' + name + '/callback';

  const enabled = [...providers.keys()];
  if (sampleData && (process.env.NODE_ENV === 'production' || providers.size || apiOrigin !== frontendOrigin ||
    new URL(frontendOrigin).hostname !== '127.0.0.1')) throw new Error('Sample data requires a local test server');
  if (passwordLogin) {
    enabled.push('password');
    issuers.push(passwordIssuer);
    api.post('/auth/password', passwordHandler(pool, frontendOrigin, startSession));
  }
  api.get('/auth/providers', (_req, res) => res.json({ providers: enabled, uploadLimit, sampleData }));

  api.get('/auth/:provider', async (req, res) => {
    const name = req.params.provider;
    const config = providers.get(name);
    if (!config) return res.status(404).json({ error: 'provider_unavailable' });
    const verifier = oidc.randomPKCECodeVerifier();
    const url = oidc.buildAuthorizationUrl(config, {
      redirect_uri: callback(name), response_type: 'code', scope: 'openid profile',
      state: digest('state:' + name + verifier), nonce: digest('nonce:' + name + verifier),
      code_challenge_method: 'S256', code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
    });
    res.cookie(prefix + name, verifier, { ...cookie, maxAge: 600000 });
    res.redirect(url.href);
  });

  api.get('/auth/:provider/callback', async (req, res) => {
    const name = req.params.provider;
    const config = providers.get(name);
    const fail = code => res.redirect(frontendOrigin + '/?login=' + code);
    if (!config) return fail('failed');
    const verifier = readCookie(req, prefix + name);
    res.clearCookie(prefix + name, cookie);
    if (!verifier) return fail('failed');
    const issuer = config.serverMetadata().issuer;
    let subject;
    try {
      const url = new URL(callback(name));
      url.search = new URL(req.originalUrl, apiOrigin).search;
      const result = await oidc.authorizationCodeGrant(config, url, {
        pkceCodeVerifier: verifier, expectedState: digest('state:' + name + verifier),
        expectedNonce: digest('nonce:' + name + verifier),
      });
      const claims = result.claims();
      if (name === 'microsoft' && claims.tid !== issuer.split('/')[3]) return fail('failed');
      subject = name === 'microsoft' ? z.guid().parse(claims.oid).toLowerCase() : claims.sub;
    } catch {
      return fail('failed');
    }
    if (!await startSession(res, name, issuer, subject)) return fail('denied');
    res.redirect(frontendOrigin + '/');
  });

  async function startSession(res, name, issuer, subject, identityId = null) {
    const token = randomBytes(32).toString('base64url');
    const { rows } = await pool.query(`
      WITH linked AS (
        UPDATE user_identities i SET last_login_at = now() FROM users u
        WHERE i.provider = $1 AND i.issuer = $2 AND i.provider_subject = $3
          AND ($6::uuid IS NULL OR i.id = $6)
          AND u.id = i.user_id AND u.status = 'active' RETURNING i.id, i.user_id
      )
      INSERT INTO user_sessions (user_id, identity_id, token_hash, expires_at)
      SELECT user_id, id, $4, now() + $5 * interval '1 millisecond' FROM linked RETURNING id`,
    [name, issuer, subject, digest(token), sessionLifetime, identityId]);
    if (!rows.length) return false;
    res.cookie(sessionName, token, { ...cookie, maxAge: sessionLifetime });
    return true;
  }

  api.use((req, res, next) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && readCookie(req, sessionName) &&
      (req.get('origin') !== frontendOrigin || req.get('X-School-Request') !== '1')) {
      return res.status(403).json({ error: 'invalid_origin' });
    }
    next();
  });

  api.post('/auth/logout', async (req, res) => {
    const token = readCookie(req, sessionName);
    if (token) await pool.query('UPDATE user_sessions SET revoked_at=now() WHERE token_hash=$1', [digest(token)]);
    res.clearCookie(sessionName, cookie).status(204).end();
  });

  return async req => {
    const token = readCookie(req, sessionName);
    if (!token || req.get('authorization')) return;
    const { rows } = await pool.query(`
      SELECT s.user_id FROM user_sessions s JOIN user_identities i ON i.id=s.identity_id AND i.user_id=s.user_id
      WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at > now() AND i.issuer=ANY($2::text[])`,
    [digest(token), issuers]);
    return rows[0]?.user_id;
  };
}
