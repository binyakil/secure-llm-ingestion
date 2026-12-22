# Security gateway

## Components

| File | Purpose |
| --- | --- |
| `auth.mjs` | RS256 access tokens from a fixed Keycloak JWKS endpoint; checks issuer, audience, client, lifetime and API roles |
| `server.mjs` | Loopback HTTP gateway; bounded JSON requests, concurrency, timeouts and payload-free audit logs |
| `pipeline-policy.mjs` | Text preparation before the LLM and whole-batch validation after it |
| `sensitive-data.mjs` | Detects common credential formats; strips recognisable contact data and links |
| `record-validator.cjs` | Validator for record fields and allowed enum values |
| `fixtures.cjs` | Synthetic records and harmless manipulated source texts |
| `secret-scan.mjs` | Bounded secret scan of publishable text files; reports no locations or values |
| `run-ci.mjs` | CI runner with an aggregated, data-minimal result report |
| `demo/` | Isolated Keycloak demo with random local credentials |

## API and permissions

Every functional endpoint requires `Authorization: Bearer ...`. Only `GET /healthz` is public and returns `{"status":"ok"}`. There is no cookie auth and no CORS.

| Endpoint | Method | Client | Role |
| --- | --- | --- | --- |
| `/v1/policy` | GET | `dashboard-user` | `pipeline:read-policy` |
| `/v1/youtube/prepare` | POST | `n8n-youtube` | `pipeline:prepare:youtube` |
| `/v1/youtube/validate` | POST | `n8n-youtube` | `pipeline:validate:youtube` |
| `/v1/telegram/prepare` | POST | `n8n-telegram` | `pipeline:prepare:telegram` |
| `/v1/telegram/validate` | POST | `n8n-telegram` | `pipeline:validate:telegram` |

The role must be in `resource_access.secure-pipeline-api.roles` and `azp` must match the client. Realm roles are not accepted. ID tokens, other algorithms, bad signatures, missing claims, wrong issuer/audience and tokens valid for more than five minutes are rejected. Tokens are verified locally; immediate central revocation is not implemented.

**`POST .../prepare`** accepts only `{"text":"..."}`. Detected secrets cause rejection. E-mail addresses, some phone numbers, IBANs, handles and links are replaced. The response contains separate `system` and `user` messages, a JSON schema and a redaction count. The gateway never calls an LLM; only the prepared messages may be passed to the model node.

**`POST .../validate`** accepts only:

```json
{
  "model_output": "{\"records\":[]}",
  "metadata": {
    "source_id": "synthetic-source",
    "source_author": "Synthetic Channel",
    "source_published_at": "2026-10-25T08:00:00Z",
    "video_url": "https://www.youtube.com/watch?v=synthetic01"
  }
}
```

Metadata comes from the authenticated workflow context; the gateway cannot prove its origin inside a compromised service. For Telegram, `video_url` must be absent or `null`. YouTube links must be canonical HTTPS video URLs without extra query parameters.

The model output must be raw JSON containing only `records`. Each record may contain exactly the twelve model fields. Metadata, actions, tool names, targets and credential fields from the model are forbidden. The validator checks enums, text types and finite numbers. Categories are `SIGNAL`, `DCA`, `MACRO_RULE`, `MACRO_CONTEXT`.

`validateRawModelOutput` inspects the original response before parsing or stripping anything. After the size limit, secrets are checked in the raw text and in once-decoded JSON strings. A separate inspection-only view keeps decoded characters (tabs, newlines between credential field names and values); it is never parsed or returned. Duplicate keys stay visible until the check finishes, so a later overriding value cannot bypass it. The Telegram worker uses the same boundary before metadata normalisation, which requires the original text: discarded values and the original byte count cannot be reconstructed from a pre-parsed object.

One invalid record rejects the whole batch. There is no partial acceptance or repair. `records: []` is valid and yields zero downstream items. Accepted responses carry `review_required: true`; approval must be enforced in the workflow.

Limits: 32 KiB input text, 64 KiB raw model output, 20 records, 500 characters per evidence quote, 2,000 characters for other record text, 80 characters per asset, 96 KiB HTTP body, 16 concurrent requests. Per-tenant quotas and rate limits are not implemented.

## Run and test

Node >= 20; CI tests Node 22 and 24.

```sh
npm test
npm run security:scan
npm run security:ci
```

`npm test` shows full details of the synthetic tests. `security:ci` suppresses child output and assertion diffs and writes an aggregated report to `reports/security-results.json`; no exception content or tokens are printed, even on failure.

Inside a Git repository the secret scan covers tracked files and untracked, non-ignored files. Already tracked `.env` files, demo credentials and known private paths fail the scan even if they are now ignored. Outside Git the source tree is scanned with explicit exclusions. Binary files and Git history are not scanned. A pattern-based scan does not replace reviewing what you publish.

Start against an existing **HTTPS Keycloak** instance:

```sh
OIDC_ISSUER=https://identity.example.invalid/realms/secure-pipeline npm start
```

The issuer must not end with a slash. Token claims never choose the JWKS endpoint. The process binds to `127.0.0.1:8787`; TLS and external limits belong to a reviewed reverse proxy. Inside Docker, n8n's `127.0.0.1` is the container, not the host. See [n8n integration](N8N-INTEGRATION.md).

## Limitations

False but schema-valid claims can pass. Quotes are not verified against sources. Secret/PII patterns do not catch arbitrary names, addresses, obfuscated keys or binary content. Images are not accepted; a vision path needs its own controls. There is no deduplication at this layer. The tests prove deterministic boundaries, not that a real model is immune to prompt injection. The demo does not protect the n8n editor, provider APIs or the downstream store.
