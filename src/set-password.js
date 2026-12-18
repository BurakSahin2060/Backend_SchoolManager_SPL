import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import pg from 'pg';
import { setPassword } from './password.js';

const [email, username, extra] = process.argv.slice(2);
if (!process.env.DATABASE_URL || !email || extra !== undefined) {
  throw new Error('Set DATABASE_URL and run npm run set-password -- EMAIL [USERNAME]');
}
if (!process.stdin.isTTY) throw new Error('Use an interactive terminal. Do not pass passwords on the command line.');

const client = new pg.Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 8000 });
const muted = new Writable({ write(_chunk, _encoding, done) { done(); } });
const prompt = createInterface({ input: process.stdin, output: muted, terminal: true, historySize: 0 });
async function hidden(label) {
  process.stdout.write(label);
  const value = await prompt.question('');
  process.stdout.write('\n');
  return value;
}
try {
  await client.connect();
  console.log('Database: ' + client.database + ' on ' + client.host + ' | Account: ' + email);
  const password = await hidden('New password (15+ characters, hidden): ');
  if (password !== await hidden('Confirm password: ')) throw new Error('Passwords do not match.');
  const login = await setPassword(client, email, password, username);
  console.log('Password set for ' + login + '. Previous password sessions have ended.');
} catch (error) {
  console.error(error.code ? 'Database error: ' + error.code : error.message);
  process.exitCode = 1;
} finally {
  prompt.close();
  await client.end();
}
