import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createAuthenticator, authorize } from './auth.mjs';
import { SecurityError } from './errors.mjs';
import { LIMITS, prepareInput, validateOutput } from './pipeline-policy.mjs';

const MAX_BODY = 98_304;
const ROUTES = new Map([
  ['/v1/youtube/prepare', { action: 'prepare', source: 'youtube' }],
  ['/v1/youtube/validate', { action: 'validate', source: 'youtube' }],
  ['/v1/telegram/prepare', { action: 'prepare', source: 'telegram' }],
  ['/v1/telegram/validate', { action: 'validate', source: 'telegram' }],
]);

async function readBody(req) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json' || req.headers['content-encoding']) {
    throw new SecurityError('JSON_REQUIRED', 415);
  }
  if (Number(req.headers['content-length']) > MAX_BODY) throw new SecurityError('BODY_TOO_LARGE', 413);
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > MAX_BODY) throw new SecurityError('BODY_TOO_LARGE', 413);
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new SecurityError('INVALID_JSON', 400); }
}

export function createApp({ authenticate, audit = event => process.stdout.write(`${JSON.stringify(event)}\n`), maxInFlight = 16 }) {
  if (typeof authenticate !== 'function') throw new Error('AUTHENTICATOR_REQUIRED');
  let inFlight = 0;
  const server = http.createServer(async (req, res) => {
    const requestId = randomUUID();
    let code = 'OK';
    let status = 200;
    let payload;
    // Log only server-defined event codes and generated IDs. Never request paths,
    // headers, subject IDs, input/output, exception messages, or caller request IDs.
    let routeName = 'unknown';
    const send = () => {
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
        'x-content-type-options': 'nosniff', 'x-request-id': requestId,
        ...(status === 401 ? { 'www-authenticate': 'Bearer' } : {}),
        ...(status >= 400 ? { connection: 'close' } : {}),
      });
      res.end(JSON.stringify(payload));
      try { audit({ event: 'api_request', request_id: requestId, route: routeName, status, code }); } catch { /* no error payload logging */ }
    };
    if (inFlight >= maxInFlight) {
      status = 503; code = 'BUSY'; payload = { error: code, request_id: requestId }; send(); return;
    }
    inFlight += 1;
    try {
      if (req.url === '/healthz' && req.method === 'GET') {
        routeName = 'health'; payload = { status: 'ok' };
      } else {
        const principal = await authenticate(req.headers.authorization);
        if (req.url === '/v1/policy' && req.method === 'GET') {
          routeName = 'policy'; authorize(principal, 'policy');
          payload = { limits: LIMITS, review_required: true, capabilities: ['prepare-text', 'validate-records'] };
        } else {
          const route = ROUTES.get(req.url);
          if (!route || req.method !== 'POST') throw new SecurityError('NOT_FOUND', 404);
          routeName = `${route.source}.${route.action}`;
          authorize(principal, route.action, route.source);
          const body = await readBody(req);
          payload = route.action === 'prepare' ? prepareInput(body, route.source) : validateOutput(body, route.source);
        }
      }
    } catch (error) {
      const safe = error instanceof SecurityError;
      status = safe ? error.status : 500; code = safe ? error.code : 'INTERNAL_ERROR';
      payload = { error: code, request_id: requestId };
    } finally {
      inFlight -= 1;
    }
    send();
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 5_000;
  server.keepAliveTimeout = 1_000;
  server.maxHeadersCount = 40;
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const authenticate = createAuthenticator({ issuer: process.env.OIDC_ISSUER, allowLocalHttp: process.env.ALLOW_LOCAL_HTTP === '1' });
    const port = Number(process.env.PORT || 8787);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('INVALID_PORT');
    const server = createApp({ authenticate });
    server.on('error', () => { process.stderr.write('GATEWAY_START_FAILED\n'); process.exitCode = 1; });
    server.listen(port, '127.0.0.1', () => process.stdout.write(`Security gateway listening on 127.0.0.1:${port}\n`));
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close());
  } catch {
    process.stderr.write('GATEWAY_CONFIG_INVALID: configure OIDC_ISSUER (HTTPS, or explicit local demo mode).\n');
    process.exitCode = 1;
  }
}
