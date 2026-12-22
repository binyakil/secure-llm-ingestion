# Local Keycloak demo

The demo separates `n8n-youtube`, `n8n-telegram` and the read-only user client `dashboard-user`. Services obtain source-specific rights via client credentials. Users sign in with authorization code + PKCE S256. Password grant and implicit flow are disabled. Access tokens are valid for 120 seconds; their audience is `secure-pipeline-api`.

Requirements: Node and Docker Compose. The smoke test briefly starts the gateway on a free local port. From the project root:

```sh
npm ci --ignore-scripts
npm run demo:setup
docker compose -f security/demo/compose.yaml up -d
npm run demo:smoke
npm run demo:login
```

`demo:setup` generates random credentials and a realm import in `security/demo/runtime/` (directory 0700, files 0600, ignored by Git). If the runtime folder already exists, setup aborts without overwriting credentials. Never publish these files.

A short-lived init container copies the realm into an isolated Docker volume readable only by Keycloak's user. Keycloak runs as the official image's default user. The port is published only on `127.0.0.1:8080`. No admin account is needed.

The smoke test waits for the fixed issuer, obtains real service tokens from Keycloak and checks allowed requests (200), missing auth (401), cross-source access and user policy (403) and sensitive input (422). It prints only statuses and counts and contacts no production services.

`demo:login` prints a local login link and waits up to three minutes. User: `demo-reviewer`; the random password is only in the local `runtime/credentials.json`. The redirect is fixed to `http://127.0.0.1:8790/callback`; state, issuer and PKCE are verified. It confirms policy read (200) and denied service access (403). Tokens and codes are never logged.

Clean up the ephemeral containers/volumes:

```sh
docker compose -f security/demo/compose.yaml down --volumes
```

The local runtime folder is kept for restarts; remove it deliberately to get new demo credentials. Never reuse demo credentials in production.

Keycloak is pinned to 26.8.1 (see the [release notes](https://www.keycloak.org/docs/latest/release_notes/)). `start-dev` and HTTP are for this local test environment only, per the [container documentation](https://www.keycloak.org/server/containers). Production needs its own HTTPS, database and operations configuration. The GitHub workflow runs the Keycloak smoke test in a separate job.
