import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { readFile } from 'node:fs/promises';
import { buildSelftest } from './n8n/build-selftest.mjs';
import harness from './n8n/selftest.cjs';
import fixtures from './fixtures.cjs';
import { prepareInput, validateOutput } from './pipeline-policy.mjs';

test('n8n regression bundle uses the current policy and passes without Node, credentials or network access', async () => {
  const { runtime, code } = await buildSelftest();
  const result = runInNewContext(`(function () { ${runtime} })()`, Object.create(null), { timeout: 1_000 });
  const expected = harness.runPolicyChecks(prepareInput, validateOutput, fixtures);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), [{ json: expected }]);
  assert.equal(await readFile(new URL('./n8n/selftest.sdk.js', import.meta.url), 'utf8'), code);
  assert.ok(!runtime.includes('require('));
  assert.ok(!runtime.includes('fetch('));
});
