import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { registryCode } from './source-registry.cjs';
import { EXTRACTOR_VERSION } from './telegram-worker.mjs';
import * as workerModule from './telegram-worker.mjs';
import { acquireParameters, releaseParameters, gateRuntime } from './worker-gate.cjs';
import providerBoundary from './provider-boundary.cjs';
import telegramSemantics from './telegram-semantics.cjs';

const read = name => readFile(new URL(name, import.meta.url), 'utf8');
const wrap = (name, code) => `const ${name} = (() => { const module = { exports: {} };\n${code}\nreturn module.exports; })();\n`;

function moduleRuntime(module, name, code) {
  const functions = Object.entries(module), required = new Set();
  const include = source => { for (const [key, fn] of functions) if (!required.has(key) && new RegExp(`\\b${key}\\b`).test(source)) { required.add(key); include(fn.toString()); } };
  for (const match of code.matchAll(new RegExp(`\\b${name}\\.([A-Za-z_][A-Za-z0-9_]*)`, 'g'))) {
    if (!Object.hasOwn(module, match[1])) throw new Error('INVALID_RUNTIME_DEPENDENCY');
    include(match[1]);
  }
  return required.size ? `const ${name}=(()=>{\n${functions.filter(([key])=>required.has(key)).map(([,fn])=>fn.toString()).join('\n')}\nreturn {${[...required].join(',')}};})();\n` : '';
}

export async function policyRuntime(body = '') {
  const buffer = `const Buffer = { byteLength(text) { let bytes = 0; for (const char of text) { const n = char.codePointAt(0); bytes += n < 128 ? 1 : n < 2048 ? 2 : n < 65536 ? 3 : 4; } return bytes; } };\n`;
  const dependencies = moduleRuntime(providerBoundary,'providerBoundary',body) + moduleRuntime(telegramSemantics,'telegramSemantics',body);
  // Reporting/checkpoint nodes need no policy/evidence implementation. The
  // selected function closure still names these dependencies wherever used.
  const [validator, errors, sensitive, policy, evidence] = await Promise.all([
    read('../security/record-validator.cjs'), read('../security/errors.mjs'), read('../security/sensitive-data.mjs'),
    read('../security/pipeline-policy.mjs'), read('./evidence.cjs'),
  ]);
  const clean = code => code.replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
  const globals = ['recordValidator','validator','evidence', ...[validator,errors,sensitive,policy,evidence].flatMap(code =>
    [...code.matchAll(/^(?:export )?(?:function|class|const|let)\s+([A-Za-z_][A-Za-z0-9_]*)/gm)].map(match => match[1]))];
  if (body && !globals.some(name => new RegExp(`\\b${name}\\b`).test(body))) return buffer + dependencies;
  const source = buffer +
    wrap('validator', validator) + 'const recordValidator = validator;\n' + clean(errors) + clean(sensitive) + clean(policy) +
    wrap('evidence', evidence) + 'const validateClaimEvidence = evidence.validateClaimEvidence;\n' +
    dependencies;
  return source;
}

export async function workerRuntime(body, { includePrompt = true, extraModule = {} } = {}) {
  const functions = Object.entries({...workerModule,...extraModule}).filter(([name, value]) => typeof value === 'function' && (includePrompt || !['prepareExtraction','prepareYouTubeExtraction'].includes(name)));
  const required = new Set();
  const includeDependencies = code => {
    for (const [name, fn] of functions) {
      if (!required.has(name) && new RegExp(`\\b${name}\\b`).test(code)) {
        required.add(name); includeDependencies(fn.toString());
      }
    }
  };
  includeDependencies(body);
  const selected = functions.filter(([name])=>required.has(name)).map(([,fn])=>fn.toString()).join('\n');
  const source = await policyRuntime(selected+'\n'+body) +
    `const EXTRACTOR_VERSION = ${JSON.stringify(EXTRACTOR_VERSION)};\n` +
    (required.has('prepareExtraction') ? `const INSTRUCTION = ${JSON.stringify(workerModule.INSTRUCTION)};\n` : '') +
    (extraModule.YOUTUBE_EXTRACTOR_VERSION ? `const YOUTUBE_EXTRACTOR_VERSION=${JSON.stringify(extraModule.YOUTUBE_EXTRACTOR_VERSION)};\n` : '') +
    (required.has('prepareYouTubeExtraction') ? `const YOUTUBE_INSTRUCTION=${JSON.stringify(extraModule.YOUTUBE_INSTRUCTION)};\n` : '') + selected;
  return source.replace(/^\s*\/\/[^\n]*\n/gm, '').replace(/\n\s*\n/g, '\n') + '\n' + body;
}

function literal(value) {
  if (typeof value === 'string' && value.startsWith('=') && value.includes('{{')) return `expr(${JSON.stringify(value.slice(1))})`;
  if (Array.isArray(value)) return `[${value.map(literal).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).map(([key, v]) => `${JSON.stringify(key)}:${literal(v)}`).join(',')}}`;
  return JSON.stringify(value);
}

function graph(name, nodes, chain, groups = [], settings = {}) {
  return nodes.map(n => `const ${n.key} = ${n.type.endsWith('Trigger') ? 'trigger' : n.type === 'n8n-nodes-base.if' ? 'ifElse' : n.type === 'n8n-nodes-base.splitInBatches' ? 'splitInBatches' : 'node'}(${literal({ type: n.type, version: n.version, config: n.config, output: [{ json: n.sample ?? {} }] })});`).join('\n') +
    `\nexport default workflow(${JSON.stringify(name.toLowerCase().replace(/[^a-z0-9]+/g, '-'))}, ${JSON.stringify(name)}, ${literal(settings)})${chain}${groups.map(g => `.group(${JSON.stringify(g.name)}, [${g.keys.join(',')}], { description: ${JSON.stringify(g.description)} })`).join('')};\n`;
}

const table = (id, name) => ({ __rl: true, mode: 'list', value: id, cachedResultName: name });
const node = (key, name, type, version, parameters, extra = {}, sample = {}) => ({ key, type, version, config: { name, parameters, ...extra }, sample });
const condition = field => ({ conditions: { options: { caseSensitive: true, leftValue: '', typeValidation: 'strict' }, conditions: [{ leftValue: `={{ $json.${field} }}`, rightValue: true, operator: { type: 'boolean', operation: 'equals' } }], combinator: 'and' } });

export { graph, node, table, condition };

// Evaluation has no schedule, destination credential, queue write or delivery path.
export async function buildTelegramExtractionEvaluation(samples, modelNode) {
  if (!Array.isArray(samples) || !samples.length || samples.length > 40 ||
      new Set(samples.map(s => s.case_id)).size !== samples.length ||
      samples.some(s => !/^[A-Z][A-Z0-9_-]{0,39}$/.test(s.case_id ?? '')) ||
      modelNode?.type !== '@n8n/n8n-nodes-langchain.openAi' || !modelNode.credentials?.openAiApi?.id ||
      modelNode.parameters?.resource !== 'text' || modelNode.parameters?.operation !== 'response') throw new Error('INVALID_EXTRACTION_EVALUATION');
  const prepared = samples.map(s => {
    const snapshot = workerModule.snapshotOf(s.snapshot);
    const work_id = createHash('sha256').update(workerModule.identityOf(snapshot)).digest('hex');
    return { case_id: s.case_id, snapshot, work_id };
  });
  const model = structuredClone(modelNode.parameters);
  model.simplify = false;
  model.responses = { values: [
    { type: 'text', role: 'system', content: '={{ $("Prepare evaluation sample").item.json.work.model_messages[0].content }}' },
    { type: 'text', role: 'user', content: '={{ $("Prepare evaluation sample").item.json.work.model_messages[1].content }}' },
  ] };
  model.options = { ...model.options, store: false, textFormat: { textOptions: { type: 'json_schema', name: 'market_claims', strict: true,
    schema: '={{ JSON.stringify($("Prepare evaluation sample").item.json.work.model_schema) }}' } } };
  model.builtInTools = {};
  const nodes = [
    node('start', 'Run extraction evaluation manually', 'n8n-nodes-base.manualTrigger', 1, {}),
    node('samples', 'Fixed evaluation samples', 'n8n-nodes-base.code', 2, { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: await workerRuntime(`return [{json:{batch:startEvaluationBatch(${JSON.stringify(prepared)},Date.now(),2,${JSON.stringify(model.modelId?.value??null)})}}];`,{includePrompt:false}) }, {}, {batch:{}}),
    node('prepare', 'Prepare evaluation sample', 'n8n-nodes-base.code', 2, { mode: 'runOnceForAllItems', language: 'javaScript',
      jsCode: await workerRuntime(`return [{json:nextEvaluationCase($input.first().json.batch)}];`) }, {}, { case_id: 'SYNTHETIC', finished:false, needs_model: true, batch:{}, work: { model_messages: [], model_schema: {} } }),
    node('finished','Evaluation finished or provider stopped','n8n-nodes-base.if',2.3,condition('finished')),
    node('waiting','Retry cooldown still pending','n8n-nodes-base.if',2.3,condition('waiting')),
    node('needsModel', 'Evaluation text needs model', 'n8n-nodes-base.if', 2.3, condition('needs_model')),
    node('model', 'Extract evaluation text', modelNode.type, modelNode.typeVersion, model,
      { credentials: { openAiApi: structuredClone(modelNode.credentials.openAiApi) }, onError: 'continueRegularOutput' }, { output: [{ content: [{ text: { records: [] } }] }] }),
    node('accept', 'Validate evaluation output', 'n8n-nodes-base.code', 2, { mode: 'runOnceForAllItems', language: 'javaScript',
      jsCode: await workerRuntime(`return [{json:acceptEvaluationCase($('Prepare evaluation sample').itemMatching(0).json,$input.first().json)}];`, { includePrompt: false }) }, {}, {batch:{}}),
    node('skip', 'Keep skipped evaluation distinct', 'n8n-nodes-base.code', 2, { mode: 'runOnceForAllItems', language: 'javaScript',
      jsCode: await workerRuntime('return [{json:acceptEvaluationCase($input.first().json,{})}];',{includePrompt:false}) }, {}, {batch:{}}),
    node('wait', 'Pace evaluation calls', 'n8n-nodes-base.wait', 1.1, { resume: 'timeInterval', amount:'={{ $json.batch.delay_ms / 1000 }}', unit: 'seconds' }, {}, {batch:{}}),
    node('report', 'Return validated evaluation results', 'n8n-nodes-base.code', 2, { mode: 'runOnceForAllItems', language: 'javaScript',
      jsCode: await workerRuntime('return [{json:evaluationReport($input.first().json.batch)}];',{includePrompt:false}) }),
  ];
  const chain = '.add(start).to(samples).to(prepare).to(finished.onTrue(report).onFalse(waiting.onTrue(wait).onFalse(needsModel.onTrue(model).onFalse(skip))))' +
    '.add(model).to(accept).to(wait).to(prepare).add(skip).to(prepare)';
  return { code: graph('Telegram extraction evaluation - manual only', nodes, chain,
    [{ name: 'Evaluate fixed text samples', keys: nodes.filter(n => n.key !== 'start').map(n => n.key), description: 'Bounded extraction only. Validate results; no delivery, queue mutation or scheduled processing.' }],
    { executionOrder: 'v1', availableInMCP: true, executionTimeout: 600 }), nodes };
}

async function baseWorkerNodes(config) {
  if (!config.openAiCredential?.id || !config.airtableCredential?.id) throw new Error('CONFIGURED_CREDENTIAL_REFERENCES_REQUIRED');
  const manifestTable = table(config.workTableId, 'Telegram Extraction Work');
  const sample = { work_id: 'a'.repeat(64), source_id: 'telegram:examplefeed:1', content_revision: 'b'.repeat(64), extractor_version: EXTRACTOR_VERSION,
    snapshot_json: '{}', manifest_json: '', confirmations_json: '[]', state: 'extracting', expected_count: 0,
    extraction_attempts: 0, delivery_attempts: 0, media_state: 'none', linked_state: 'none', error_code: '', provider_json:'' };
  const columns = Object.fromEntries(Object.keys(sample).map(key => [key, `={{ $json.${key} }}`]));
  columns.provider_json='={{ $json.provider_json ?? "" }}';
  columns.last_attempt_at = '={{ $now.toISO() }}';
  const persist = (key, name) => node(key, name, 'n8n-nodes-base.dataTable', 1.1, { resource: 'row', operation: 'upsert', dataTableId: manifestTable,
    matchType: 'allConditions', filters: { conditions: [{ keyName: 'work_id', condition: 'eq', keyValue: '={{ $json.work_id }}' }] },
    columns: { mappingMode: 'defineBelow', value: columns }, options: {} }, {}, sample);
  const code = async (key, name, body, output = sample) => node(key, name, 'n8n-nodes-base.code', 2,
    { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: await workerRuntime(body, { includePrompt: key === 'prepare' }) }, {}, output);
  const airtableBase = { __rl: true, mode: 'id', value: config.testBaseId };
  const airtableTable = { __rl: true, mode: 'id', value: config.testTableId };
  const search = (key, name) => node(key, name, 'n8n-nodes-base.airtable', 2.2, { resource: 'record', operation: 'search', base: airtableBase, table: airtableTable,
    filterByFormula: '={{ "{Claim Key}=\\\"" + $("Plan saved delivery").first().json.claim.claim_key + "\\\"" }}', returnAll: false, limit: 3, options: {} },
  { credentials: { airtableTokenApi: config.airtableCredential }, alwaysOutputData: true, onError: 'continueRegularOutput' }, { id: 'recSynthetic1' });
  const upsertParams = structuredClone(config.airtableParameters);
  upsertParams.base = airtableBase; upsertParams.table = airtableTable;
  for (const field of Object.keys(upsertParams.columns.value)) {
    if (typeof upsertParams.columns.value[field] === 'string') upsertParams.columns.value[field] = upsertParams.columns.value[field].replaceAll('$json.', '$json.claim.');
  }
  const nodes = [
    node('start', 'Run one work item manually', 'n8n-nodes-base.manualTrigger', 1, {}),
    node('controls', 'Worker controls', 'n8n-nodes-base.set', 3.5, { mode: 'manual', includeOtherFields: false, assignments: { assignments: [
      { id: 'source', name: 'source_id', type: 'string', value: config.sourceId ?? '' },
      { id: 'mode', name: 'extract_only', type: 'boolean', value: config.extractOnly ?? true },
      { id: 'reextract', name: 'reextract_for_evaluation', type: 'boolean', value: config.reextractForEvaluation ?? false },
    ] }, options: {} }, {}, { source_id: config.sourceId ?? '', extract_only: config.extractOnly ?? true, reextract_for_evaluation: config.reextractForEvaluation ?? false }),
    node('saved', 'Read saved extraction work', 'n8n-nodes-base.dataTable', 1.1, { resource: 'row', operation: 'get', dataTableId: manifestTable, returnAll: true }, { alwaysOutputData: true }, sample),
    node('queue', 'Read Telegram queue', 'n8n-nodes-base.dataTable', 1.1, { resource: 'row', operation: 'get', dataTableId: table(config.queueId, 'Ingestion Source Queue'), returnAll: true,
      filters: { conditions: [{ keyName: 'source', condition: 'eq', keyValue: 'Telegram' }] } }, { alwaysOutputData: true, executeOnce: true }, { source_id: sample.source_id }),
    await code('select', 'Select one work item', `const controls = validateWorkerControls($('Worker controls').first().json);\nconst queue = $input.all().map(i => i.json).filter(r => !controls.source_id || r.source_id === controls.source_id);\nconst allSaved = $('Read saved extraction work').all().map(i => i.json);\nconst saved = allSaved.filter(r => !controls.source_id || r.source_id === controls.source_id);\nreturn [{ json: providerWorkerBlock(allSaved) ?? selectWork(queue, saved, EXTRACTOR_VERSION, { reextract: controls.reextract_for_evaluation, extractOnly: controls.extract_only }) }];`, { has_work: true, work_identity: 'synthetic-identity', snapshot: {}, saved: null }),
    node('hasWork', 'Has work to process', 'n8n-nodes-base.if', 2.3, condition('has_work')),
    node('hash', 'Hash work identity', 'n8n-nodes-base.crypto', 2, { action: 'hash', type: 'SHA256', binaryData: false, value: '={{ $json.work_identity }}', dataPropertyName: 'work_id', encoding: 'hex' }, {}, { ...sample, snapshot: {}, has_work: true }),
    await code('initialize', 'Initialize saved work', 'return [{ json: initializeWork($input.first().json, $input.first().json.work_id) }];'),
    await code('prepare', 'Prepare extraction', 'return [{ json: prepareExtraction($input.first().json) }];', { ...sample, needs_model: true, model_messages: [{ role: 'system', content: 'Synthetic instruction' }, { role: 'user', content: 'Synthetic text' }], model_schema: {} }),
    persist('saveAttempt', 'Persist extraction attempt'),
    node('needsModel', 'Needs model extraction', 'n8n-nodes-base.if', 2.3, { ...condition('needs_model'), conditions: { ...condition('needs_model').conditions, conditions: [{ leftValue: '={{ $("Prepare extraction").first().json.needs_model === true }}', rightValue: true, operator: { type: 'boolean', operation: 'equals' } }] } }),
    node('model', 'Extract Telegram text', '@n8n/n8n-nodes-langchain.openAi', 2.3, { resource: 'text', operation: 'response',
      modelId: structuredClone(config.modelId), simplify:false, responses: { values: [
        { type: 'text', role: 'system', content: '={{ $("Prepare extraction").first().json.model_messages[0].content }}' },
        { type: 'text', role: 'user', content: '={{ $("Prepare extraction").first().json.model_messages[1].content }}' },
      ] }, builtInTools: {}, options: { ...structuredClone(config.modelOptions ?? { maxTokens: 6000, temperature: 0 }), store: false, textFormat: { textOptions: {
        type: 'json_schema', name: 'market_claims', strict: true, schema: '={{ JSON.stringify($("Prepare extraction").first().json.model_schema) }}',
      } } } },
    { credentials: { openAiApi: config.openAiCredential }, onError: 'continueRegularOutput' }, { output: [{ content: [{ text: { records: [] } }] }] }),
    await code('accept', 'Validate extracted claims', 'return [{ json: acceptExtraction($("Prepare extraction").first().json, $input.first().json) }];'),
    persist('saveResults', 'Persist validated results'),
    await code('plan', 'Plan saved delivery', `const work = $input.first().json;\nreturn [{ json: $('Worker controls').first().json.extract_only ? { ...work, has_claim: false } : deliveryOf(work) }];`, { ...sample, has_claim: true, claim: { claim_key: `${'a'.repeat(64)}:1`, source_id: sample.source_id } }),
    node('hasClaim', 'Has saved claim to deliver', 'n8n-nodes-base.if', 2.3, condition('has_claim')),
    persist('saveDeliveryAttempt','Persist delivery intent before destination'),
    search('lookup', 'Find existing claim key'),
    await code('inspect', 'Reconcile existing destination', 'return [{ json: inspectRemote($("Plan saved delivery").first().json, $input.all().map(i => i.json)) }];', { ...sample, needs_write: true, claim: {} }),
    node('needsWrite', 'Needs destination write', 'n8n-nodes-base.if', 2.3, condition('needs_write')),
    node('upsert', 'Upsert saved claim into test base', 'n8n-nodes-base.airtable', 2.2, upsertParams, { credentials: { airtableTokenApi: config.airtableCredential }, onError: 'continueRegularOutput' }, { id: 'recSynthetic1' }),
    search('readback', 'Read back expected claim'),
    await code('confirm', 'Confirm destination record', 'return [{ json: inspectRemote($("Plan saved delivery").first().json, $input.all().map(i => i.json), true) }];'),
    persist('saveDelivery', 'Persist delivery progress'),
    await code('finalize', 'Finalize work status', 'const work = $input.first().json; return [{ json: { ...work, mark_source_complete: wholeSourceComplete(work) } }];', { ...sample, mark_source_complete: false }),
    node('markComplete', 'Whole source complete', 'n8n-nodes-base.if', 2.3, condition('mark_source_complete')),
    node('markQueue', 'Mark matching source revision', 'n8n-nodes-base.dataTable', 1.1, { resource: 'row', operation: 'update', dataTableId: table(config.queueId, 'Ingestion Source Queue'),
      matchType: 'allConditions', filters: { conditions: [{ keyName: 'source_id', condition: 'eq', keyValue: '={{ $json.source_id }}' }, { keyName: 'content_revision', condition: 'eq', keyValue: '={{ $json.content_revision }}' }] },
      columns: { mappingMode: 'defineBelow', value: { processed_revision: '={{ $json.content_revision }}' } }, options: {} }, { alwaysOutputData: true }, { source_id: sample.source_id }),
    await code('report', 'Report work counts', 'return [{ json: reportWork($("Finalize work status").first().json) }];', { status: 'delivered', expected_claims: 1, confirmed_claims: 1, media: 'none', linked_content: 'none', source_complete: true, error_code: '' }),
    node('idle', 'No pending work', 'n8n-nodes-base.set', 3.5, { mode: 'manual', includeOtherFields: false, assignments: { assignments: [{ id: 'idle', name: 'status', type: 'string', value: 'idle' }] } }, {}, { status: 'idle' }),
  ];
  return nodes;
}

export async function buildTelegramWorker(config) {
  if (!config.gateTableId || !Number.isSafeInteger(config.gateRowId) || config.gateRowId < 1) throw new Error('WORKER_GATE_CONFIG_REQUIRED');
  const nodes = (await baseWorkerNodes(config)).filter(n => n.key !== 'idle');
  nodes.find(n => n.key === 'start').config.name = 'Run text worker now';
  const gateSample = { id: config.gateRowId, owner: 'synthetic-owner', enabled: true, run_until: '2099-01-01T00:00:00Z' };
  nodes.push(
    node('timer', 'Process queued text every 10 minutes', 'n8n-nodes-base.scheduleTrigger', 1.4, { rule: { interval: [{ field: 'minutes', minutesInterval: 10 }] }, misfirePolicy: 'coalesce' }),
    node('controlsCheck', 'Validate worker controls', 'n8n-nodes-base.code', 2, { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: `${workerModule.validateWorkerControls.toString()}\nreturn [{ json: validateWorkerControls($input.first().json) }];` }, {}, { source_id: config.sourceId ?? '', extract_only: config.extractOnly ?? true, reextract_for_evaluation: config.reextractForEvaluation ?? false }),
    node('acquire', 'Conditionally acquire worker gate', 'n8n-nodes-base.dataTable', 1.1, acquireParameters(config.gateTableId, config.gateRowId), { alwaysOutputData: true, onError: 'continueRegularOutput' }, gateSample),
    node('gateCheck', 'Check ownership and pilot deadline', 'n8n-nodes-base.code', 2, { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: gateRuntime(`return [{ json: inspectGate($input.all().map(i => i.json), String($execution.id), ${config.gateRowId}) }];`) }, {}, { owns_lock: true, run_allowed: true, status: 'gate_acquired' }),
    node('owns', 'This run owns the gate', 'n8n-nodes-base.if', 2.3, condition('owns_lock')),
    node('mayProcess', 'Worker enabled within pilot window', 'n8n-nodes-base.if', 2.3, condition('run_allowed')),
    node('busy', 'Competing worker stopped', 'n8n-nodes-base.set', 3.5, { mode: 'manual', includeOtherFields: false, assignments: { assignments: [
      { id: 'status', name: 'status', type: 'string', value: 'worker_busy' }, { id: 'model', name: 'model_calls', type: 'number', value: 0 }, { id: 'writes', name: 'destination_writes', type: 'number', value: 0 },
    ] } }, {}, { status: 'worker_busy', model_calls: 0, destination_writes: 0 }),
    node('capture', 'Capture outcome before release', 'n8n-nodes-base.code', 2, { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: "const result = $input.first().json; return [{ json: result.has_work === false ? { status:result.status??'idle',error_code:result.error_code??'',retry_at:result.retry_at??null, held_previous_versions: result.held_previous_versions || 0 } : result }];" }, {}, { status: 'idle', held_previous_versions: 0 }),
    node('release', 'Release only this worker owner', 'n8n-nodes-base.dataTable', 1.1, releaseParameters(config.gateTableId, config.gateRowId), { alwaysOutputData: true }, { ...gateSample, owner: '' }),
    node('released', 'Confirm gate release and report', 'n8n-nodes-base.code', 2, { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: gateRuntime(`releaseConfirmed($input.all().map(i => i.json), ${config.gateRowId}); return [{ json: $('Capture outcome before release').first().json }];`) }, {}, { status: 'idle', held_previous_versions: 0 }),
  );
  const chain = '.add(start).to(controls).to(controlsCheck).to(acquire).to(gateCheck).to(owns.onTrue(mayProcess.onTrue(saved).onFalse(capture)).onFalse(busy))' +
    '.add(timer).to(controls).add(saved).to(queue).to(select).to(hasWork.onTrue(hash.to(initialize).to(prepare).to(saveAttempt).to(needsModel.onTrue(model.to(accept).to(saveResults).to(plan)).onFalse(plan))).onFalse(capture))' +
    '.add(plan).to(hasClaim.onTrue(saveDeliveryAttempt.to(lookup).to(inspect).to(needsWrite.onTrue(upsert.to(readback).to(confirm).to(saveDelivery)).onFalse(saveDelivery))).onFalse(finalize))' +
    '.add(saveDelivery).to(finalize).to(markComplete.onTrue(markQueue.to(report)).onFalse(report)).add(report).to(capture).to(release).to(released)';
  const code = graph('Telegram text worker', nodes, chain, [
    { name: 'Acquire worker gate', keys: ['controls', 'controlsCheck', 'acquire', 'gateCheck', 'owns', 'mayProcess', 'busy'], description: 'One persistent owner; no expiry takeover. Paused or expired workers release without processing.' },
    { name: 'Choose pending work', keys: ['saved', 'queue', 'select', 'hasWork'], description: 'Resume current work or choose a new source revision. Older versions are held for explicit evaluation.' },
    { name: 'Persist extraction', keys: ['hash', 'initialize', 'prepare', 'saveAttempt', 'needsModel', 'model', 'accept', 'saveResults', 'plan'], description: 'Save validated claims and defer unresolved context before destination calls.' },
    { name: 'Deliver and confirm', keys: ['hasClaim', 'saveDeliveryAttempt', 'lookup', 'inspect', 'needsWrite', 'upsert', 'readback', 'confirm', 'saveDelivery', 'finalize', 'markComplete', 'markQueue', 'report'], description: 'Persist delivery intent, reconcile saved keys and confirm each record. Incomplete context stays visible.' },
    { name: 'Release worker gate', keys: ['capture', 'release', 'released'], description: 'Only the owning execution can release. Unexpected failure retains ownership for checked recovery.' },
  ], { executionOrder: 'v1', availableInMCP: true, executionTimeout: 120, timezone: 'Europe/Berlin' });
  if (code.length > 300000) throw new Error('N8N_SDK_SIZE_LIMIT');
  return { code, nodes };
}

export function buildGateProbe(config, { crash = false, holdSeconds = 45 } = {}) {
  const sample = { id: config.gateRowId, owner: 'synthetic-owner', enabled: true, run_until: '2099-01-01T00:00:00Z' };
  const nodes = [
    node('start', 'Run synthetic gate check', 'n8n-nodes-base.manualTrigger', 1, {}),
    node('acquire', 'Conditionally acquire gate', 'n8n-nodes-base.dataTable', 1.1, acquireParameters(config.gateTableId, config.gateRowId), { alwaysOutputData: true, onError: 'continueRegularOutput' }, sample),
    node('check', 'Verify returned owner', 'n8n-nodes-base.code', 2, { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: gateRuntime(`return [{ json: inspectGate($input.all().map(i => i.json), String($execution.id), ${config.gateRowId}) }];`) }, {}, { owns_lock: true, run_allowed: true, status: 'gate_acquired' }),
    node('owns', 'Owns singleton gate', 'n8n-nodes-base.if', 2.3, condition('owns_lock')),
    node('busy', 'Report competing run', 'n8n-nodes-base.set', 3.5, { mode: 'manual', includeOtherFields: false, assignments: { assignments: [{ id: 'status', name: 'status', type: 'string', value: 'worker_busy' }] } }, {}, { status: 'worker_busy' }),
  ];
  if (crash) nodes.push(node('crash', 'Simulate stopped owner', 'n8n-nodes-base.code', 2, { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: "throw new Error('SYNTHETIC_GATE_OWNER_FAILURE');" }));
  else nodes.push(
    node('hold', 'Hold gate for overlap check', 'n8n-nodes-base.wait', 1.1, { resume: 'timeInterval', amount: holdSeconds, unit: 'seconds' }, {}, sample),
    node('wrong', 'Try unrelated owner release', 'n8n-nodes-base.dataTable', 1.1, releaseParameters(config.gateTableId, config.gateRowId, 'unrelated-synthetic-owner'), { alwaysOutputData: true }, {}),
    node('read', 'Read held gate', 'n8n-nodes-base.dataTable', 1.1, { resource: 'row', operation: 'get', dataTableId: table(config.gateTableId, 'Telegram Worker Gate'), returnAll: true, filters: { conditions: [{ keyName: 'id', condition: 'eq', keyValue: String(config.gateRowId) }] } }, {}, sample),
    node('verify', 'Check unrelated release was blocked', 'n8n-nodes-base.code', 2, { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: gateRuntime(`const check = inspectGate($input.all().map(i => i.json), String($execution.id), ${config.gateRowId}); if (!check.owns_lock) throw new Error('WORKER_GATE_OWNER_CHANGED'); return [{ json: { status: 'held' } }];`) }, {}, { status: 'held' }),
    node('release', 'Release only this owner', 'n8n-nodes-base.dataTable', 1.1, releaseParameters(config.gateTableId, config.gateRowId), { alwaysOutputData: true }, { ...sample, owner: '' }),
    node('confirm', 'Confirm synthetic gate check', 'n8n-nodes-base.code', 2, { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: gateRuntime(`releaseConfirmed($input.all().map(i => i.json), ${config.gateRowId}); return [{ json: { status: 'gate_probe_passed', unrelated_release_blocked: true } }];`) }, {}, { status: 'gate_probe_passed', unrelated_release_blocked: true }),
  );
  const chain = '.add(start).to(acquire).to(check).to(owns.onTrue(' + (crash ? 'crash' : 'hold.to(wrong).to(read).to(verify).to(release).to(confirm)') + ').onFalse(busy))';
  return { code: graph(crash ? 'Telegram gate failure check - synthetic' : 'Telegram gate overlap check - synthetic', nodes, chain,
    [{ name: 'Check singleton ownership', keys: nodes.filter(n => n.key !== 'start').map(n => n.key), description: 'Synthetic gate operations only. No model calls or destination writes.' }], { executionOrder: 'v1', availableInMCP: true, executionTimeout: 90 }), nodes };
}

export async function buildRegistryCollector(original, registryId) {
  const native = name => structuredClone(original.nodes.find(n => n.name === name));
  const fromNative = (key, old, extra = {}, sample = {}) => node(key, old.name, old.type, old.typeVersion, old.parameters, extra, sample);
  const http = native('Fetch public Telegram page');
  http.parameters.url = '={{ $json.collection_url }}';
  const html = native('Extract post blocks');
  html.parameters.extractionValues.values[0].cssSelector = '.tgme_widget_message[data-post]';
  const normalizer = await read('./telegram-preview.cjs');
  const normalizeCode = wrap('preview', normalizer) + `try { const source = $('Loop enabled sources').itemMatching(0).json; return preview.normalizeTelegramPosts($input.all(), source.channel_id); } catch { return [{ json: { normalization_failed: true } }]; }`;
  const nodes = [
    fromNative('start', native('Collect public posts now')),
    fromNative('timer', native('Collect public posts every 10 minutes')),
    node('registry', 'Read source registry', 'n8n-nodes-base.dataTable', 1.1, { resource: 'row', operation: 'get', dataTableId: table(registryId, 'Ingestion Source Registry'), returnAll: true, orderBy: true, orderByColumn: 'id', orderByDirection: 'DESC' }, {}, { id: 1, platform: 'telegram', channel_id: 'ExampleFeed', canonical_url: 'https://t.me/ExampleFeed', enabled: true }),
    node('validate', 'Validate configured sources', 'n8n-nodes-base.code', 2, { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: registryCode() }, {}, { registry_id: 1, channel_id: 'ExampleFeed', collection_url: 'https://t.me/s/ExampleFeed', error_code: null }),
    node('loop', 'Loop enabled sources', 'n8n-nodes-base.splitInBatches', 3, { batchSize: 1, options: {} }, {}, { channel_id: 'ExampleFeed', collection_url: 'https://t.me/s/ExampleFeed', error_code: null }),
    node('valid', 'Source configuration valid', 'n8n-nodes-base.if', 2.3, condition('configuration_valid')),
    node('configFlag', 'Check source configuration', 'n8n-nodes-base.set', 3.5, { mode: 'manual', includeOtherFields: true, assignments: { assignments: [{ id: 'valid', name: 'configuration_valid', type: 'boolean', value: '={{ !$json.error_code }}' }] } }, {}, { collection_url: 'https://t.me/s/ExampleFeed', configuration_valid: true }),
    fromNative('http', http, { onError: 'continueRegularOutput' }, { html: '<div>Synthetic page</div>' }),
    node('pageFlag', 'Check page response', 'n8n-nodes-base.set', 3.5, { mode: 'manual', includeOtherFields: true, assignments: { assignments: [{ id: 'page', name: 'has_page', type: 'boolean', value: '={{ typeof $json.html === "string" && $json.html.length > 0 }}' }] } }, {}, { html: '', has_page: true }),
    node('hasPage', 'Public page available', 'n8n-nodes-base.if', 2.3, condition('has_page')),
    fromNative('blocks', html, { onError: 'continueRegularOutput' }, { posts: ['<div>Synthetic post</div>'] }),
    node('blockFlag', 'Check public post blocks', 'n8n-nodes-base.set', 3.5, { mode: 'manual', includeOtherFields: true, assignments: { assignments: [{ id: 'posts', name: 'has_posts', type: 'boolean', value: '={{ Array.isArray($json.posts) && $json.posts.length > 0 }}' }] } }, {}, { posts: [], has_posts: true }),
    node('hasPosts', 'Public posts available', 'n8n-nodes-base.if', 2.3, condition('has_posts')),
    fromNative('split', native('Split public posts'), {}, { post_html: '<div>Synthetic post</div>' }),
    fromNative('breaks', native('Preserve text line breaks'), {}, { post_html: '<div>Synthetic post</div>' }),
    fromNative('fields', native('Extract public post fields'), { onError: 'continueRegularOutput' }, { source_url: 'https://t.me/ExampleFeed/1', published_at: '2026-01-01T00:00:00Z', text: 'Synthetic post.', photo_styles: [], video_urls: [] }),
    node('normalize', 'Normalize configured Telegram posts', 'n8n-nodes-base.code', 2, { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: normalizeCode }, {}, { source_id: 'telegram:examplefeed:1', text: 'Synthetic post.', photo_urls: '[]', has_unsupported_media: false, normalization_failed: false }),
    node('normalizedFlag', 'Check normalization result', 'n8n-nodes-base.set', 3.5, { mode: 'manual', includeOtherFields: true, assignments: { assignments: [{ id: 'normalized', name: 'normalized', type: 'boolean', value: '={{ !$json.normalization_failed }}' }] } }, {}, { source_id: 'telegram:examplefeed:1', text: 'Synthetic post.', photo_urls: '[]', has_unsupported_media: false, normalized: true }),
    node('normalized', 'Posts normalized', 'n8n-nodes-base.if', 2.3, condition('normalized')),
    fromNative('fingerprint', native('Fingerprint collected text'), {}, { source_id: 'telegram:examplefeed:1', source: 'Telegram', source_url: 'https://t.me/ExampleFeed/1', source_author: 'ExampleFeed', source_published_at: '2026-01-01T00:00:00Z', text: 'Synthetic post.', photo_urls: '[]', has_unsupported_media: false, content_revision: 'a'.repeat(64) }),
    fromNative('store', native('Store source posts'), { onError: 'continueRegularOutput' }, { id: 1, source_id: 'telegram:examplefeed:1' }),
    node('report', 'Report configured source collection', 'n8n-nodes-base.code', 2, { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: `const rows = $input.all(); return [{ json: { status: rows.some(i => i.json.error) ? 'source_failed' : 'collected', observed_posts: rows.filter(i => i.json.id).length, error_code: rows.some(i => i.json.error) ? 'QUEUE_WRITE_FAILED' : '' } }];` }, {}, { status: 'collected', observed_posts: 20, error_code: '' }),
    node('failed', 'Report source failure', 'n8n-nodes-base.set', 3.5, { mode: 'manual', includeOtherFields: false, assignments: { assignments: [
      { id: 'status', name: 'status', type: 'string', value: 'source_failed' }, { id: 'error', name: 'error_code', type: 'string', value: 'SOURCE_COLLECTION_FAILED' },
    ] } }, {}, { status: 'source_failed', error_code: 'SOURCE_COLLECTION_FAILED' }),
    node('summary', 'Report collection totals', 'n8n-nodes-base.code', 2, { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: `const rows = $input.all().map(i => i.json); return [{ json: { sources: rows.length, successful_sources: rows.filter(r => r.status === 'collected').length, failed_sources: rows.filter(r => r.status === 'source_failed').length, observed_posts: rows.reduce((n,r) => n + (r.observed_posts || 0), 0), model_calls: 0, airtable_writes: 0 } }];` }, {}, { sources: 1, successful_sources: 1, failed_sources: 0, observed_posts: 20, model_calls: 0, airtable_writes: 0 }),
  ];
  const chain = '.add(start).to(registry).to(validate).to(loop.onEachBatch(configFlag).onDone(summary))' +
    '.add(configFlag).to(valid.onTrue(http).onFalse(failed))' +
    '.add(http).to(pageFlag).to(hasPage.onTrue(blocks).onFalse(failed))' +
    '.add(blocks).to(blockFlag).to(hasPosts.onTrue(split).onFalse(failed))' +
    '.add(split).to(breaks).to(fields).to(normalize).to(normalizedFlag).to(normalized.onTrue(fingerprint).onFalse(failed))' +
    '.add(fingerprint).to(store).to(report).to(nextBatch(loop)).add(failed).to(nextBatch(loop)).add(timer).to(registry)';
  return { code: graph('Telegram registry collector', nodes, chain, [
    { name: 'Read configured sources', keys: ['registry', 'validate'], description: 'Validate identifiers and URLs; reject duplicates and skip paused sources.' },
    { name: 'Collect each enabled source', keys: nodes.filter(n => !['start', 'timer', 'registry', 'validate', 'summary'].includes(n.key)).map(n => n.key), description: 'Fetch each public preview independently and preserve raw posts. A failed source does not block the next.' },
  ], { executionOrder: 'v1', availableInMCP: true, executionTimeout: 120, timezone: 'Europe/Berlin' }), nodes };
}
