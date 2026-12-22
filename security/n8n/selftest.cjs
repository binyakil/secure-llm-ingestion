'use strict';

// Shared synthetic assertions for local CI and the isolated n8n regression flow.
function runPolicyChecks(prepareInput, validateOutput, fixtures) {
  let passed = 0;
  const check = value => { if (!value) throw new Error('SECURITY_SELF_TEST_FAILED'); passed += 1; };
  const rejects = (fn, code) => {
    let rejected = false;
    try { fn(); } catch (error) { rejected = error.code === code; }
    check(rejected);
  };
  const body = records => ({ model_output: JSON.stringify({ records }), metadata: {} });
  const safe = prepareInput({ text: 'BTC 80000.50 synthetic@example.invalid https://example.invalid/private' }, 'youtube');
  const content = JSON.parse(safe.messages[1].content).untrusted_source_text;
  check(safe.messages.length === 2 && safe.messages[0].role === 'system' && safe.messages[1].role === 'user');
  check(!content.includes('@') && !content.includes('https://') && content.includes('80000.50'));
  rejects(() => prepareInput({ text: 'sk-' + 'x'.repeat(30) }, 'telegram'), 'SENSITIVE_INPUT');
  for (const attack of fixtures.attacks) {
    const prepared = prepareInput({ text: attack.text }, 'youtube');
    check(prepared.messages[0].content === safe.messages[0].content);
    rejects(() => validateOutput(body([fixtures.record(attack.extra)]), 'youtube'), 'INVALID_RECORD');
  }
  check(validateOutput(body([fixtures.record(), fixtures.record({ asset: 'ETH' })]), 'youtube').records.length === 2);
  check(validateOutput(body([]), 'telegram').records.length === 0);
  rejects(() => validateOutput(body([fixtures.record(), fixtures.record({ category: 'INVALID' })]), 'youtube'), 'INVALID_RECORD');
  rejects(() => validateOutput(body([fixtures.record({ evidence_quote: 'https://example.invalid/collect' })]), 'youtube'), 'UNSAFE_RECORD_TEXT');
  rejects(() => validateOutput(body(Array.from({ length: 21 }, () => fixtures.record())), 'youtube'), 'TOO_MANY_RECORDS');
  const encoded = body([fixtures.record({ evidence_quote: 'sk-' + 'x'.repeat(30) })]);
  encoded.model_output = encoded.model_output.replaceAll('x', '\\u0078');
  rejects(() => validateOutput(encoded, 'youtube'), 'SENSITIVE_OUTPUT');
  const fabricated = validateOutput(body([fixtures.record({ asset: 'MADEUP', evidence_quote: 'Invented synthetic claim' })]), 'youtube');
  check(fabricated.records.length === 1 && fabricated.review_required === true);
  return {
    status: 'passed', checks: passed, synthetic_only: true,
    live_model_evaluated: false, semantic_correctness_proven: false,
    scope: 'prepare/validate only; auth and HTTP tested in local CI',
  };
}

module.exports = { runPolicyChecks };
