'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { normalizeTelegramPosts, telegramPreviewCode } = require('./telegram-preview.cjs');

const post = overrides => ({ json: {
  source_url: 'https://t.me/SyntheticChannel/123',
  published_at: '2026-11-04T12:00:00+02:00',
  text: 'Synthetic text\nwith a second line.',
  photo_styles: [], video_urls: [], ...overrides,
} });

test('public post identity and source time are preserved independently of collection time', () => {
  const [result] = normalizeTelegramPosts([post({})], 'SyntheticChannel');
  assert.equal(result.json.source_id, 'telegram:syntheticchannel:123');
  assert.equal(result.json.source_published_at, '2026-11-04T10:00:00.000Z');
  assert.equal(result.json.text, 'Synthetic text\nwith a second line.');
  assert.equal(result.json.source_url, 'https://t.me/SyntheticChannel/123');
  assert.equal(result.json.has_unsupported_media, false);
});

test('image-only posts retain all unique photo references without requiring a bot file ID', () => {
  const style = "background-image: url('https://example.invalid/synthetic.jpg')";
  const [result] = normalizeTelegramPosts([post({ text: '', photo_styles: [style, style] })], 'SyntheticChannel');
  assert.deepEqual(JSON.parse(result.json.photo_urls), ['https://example.invalid/synthetic.jpg']);
  assert.equal(result.json.has_unsupported_media, false);
});

test('Telegram username casing preserves identity while unrelated usernames still reject', () => {
  const [result] = normalizeTelegramPosts([post({ source_url: 'https://t.me/SYNTHETICCHANNEL/123' })], 'syntheticchannel');
  assert.equal(result.json.source_id, 'telegram:syntheticchannel:123');
  assert.equal(result.json.source_url, 'https://t.me/syntheticchannel/123');
  assert.throws(() => normalizeTelegramPosts([post({ source_url: 'https://t.me/OTHERCHANNEL/123' })], 'syntheticchannel'), /TELEGRAM_SOURCE_MISMATCH/);
});

test('unrelated channels, noncanonical URLs and invalid dates fail before storage', () => {
  for (const source_url of ['https://t.me/OtherChannel/123', 'http://t.me/SyntheticChannel/123', 'https://example.invalid/123']) {
    assert.throws(() => normalizeTelegramPosts([post({ source_url })], 'SyntheticChannel'), /TELEGRAM_SOURCE_MISMATCH/);
  }
  assert.throws(() => normalizeTelegramPosts([post({ published_at: '' })], 'SyntheticChannel'), /TELEGRAM_PUBLICATION_DATE_REQUIRED/);
});

test('duplicate preview blocks use one stable post identity and retain item pairing', () => {
  const output = normalizeTelegramPosts([post({}), post({ source_url: 'https://t.me/SyntheticChannel/123?single' })], 'SyntheticChannel');
  assert.equal(output.length, 1);
  assert.deepEqual(output[0].pairedItem, { item: 1 });
});

test('unsupported video or empty service posts remain explicit; malformed photos are rejected', () => {
  const output = normalizeTelegramPosts([post({ video_urls: ['https://example.invalid/video.mp4'] }), post({ source_url: 'https://t.me/SyntheticChannel/124', text: '' })], 'SyntheticChannel');
  assert.ok(output.every(item => item.json.has_unsupported_media));
  assert.throws(() => normalizeTelegramPosts([post({ photo_styles: ['background: none'] })], 'SyntheticChannel'), /TELEGRAM_PHOTO_URL_REQUIRED/);
});

test('the deployable n8n normalizer has no runtime dependency on local modules', () => {
  const output = vm.runInNewContext(`(function () { ${telegramPreviewCode('SyntheticChannel')} })()`, {
    $input: { all: () => [post({})] },
  });
  assert.equal(output[0].json.source_id, 'telegram:syntheticchannel:123');
});
