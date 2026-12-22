# n8n integration

The gateway is designed to be inserted into an existing n8n extraction workflow (Telegram and YouTube sources -> LLM -> record store). The `security/n8n/` folder contains a synthetic regression workflow builder (`build-selftest.mjs`, `selftest.cjs`, `selftest.sdk.js`) that exercises the boundary without model/provider calls or store writes. Instance addresses, workflow IDs and connection files are intentionally not part of this repository.

## Integration order (in an inactive test copy)

1. Capture source metadata before the LLM in a separate, fixed object that model output cannot overwrite. Only `video_url`, `source_author`, `source_published_at`, `source_id` are allowed. The source type follows from the fixed endpoint.
2. Deploy the gateway on a reviewed internal network path. The local process only listens on loopback; n8n inside Docker cannot reach the host that way. Set up HTTPS and proxy/network rules first; never bind the gateway publicly without review.
3. Create one OAuth2 service credential each for YouTube and Telegram: client credentials, fixed token endpoint, minimal API roles, no user or admin credentials. Client secrets live only in the credential store. The local demo does not replace this production setup.
4. HTTP Request node before the model: `POST /v1/{fixed-source}/prepare`, JSON body exactly `{ "text": <source text> }`. The source is configured, never a model value. Continue only on 2xx. Use the messages and schema from the response; do not add raw text, contacts, headers or metadata to the prompt. The gateway itself never calls a provider.
5. HTTP Request node after the model: `POST /v1/{fixed-source}/validate` with the raw response string as `model_output` and the separately captured metadata object. Do not strip code fences or repair broken JSON. Never take configuration from model fields.
6. Split into items only after successful validation. This pattern assumes the unwrapped gateway response of the immediately preceding HTTP node; adapt it to the node's actual response settings:

```js
const response = $json;
if (response?.review_required !== true || !Array.isArray(response.records)) {
  throw new Error('VALIDATED_BATCH_REQUIRED');
}
return response.records.map(record => ({
  json: { ...record, review_required: true },
}));
```

7. Disable `Continue On Fail`, `Always Output Data` and any error path that leads back to a write node. A 4xx/5xx or timeout must stop before item splitting. Never create placeholder records. `records: []` produces zero items.
8. Configure the store target, table, create operation and field mapping statically. Scope the access token to the required base and permissions. Map only allowed data fields from validated records. Store records explicitly as unreviewed or enforce human approval before any follow-up action; `review_required` alone enforces nothing.

## Execution data and images

In the test copies, disable saving of successful, failed and manual executions and of progress data. The matching instance-wide settings, per the [n8n documentation](https://github.com/n8n-io/n8n-docs/blob/main/docs/deploy/host-n8n/configure-n8n/basic-configuration/use-environment-variables/executions.md):

```text
EXECUTIONS_DATA_SAVE_ON_SUCCESS=none
EXECUTIONS_DATA_SAVE_ON_ERROR=none
EXECUTIONS_DATA_SAVE_ON_PROGRESS=false
EXECUTIONS_DATA_SAVE_MANUAL_EXECUTIONS=false
EXECUTIONS_DATA_PRUNE=true
EXECUTIONS_DATA_MAX_AGE=24
```

Review workflow overrides, error workflows, pinned data, old executions and backups separately. Instance-wide settings affect other workflows too. Pruning removes existing data with a delay; `24` is a suggested ceiling. Only fixed error codes and server-generated IDs should reach external logs.

The secure path accepts text only. A direct vision call with raw images would bypass input minimisation. Disable the image path or build local OCR followed by text minimisation and test it separately. The synthetic OCR injection case is not evidence of image safety.

## Acceptance checks before activation

| Check | Expected |
| --- | --- |
| Missing/expired/wrong token | 401, no model or write call |
| User or wrong source client | 403 |
| Synthetic credential marker in input | 422 before the model |
| Contact/link markers | Only minimised data reaches the model node |
| Extra action/target fields from the model | Whole batch rejected, zero writes |
| Invalid record later in the batch | No earlier records written |
| Empty records | Zero writes |
| Several valid claims | All records with trusted source metadata, stored as unreviewed |
| Gateway error / timeout | Workflow stops with no bypass path |
| Logs / execution data / exports | No raw sources, tokens, pinned data or secrets |

Run these first on an inactive copy with synthetic inputs and a separate test table. Local test results do not prove that active workflows or real writes are safe. Match the store's select options to the record schema. Multiple distinct claims per video must remain possible.
