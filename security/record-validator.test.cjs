'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  ValidationError,
  validateBatch,
  validateTelegramBatch,
  validateYouTubeBatch,
} = require('./record-validator.cjs');

function validRecord(overrides = {}) {
  return {
    source: 'YouTube',
    category: 'MACRO_CONTEXT',
    claim_type: 'FORECAST',
    time_horizon: 'UNSPECIFIED',
    asset: 'S&P 500',
    direction: null,
    entry_price: null,
    take_profit: null,
    stop_loss: null,
    macro_condition: 'Potential Q4 equity correction.',
    conditions: null,
    evidence_quote: 'Potential Q4 equity correction',
    ...overrides,
  };
}

test('accepts an empty records array without producing writes', () => {
  assert.deepEqual(validateYouTubeBatch([], {}), []);
});

test('accepts valid records and sets source from trusted workflow context', () => {
  const record = {
    ...validRecord({ source: 'model-supplied-value' }),
    video_url: 'https://www.youtube.com/watch?v=synthetic-video-id',
    source_author: 'Example Channel',
    source_published_at: '2026-10-24T12:00:00.000Z',
    source_id: 'synthetic-video-id',
  };

  assert.deepEqual(validateYouTubeBatch([record]), [{
    ...record,
    source: 'YouTube',
  }]);
});

test('sets Telegram source and forwarding metadata from trusted workflow context', () => {
  const record = {
    ...validRecord({ source: 'YouTube' }),
    video_url: null,
    source_author: 'Forwarded Channel',
    source_published_at: '2026-10-24T12:00:00.000Z',
    source_id: 'telegram:chat-1:message-2',
  };

  assert.deepEqual(validateTelegramBatch([record]), [{
    ...record,
    source: 'Telegram',
  }]);
});

test('accepts only the trusted source constants', () => {
  assert.throws(() => validateBatch([validRecord()], 'Other Source'), ValidationError);
});

test('supports multiple distinct records from one video', () => {
  const first = validRecord();
  const second = validRecord({
    category: 'SIGNAL',
    claim_type: 'RECOMMENDATION',
    asset: 'BTC',
    direction: 'LONG',
    entry_price: 80000,
    macro_condition: null,
    evidence_quote: 'A distinct BTC setup',
  });

  const metadata = {
    video_url: 'https://www.youtube.com/watch?v=synthetic-video-id',
    source_author: 'Example Channel',
    source_published_at: '2026-10-24T12:00:00.000Z',
    source_id: 'synthetic-video-id',
  };
  assert.equal(validateYouTubeBatch([
    { ...first, ...metadata },
    { ...second, ...metadata },
  ]).length, 2);
});

test('rejects unexpected fields that could request an action or destination', () => {
  assert.throws(
    () => validateYouTubeBatch([validRecord({ table: 'Other table' })], {}),
    ValidationError,
  );
  assert.throws(
    () => validateYouTubeBatch([validRecord({ url: 'https://example.invalid' })], {}),
    ValidationError,
  );
  assert.throws(
    () => validateYouTubeBatch([validRecord({ operation: 'delete' })], {}),
    ValidationError,
  );
  assert.throws(
    () => validateYouTubeBatch([validRecord({ credential: 'attacker-controlled' })], {}),
    ValidationError,
  );
});

test('rejects a batch if any record has an unknown enum', () => {
  assert.throws(
    () => validateYouTubeBatch([
      validRecord(),
      validRecord({ category: 'NOISE' }),
    ], {}),
    ValidationError,
  );
});

test('rejects the whole batch when a later record is invalid', () => {
  assert.throws(
    () => validateYouTubeBatch([
      validRecord(),
      validRecord({ direction: 'UNRECOGNIZED' }),
    ]),
    ValidationError,
  );
});

test('rejects missing or additional model fields', () => {
  const missingField = validRecord();
  delete missingField.evidence_quote;

  assert.throws(() => validateYouTubeBatch([missingField], {}), ValidationError);
});

test('rejects incorrect value types and non-finite numbers', () => {
  assert.throws(
    () => validateYouTubeBatch([validRecord({ entry_price: '80000' })], {}),
    ValidationError,
  );
  assert.throws(
    () => validateYouTubeBatch([validRecord({ stop_loss: Number.NaN })], {}),
    ValidationError,
  );
  assert.throws(
    () => validateYouTubeBatch([validRecord({ direction: 'BUY_NOW' })], {}),
    ValidationError,
  );
});

test('rejects non-array model output and untrusted metadata fields', () => {
  assert.throws(() => validateYouTubeBatch({ records: [] }), ValidationError);
  assert.throws(
    () => validateYouTubeBatch([{ ...validRecord(), operation: 'delete' }]),
    ValidationError,
  );
});
