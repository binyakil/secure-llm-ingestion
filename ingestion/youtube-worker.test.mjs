import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import vm from 'node:vm';
import { videoMetadata, normalizeTranscript, youtubeSnapshot, youtubeIdentity, selectYouTubeWork, initializeYouTubeWork,
  prepareYouTubeExtraction, acceptYouTubeExtraction, youtubeDelivery, inspectRemote, airtableFields, wholeSourceComplete, approveYouTubeReview, reportYouTubeWork } from './youtube-worker.mjs';
import { MODEL_SCHEMA } from '../security/pipeline-policy.mjs';
import { youtubeRuntime } from './youtube-n8n.mjs';

const meta = extra => videoMetadata({ id: 'yt:video:abcdefghijk', link: 'https://www.youtube.com/watch?v=abcdefghijk', author: 'Example analyst', isoDate: '2026-01-01T12:00:00Z', title: 'Synthetic market example', ...extra });
const source = (response = { statusCode: 200, body: { content: 'Synthetic BTC observation. Synthetic ETH observation.', lang: 'en' } }) => {
  const snapshot = normalizeTranscript(meta(), response);
  return { source_id: snapshot.source_id, content_revision: 'b'.repeat(64), snapshot_json: JSON.stringify(snapshot) };
};
function start(sample = source()) {
  const selected = selectYouTubeWork([sample], [], sample.source_id);
  return prepareYouTubeExtraction(initializeYouTubeWork(selected, createHash('sha256').update(selected.work_identity).digest('hex')));
}
const record = (asset, evidence) => ({ source: 'YouTube', category: 'MACRO_CONTEXT', claim_type: 'OBSERVATION', time_horizon: 'UNSPECIFIED', asset, direction: null,
  entry_price: null, take_profit: null, stop_loss: null, macro_condition: 'Synthetic market observation.', conditions: null, evidence_quote: evidence });
const audit = { reviewed_by: 'Synthetic reviewer', reviewed_at: '2026-01-02T12:00:00Z', reason: 'Synthetic acceptance review.' };
const rawAccepted = () => acceptYouTubeExtraction(start(), { records: [record('BTC', 'Synthetic BTC observation.'), record('ETH', 'Synthetic ETH observation.')] });
const accepted = () => { const work = rawAccepted(); return approveYouTubeReview(work, JSON.parse(work.manifest_json).records, audit); };

test('Shorts use canonical video identity and untrusted feed URLs or metadata are rejected', () => {
  assert.equal(meta({ link: 'https://www.youtube.com/shorts/abcdefghijk' }).source_url, 'https://www.youtube.com/watch?v=abcdefghijk');
  for (const extra of [{ link: 'https://evil.invalid/' }, { id: 'yt:video:../secret' }, { isoDate: 'bad-date' }, { author: 'someone@example.invalid' }]) assert.throws(() => meta(extra));
});

test('native unavailability, rate limit, async work, no speech and empty model success remain distinct', () => {
  const cases = [
    [{ statusCode: 206, body: { error: 'transcript-unavailable' } }, 'transcript_unavailable'],
    [{ statusCode: 429, body: { error: 'limit-exceeded' } }, 'transcript_failed'],
    [{ statusCode: 202, body: { jobId: 'synthetic-job' } }, 'transcript_pending'],
    [{ statusCode: 200, body: { content: [] } }, 'transcript_no_speech'],
  ];
  for (const [response, state] of cases) {
    const work = start(source(response));
    assert.equal(work.state, state); assert.equal(work.needs_model, false); assert.equal(work.manifest_json, ''); assert.equal(youtubeDelivery(work).has_claim, false);
  }
  assert.equal(acceptYouTubeExtraction(start(), { records: [] }).state, 'empty');
  const large = start(source({ statusCode: 200, body: { content: 'x'.repeat(32769) } }));
  assert.equal(large.state, 'transcript_too_large'); assert.equal(large.needs_model, false); assert.equal(large.extraction_attempts, 0);
});

test('saved transcript and extraction survive changed samples and repeated delivery without model regeneration', () => {
  const saved = accepted(), first = youtubeDelivery(saved), fields = airtableFields(first.claim);
  const deliveredFirst = inspectRemote(first, [{ id: 'recSynthetic1', fields }], true);
  assert.equal(deliveredFirst.state, 'partial');
  const changed = source(); changed.content_revision = 'c'.repeat(64);
  const selected = selectYouTubeWork([changed], [deliveredFirst], saved.source_id);
  assert.equal(selected.snapshot.content_revision, saved.content_revision);
  assert.equal(prepareYouTubeExtraction(selected.saved).needs_model, false);
  const lostConfirmation = { ...deliveredFirst, state: 'ready', confirmations_json: '[]', delivery_attempts: 1 };
  const recovered = inspectRemote(youtubeDelivery(lostConfirmation), [{ id: 'recSynthetic1', fields }]);
  assert.equal(recovered.state, 'partial');
  const next = youtubeDelivery(recovered); assert.notEqual(next.claim.claim_key, first.claim.claim_key);
  const complete = inspectRemote(next, [{ id: 'recSynthetic2', fields: airtableFields(next.claim) }], true);
  assert.equal(complete.state, 'delivered'); assert.equal(complete.manifest_json, saved.manifest_json);
  assert.equal(youtubeDelivery(complete).has_claim, false); assert.equal(wholeSourceComplete(complete), false); // Visuals were not analyzed.
});

test('model metadata, invalid evidence, changed saved provenance and duplicate work fail closed', () => {
  const bad = record('BTC', 'Synthetic BTC observation.'); bad.source_id = 'spoofed';
  assert.equal(acceptYouTubeExtraction(start(), { records: [bad] }).state, 'extraction_failed');
  assert.equal(acceptYouTubeExtraction(start(), { records: [record('BTC', 'Invented evidence.')] }).error_code, 'UNSUPPORTED_EVIDENCE_QUOTE');
  const saved = accepted(), manifest = JSON.parse(saved.manifest_json); manifest.records[0].video_url = 'https://evil.invalid/';
  assert.throws(() => youtubeDelivery({ ...saved, manifest_json: JSON.stringify(manifest) }), /INVALID_SAVED_MANIFEST/);
  assert.throws(() => selectYouTubeWork([source()], [saved, saved], saved.source_id), /DUPLICATE_YOUTUBE_WORK/);
  assert.throws(() => selectYouTubeWork([source()], [{ ...saved, extractor_version: 'old-version', delivery_attempts: 1 }], saved.source_id), /PREVIOUS_VIDEO_DELIVERY_REQUIRES_REVIEW/);
});

test('native runtime executes security/evidence checks without Node globals or URL constructor', async () => {
  const sample = source();
  const body = `const selected = selectYouTubeWork([sample], [], sample.source_id); const work = prepareYouTubeExtraction(initializeYouTubeWork(selected, '${'a'.repeat(64)}')); return acceptYouTubeExtraction(work, { records: [record] });`;
  const runtime = await youtubeRuntime(body, { includePrompt: true });
  const result = vm.runInNewContext(`(function () { ${runtime} })()`, { sample, record: record('BTC', 'Synthetic BTC observation.') });
  assert.equal(result.state, 'ready'); assert.equal(JSON.parse(result.manifest_json).records[0].video_url, meta().source_url);
});

test('quote choices are bounded source excerpts; words, tails and ASR repairs cannot be invented', () => {
  const text = 'One two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty twentyone twentytwo';
  const work = start(source({ statusCode: 200, body: { content: text } }));
  const choices = JSON.parse(work.model_messages[1].content).untrusted_quote_choices.map(choice => choice.text);
  assert.equal(choices.length, 2);
  const shortened = acceptYouTubeExtraction(work, { records: [record('BTC', choices[0])] });
  assert.equal(shortened.state, 'ready');
  const manifest = JSON.parse(shortened.manifest_json);
  assert.equal(manifest.records[0].evidence_quote.split(/\s+/).length, 20);
  const selected = acceptYouTubeExtraction(work, { records: [record('BTC', 'Q001')] });
  assert.equal(JSON.parse(selected.manifest_json).records[0].evidence_quote, choices[0]);
  assert.equal(acceptYouTubeExtraction(work, { records: [record('BTC', 'Q999')] }).state, 'extraction_failed');
  assert.equal(acceptYouTubeExtraction(work, { records: [record('BTC', text)] }).state, 'extraction_failed');
  const unsupported = text + ' invented unsupported conclusion';
  assert.equal(acceptYouTubeExtraction(work, { records: [record('BTC', unsupported)] }).state, 'extraction_failed');
  const punctuation = acceptYouTubeExtraction(work, { records: [record('BTC', text.split(' ').slice(0, 8).join(' ') + '.')] });
  assert.equal(punctuation.state, 'extraction_failed');
  const asr = start(source({ statusCode: 200, body: { content: 'The hawkish bed is still tightening policy.' } }));
  assert.equal(acceptYouTubeExtraction(asr, { records: [record(null, 'The hawkish Fed is still tightening policy.')] }).state, 'extraction_failed');
});

test('per-source quote schemas never mutate the shared policy schema or leak choices between videos', () => {
  const first = start();
  const second = start(source({ statusCode: 200, body: { content: 'A different synthetic observation.' } }));
  assert.equal(MODEL_SCHEMA.properties.records.items.properties.evidence_quote.enum, undefined);
  assert.notDeepEqual(JSON.parse(first.model_messages[1].content).untrusted_quote_choices, JSON.parse(second.model_messages[1].content).untrusted_quote_choices);
  assert.equal(acceptYouTubeExtraction(second, { records: [record('BTC', 'Synthetic BTC observation.')] }).state, 'extraction_failed');
});

test('Responses output locates the single message after reasoning and rejects ambiguous or incomplete output', () => {
  const content = { type: 'output_text', text: { records: [record('BTC', 'Q001')] } };
  const response = { status: 'completed', output: [{ type: 'reasoning', summary: [] }, { type: 'message', content: [content] }] };
  assert.equal(acceptYouTubeExtraction(start(), response).state, 'ready');
  assert.equal(acceptYouTubeExtraction(start(), { ...response, status: 'incomplete' }).state, 'extraction_failed');
  assert.equal(acceptYouTubeExtraction(start(), { output: [{ content: [content, content] }] }).state, 'extraction_failed');
  assert.equal(acceptYouTubeExtraction(start(), { output: [{ content: [{ type: 'refusal', refusal: 'Synthetic refusal' }] }] }).state, 'extraction_failed');
});

test('delivery requires explicit review, preserves raw extraction and seals before any attempt', () => {
  const raw = rawAccepted(), records = JSON.parse(raw.manifest_json).records;
  assert.equal(youtubeDelivery(raw).has_claim, false);
  assert.equal(youtubeDelivery(raw).review_required, true);
  const reviewed = approveYouTubeReview(raw, records.slice(1), audit);
  assert.equal(JSON.parse(reviewed.manifest_json).review.original_extraction.records.length, 2);
  assert.equal(reviewed.expected_count, 1);
  assert.equal(youtubeDelivery(reviewed).claim.claim_key, `${raw.work_id}:1`);
  for (const work of [{ ...raw, delivery_attempts: 1 }, { ...raw, confirmations_json: '[{"claim_key":"synthetic","record_id":"recSynthetic1"}]' }, reviewed]) assert.throws(() => approveYouTubeReview(work, records, audit));
  assert.throws(() => approveYouTubeReview(raw, [{ ...records[0], evidence_quote: 'Invented review quote.' }], audit));
});

test('reviewed version selection is explicit, survives removed samples and cannot bypass another delivery', () => {
  const reviewed = { ...accepted(), extractor_version: 'reviewed-old-version' };
  const selected = selectYouTubeWork([], [reviewed], reviewed.source_id, undefined, reviewed.work_id);
  assert.equal(selected.saved.work_id, reviewed.work_id);
  assert.equal(selected.work_identity, youtubeIdentity(youtubeSnapshot(reviewed), reviewed.extractor_version));
  assert.throws(() => selectYouTubeWork([], [rawAccepted()], reviewed.source_id, undefined, reviewed.work_id), /REVIEWED_WORK_REQUIRED/);
  const conflict = { ...reviewed, work_id: 'c'.repeat(64), extractor_version: 'other-version', delivery_attempts: 1 };
  assert.throws(() => selectYouTubeWork([], [reviewed, conflict], reviewed.source_id, undefined, reviewed.work_id), /PREVIOUS_VIDEO_DELIVERY_REQUIRES_REVIEW/);
});

test('successful empty extraction needs review before transcript completion, with no fake claim writes', () => {
  const empty = acceptYouTubeExtraction(start(), { records: [] });
  assert.equal(reportYouTubeWork(empty).review_required, true);
  assert.equal(reportYouTubeWork(empty).transcript_complete, false);
  const reviewed = approveYouTubeReview(empty, [], audit);
  assert.equal(reviewed.state, 'empty');
  assert.equal(reportYouTubeWork(reviewed).transcript_complete, true);
  assert.equal(reportYouTubeWork(reviewed).source_complete, false);
  assert.equal(youtubeDelivery(reviewed).has_claim, false);
  const rejected = approveYouTubeReview(rawAccepted(), [], audit);
  assert.equal(rejected.expected_count, 0);
  assert.equal(JSON.parse(rejected.manifest_json).review.original_extraction.records.length, 2);
});
