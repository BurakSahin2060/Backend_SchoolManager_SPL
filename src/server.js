import { createRemoteJWKSet } from 'jose';
import pg from 'pg';
import { createApp } from './app.js';
import { createTokenVerifier } from './auth.js';
import { providersFromEnv } from './oidc.js';

const { DATABASE_URL, AUTH_ISSUER, AUTH_AUDIENCE, AUTH_JWKS_URL, FRONTEND_ORIGIN } = process.env;
if (!DATABASE_URL) throw new Error('DATABASE_URL must be configured');
const providers = providersFromEnv(process.env);
const passwordLogin = process.env.PASSWORD_LOGIN === undefined
  ? Boolean(FRONTEND_ORIGIN) : process.env.PASSWORD_LOGIN === 'true';
let verifyToken;
if (AUTH_ISSUER || AUTH_AUDIENCE || AUTH_JWKS_URL) {
  if (!AUTH_ISSUER || !AUTH_AUDIENCE || !AUTH_JWKS_URL) throw new Error('Incomplete bearer configuration');
  const jwksUrl = new URL(AUTH_JWKS_URL);
  if (jwksUrl.protocol !== 'https:') throw new Error('AUTH_JWKS_URL must use HTTPS');
  verifyToken = createTokenVerifier({ jwks: createRemoteJWKSet(jwksUrl), issuer: AUTH_ISSUER, audience: AUTH_AUDIENCE });
}
if (!passwordLogin && !verifyToken && !providers.size) throw new Error('Configure at least one sign-in provider');
if ((passwordLogin || providers.size) && !FRONTEND_ORIGIN) throw new Error('FRONTEND_ORIGIN must be configured');

const pool = new pg.Pool({ connectionString: DATABASE_URL, connectionTimeoutMillis: 5000 });
pool.on('error', error => console.error('Idle database connection failed', error.code ?? error.name));

const app = createApp({
  pool,
  frontendOrigin: FRONTEND_ORIGIN,
  apiOrigin: process.env.API_ORIGIN || FRONTEND_ORIGIN,
  uploadLimit: Number(process.env.MAX_UPLOAD_BYTES ?? 10485760),
  providers,
  passwordLogin,
  verifyToken,
});

const port = Number(process.env.PORT ?? 3000);
const server = app.listen(port, '0.0.0.0', () => console.log(`School Manager API listening on ${port}`));
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => server.close(async () => { await pool.end(); }));
}
