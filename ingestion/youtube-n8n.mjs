import { graph, node, table, condition, workerRuntime } from './n8n-builders.mjs';
import * as youtube from './youtube-worker.mjs';
import { acquireParameters, releaseParameters, gateRuntime } from './worker-gate.cjs';

export async function youtubeRuntime(body, { includePrompt = false } = {}) {
  return workerRuntime(body, { includePrompt, extraModule: youtube });
}

export async function buildYouTubeSamples(config) {
  const nodes = [
    node('start', 'Collect three transcript samples', 'n8n-nodes-base.manualTrigger', 1, {}),
    node('feed', 'Read configured YouTube feed', 'n8n-nodes-base.rssFeedRead', 1.2, { url: config.feedUrl, options: {} }, {}, { id: 'yt:video:abcdefghijk' }),
    node('select', 'Select acceptance videos', 'n8n-nodes-base.code', 2, { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: await youtubeRuntime(`const requested = ${JSON.stringify(config.videoIds)}; const rows = $input.all().map(i => i.json); return requested.map(id => { const matches = rows.filter(r => r.id === 'yt:video:' + id); if (matches.length !== 1) throw new Error('ACCEPTANCE_VIDEO_NOT_IN_FEED'); return { json: videoMetadata(matches[0]) }; });`) }, {}, { source_id: 'yt:video:abcdefghijk', source_url: 'https://www.youtube.com/watch?v=abcdefghijk' }),
    node('transcript', 'Fetch native transcript only', 'n8n-nodes-base.httpRequest', 4.5, { method: 'GET', url: 'https://api.supadata.ai/v1/transcript', authentication: 'genericCredentialType', genericAuthType: 'httpHeaderAuth', sendQuery: true,
      queryParameters: { parameters: [{ name: 'url', value: '={{ $json.source_url }}' }, { name: 'text', value: 'true' }, { name: 'lang', value: 'en' }, { name: 'mode', value: 'native' }] },
      options: { timeout: 20000, batching: { batch: { batchSize: 1, batchInterval: 1500 } }, response: { response: { fullResponse: true, neverError: true, responseFormat: 'json' } } } }, { credentials: { httpHeaderAuth: config.transcriptCredential }, onError: 'continueRegularOutput' }, { statusCode: 200, body: { content: 'Synthetic observation.', lang: 'en' } }),
    node('normalize', 'Normalize transcript outcomes', 'n8n-nodes-base.code', 2, { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: await youtubeRuntime("return $input.all().map((item, index) => ({ json: normalizeTranscript($('Select acceptance videos').itemMatching(index).json, item.json), pairedItem: { item: index } }));") }, {}, { source_id: 'yt:video:abcdefghijk', transcript_state: 'available', text: 'Synthetic observation.' }),
    node('hash', 'Fingerprint transcript snapshot', 'n8n-nodes-base.crypto', 2, { action: 'hash', type: 'SHA256', binaryData: false, value: '={{ JSON.stringify([$json.source_id, $json.transcript_state, $json.text]) }}', dataPropertyName: 'content_revision', encoding: 'hex' }, {}, { source_id: 'yt:video:abcdefghijk', content_revision: 'a'.repeat(64), transcript_state: 'available', error_code: '' }),
    node('snapshot', 'Save complete source snapshot', 'n8n-nodes-base.set', 3.5, { mode: 'manual', includeOtherFields: false, assignments: { assignments: [
      { id: 'source', name: 'source_id', type: 'string', value: '={{ $json.source_id }}' }, { id: 'snapshot', name: 'snapshot_json', type: 'string', value: '={{ JSON.stringify($json) }}' },
      { id: 'revision', name: 'content_revision', type: 'string', value: '={{ $json.content_revision }}' }, { id: 'state', name: 'transcript_state', type: 'string', value: '={{ $json.transcript_state }}' },
      { id: 'error', name: 'error_code', type: 'string', value: '={{ $json.error_code }}' }, { id: 'time', name: 'collected_at', type: 'string', value: '={{ $now.toISO() }}' },
    ] } }, {}, { source_id: 'yt:video:abcdefghijk', snapshot_json: '{}', content_revision: 'a'.repeat(64), transcript_state: 'available', error_code: '', collected_at: '2026-01-01T00:00:00Z' }),
    node('persist', 'Persist transcript sample', 'n8n-nodes-base.dataTable', 1.1, { resource: 'row', operation: 'upsert', dataTableId: table(config.samplesTableId, 'YouTube Transcript Samples'), matchType: 'allConditions', filters: { conditions: [{ keyName: 'source_id', condition: 'eq', keyValue: '={{ $json.source_id }}' }] },
      columns: { mappingMode: 'defineBelow', value: Object.fromEntries(['source_id', 'snapshot_json', 'content_revision', 'transcript_state', 'error_code', 'collected_at'].map(field => [field, `={{ $json.${field} }}`])) }, options: {} }, {}, { source_id: 'yt:video:abcdefghijk', transcript_state: 'available' }),
    node('report', 'Report sample outcomes', 'n8n-nodes-base.code', 2, { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: "const rows = $input.all().map(i => i.json); return [{ json: { samples: rows.length, available: rows.filter(r => r.transcript_state === 'available').length, deferred: rows.filter(r => r.transcript_state !== 'available').length, model_calls: 0, airtable_writes: 0 } }];" }, {}, { samples: 3, available: 3, deferred: 0, model_calls: 0, airtable_writes: 0 }),
  ];
  return { nodes, code: graph('YouTube transcript acceptance samples', nodes, '.add(start).to(feed).to(select).to(transcript).to(normalize).to(hash).to(snapshot).to(persist).to(report)', [
    { name: 'Select source videos', keys: ['feed', 'select'], description: 'Three explicit videos from the configured channel; canonical source metadata.' },
    { name: 'Persist native transcripts', keys: ['transcript', 'normalize', 'hash', 'snapshot', 'persist', 'report'], description: 'Native captions only. Missing, pending and failed transcripts remain distinct; no model or Airtable writes.' },
  ], { executionOrder: 'v1', availableInMCP: true, executionTimeout: 90 }) };
}

export async function buildYouTubeWorker(config) {
  if (!config.gateTableId || !Number.isSafeInteger(config.gateRowId) || config.gateRowId < 1 || !config.openAiCredential?.id || !config.airtableCredential?.id) throw new Error('CONFIGURED_YOUTUBE_RESOURCES_REQUIRED');
  const sample = { work_id: 'a'.repeat(64), source_id: 'yt:video:abcdefghijk', content_revision: 'b'.repeat(64), extractor_version: youtube.YOUTUBE_EXTRACTOR_VERSION,
    snapshot_json: '{}', manifest_json: '', confirmations_json: '[]', state: 'extracting', expected_count: 0, extraction_attempts: 0, delivery_attempts: 0,
    media_state: 'deferred', linked_state: 'none', error_code: '', provider_json: '' };
  const controls = { source_id: config.sourceId, extract_only: config.extractOnly ?? true, reviewed_work_id: config.reviewedWorkId ?? '' };
  const columns = Object.fromEntries(Object.keys(sample).map(field => [field, `={{ $json.${field} }}`])); columns.last_attempt_at = '={{ $now.toISO() }}';
  columns.provider_json = '={{ $json.provider_json ?? "" }}';
  const persist = (key, name) => node(key, name, 'n8n-nodes-base.dataTable', 1.1, { resource: 'row', operation: 'upsert', dataTableId: table(config.workTableId, 'YouTube Extraction Work'), matchType: 'allConditions', filters: { conditions: [{ keyName: 'work_id', condition: 'eq', keyValue: '={{ $json.work_id }}' }] }, columns: { mappingMode: 'defineBelow', value: columns }, options: {} }, {}, sample);
  const code = async (key, name, body, output = sample) => node(key, name, 'n8n-nodes-base.code', 2, { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: await youtubeRuntime(body, { includePrompt: key === 'prepare' }) }, {}, output);
  const airtableBase = { __rl: true, mode: 'id', value: config.testBaseId }, airtableTable = { __rl: true, mode: 'id', value: config.testTableId };
  const lookup = (key, name) => node(key, name, 'n8n-nodes-base.airtable', 2.2, { resource: 'record', operation: 'search', base: airtableBase, table: airtableTable,
    filterByFormula: '={{ "{Claim Key}=\\\"" + $("Plan saved delivery").first().json.claim.claim_key + "\\\"" }}', returnAll: false, limit: 3, options: {} },
    { credentials: { airtableTokenApi: config.airtableCredential }, alwaysOutputData: true, onError: 'continueRegularOutput' }, { id: 'recSynthetic1' });
  const upsertParams = structuredClone(config.airtableParameters); upsertParams.base = airtableBase; upsertParams.table = airtableTable;
  for (const field of Object.keys(upsertParams.columns.value)) if (typeof upsertParams.columns.value[field] === 'string') upsertParams.columns.value[field] = upsertParams.columns.value[field].replaceAll('$json.', '$json.claim.');
  const acquire = acquireParameters(config.gateTableId, config.gateRowId), release = releaseParameters(config.gateTableId, config.gateRowId);
  acquire.dataTableId.cachedResultName = 'YouTube Manual Worker Gate'; release.dataTableId.cachedResultName = 'YouTube Manual Worker Gate';
  const gateSample = { id: config.gateRowId, owner: 'synthetic-owner', enabled: true, run_until: '2099-01-01T00:00:00Z' };
  const nodes = [
    node('start', 'Run one YouTube work item', 'n8n-nodes-base.manualTrigger', 1, {}),
    node('controls', 'YouTube worker controls', 'n8n-nodes-base.set', 3.5, { mode: 'manual', includeOtherFields: false, assignments: { assignments: [
      { id: 'source', name: 'source_id', type: 'string', value: controls.source_id }, { id: 'mode', name: 'extract_only', type: 'boolean', value: controls.extract_only },
      { id: 'review', name: 'reviewed_work_id', type: 'string', value: controls.reviewed_work_id },
    ] } }, {}, controls),
    node('checkControls', 'Validate explicit video controls', 'n8n-nodes-base.code', 2, { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: "const c = $input.first().json; if (!/^yt:video:[A-Za-z0-9_-]{11}$/.test(c.source_id) || typeof c.extract_only !== 'boolean' || typeof c.reviewed_work_id !== 'string' || (c.reviewed_work_id && !/^[a-f0-9]{64}$/.test(c.reviewed_work_id))) throw new Error('EXPLICIT_VIDEO_CONTROLS_REQUIRED'); return [{ json: c }];" }, {}, controls),
    node('acquire', 'Conditionally acquire YouTube gate', 'n8n-nodes-base.dataTable', 1.1, acquire, { alwaysOutputData: true, onError: 'continueRegularOutput' }, gateSample),
    node('gateCheck', 'Check owner and test deadline', 'n8n-nodes-base.code', 2, { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: gateRuntime(`return [{ json: inspectGate($input.all().map(i => i.json), String($execution.id), ${config.gateRowId}) }];`) }, {}, { owns_lock: true, run_allowed: true, status: 'gate_acquired' }),
    node('owns', 'Owns YouTube gate', 'n8n-nodes-base.if', 2.3, condition('owns_lock')),
    node('enabled', 'Within manual test window', 'n8n-nodes-base.if', 2.3, condition('run_allowed')),
    node('busy', 'Stop competing YouTube worker', 'n8n-nodes-base.set', 3.5, { mode: 'manual', includeOtherFields: false, assignments: { assignments: [
      { id: 'status', name: 'status', type: 'string', value: 'worker_busy' }, { id: 'model', name: 'model_calls', type: 'number', value: 0 }, { id: 'writes', name: 'destination_writes', type: 'number', value: 0 },
    ] } }, {}, { status: 'worker_busy' }),
    node('saved', 'Read saved YouTube work', 'n8n-nodes-base.dataTable', 1.1, { resource: 'row', operation: 'get', dataTableId: table(config.workTableId, 'YouTube Extraction Work'), returnAll: true }, { alwaysOutputData: true }, sample),
    node('samples', 'Read saved transcript samples', 'n8n-nodes-base.dataTable', 1.1, { resource: 'row', operation: 'get', dataTableId: table(config.samplesTableId, 'YouTube Transcript Samples'), returnAll: true }, { alwaysOutputData: true, executeOnce: true }, { source_id: controls.source_id }),
    await code('select', 'Select explicit saved video', "const c = $('YouTube worker controls').first().json; const saved = $('Read saved YouTube work').all().map(i => i.json); return [{ json: providerBoundary.blockOf(saved) ?? { has_work:true, ...selectYouTubeWork($input.all().map(i => i.json), saved, c.source_id, YOUTUBE_EXTRACTOR_VERSION, c.reviewed_work_id) } }];", { has_work:true, work_identity: 'synthetic-identity' }),
    node('hasWork', 'YouTube provider permits processing', 'n8n-nodes-base.if', 2.3, condition('has_work')),
    node('hash', 'Hash YouTube work identity', 'n8n-nodes-base.crypto', 2, { action: 'hash', type: 'SHA256', binaryData: false, value: '={{ $json.work_identity }}', dataPropertyName: 'work_id', encoding: 'hex' }, {}, { ...sample, snapshot: {}, saved: null }),
    await code('initialize', 'Initialize saved video work', 'return [{ json: initializeYouTubeWork($input.first().json, $input.first().json.work_id) }];'),
    await code('prepare', 'Prepare YouTube extraction', 'return [{ json: prepareYouTubeExtraction($input.first().json) }];', { ...sample, needs_model: true, model_messages: [{ role: 'system', content: 'Synthetic instruction' }, { role: 'user', content: 'Synthetic text' }], model_schema: {} }),
    persist('saveAttempt', 'Persist YouTube extraction attempt'),
    node('needsModel', 'Needs YouTube model extraction', 'n8n-nodes-base.if', 2.3, { ...condition('needs_model'), conditions: { ...condition('needs_model').conditions, conditions: [{ leftValue: '={{ $("Prepare YouTube extraction").first().json.needs_model === true }}', rightValue: true, operator: { type: 'boolean', operation: 'equals' } }] } }),
    node('model', 'Extract transcript claims', '@n8n/n8n-nodes-langchain.openAi', 2.3, { resource: 'text', operation: 'response', simplify:false, modelId: structuredClone(config.modelId), responses: { values: [
      { type: 'text', role: 'system', content: '={{ $("Prepare YouTube extraction").first().json.model_messages[0].content }}' },
      { type: 'text', role: 'user', content: '={{ $("Prepare YouTube extraction").first().json.model_messages[1].content }}', },
    ] }, builtInTools: {}, options: { maxTokens: 16000, ...(config.reasoningEffort ? { reasoning: { reasoningOptions: { effort: config.reasoningEffort, summary: 'none' } } } : { temperature: 0 }), store: false, textFormat: { textOptions: { type: 'json_schema', verbosity: 'high', name: 'market_claims', strict: true, schema: '={{ JSON.stringify($("Prepare YouTube extraction").first().json.model_schema) }}' } } } },
    { credentials: { openAiApi: config.openAiCredential }, onError: 'continueRegularOutput' }, { output: [{ content: [{ text: { records: [] } }] }] }),
    await code('accept', 'Validate transcript claims', 'return [{ json: acceptYouTubeExtraction($("Prepare YouTube extraction").first().json, $input.first().json) }];'),
    persist('saveResults', 'Persist validated YouTube results'),
    await code('plan', 'Plan saved delivery', "const work = $input.first().json; return [{ json: $('YouTube worker controls').first().json.extract_only ? { ...work, has_claim: false } : youtubeDelivery(work) }];", { ...sample, has_claim: true, claim: { claim_key: `${'a'.repeat(64)}:1` } }),
    node('hasClaim', 'Has saved YouTube claim', 'n8n-nodes-base.if', 2.3, condition('has_claim')),
    persist('saveDeliveryAttempt', 'Persist YouTube delivery attempt'),
    lookup('lookup', 'Find saved YouTube claim key'),
    await code('inspect', 'Reconcile YouTube destination', 'return [{ json: inspectRemote($("Plan saved delivery").first().json, $input.all().map(i => i.json)) }];', { ...sample, needs_write: true, claim: {} }),
    node('needsWrite', 'Needs YouTube destination write', 'n8n-nodes-base.if', 2.3, condition('needs_write')),
    node('upsert', 'Upsert saved YouTube claim', 'n8n-nodes-base.airtable', 2.2, upsertParams, { credentials: { airtableTokenApi: config.airtableCredential }, onError: 'continueRegularOutput' }, { id: 'recSynthetic1' }),
    lookup('readback', 'Read back saved YouTube claim'),
    await code('confirm', 'Confirm saved YouTube record', 'return [{ json: inspectRemote($("Plan saved delivery").first().json, $input.all().map(i => i.json), true) }];'),
    persist('saveDelivery', 'Persist YouTube delivery progress'),
    await code('report', 'Report YouTube text outcome', 'return [{ json: reportYouTubeWork($input.first().json) }];', { status: 'ready', expected_claims: 1, confirmed_claims: 0, media: 'deferred', source_complete: false, transcript_complete: false, reviewed: false, review_required: true, scope: 'transcript_only' }),
    node('capture', 'Capture YouTube outcome', 'n8n-nodes-base.code', 2, { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: 'return [{ json: $input.first().json }];' }, {}, { status: 'ready' }),
    node('release', 'Release only this YouTube owner', 'n8n-nodes-base.dataTable', 1.1, release, { alwaysOutputData: true }, { ...gateSample, owner: '' }),
    node('released', 'Confirm YouTube release and report', 'n8n-nodes-base.code', 2, { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: gateRuntime(`releaseConfirmed($input.all().map(i => i.json), ${config.gateRowId}); return [{ json: $('Capture YouTube outcome').first().json }];`) }, {}, { status: 'ready' }),
  ];
  const chain = '.add(start).to(controls).to(checkControls).to(acquire).to(gateCheck).to(owns.onTrue(enabled.onTrue(saved).onFalse(capture)).onFalse(busy))' +
    '.add(saved).to(samples).to(select).to(hasWork.onTrue(hash.to(initialize).to(prepare).to(saveAttempt).to(needsModel.onTrue(model.to(accept).to(saveResults).to(plan)).onFalse(plan))).onFalse(capture))' +
    '.add(plan).to(hasClaim.onTrue(saveDeliveryAttempt.to(lookup).to(inspect).to(needsWrite.onTrue(upsert.to(readback).to(confirm).to(saveDelivery)).onFalse(saveDelivery))).onFalse(report))' +
    '.add(saveDelivery).to(report).to(capture).to(release).to(released)';
  const codeText = graph('YouTube persisted transcript worker - manual', nodes, chain, [
    { name: 'Own isolated manual worker', keys: ['controls', 'checkControls', 'acquire', 'gateCheck', 'owns', 'enabled', 'busy'], description: 'One explicit video and a separate owner gate. No schedule or Telegram state changes.' },
    { name: 'Resume saved transcript', keys: ['saved', 'samples', 'select', 'hasWork', 'hash', 'initialize'], description: 'Check the persistent provider circuit before resuming the saved transcript.' },
    { name: 'Persist validated extraction', keys: ['prepare', 'saveAttempt', 'needsModel', 'model', 'accept', 'saveResults', 'plan'], description: 'Missing captions differ from empty results. Save validated claims before any delivery attempt.' },
    { name: 'Deliver and confirm one claim', keys: ['hasClaim', 'saveDeliveryAttempt', 'lookup', 'inspect', 'needsWrite', 'upsert', 'readback', 'confirm', 'saveDelivery', 'report'], description: 'Persist intent, reconcile Claim Key, write only to the test base and confirm fields and record ID.' },
    { name: 'Release isolated ownership', keys: ['capture', 'release', 'released'], description: 'Release only this execution owner; unexpected failure remains held for checked recovery.' },
  ], { executionOrder: 'v1', availableInMCP: true, executionTimeout: 240 });
  if (codeText.length > 300000) throw new Error('N8N_SDK_SIZE_LIMIT');
  return { nodes, code: codeText };
}
