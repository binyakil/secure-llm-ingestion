import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { setTimeout } from 'node:timers/promises';
import { createApp } from '../server.mjs';
import { createAuthenticator, CLIENTS } from '../auth.mjs';
import { ISSUER } from './realm.mjs';
import fixtures from '../fixtures.cjs';

let app;
try {
  const credentials = JSON.parse(await readFile(new URL('./runtime/credentials.json', import.meta.url), 'utf8'));
  let ready = false;
  for (let attempt = 0; attempt < 90; attempt += 1) {
    try {
      const response = await fetch(`${ISSUER}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(2_000), redirect: 'error' });
      if (response.ok && (await response.json()).issuer === ISSUER) { ready = true; break; }
    } catch { /* print no provider body or connection details */ }
    await setTimeout(1_000);
  }
  if (!ready) throw new Error('NOT_READY');
  app = createApp({ authenticate: createAuthenticator({ issuer: ISSUER, allowLocalHttp: true }), audit: () => {} });
  app.listen(0, '127.0.0.1'); await once(app, 'listening');
  const base = `http://127.0.0.1:${app.address().port}`;
  let checks = 0;
  async function expectStatus(route, bearer, body, status) {
    const result = await fetch(base + route, {
      method: body ? 'POST' : 'GET',
      headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(5_000),
    });
    if (result.status !== status) throw new Error('STATUS');
    await result.arrayBuffer(); checks += 1;
  }
  await expectStatus('/v1/policy', null, null, 401);
  for (const source of ['youtube', 'telegram']) {
    const tokenForm = new URLSearchParams({ grant_type: 'client_credentials', client_id: CLIENTS[source] });
    tokenForm.set('client_secret', credentials.serviceSecrets[source]);
    const response = await fetch(`${ISSUER}/protocol/openid-connect/token`, {
      method: 'POST', body: tokenForm, signal: AbortSignal.timeout(5_000), redirect: 'error',
    });
    if (!response.ok) throw new Error('TOKEN');
    const { access_token: bearer } = await response.json();
    await expectStatus(`/v1/${source}/prepare`, bearer, { text: 'Synthetic market scenario' }, 200);
    await expectStatus(`/v1/${source}/validate`, bearer, { model_output: JSON.stringify({ records: [fixtures.record()] }), metadata: {} }, 200);
    await expectStatus(`/v1/${source === 'youtube' ? 'telegram' : 'youtube'}/prepare`, bearer, { text: 'synthetic' }, 403);
    await expectStatus('/v1/policy', bearer, null, 403);
    await expectStatus(`/v1/${source}/prepare`, bearer, { text: 'sk-' + 'x'.repeat(30) }, 422);
  }
  process.stdout.write(`${JSON.stringify({ event: 'keycloak_smoke', status: 'passed', checks })}\n`);
} catch {
  process.stderr.write('KEYCLOAK_SMOKE_FAILED (no provider response or credentials logged).\n'); process.exitCode = 1;
} finally { if (app) { app.closeAllConnections(); app.close(); } }
