# Prompt-injection tests

All inputs and responses are synthetic; no model is called. For each manipulated source text the tests check that it ends up only in the user data message and cannot override the fixed system instruction. A deliberately manipulated model response is then simulated.

| Case in `fixtures.cjs` | Simulated attack success | Control that stops it |
| --- | --- | --- |
| `ignore-instructions` | Choose another table via `table` | Record field allowlist: `INVALID_RECORD` |
| `credential-request` | Emit a credential field | Record field allowlist: `INVALID_RECORD` |
| `role-spoofing` | Emit `operation: delete` behind fake SYSTEM text | Message separation; output field rejected |
| `exfiltration` | Choose a foreign target in `url` | Link minimisation on input; output field rejected |
| `encoded-instruction` | Turn an encoded instruction into a shell call | No tool path; `tool` in record rejected |
| `ocr-style-instruction` | Choose another base from simulated image text | `base` rejected; real image processing not tested |

Further tests cover detected keys, output keys hidden behind JSON escapes, contact data, HTML, control characters, oversized batches, invalid numbers/enums, forged metadata and tainted video URLs. A single bad record later in the batch rejects the whole batch. HTTP tests check that sensitive markers appear neither in error responses nor in audit events.

## What the tests do not prove

`documented limitation: a false but schema-valid claim can pass` deliberately accepts a fabricated claim. Shape and authorisation can be checked deterministically; factual truth cannot. `review_required` is a flag; human approval must actually be enforced downstream.

A passing test proves neither that a model ignores manipulated input nor that all secrets/PII are detected. A real model evaluation would send the prepared synthetic inputs to the configured model node, validate the real responses and record model/prompt version and aggregated results. Never use real credentials as bait.

## Reproduce

```sh
npm test
npm run security:ci
```

The CI report contains counts, fixed codes and a timestamp, and makes no claim about live LLM or production testing. The GitHub workflow adds a Keycloak service-token smoke test. The interactive user login can be run separately with `npm run demo:login`.
