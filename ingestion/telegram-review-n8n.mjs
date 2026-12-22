import { graph, node, table, condition, workerRuntime } from './n8n-builders.mjs';
import { acquireParameters, releaseParameters, gateRuntime } from './worker-gate.cjs';

// Local template only: same owner gate as delivery; no model or destination path.
export async function buildTelegramReview(config) {
  if (!config.workTableId || !config.queueId || !config.gateTableId || !Number.isSafeInteger(config.gateRowId) || config.gateRowId < 1 || typeof config.requestJson !== 'string') throw new Error('REVIEW_CONFIG_REQUIRED');
  const code = async (key, name, body) => node(key, name, 'n8n-nodes-base.code', 2, {
    mode:'runOnceForAllItems', language:'javaScript', jsCode:await workerRuntime(body,{includePrompt:false}),
  });
  const readWork = name => ({resource:'row',operation:'get',dataTableId:table(config.workTableId,'Telegram Extraction Work'),returnAll:true,
    filters:{conditions:[{keyName:'work_id',condition:'eq',keyValue:`={{ $("${name}").first().json.work_id }}`}]}});
  const before = field => `={{ $("Propose validated review").first().json.${field} }}`;
  const nodes = [
    node('start','Apply one review manually','n8n-nodes-base.manualTrigger',1,{}),
    node('request','Explicit review request','n8n-nodes-base.set',3.5,{mode:'manual',includeOtherFields:false,
      assignments:{assignments:[{id:'review',name:'request_json',type:'string',value:config.requestJson}]}}),
    await code('parse','Validate review request',"return [{json:parseTelegramReview($input.first().json.request_json)}];"),
    node('acquire','Acquire delivery owner gate','n8n-nodes-base.dataTable',1.1,acquireParameters(config.gateTableId,config.gateRowId),{alwaysOutputData:true}),
    node('gate','Check review ownership','n8n-nodes-base.code',2,{mode:'runOnceForAllItems',language:'javaScript',
      jsCode:gateRuntime(`return [{json:inspectGate($input.all().map(i=>i.json),String($execution.id),${config.gateRowId})}];`)}),
    node('owns','Review owns gate','n8n-nodes-base.if',2.3,condition('owns_lock')),
    await code('busy','Review worker busy',"return [{json:{status:'worker_busy',model_calls:0,destination_writes:0}}];"),
    node('read','Read exact review work','n8n-nodes-base.dataTable',1.1,readWork('Validate review request'),{alwaysOutputData:true}),
    await code('propose','Propose validated review',"const request=$('Validate review request').first().json; const rows=$input.all().map(i=>i.json).filter(r=>r.work_id===request.work_id); if(rows.length!==1) throw new Error('REVIEW_WORK_NOT_UNIQUE'); return [{json:proposeTelegramReview(rows[0],JSON.stringify(request))}];"),
    node('needsSave','Review needs conditional save','n8n-nodes-base.if',2.3,condition('needs_review_save')),
    node('save','Save review if unchanged','n8n-nodes-base.dataTable',1.1,{resource:'row',operation:'update',dataTableId:table(config.workTableId,'Telegram Extraction Work'),matchType:'allConditions',
      filters:{conditions:[...['work_id','source_id','content_revision','extractor_version','snapshot_json','confirmations_json','delivery_attempts','extraction_attempts','provider_json','media_state','linked_state'].map(f=>[f,f]),
        ['manifest_json','review_before_manifest'],['state','review_before_state'],['expected_count','review_before_count'],['error_code','review_before_error']]
        .map(([keyName,field])=>({keyName,condition:'eq',keyValue:before(field)}))},
      columns:{mappingMode:'defineBelow',value:Object.fromEntries(['manifest_json','state','expected_count','error_code'].map(f=>[f,before(f)]))},options:{}},
      {alwaysOutputData:true,onError:'continueRegularOutput'}),
    node('readback','Read back review decision','n8n-nodes-base.dataTable',1.1,readWork('Propose validated review'),{alwaysOutputData:true}),
    await code('confirm','Confirm saved review',"return [{json:confirmTelegramReview($('Propose validated review').first().json,$input.all().map(i=>i.json))}];"),
    await code('complete','Check reviewed source completion',"const work=$input.first().json; return [{json:{...work,mark_source_complete:wholeSourceComplete(work)}}];"),
    node('isComplete','Reviewed source is complete','n8n-nodes-base.if',2.3,condition('mark_source_complete')),
    node('mark','Mark only reviewed revision','n8n-nodes-base.dataTable',1.1,{resource:'row',operation:'update',dataTableId:table(config.queueId,'Ingestion Source Queue'),matchType:'allConditions',
      filters:{conditions:['source_id','content_revision'].map(f=>({keyName:f,condition:'eq',keyValue:`={{ $("Confirm saved review").first().json.${f} }}`}))},
      columns:{mappingMode:'defineBelow',value:{processed_revision:'={{ $("Confirm saved review").first().json.content_revision }}'}},options:{}},{alwaysOutputData:true}),
    await code('report','Capture review outcome',"const work=$('Confirm saved review').first().json; return [{json:{status:'review_saved',expected_claims:work.expected_count,model_calls:0,destination_writes:0}}];"),
    node('release','Release review ownership','n8n-nodes-base.dataTable',1.1,releaseParameters(config.gateTableId,config.gateRowId),{alwaysOutputData:true}),
    node('released','Confirm review gate release','n8n-nodes-base.code',2,{mode:'runOnceForAllItems',language:'javaScript',
      jsCode:gateRuntime(`releaseConfirmed($input.all().map(i=>i.json),${config.gateRowId});return [{json:$('Capture review outcome').first().json}];`)}),
  ];
  const chain='.add(start).to(request).to(parse).to(acquire).to(gate).to(owns.onTrue(read).onFalse(busy))'+
    '.add(read).to(propose).to(needsSave.onTrue(save.to(readback)).onFalse(readback))'+
    '.add(readback).to(confirm).to(complete).to(isComplete.onTrue(mark.to(report)).onFalse(report)).add(report).to(release).to(released)';
  const built=graph('Telegram persisted review - manual only',nodes,chain,[],{executionOrder:'v1',availableInMCP:true,executionTimeout:120});
  if(built.length>300000) throw new Error('N8N_SDK_SIZE_LIMIT');
  return {nodes,code:built};
}
