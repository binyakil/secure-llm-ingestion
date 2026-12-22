# Provider failures and persisted Telegram review

## Provider boundary

`provider-boundary.cjs` classifies explicit exhausted-credit, quota and spend-limit codes separately from explicit throttling. Financial limits, authorisation errors, unknown failures and ambiguous 429s stop processing. A generic n8n error cannot tell credits from rate limits; it becomes `PROVIDER_LIMIT_UNKNOWN`, never an assumed transient throttle.

- Error/cause/response/body/data envelopes are traversed together, so a nested quota code overrides an outer throttle type. Traversal is bounded to 32 objects; an unexamined remainder stops conservatively.
- `Retry-After` names are case-insensitive; empty or invalid outer headers cannot hide nested values; the longest valid delay wins.
- Error text above 32,768 characters is inspected in separate 16,384-character head and tail windows. Financial hints take precedence; omitted content prevents retries. Windows are scan-only and never copied into diagnostics, state or reports.

Only explicit throttling, selected 5xx failures and recognised transport codes permit retries: at most two after the initial logical call, with exponential backoff, jitter and `Retry-After`. The extract-only evaluation is serial, bounded to 40 cases and ten minutes, and stops after a terminal provider failure. A deadline reports unfinished cases separately from unattempted ones.

Workers save a sanitised `provider_json` alongside each work item: up to three observations with fixed codes, numeric status/retry metadata and allowlisted usage counters. No exception text, stack, headers, arbitrary provider codes, request IDs or response bodies are copied. Missing usage stays `null`; known counters are partial observations, not billed cost. An invalid model answer is distinct from a provider failure and never triggers an automatic new model call.

Retry timing is persistent: a later invocation may resume the same snapshot after cooldown, within a three-attempt budget. A terminal failure blocks further selection across that worker's work table. Telegram and YouTube keep separate gates and tables; this is not an account-wide circuit breaker.

Deployment prerequisite: add a text column `provider_json` to both work tables, initialised to the empty string, and check the remote node's actual response/error shapes first.

### Manual recovery

1. Keep the worker paused and confirm no execution owns its gate (see [OPERATIONS.md](OPERATIONS.md)).
2. Resolve the underlying provider account cause outside this system.
3. Inspect the rows that block the table and clear `provider_json` only for acknowledged incidents. If the attempt budget is used up, explicitly reset `extraction_attempts` to zero on that failed row. Keep snapshot, identity, manifest and confirmations; never reset delivery work.
4. Resume one scoped extract-only item and inspect the result before anything larger. Nothing here runs automatically.

## Explicit Telegram review decisions

`telegram-review-n8n.mjs` generates a separate manual workflow that uses **the same owner gate and work table as the Telegram worker**. It has no model, HTTP, store-write or schedule node. Review can run while processing is paused, but still needs exclusive ownership.

`buildTelegramReview` takes a `requestJson` with exactly these fields:

```json
{
  "work_id": "<saved 64-character work hash>",
  "expected_content_revision": "<saved 64-character revision hash>",
  "expected_manifest_json": "<exact original saved manifest string>",
  "review_id": "local-review-001",
  "action": "approve_records",
  "reviewed_by": "Reviewer identifier",
  "reviewed_at": "2026-11-13T12:00:00Z",
  "reason": "Checked the full source, evidence and qualifications.",
  "records": null
}
```

The request must fit the shared 65,536-byte raw boundary; audit text gets secret/PII checks. This is an operator surface inside n8n, not a public approval endpoint or a signed audit service.

- `approve_records` (`records: null`): revalidate all retained/deferred candidates. Only grounded subject-context candidates can be released unchanged; the reviewer must actually establish the subject binding.
- `replace_records`: supply the complete corrected 12-field records (optionally with `subject_context_quote`). Policy, grounding and semantic guards are re-run; silently dropping invalid candidates is forbidden.
- `approve_empty` (`records: []`): the original must be genuinely empty with no deferred candidates. Image and link deferrals stay unresolved.

A decision targets one exact source revision and original manifest. It keeps the original plus the decision, reviewer/time/reason, approved records and context bindings. Claim keys reuse the existing work identity. Replacements are forbidden after **any** delivery intent or confirmation; delivery intent is persisted before the first destination lookup/write. Unreviewed older work stays held; competing versions with delivery intent or approvals stop selection as a conflict.

The save is a conditional update followed by exact read-back. Stale or duplicate rows, changed delivery state, conflicting review IDs and unconfirmed saves fail. A repeated identical decision is a no-op only when the full checkpoint is consistent; a partially saved pre-delivery checkpoint is conditionally repaired on replay. Incomplete checkpoints allow neither delivery nor completion. An inconsistent checkpoint after delivery began fails with `REVIEW_STATE_CONFLICT`. Replay and repair never call a model.

Only confirmed empty work without deferred media/links marks the queue revision complete. Non-empty approvals become ready for the normal saved-result delivery path; the review workflow itself never writes to the destination.

## Semantic limits

The guards in `telegram-semantics.cjs` hold wrongly classified ordinal target updates, standalone patience/selectivity candidates and break-even management that omits an explicitly parenthesised historical entry. Target matching covers asset-first labels and common separators (dashes/slashes are normalised for matching only; stored evidence keeps its punctuation). A concrete conditional trade clause is not dropped just for mentioning patience. These checks recognise limited wording, can produce review holds, and cannot prove entailment or recover an omitted record.
