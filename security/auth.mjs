import { createRemoteJWKSet, jwtVerify } from 'jose';
import { SecurityError } from './errors.mjs';

export const AUDIENCE = 'secure-pipeline-api';
export const CLIENTS = Object.freeze({ youtube: 'n8n-youtube', telegram: 'n8n-telegram', user: 'dashboard-user' });

export function createAuthenticator({ issuer, allowLocalHttp = false, keySet } = {}) {
  let url;
  try { url = new URL(issuer); } catch { throw new Error('OIDC_ISSUER_REQUIRED'); }
  if (url.search || url.hash || url.username || url.password || url.href.endsWith('/')) throw new Error('INVALID_OIDC_ISSUER');
  const localHttp = allowLocalHttp && url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname);
  if (url.protocol !== 'https:' && !localHttp) throw new Error('OIDC_HTTPS_REQUIRED');
  // Never follow a token-provided jku/x5u, issuer, or endpoint.
  const jwks = keySet ?? createRemoteJWKSet(new URL(`${issuer}/protocol/openid-connect/certs`), {
    timeoutDuration: 3_000, cooldownDuration: 30_000, cacheMaxAge: 300_000,
  });
  return async function authenticate(header) {
    if (typeof header !== 'string' || header.length > 8_192 || !/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/i.test(header)) {
      throw new SecurityError('UNAUTHENTICATED', 401);
    }
    try {
      const { payload } = await jwtVerify(header.slice(7), jwks, {
        issuer, audience: AUDIENCE, algorithms: ['RS256'],
        requiredClaims: ['exp', 'iat', 'sub', 'iss', 'aud', 'azp'],
        maxTokenAge: '5m', clockTolerance: 5,
      });
      if (payload.typ !== 'Bearer' || typeof payload.sub !== 'string' || !payload.sub ||
          !Object.values(CLIENTS).includes(payload.azp) || payload.exp <= payload.iat || payload.exp - payload.iat > 300) {
        throw new Error('INVALID_ACCESS_TOKEN');
      }
      return payload;
    } catch {
      throw new SecurityError('UNAUTHENTICATED', 401);
    }
  };
}

export function authorize(principal, action, source) {
  const client = action === 'policy' ? CLIENTS.user : CLIENTS[source];
  const role = action === 'policy' ? 'pipeline:read-policy' : `pipeline:${action}:${source}`;
  const roles = principal?.resource_access?.[AUDIENCE]?.roles;
  if (!client || principal?.azp !== client || !Array.isArray(roles) || !roles.includes(role)) {
    throw new SecurityError('FORBIDDEN', 403);
  }
}
