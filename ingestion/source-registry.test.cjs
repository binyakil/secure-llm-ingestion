'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { validateSources, registryCode } = require('./source-registry.cjs');
const entry = (channel = 'ExampleFeed', enabled = true) => ({ id: 1, platform: 'telegram', channel_id: channel, canonical_url: `https://t.me/${channel}`, enabled });

test('collection URLs derive from validated identifiers; arbitrary URLs cannot become fetch targets', () => {
  assert.equal(validateSources([entry()])[0].collection_url, 'https://t.me/s/ExampleFeed');
  for (const row of [{ ...entry(), canonical_url: 'http://127.0.0.1' }, entry('../admin'), { ...entry(), enabled: 'false' }]) {
    assert.ok(validateSources([row])[0].error_code);
    assert.equal(validateSources([row])[0].collection_url, undefined);
  }
});

test('duplicate canonical identities reject both registrations, including a paused duplicate', () => {
  const result = validateSources([entry(), entry('examplefeed', false)]);
  assert.deepEqual(result.map(row => row.error_code), ['DUPLICATE_SOURCE', 'DUPLICATE_SOURCE']);
});

test('YouTube channel IDs remain case sensitive and unsupported platforms fail closed', () => {
  const id = 'UC' + 'A'.repeat(22);
  assert.equal(validateSources([{ platform: 'youtube', channel_id: id, canonical_url: `https://www.youtube.com/channel/${id}`, enabled: false }])[0].source_key, `youtube:${id}`);
  assert.equal(validateSources([{ ...entry(), platform: 'x' }])[0].error_code, 'INVALID_SOURCE_CONFIG');
});

test('deployed adapter skips paused/YouTube rows and preserves invalid enabled rows for the error branch', () => {
  const result = vm.runInNewContext(`(function () { ${registryCode()} })()`, {
    $input: { all: () => [entry(), entry('PausedFeed', false), { ...entry('OtherFeed'), canonical_url: 'https://example.invalid' }].map(json => ({ json })) },
  });
  assert.equal(result.length, 2);
  assert.equal(result[0].json.channel_id, 'ExampleFeed');
  assert.equal(result[1].json.error_code, 'SOURCE_URL_MISMATCH');
});
