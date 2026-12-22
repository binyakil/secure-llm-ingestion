import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { workerRuntime, buildTelegramExtractionEvaluation, buildTelegramWorker } from './n8n-builders.mjs';

test('portable library pruning retains direct schema and raw-boundary dependencies',async()=>{
  for(const body of ['return MODEL_SCHEMA.properties.records.items.required.length;', 'return validateRawModelOutput(raw);']){
    const runtime=await workerRuntime(body,{includePrompt:false});
    const result=vm.runInNewContext(`(function(){${runtime}})()`,{raw:'{"records":[]}'});
    assert.equal(result,body.includes('MODEL_SCHEMA')?12:'{"records":[]}');
  }
});

test('portable n8n bundle reuses input/output policy and evidence checks without Node globals', async () => {
  const snapshot = { source: 'Telegram', source_id: 'telegram:examplefeed:1', source_author: 'ExampleFeed', source_url: 'https://t.me/ExampleFeed/1',
    source_published_at: '2026-01-01T00:00:00Z', content_revision: 'a'.repeat(64), text: 'Synthetic BTC observation. https://example.invalid/private', photo_urls: '[]', has_unsupported_media: false };
  const body = `const selection = selectWork([$json], []);\nconst work = prepareExtraction(initializeWork(selection, '${'a'.repeat(64)}'));\nconst record = { source:'Telegram', category:'MACRO_CONTEXT', claim_type:'OBSERVATION', time_horizon:'UNSPECIFIED', asset:'BTC', direction:null, entry_price:null, take_profit:null, stop_loss:null, macro_condition:'Synthetic observation.', conditions:null, evidence_quote:'Synthetic BTC observation.' };\nconst accepted = acceptExtraction(work, { records: [record] });\nconst rejected = acceptExtraction(work, { records: [{ ...record, evidence_quote: 'An invented quote.' }] });\nreturn { cleaned: work.model_messages[1].content, status: accepted.state, claim: deliveryOf(accepted).claim, rejected: rejected.error_code };`;
  const result = vm.runInNewContext(`(function () { ${await workerRuntime(body)} })()`, { $json: snapshot });
  assert(!result.cleaned.includes('https://'));
  assert.equal(result.status, 'ready');
  assert.equal(result.claim.video_url, snapshot.source_url);
  assert.equal(result.rejected, 'UNSUPPORTED_EVIDENCE_QUOTE');
});

test('delivery runtime can resume a saved result without embedding the extraction prompt', async () => {
  const snapshot = { source: 'Telegram', source_id: 'telegram:examplefeed:1', source_author: 'ExampleFeed', source_url: 'https://t.me/ExampleFeed/1',
    source_published_at: '2026-01-01T00:00:00Z', content_revision: 'a'.repeat(64), text: 'Synthetic BTC observation.', photo_urls: '[]', has_unsupported_media: false };
  const prepared = vm.runInNewContext(`(function () { ${await workerRuntime(`return prepareExtraction(initializeWork(selectWork([$json], []), '${'a'.repeat(64)}'));`)} })()`, { $json: snapshot });
  const body = `const saved = acceptExtraction(work, { records: [{ source:'Telegram', category:'MACRO_CONTEXT', claim_type:'OBSERVATION', time_horizon:'UNSPECIFIED', asset:'BTC', direction:null, entry_price:null, take_profit:null, stop_loss:null, macro_condition:'Synthetic observation.', conditions:null, evidence_quote:'Synthetic BTC observation.' }] }); return deliveryOf(saved);`;
  const runtime = await workerRuntime(body, { includePrompt: false });
  assert(!runtime.includes('Calibration examples'));
  const resumed = vm.runInNewContext(`(function () { ${runtime} })()`, { work: JSON.parse(JSON.stringify(prepared)) });
  assert.equal(resumed.has_claim, true);
  assert.equal(resumed.claim.source_id, snapshot.source_id);
  assert.equal(resumed.claim.claim_key, `${'a'.repeat(64)}:1`);
});

test('portable Telegram extraction supports adjacent-sentence and explicit-position review reproductions', async () => {
  const runtime = await workerRuntime(`const work = prepareExtraction(initializeWork(selectWork([$json], []), '${'a'.repeat(64)}'));
const quote = JSON.parse(work.model_messages[1].content).untrusted_quote_choices.find(choice => choice.text === $json.text);
if (!quote) throw new Error('MISSING_COMPLETE_QUOTE');
const saved = acceptExtraction(work, { records: [{ source:'Telegram', category:'SIGNAL', claim_type:'POSITION', time_horizon:'UNSPECIFIED',
  asset:'BTC', direction:'LONG', entry_price:null, take_profit:null, stop_loss:null, macro_condition:null,
  conditions:'Reported BTC position.', evidence_quote:quote.id }] });
return { state:saved.state, quote:deliveryOf(saved).claim.evidence_quote, needs_model:prepareExtraction(saved).needs_model };`);
  for (const text of ['BTC is the asset here. I remain spot long since May.', 'I am long BTC.']) {
    const result = vm.runInNewContext(`(function () { ${runtime} })()`, { $json: evaluationSnapshot({ text }) });
    assert.equal(result.state, 'ready');
    assert.equal(result.quote, text);
    assert.equal(result.needs_model, false);
  }
});

test('portable v16 target-stage support holds SELL errors and retains actual sell instructions', async () => {
  const runtime=await workerRuntime(`const prepared=prepareExtraction(initializeWork(selectWork([$json],[]),'${'a'.repeat(64)}'));
const base={source:'Telegram',category:'SIGNAL',claim_type:'RECOMMENDATION',time_horizon:'UNSPECIFIED',asset:'ADA',direction:'SELL',entry_price:null,take_profit:null,stop_loss:null,macro_condition:null,conditions:'Sell ADA now.',evidence_quote:$json.text};
const saved=acceptExtraction(prepared,{records:[base]});return {state:saved.state,claim:deliveryOf(saved).has_claim,retry:prepareExtraction(saved).needs_model};`);
  for(const [text,state,claim] of [['TP2 on ADA now.','deferred',false],['Sell ADA now.','ready',true]]) {
    const result=vm.runInNewContext(`(function () { ${runtime} })()`,{$json:evaluationSnapshot({text})});
    assert.equal(result.state,state);assert.equal(result.claim,claim);assert.equal(result.retry,false);
  }
});

test('portable completion holds empty text until audited review without creating a delivery claim', async () => {
  const runtime = await workerRuntime(`const prepared=prepareExtraction(initializeWork(selectWork([$json],[]),'${'a'.repeat(64)}'));
const empty=acceptExtraction(prepared,{records:[]});
const approved=approveTelegramEmptyReview(empty,{reviewed_by:'Synthetic reviewer',reviewed_at:'2026-01-01T12:00:00Z',reason:'Full greeting checked; no market assertion.'});
return {before:reportWork(empty),after:reportWork(approved),has_claim:deliveryOf(approved).has_claim,needs_model:prepareExtraction(empty).needs_model};`);
  const result=vm.runInNewContext(`(function () { ${runtime} })()`,{$json:evaluationSnapshot({text:'Hello everyone.'})});
  assert.equal(result.before.empty_review_required,true);
  assert.equal(result.before.source_complete,false);
  assert.equal(result.after.source_complete,true);
  assert.equal(result.after.expected_claims,0);
  assert.equal(result.has_claim,false);
  assert.equal(result.needs_model,false);
});

test('portable extraction retains separate context and holds all claims before any delivery', async () => {
  const runtime=await workerRuntime(`const prepared=prepareExtraction(initializeWork(selectWork([$json],[]),'${'a'.repeat(64)}'));
const base={source:'Telegram',category:'SIGNAL',claim_type:'RECOMMENDATION',time_horizon:'UNSPECIFIED',asset:'BTC',direction:'LONG',entry_price:null,take_profit:null,stop_loss:null,macro_condition:null,conditions:'Conditional BTC buy.',evidence_quote:'Buy BTC on a dip.'};
const saved=acceptExtraction(prepared,{records:[base,{...base,claim_type:'CONDITIONAL_FORECAST',direction:null,time_horizon:'1W',conditions:'Otherwise BTC range next week.',evidence_quote:'Otherwise I expect a range next week.',subject_context_quote:'Buy BTC on a dip.'}]});
return {report:reportWork(saved),manifest:JSON.parse(saved.manifest_json),claim:deliveryOf(saved).has_claim,retry:prepareExtraction(saved).needs_model};`);
  const result=vm.runInNewContext(`(function () { ${runtime} })()`,{$json:evaluationSnapshot({text:'Buy BTC on a dip. Otherwise I expect a range next week.'})});
  assert.equal(result.report.status,'deferred');
  assert.equal(result.report.text_review_required,true);
  assert.equal(result.manifest.records.length,1);
  assert.equal(result.manifest.deferred_records[0].subject_context_quote,'Buy BTC on a dip.');
  assert.equal(result.manifest.deferred_records[0].reason,'CONTEXT_BINDING_REVIEW');
  assert.equal(result.claim,false);
  assert.equal(result.retry,false);
});

test('portable extraction rejects literal and encoded shadowed sensitive output before parsing', async () => {
  const runtime=await workerRuntime(`const prepared=prepareExtraction(initializeWork(selectWork([$json],[]),'${'a'.repeat(64)}'));
const saved=acceptExtraction(prepared,{text:raw});return {state:saved.state,error:saved.error_code,manifest:saved.manifest_json,claim:deliveryOf(saved).has_claim};`);
  const marker=['sk','proj','A'.repeat(40)].join('-');
  const escaped='"'+[...marker].map(c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0')).join('')+'"';
  const record={source:'Telegram',category:'MACRO_CONTEXT',claim_type:'OBSERVATION',time_horizon:'UNSPECIFIED',asset:'BTC',direction:null,
    entry_price:null,take_profit:null,stop_loss:null,macro_condition:'BTC rose.',conditions:null,evidence_quote:'BTC rose.',subject_context_quote:null};
  for(const key of ['conditions','subject_context_quote']) for(const value of [JSON.stringify(marker),escaped]) {
    const raw='{"records":['+JSON.stringify(record).replace(`"${key}":null`,`"${key}":${value},"${key}":null`)+']}';
    const result=vm.runInNewContext(`(function () { ${runtime} })()`,{$json:evaluationSnapshot({text:'BTC rose.'}),raw});
    assert.equal(result.state,'extraction_failed');
    assert.equal(result.error,'SENSITIVE_OUTPUT');
    assert.equal(result.manifest,'');
    assert.equal(result.claim,false);
  }
});

test('portable extraction rejects escaped credential-label whitespace in shadowed records', async () => {
  const runtime=await workerRuntime(`const prepared=prepareExtraction(initializeWork(selectWork([$json],[]),'${'a'.repeat(64)}'));
const saved=acceptExtraction(prepared,{text:raw});return {state:saved.state,error:saved.error_code,manifest:saved.manifest_json,claim:deliveryOf(saved).has_claim};`);
  const record={source:'Telegram',category:'MACRO_CONTEXT',claim_type:'OBSERVATION',time_horizon:'UNSPECIFIED',asset:'BTC',direction:null,
    entry_price:null,take_profit:null,stop_loss:null,macro_condition:'BTC rose.',conditions:null,evidence_quote:'BTC rose.',subject_context_quote:null};
  for(const suffix of ['\\u0009','\\u000a','\\u000d','\\t','\\n','\\r']) {
    const raw='{"records":[{"pass\\u0077ord'+suffix+'":"synthetic-value"}],"records":['+JSON.stringify(record)+']}';
    const result=vm.runInNewContext(`(function () { ${runtime} })()`,{$json:evaluationSnapshot({text:'BTC rose.'}),raw});
    assert.equal(result.state,'extraction_failed');
    assert.equal(result.error,'SENSITIVE_OUTPUT');
    assert.equal(result.manifest,'');
    assert.equal(result.claim,false);
  }
});

const evaluationSnapshot = (extra = {}) => ({ source: 'Telegram', source_id: 'telegram:examplefeed:2', source_author: 'ExampleFeed',
  source_url: 'https://t.me/ExampleFeed/2', source_published_at: '2026-01-01T00:00:00Z', content_revision: 'b'.repeat(64),
  text: 'Synthetic observation. https://x.com/ExampleFeed/status/2', photo_urls: '[]', has_unsupported_media: false, ...extra });
const evaluationModel = { type: '@n8n/n8n-nodes-langchain.openAi', typeVersion: 2.3,
  credentials: { openAiApi: { id: 'synthetic-credential', name: 'Synthetic model' }, airtableTokenApi: { id: 'must-not-copy', name: 'Unused' } },
  parameters: { resource: 'text', operation: 'response', modelId: { __rl: true, mode: 'id', value: 'synthetic-model' },
    builtInTools: { webSearch: { searchContextSize: 'medium' } }, options: { store: true, maxTokens: 1000 } } };

test('manual extraction evaluation has bounded inputs and no delivery, persistence or external-tool path', async () => {
  const built = await buildTelegramExtractionEvaluation([{ case_id: 'E01', snapshot: evaluationSnapshot() }], evaluationModel);
  const allowed = new Set(['n8n-nodes-base.manualTrigger', 'n8n-nodes-base.code', 'n8n-nodes-base.splitInBatches',
    'n8n-nodes-base.if', 'n8n-nodes-base.wait', '@n8n/n8n-nodes-langchain.openAi']);
  assert(built.nodes.every(n => allowed.has(n.type)));
  assert.equal(built.nodes.filter(n => n.type.endsWith('Trigger')).length, 1);
  const model = built.nodes.find(n => n.key === 'model').config;
  assert.deepEqual(Object.keys(model.credentials), ['openAiApi']);
  assert.deepEqual(model.parameters.builtInTools, {});
  assert.equal(model.parameters.options.store, false);
  assert.equal(evaluationModel.parameters.options.store, true);
  for (const samples of [[], Array.from({ length: 41 }, (_, i) => ({ case_id: `E${i}`, snapshot: evaluationSnapshot() })),
    [{ case_id: 'E01', snapshot: evaluationSnapshot() }, { case_id: 'E01', snapshot: evaluationSnapshot() }],
    [{ case_id: 'bad id', snapshot: evaluationSnapshot() }]]) {
    await assert.rejects(buildTelegramExtractionEvaluation(samples, evaluationModel), /INVALID_EXTRACTION_EVALUATION/);
  }
  await assert.rejects(buildTelegramExtractionEvaluation([{ case_id: 'E01', snapshot: evaluationSnapshot({ source_url: 'https://example.invalid/spoof' }) }], evaluationModel), /INVALID_SOURCE_SNAPSHOT/);
});

test('evaluation runtime minimizes model input and keeps linked and image-only context deferred', async () => {
  const built = await buildTelegramExtractionEvaluation([{ case_id: 'E01', snapshot: evaluationSnapshot() }], evaluationModel);
  const run = (key, context) => vm.runInNewContext(`(function () { ${built.nodes.find(n => n.key === key).config.parameters.jsCode} })()`, context);
  const sample = run('samples', {})[0].json;
  const prepared = run('prepare', { $input: { first: () => ({ json: sample }) } })[0].json;
  assert.equal(prepared.needs_model, true);
  assert(!prepared.work.model_messages[1].content.includes('https://'));
  assert(!prepared.work.model_messages[1].content.includes(sample.batch.samples[0].snapshot.source_id));
  const accepted = run('accept', { $: () => ({ itemMatching: () => ({ json: prepared }) }), $input: { first: () => ({ json: { records: [] } }) } })[0].json;
  assert.equal(accepted.batch.results[0].work.state, 'empty');
  assert.equal(accepted.batch.results[0].work.linked_state, 'deferred');
  assert.equal(accepted.batch.results[0].work.confirmations_json, '[]');
  assert.deepEqual(JSON.parse(JSON.stringify(accepted.batch.results[0].raw_model_output)), { records: [] });
  const record = { source: 'Telegram', category: 'MACRO_CONTEXT', claim_type: 'OBSERVATION', time_horizon: 'UNSPECIFIED',
    asset: null, direction: null, entry_price: null, take_profit: null, stop_loss: null,
    macro_condition: 'Synthetic observation.', conditions: null, evidence_quote: 'Q001' };
  const resolved = run('accept', { $: () => ({ itemMatching: () => ({ json: prepared }) }), $input: { first: () => ({ json: { records: [record] } }) } })[0].json;
  assert.equal(resolved.batch.results[0].work.state, 'ready');
  assert.equal(resolved.batch.results[0].raw_model_output.records[0].evidence_quote, 'Q001');
  assert.equal(JSON.parse(resolved.batch.results[0].work.manifest_json).records[0].evidence_quote, 'Synthetic observation.');
  const image = { batch: { ...sample.batch, samples: [{ ...sample.batch.samples[0], snapshot: evaluationSnapshot({ text: '', photo_urls: '["https://example.invalid/image"]' }) }] } };
  const skipped = run('prepare', { $input: { first: () => ({ json: image }) } })[0].json;
  assert.equal(skipped.needs_model, false);
  assert.equal(skipped.work.state, 'skipped');
  assert.equal(skipped.work.media_state, 'deferred');
});

test('complete Telegram worker fits the SDK limit and its portable code remains valid', async () => {
  const built = await buildTelegramWorker({ queueId: 'synthetic-queue', workTableId: 'synthetic-work',
    gateTableId: 'synthetic-gate', gateRowId: 1, testBaseId: 'synthetic-base', testTableId: 'synthetic-table',
    openAiCredential: evaluationModel.credentials.openAiApi, airtableCredential: { id: 'synthetic-airtable', name: 'Synthetic destination' },
    modelId: evaluationModel.parameters.modelId, modelOptions: { maxTokens: 10000, reasoning: { reasoningOptions: { effort: 'low', summary: 'none' } }, store: true },
    airtableParameters: { resource: 'record', operation: 'upsert', columns: { value: { 'Claim Key': '={{ $json.claim_key }}' } } } });
  assert(built.code.length < 300000);
  for (const n of built.nodes.filter(n => n.type === 'n8n-nodes-base.code')) assert.doesNotThrow(() => new Function(n.config.parameters.jsCode));
  const prepared = built.nodes.find(n => n.key === 'prepare').config.parameters.jsCode;
  assert(prepared.includes('function evidenceChoices'));
  const replay = built.nodes.find(n => n.key === 'plan').config.parameters.jsCode;
  assert(!replay.includes('function prepareExtraction'));
  assert(!replay.includes('function acceptExtraction'));
  const options = built.nodes.find(n => n.key === 'model').config.parameters.options;
  assert.equal(options.temperature, undefined);
  assert.equal(options.reasoning.reasoningOptions.effort, 'low');
  assert.equal(options.store, false);
  assert.equal(options.textFormat.textOptions.strict, true);
});
