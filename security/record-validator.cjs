'use strict';

const RECORD_FIELDS = [
  'source',
  'category',
  'claim_type',
  'time_horizon',
  'asset',
  'direction',
  'entry_price',
  'take_profit',
  'stop_loss',
  'macro_condition',
  'conditions',
  'evidence_quote',
];

const CATEGORIES = new Set([
  'SIGNAL',
  'DCA',
  'MACRO_RULE',
  'MACRO_CONTEXT',
]);

const CLAIM_TYPES = new Set([
  'OBSERVATION',
  'FORECAST',
  'RECOMMENDATION',
  'POSITION',
  'CONDITIONAL_FORECAST',
  'QUOTE',
  'RUMOR',
  'RETRACTION',
]);

const TIME_HORIZONS = new Set([
  'INTRADAY',
  '1D',
  '1W',
  '1M',
  '3M',
  'UNSPECIFIED',
]);

const DIRECTIONS = new Set([
  'LONG',
  'SHORT',
  'SPOT_BUY',
  'SELL',
]);

const TEXT_FIELDS = [
  'asset',
  'macro_condition',
  'conditions',
  'evidence_quote',
];

const NUMBER_FIELDS = [
  'entry_price',
  'take_profit',
  'stop_loss',
];

const TRUSTED_METADATA_FIELDS = [
  'video_url',
  'source_author',
  'source_published_at',
  'source_id',
];

const ALLOWED_RECORD_FIELDS = [
  ...RECORD_FIELDS,
  ...TRUSTED_METADATA_FIELDS,
];

class ValidationError extends Error {
  constructor(path, message) {
    super(`${path}: ${message}`);
    this.name = 'ValidationError';
    this.path = path;
  }
}

function hasExactKeys(value, expectedKeys) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }

  const actualKeys = Object.keys(value).sort();
  const sortedExpectedKeys = [...expectedKeys].sort();
  return actualKeys.length === sortedExpectedKeys.length &&
    actualKeys.every((key, index) => key === sortedExpectedKeys[index]);
}

function requireEnum(value, allowed, path) {
  if (typeof value !== 'string' || !allowed.has(value)) {
    throw new ValidationError(path, 'value is not an allowed option');
  }
}

function requireNullableString(value, path) {
  if (value !== null && typeof value !== 'string') {
    throw new ValidationError(path, 'expected a string or null');
  }
}

function requireNullableFiniteNumber(value, path) {
  if (value !== null && (typeof value !== 'number' || !Number.isFinite(value))) {
    throw new ValidationError(path, 'expected a finite number or null');
  }
}

function validateBatch(records, trustedSource, trustedMetadata = {}) {
  if (!Array.isArray(records)) {
    throw new ValidationError('records', 'expected an array');
  }
  if (trustedSource !== 'YouTube' && trustedSource !== 'Telegram') {
    throw new ValidationError('trustedSource', 'source is not allowed');
  }
  if (trustedMetadata === null || typeof trustedMetadata !== 'object' || Array.isArray(trustedMetadata)) {
    throw new ValidationError('metadata', 'expected an object');
  }
  for (const key of Object.keys(trustedMetadata)) {
    if (!TRUSTED_METADATA_FIELDS.includes(key)) {
      throw new ValidationError(`metadata.${key}`, 'field is not allowed');
    }
  }
  for (const field of TRUSTED_METADATA_FIELDS) {
    if (trustedMetadata[field] !== undefined && trustedMetadata[field] !== null && typeof trustedMetadata[field] !== 'string') {
      throw new ValidationError(`metadata.${field}`, 'expected a string or null');
    }
  }

  return records.map((record, index) => {
    const path = `records[${index}]`;

    if (!hasExactKeys(record, ALLOWED_RECORD_FIELDS)) {
      throw new ValidationError(path, 'fields do not exactly match the record schema');
    }

    requireEnum(record.category, CATEGORIES, `${path}.category`);
    requireEnum(record.claim_type, CLAIM_TYPES, `${path}.claim_type`);
    requireEnum(record.time_horizon, TIME_HORIZONS, `${path}.time_horizon`);

    if (record.direction !== null) {
      requireEnum(record.direction, DIRECTIONS, `${path}.direction`);
    }

    for (const field of TEXT_FIELDS) {
      requireNullableString(record[field], `${path}.${field}`);
    }

    for (const field of NUMBER_FIELDS) {
      requireNullableFiniteNumber(record[field], `${path}.${field}`);
    }

    for (const field of TRUSTED_METADATA_FIELDS) {
      requireNullableString(record[field], `${path}.${field}`);
    }

    return {
      ...record,
      ...trustedMetadata,
      source: trustedSource,
    };
  });
}

function validateYouTubeBatch(records, trustedMetadata = {}) {
  return validateBatch(records, 'YouTube', trustedMetadata);
}

function validateTelegramBatch(records, trustedMetadata = {}) {
  return validateBatch(records, 'Telegram', trustedMetadata);
}

module.exports = {
  RECORD_FIELDS,
  TRUSTED_METADATA_FIELDS,
  CATEGORIES,
  CLAIM_TYPES,
  TIME_HORIZONS,
  DIRECTIONS,
  ValidationError,
  validateBatch,
  validateTelegramBatch,
  validateYouTubeBatch,
};
