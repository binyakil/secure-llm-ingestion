import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { createApp } from './server.mjs';
import { createAuthenticator, AUDIENCE } from './auth.mjs';
import fixtures from './fixtures.cjs';

test('HTTP integration verifies remote JWKS, source permissions, limits and safe audit logs', async t => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const key = { ...await exportJWK(publicKey), kid: 'test', alg: 'RS256', use: 'sig' };
  let keyRequests = 0;
  const identity = http.createServer((req, res) => {
    keyRequests += 1;
    assert.equal(req.url, '/realms/security/protocol/openid-connect/certs');
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ keys: [key] }));
  });
  identity.listen(0, '127.0.0.1'); await once(identity, 'listening');
  t.after(() => { identity.closeAllConnections(); identity.close(); });
  const issuer = `http://127.0.0.1:${identity.address().port}/realms/security`;
  const events = [];
  const app = createApp({ authenticate: createAuthenticator({ issuer, allowLocalHttp: true }), audit: event => events.push(event) });
  app.listen(0, '127.0.0.1'); await once(app, 'listening');
  t.after(() => { app.closeAllConnections(); app.close(); });
  const base = `http://127.0.0.1:${app.address().port}`;
  async function token(client, roles) {
    return new SignJWT({ typ: 'Bearer', azp: client, resource_access: { [AUDIENCE]: { roles } } })
      .setProtectedHeader({ alg: 'RS256', kid: 'test' }).setIssuer(issuer).setAudience(AUDIENCE)
      .setSubject('synthetic').setIssuedAt().setExpirationTime('2m').sign(privateKey);
  }
  const service = await token('n8n-youtube', ['pipeline:prepare:youtube', 'pipeline:validate:youtube', 'pipeline:prepare:telegram', 'pipeline:read-policy']);
  const user = await token('dashboard-user', ['pipeline:read-policy', 'pipeline:prepare:youtube']);
  const request = (path, bearer, body, headers = {}) => fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
  assert.equal((await request('/healthz')).status, 200);
  assert.equal((await request('/v1/policy')).status, 401);
  assert.equal((await request('/v1/policy', user)).status, 200);
  assert.equal((await request('/v1/policy', service)).status, 403);
  assert.equal((await request('/v1/youtube/prepare', user, { text: 'synthetic' })).status, 403);
  assert.equal((await request('/v1/telegram/prepare', service, { text: 'synthetic' })).status, 403);
  assert.equal((await request('/v1/youtube/prepare', service, { text: 'synthetic' })).status, 200);
  const accepted = await request('/v1/youtube/validate', service, { model_output: JSON.stringify({ records: [fixtures.record()] }), metadata: {} });
  assert.equal(accepted.status, 200);
  assert.equal((await accepted.json()).review_required, true);
  assert.equal((await request('/v1/youtube/prepare', service, '{')).status, 400);
  assert.equal((await request('/v1/youtube/prepare', service, '{}', { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await request('/v1/youtube/prepare', service, '{}', { 'content-encoding': 'gzip' })).status, 415);
  assert.equal((await request('/v1/youtube/prepare', service, { text: 'x'.repeat(100_000) })).status, 413);
  const chunkedStatus = await new Promise((resolve, reject) => {
    const outgoing = http.request(`${base}/v1/youtube/prepare`, {
      method: 'POST', headers: { authorization: `Bearer ${service}`, 'content-type': 'application/json' },
    }, response => { response.resume(); resolve(response.statusCode); });
    outgoing.on('error', reject);
    outgoing.write('{"text":"');
    outgoing.write('x'.repeat(100_000));
    outgoing.end('"}');
  });
  assert.equal(chunkedStatus, 413);
  const marker = 'synthetic-private-marker';
  const rejected = await request('/v1/youtube/prepare', service, { text: `password=${marker}` }, { 'x-request-id': marker });
  assert.equal(rejected.status, 422);
  const rejectedBody = await rejected.json();
  assert.equal(rejectedBody.error, 'SENSITIVE_INPUT');
  assert.ok(!JSON.stringify(rejectedBody).includes(marker));
  assert.equal((await request('/' + marker, service)).status, 404);
  const logs = JSON.stringify(events);
  for (const forbidden of [marker, service, user, 'authorization', 'model_output', 'password=']) assert.ok(!logs.includes(forbidden));
  assert.ok(events.every(event => Object.keys(event).join(',') === 'event,request_id,route,status,code'));
  assert.equal(keyRequests, 1);
});

test('concurrent work is bounded and a busy response contains no caller content', async t => {
  let release, entered;
  const blocked = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const app = createApp({
    maxInFlight: 1, audit: () => {},
    authenticate: async () => {
      entered(); await blocked;
      return { azp: 'dashboard-user', resource_access: { [AUDIENCE]: { roles: ['pipeline:read-policy'] } } };
    },
  });
  t.after(() => { release(); app.closeAllConnections(); app.close(); });
  app.listen(0, '127.0.0.1'); await once(app, 'listening');
  const base = `http://127.0.0.1:${app.address().port}`;
  const pending = fetch(`${base}/v1/policy`);
  await started;
  const busy = await fetch(`${base}/synthetic-private-path`, { headers: { 'x-request-id': 'synthetic-private-id' } });
  assert.equal(busy.status, 503);
  const body = await busy.json();
  assert.equal(body.error, 'BUSY');
  assert.ok(!JSON.stringify(body).includes('synthetic-private'));
  release();
  assert.equal((await pending).status, 200);
});

test('unexpected exceptions return a generic error and keep the secret out of logs', async t => {
  const events = [];
  const app = createApp({ authenticate: async () => { throw new Error('synthetic-sensitive-provider-error'); }, audit: event => events.push(event) });
  app.listen(0, '127.0.0.1'); await once(app, 'listening');
  t.after(() => { app.closeAllConnections(); app.close(); });
  const response = await fetch(`http://127.0.0.1:${app.address().port}/v1/policy`);
  assert.equal(response.status, 500);
  assert.equal((await response.json()).error, 'INTERNAL_ERROR');
  assert.ok(!JSON.stringify(events).includes('synthetic-sensitive-provider-error'));
});
