'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { parseYouTubeItems, youtubeParserCode } = require('./youtube-parser.cjs');

const source = index => ({
  id: `yt:video:synthetic0${index + 1}`,
  link: `https://www.youtube.com/watch?v=synthetic0${index + 1}`,
  author: `Synthetic source ${index + 1}`,
  isoDate: `2026-11-0${index + 1}T00:00:00.000Z`,
});
const response = records => ({ json: { text: JSON.stringify({ records }) } });

test('all videos and their distinct claims retain the corresponding source and item link', () => {
  const output = parseYouTubeItems([
    response([{ asset: 'SYNTH_A' }, { asset: 'SYNTH_B' }]),
    response([{ asset: 'SYNTH_C', source: 'fabricated', source_id: 'fabricated' }]),
  ], source);
  assert.deepEqual(output.map(item => item.json.asset), ['SYNTH_A', 'SYNTH_B', 'SYNTH_C']);
  assert.deepEqual(output.map(item => item.json.source_id), [source(0).id, source(0).id, source(1).id]);
  assert.deepEqual(output.map(item => item.json.video_url), [source(0).link, source(0).link, source(1).link]);
  assert.deepEqual(output.map(item => item.pairedItem), [{ item: 0 }, { item: 0 }, { item: 1 }]);
  assert.ok(output.every(item => item.json.source === 'YouTube'));
});

test('the existing Responses, text and parsed-object payload formats remain supported', () => {
  const output = parseYouTubeItems([
    { json: { output: [{ content: [{ text: JSON.stringify({ records: [{ asset: 'SYNTH_A' }] }) }] }] } },
    response([{ asset: 'SYNTH_B' }]),
    { json: { records: [{ asset: 'SYNTH_C' }] } },
    { json: { output: [{ content: [{ text: { records: [{ asset: 'SYNTH_D' }] } }] }] } },
  ], source);
  assert.deepEqual(output.map(item => item.json.asset), ['SYNTH_A', 'SYNTH_B', 'SYNTH_C', 'SYNTH_D']);
  assert.deepEqual(output.map(item => item.json.source_author), [source(0).author, source(1).author, source(2).author, source(3).author]);
});

test('irrelevant content and an empty batch produce no placeholder records', () => {
  const unavailable = () => { throw new Error('must not resolve unused metadata'); };
  assert.deepEqual(parseYouTubeItems([], unavailable), []);
  assert.deepEqual(parseYouTubeItems([response([])], unavailable), []);
  const output = parseYouTubeItems([response([]), response([{ asset: 'SYNTH_B' }])], source);
  assert.equal(output[0].json.source_id, source(1).id);
  assert.deepEqual(output[0].pairedItem, { item: 1 });
});

test('a malformed later response rejects the batch without returning partial records or raw content', () => {
  assert.throws(() => parseYouTubeItems([
    response([{ asset: 'SYNTH_A' }]), { json: { text: 'private-marker invalid JSON' } },
  ], source), /^Error: INVALID_MODEL_JSON$/);
  for (const records of [null, {}, [null], ['invalid']]) {
    assert.throws(() => parseYouTubeItems([{ json: { records } }], source), /INVALID_MODEL_RECORDS/);
  }
});

test('unresolved item pairing aborts instead of silently assigning the first source', () => {
  assert.throws(() => parseYouTubeItems([response([{ asset: 'SYNTH_A' }])], () => {
    throw new Error('ambiguous linked item');
  }), /ambiguous linked item/);
  assert.throws(() => parseYouTubeItems([response([{ asset: 'SYNTH_A' }])], () => null), /SOURCE_METADATA_REQUIRED/);
});

test('the deployable Code node resolves each input with n8n itemMatching', () => {
  const matched = [];
  const output = vm.runInNewContext(`(function () { ${youtubeParserCode()} })()`, {
    $input: { all: () => [response([{ asset: 'SYNTH_A' }]), response([{ asset: 'SYNTH_B' }])] },
    $: name => {
      assert.equal(name, 'RSS Feed Trigger');
      return { itemMatching: index => { matched.push(index); return { json: source(index) }; } };
    },
  });
  assert.deepEqual(matched, [0, 1]);
  assert.equal(output[1].json.source_id, source(1).id);
  assert.equal(output[1].pairedItem.item, 1);
});
