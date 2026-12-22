import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const read = name => readFile(new URL(`../${name}`, import.meta.url), 'utf8');
const removeExports = text => text.replace(/^export /gm, '');
const wrapCommonJS = (name, code) => `const ${name} = (() => { const module = { exports: {} };\n${code}\nreturn module.exports; })();\n`;

export async function buildSelftest() {
  const [validator, errors, sensitive, policy, fixtures, harness] = await Promise.all([
    read('record-validator.cjs'), read('errors.mjs'), read('sensitive-data.mjs'),
    read('pipeline-policy.mjs'), read('fixtures.cjs'), read('n8n/selftest.cjs'),
  ]);
  // A portable UTF-8 byte counter keeps this bundle independent of Node globals.
  const runtime = `'use strict';\ntry {\nconst Buffer = { byteLength(text) { let bytes = 0; for (const char of text) { const point = char.codePointAt(0); bytes += point < 128 ? 1 : point < 2048 ? 2 : point < 65536 ? 3 : 4; } return bytes; } };\n` +
    wrapCommonJS('validator', validator) + removeExports(errors) + '\n' + removeExports(sensitive) + '\n' +
    removeExports(policy.replace(/^import .*;\n/gm, '')) + '\n' + wrapCommonJS('fixtures', fixtures) + wrapCommonJS('harness', harness) +
    `return [{ json: harness.runPolicyChecks(prepareInput, validateOutput, fixtures) }];\n} catch { throw new Error('SECURITY_SELF_TEST_FAILED'); }\n`;
  const sample = { status: 'passed', checks: 22, synthetic_only: true, live_model_evaluated: false, semantic_correctness_proven: false, scope: 'prepare/validate only; auth and HTTP tested in local CI' };
  const code = `const manualStart = trigger({ type: 'n8n-nodes-base.manualTrigger', version: 1, config: { name: 'Run synthetic security checks' }, output: [{ json: {} }] });\n` +
    `const securityChecks = node({ type: 'n8n-nodes-base.code', version: 2, config: { name: 'Check secure pipeline boundaries', parameters: { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: ${JSON.stringify(runtime)} }, onError: 'stopWorkflow', alwaysOutputData: false }, output: [{ json: ${JSON.stringify(sample)} }] });\n` +
    `export default workflow('secure-ai-pipeline-regression', 'Secure AI Pipeline - Regression (synthetic)').add(manualStart).to(securityChecks);\n`;
  return { runtime, code };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { code } = await buildSelftest();
    await writeFile(new URL('./selftest.sdk.js', import.meta.url), code);
    process.stdout.write('Synthetic n8n regression workflow generated from the tested security modules.\n');
  } catch { process.stderr.write('N8N_SELFTEST_BUILD_FAILED\n'); process.exitCode = 1; }
}
