'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { validateClaimEvidence, evidenceNodeCode, evidenceChoices, validateTelegramEvidenceSupport, modelTextOutput } = require('./evidence.cjs');
const item = quote => ({ json: { evidence_quote: quote } });

test('shared model output decoding ignores non-message prefixes and rejects incomplete or ambiguous output', () => {
  const body = { records: [] };
  assert.equal(modelTextOutput({ output: [{ type: 'reasoning' }, { type: 'message', content: [{ type: 'output_text', text: body }] }] }), body);
  assert.throws(() => modelTextOutput({ status: 'incomplete', output: [{ content: [{ text: body }] }] }), /INVALID_MODEL_OUTPUT/);
  assert.throws(() => modelTextOutput({ output: [{ content: [{ text: body }, { text: body }] }] }), /INVALID_MODEL_OUTPUT/);
});

test('overlapping Telegram choices preserve cross-boundary clauses while default choices stay unchanged', () => {
  const text = 'Context '.repeat(18) + 'Do not short ETH.';
  assert.deepEqual(evidenceChoices(text), ['Context '.repeat(18) + 'Do not', 'short ETH.']);
  const choices = evidenceChoices(text, { overlap: true });
  assert(choices.includes('Do not short ETH.'));
  for (const quote of choices) {
    assert(quote.split(/\s+/u).length <= 20);
    validateClaimEvidence([item(quote)], () => text);
  }
  const sequence = 'Context '.repeat(18) + 'we can get an impulse up but it can easily be sold into';
  assert(evidenceChoices(sequence, { overlap: true }).includes('we can get an impulse up but it can easily be sold into'));
  assert.throws(() => evidenceChoices(Array.from({ length: 250 }, (_, i) => `word${i}`).join(' '), { overlap: true }), /EVIDENCE_CHOICES_LIMIT/);
});

test('cross-sentence choices can support an asset and its adjacent position together', () => {
  const text = 'BTC is the asset here. I remain spot long since May.';
  const previousChoices = ['BTC is the asset here.', 'is the asset here.', 'I remain spot long since May.', 'remain spot long since May.', 'spot long since May.'];
  assert.deepEqual(evidenceChoices(text, { overlap: true }), previousChoices);
  assert.deepEqual(evidenceChoices(text), ['BTC is the asset here.', 'I remain spot long since May.']);
  const choices = evidenceChoices(text, { overlap: true, crossSentence: true });
  assert(choices.includes(text));
  for (const quote of choices) {
    assert(quote.split(/\s+/u).length <= 20);
    assert(quote.length <= 500);
    validateClaimEvidence([item(quote)], () => text);
  }
  const manySentences = Array.from({ length: 150 }, (_, i) => `word${i}.`).join(' ');
  assert.equal(evidenceChoices(manySentences, { overlap: true }).length, 150);
  assert.throws(() => evidenceChoices(manySentences, { overlap: true, crossSentence: true }), /EVIDENCE_CHOICES_LIMIT/);
});

test('explicit first-person long and short positions do not require a holding verb', () => {
  const position = { asset: 'BTC', claim_type: 'POSITION', direction: 'LONG', conditions: 'Reported current BTC position.' };
  for (const [quote, direction] of [['I am long BTC.', 'LONG'], ["I'm spot long BTC.", 'LONG'], ['We are still long BTC.', 'LONG'], ['We’re short BTC.', 'SHORT']]) {
    assert.doesNotThrow(() => validateTelegramEvidenceSupport([{ ...position, direction, evidence_quote: quote }]));
  }
  for (const quote of ['BTC could be a good long.', 'Should I be long BTC?', 'I am not long BTC.']) {
    assert.throws(() => validateTelegramEvidenceSupport([{ ...position, evidence_quote: quote }]), /INVALID_EVIDENCE_SUPPORT/);
  }
});

test('narrow support guards reject omitted subjects, position actions, negation and forecast stages', () => {
  const base = { asset: 'ETH', claim_type: 'RECOMMENDATION', direction: null, conditions: 'Advice against shorting ETH.', macro_condition: null };
  assert.throws(() => validateTelegramEvidenceSupport([{ ...base, evidence_quote: 'short ETH.' }]), /INVALID_EVIDENCE_SUPPORT/);
  assert.doesNotThrow(() => validateTelegramEvidenceSupport([{ ...base, evidence_quote: 'Do not short ETH.' }]));
  assert.throws(() => validateTelegramEvidenceSupport([{ ...base, direction: 'SHORT', evidence_quote: 'Do not short ETH.' }]), /INVALID_EVIDENCE_SUPPORT/);
  assert.throws(() => validateTelegramEvidenceSupport([{ ...base, asset: 'ADA', direction: 'LONG', conditions: 'Buy ADA.', evidence_quote: 'Buy BTC and then these alts.' }]), /INVALID_EVIDENCE_SUPPORT/);
  const position = { ...base, asset: 'BTC', claim_type: 'POSITION', direction: 'LONG', conditions: 'Existing BTC position held since July.' };
  assert.throws(() => validateTelegramEvidenceSupport([{ ...position, evidence_quote: 'BTC since July.' }]), /INVALID_EVIDENCE_SUPPORT/);
  assert.doesNotThrow(() => validateTelegramEvidenceSupport([{ ...position, evidence_quote: 'I remain spot long Bitcoin since July.' }]));
  const scenario = { ...base, asset: null, claim_type: 'CONDITIONAL_FORECAST', conditions: 'Possible impulse up then sold lower.' };
  assert.throws(() => validateTelegramEvidenceSupport([{ ...scenario, evidence_quote: 'can be sold into on earnings risk' }]), /INVALID_EVIDENCE_SUPPORT/);
  assert.doesNotThrow(() => validateTelegramEvidenceSupport([{ ...scenario, evidence_quote: 'impulse up but easily sold into' }]));
});

test('opt-in sell-action support distinguishes target labels from explicit instructions', () => {
  const base={asset:'ADA',claim_type:'RECOMMENDATION',direction:'SELL',conditions:'Sell ADA now.'};
  for(const evidence_quote of ['TP2 on ADA now.','ADA target 3 hit.']) {
    assert.throws(()=>validateTelegramEvidenceSupport([{...base,evidence_quote}],{requireSellAction:true}),/INVALID_EVIDENCE_SUPPORT/);
    assert.doesNotThrow(()=>validateTelegramEvidenceSupport([{...base,evidence_quote}]));
    assert.doesNotThrow(()=>validateTelegramEvidenceSupport([{...base,claim_type:'OBSERVATION',direction:null,evidence_quote}],{requireSellAction:true}));
  }
  for(const evidence_quote of ['Sell ADA now.','Take partial profit on ADA now.','Reduce ADA exposure.','Close ADA position.']) {
    assert.doesNotThrow(()=>validateTelegramEvidenceSupport([{...base,evidence_quote}],{requireSellAction:true}));
  }
});

test('verbatim excerpts permit case and whitespace differences while retaining original data', () => {
  const inputs = [item('Synthetic\nmarket scenario')];
  const output = validateClaimEvidence(inputs, () => 'A SYNTHETIC  market scenario is described.');
  assert.equal(output[0].json, inputs[0].json);
  assert.deepEqual(output[0].pairedItem, { item: 0 });
});

test('a paraphrase or omitted negation rejects the batch', () => {
  for (const quote of ['The scenario is certain.', 'The scenario is likely.']) {
    assert.throws(() => validateClaimEvidence([item(quote)], () => 'The scenario is not likely.'),
      /^Error: UNSUPPORTED_EVIDENCE_QUOTE$/);
  }
});

test('a quote from another video cannot substantiate the current claim', () => {
  const inputs = [item('First synthetic scenario.'), item('First synthetic scenario.')];
  const sources = ['First synthetic scenario.', 'Second synthetic scenario.'];
  assert.throws(() => validateClaimEvidence(inputs, index => sources[index]),
    /^Error: UNSUPPORTED_EVIDENCE_QUOTE$/);
});

test('missing quotes, missing source text and excerpts exceeding the prompt limit are rejected', () => {
  assert.throws(() => validateClaimEvidence([item(null)], () => 'Synthetic source'), /EVIDENCE_QUOTE_REQUIRED/);
  assert.throws(() => validateClaimEvidence([item('Synthetic')], () => null), /SOURCE_TEXT_REQUIRED/);
  const quote = Array(21).fill('synthetic').join(' ');
  assert.throws(() => validateClaimEvidence([item(quote)], () => quote), /EVIDENCE_QUOTE_TOO_LONG/);
});

test('empty records require no source lookup', () => {
  assert.deepEqual(validateClaimEvidence([], () => { throw new Error('unexpected source lookup'); }), []);
});

test('the actual n8n adapter resolves the transcript linked to each input', () => {
  const seen = [];
  const output = vm.runInNewContext(`(function () { ${evidenceNodeCode()} })()`, {
    $input: { all: () => [item('First scenario.'), item('Second scenario.')] },
    $: name => {
      assert.equal(name, 'Require transcript');
      return { itemMatching: index => {
        seen.push(index);
        return { json: { content: index === 0 ? 'First scenario.' : 'Second scenario.' } };
      } };
    },
  });
  assert.deepEqual(seen, [0, 1]);
  assert.equal(output[1].pairedItem.item, 1);
});
