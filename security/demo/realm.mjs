import { AUDIENCE, CLIENTS } from '../auth.mjs';

export const ISSUER = 'http://127.0.0.1:8080/realms/secure-pipeline';
export const CALLBACK = 'http://127.0.0.1:8790/callback';
export const rolesFor = source => [`pipeline:prepare:${source}`, `pipeline:validate:${source}`];

export function buildRealm(credentials) {
  const clientRoles = [...rolesFor('youtube'), ...rolesFor('telegram'), 'pipeline:read-policy'];
  const mappers = [
    {
      name: 'api-audience', protocol: 'openid-connect', protocolMapper: 'oidc-audience-mapper',
      config: { 'included.client.audience': AUDIENCE, 'access.token.claim': 'true', 'id.token.claim': 'false' },
    },
    {
      name: 'api-roles', protocol: 'openid-connect', protocolMapper: 'oidc-usermodel-client-role-mapper',
      config: {
        'usermodel.clientRoleMapping.clientId': AUDIENCE,
        'claim.name': `resource_access.${AUDIENCE}.roles`, 'jsonType.label': 'String',
        multivalued: 'true', 'access.token.claim': 'true', 'id.token.claim': 'false',
      },
    },
  ];
  const common = {
    enabled: true, protocol: 'openid-connect', fullScopeAllowed: false,
    standardFlowEnabled: false, implicitFlowEnabled: false, directAccessGrantsEnabled: false,
    defaultClientScopes: ['basic'], optionalClientScopes: [], protocolMappers: mappers,
  };
  return {
    realm: 'secure-pipeline', enabled: true, sslRequired: 'none', registrationAllowed: false,
    resetPasswordAllowed: false, rememberMe: false, accessTokenLifespan: 120,
    defaultSignatureAlgorithm: 'RS256',
    roles: { client: { [AUDIENCE]: clientRoles.map(name => ({ name })) } },
    clients: [
      { clientId: AUDIENCE, enabled: true, protocol: 'openid-connect', bearerOnly: true },
      ...['youtube', 'telegram'].map(source => ({
        ...common, clientId: CLIENTS[source], publicClient: false,
        clientAuthenticatorType: 'client-secret', secret: credentials.serviceSecrets[source],
        serviceAccountsEnabled: true,
      })),
      {
        ...common, clientId: CLIENTS.user, publicClient: true, serviceAccountsEnabled: false,
        standardFlowEnabled: true, redirectUris: [CALLBACK], webOrigins: [],
        attributes: { 'pkce.code.challenge.method': 'S256' },
      },
    ],
    clientScopeMappings: {
      [AUDIENCE]: [
        ...['youtube', 'telegram'].map(source => ({ client: CLIENTS[source], roles: rolesFor(source) })),
        { client: CLIENTS.user, roles: ['pipeline:read-policy'] },
      ],
    },
    users: [
      ...['youtube', 'telegram'].map(source => ({
        username: `service-account-${CLIENTS[source]}`, enabled: true,
        serviceAccountClientId: CLIENTS[source], clientRoles: { [AUDIENCE]: rolesFor(source) },
      })),
      {
        username: 'demo-reviewer', enabled: true,
        credentials: [{ type: 'password', value: credentials.userPassword, temporary: false }],
        clientRoles: { [AUDIENCE]: ['pipeline:read-policy'] },
      },
    ],
  };
}
