# Threat model

## Assets and trust boundaries

Protected assets: provider credentials, contact data contained in sources, model output, write permissions and audit data. The gateway is designed to sit in front of an existing Telegram/YouTube extraction workflow.

```mermaid
flowchart LR
  Q[Telegram / YouTube / OCR text] -->|untrusted text| N[n8n: fixed source metadata]
  N -->|source-specific token| P[Gateway: prepare]
  P -->|minimised messages| L[LLM provider]
  L -->|untrusted JSON| V[Gateway: validate]
  N -->|metadata, separately| V
  V -->|valid batch| R[n8n: unreviewed records / review]
  R -->|fixed operation and fields| A[Record store]
  K[Keycloak] -->|tokens / fixed JWKS| P
  K -->|tokens / fixed JWKS| V
```

The diagram shows the intended integration.

1. **Source -> n8n:** the author controls texts, transcripts and image content. Instructions inside them have no authority.
2. **n8n -> gateway:** only authenticated, source-specific services may prepare/validate. Users can only read the policy. Unreviewed side paths to the model or write nodes must be excluded.
3. **n8n -> LLM provider:** only minimised data and fixed instructions cross the provider boundary. Provider keys stay in n8n credentials; the provider never receives store or gateway credentials.
4. **LLM -> validator -> store:** model output is untrusted. Only allowed data fields pass. Base, table, operation and credentials are fixed outside the model output.
5. **Runtime -> logs / Git / CI:** sources, tokens, headers and provider errors must not reach reports. CI uses synthetic data and ephemeral demo credentials.

## Risks and controls

| Risk | Control | Evidence / limit |
| --- | --- | --- |
| Unauthorised API access | RS256, fixed issuer/audience, token lifetime, client and API roles | Signed negative cases and HTTP tests; no instant revocation |
| Access to the other source | Separate clients and source-specific roles | Cross-source requests return 403, even with extra claimed roles |
| Prompt injection and tool calls | System/data separation, field allowlist, no tool execution in the gateway | Synthetic manipulated sources/responses; semantic manipulation remains possible |
| Data exfiltration | Secret rejection, contact minimisation, output limits, URL rules, fixed audit fields | Redaction, JSON-escape and log tests; patterns are incomplete |
| Tampering with sink target or credentials | Extra fields forbidden; fixed sink configuration | Validator tests |
| Resource exhaustion | Body/text/batch limits, timeouts, bounded concurrency | Boundary and concurrency tests; no distributed quotas or DDoS protection |
| Sensitive n8n execution data | Disable execution saving; never export pinned/execution data | Operations guide |
| False but valid record | `review_required: true`; review process required | A test shows a fabricated record is accepted; no truth checking |
| Replay / re-run | No idempotency at the gateway | Handled by the ingestion workers' fingerprints and leases |

## Assumptions and operational prerequisites

The n8n host, workflow configuration and Keycloak are trusted. A compromised service can forge metadata and bypass the gateway if network and workflow rules allow it. The gateway is not an egress proxy and does not stop other n8n nodes from calling providers directly.

Before activation, review TLS/reverse proxy, n8n login, network isolation, credential scope, retention, error workflows and sink mapping. The HTTP Keycloak demo is for loopback testing only. An image path needs its own controls before any external vision call; simulated OCR proves nothing about image safety.

Controls follow the [OWASP LLM Prompt Injection Prevention Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/LLM_Prompt_Injection_Prevention_Cheat_Sheet.html). Effectiveness is claimed only for the deterministic boundaries implemented here.
