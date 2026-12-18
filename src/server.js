import { createRemoteJWKSet } from 'jose';
import pg from 'pg';
import { createApp } from './app.js';
import { createTokenVerifier } from './auth.js';

const { DATABASE_URL, AUTH_ISSUER, AUTH_AUDIENCE, AUTH_JWKS_URL, FRONTEND_ORIGIN } = process.env;
for (const [name, value] of Object.entries({ DATABASE_URL, AUTH_ISSUER, AUTH_AUDIENCE, AUTH_JWKS_URL })) {
  if (!value) throw new Error(`${name} must be configured`);
}
const jwksUrl = new URL(AUTH_JWKS_URL);
if (jwksUrl.protocol !== 'https:') throw new Error('AUTH_JWKS_URL must use HTTPS');

const pool = new pg.Pool({ connectionString: DATABASE_URL, connectionTimeoutMillis: 5000 });
pool.on('error', error => console.error('Idle database connection failed', error.code ?? error.name));

const jwks = createRemoteJWKSet(jwksUrl);
const app = createApp({
  pool,
  frontendOrigin: FRONTEND_ORIGIN,
  verifyToken: createTokenVerifier({ jwks, issuer: AUTH_ISSUER, audience: AUTH_AUDIENCE }),
});

const port = Number(process.env.PORT ?? 3000);
const server = app.listen(port, '0.0.0.0', () => console.log(`School Manager API listening on ${port}`));
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => server.close(async () => { await pool.end(); }));
}
