import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { snapshotOf, identityOf, selectWork, initializeWork, prepareExtraction, acceptExtraction,
  deliveryOf, airtableFields, inspectRemote, failWork, wholeSourceComplete, reportWork, validateWorkerControls, approveTelegramEmptyReview } from './telegram-worker.mjs';
import { MODEL_SCHEMA } from '../security/pipeline-policy.mjs';

const snapshot = (extra = {}) => ({ source: 'Telegram', source_id: 'telegram:examplefeed:1', source_author: 'ExampleFeed',
  source_url: 'https://t.me/ExampleFeed/1', source_published_at: '2026-01-01T00:00:00.000Z', content_revision: 'a'.repeat(64),
  text: 'Synthetic BTC observation. Synthetic ETH observation.', photo_urls: '[]', has_unsupported_media: false, ...extra });
const record = (asset, evidence) => ({ source: 'Telegram', category: 'MACRO_CONTEXT', claim_type: 'OBSERVATION',
  time_horizon: 'UNSPECIFIED', asset, direction: null, entry_price: null, take_profit: null, stop_loss: null,
  macro_condition: 'Synthetic market observation.', conditions: null, evidence_quote: evidence });
const output = () => ({ records: [record('BTC', 'Synthetic BTC observation.'), record('ETH', 'Synthetic ETH observation.')] });
function start(s = snapshot(), version) {
  const selection = selectWork([s], [], version);
  const workId = createHash('sha256').update(identityOf(s, version)).digest('hex');
  return prepareExtraction(initializeWork(selection, workId, version));
}
const remote = (work, id = 'recSynthetic1') => ({ id, fields: airtableFields(work.claim) });
const persisted = work => JSON.parse(JSON.stringify(work));

test('new Telegram selectors join adjacent sentences without changing saved v10 selector meaning', () => {
  const text = 'BTC is the asset here. I remain spot long since May.';
  const prepared = start(snapshot({ text }));
  const choices = JSON.parse(prepared.model_messages[1].content).untrusted_quote_choices;
  const together = choices.find(choice => choice.text === text);
  assert(together);
  const position = { ...record('BTC', together.id), category: 'SIGNAL', claim_type: 'POSITION', direction: 'LONG' };
  const accepted = acceptExtraction(prepared, { records: [position] });
  assert.equal(accepted.state, 'ready');
  assert.equal(JSON.parse(accepted.manifest_json).records[0].evidence_quote, text);
  assert.equal(deliveryOf(persisted(accepted)).has_claim, true);

  const previous = start(snapshot({ text }), 'telegram-text-v10');
  assert.deepEqual(JSON.parse(previous.model_messages[1].content).untrusted_quote_choices.map(choice => choice.text),
    ['BTC is the asset here.', 'is the asset here.', 'I remain spot long since May.', 'remain spot long since May.', 'spot long since May.']);
  const oldResult = acceptExtraction(previous, { records: [record('BTC', 'Q001')] });
  assert.equal(oldResult.state, 'ready');
  assert.equal(JSON.parse(oldResult.manifest_json).records[0].evidence_quote, 'BTC is the asset here.');
  assert.equal(deliveryOf(persisted(oldResult)).has_claim, true);
});

test('an exact explicit position quote is retained and can be replayed without a model call', () => {
  for (const direction of ['LONG', 'SHORT']) {
    const text = `I am ${direction.toLowerCase()} BTC.`;
    const prepared = start(snapshot({ text }));
    const position = { ...record('BTC', 'Q001'), category: 'SIGNAL', claim_type: 'POSITION', direction };
    const accepted = acceptExtraction(prepared, { records: [position] });
    assert.equal(accepted.state, 'ready');
    assert.equal(JSON.parse(accepted.manifest_json).deferred_records.length, 0);
    const replay = prepareExtraction(persisted(accepted));
    assert.equal(replay.needs_model, false);
    assert.equal(deliveryOf(replay).claim.evidence_quote, text);
  }
});

test('v16 holds a target label misclassified as SELL without rewriting earlier saved work', () => {
  const s=snapshot({text:'TP2 on ADA now.'});
  const wrong={...record('ADA',s.text),category:'SIGNAL',claim_type:'RECOMMENDATION',direction:'SELL',conditions:'Sell ADA now.'};
  const saved=acceptExtraction(start(s,'telegram-text-v16'),{records:[wrong]});
  assert.equal(saved.state,'deferred');
  assert.equal(JSON.parse(saved.manifest_json).deferred_records[0].reason,'EVIDENCE_SUPPORT_REVIEW');
  assert.equal(deliveryOf(persisted(saved)).has_claim,false);
  assert.equal(prepareExtraction(persisted(saved)).needs_model,false);
  const correct=acceptExtraction(start(s),{records:[{...record('ADA',s.text),macro_condition:'Second target-stage update; no price or sale stated.'}]});
  assert.equal(correct.state,'ready');
  assert.equal(deliveryOf(correct).claim.take_profit,null);
  const legacy=acceptExtraction(start(s,'telegram-text-v15'),{records:[wrong]});
  assert.equal(legacy.state,'ready');
  assert.equal(deliveryOf(prepareExtraction(persisted(legacy))).has_claim,true);
  assert.equal(prepareExtraction(persisted(legacy)).manifest_json,legacy.manifest_json);
  const explicit=acceptExtraction(start(snapshot({text:'Take partial profit on ADA now.'})),{records:[{...wrong,evidence_quote:'Take partial profit on ADA now.'}]});
  assert.equal(explicit.state,'ready');
});

test('bounded quote enums and legacy selectors retain grounding and length checks', () => {
  const text = 'A conditional long idea stays under review while the broad recovery holds and liquidity improves but no asset entry or order execution is specified.';
  const prepared = start(snapshot({ text }));
  const user = JSON.parse(prepared.model_messages[1].content);
  assert(user.untrusted_quote_choices.every(c => c.text.split(/\s+/u).length <= 20));
  assert.deepEqual(prepared.model_schema.properties.records.items.properties.evidence_quote.enum,
    [...user.untrusted_quote_choices.map(c => c.id), null]);
  assert.equal(MODEL_SCHEMA.properties.records.items.properties.evidence_quote.enum, undefined);
  const claim = { ...record(null, 'Q001'), category: 'SIGNAL', claim_type: 'RECOMMENDATION', direction: 'LONG' };
  const accepted = acceptExtraction(prepared, { records: [claim] });
  assert.equal(accepted.state, 'ready');
  assert.equal(JSON.parse(accepted.manifest_json).records[0].evidence_quote, user.untrusted_quote_choices[0].text);
  const copied = acceptExtraction(prepared, { records: [{ ...claim, evidence_quote: user.untrusted_quote_choices[0].text }] });
  assert.equal(copied.manifest_json, accepted.manifest_json);
  const previous = start(snapshot({ text }), 'telegram-text-v12');
  assert.deepEqual(previous.model_schema.properties.records.items.properties.evidence_quote.enum,
    [...JSON.parse(previous.model_messages[1].content).untrusted_quote_choices.map(c => c.id), null]);
  assert.equal(acceptExtraction(prepared, { records: [{ ...claim, evidence_quote: 'Q999' }] }).error_code, 'UNSUPPORTED_EVIDENCE_QUOTE');
  assert.equal(acceptExtraction(prepared, { records: [{ ...claim, evidence_quote: text }] }).error_code, 'EVIDENCE_QUOTE_TOO_LONG');
  const tooManyChoices = start(snapshot({ text: Array.from({ length: 250 }, (_, i) => `word${i}`).join(' ') }));
  assert.equal(tooManyChoices.state, 'extraction_failed');
  assert.equal(tooManyChoices.error_code, 'EVIDENCE_CHOICES_LIMIT');
  assert.equal(tooManyChoices.needs_model, false);
});

test('new work rejects weak support on extraction and replay without retroactively changing legacy retries', () => {
  const prepared = start(snapshot({ text: 'I hold ETH. BTC since July.' }));
  const valid = { ...record('ETH', 'I hold ETH.'), category: 'SIGNAL', claim_type: 'POSITION', direction: 'LONG' };
  const accepted = acceptExtraction(prepared, { records: [valid] });
  assert.equal(accepted.state, 'ready');
  const wrongSubject = acceptExtraction(prepared, { records: [{ ...valid, evidence_quote: 'BTC since July.' }] });
  assert.equal(wrongSubject.error_code, '');
  assert.equal(wrongSubject.state, 'deferred');
  assert.equal(wrongSubject.expected_count, 0);
  assert.equal(JSON.parse(wrongSubject.manifest_json).deferred_records[0].reason, 'EVIDENCE_SUPPORT_REVIEW');
  assert.equal(wholeSourceComplete(wrongSubject), false);
  assert.equal(deliveryOf(wrongSubject).has_claim, false);
  const tampered = persisted(accepted), manifest = JSON.parse(tampered.manifest_json);
  manifest.records[0].evidence_quote = 'BTC since July.';
  tampered.manifest_json = JSON.stringify(manifest);
  assert.throws(() => deliveryOf(tampered), /INVALID_EVIDENCE_SUPPORT/);
  const legacyId = createHash('sha256').update(identityOf(JSON.parse(tampered.snapshot_json), 'telegram-text-v7')).digest('hex');
  manifest.records[0].claim_key = `${legacyId}:1`;
  const legacy = { ...tampered, work_id: legacyId, extractor_version: 'telegram-text-v7', manifest_json: JSON.stringify(manifest) };
  assert.equal(deliveryOf(legacy).has_claim, true);
});

test('legacy mixed evidence-support deferral preserves its previous partial-delivery contract', () => {
  const prepared = start(snapshot({ text: 'I hold ETH. BTC since July.' }), 'telegram-text-v12');
  const position = { ...record('ETH', 'I hold ETH.'), category: 'SIGNAL', claim_type: 'POSITION', direction: 'LONG' };
  const saved = acceptExtraction(prepared, { records: [position, { ...position, evidence_quote: 'BTC since July.' }] });
  const manifest = JSON.parse(saved.manifest_json);
  assert.equal(saved.state, 'ready');
  assert.equal(saved.expected_count, 1);
  assert.equal(manifest.records[0].claim_key, `${saved.work_id}:1`);
  assert.equal(manifest.deferred_records[0].record.evidence_quote, 'BTC since July.');
  assert.equal(manifest.deferred_records[0].reason, 'EVIDENCE_SUPPORT_REVIEW');
  const work = deliveryOf(saved);
  const delivered = inspectRemote(work, [remote(work)]);
  assert.equal(delivered.state, 'delivered');
  assert.equal(wholeSourceComplete(delivered), false);
  assert.equal(prepareExtraction(delivered).needs_model, false);
});

test('a partial delivery survives restart and lost confirmation without regenerating extraction', () => {
  const saved = persisted(acceptExtraction(start(), output()));
  const first = deliveryOf(saved);
  const written = remote(first);
  const lostResponse = failWork(first, 'delivery', 'DELIVERY_NOT_CONFIRMED');
  const retry = prepareExtraction(persisted(lostResponse));
  assert.equal(retry.needs_model, false);
  const reconciled = inspectRemote(deliveryOf(retry), [written]);
  assert.equal(reconciled.state, 'partial');
  const second = deliveryOf(persisted(reconciled));
  assert.notEqual(first.claim.claim_key, second.claim.claim_key);
  const complete = inspectRemote(second, [remote(second, 'recSynthetic2')]);
  assert.equal(complete.state, 'delivered');
  assert.equal(wholeSourceComplete(complete), true);
  assert.equal(reportWork(complete).confirmed_claims, 2);
  assert.equal(selectWork([snapshot()], [complete]).has_work, false);
  assert.equal(saved.manifest_json, complete.manifest_json);
});

test('a failed result save cannot be bypassed with a remote write plan', () => {
  const extracting = start();
  assert.equal(deliveryOf(extracting).has_claim, false);
  assert.equal(wholeSourceComplete(extracting), false);
});

test('empty success, extraction failure, skipped image-only input and caption media deferral differ', () => {
  const empty = acceptExtraction(start(), { records: [] });
  assert.equal(empty.state, 'empty');
  assert.equal(wholeSourceComplete(empty), false);
  assert.equal(reportWork(empty).empty_review_required, true);
  const failed = acceptExtraction(start(), { records: 'invalid' });
  assert.equal(failed.state, 'extraction_failed');
  assert.equal(wholeSourceComplete(failed), false);
  const image = start(snapshot({ text: '', photo_urls: '["https://example.invalid/synthetic.jpg"]' }));
  assert.equal(image.state, 'skipped');
  assert.equal(image.needs_model, false);
  assert.equal(image.media_state, 'deferred');
  assert.equal(wholeSourceComplete(image), false);
  const caption = acceptExtraction(start(snapshot({ photo_urls: '["https://example.invalid/synthetic.jpg"]' })), { records: [] });
  assert.equal(caption.state, 'empty');
  assert.equal(wholeSourceComplete(caption), false);
});

test('new empty results require explicit audited review without model retries or fake claims', () => {
  const audit = { reviewed_by: 'Synthetic reviewer', reviewed_at: '2026-01-01T12:00:00Z', reason: 'Entire synthetic greeting checked; no market assertion.' };
  const empty = persisted(acceptExtraction(start(snapshot({ text: 'Hello everyone.' })), { records: [] }));
  assert.equal(prepareExtraction(empty).needs_model, false);
  assert.equal(selectWork([snapshot()], [empty]).has_work, false);
  assert.equal(deliveryOf(empty).has_claim, false);
  const reviewed = approveTelegramEmptyReview(empty, audit);
  assert.equal(wholeSourceComplete(reviewed), true);
  assert.equal(reportWork(reviewed).empty_review_required, false);
  assert.equal(reviewed.state, 'empty');
  assert.equal(reviewed.expected_count, 0);
  assert.equal(reviewed.confirmations_json, '[]');
  assert.deepEqual(JSON.parse(reviewed.manifest_json).records, []);
  assert.throws(() => approveTelegramEmptyReview(reviewed, audit), /INVALID_EMPTY_REVIEW/);
  assert.throws(() => approveTelegramEmptyReview(empty, { ...audit, reason: '' }), /INVALID_EMPTY_REVIEW/);
  assert.throws(() => approveTelegramEmptyReview({ ...empty, delivery_attempts: 1 }, audit), /INVALID_EMPTY_REVIEW/);
  assert.throws(() => approveTelegramEmptyReview({ ...empty, confirmations_json: '{}' }, audit), /INVALID_EMPTY_REVIEW/);
  const caption = acceptExtraction(start(snapshot({ text: 'Hello everyone.', photo_urls: '["https://example.invalid/image"]' })), { records: [] });
  assert.equal(wholeSourceComplete(approveTelegramEmptyReview(caption, audit)), false);
  const legacy = acceptExtraction(start(snapshot({ text: 'Hello everyone.' }), 'telegram-text-v11'), { records: [] });
  assert.equal(wholeSourceComplete(legacy), true);
  assert.equal(reportWork(legacy).empty_review_required, false);
  assert.throws(() => approveTelegramEmptyReview(legacy, audit), /INVALID_EMPTY_REVIEW/);
});

test('a missed terse event stays visibly empty and uncompleted until source review', () => {
  const missed = acceptExtraction(start(snapshot({ text: 'Policy rates increased.' })), { records: [] });
  assert.equal(missed.state, 'empty');
  assert.equal(wholeSourceComplete(missed), false);
  assert.equal(reportWork(missed).empty_review_required, true);
  assert.equal(prepareExtraction(missed).needs_model, false);
  const observation = { ...record(null, 'Q001'), macro_condition: 'Reported policy rate increase; institution, date and magnitude unspecified.' };
  const captured = acceptExtraction(start(snapshot({ text: 'Policy rates increased.' })), { records: [observation] });
  assert.equal(captured.state, 'ready');
  assert.equal(JSON.parse(captured.manifest_json).records[0].asset, null);
});

test('links are minimized before the model and unresolved X content remains deferred', () => {
  const input = start(snapshot({ text: 'Synthetic BTC observation. https://x.com/example/status/1' }));
  assert(!input.model_messages[1].content.includes('https://'));
  assert.equal(input.linked_state, 'deferred');
  assert.equal(wholeSourceComplete(acceptExtraction(input, { records: [] })), false);
});

test('source metadata spoofing and unverifiable quotes cannot enter a saved result', () => {
  assert.throws(() => snapshotOf(snapshot({ source_url: 'http://127.0.0.1/' })), /INVALID_SOURCE_SNAPSHOT/);
  const spoof = output(); spoof.records[0].source_id = 'spoof';
  assert.equal(acceptExtraction(start(), spoof).state, 'extraction_failed');
  const invented = output(); invented.records[1].evidence_quote = 'Unsupported synthetic forecast.';
  const rejected = acceptExtraction(start(), invented);
  assert.equal(rejected.manifest_json, '');
  assert.equal(rejected.error_code, 'UNSUPPORTED_EVIDENCE_QUOTE');
});

test('saved results reject changed provenance, keys, extra fields and evidence on replay', () => {
  for (const mutate of [
    record => { record.source_id = 'telegram:examplefeed:2'; },
    record => { record.claim_key = 'changed'; },
    record => { record.extra = true; },
    record => { record.evidence_quote = 'Unsupported synthetic claim.'; },
  ]) {
    const saved = acceptExtraction(start(), output());
    const body = JSON.parse(saved.manifest_json); mutate(body.records[0]);
    saved.manifest_json = JSON.stringify(body);
    assert.throws(() => deliveryOf(saved));
  }
});

test('destination duplicates, conflicts and unconfirmed writes never complete a claim', () => {
  const work = deliveryOf(acceptExtraction(start(), output()));
  assert.equal(inspectRemote(work, [remote(work), remote(work, 'recDuplicate')]).error_code, 'DUPLICATE_DESTINATION_KEY');
  const conflict = remote(work); conflict.fields.Entry = 123;
  assert.equal(inspectRemote(work, [conflict]).error_code, 'DESTINATION_CONFLICT');
  assert.equal(inspectRemote(work, [], true).error_code, 'DELIVERY_NOT_CONFIRMED');
  assert.equal(inspectRemote(work, []).needs_write, true);
  assert.equal(inspectRemote(work, [{ error: 'Synthetic read failure' }]).needs_write, false);
});

test('Airtable omitted null/false fields are accepted, true trading flags are rejected', () => {
  const work = deliveryOf(acceptExtraction(start(), output()));
  const row = remote(work);
  for (const key of Object.keys(row.fields)) if (row.fields[key] === null || row.fields[key] === false) delete row.fields[key];
  assert.equal(inspectRemote(work, [row]).state, 'partial');
  row.fields['Order aktiv (1% Risk)?'] = true;
  assert.equal(inspectRemote(work, [row]).error_code, 'DESTINATION_CONFLICT');
});

test('retries use the persisted snapshot; a new revision is distinct and duplicate work is rejected', () => {
  const saved = acceptExtraction(start(), output());
  const edited = snapshot({ text: 'A changed synthetic post.', content_revision: 'b'.repeat(64) });
  const selected = selectWork([edited], [saved]);
  assert.equal(selected.snapshot.text, snapshot().text);
  const done = { ...saved, state: 'delivered' };
  assert.equal(selectWork([edited], [done]).snapshot.content_revision, 'b'.repeat(64));
  assert.throws(() => selectWork([], [saved, saved]), /DUPLICATE_WORK/);
});

test('bounded extraction retries still allow delivery of a result saved on the last attempt', () => {
  const work = start();
  const exhausted = { ...work, extraction_attempts: 3, state: 'extraction_failed' };
  assert.equal(selectWork([snapshot()], [exhausted]).has_work, false);
  const saved = acceptExtraction({ ...work, extraction_attempts: 3 }, output());
  assert.equal(selectWork([], [saved]).has_work, true);
  assert.equal(failWork(work, 'delivery', 'raw sensitive provider error').error_code, 'DELIVERY_FAILED');
});

test('unspecified pattern candidates are retained as deferred context, not empty success or delivered claims', () => {
  const s = snapshot({ text: 'Useful data. Expecting the same pattern to repeat unless the statement changes.', photo_urls: '["https://example.invalid/synthetic.jpg"]' });
  const candidate = record(null, 'Expecting the same pattern to repeat unless the statement changes.');
  candidate.claim_type = 'CONDITIONAL_FORECAST'; candidate.category = 'MACRO_RULE'; candidate.macro_condition = 'Pattern expected to repeat unless the statement changes.';
  const saved = acceptExtraction(start(s), { records: [candidate] });
  assert.equal(saved.state, 'deferred');
  assert.equal(saved.expected_count, 0);
  assert.equal(JSON.parse(saved.manifest_json).deferred_records[0].reason, 'UNRESOLVED_REFERENCE');
  assert.equal(deliveryOf(saved).has_claim, false);
  assert.equal(wholeSourceComplete(saved), false);
  assert.equal(reportWork(saved).deferred_references, 1);
});

test('concrete caption claims remain usable while a separate unresolved claim keeps the source pending', () => {
  const text = 'Synthetic BTC observation. Expecting the same pattern to repeat.';
  const unresolved = { ...record(null, 'Expecting the same pattern to repeat.'), macro_condition: 'The same pattern may repeat.' };
  const saved = acceptExtraction(start(snapshot({ text }), 'telegram-text-v12'), { records: [unresolved, record('BTC', 'Synthetic BTC observation.')] });
  assert.equal(saved.expected_count, 1);
  const work = deliveryOf(saved);
  assert.equal(work.claim.claim_key, `${saved.work_id}:1`);
  const delivered = inspectRemote(work, [remote(work)]);
  assert.equal(delivered.state, 'delivered');
  assert.equal(wholeSourceComplete(delivered), false);
});

test('assetless observations and concrete generic recommendations are not discarded merely for lacking a ticker', () => {
  const text = 'Jobless claims increased. A 25% pullback offers good risk reward.';
  const observed = { ...record(null, 'Jobless claims increased.'), macro_condition: 'Jobless claims increased.' };
  const advice = { ...record(null, 'A 25% pullback offers good risk reward.'), category: 'MACRO_RULE', claim_type: 'RECOMMENDATION', conditions: 'A 25% pullback offers good risk reward.' };
  assert.equal(acceptExtraction(start(snapshot({ text })), { records: [observed, advice] }).expected_count, 2);
});

test('new extractor versions hold old source revisions and evaluation candidates instead of automatically duplicating them', () => {
  const saved = acceptExtraction(start(), output());
  const older = { ...saved, extractor_version: 'previous-synthetic-version' };
  assert.equal(selectWork([snapshot()], [older]).has_work, false);
  assert.equal(selectWork([snapshot()], [older, saved]).has_work, false);
  assert.equal(selectWork([snapshot()], [older], undefined, { reextract: true, extractOnly: true }).has_work, true);
  assert.throws(() => selectWork([snapshot()], [older], undefined, { reextract: true }), /REEXTRACTION_REQUIRES_SCOPED_EVALUATION/);
});

test('re-extraction requires an explicit source and extract-only controls', () => {
  for (const input of [
    { source_id: '', extract_only: true, reextract_for_evaluation: true },
    { source_id: snapshot().source_id, extract_only: false, reextract_for_evaluation: true },
    { source_id: snapshot().source_id, extract_only: 'false', reextract_for_evaluation: false },
  ]) assert.throws(() => validateWorkerControls(input));
  assert.equal(validateWorkerControls({ source_id: snapshot().source_id, extract_only: true, reextract_for_evaluation: true }).reextract_for_evaluation, true);
});
