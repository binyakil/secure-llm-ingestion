import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { selectWork, initializeWork, identityOf, prepareExtraction, acceptExtraction, deliveryOf, reportWork, wholeSourceComplete, airtableFields } from './telegram-worker.mjs';
import { MODEL_SCHEMA } from '../security/pipeline-policy.mjs';
import validator from '../security/record-validator.cjs';

const source = (text, extra = {}) => ({ source:'Telegram', source_id:'telegram:examplefeed:3', source_author:'ExampleFeed',
  source_url:'https://t.me/ExampleFeed/3', source_published_at:'2026-01-01T00:00:00Z', content_revision:'c'.repeat(64),
  text, photo_urls:'[]', has_unsupported_media:false, ...extra });
const record = (quote, extra = {}) => ({ source:'Telegram',category:'SIGNAL',claim_type:'CONDITIONAL_FORECAST',time_horizon:'1W',asset:'BTC',direction:null,
  entry_price:null,take_profit:null,stop_loss:null,conditions:'Alternative BTC range next week.',macro_condition:null,evidence_quote:quote,...extra });
function start(snapshot, version) {
  return prepareExtraction(initializeWork(selectWork([snapshot],[],version),createHash('sha256').update(identityOf(snapshot,version)).digest('hex'),version));
}
const savedCopy = value => JSON.parse(JSON.stringify(value));

test('subject context is separately grounded review evidence and never a canonical record field', () => {
  const work=start(source('BTC is the subject. Otherwise I expect a range next week.'));
  const props=work.model_schema.properties.records.items.properties;
  assert.deepEqual(props.subject_context_quote.enum,props.evidence_quote.enum);
  assert(work.model_schema.properties.records.items.required.includes('subject_context_quote'));
  assert.equal(MODEL_SCHEMA.properties.records.items.properties.subject_context_quote,undefined);
  assert(!validator.RECORD_FIELDS.includes('subject_context_quote'));
  const choices=JSON.parse(work.model_messages[1].content).untrusted_quote_choices;
  const principal=choices.find(q=>q.text==='Otherwise I expect a range next week.').id;
  const subject=choices.find(q=>q.text==='BTC is the subject.').id;
  const result=acceptExtraction(work,{records:[record(principal,{subject_context_quote:subject})]});
  const manifest=JSON.parse(result.manifest_json), candidate=manifest.deferred_records[0];
  assert.equal(result.state,'deferred');
  assert.equal(result.expected_count,0);
  assert.equal(candidate.reason,'CONTEXT_BINDING_REVIEW');
  assert.equal(candidate.record.evidence_quote,'Otherwise I expect a range next week.');
  assert.equal(candidate.subject_context_quote,'BTC is the subject.');
  assert.equal(candidate.record.subject_context_quote,undefined);
  assert.equal(candidate.record.claim_key,undefined);
  assert.equal(airtableFields(candidate.record).subject_context_quote,undefined);
  assert.equal(deliveryOf(result).has_claim,false);
  assert.equal(reportWork(result).text_review_required,true);
});

test('context excerpts receive the same bounds, grounding and sensitive-content policy', () => {
  const work=start(source('BTC is the subject. Otherwise I expect a range next week.'));
  const base=record('Otherwise I expect a range next week.');
  for(const [context,code] of [[{},'INVALID_SUBJECT_CONTEXT'],['','INVALID_SUBJECT_CONTEXT'],['Q999','UNSUPPORTED_EVIDENCE_QUOTE'],
    ['ETH is not in this source.','UNSUPPORTED_EVIDENCE_QUOTE'],[Array(21).fill('word').join(' '),'EVIDENCE_QUOTE_TOO_LONG'],
    [['sk','proj','A'.repeat(40)].join('-'),'SENSITIVE_OUTPUT'],['x'.repeat(66000),'OUTPUT_TOO_LARGE']]) {
    const result=acceptExtraction(work,{records:[{...base,subject_context_quote:context}]});
    assert.equal(result.state,'extraction_failed');
    assert.equal(result.error_code,code);
    assert.equal(result.manifest_json,'');
  }
  const unknown=acceptExtraction(work,{records:[{...base,subject_context_quote:'BTC is the subject.',unexpected:'extra'}]});
  assert.equal(unknown.error_code,'INVALID_RECORD');
});

test('shadowed sensitive fields cannot disappear during model-only metadata normalization', () => {
  const marker=['sk','proj','A'.repeat(40)].join('-');
  const encoded='"'+[...marker].map(c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0')).join('')+'"';
  const observation=record('BTC rose.',{category:'MACRO_CONTEXT',claim_type:'OBSERVATION',time_horizon:'UNSPECIFIED',conditions:null});
  for(const version of ['telegram-text-v13','telegram-text-v14','telegram-text-v15']) {
    const work=start(source('BTC rose.'),version);
    for(const key of ['conditions','subject_context_quote']) for(const value of [JSON.stringify(marker),encoded]) {
      const plain=JSON.stringify({...observation,subject_context_quote:null});
      const body='{"records":['+plain.replace(`"${key}":null`,`"${key}":${value},"${key}":null`)+']}';
      const result=acceptExtraction(work,{text:body});
      assert.equal(result.state,'extraction_failed');
      assert.equal(result.error_code,'SENSITIVE_OUTPUT');
      assert.equal(result.manifest_json,'');
      assert.equal(deliveryOf(result).has_claim,false);
    }
  }
});

test('escaped credential-label whitespace cannot produce a delivery plan', () => {
  const observation=record('BTC rose.',{category:'MACRO_CONTEXT',claim_type:'OBSERVATION',time_horizon:'UNSPECIFIED',conditions:null});
  for(const version of ['telegram-text-v13','telegram-text-v14','telegram-text-v15']) {
    const work=start(source('BTC rose.'),version);
    for(const suffix of ['\\u0009','\\u000a','\\u000d','\\t','\\n','\\r']) {
      const raw='{"records":[{"pass\\u0077ord'+suffix+'":"synthetic-value"}],"records":['+JSON.stringify(observation)+']}';
      const result=acceptExtraction(work,{text:raw});
      assert.equal(result.state,'extraction_failed');
      assert.equal(result.error_code,'SENSITIVE_OUTPUT');
      assert.equal(result.manifest_json,'');
      assert.equal(deliveryOf(result).has_claim,false);
    }
  }
});

test('subject context cannot supply a missing principal action or a different asset', () => {
  const work=start(source('I hold BTC. More details later. ETH is mentioned elsewhere.'));
  for(const r of [record('More details later.',{claim_type:'POSITION',direction:'LONG',subject_context_quote:'I hold BTC.'}),
    record('More details later.',{subject_context_quote:'ETH is mentioned elsewhere.'})]) {
    const result=acceptExtraction(work,{records:[r]});
    assert.equal(result.state,'deferred');
    assert.equal(JSON.parse(result.manifest_json).deferred_records[0].reason,'EVIDENCE_SUPPORT_REVIEW');
    assert.equal(deliveryOf(result).has_claim,false);
  }
});

test('a new mixed text result holds every claim and does not starve unrelated queue work', () => {
  const s=source('Buy BTC on a dip. Waiting for higher or lower prices before trading.');
  const held=acceptExtraction(start(s),{records:[record('Buy BTC on a dip.',{claim_type:'RECOMMENDATION',direction:'LONG',time_horizon:'UNSPECIFIED'}),
    record('Waiting for higher or lower prices before trading.',{category:'MACRO_CONTEXT',claim_type:'OBSERVATION',time_horizon:'UNSPECIFIED'})]});
  assert.equal(held.state,'deferred');
  assert.equal(held.expected_count,1);
  assert.equal(JSON.parse(held.manifest_json).records.length,1);
  assert.equal(deliveryOf(savedCopy(held)).has_claim,false);
  assert.equal(prepareExtraction(savedCopy(held)).needs_model,false);
  assert.equal(wholeSourceComplete(held),false);
  const next=source('Another BTC observation.',{source_id:'telegram:examplefeed:4',source_url:'https://t.me/ExampleFeed/4',content_revision:'d'.repeat(64)});
  assert.equal(selectWork([s,next],[held]).snapshot.source_id,next.source_id);
  const inconsistent={...held,state:'ready'};
  assert.equal(deliveryOf(inconsistent).has_claim,false);
  assert.equal(deliveryOf(inconsistent).needs_write,false);
  assert.equal(selectWork([s,next],[inconsistent]).snapshot.source_id,next.source_id);
  const broken={...inconsistent,manifest_json:JSON.stringify({...JSON.parse(held.manifest_json),deferred_records:{}})};
  assert.throws(()=>deliveryOf(broken),/INVALID_SAVED_MANIFEST/);
});

test('legacy partial delivery and media-only deferral remain distinct from a text-review hold', () => {
  const s=source('Buy BTC on a dip. Otherwise I expect a range next week.');
  const records=[record('Buy BTC on a dip.',{claim_type:'RECOMMENDATION',direction:'LONG',time_horizon:'UNSPECIFIED'}),record('Otherwise I expect a range next week.')];
  const legacy=acceptExtraction(start(s,'telegram-text-v12'),{records});
  assert.equal(legacy.state,'ready');
  assert.equal(deliveryOf(legacy).has_claim,true);
  assert.equal(reportWork(legacy).text_review_required,false);
  const media=acceptExtraction(start(source('Buy BTC on a dip.',{photo_urls:'["https://example.invalid/chart"]'})),{records:[records[0]]});
  assert.equal(media.media_state,'deferred');
  assert.equal(media.state,'ready');
  assert.equal(deliveryOf(media).has_claim,true);
  assert.equal(wholeSourceComplete(media),false);
  const oldContext=acceptExtraction(start(s,'telegram-text-v12'),{records:[{...records[1],subject_context_quote:'Buy BTC on a dip.'}]});
  assert.equal(oldContext.error_code,'INVALID_RECORD');
});
