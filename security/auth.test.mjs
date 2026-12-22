import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPair, exportJWK, createLocalJWKSet, SignJWT } from 'jose';
import { createAuthenticator, authorize, AUDIENCE } from './auth.mjs';

const issuer = 'https://identity.example.invalid/realms/security';
const { publicKey, privateKey } = await generateKeyPair('RS256');
const jwk = { ...await exportJWK(publicKey), kid: 'synthetic-key', alg: 'RS256', use: 'sig' };
const authenticate = createAuthenticator({ issuer, keySet: createLocalJWKSet({ keys: [jwk] }) });
const now = Math.floor(Date.now() / 1000);
const claims = { iss: issuer, aud: AUDIENCE, sub: 'synthetic-service', azp: 'n8n-youtube', typ: 'Bearer', iat: now, exp: now + 120 };
const sign = (overrides = {}, key = privateKey, alg = 'RS256') => new SignJWT({ ...claims, ...overrides }).setProtectedHeader({ alg, kid: 'synthetic-key' }).sign(key);

test('verifies a signed, bounded access token', async () => {
  const principal = await authenticate(`Bearer ${await sign()}`);
  assert.equal(principal.azp, 'n8n-youtube');
});

test('rejects missing bearer, malformed, unsigned, tampered and invalid claims', async () => {
  const valid = await sign();
  for (const header of [undefined, '', 'Basic synthetic', 'Bearer a.b.c', 'Bearer ' + 'x'.repeat(9000), `Bearer ${valid.slice(0, -10)}aaaaaaaaaa`]) {
    await assert.rejects(() => authenticate(header), error => error.code === 'UNAUTHENTICATED');
  }
  for (const overrides of [{ iss: 'https://wrong.invalid' }, { aud: 'other-api' }, { azp: 'other-client' }, { exp: now - 30 }, { iat: now + 60 }, { nbf: now + 60 }, { typ: 'ID' }, { sub: '' }, { exp: now + 600 }]) {
    await assert.rejects(() => authenticateToken(overrides), error => error.code === 'UNAUTHENTICATED');
  }
  for (const field of ['exp', 'iat', 'aud', 'iss', 'sub', 'azp']) {
    await assert.rejects(() => authenticateToken({ [field]: undefined }), error => error.code === 'UNAUTHENTICATED');
  }
  const unsigned = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url') + '.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.x';
  await assert.rejects(() => authenticate(`Bearer ${unsigned}`));
  const { privateKey: wrong } = await generateKeyPair('RS256');
  await assert.rejects(() => sign({}, wrong).then(token => authenticate(`Bearer ${token}`)));
  const symmetric = new Uint8Array(32).fill(7);
  await assert.rejects(() => sign({}, symmetric, 'HS256').then(token => authenticate(`Bearer ${token}`)));
});

async function authenticateToken(overrides) { return authenticate(`Bearer ${await sign(overrides)}`); }

test('permissions require API-specific roles AND the correct client', () => {
  const principal = { azp: 'n8n-youtube', resource_access: { [AUDIENCE]: { roles: ['pipeline:prepare:youtube', 'pipeline:validate:youtube'] } } };
  authorize(principal, 'prepare', 'youtube');
  authorize(principal, 'validate', 'youtube');
  for (const [action, source] of [['prepare', 'telegram'], ['policy'], ['validate', 'telegram']]) {
    assert.throws(() => authorize(principal, action, source), error => error.code === 'FORBIDDEN');
  }
  assert.throws(() => authorize({ ...principal, azp: 'dashboard-user' }, 'prepare', 'youtube'));
  assert.throws(() => authorize({ azp: 'n8n-youtube', realm_access: { roles: ['pipeline:prepare:youtube'] } }, 'prepare', 'youtube'));
  assert.throws(() => authorize({ ...principal, resource_access: {} }, 'prepare', 'youtube'));
  authorize({ azp: 'dashboard-user', resource_access: { [AUDIENCE]: { roles: ['pipeline:read-policy'] } } }, 'policy');
});

test('issuer config fails closed; insecure HTTP is limited to an explicit loopback demo', () => {
  for (const value of [undefined, 'http://identity.example.invalid/realms/security', 'https://user:pass@identity.example.invalid/realm', issuer + '/', issuer + '?x=y']) {
    assert.throws(() => createAuthenticator({ issuer: value }));
  }
  assert.throws(() => createAuthenticator({ issuer: 'http://evil.invalid/realm', allowLocalHttp: true }));
  assert.equal(typeof createAuthenticator({ issuer: 'http://127.0.0.1:8080/realms/security', allowLocalHttp: true }), 'function');
});

test('access token must expire after it was issued', async () => {
  await assert.rejects(() => authenticateToken({ iat: now + 2, exp: now + 1 }), error => error.code === 'UNAUTHENTICATED');
});
