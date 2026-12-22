# Operations: source registry and Telegram text worker

## Source registry

The n8n **Ingestion Source Registry** data table is the administration surface. Each row contains `platform` (`telegram` or `youtube`), `channel_id`, `canonical_url`, `display_name` and a boolean `enabled`. Telegram URLs must be `https://t.me/USERNAME`; YouTube URLs must be `https://www.youtube.com/channel/CHANNEL_ID`. Collection targets are derived from validated identifiers, so an arbitrary registry URL can never become a fetch target.

The collector polls enabled public Telegram channel previews. YouTube registry entries are reserved and should stay disabled until a collector is connected. There is no group access, full history or durable account cursor.

Pausing sets `enabled` to false: new collection stops, an in-flight acquisition may finish, and queued work, saved results and pending deliveries stay eligible. Stopping backlog processing is a separate worker control. The recent-preview window cannot guarantee recovery of posts missed during a long pause.

## Worker gate and controls

The **Telegram text worker** runs manually or on a ten-minute schedule and processes at most one work item and one saved claim delivery per execution.

A separate **Worker Gate** table holds exactly one pre-created row with `owner` (initially empty), `acquired_at` (null), `enabled` (boolean) and `run_until` (an explicit future date). Acquisition conditionally updates that row only while `owner` is empty, then checks that the returned owner equals the current execution ID. Other executions report `worker_busy` without reading work or calling providers. Only the owner can release the row. Re-test this after relevant n8n or database upgrades.

- `enabled = false` pauses processing; `run_until` bounds a run window. Paused or expired runs release their own gate without reading work or calling the model/destination. Expiry does not unpublish the workflow or steal ownership.
- `source_id` selects one queued post; empty means all queued posts are eligible.
- `extract_only = true` stores results without delivering non-empty claims. With `false`, a run reconciles and delivers at most one saved claim.
- `reextract_for_evaluation` may only be true with an explicit `source_id` and `extract_only = true`; it allows a scoped evaluation under a new extractor version, never automatic redelivery.

The worker keeps raw source provenance outside the model request, minimises input with the security policy and validates the entire model response before saving it. Quotes must be grounded in the processed text. Schema and quote validation do not establish correct meaning, asset, category or coverage.

## Persistence and retry states

The **Extraction Work** table stores a source snapshot, versioned work identity, validated result JSON, expected claim count, stable claim keys and confirmed destination record IDs. A delivery retry never replaces a saved result. (Table admins can still edit rows; these are application conventions, not database guarantees.)

- `extracting` / `extraction_failed`: no validated result yet. At most three extraction attempts. Only recognised transient provider failures retry automatically; invalid model output stays failed for investigation (see [PROVIDER-REVIEW.md](PROVIDER-REVIEW.md)).
- `ready` / `partial` / `delivery_failed`: load the persisted result; no new model call. Check for an existing claim key before writing; duplicate keys or unexpected destination fields stop delivery. Read back each new write before recording confirmation. Five consecutive delivery failures stop automatic selection.
- `delivered`: every expected record has a confirmed destination ID.
- `empty`: extraction succeeded with zero records. An explicit, audited empty review is required before the source counts as complete (`empty_review_required`). Saved empty results never trigger model retries. `skipped` means there was no text.
- `deferred`: validated candidates kept as unresolved references with no deliverable claims. Any deferred candidate also holds all stronger records from the same message until a reviewed release exists, without model retries or queue starvation. Context-dependent candidates keep a separate subject excerpt and reason `CONTEXT_BINDING_REVIEW`. The reference guard recognises only certain pattern/setup phrases without asset, direction or price; it may miss ambiguity or defer useful text conservatively.

Image and linked-content states are independent: a complete caption does not mean the image was analysed, and empty link-only text does not mean the link was read. `processed_revision` advances only for a complete source with no deferred media, X references or unresolved candidates, and only if the queue still holds the matching content revision.

## Recovery

If a write succeeded but its confirmation was lost, the retry reconciles the saved key and expected fields and must find the same record instead of creating another. The ownership gate prevents concurrent processing; it is not a transaction spanning n8n, the model and the destination.

An unexpected failure or cancellation leaves `owner` set; there is no automatic lease expiry. To recover: pause/unpublish the worker, verify that the owning execution has stopped, inspect its last completed step, reconcile uncertain writes by saved claim key and expected fields, keep the manifest and confirmations, and only then conditionally clear that same owner and `acquired_at`. Never clear a different or newer owner. A terminated n8n execution alone does not prove a remote request was cancelled.

## Versioning

Work identity = source ID + content revision + extractor version. Prompt changes use a new version and keep previous results. If another version already exists for a source revision, automatic selection holds it (reported as `held_previous_versions`). Deliberate re-extraction can produce another version of the same claim; stable delivery keys are not semantic deduplication. Never delete old rows to bypass the hold.

## Known gaps

The revision hash covers text and media counts, so same-count image replacements go undetected. Image understanding, linked X acquisition and scheduled YouTube processing are out of scope for the text worker. Operational stability does not establish semantic accuracy or complete coverage; evaluate extraction changes on unseen examples before enabling scheduled delivery.

## Local verification

```sh
npm run test:ingestion
npm run security:ci
```

These checks are synthetic and make no provider calls or destination writes.
