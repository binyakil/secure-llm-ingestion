'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const p=require('./provider-boundary.cjs');

test('oversized nested error bodies retain financial hints without exporting body text',()=>{
  const padding='private-padding-'.repeat(3000),secret=['sk','proj','B'.repeat(40)].join('-');
  for(const body of [JSON.stringify({error:{code:'insufficient_quota'},padding,secret}),JSON.stringify({padding,secret,error:{code:'insufficient_quota'}}),
    '{"padding":'+JSON.stringify(padding)+',"error":{"co\\u0064e":"insufficient_\\u0071uota"}}']){
    assert(body.length>32768);
    const response={statusCode:429,error:{type:'rate_limit_error',cause:{response:{data:body}}}};
    const result=p.classify(response,1000);
    assert.equal(result.code,'PROVIDER_QUOTA_EXHAUSTED');assert.equal(result.stop_batch,true);assert.equal(result.retryable,false);
    const saved=p.note('',response,1000,1,{jitter:0});
    assert.equal(p.stateOf(saved).blocked,true);assert(!saved.includes(secret));assert(!saved.includes('private-padding'));
  }
});

test('uninspected oversized error middles and malformed bodies never authorize retries',()=>{
  const padding='x'.repeat(40000);
  for(const body of [JSON.stringify({before:padding,error:{code:'insufficient_quota'},after:padding}),padding+' invalid body '+padding]){
    const response={error:{type:'rate_limit_error',cause:{body}}};
    const result=p.classify(response,1000);
    assert.equal(result.retryable,false);assert.equal(result.stop_batch,true);
    assert.equal(p.stateOf(p.note('',response,1000,1,{jitter:0})).retry_at,null);
  }
  const divided='x'.repeat(16371)+'insufficient_'+'middle'.repeat(6000)+'quota'+'x'.repeat(16379);
  assert.equal(p.classify({error:{type:'rate_limit_error',body:divided}},1000).code,'PROVIDER_REQUEST_FAILED');
  assert(!JSON.stringify(p.inspectErrorText(divided)).includes('middle'));
  const longMessage={error:{type:'rate_limit_error',message:padding+' insufficient_quota '+padding}};
  assert.equal(p.classify(longMessage).retryable,false);
  // A large successful model payload is outside the provider-envelope scan.
  assert.equal(p.classify({output:[{content:[{text:padding}]}]}).code,'');
});

test('nested quota causes take precedence over an outer retryable throttle',()=>{
  for(const cause of [{code:'insufficient_quota'},{error:{code:'insufficient_quota'}},{cause:{code:'insufficient_quota'}}]){
    const response={statusCode:429,error:{type:'rate_limit_error',cause}};
    const result=p.classify(response,1000);
    assert.equal(result.code,'PROVIDER_QUOTA_EXHAUSTED');assert.equal(result.stop_batch,true);assert.equal(result.retryable,false);
    const saved=p.stateOf(p.note('',response,1000,1,{jitter:0}));
    assert.equal(saved.blocked,true);assert.equal(saved.retry_at,null);
  }
});

test('nested Retry-After survives empty or unrelated outer headers',()=>{
  const now=Date.parse('2026-11-14T12:00:00Z');
  for(const headers of [{},{'x-unrelated':'synthetic'},{'retry-after':'invalid'},{'retry-after':'1'}]){
    for(const nested of [{headers:{'Retry-After':'12'}},{response:{headers:{'RETRY-AFTER':'12'}}},{cause:{headers:{'retry-after-ms':'12000'}}}]){
      const response={headers,error:{type:'rate_limit_error',headers:{},cause:nested}};
      const failure=p.classify(response,now);
      assert.equal(failure.retry_after_ms,12000);
      assert.equal(p.retryPlan(failure,1,now,{jitter:0}).delay_ms,12000);
    }
  }
  assert.equal(p.retryAfter({headers:{},error:{response:{headers:{'retry-after':'Sat, 14 Nov 2026 12:00:20 GMT'}}}},now),20000);
});

test('bounded cyclic or excessively deep wrappers cannot force an unexamined throttle retry',()=>{
  const cyclic={code:'insufficient_quota'};cyclic.cause=cyclic;
  assert.equal(p.classify({error:{type:'rate_limit_error',cause:cyclic}}).code,'PROVIDER_QUOTA_EXHAUSTED');
  let nested={code:'insufficient_quota'};
  for(let i=0;i<40;i++)nested={cause:nested};
  const result=p.classify({error:{type:'rate_limit_error',cause:nested}});
  assert.equal(result.retryable,false);assert.equal(result.stop_batch,true);
});

test('credit, quota, spend and ambiguous limit errors stop instead of retrying',()=>{
  for(const [code,kind] of [['credit_balance_exhausted','credit'],['insufficient_quota','quota'],['organization_usage_limit_exceeded','quota'],['project_spend_limit_exceeded','spend'],['organization_spend_limit_exceeded','spend']]){
    const r=p.classify({statusCode:429,error:{code,type:'rate_limit_error',message:'Too many requests'}},0);
    assert.equal(r.kind,kind);assert.equal(r.retryable,false);assert.equal(r.stop_batch,true);
  }
  for(const response of [{statusCode:429},{error:'The service is receiving too many requests from you'},
    {error:{response:{status:429,data:{error:{code:'insufficient_quota'}}}}}]){
    assert.equal(p.classify(response).stop_batch,true);
  }
});

test('known throttling and service/transport failures use bounded Retry-After backoff',()=>{
  const rate=p.classify({statusCode:429,error:{code:'rate_limit_exceeded'},headers:{'retry-after':'12'}},1000);
  assert.equal(rate.retryable,true);assert.equal(rate.retry_after_ms,12000);
  assert.deepEqual(p.retryPlan(rate,1,1000,{deadline:30000,jitter:0}),{retry:true,delay_ms:12000});
  assert.equal(p.retryPlan(rate,3,1000,{deadline:30000,jitter:0}).retry,false);
  assert.equal(p.retryPlan(rate,1,1000,{deadline:10000,jitter:0}).retry,false);
  assert.equal(p.classify({status:503,error:{message:'Unavailable'}}).retryable,true);
  assert.equal(p.classify({error:{code:'ETIMEDOUT'}}).retryable,true);
  assert.equal(p.classify({statusCode:401,error:{message:'Unauthorized'}}).retryable,false);
  const now=Date.parse('2026-01-01T00:00:00Z');
  assert.equal(p.classify({statusCode:503,headers:{'Retry-After':'Thu, 01 Jan 2026 00:00:20 GMT'}},now).retry_after_ms,20000);
});

test('diagnostics contain fixed codes and numeric usage, never exception contents',()=>{
  const secret=['sk','proj','A'.repeat(40)].join('-');
  const response={statusCode:429,error:{code:secret,message:'Synthetic '+secret,stack:secret},headers:{authorization:secret},
    usage:{input_tokens:100,output_tokens:20,total_tokens:120,input_tokens_details:{cached_tokens:70},output_tokens_details:{reasoning_tokens:8},ignored:secret}};
  const result=p.classify(response);
  assert.equal(result.code,'PROVIDER_LIMIT_UNKNOWN');assert(!JSON.stringify(result).includes(secret));
  assert.deepEqual(result.usage,{input_tokens:100,output_tokens:20,total_tokens:120,cached_input_tokens:70,reasoning_output_tokens:8});
  const state=p.note('',response,1000,1);
  assert(!state.includes(secret));assert.equal(p.telemetry(state).usage.cached_input_tokens,70);
  for(const value of [-1,Infinity,NaN,1.5,'100'])assert.equal(p.usageOf({usage:{total_tokens:value}}).total_tokens,null);
  assert.equal(p.usageOf({}).total_tokens,null);
});

test('persisted provider circuit blocks other work and survives serialization',()=>{
  const credit=p.note('',{error:{code:'credit_balance_exhausted'}},1000,1);
  assert.equal(p.blockOf([{provider_json:credit}],999999).status,'provider_paused');
  const rate=p.note('',{error:{code:'rate_limit_exceeded'},headers:{'retry-after':'5'}},1000,1,{jitter:0});
  assert.equal(p.blockOf([{provider_json:rate}],2000).status,'provider_wait');
  assert.equal(p.blockOf([{provider_json:rate}],6000),null);
  assert.throws(()=>p.blockOf([{provider_json:'malformed'}]),/INVALID_PROVIDER_STATE/);
  assert.throws(()=>p.stateOf(JSON.stringify({...JSON.parse(credit),blocked:false})),/INVALID_PROVIDER_STATE/);
});
