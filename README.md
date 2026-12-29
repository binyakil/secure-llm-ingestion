# secure-llm-ingestion

A security boundary and ingestion workers for an n8n pipeline that uses an LLM to turn **untrusted** Telegram posts and YouTube transcripts into structured market claims, without letting that text steer the model, leak data or write anything unchecked.

The model is treated as untrusted on both sides. Input is minimised and kept apart from the instructions. Output must be raw JSON in a strict record schema, every quote must be a verbatim excerpt of the source, and one bad record rejects the whole batch.

**157 offline tests** (42 security, 115 ingestion), a secret scan and CI on Node 22 and 24. No provider, Telegram, YouTube or Airtable call is made in any test.

## Pipeline

```mermaid
flowchart LR
    S[Telegram public posts<br/>YouTube transcripts] --> R[Source registry<br/>and collectors]
    R --> G{Auth gateway<br/>OIDC, per-source roles}
    G --> P[Prepare<br/>reject secrets, redact contacts and links,<br/>untrusted text only in the user message]
    P --> L[(LLM)]
    L --> B[Provider boundary<br/>classified failures, bounded retries]
    B --> V[Validate<br/>raw JSON, field allowlist, enums, limits,<br/>secret scan on the raw string]
    V --> E[Evidence and semantic guards<br/>verbatim excerpts, holds for review]
    E --> W[Persisted work<br/>single-owner gate]
    W --> D[Idempotent delivery<br/>by stable claim keys]
    E -.held records.-> H[Human review]
    H --> D
```

| Stage | Modules |
|---|---|
| Collection | `ingestion/source-registry.cjs`, `ingestion/telegram-preview.cjs`, `ingestion/youtube-worker.mjs` |
| Auth gateway (Keycloak, RS256) | `security/auth.mjs`, `security/server.mjs` |
| Prepare | `security/pipeline-policy.mjs`, `security/sensitive-data.mjs` |
| Provider boundary | `ingestion/provider-boundary.cjs` |
| Validate | `security/pipeline-policy.mjs`, `security/record-validator.cjs`, `ingestion/youtube-parser.cjs` |
| Evidence and semantic guards | `ingestion/evidence.cjs`, `ingestion/telegram-semantics.cjs` |
| Persisted work and delivery | `ingestion/telegram-worker.mjs`, `ingestion/youtube-worker.mjs`, `ingestion/worker-gate.cjs` |
| Human review | `ingestion/telegram-review-n8n.mjs` |
| n8n code generation | `ingestion/n8n-builders.mjs`, `ingestion/youtube-n8n.mjs`, `security/n8n/build-selftest.mjs` |

## Security controls

- **Access:** OIDC access tokens with a fixed issuer and key set, audience and `azp` checks, at most five minutes' lifetime, and one role per source. A client for one source gets 403 on another.
- **Input:** secrets are rejected (422); contacts, links and IBANs are redacted; size limits apply.
- **Output:** raw JSON only; an exact field allowlist (no table, operation, URL or tool fields); a secret scan that handles duplicate keys and JSON escapes; whole-batch rejection.
- **Evidence:** quotes are selected by ID as verbatim excerpts of at most 20 words. A record that can't be grounded holds the whole message for review.
- **Operations:** bounded concurrency and timeouts, payload-free audit logs, one owner per batch, delivery intent saved before any write, no automatic lock expiry.

The threat model with its diagram is in [security/THREAT-MODEL.md](security/THREAT-MODEL.md), the prompt-injection cases in [security/PROMPT-INJECTION-TESTS.md](security/PROMPT-INJECTION-TESTS.md).

## Run it

Requires Node.js 20 or later. The only runtime dependency is `jose`.

```bash
npm ci --ignore-scripts
npm test               # 157 tests
npm run security:ci    # security tests + secret scan, JSON report in reports/
```

Optional local login demo with Keycloak in Docker:

```bash
npm run demo:setup && docker compose -f security/demo/compose.yaml up -d && npm run demo:smoke
```

## What's not in this repo

- The live n8n deployment: instance URLs, workflow IDs, credentials, execution data
- Airtable bases (only a review-view recipe in [ingestion/AIRTABLE-REVIEW.md](ingestion/AIRTABLE-REVIEW.md))
- Real source samples, model outputs, evaluation results and pilot reports
- Image analysis and linked-content (X) acquisition

## What I learned

- The model's output needs the same treatment as user input. Independent review found ways around the output checks (duplicate JSON keys, escaped labels), so the secret scan now runs on the raw string before parsing.
- Word-matching semantic guards fix known failure cases but don't generalise, so they hold records for human review instead of deciding on their own.
- In an unattended pipeline, recovery is the hard part. Saving the delivery intent before writing and never expiring locks automatically are what the restart and replay tests are built around.

## License

All rights reserved. You're welcome to read the code and run it to evaluate my work. Anything else needs my permission, see [LICENSE](LICENSE).
