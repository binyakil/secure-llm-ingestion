import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {createHash} from 'node:crypto';
import {initializeWork,selectWork,prepareExtraction,acceptExtraction,deliveryOf,wholeSourceComplete,
  proposeTelegramReview,confirmTelegramReview,parseTelegramReview} from './telegram-worker.mjs';
import {workerRuntime} from './n8n-builders.mjs';
import {buildTelegramReview} from './telegram-review-n8n.mjs';

const snapshot=text=>({source:'Telegram',source_id:'telegram:examplefeed:1',source_author:'ExampleFeed',source_url:'https://t.me/ExampleFeed/1',source_published_at:'2026-01-01T00:00:00Z',content_revision:'b'.repeat(64),text,photo_urls:'[]',has_unsupported_media:false});
const start=text=>prepareExtraction(initializeWork(selectWork([snapshot(text)],[]),'a'.repeat(64)));
const record=(quote,extra={})=>({source:'Telegram',category:'MACRO_CONTEXT',claim_type:'OBSERVATION',time_horizon:'UNSPECIFIED',asset:'BTC',direction:null,entry_price:null,take_profit:null,stop_loss:null,macro_condition:'BTC observation.',conditions:null,evidence_quote:quote,...extra});
const request=(work,extra={})=>JSON.stringify({work_id:work.work_id,expected_content_revision:work.content_revision,expected_manifest_json:work.manifest_json,review_id:'synthetic-1',action:'approve_records',reviewed_by:'Synthetic reviewer',reviewed_at:'2026-01-01T12:00:00Z',reason:'Source and each assertion checked.',records:null,...extra});
const persist=proposal=>Object.fromEntries(Object.entries(JSON.parse(JSON.stringify(proposal))).filter(([key])=>!['review_pending','needs_review_save','review_before_manifest','review_before_state'].includes(key)));

test('reviewed v15 work resumes through v17 selection with its original identity',async()=>{
  const s=snapshot('BTC rose.'),version='telegram-text-v15';
  const id=createHash('sha256').update(JSON.stringify([s.source_id,s.content_revision,version])).digest('hex');
  const old=acceptExtraction(prepareExtraction(initializeWork(selectWork([s],[],version),id,version)),{records:[record(s.text)]});
  assert.equal(selectWork([s],[old]).has_work,false);
  const proposal=proposeTelegramReview(old,request(old)),saved=confirmTelegramReview(proposal,[persist(proposal)]);
  const selection=selectWork([s],[saved]);
  assert.equal(selection.has_work,true);assert.equal(selection.work_identity,JSON.stringify([s.source_id,s.content_revision,version]));
  const hashed=createHash('sha256').update(selection.work_identity).digest('hex');
  const resumed=prepareExtraction(initializeWork(selection,hashed));
  assert.equal(resumed.needs_model,false);assert.equal(resumed.extractor_version,version);assert.equal(deliveryOf(resumed).claim.claim_key,`${id}:1`);
  const runtime=await workerRuntime('const selection=selectWork([source],[saved]); const work=prepareExtraction(initializeWork(selection,hashed)); return {identity:selection.work_identity,needs_model:work.needs_model,claim:deliveryOf(work).claim};');
  const portable=vm.runInNewContext(`(function(){${runtime}})()`,{source:s,saved,hashed});
  assert.equal(portable.identity,selection.work_identity);assert.equal(portable.needs_model,false);assert.equal(portable.claim.claim_key,`${id}:1`);
});

test('manifest-only review saves require a conditional repair before confirmation',()=>{
  const work=acceptExtraction(start('Buy BTC on a dip. Otherwise I expect a range next week.'),{records:[record('Otherwise I expect a range next week.',{category:'SIGNAL',claim_type:'CONDITIONAL_FORECAST',time_horizon:'1W',macro_condition:null,conditions:'Otherwise BTC range next week.',subject_context_quote:'Buy BTC on a dip.'})]});
  const req=request(work),proposal=proposeTelegramReview(work,req);
  const partial={...work,manifest_json:proposal.manifest_json};
  const repair=proposeTelegramReview(partial,req);
  assert.equal(repair.needs_review_save,true);assert.equal(repair.review_pending,true);
  assert.equal(repair.state,'ready');assert.equal(repair.expected_count,1);
  assert.equal(repair.review_before_state,'deferred');assert.equal(repair.review_before_count,0);
  assert.equal(deliveryOf(repair).has_claim,false);
  assert.throws(()=>confirmTelegramReview(repair,[partial]),/REVIEW_SAVE_NOT_CONFIRMED/);
  const saved=confirmTelegramReview(repair,[persist(repair)]);
  assert.equal(proposeTelegramReview(saved,req).needs_review_save,false);assert.equal(deliveryOf(saved).has_claim,true);
  for(const stale of [{...saved,state:'deferred'},{...saved,expected_count:0},{...saved,error_code:'SYNTHETIC_PENDING'}]){
    assert.equal(deliveryOf(stale).has_claim,false);
    assert.equal(proposeTelegramReview(stale,req).needs_review_save,true);
    assert.throws(()=>confirmTelegramReview(stale,[stale]),/REVIEW_SAVE_NOT_CONFIRMED/);
  }
  assert.throws(()=>proposeTelegramReview({...saved,delivery_attempts:1,expected_count:0},req),/REVIEW_STATE_CONFLICT/);
  const nonempty=acceptExtraction(start('BTC rose.'),{records:[record('BTC rose.')]});
  const emptyReq=request(nonempty,{action:'replace_records',records:[]}),emptyProposal=proposeTelegramReview(nonempty,emptyReq);
  const emptyPartial={...nonempty,manifest_json:emptyProposal.manifest_json};
  assert.equal(wholeSourceComplete(emptyPartial),false);
  const emptyRepair=proposeTelegramReview(emptyPartial,emptyReq);
  assert.equal(emptyRepair.needs_review_save,true);assert.equal(emptyRepair.expected_count,0);assert.equal(emptyRepair.state,'empty');
  assert.equal(wholeSourceComplete(confirmTelegramReview(emptyRepair,[persist(emptyRepair)])),true);
});

test('review selection holds incomplete approvals and rejects another version already entering delivery',()=>{
  const s=snapshot('BTC rose.'),id='a'.repeat(64),version='telegram-text-v15';
  const old=acceptExtraction(prepareExtraction(initializeWork(selectWork([s],[],version),id,version)),{records:[record(s.text)]});
  const p=proposeTelegramReview(old,request(old)),saved=confirmTelegramReview(p,[persist(p)]);
  for(const stale of [{...saved,state:'deferred'},{...saved,expected_count:0}]) assert.equal(selectWork([s],[stale]).has_work,false);
  const newer=acceptExtraction(start(s.text),{records:[record(s.text)]});newer.work_id='c'.repeat(64);
  assert.equal(selectWork([s],[newer,saved]).saved.work_id,id);
  assert.throws(()=>selectWork([s],[{...newer,delivery_attempts:1},saved]),/REVIEWED_WORK_CONFLICT/);
});

test('generated review replay repairs partial columns before reporting review_saved',async()=>{
  const text='Buy BTC on a dip. Otherwise I expect a range next week.';
  const work=acceptExtraction(start(text),{records:[record('Otherwise I expect a range next week.',{category:'SIGNAL',claim_type:'CONDITIONAL_FORECAST',time_horizon:'1W',macro_condition:null,conditions:'Otherwise BTC range next week.',subject_context_quote:'Buy BTC on a dip.'})]});
  const req=request(work),original=proposeTelegramReview(work,req),fields=['manifest_json','state','expected_count','error_code'];
  const built=await buildTelegramReview({workTableId:'synthetic-work',queueId:'synthetic-queue',gateTableId:'synthetic-gate',gateRowId:1,requestJson:req});
  const nodes=Object.fromEntries(built.nodes.map(n=>[n.key,n]));
  const scripts=Object.fromEntries(built.nodes.filter(n=>n.type==='n8n-nodes-base.code').map(n=>[n.key,new vm.Script(`(function(){${n.config.parameters.jsCode}})()`)]));
  for(let mask=1;mask<16;mask++){
    const output={},partial={...work,...Object.fromEntries(fields.filter((f,i)=>mask&(1<<i)).map(f=>[f,original[f]]))};
    const run=(key,rows)=>{
      const result=scripts[key].runInNewContext({$input:{first:()=>({json:rows[0]}),all:()=>rows.map(json=>({json}))},$:(name)=>({first:()=>({json:output[name]})})})[0].json;
      output[nodes[key].config.name]=result;return JSON.parse(JSON.stringify(result));
    };
    run('parse',[{request_json:req}]);const proposal=run('propose',[partial]);
    const complete=fields.every(f=>partial[f]===original[f]);
    assert.equal(proposal.needs_review_save,!complete);
    if(!complete){assert.throws(()=>run('confirm',[partial]),/REVIEW_SAVE_NOT_CONFIRMED/);assert.equal(deliveryOf(proposal).has_claim,false);}
    const expr=s=>vm.runInNewContext(s.slice(3,-2),{$:name=>({first:()=>({json:output[name]})})});
    const save=nodes.save.config.parameters;
    if(proposal.needs_review_save)assert(save.filters.conditions.every(c=>(partial[c.keyName]??'')===(expr(c.keyValue)??'')));
    const stored=proposal.needs_review_save?{...partial,...Object.fromEntries(Object.entries(save.columns.value).map(([k,v])=>[k,expr(v)]))}:partial;
    assert.equal(run('confirm',[stored]).state,'ready');assert.equal(run('report',[stored]).status,'review_saved');
    assert.equal(stored.expected_count,1);assert.equal(stored.manifest_json,original.manifest_json);
  }
});

test('compound style advice is held without excluding concrete conditional trade advice',()=>{
  for(const text of ['Stay patient, and take only selective futures trades.','Stay patient and take only selective futures trades.','Take very selective perp trades and be patient.','Be patient, stay calm and be selective.','Stay patient & be selective with leverage.']){
    const saved=acceptExtraction(start(text),{records:[record(text,{asset:null,category:'SIGNAL',claim_type:'RECOMMENDATION',macro_condition:null,conditions:'Selective trading and patience advice.'})]});
    assert.equal(saved.state,'deferred');assert.equal(JSON.parse(saved.manifest_json).deferred_records[0].reason,'SELECTION_POLICY_REVIEW');
    assert.equal(deliveryOf(saved).has_claim,false);
  }
  for(const text of ['Stay patient and buy BTC below 100.','Stay patient, and buy BTC below 100.']){
    const saved=acceptExtraction(start(text),{records:[record(text,{category:'SIGNAL',claim_type:'RECOMMENDATION',direction:'LONG',macro_condition:null,conditions:'Wait for BTC below 100 before buying.'})]});
    assert.equal(deliveryOf(saved).has_claim,true);
  }
});

test('asset-first target markers cannot become forecasts, positions or price fields',()=>{
  for(const text of ['ADA — TP2 now.','ADA – TP2 now.','ADA—TP2 now.','ADA–TP2 now.','ADA/TP2 now.','ADA / TP2 now.','ADA TP2 now.','ADA: TP2 now.','ADA:TP2 now.','ADA target 2 hit.']){
    for(const extra of [{category:'SIGNAL',claim_type:'FORECAST',direction:'LONG'},{category:'SIGNAL',claim_type:'POSITION',direction:'LONG'},{take_profit:2}]){
      const saved=acceptExtraction(start(text),{records:[record(text,{asset:'ADA',...extra})]});
      assert.equal(saved.state,'deferred');assert.equal(JSON.parse(saved.manifest_json).deferred_records[0].reason,'TARGET_STAGE_REVIEW');
      assert.equal(deliveryOf(saved).has_claim,false);
    }
    const observation=acceptExtraction(start(text),{records:[record(text,{asset:'ADA',macro_condition:'Second target-stage update.'})]});
    assert.equal(observation.state,'ready');assert.equal(JSON.parse(observation.manifest_json).records[0].evidence_quote,text);
  }
  for(const text of ['Sell ADA now after TP2.','ADA — TP2 hit; take partial profits now.','ADA TP2 hit; take partial profits now.','ADA TP2 hit; trim exposure now.'])
    assert.equal(deliveryOf(acceptExtraction(start(text),{records:[record(text,{asset:'ADA',category:'SIGNAL',claim_type:'RECOMMENDATION',direction:'SELL',conditions:'Explicit sell instruction.'})]})).has_claim,true);
});

test('portable guards hold punctuated style advice and separated targets before delivery',async()=>{
  const runtime=await workerRuntime(`const work=prepareExtraction(initializeWork(selectWork([source],[]),'${'a'.repeat(64)}'));
const saved=acceptExtraction(work,{records:[candidate]});return {state:saved.state,plan:deliveryOf(saved).has_claim,manifest:JSON.parse(saved.manifest_json)};`);
  for(const text of ['Stay patient, and take only selective futures trades.','ADA — TP2 now.','ADA – TP2 now.','ADA/TP2 now.']){
    const style=text.startsWith('Stay');
    const candidate=record(text,{asset:style?null:'ADA',category:'SIGNAL',claim_type:style?'RECOMMENDATION':'FORECAST',direction:style?null:'LONG',conditions:'Synthetic candidate.'});
    const result=vm.runInNewContext(`(function(){${runtime}})()`,{source:snapshot(text),candidate});
    assert.equal(result.state,'deferred');assert.equal(result.plan,false);
    assert.equal(result.manifest.deferred_records[0].reason,style?'SELECTION_POLICY_REVIEW':'TARGET_STAGE_REVIEW');
  }
});

test('v17 holds target-stage misclassification, style-only extras and missing historical entry',()=>{
  const target=start('TP2 on ADA now.');
  for(const extra of [{claim_type:'RECOMMENDATION',category:'SIGNAL',direction:'SELL'}, {claim_type:'FORECAST',category:'SIGNAL'}, {take_profit:2}]){
    const held=acceptExtraction(target,{records:[record('TP2 on ADA now.',{asset:'ADA',...extra})]});
    assert.equal(JSON.parse(held.manifest_json).deferred_records[0].reason,'TARGET_STAGE_REVIEW');
    assert.equal(deliveryOf(held).has_claim,false);
  }
  assert.equal(acceptExtraction(target,{records:[record('TP2 on ADA now.',{asset:'ADA',macro_condition:'Second target-stage update.'})]}).state,'ready');
  const text='Long BTC near 100. I still hold spot BTC. Take very selective perp trades.';
  const concrete=[record('Long BTC near 100.',{category:'SIGNAL',claim_type:'RECOMMENDATION',direction:'LONG',entry_price:100}),record('I still hold spot BTC.',{category:'SIGNAL',claim_type:'POSITION',direction:'LONG'})];
  const third=record('Take very selective perp trades.',{asset:null,category:'SIGNAL',claim_type:'RECOMMENDATION',macro_condition:null,conditions:'Take selective perp trades.'});
  const over=acceptExtraction(start(text),{records:[...concrete,third]});
  assert.equal(over.state,'deferred');assert.equal(deliveryOf(over).has_claim,false);
  assert.equal(JSON.parse(over.manifest_json).deferred_records[0].reason,'SELECTION_POLICY_REVIEW');
  assert.equal(acceptExtraction(start(text),{records:concrete}).state,'ready');
  const management='Set stop loss to BE on ETH If ETH recovers 5k we may reach 4k (entry shared with you) first Otherwise next week 3-4';
  const base=record('Set stop loss to BE on ETH',{asset:'ETH',category:'SIGNAL',claim_type:'RECOMMENDATION',macro_condition:null,conditions:'Move existing ETH stop to breakeven.'});
  const omitted=acceptExtraction(start(management),{records:[base]});
  assert.equal(JSON.parse(omitted.manifest_json).deferred_records[0].reason,'HISTORICAL_ENTRY_REVIEW');
  const corrected=acceptExtraction(start(management),{records:[{...base,conditions:'Move ETH stop to breakeven; the previously shared historical entry was 4000, not a fresh order.'}]});
  assert.equal(corrected.state,'ready');assert.equal(deliveryOf(corrected).claim.entry_price,null);
});

test('review restores held context only after persistence confirmation, with original retained',()=>{
  const work=acceptExtraction(start('Buy BTC on a dip. Otherwise I expect a range next week.'),{records:[record('Otherwise I expect a range next week.',{category:'SIGNAL',claim_type:'CONDITIONAL_FORECAST',time_horizon:'1W',macro_condition:null,conditions:'Otherwise BTC range next week.',subject_context_quote:'Buy BTC on a dip.'})]});
  assert.equal(work.state,'deferred');
  const req=request(work),proposal=proposeTelegramReview(work,req);
  assert.equal(deliveryOf(proposal).has_claim,false);assert.equal(wholeSourceComplete(proposal),false);
  assert.throws(()=>confirmTelegramReview(proposal,[work]),/REVIEW_SAVE_NOT_CONFIRMED/);
  const saved=persist(proposal),confirmed=confirmTelegramReview(proposal,[saved]);
  assert.equal(deliveryOf(confirmed).has_claim,true);assert.equal(prepareExtraction(confirmed).needs_model,false);
  assert.equal(JSON.parse(confirmed.manifest_json).review.original_manifest_json,work.manifest_json);
  assert.equal(confirmed.provider_json,work.provider_json);
  assert.equal(proposeTelegramReview(saved,req).needs_review_save,false);
  assert.equal(proposeTelegramReview({...saved,delivery_attempts:1},req).needs_review_save,false);
  assert.throws(()=>proposeTelegramReview(saved,request(work,{reason:'Different decision.'})),/REVIEW_ID_CONFLICT/);
  const altered=JSON.parse(saved.manifest_json);altered.records[0].conditions='Changed after approval.';
  assert.throws(()=>deliveryOf({...saved,manifest_json:JSON.stringify(altered)}),/INVALID_REVIEW_DECISION/);
});

test('reviews reject stale snapshots, delivery already begun, unsupported edits and sensitive audit',()=>{
  const work=acceptExtraction(start('BTC rose.'),{records:[record('BTC rose.')]});
  for(const modified of [{...work,delivery_attempts:1},{...work,confirmations_json:'[{"claim_key":"x","record_id":"recA"}]'}, {...work,content_revision:'c'.repeat(64)}]) assert.throws(()=>proposeTelegramReview(modified,request(work)));
  assert.throws(()=>proposeTelegramReview(work,request(work,{expected_manifest_json:'{}'})),/STALE_REVIEW/);
  assert.throws(()=>proposeTelegramReview(work,request(work,{action:'replace_records',records:[record('Invented BTC evidence.')]})),/INVALID_REVIEW_RECORDS/);
  for(const reason of ['Reach someone@example.invalid.', '<script>bad</script>', ['sk','proj','A'.repeat(40)].join('-')]) assert.throws(()=>parseTelegramReview(request(work,{reason})));
  const empty=acceptExtraction(start('Hello everyone.'),{records:[]});
  const p=proposeTelegramReview(empty,request(empty,{action:'approve_empty',records:[]}));
  assert.equal(wholeSourceComplete(p),false);
  assert.equal(wholeSourceComplete(confirmTelegramReview(p,[persist(p)])),true);
  const image=acceptExtraction(start('Hello everyone.'),{records:[]});image.media_state='deferred';
  const ip=proposeTelegramReview(image,request(image,{action:'approve_empty',records:[]}));
  assert.equal(wholeSourceComplete(confirmTelegramReview(ip,[persist(ip)])),false);
});

test('explicit correction reuses old work identity and applies current semantic checks',()=>{
  const s=snapshot('TP2 on ADA now.');
  const old=prepareExtraction(initializeWork(selectWork([s],[],'telegram-text-v15'),'a'.repeat(64),'telegram-text-v15'));
  const bad=acceptExtraction(old,{records:[record(s.text,{asset:'ADA',claim_type:'RECOMMENDATION',category:'SIGNAL',direction:'SELL',conditions:'Sell ADA now.'})]});
  assert.equal(bad.state,'ready');
  assert.throws(()=>proposeTelegramReview(bad,request(bad)),/INVALID_REVIEW_RECORDS/);
  const proposal=proposeTelegramReview(bad,request(bad,{action:'replace_records',records:[record(s.text,{asset:'ADA',macro_condition:'Second target-stage label, no sale or numeric target.'})]}));
  const saved=confirmTelegramReview(proposal,[persist(proposal)]),claim=deliveryOf(saved).claim;
  assert.equal(saved.work_id,bad.work_id);assert.equal(saved.extractor_version,'telegram-text-v15');
  assert.equal(claim.claim_key,`${bad.work_id}:1`);assert.equal(claim.direction,null);assert.equal(claim.take_profit,null);
  assert.equal(JSON.parse(saved.manifest_json).review.policy_version,'telegram-text-v17');
});

test('manual review template uses conditional updates, shared gate and readback without model or destination',async()=>{
  const work=acceptExtraction(start('BTC rose.'),{records:[record('BTC rose.')]});
  const built=await buildTelegramReview({workTableId:'synthetic-work',queueId:'synthetic-queue',gateTableId:'synthetic-gate',gateRowId:1,requestJson:request(work)});
  assert(built.code.length<300000);assert(!built.nodes.some(n=>n.config.credentials||/openAi|airtable|httpRequest|scheduleTrigger/.test(n.type)));
  const save=built.nodes.find(n=>n.key==='save').config.parameters;
  assert.equal(save.operation,'update');assert.equal(save.matchType,'allConditions');
  for(const key of ['work_id','source_id','content_revision','extractor_version','snapshot_json','manifest_json','state','expected_count','error_code','confirmations_json','delivery_attempts','provider_json','media_state']) assert(save.filters.conditions.some(c=>c.keyName===key));
  assert.deepEqual(Object.keys(save.columns.value),['manifest_json','state','expected_count','error_code']);
  const output={};
  const run=(key,input)=>{
    const code=built.nodes.find(n=>n.key===key).config.parameters.jsCode;
    const result=vm.runInNewContext(`(function(){${code}})()`,{$input:{first:()=>({json:input[0]}),all:()=>input.map(json=>({json}))},$:(name)=>({first:()=>({json:output[name]})})})[0].json;
    output[built.nodes.find(n=>n.key===key).config.name]=result;return JSON.parse(JSON.stringify(result));
  };
  run('parse',[{request_json:request(work)}]);const proposal=run('propose',[work]);
  assert.throws(()=>run('confirm',[work]),/REVIEW_SAVE_NOT_CONFIRMED/);
  const expression=value=>vm.runInNewContext(value.slice(3,-2),{$:name=>({first:()=>({json:output[name]})})});
  const matches=row=>save.filters.conditions.every(c=>(row[c.keyName]??'')===(expression(c.keyValue)??''));
  assert.equal(matches(work),true);
  for(const stale of [{...work,delivery_attempts:1},{...work,provider_json:'changed'},{...work,manifest_json:'{}'}])assert.equal(matches(stale),false);
  const stored={...work,...Object.fromEntries(Object.entries(save.columns.value).map(([k,v])=>[k,expression(v)]))};
  assert.equal(run('confirm',[stored]).state,'ready');
  const repeated=run('propose',[stored]);assert.equal(repeated.needs_review_save,false);
  const runtime=await workerRuntime('return deliveryOf(work);',{includePrompt:false});
  assert.equal(vm.runInNewContext(`(function(){${runtime}})()`,{work:stored}).has_claim,true);
  for(const n of built.nodes.filter(n=>n.type==='n8n-nodes-base.code'))assert.doesNotThrow(()=>new Function(n.config.parameters.jsCode));
});
