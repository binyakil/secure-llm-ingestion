# Ingestion workers

Modules that turn untrusted Telegram posts and YouTube transcripts into validated, evidence-backed records. All tests are synthetic and call no external providers:

```sh
npm run test:ingestion
```

## YouTube batch parsing

`youtube-parser.cjs` processes every model response in a batch (not just the first), preserves all of its claims and attaches the RSS metadata linked to that response. Each claim keeps its n8n input pairing. Empty `records` arrays produce zero items; a malformed response aborts the batch before any records are returned.

The tests cover multiple videos/claims, the supported response formats (including already-parsed Responses content), empty results, malformed later responses, unresolved source links and evidence validation, and they exercise the actual Code-node adapters.

For an n8n **Code** node (mode **Run Once for All Items**), print the adapter with:

```sh
node -e "process.stdout.write(require('./ingestion/youtube-parser.cjs').youtubeParserCode())"
```

The adapter uses n8n [item matching](https://docs.n8n.io/build/work-with-data/reference-data/link-data-items/accessing-linked-items-in-the-code-node.md) to resolve the upstream node named **RSS Feed Trigger**; keep that name or adjust the adapter.

The parser does no discovery, model calls, deduplication or writes, and its tests do not establish extraction accuracy.

## Transcript evidence

`evidence.cjs` checks every record against its linked transcript before a batch can be written. Quotes must be at most 20 words and occur as a contiguous excerpt (whitespace and case differences allowed). One invalid quote rejects the batch. This prevents paraphrases from being stored as quotes; it does not prove that a claim's meaning, category or asset is correct.

```sh
node -e "process.stdout.write(require('./ingestion/evidence.cjs').evidenceNodeCode())"
```

The adapter expects an upstream node named **Require transcript** with a `content` field and preserved item links; place it after schema validation and before hashing or writes.

## Manual YouTube transcript worker

`youtube-worker.mjs` combines the record contract, security policy, evidence validator and destination reconciliation. `youtube-n8n.mjs` builds separate, unscheduled acquisition and processing workflows.

- **Acquisition** selects explicit video IDs from the configured channel feed and fetches native captions, one request at a time. Canonical video identity also covers Shorts. Missing captions, rate/access failures, pending jobs and no speech stay distinct outcomes; there is no AI transcription fallback.
- **Processing** uses a separate work table and an owner gate. It reuses a persisted source snapshot, saves validated records before delivery and persists delivery intent before querying or writing the destination. Each run delivers at most one claim. Claim keys combine the versioned work identity and the saved claim ordinal, so retries reconcile the same key without another transcript or model request. Changing extractor versions after a delivery attempt requires review.
- **Review:** non-empty model output cannot be delivered until an operator reviews it. `approveYouTubeReview` validates the proposed record set and keeps the original extraction and review reason in the saved manifest. Approval is sealed before the first delivery attempt. Empty extraction also needs review; no placeholder claim is written. `reviewed_work_id` selects an exact approved checkpoint and cannot bypass a delivery already attempted by another work item for the same video.
- **Quote selection:** the model selects IDs of bounded excerpts of the minimised transcript; the adapter resolves them to original text and re-runs the output and evidence validators. This prevents rewritten quotations, not unsupported interpretations.
- **Budgets:** source text is limited to the policy input budget and quote choices to 240 entries / 14,000 characters. Over-budget transcripts are blocked, never silently truncated. Visual content (charts, images) is deferred, so whole-source completion stays false.

Bump the extractor version when intentionally changing extraction behaviour or model configuration; delivery retries use the original saved result. See the [review-view recipe](AIRTABLE-REVIEW.md).

## Public Telegram collection

`telegram-preview.cjs` normalises the output of n8n's HTML extraction nodes for a public channel preview. It keeps canonical post links, publication dates, line breaks and photo references. Image-only posts are accepted; unsupported media stays explicit; wrong-channel URLs and malformed dates/photos abort storage.

The collector reads enabled entries from an editable source registry, validates identifiers and URLs, splits message blocks, extracts fields and upserts a source queue by stable post identity. It needs no bot or account session, makes no model calls and writes nothing downstream.

```sh
node -e "process.stdout.write(require('./ingestion/telegram-preview.cjs').telegramPreviewCode('YOUR_CHANNEL'))"
```

The preview is a recent-post window, not a full-history API. Layout changes, long outages, expired photo URLs and channels without previews need separate handling. Image bytes are not downloaded. The revision hash covers text and media counts, so same-count image replacements are not detected. `processed_revision` is owned by the text worker and never overwritten by collection.

## Source registry and Telegram text worker

`source-registry.cjs` validates Telegram usernames and YouTube channel IDs, derives collection URLs, rejects duplicates and skips paused sources. A failing source follows an isolated error branch so the next source can still be collected.

`telegram-worker.mjs` implements text preparation, validation and saved-result delivery using the security policy, record validator and evidence check. Validated records and stable per-claim keys are persisted before any write. Delivery reconciles an existing key, checks mapped fields and confirms record IDs. Empty results, failures, skipped text, deferred images and unread X links stay distinct. Images are never downloaded or analysed.

- `telegram-semantics.cjs` adds semantic guards that route records to review instead of delivery (target-stage labels, style-only guidance, stop-to-breakeven management of historical entries).
- `provider-boundary.cjs` isolates the model-provider call behind a fixed request/response contract; see [PROVIDER-REVIEW.md](PROVIDER-REVIEW.md).
- `telegram-review-n8n.mjs` builds the persisted human-review workflow.
- `worker-gate.cjs` implements the single-owner gate.

`n8n-builders.mjs` embeds the tested modules into native-node n8n workflows. Its configuration takes credential references and resource IDs at build time; keep configured files and generated workflows out of version control. Credentials stay in n8n.

The worker processes one work item and at most one claim delivery per run. A conditional update of one pre-created gate row grants ownership to a single execution; competing runs stop before reading work. Unexpected failures keep ownership for checked manual recovery; there is no automatic lock expiry. A persisted result is structurally validated, not automatically semantically correct. See [extraction rules](TELEGRAM-EXTRACTION.md) and [operations](OPERATIONS.md).
