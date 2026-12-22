import http from 'node:http';
import { once } from 'node:events';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { createApp } from '../server.mjs';
import { createAuthenticator, CLIENTS } from '../auth.mjs';
import { ISSUER, CALLBACK } from './realm.mjs';

let callback, app, timer;
try {
  const verifier = randomBytes(32).toString('base64url');
  const state = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  let resolveCode, rejectCode, consumed = false;
  const received = new Promise((resolve, reject) => { resolveCode = resolve; rejectCode = reject; });
  // A rejection is handled immediately even if startup fails before awaiting it.
  received.catch(() => {});
  callback = http.createServer((req, res) => {
    const url = new URL(req.url, CALLBACK);
    const candidate = url.searchParams.get('state') ?? '';
    const validState = Buffer.byteLength(candidate) === Buffer.byteLength(state) &&
      timingSafeEqual(Buffer.from(candidate), Buffer.from(state));
    const valid = req.method === 'GET' && url.pathname === '/callback' && validState && !consumed &&
      url.searchParams.get('iss') === ISSUER && url.searchParams.getAll('code').length === 1 &&
      Boolean(url.searchParams.get('code')) && url.searchParams.get('code').length < 8_192;
    res.writeHead(valid ? 200 : 400, { 'content-type': 'text/plain', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
    res.end(valid ? 'Login received. You can close this tab.' : 'Login callback rejected.');
    if (valid) { consumed = true; resolveCode(url.searchParams.get('code')); }
  });
  callback.listen(8790, '127.0.0.1'); await once(callback, 'listening');
  timer = setTimeout(() => rejectCode(new Error('LOGIN_TIMEOUT')), 180_000);
  const url = new URL(`${ISSUER}/protocol/openid-connect/auth`);
  url.search = new URLSearchParams({ client_id: CLIENTS.user, response_type: 'code', scope: 'openid',
    redirect_uri: CALLBACK, state, code_challenge: challenge, code_challenge_method: 'S256' }).toString();
  process.stdout.write(`Open this local demo login in your browser:\n${url.href}\nUser: demo-reviewer. Password: local security/demo/runtime/credentials.json.\n`);
  const code = await received;
  const response = await fetch(`${ISSUER}/protocol/openid-connect/token`, {
    method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', client_id: CLIENTS.user,
      redirect_uri: CALLBACK, code, code_verifier: verifier }), signal: AbortSignal.timeout(5_000), redirect: 'error',
  });
  if (!response.ok) throw new Error('TOKEN');
  const { access_token: bearer } = await response.json();
  app = createApp({ authenticate: createAuthenticator({ issuer: ISSUER, allowLocalHttp: true }), audit: () => {} });
  app.listen(0, '127.0.0.1'); await once(app, 'listening');
  const base = `http://127.0.0.1:${app.address().port}`;
  const policy = await fetch(`${base}/v1/policy`, { headers: { authorization: `Bearer ${bearer}` } });
  const denied = await fetch(`${base}/v1/youtube/prepare`, {
    method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, body: JSON.stringify({ text: 'synthetic' }),
  });
  if (policy.status !== 200 || denied.status !== 403) throw new Error('ROLE_BOUNDARY');
  await policy.arrayBuffer(); await denied.arrayBuffer();
  process.stdout.write('OIDC user login passed: policy 200; service endpoint 403. No tokens logged.\n');
} catch {
  process.stderr.write('DEMO_LOGIN_FAILED (no callback parameters or tokens logged).\n'); process.exitCode = 1;
} finally {
  clearTimeout(timer);
  for (const server of [callback, app]) if (server) { server.closeAllConnections(); server.close(); }
}
