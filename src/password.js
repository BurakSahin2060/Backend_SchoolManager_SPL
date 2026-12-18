import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { z } from 'zod';

export const passwordIssuer = 'urn:school-manager:password';
const derive = promisify(scrypt);
const settings = { N: 131072, r: 8, p: 1, maxmem: 160 * 1024 * 1024 };
const prefix = 'scrypt-v1';
const username = z.string().trim().toLowerCase().min(1).max(254).regex(/^[^\s\p{Cc}]+$/u);
const credentials = z.strictObject({ username, password: z.string().min(1).max(256) });

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await derive(password, salt, 32, settings);
  return [prefix, salt.toString('hex'), key.toString('hex')].join(':');
}

// A new identity ID invalidates all sessions for the old password via ON DELETE CASCADE.
// Use one dedicated client for the whole transaction.
export async function setPassword(client, email, password, requestedUsername) {
  if (typeof password !== 'string' || password.length > 256 || [...password].length < 15 || !password.trim()) {
    throw new Error('Choose a password with at least 15 characters and at most 256 UTF-16 code units.');
  }
  const hash = await hashPassword(password);
  await client.query('BEGIN');
  try {
    const { rows } = await client.query(`
      SELECT id, email FROM users WHERE lower(email) = lower($1) AND status = 'active' FOR UPDATE
    `, [email.trim()]);
    if (rows.length !== 1) throw new Error('Expected one active school account for this email.');
    const user = rows[0];
    const previous = await client.query(`
      DELETE FROM user_identities WHERE user_id = $1 AND provider = 'password' RETURNING provider_subject
    `, [user.id]);
    const login = username.parse(requestedUsername ?? previous.rows[0]?.provider_subject ?? user.email);
    await client.query(`
      INSERT INTO user_identities(user_id, provider, issuer, provider_subject, password_hash)
      VALUES ($1, 'password', $2, $3, $4)
    `, [user.id, passwordIssuer, login, hash]);
    await client.query('COMMIT');
    return login;
  } catch (error) {
    await client.query('ROLLBACK');
    if (error.code === '23505') throw new Error('Username is already assigned.');
    throw error;
  }
}

export function passwordHandler(pool, frontendOrigin, startSession) {
  // Bound both the number of failed attempts and concurrent memory-intensive hashes.
  const attempts = new Map();
  let active = 0;
  let reset = Date.now() + 60000;
  const dummySalt = randomBytes(16);
  return async (req, res) => {
    if (req.get('origin') !== frontendOrigin || req.get('X-School-Request') !== '1') {
      return res.status(403).json({ error: 'invalid_origin' });
    }
    const input = credentials.safeParse(req.body);
    const reject = () => res.status(401).json({ error: 'invalid_credentials' });
    if (!input.success) return reject();
    const { username: login, password } = input.data;
    const ipKey = 'ip:' + req.ip;
    const nameKey = 'name:' + login;
    const now = Date.now();
    if (now >= reset) {
      attempts.clear();
      reset = now + 60000;
    }
    if ((attempts.get(ipKey) ?? 0) >= 30 || (attempts.get(nameKey) ?? 0) >= 8 || active >= 2) {
      return res.set('Retry-After', String(active >= 2 ? 1 : Math.ceil((reset - now) / 1000)))
        .status(429).json({ error: 'login_throttled' });
    }
    active++;
    for (const key of [ipKey, nameKey]) attempts.set(key, (attempts.get(key) ?? 0) + 1);
    try {
      const { rows } = await pool.query(`
        SELECT id, password_hash FROM user_identities
        WHERE provider='password' AND issuer=$1 AND provider_subject=$2
      `, [passwordIssuer, login]);
      const [version, salt, hash] = rows[0]?.password_hash?.split(':') ?? [];
      // Derive a key even for unknown accounts.
      const key = await derive(password, salt ? Buffer.from(salt, 'hex') : dummySalt, 32, settings);
      const expected = hash ? Buffer.from(hash, 'hex') : Buffer.alloc(32);
      if (expected.length !== key.length || !timingSafeEqual(key, expected) || version !== prefix ||
        !await startSession(res, 'password', passwordIssuer, login, rows[0].id)) return reject();
      attempts.delete(nameKey);
      attempts.set(ipKey, Math.max(0, (attempts.get(ipKey) ?? 0) - 1));
      res.status(204).end();
    } finally {
      active--;
    }
  };
}
