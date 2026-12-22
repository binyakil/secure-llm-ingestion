# Telegram text selection and evaluation

The extractor records what one available message asserts. Images, linked posts and neighbouring messages do not supply missing facts. Source statements are not verified market facts or measured analyst performance.

## Selection policy

| Available text | Expected treatment |
| --- | --- |
| Explicit conditional long/short watchlist | SIGNAL / RECOMMENDATION. Preserve the condition; asset stays null when unnamed. Watching does not mean an order was filled. |
| Generic directional market or asset-class expectation | MACRO_RULE / FORECAST, or CONDITIONAL_FORECAST when a condition governs it. Asset null; LONG/SHORT describes the stated outcome, not a trade instruction. |
| Named-asset directional forecast | SIGNAL / FORECAST or CONDITIONAL_FORECAST. Preserve the asset and uncertainty. |
| Current or historical market report | MACRO_CONTEXT / OBSERVATION; never turn retrospective self-reported success into forecast accuracy. |
| Terse completed policy action without ticker, institution, date or magnitude | Keep the observation with unknown details left unknown. Future calendar reminders are excluded. |
| Direct report of a buy/sale or filled position | SIGNAL / POSITION, separating execution from future management intent. |
| Teaser question, unspecific trade update, or setup announcement without substance | Zero claims from the teaser; unread linked content stays deferred. A separate direct position assertion is still kept. |
| Promotion or motivational remark | Zero claims. |
| Image-only input | Skip text extraction; no model call. Image content stays deferred. |

Ordinal target updates such as `TP2 on ADA now` are observations; `now` does not make them sell instructions. `Take partial profit on ADA now` is a recommendation. Target-stage numbers stay in prose, never in numeric price fields. Generic patience/selectivity advice is context, not another claim beside a concrete entry or position. Anonymous ordered-price forecasts use MACRO_RULE with asset and direction null.

Each independently useful assertion gets its own record, preserving material conditions, invalidations, uncertainty and sequence (including qualifications in a trailing sentence). A two-stage up-then-down scenario keeps direction null. Unknown prices, assets and horizons stay unknown. Alternative forecast branches with different horizons are separated, each with its own evidence. Explicit historical entry levels are kept in prose even when order-price fields stay null; shorthand ranges stay visible and any derived thousand-unit scale is disclosed.

## Quote selection

The model chooses a supplied excerpt ID; the pipeline resolves it to at most 20 contiguous source words and revalidates the resolved record before saving. Choices overlap so a clause can cross a chunk boundary, and additional choices can span adjacent sentences (joining an asset with its position assertion when both fit in 20 words). Choice count and text size are bounded; exceeding a limit fails explicitly instead of truncating the source. Invalid selectors and overlong direct quotes fail.

An optional `subject_context_quote` selector names the subject when the principal `evidence_quote` does not. It is a second, separate excerpt from the same message; both pass the output policy, grounding and 20-word/500-character limits, and they are never concatenated into a fictional quote. It is review metadata only, not a stored record field.

The raw model-output string passes the shared security scan before parsing or removal of context fields (see `security/README.md`).

## Semantic guards

Narrow lexical support checks ensure that a named subject, position wording, negative-short advice and both legs of an explicitly worded two-stage forecast do not vanish from the supporting quote. They recognise literal names plus BTC/Bitcoin and ETH/Ethereum aliases and explicit first-person position reports ("I am long BTC"). A SELL recommendation needs an explicit sell/reduce/trim/close/exit or take-profit verb in its principal quote.

Versioned guards in `telegram-semantics.cjs` route further patterns to review: target-stage labels emitted as trades (`TARGET_STAGE_REVIEW`), style-only extras (`SELECTION_POLICY_REVIEW`) and break-even management missing an explicitly marked historical entry (`HISTORICAL_ENTRY_REVIEW`).

Candidates that are schema-valid and grounded but fail a check stay in `deferred_records` with a reason such as `EVIDENCE_SUPPORT_REVIEW` or `CONTEXT_BINDING_REVIEW`. They get no delivery keys, and any deferred text candidate holds **all claims from that message** (`text_review_required: true`). Nothing is silently edited or discarded. Image and link deferral alone does not hold supported caption text.

These checks do not prove entailment, negation scope, price meaning or complete coverage, and they cannot recover an assertion the model omitted entirely. Negated advice must keep its negation; avoiding a short does not imply a new long.

## Empty results

Empty text results require explicit source review before completion (`empty_review_required`). `approveTelegramEmptyReview` records a named, timestamped review and reason in the saved manifest after the full text has been checked for omissions. It approves an empty result only; it does not repair a missed claim, release deferred candidates or mark images/links as analysed. `source_complete` reports operational settlement, not semantic coverage.

Persisted manual review (empty approvals and corrected records, with conditional save and read-back) is described in [PROVIDER-REVIEW.md](PROVIDER-REVIEW.md). Review never makes another model call.

## Extract-only evaluation

`buildTelegramExtractionEvaluation` in `n8n-builders.mjs` builds a manual, bounded evaluation workflow for at most 40 explicitly supplied samples. It uses the same input/output and evidence policy and a provider credential reference. Its graph has no store write, queue or work-table mutation, external model tool or schedule. Re-running it makes new model calls.

Before running, freeze the prompt version/hash, model ID/options, source snapshots and expected outcomes. Keep calibration cases, known failures, newly collected examples and synthetic media cases separate. Compare every source with the output for missing meaning, invented details and lost negation/conditions; structural success is not semantic acceptance. This follows the criteria-first approach in [OpenAI's evaluation guidance](https://developers.openai.com/api/docs/guides/evaluation-best-practices).

Review exports should keep the raw final model text, complete manifests and actual deferred candidates, including empty results and their media/link states. A candidate model profile is an evaluation choice; the worker builder accepts explicit `modelOptions` but always forces `store: false` and strict output format. Keep real texts, expectations and outputs out of version control. New extractor versions never authorise automatic migration or redelivery; see [OPERATIONS.md](OPERATIONS.md).
