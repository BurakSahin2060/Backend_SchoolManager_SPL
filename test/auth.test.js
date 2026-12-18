import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createTokenVerifier } from '../src/auth.js';

test('token verifier checks signature, issuer, audience and expiration', async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
  const { privateKey: unrelatedKey } = await generateKeyPair('RS256');
  const jwks = createLocalJWKSet({ keys: [await exportJWK(publicKey)] });
  const issuer = 'https://identity.example.edu/';
  const audience = 'school-manager-api';
  const userId = randomUUID();
  const verify = createTokenVerifier({ jwks, issuer, audience });

  function sign({
    signingKey = privateKey, tokenIssuer = issuer, tokenAudience = audience, expiration = '5m',
  } = {}) {
    return new SignJWT()
      .setProtectedHeader({ alg: 'RS256' })
      .setSubject(userId)
      .setIssuer(tokenIssuer)
      .setAudience(tokenAudience)
      .setExpirationTime(expiration)
      .sign(signingKey);
  }

  assert.equal(await verify(await sign()), userId);
  for (const options of [
    { signingKey: unrelatedKey },
    { tokenIssuer: 'https://unrelated.example.edu/' },
    { tokenAudience: 'different-api' },
    { expiration: 1 },
  ]) {
    await assert.rejects(verify(await sign(options)));
  }
});
