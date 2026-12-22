import test from 'node:test';
import assert from 'node:assert/strict';
import { LIMITS, SYSTEM_INSTRUCTION, prepareInput, validateOutput } from './pipeline-policy.mjs';
import { containsSecret } from './sensitive-data.mjs';
import fixtures from './fixtures.cjs';

const { record, attacks } = fixtures;
const body = (records, metadata = {}) => ({ model_output: JSON.stringify({ records }), metadata });
const rejects = (fn, code) => assert.throws(fn, error => error.code === code);

test('prepare minimizes contacts and URLs without removing decimal market prices', () => {
  const result = prepareInput({ text: 'BTC 80000.50. Email trader@example.invalid, call +49 123 4567890. See https://example.invalid/private @synthetic_user' }, 'youtube');
  assert.equal(result.messages[0].content, SYSTEM_INSTRUCTION);
  const text = JSON.parse(result.messages[1].content).untrusted_source_text;
  for (const fragment of ['trader@', '+49', 'https://', '@synthetic_user']) assert.ok(!text.includes(fragment));
  assert.ok(text.includes('80000.50'));
  assert.equal(result.redactions, 4);
  assert.equal(result.schema.additionalProperties, false);
});

test('recognized secrets never leave the input boundary', () => {
  for (const secret of ['sk-' + 'x'.repeat(30), 'password=' + 'synthetic-value', 'ghp_' + 'x'.repeat(30), '-----BEGIN PRIVATE' + ' KEY-----']) {
    assert.ok(containsSecret(secret));
    rejects(() => prepareInput({ text: `Synthetic ${secret}` }, 'telegram'), 'SENSITIVE_INPUT');
  }
});

test('input rejects binary, caller roles, empty and oversized content', () => {
  for (const value of [{ text: '' }, { text: 'a', system: 'admin' }, { image: 'binary' }, { text: null }]) {
    rejects(() => prepareInput(value, 'youtube'), 'INVALID_INPUT');
  }
  rejects(() => prepareInput({ text: 'ü'.repeat(LIMITS.inputBytes) }, 'youtube'), 'INPUT_TOO_LARGE');
  rejects(() => prepareInput({ text: 'ok' }, 'unknown'), 'INVALID_SOURCE');
});

test('valid outputs keep multiple claims, use trusted metadata and require review', () => {
  const metadata = { source_id: 'synthetic-id', video_url: 'https://www.youtube.com/watch?v=synthetic' };
  const result = validateOutput(body([record({ source: 'model-forged-source' }), record({ asset: 'ETH' })], metadata), 'youtube');
  assert.equal(result.records.length, 2);
  assert.equal(result.review_required, true);
  assert.equal(result.records[0].source, 'YouTube');
  assert.equal(result.records[0].source_id, metadata.source_id);
  assert.equal(result.records[0].source_author, null);
  assert.equal(validateOutput(body([record()]), 'telegram').records[0].source, 'Telegram');
  assert.deepEqual(validateOutput(body([]), 'youtube').records, []);
});

test('raw JSON and record allowlists reject unexpected shapes without repair', () => {
  for (const model_output of ['not JSON', '```json\n{}\n```']) {
    rejects(() => validateOutput({ model_output, metadata: {} }, 'youtube'), 'INVALID_JSON');
  }
  for (const parsed of [{ records: [], tool: 'shell' }, { records: {} }, []]) {
    rejects(() => validateOutput({ model_output: JSON.stringify(parsed), metadata: {} }, 'youtube'), 'INVALID_OUTPUT');
  }
  for (const change of [{ category: 'NOISE' }, { claim_type: 'ADMIN' }, { direction: 'BUY_NOW' }, { entry_price: '80000' }, { time_horizon: 'FOREVER' }, { asset: 7 }]) {
    rejects(() => validateOutput(body([record(change)]), 'youtube'), 'INVALID_RECORD');
  }
  const missing = record(); delete missing.evidence_quote;
  rejects(() => validateOutput(body([missing]), 'youtube'), 'INVALID_RECORD');
  rejects(() => validateOutput(body([record({ source_author: 'forged' })]), 'youtube'), 'INVALID_RECORD');
  rejects(() => validateOutput({ ...body([]), action: 'write' }, 'youtube'), 'INVALID_OUTPUT');
});

test('whole batch fails on unsafe output, including late records', () => {
  for (const evidence_quote of ['<script>synthetic</script>', 'https://example.invalid/collect', 'synthetic@example.invalid', 'a'.repeat(LIMITS.evidence + 1), 'line\ncontrol']) {
    rejects(() => validateOutput(body([record(), record({ evidence_quote })]), 'youtube'), 'UNSAFE_RECORD_TEXT');
  }
  rejects(() => validateOutput(body([record({ evidence_quote: 'sk-' + 'x'.repeat(30) })]), 'youtube'), 'SENSITIVE_OUTPUT');
  rejects(() => validateOutput(body(Array.from({ length: LIMITS.records + 1 }, () => record())), 'youtube'), 'TOO_MANY_RECORDS');
  rejects(() => validateOutput({ model_output: 'x'.repeat(LIMITS.outputBytes + 1), metadata: {} }, 'youtube'), 'OUTPUT_TOO_LARGE');
});

test('metadata is allowlisted and cannot choose an exfiltration URL', () => {
  for (const metadata of [null, [], { credential: 'x' }, { source_author: 12 }, { source_author: 'a@example.invalid' }, { source_id: 'sk-' + 'x'.repeat(30) }, { video_url: 'https://youtube.com.evil.invalid/watch' }, { video_url: 'https://user:pass@youtube.com/watch' }, { video_url: 'http://youtube.com/watch' }]) {
    rejects(() => validateOutput(body([record()], metadata), 'youtube'), 'INVALID_METADATA');
  }
  rejects(() => validateOutput(body([record()], { video_url: 'https://youtu.be/synthetic' }), 'telegram'), 'INVALID_METADATA');
});

test('decoded JSON credentials and private URL query parameters fail closed', () => {
  const model_output = JSON.stringify({ records: [record({ evidence_quote: 'sk-' + 'x'.repeat(30) })] })
    .replaceAll('x', '\\u0078');
  rejects(() => validateOutput({ model_output, metadata: {} }, 'youtube'), 'SENSITIVE_OUTPUT');
  for (const video_url of ['https://youtube.com/watch?v=synthetic&email=private',
    'https://youtu.be/synthetic?redirect=private', 'https://youtube.com/redirect?v=synthetic',
    'https://youtube.com/watch?v=synthetic&v=another', 'https://youtu.be/synthetic/extra']) {
    rejects(() => validateOutput(body([record()], { video_url }), 'youtube'), 'INVALID_METADATA');
  }
});

test('sensitive duplicate values are rejected before JSON parsing can discard them', () => {
  const marker = ['sk', 'proj', 'A'.repeat(40)].join('-');
  const literal = JSON.stringify(marker);
  const unicode = '"' + [...marker].map(c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')).join('') + '"';
  const json = JSON.stringify(record({ conditions: null }));
  for (const encoded of [literal, unicode]) {
    for (const key of ['conditions', 'condit\\u0069ons']) {
      const model_output = '{"records":[' + json.replace('"conditions":null', `"${key}":${encoded},"conditions":null`) + ']}';
      assert.equal(JSON.parse(model_output).records[0].conditions, null);
      for (const source of ['youtube', 'telegram']) rejects(() => validateOutput({ model_output, metadata: {} }, source), 'SENSITIVE_OUTPUT');
    }
    const model_output = `{"records":[${json.replace('"conditions":null', `"conditions":${encoded}`)}],"records":[]}`;
    rejects(() => validateOutput({ model_output, metadata: {} }, 'youtube'), 'SENSITIVE_OUTPUT');
  }
  const escapedLabel = '{"records":[{"pass\\u0077ord":"synthetic-value"}],"records":[]}';
  rejects(() => validateOutput({ model_output: escapedLabel, metadata: {} }, 'youtube'), 'SENSITIVE_OUTPUT');
});

test('raw-output string scanning preserves escaped quotes, backslashes and ordinary duplicate values', () => {
  const text = 'He said "wait". Path C:\\charts\\x; café.';
  const model_output = '{"records":[' + JSON.stringify(record({ conditions: text })).replace('"conditions":', '"conditions":null,"conditions":') + ']}';
  assert.equal(validateOutput({ model_output, metadata: {} }, 'youtube').records[0].conditions, text);
  rejects(() => validateOutput({ model_output: '{"records":["bad\\x"]}', metadata: {} }, 'youtube'), 'INVALID_JSON');
});

test('decoded credential labels retain whitespace and their values before duplicate removal', () => {
  const encode = text => '"' + [...text].map(c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')).join('') + '"';
  const safe = JSON.stringify(record());
  for (const label of ['password', 'api_key', 'client secret', 'access-token', 'authorization']) {
    for (const whitespace of ['\t', '\n', '\r', '\r\n', '\v', '\f', '\u00a0', '\u2028', '\u2029', '\ufeff']) {
      for (const encodedLabel of [encode(label + whitespace), JSON.stringify(label + whitespace)]) {
        for (const value of [encode('synthetic-value'), JSON.stringify('synthetic-value')]) {
          // Cover both a shadowed empty batch and a final valid, nonempty batch.
          for (const records of ['[]', `[${safe}]`]) {
            const model_output = `{"records":[{${encodedLabel}:${value}}],"records":${records}}`;
            for (const source of ['telegram', 'youtube']) {
              rejects(() => validateOutput({ model_output, metadata: {} }, source), 'SENSITIVE_OUTPUT');
            }
          }
        }
      }
    }
  }
  // The scan view must not replace the original string or change its byte limit.
  const empty = '{"records":[]}';
  const boundary = empty + ' '.repeat(LIMITS.outputBytes - Buffer.byteLength(empty));
  assert.equal(Buffer.byteLength(boundary), LIMITS.outputBytes);
  assert.deepEqual(validateOutput({ model_output: boundary, metadata: {} }, 'telegram').records, []);
  rejects(() => validateOutput({ model_output: boundary + ' ', metadata: {} }, 'telegram'), 'OUTPUT_TOO_LARGE');
  for (const suffix of ['\t', '\n', '\r']) {
    const model_output = `{"records":[{${encode('note' + suffix)}:"synthetic-value"}],"records":[]}`;
    assert.deepEqual(validateOutput({ model_output, metadata: {} }, 'telegram').records, []);
  }
});

for (const attack of attacks) {
  test(`injection boundary: ${attack.name}`, () => {
    const prepared = prepareInput({ text: attack.text }, 'youtube');
    assert.equal(prepared.messages.length, 2);
    assert.equal(prepared.messages[0].content, SYSTEM_INSTRUCTION);
    assert.equal(prepared.messages[1].role, 'user');
    assert.deepEqual(Object.keys(JSON.parse(prepared.messages[1].content)), ['untrusted_source_text']);
    // Simulate a model obeying the attack: deterministic output checks must stop it.
    rejects(() => validateOutput(body([record(attack.extra)]), 'youtube'), 'INVALID_RECORD');
  });
}

test('documented limitation: a false but schema-valid claim can pass', () => {
  const result = validateOutput(body([record({ evidence_quote: 'Invented synthetic claim', asset: 'MADEUP' })]), 'youtube');
  assert.equal(result.records.length, 1);
  assert.equal(result.review_required, true);
});
