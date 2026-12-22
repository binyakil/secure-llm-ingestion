'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { inspectGate, releaseConfirmed, acquireParameters, releaseParameters, gateRuntime } = require('./worker-gate.cjs');

const now = Date.parse('2026-01-01T12:00:00Z');
const row = extra => ({ id: 1, owner: 'synthetic-owner', enabled: true, run_until: '2026-01-02T00:00:00Z', ...extra });

test('only the returned current owner may process; empty and stale readbacks fail closed', () => {
  assert.equal(inspectGate([row()], 'synthetic-owner', 1, now).run_allowed, true);
  for (const rows of [[], [{}], [row({ owner: 'other-owner' })], [row(), row()]]) assert.equal(inspectGate(rows, 'synthetic-owner', 1, now).owns_lock, false);
});

test('pause, invalid deadlines and pilot expiry retain ownership for explicit release without work', () => {
  for (const extra of [{ enabled: false }, { run_until: '' }, { run_until: '2026-01-01T00:00:00Z' }]) {
    const result = inspectGate([row(extra)], 'synthetic-owner', 1, now);
    assert.equal(result.owns_lock, true);
    assert.equal(result.run_allowed, false);
  }
});

test('acquisition is a conditional update and release cannot clear a different owner', () => {
  const acquire = acquireParameters('synthetic-table', 1);
  const release = releaseParameters('synthetic-table', 1);
  assert.equal(acquire.operation, 'update');
  assert.equal(acquire.matchType, 'allConditions');
  assert.deepEqual(acquire.filters.conditions.map(c => c.keyName), ['id', 'owner']);
  assert.equal(acquire.filters.conditions[1].condition, 'isEmpty');
  assert.equal(release.filters.conditions[1].keyValue, '={{ $execution.id }}');
  assert.throws(() => releaseConfirmed([], 1), /WORKER_GATE_RELEASE_FAILED/);
  assert.throws(() => releaseConfirmed([row()], 1), /WORKER_GATE_RELEASE_FAILED/);
  assert.equal(releaseConfirmed([row({ owner: '' })], 1), true);
});

test('portable gate checks compile without Node dependencies', () => {
  const result = vm.runInNewContext(`(function () { ${gateRuntime("return inspectGate(rows, 'synthetic-owner', 1, now);")} })()`, { rows: [row()], now });
  assert.equal(result.run_allowed, true);
});
