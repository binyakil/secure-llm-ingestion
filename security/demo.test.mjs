import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRealm, CALLBACK } from './demo/realm.mjs';
import { AUDIENCE, CLIENTS } from './auth.mjs';

test('demo identity configuration keeps users, services and source roles separate', () => {
  const realm = buildRealm({ serviceSecrets: { youtube: 'synthetic-youtube', telegram: 'synthetic-telegram' }, userPassword: 'synthetic-user' });
  assert.equal(realm.accessTokenLifespan, 120);
  assert.equal(realm.defaultSignatureAlgorithm, 'RS256');
  for (const source of ['youtube', 'telegram']) {
    const service = realm.clients.find(client => client.clientId === CLIENTS[source]);
    assert.equal(service.serviceAccountsEnabled, true);
    assert.equal(service.standardFlowEnabled, false);
    assert.equal(service.directAccessGrantsEnabled, false);
    assert.equal(service.fullScopeAllowed, false);
    const account = realm.users.find(user => user.serviceAccountClientId === CLIENTS[source]);
    const roles = [`pipeline:prepare:${source}`, `pipeline:validate:${source}`];
    assert.deepEqual(account.clientRoles[AUDIENCE], roles);
    assert.deepEqual(realm.clientScopeMappings[AUDIENCE].find(mapping => mapping.client === CLIENTS[source]).roles, roles);
  }
  const user = realm.clients.find(client => client.clientId === CLIENTS.user);
  assert.equal(user.standardFlowEnabled, true);
  assert.equal(user.publicClient, true);
  assert.equal(user.serviceAccountsEnabled, false);
  assert.equal(user.directAccessGrantsEnabled, false);
  assert.equal(user.implicitFlowEnabled, false);
  assert.equal(user.attributes['pkce.code.challenge.method'], 'S256');
  assert.deepEqual(user.redirectUris, [CALLBACK]);
  assert.deepEqual(realm.users.find(user => user.username === 'demo-reviewer').clientRoles[AUDIENCE], ['pipeline:read-policy']);
});
