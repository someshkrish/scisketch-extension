import test from 'node:test';
import assert from 'node:assert/strict';
import { s256, randomString } from '../src/lib/pkce.js';

test('s256 matches the RFC 7636 appendix B test vector', async () => {
  assert.equal(
    await s256('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'),
    'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
  );
});

test('randomString is URL-safe, long enough for a verifier, and different every time', () => {
  const a = randomString(48);
  const b = randomString(48);
  assert.match(a, /^[A-Za-z0-9\-_]{64}$/);   // 43..128 characters, unreserved characters only
  assert.notEqual(a, b);
});
