import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {buildTelegramExtractionEvaluation,buildTelegramWorker,workerRuntime} from './n8n-builders.mjs';
import {buildYouTubeWorker,youtubeRuntime} from './youtube-n8n.mjs';
import {selectWork,initializeWork,prepareExtraction,acceptExtraction,deliveryOf,providerWorkerBlock,startEvaluationBatch,nextEvaluationCase,acceptEvaluationCase,evaluationReport} from './telegram-worker.mjs';
import provider from './provider-boundary.cjs';

const snapshot=(id=1,text='BTC rose.')=>({source:'Telegram',source_id:`telegram:examplefeed:${id}`,source_author:'ExampleFeed',source_url:`https://t.me/ExampleFeed/${id}`,source_published_at:'2026-01-01T00:00:00Z',content_revision:'b'.repeat(64),text,photo_urls:'[]',has_unsupported_media:false});
const model={type:'@n8n/n8n-nodes-langchain.openAi',typeVersion:2.3,credentials:{openAiApi:{id:'synthetic-key',name:'Synthetic model'}},parameters:{resource:'text',operation:'response',modelId:{value:'synthetic-model'}}};
const config={queueId:'synthetic-queue',samplesTableId:'synthetic-samples',workTableId:'synthetic-work',gateTableId:'synthetic-gate',gateRowId:1,
  testBaseId:'synthetic-base',testTableId:'synthetic-table',openAiCredential:model.credentials.openAiApi,airtableCredential:{id:'synthetic-airtable',name:'Synthetic destination'},
  modelId:model.parameters.modelId,sourceId:'yt:video:abcdefghijk',airtableParameters:{resource:'record',operation:'upsert',columns:{value:{'Claim Key':'={{ $json.claim_key }}'}}}};

async function evaluate(responses,{text='BTC rose.',count=3}={}){
  const built=await buildTelegramExtractionEvaluation(Array.from({length:count},(_,i)=>({case_id:`E${i+1}`,snapshot:snapshot(i+1,text)})),model);
  let now=1000,calls=0,prepared;
  const outputs={};
  class Clock extends Date {static now(){return now;}}
  const scripts=Object.fromEntries(built.nodes.filter(n=>n.type==='n8n-nodes-base.code').map(n=>[n.key,new vm.Script(`(function(){${n.config.parameters.jsCode}})()`)]));
  const run=(key,input)=>{
    const result=scripts[key].runInNewContext({Date:Clock,Math:Object.assign(Object.create(Math),{random:()=>0}),$input:{first:()=>({json:input})},
      $:name=>({itemMatching:()=>({json:outputs[name]})})})[0].json;
    outputs[built.nodes.find(n=>n.key===key).config.name]=result;return JSON.parse(JSON.stringify(result));
  };
  let state=run('samples',{});
  for(let loops=0;loops<20;loops++){
    prepared=run('prepare',state);
    if(prepared.finished)return {report:run('report',prepared),calls,built};
    if(prepared.needs_model){
      const response=responses[calls++]??{records:[]};state=run('accept',response);
      now+=state.batch.delay_ms;
    }else state=run('skip',prepared);
  }
  throw new Error('SYNTHETIC_LOOP_LIMIT');
}

test('portable evaluation stops the batch on credit, quota, spend and ambiguous errors',async()=>{
  const secret=['sk','proj','A'.repeat(40)].join('-');
  for(const [error,code] of [[{code:'credit_balance_exhausted'},'PROVIDER_CREDIT_EXHAUSTED'],[{code:'insufficient_quota'},'PROVIDER_QUOTA_EXHAUSTED'],[{code:'project_spend_limit_exceeded'},'PROVIDER_SPEND_LIMIT'],[{message:'Too many requests'},'PROVIDER_LIMIT_UNKNOWN']]){
    const {report,calls}=await evaluate([{statusCode:429,error:{...error,stack:secret,request:{authorization:secret}}}]);
    assert.equal(calls,1);assert.equal(report.complete,false);assert.equal(report.stop_code,code);
    assert.deepEqual(report.unattempted_case_ids,['E2','E3']);assert.equal(report.results[0].raw_model_output,null);
    assert.equal(report.usage.total_tokens,null);assert.equal(report.usage_missing_attempts,1);assert(!JSON.stringify(report).includes(secret));
  }
});

test('portable evaluation respects Retry-After, retries only the same case and sums known usage',async()=>{
  const throttle={error:{code:'rate_limit_exceeded'},headers:{'retry-after':'12'}};
  const result=await evaluate([throttle,{records:[],usage:{input_tokens:20,output_tokens:4,total_tokens:24,input_tokens_details:{cached_tokens:10}},model:'synthetic-model',status:'completed'}],{count:1});
  assert.equal(result.calls,2);assert.equal(result.report.complete,true);assert.deepEqual(result.report.attempts.map(a=>a.case_id),['E1','E1']);
  assert.equal(result.report.usage.total_tokens,24);assert.equal(result.report.usage.cached_input_tokens,10);assert.equal(result.report.usage_missing_attempts,1);
  assert.equal(result.report.results[0].observed_model,'synthetic-model');
  const exhausted=await evaluate([throttle,throttle,throttle]);
  assert.equal(exhausted.calls,3);assert.equal(exhausted.report.stop_code,'PROVIDER_THROTTLED');
  const tooLong=await evaluate([{...throttle,headers:{'retry-after':'700'}}]);
  assert.equal(tooLong.calls,1);assert.equal(tooLong.report.stopped,true);
  assert.equal(result.built.nodes.find(n=>n.key==='model').config.parameters.simplify,false);
});

test('portable nested provider envelopes stop quota batches and retain the full retry delay',async()=>{
  const stopped=await evaluate([{statusCode:429,error:{type:'rate_limit_error',cause:{code:'insufficient_quota'}}}]);
  assert.equal(stopped.calls,1);assert.equal(stopped.report.stop_code,'PROVIDER_QUOTA_EXHAUSTED');
  assert.deepEqual(stopped.report.unattempted_case_ids,['E2','E3']);
  const retried=await evaluate([{headers:{},error:{code:'rate_limit_exceeded',headers:{},cause:{response:{headers:{'Retry-After':'12'}}}}},{records:[]}],{count:1});
  assert.equal(retried.calls,2);assert.equal(retried.report.complete,true);
  assert.equal(retried.report.attempts[0].retry_after_ms,12000);
});

test('portable batches stop oversized quota or incomplete errors without retaining the raw body',async()=>{
  const padding='private-payload-'.repeat(3000),secret=['sk','proj','C'.repeat(40)].join('-');
  for(const [body,code] of [[JSON.stringify({padding,secret,error:{code:'insufficient_quota'}}),'PROVIDER_QUOTA_EXHAUSTED'],
    [JSON.stringify({before:padding,error:{code:'insufficient_quota'},after:padding}),'PROVIDER_REQUEST_FAILED']]){
    const response={error:{type:'rate_limit_error',cause:{response:{data:body}}}};
    const {report,calls}=await evaluate([response]);
    assert.equal(calls,1);assert.equal(report.stop_code,code);assert.deepEqual(report.unattempted_case_ids,['E2','E3']);
    assert(!JSON.stringify(report).includes(secret));assert(!JSON.stringify(report).includes('private-payload'));
    assert.equal(report.results[0].raw_model_output,null);
  }
});

test('empty success, deferred semantics, invalid output and image-only skip do not trigger model retries',async()=>{
  for(const response of [{records:[]},{records:[{invalid:true}]},{status:'incomplete',error:null}]){
    const {report,calls}=await evaluate([response],{count:1});assert.equal(calls,1);assert.equal(report.model_calls,1);
  }
  const noText=await evaluate([],{text:'',count:1});assert.equal(noText.calls,0);assert.equal(noText.report.usage.total_tokens,null);
  const deferred=await evaluate([{records:[{source:'Telegram',category:'SIGNAL',claim_type:'RECOMMENDATION',time_horizon:'UNSPECIFIED',asset:'ADA',direction:'SELL',
    entry_price:null,take_profit:null,stop_loss:null,macro_condition:null,conditions:'Sell ADA now.',evidence_quote:'TP2 on ADA now.'}]}],{text:'TP2 on ADA now.',count:1});
  assert.equal(deferred.calls,1);assert.equal(deferred.report.results[0].work.state,'deferred');
});

test('early wake-up keeps retry pending; deadline reports attempted unfinished cases accurately',()=>{
  const batch=startEvaluationBatch([{case_id:'E1',snapshot:snapshot(),work_id:'a'.repeat(64)},{case_id:'E2',snapshot:snapshot(2),work_id:'c'.repeat(64)}],1000);
  const frame=nextEvaluationCase(batch,1000);
  const failed=acceptEvaluationCase(frame,{error:{code:'rate_limit_exceeded'},headers:{'retry-after':'12'}},1000,0);
  assert.equal(nextEvaluationCase(failed.batch,2000).waiting,true);
  assert.equal(nextEvaluationCase(failed.batch,13000).needs_model,true);
  const stopped=nextEvaluationCase(failed.batch,batch.deadline);
  assert.equal(stopped.finished,true);
  const report=evaluationReport(stopped.batch);
  assert.deepEqual(report.unattempted_case_ids,['E2']);assert.deepEqual(report.unfinished_case_ids,['E1','E2']);
});

test('persisted provider errors block other sources and cooled-down retries preserve snapshots',async()=>{
  const prepared=prepareExtraction(initializeWork(selectWork([snapshot()],[]),'a'.repeat(64)),1000);
  const fatal=acceptExtraction(prepared,{error:{code:'insufficient_quota'}},1000);
  const saved=JSON.parse(JSON.stringify(fatal));
  assert.equal(prepareExtraction(saved,999999).needs_model,false);
  assert.equal(selectWork([snapshot(2)],[saved]).has_work,false);
  const throttled=acceptExtraction(prepared,{error:{code:'rate_limit_exceeded'},headers:{'retry-after':'5'}},1000,{jitter:0});
  assert.equal(prepareExtraction(throttled,2000).needs_model,false);
  const retry=prepareExtraction(throttled,6000);assert.equal(retry.needs_model,true);assert.equal(retry.snapshot_json,prepared.snapshot_json);
  const accepted=acceptExtraction(retry,{records:[],usage:{total_tokens:10}},6001);
  assert.equal(prepareExtraction(accepted).needs_model,false);assert.equal(providerWorkerBlock([accepted]),null);
  assert.equal(provider.stateOf(accepted.provider_json).history.length,2);
  const runtime=await workerRuntime('return providerWorkerBlock(rows);',{includePrompt:false});
  assert.equal(vm.runInNewContext(`(function(){${runtime}})()`,{rows:[saved]}).error_code,'PROVIDER_QUOTA_EXHAUSTED');
});

test('both worker templates retain usage, persist provider metadata and route blocks around model/delivery',async()=>{
  for(const built of [await buildTelegramWorker(config),await buildYouTubeWorker(config)]){
    assert(built.code.length<300000);
    assert(built.code.includes('onTrue(saveDeliveryAttempt.to(lookup)'));
    assert.equal(built.nodes.find(n=>n.key==='model').config.parameters.simplify,false);
    for(const key of ['saveAttempt','saveResults','saveDeliveryAttempt'])assert.equal(built.nodes.find(n=>n.key===key).config.parameters.columns.value.provider_json,'={{ $json.provider_json ?? "" }}');
    assert(built.nodes.find(n=>n.key==='hasWork'));
    for(const n of built.nodes.filter(n=>n.type==='n8n-nodes-base.code'))assert.doesNotThrow(()=>new Function(n.config.parameters.jsCode));
  }
  const runtime=await youtubeRuntime(`const prepared=prepareYouTubeExtraction(work,1000);const saved=acceptYouTubeExtraction(prepared,{error:{code:'insufficient_quota'}},1000);return {saved,retry:prepareYouTubeExtraction(saved,999999).needs_model,report:reportYouTubeWork(saved)};`,{includePrompt:true});
  const source={source_id:'yt:video:abcdefghijk',source_url:'https://www.youtube.com/watch?v=abcdefghijk',source_author:'Example analyst',source_published_at:'2026-01-01T00:00:00Z',title:'Synthetic',text:'BTC rose.',transcript_state:'available'};
  const work={work_id:'a'.repeat(64),source_id:source.source_id,content_revision:'b'.repeat(64),extractor_version:'youtube-transcript-v10',snapshot_json:JSON.stringify(source),manifest_json:'',confirmations_json:'[]',expected_count:0,state:'extracting',extraction_attempts:0,delivery_attempts:0,media_state:'deferred',linked_state:'none',error_code:'',provider_json:''};
  const result=vm.runInNewContext(`(function(){${runtime}})()`,{work});
  assert.equal(result.saved.error_code,'PROVIDER_QUOTA_EXHAUSTED');assert.equal(result.retry,false);assert.equal(result.report.provider_blocked,true);
  assert.equal(deliveryOf(result.saved).has_claim,false);
});
