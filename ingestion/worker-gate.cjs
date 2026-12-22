'use strict';

function inspectGate(rows, executionId, rowId, now = Date.now()) {
  const owned = rows.filter(row => row.id === rowId && row.owner === executionId);
  if (owned.length !== 1 || rows.filter(row => row.id).length !== 1) return { owns_lock: false, run_allowed: false, status: 'worker_busy' };
  const row = owned[0];
  const until = Date.parse(row.run_until);
  const status = row.enabled !== true ? 'worker_paused' : !Number.isFinite(until) ? 'invalid_worker_deadline' : now >= until ? 'pilot_expired' : 'gate_acquired';
  return { owns_lock: true, run_allowed: status === 'gate_acquired', status };
}

function releaseConfirmed(rows, rowId) {
  if (rows.filter(row => row.id).length !== 1 || rows[0].id !== rowId || rows[0].owner !== '') throw new Error('WORKER_GATE_RELEASE_FAILED');
  return true;
}

function acquireParameters(tableId, rowId) {
  return { resource: 'row', operation: 'update', dataTableId: { __rl: true, mode: 'list', value: tableId, cachedResultName: 'Telegram Worker Gate' },
    matchType: 'allConditions', filters: { conditions: [{ keyName: 'id', condition: 'eq', keyValue: String(rowId) }, { keyName: 'owner', condition: 'isEmpty' }] },
    columns: { mappingMode: 'defineBelow', value: { owner: '={{ $execution.id }}', acquired_at: '={{ $now.toISO() }}' } }, options: {} };
}

function releaseParameters(tableId, rowId, owner = '={{ $execution.id }}') {
  return { resource: 'row', operation: 'update', dataTableId: { __rl: true, mode: 'list', value: tableId, cachedResultName: 'Telegram Worker Gate' },
    matchType: 'allConditions', filters: { conditions: [{ keyName: 'id', condition: 'eq', keyValue: String(rowId) }, { keyName: 'owner', condition: 'eq', keyValue: owner }] },
    columns: { mappingMode: 'defineBelow', value: { owner: '', acquired_at: null } }, options: {} };
}

function gateRuntime(body) {
  return `${inspectGate.toString()}\n${releaseConfirmed.toString()}\n${body}`;
}

module.exports = { inspectGate, releaseConfirmed, acquireParameters, releaseParameters, gateRuntime };
