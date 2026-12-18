import { jwtVerify } from 'jose';

export function createTokenVerifier({ jwks, issuer, audience }) {
  return async token => {
    const { payload } = await jwtVerify(token, jwks, {
      issuer,
      audience,
      algorithms: ['RS256'],
      requiredClaims: ['sub', 'exp'],
    });
    return payload.sub;
  };
}
