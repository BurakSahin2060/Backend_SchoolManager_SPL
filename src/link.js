import pg from 'pg';
import { z } from 'zod';
import { issuerFor } from './oidc.js';

const [user, provider, subject] = process.argv.slice(2);
if (!process.env.DATABASE_URL || !user || !provider || !subject) {
  throw new Error('Usage: npm run link-identity -- USER_UUID microsoft|google OBJECT_ID_OR_SUB');
}
const issuer = issuerFor(provider, process.env);
const identifier = provider === 'microsoft' ? z.guid().parse(subject).toLowerCase() : subject;
const db = new pg.Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 8000 });
try {
  await db.connect();
  const result = await db.query(`INSERT INTO user_identities (user_id, provider, issuer, provider_subject)
    SELECT id, $2, $3, $4 FROM users WHERE id=$1 AND status='active' ON CONFLICT DO NOTHING`,
  [z.uuid().parse(user), provider, issuer, identifier]);
  if (!result.rowCount) throw new Error('No active user or identity already linked');
  console.log('Identity linked');
} finally {
  await db.end();
}
