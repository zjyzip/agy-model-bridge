import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {runInNewContext} from 'node:vm';
const temp=mkdtempSync(join(tmpdir(),'agy-v130-'));
process.env.AGY_MODEL_BRIDGE_TEST_ROOT=temp;
const {endpoint,saveProvider,selectModels,atomicJson,load}=await import('../lib/store.mjs');
const {resolveApiProtocol,buildProtocolEndpointAndHeaders,clampOutputTokens}=await import('../lib/protocols.mjs');
const {ProtocolTurnStateStore}=await import('../lib/protocol-state.mjs');
const {buildAnthropicPayload,consumeAnthropicResponse}=await import('../lib/protocol-anthropic.mjs');
const {buildResponsesPayload,consumeResponsesStream}=await import('../lib/protocol-responses.mjs');
const {testModel,testStream}=await import('../lib/provider.mjs');
const {injectCatalogue,idFor,generateNative}=await import('../lib/native-protocol.mjs');
const {appendExternalModelsToConfigData}=await import('../lib/native-model-state.mjs');
const {UsageLedger,estimateCallCost}=await import('../lib/usage-stats.mjs');
const model={alias:'relay/example',model:'example',providerId:'relay',maxInputTokens:128000,maxOutputTokens:8192,reasoningEffort:'medium'};
const tool={functionDeclarations:[{name:'bridge_probe',description:'probe',parameters:{type:'OBJECT',properties:{value:{type:'STRING'}},required:['value']}}]};
const request={sessionId:'synthetic-session',systemInstruction:{parts:[{text:'Synthetic system'}]},contents:[{role:'user',parts:[{text:'hello'}]}],tools:[tool]};
const envelope={request};
const json=body=>new Response(JSON.stringify(body),{headers:{'Content-Type':'application/json'}});
const sse=events=>new Response(events.map(ev=>'data: '+JSON.stringify(ev)+'\n\n').join(''),{headers:{'Content-Type':'text/event-stream'}});
const anthBody=(content,stop_reason='end_turn')=>({type:'message',role:'assistant',content,stop_reason,usage:{input_tokens:20,cache_creation_input_tokens:30,cache_read_input_tokens:50,output_tokens:12}});
const respBody=output=>({id:'resp_test',object:'response',status:'completed',output,usage:{input_tokens:100,output_tokens:20,input_tokens_details:{cached_tokens:70},output_tokens_details:{reasoning_tokens:8}}});
const consume=async(fn,res,opts={})=>{const chunks=[];const result=await fn(res,{emit:c=>chunks.push(c),model,sessionId:request.sessionId,...opts});return{...result,chunks,parts:chunks.flatMap(c=>c.candidates?.flatMap(x=>x.content.parts)||[])};};
test.after(()=>rmSync(temp,{recursive:true,force:true}));

test('protocol selection follows explicit settings without model, host or endpoint heuristics',()=>{
 assert.equal(endpoint('https://relay.example/v1/messages'),'https://relay.example/v1');
 assert.equal(endpoint('https://relay.example/sub/responses'),'https://relay.example/sub/v1');
 for(const protocol of ['chat-completions','anthropic-messages','openai-responses']) {
  assert.equal(resolveApiProtocol({apiProtocol:protocol,model:'claude-test',endpointTypes:['responses']},'https://api.anthropic.com'),protocol);
 }
 for(const value of [undefined,'auto','invalid']) {
  assert.equal(resolveApiProtocol({apiProtocol:value,model:'claude-test',endpointTypes:['anthropic']},'https://api.anthropic.com'),'chat-completions');
  assert.equal(resolveApiProtocol({apiProtocol:value,model:'gpt-5-codex',endpointTypes:['responses']},'https://api.openai.com'),'chat-completions');
 }
 const direct=buildProtocolEndpointAndHeaders('anthropic-messages',{baseUrl:'https://api.anthropic.com',apiKey:'synthetic'});
 assert.equal(direct.headers['x-api-key'],'synthetic');assert.equal(direct.headers.Authorization,undefined);
 const relay=buildProtocolEndpointAndHeaders('anthropic-messages',{baseUrl:'https://relay.example',apiKey:'synthetic'});
 assert.equal(relay.url,'https://relay.example/v1/messages');assert.equal(relay.headers.Authorization,'Bearer synthetic');
 assert.throws(()=>clampOutputTokens(model,1000,800000),/上下文/);
});

test('turn state is bounded, cloned and isolated by session, profile and protocol',()=>{
 const store=new ProtocolTurnStateStore(2),scope={sessionId:'s1',alias:'a',protocol:'p',callIds:['c1']};
 store.saveTurn(scope,{items:['x']});const saved=store.getTurn(scope);saved.items[0]='mutated';
 assert.equal(store.getTurn(scope).items[0],'x');
 for(const changed of [{sessionId:'s2'},{alias:'b'},{protocol:'q'}])assert.equal(store.getTurn({...scope,...changed}),null);
 store.saveTurn({...scope,callIds:['c2','c3']},{items:['y']});assert.equal(store.getTurn(scope),null);
 store.saveTurn({...scope,sessionId:undefined},{items:['invalid']});assert.equal(store.getTurn({...scope,sessionId:undefined}),null);
});

test('Messages payload pairs tools, repairs cancellation, normalizes multimodal content and limits cache markers',()=>{
 const req=structuredClone(request);
 req.contents.push({role:'model',parts:[{thought:true,text:'Unsigned thought'},{functionCall:{id:'bad.call/id',name:'bridge_probe',args:{value:'ok'}}}]},{role:'model',parts:[{functionResponse:{id:'bad.call/id',name:'bridge_probe',response:{ok:true}}}]},{role:'user',parts:[{text:'next'},{inlineData:{mimeType:'image/png',data:'UE5H'}},{inlineData:{mimeType:'application/pdf',data:'UERG'}}]});
 const p=buildAnthropicPayload({request:req},model);
 assert.equal(p.messages[1].content.some(b=>b.type==='thinking'),false);
 assert.match(p.messages[1].content[0].id,/^[A-Za-z0-9_-]+$/);
 assert.equal(p.messages[2].content[0].tool_use_id,p.messages[1].content[0].id);
 assert.deepEqual(p.messages[2].content.map(b=>b.type),['tool_result','text','image','document']);
 assert.equal((JSON.stringify(p).match(/cache_control/g)||[]).length,3);
 assert.ok(p.thinking.budget_tokens<p.max_tokens);
 assert.equal(p.temperature,undefined);
 assert.deepEqual(p.messages.map(m=>m.role),['user','assistant','user']);
 const pending=buildAnthropicPayload({request:{contents:[{role:'user',parts:[{text:'go'}]},{role:'model',parts:[{functionCall:{id:'cancel',name:'bridge_probe',args:{}}}]}]}},model);
 assert.equal(pending.messages.at(-1).content[0].is_error,true);
 assert.throws(()=>buildAnthropicPayload({request:{...request,tools:[],toolConfig:{functionCallingConfig:{mode:'ANY'}}}},model),/未提供/);
 const tiny=buildAnthropicPayload(envelope,{...model,maxOutputTokens:512});assert.equal(tiny.thinking,undefined);
});

test('Messages streaming merges usage and replays signed multi-block state only in the original scope',async()=>{
 const state=new ProtocolTurnStateStore();
 const events=[{type:'message_start',message:{usage:{input_tokens:20,cache_creation_input_tokens:30,cache_read_input_tokens:50,output_tokens:1}}},
 {type:'content_block_start',index:0,content_block:{type:'thinking',thinking:'',signature:''}},
 {type:'content_block_delta',index:0,delta:{type:'thinking_delta',thinking:'synthetic reasoning'}},
 {type:'content_block_delta',index:0,delta:{type:'signature_delta',signature:'sig-one'}},
 {type:'content_block_stop',index:0},
 {type:'content_block_start',index:1,content_block:{type:'redacted_thinking',data:'encrypted-block'}},
 {type:'content_block_stop',index:1},
 {type:'content_block_start',index:2,content_block:{type:'tool_use',id:'call_a',name:'bridge_probe',input:{}}},
 {type:'content_block_delta',index:2,delta:{type:'input_json_delta',partial_json:'{"value":'}},
 {type:'content_block_delta',index:2,delta:{type:'input_json_delta',partial_json:'"ok"}'}},
 {type:'content_block_stop',index:2},{type:'message_delta',delta:{stop_reason:'tool_use'},usage:{output_tokens:12}},{type:'message_stop'}];
 const result=await consume(consumeAnthropicResponse,sse(events),{turnState:state});
 assert.deepEqual(result.usageStats,{inputTokens:100,outputTokens:12,cachedTokens:50,cacheWriteTokens:30,reasoningTokens:0,usageReported:true});
 assert.equal(result.parts.at(-1).functionCall.args.value,'ok');
 assert.equal(result.parts.at(-1).thoughtSignature,'skip_thought_signature_validator');
 const req=structuredClone(request);req.contents.push({role:'model',parts:result.parts},{role:'model',parts:[{functionResponse:{id:'call_a',name:'bridge_probe',response:{ok:true}}}]});
 const replay=buildAnthropicPayload({request:req},model,{turnState:state});
 assert.deepEqual(replay.messages[1].content.slice(0,2),[{type:'thinking',thinking:'synthetic reasoning',signature:'sig-one'},{type:'redacted_thinking',data:'encrypted-block'}]);
 const isolated=buildAnthropicPayload({request:{...req,sessionId:'other'}},model,{turnState:state});
 assert.equal(isolated.messages[1].content.some(b=>b.type==='thinking'),false);
 const other=buildAnthropicPayload({request:req},{...model,alias:'other/profile'},{turnState:state});assert.equal(other.messages[1].content.some(b=>b.type==='thinking'),false);
});

test('Messages JSON fallback and errors terminate honestly',async()=>{
 const r=await consume(consumeAnthropicResponse,json(anthBody([{type:'text',text:'OK'}])));
 assert.equal(r.parts[0].text,'OK');
 await assert.rejects(consume(consumeAnthropicResponse,json({error:{message:'synthetic failure'}})),/synthetic failure/);
 await assert.rejects(consume(consumeAnthropicResponse,sse([{type:'message_start',message:{usage:{}}}])),/未完整/);
 await assert.rejects(consume(consumeAnthropicResponse,sse([{type:'error',error:{message:'overloaded'}}])),/overloaded/);
});

test('Responses payload contains flat tools, stateless encrypted reasoning options, attachments and paired outputs',()=>{
 const req=structuredClone(request);req.generationConfig={responseMimeType:'application/json',responseSchema:{type:'OBJECT',properties:{ok:{type:'BOOLEAN'}}}};
 req.contents[0].parts.push({inlineData:{mimeType:'image/png',data:'UE5H'}},{inlineData:{mimeType:'application/pdf',data:'UERG'}});
 req.contents.push({role:'model',parts:[{functionCall:{id:'call_r',name:'bridge_probe',args:{value:'ok'}}}]},{role:'model',parts:[{functionResponse:{id:'call_r',name:'bridge_probe',response:{value:'ok'}}}]});
 const p=buildResponsesPayload({request:req},{...model,sendPromptCacheKey:true});
 assert.equal(p.store,false);assert.ok(p.include.includes('reasoning.encrypted_content'));assert.equal(p.tools[0].name,'bridge_probe');assert.equal(p.tools[0].function,undefined);
 assert.equal(p.instructions,'Synthetic system');assert.equal(p.reasoning.effort,'medium');assert.equal(p.text.format.type,'json_schema');assert.match(p.prompt_cache_key,/^agy_[a-f0-9]{24}$/);
 assert.deepEqual(p.input[0].content.map(p=>p.type),['input_text','input_image','input_file']);
 assert.equal(p.input[1].type,'function_call');assert.equal(p.input[2].type,'function_call_output');assert.equal(p.input[1].call_id,p.input[2].call_id);
 const pending=buildResponsesPayload({request:{contents:[{role:'model',parts:[{functionCall:{id:'x',name:'f',args:{}}}]}]}},model);
 assert.equal(pending.input[1].type,'function_call_output');
 assert.throws(()=>buildResponsesPayload({request:{...request,tools:[],toolConfig:{functionCallingConfig:{mode:'ANY'}}}},model),/未提供/);
});

test('Responses stream assembles calls, deduplicates final text and restores encrypted reasoning only within scope',async()=>{
 const state=new ProtocolTurnStateStore();
 const reasoning={type:'reasoning',id:'rs_1',summary:[{type:'summary_text',text:'plan'}],encrypted_content:'encrypted-reasoning',status:'completed'};
 const fn={type:'function_call',id:'fc_1',call_id:'call_r',name:'bridge_probe',arguments:'{"value":"ok"}'};
 const output=[reasoning,{type:'message',id:'msg_1',role:'assistant',content:[{type:'output_text',text:'Checking'}]},fn];
 const result=await consume(consumeResponsesStream,sse([
  {type:'response.output_item.added',output_index:0,item:{...reasoning,encrypted_content:null}},
  {type:'response.reasoning_summary_text.delta',item_id:'rs_1',summary_index:0,delta:'plan'},
  {type:'response.output_item.done',output_index:0,item:reasoning},
  {type:'response.output_item.added',output_index:1,item:{type:'message',id:'msg_1',content:[]}},
  {type:'response.output_text.delta',item_id:'msg_1',content_index:0,delta:'Checking'},
  {type:'response.output_item.added',output_index:2,item:{...fn,arguments:''}},
  {type:'response.function_call_arguments.delta',item_id:'fc_1',output_index:2,delta:'{"value":'},
  {type:'response.function_call_arguments.delta',item_id:'fc_1',output_index:2,delta:'"ok"}'},
  {type:'response.output_item.done',output_index:2,item:fn},
  {type:'response.completed',response:respBody(output)}
 ]),{turnState:state});
 assert.equal(result.parts.filter(p=>p.text==='Checking').length,1);assert.equal(result.parts.filter(p=>p.text==='plan').length,1);
 assert.equal(result.usageStats.cachedTokens,70);assert.equal(result.usageStats.reasoningTokens,8);
 const req=structuredClone(request);req.contents.push({role:'model',parts:result.parts},{role:'model',parts:[{functionResponse:{id:'call_r',name:'bridge_probe',response:{value:'ok'}}}]});
 const replay=buildResponsesPayload({request:req},model,{turnState:state});
 assert.deepEqual(replay.input[1],{type:'reasoning',id:'rs_1',summary:reasoning.summary,encrypted_content:'encrypted-reasoning'});
 assert.equal(buildResponsesPayload({request:{...req,sessionId:'other'}},model,{turnState:state}).input.some(i=>i.type==='reasoning'),false);
});

test('Responses JSON, done-only function arguments, incomplete and failed controls',async()=>{
 const result=await consume(consumeResponsesStream,json(respBody([{type:'message',id:'m',role:'assistant',content:[{type:'output_text',text:'OK'}]}])));
 assert.equal(result.parts[0].text,'OK');
 const call={type:'function_call',id:'f',call_id:'c',name:'f',arguments:'{}'};
 const onlyDone=await consume(consumeResponsesStream,sse([{type:'response.output_item.done',output_index:0,item:call},{type:'response.completed',response:respBody([call])}]));
 assert.equal(onlyDone.parts.at(-1).functionCall.id,'c');
 const incomplete={...respBody([]),status:'incomplete',incomplete_details:{reason:'max_output_tokens'}};
 const truncated=await consume(consumeResponsesStream,json(incomplete));assert.equal(truncated.chunks.at(-2)?.candidates?.[0].finishReason,'MAX_TOKENS');
 await assert.rejects(consume(consumeResponsesStream,sse([{type:'response.failed',response:{error:{message:'rate limited'}}}])),/rate limited/);
 await assert.rejects(consume(consumeResponsesStream,sse([{type:'response.output_text.delta',item_id:'m',delta:'partial'}])),/未完整/);
});

test('both native protocols run two-turn tool probes and streaming probes through native endpoints',async()=>{
 for(const protocol of ['anthropic-messages','openai-responses']){
  const selected={...model,apiProtocol:protocol};
  atomicJson(join(temp,'connections.json'),{providers:[{id:'relay',baseUrl:'https://relay.example/v1'}],selected:[selected]});
  let count=0;
  const fetchImpl=async(url,init)=>{
   const b=JSON.parse(init.body);assert.equal(new URL(url).pathname,protocol==='anthropic-messages'?'/v1/messages':'/v1/responses');
   assert.equal(init.headers.Authorization,'Bearer synthetic');
   if(count++===0){
    if(protocol==='anthropic-messages')return json(anthBody([{type:'tool_use',id:'call_probe',name:'bridge_probe',input:{value:'ok'}}],'tool_use'));
    return json(respBody([{type:'function_call',id:'fc_probe',call_id:'call_probe',name:'bridge_probe',arguments:'{"value":"ok"}'}]));
   }
   if(count===2){
    if(protocol==='anthropic-messages')assert.ok(b.messages.some(m=>m.content.some(p=>p.type==='tool_result'&&p.tool_use_id==='call_probe')));
    else assert.ok(b.input.some(i=>i.type==='function_call_output'&&i.call_id==='call_probe'));
   }
   if(b.stream){
    return protocol==='anthropic-messages'?sse([{type:'message_start',message:{usage:{input_tokens:10}}},{type:'content_block_start',index:0,content_block:{type:'text',text:''}},{type:'content_block_delta',index:0,delta:{type:'text_delta',text:'OK'}},{type:'message_delta',delta:{stop_reason:'end_turn'},usage:{output_tokens:2}},{type:'message_stop'}]):sse([{type:'response.completed',response:respBody([{type:'message',id:'final',role:'assistant',content:[{type:'output_text',text:'OK'}]}])}]);
   }
   return protocol==='anthropic-messages'?json(anthBody([{type:'text',text:'OK'}])):json(respBody([{type:'message',id:'final',role:'assistant',content:[{type:'output_text',text:'OK'}]}]));
  };
  const credentials=()=>({baseUrl:'https://relay.example/v1',apiKey:'synthetic'});
  assert.equal((await testModel({providerId:'relay',model:model.model,alias:model.alias,kind:'tools'},{fetchImpl,credentials})).protocol,protocol);
  assert.equal((await testStream({providerId:'relay',model:model.model,alias:model.alias},{fetchImpl,credentials})).ok,true);
 }
});

test('named models preserve IDs and ordering while duplicate creation is rejected',()=>{
 atomicJson(join(temp,'connections.json'),{providers:[],selected:[],revision:0});
 const saved=saveProvider({name:'Synthetic',baseUrl:'https://relay.example',apiKey:'dummy'},{encrypt:()=> 'dummy-cipher'});
 const providerId=saved.providers[0].id, base={providerId,model:'model-a',maxInputTokens:128000,maxOutputTokens:8192};
 assert.throws(()=>selectModels([base,base]),/模型重复/);
 assert.throws(()=>selectModels([base,{...base,allowDuplicate:true}]),/模型重复/);
 const models=selectModels([{...base,displayName:'Fast',reasoningEffort:'low'},{...base,model:'model-b',displayName:'Deep',reasoningEffort:'high',apiProtocol:'openai-responses'}]).selected;
 assert.equal(models[0].apiProtocol,'chat-completions'); assert.equal(models[1].apiProtocol,'openai-responses');
 const reversed=selectModels([models[1],models[0]]).selected;
 assert.deepEqual(reversed.map(p=>p.alias),[models[1].alias,models[0].alias]);
 const cat=injectCatalogue({models:{official:{displayName:'Official',model:'MODEL_PLACEHOLDER_M9'}},agentModelSorts:[]},reversed);
 assert.deepEqual(cat.agentModelSorts[0].groups[0].modelIds,reversed.map(idFor));
 assert.equal(cat.models[idFor(models[1])].displayName,'Deep');
 const first={clientModelConfigs:[{modelId:'official',label:'Official'},...models.map(p=>({modelId:idFor(p),label:p.displayName}))],clientModelSorts:[{groups:[{modelLabels:['Official','Fast','Deep']}]}]};
 const order=appendExternalModelsToConfigData(first,reversed.map(p=>({modelId:idFor(p),label:p.displayName})));
 assert.deepEqual(order.clientModelSorts[0].groups[0].modelLabels,['Official','Deep','Fast']);
 assert.equal(appendExternalModelsToConfigData(order,reversed.map(p=>({modelId:idFor(p),label:p.displayName}))),order);
 assert.throws(()=>selectModels([{...base,customInputPrice:-1}]),/单价/);
 const legacy={...models[0],alias:models[0].alias+'#v2',displayName:'Existing legacy',apiProtocol:'anthropic-messages'};
 atomicJson(join(temp,'connections.json'),{...load(),selected:[models[0],legacy]});
 const kept=selectModels([legacy,models[0]]).selected;
 assert.equal(kept[0].alias,legacy.alias);assert.equal(kept[0].apiProtocol,'anthropic-messages');
 const forged={...legacy,alias:models[0].alias+'#v3'};
 assert.throws(()=>selectModels([models[0],forged]),/模型重复/);
 const normalized=selectModels([{...models[0],apiProtocol:'auto'}]).selected;
 assert.equal(normalized[0].apiProtocol,'chat-completions');
});

test('honest pricing distinguishes custom, per-call, ratio, missing usage and unpriced models',()=>{
 const rec={model:'example',ok:true,usageReported:true,inputTokens:1000,cachedTokens:400,cacheWriteTokens:0,outputTokens:100};
 assert.deepEqual(estimateCallCost(rec),{costUsd:null,costSource:'unpriced',costAssumptions:false});
 assert.equal(estimateCallCost({...rec,customInputPrice:2,customOutputPrice:10,cacheRatio:.5}).costUsd,.0026);
 assert.equal(estimateCallCost({...rec,quotaType:1,modelPrice:.03}).costUsd,.03);
 assert.equal(estimateCallCost({...rec,modelRatio:1,completionRatio:5,cacheRatio:.5}).costUsd,.0026);
 assert.equal(estimateCallCost({...rec,usageReported:false,modelRatio:1}).costUsd,null);
 assert.equal(estimateCallCost({...rec,modelRatio:1,billingMode:'tiered_expr'}).costUsd,null);
 assert.equal(estimateCallCost({...rec,ok:false,usageReported:false,quotaType:1,modelPrice:.03}).costUsd,null);
});

test('ledger aggregates local time, weighted speed, privacy allowlist, retention, persistence and scoped clear',()=>{
 const now=new Date(2026,11,1,15,30).getTime(),file=join(temp,'ledger.json'), ledger=new UsageLedger({file,now:()=>now});
 const rec={destination:'third-party',ts:now,providerId:'p1',provider:'Synthetic',alias:'a',model:'example',displayName:'Fast',protocol:'openai-responses',ok:true,status:200,usageReported:true,inputTokens:1000,cachedTokens:400,outputTokens:100,reasoningTokens:20,ttftMs:500,durationMs:2500,genWindowMs:2000,modelRatio:1,completionRatio:5,cacheRatio:.5,
  messages:'PRIVATE_PROMPT',reply:'PRIVATE_REPLY',reasoning:'PRIVATE_REASONING',Authorization:'PRIVATE_KEY'};
 ledger.record(rec);ledger.record({...rec,providerId:'p2',alias:'b',inputTokens:500,cachedTokens:100,outputTokens:200,genWindowMs:1000,ttftMs:300,modelRatio:null});
 ledger.record({...rec,ok:false,status:502,usageReported:false,ttftMs:null,genWindowMs:null});
 ledger.record({...rec,ts:now-864e5});ledger.record({...rec,ts:now-91*864e5});ledger.record({...rec,destination:'official'});
 const q=ledger.query();assert.equal(q.series.length,24);assert.equal(q.totals.requests,3);assert.equal(q.totals.totalTokens,1800);assert.equal(q.totals.successRequests,2);assert.equal(q.totals.avgTtftMs,400);assert.equal(q.totals.avgTokPerSec,100);assert.equal(q.totals.unpricedRequests,2);
 assert.equal(ledger.query({range:'7d'}).series.length,7);assert.equal(ledger.query({range:'30d'}).series.length,30);
 assert.equal(ledger.query({providerId:'p2'}).totals.requests,1);
 assert.equal(ledger.query({range:'all'}).totals.requests,4);
 ledger.flushSync();const raw=readFileSync(file,'utf8');assert.doesNotMatch(raw,/PRIVATE_/);
 const reloaded=new UsageLedger({file,now:()=>now});assert.equal(reloaded.query().totals.totalTokens,1800);
 ledger.clear({providerId:'p1'});assert.equal(ledger.query().totals.requests,1);ledger.clear();assert.equal(ledger.query().totals.requests,0);
});

test('native protocol integration records each completion and failure once with final tokens',async()=>{
 for(const protocol of ['anthropic-messages','openai-responses','chat-completions']){
  for(const fail of [false,true]){
   const records=[];
   const server=createServer((req,res)=>generateNative({model:'registered',request:{...request}},res,{resolve:()=>({...model,apiProtocol:protocol}),credentials:()=>({name:'Synthetic',baseUrl:'https://relay.example/v1',apiKey:'dummy'}),onRecord:r=>records.push(r),fetchImpl:async()=>fail?new Response('{"error":{"message":"synthetic"}}',{status:429}):protocol==='anthropic-messages'?json(anthBody([{type:'text',text:'OK'}])):protocol==='openai-responses'?json(respBody([{type:'message',id:'m',role:'assistant',content:[{type:'output_text',text:'OK'}]}])):json({choices:[{message:{content:'OK'},finish_reason:'stop'}],usage:{prompt_tokens:100,completion_tokens:20}})}));
   await new Promise(r=>server.listen(0,'127.0.0.1',r));
   try{const res=await fetch(`http://127.0.0.1:${server.address().port}`);await res.text();assert.equal(records.length,1);assert.equal(records[0].ok,!fail);assert.equal(records[0].protocol,protocol);assert.equal(records[0].inputTokens,fail?0:100);assert.equal(records[0].status,fail?429:200);}
   finally{server.closeAllConnections();await new Promise(r=>server.close(r));}
  }
 }
});

test('model dialog exposes only three manual protocols and no clone control',()=>{
 const html=readFileSync(new URL('../ui/index.html',import.meta.url),'utf8');
 const app=readFileSync(new URL('../ui/app.js',import.meta.url),'utf8');
 for(const source of [html,app])assert.doesNotMatch(source,/dialogClone|复制为新档位/);
 const protocolSelect=html.match(/<select id="apiProtocol">([\s\S]*?)<\/select>/)?.[1];
 assert.ok(protocolSelect);
 assert.deepEqual([...protocolSelect.matchAll(/value="([^"]+)"/g)].map(m=>m[1]),['chat-completions','anthropic-messages','openai-responses']);
 assert.match(html,/手动选择请求端点协议/);
});

test('UI semantic tabs, boundary button state and independent modal scrolling are explicit',()=>{
 const html=readFileSync(new URL('../ui/index.html',import.meta.url),'utf8');
 const app=readFileSync(new URL('../ui/app.js',import.meta.url),'utf8');
 const tabs=[...html.matchAll(/<button\b[^>]*class="tab(?: active)?"[^>]*>/g)].map(m=>m[0]);
 assert.ok(tabs.length>=9);
 for(const tag of tabs){assert.match(tag,/role="tab"/);assert.match(tag,/aria-selected="(?:true|false)"/);}
 assert.match(html,/select::picker-icon\{display:none!important;content:none!important\}/);
 assert.match(html,/\.modal-body\{[\s\S]*?min-height:0;[\s\S]*?overflow-y:auto;/);
 assert.match(app,/b\.disabled = b\.dataset\.edgeDisabled === '1'/);
 assert.match(app,/e\.target\.closest\('\.order-group, \.order-btn'\)/);
 assert.match(app,/ranks\.filter\(m => m\.hasPricing && m\.costUsd !== null\)/);
});

test('Messages maps newer Claude thinking adaptively and preserves explicit settings',()=>{
 const legacy=buildAnthropicPayload(envelope,{...model,model:'claude-sonnet-4-5',maxOutputTokens:32000});
 assert.deepEqual(legacy.thinking,{type:'enabled',budget_tokens:8192});
 for(const name of ['claude-opus-4-7','claude-opus-5-5']){
  const p=buildAnthropicPayload(envelope,{...model,model:name,reasoningEffort:'max',temperature:.6,topP:.8});
  assert.deepEqual(p.thinking,{type:'adaptive'});assert.equal(p.output_config.effort,'max');
  assert.equal(p.temperature,undefined);assert.equal(p.top_p,undefined);
 }
 const sonnet=buildAnthropicPayload(envelope,{...model,model:'claude-sonnet-4-6',reasoningEffort:'max'});
 assert.equal(sonnet.output_config.effort,'high');
 const none=buildAnthropicPayload(envelope,{...model,model:'claude-opus-4-7',reasoningEffort:'none'});
 assert.deepEqual(none.thinking,{type:'disabled'});
 const explicit=buildAnthropicPayload(envelope,{...model,model:'claude-opus-4-7',extraParams:{thinking:{type:'enabled',budget_tokens:4096}}});
 assert.deepEqual(explicit.thinking,{type:'enabled',budget_tokens:4096});
 const forced=buildAnthropicPayload({request:{...request,toolConfig:{functionCallingConfig:{mode:'ANY'}}}},{...model,model:'claude-opus-4-7'});
 assert.equal(forced.thinking,undefined);assert.equal(forced.output_config,undefined);
});

test('common capacity shortcuts do not imply capabilities or reject existing custom windows',async()=>{
 const html=readFileSync(new URL('../ui/index.html',import.meta.url),'utf8');
 const preset=html.match(/id="contextPresets"[\s\S]*?<\/div>/)?.[0] || '';
 assert.deepEqual([...preset.matchAll(/data-ctx="(\d+)"/g)].map(m=>Number(m[1])),[32768,65536,128000,200000,400000,1048576]);
 assert.match(html,/实际容量以渠道声明为准/);
 const p=load().providers[0];
 const large={providerId:p.id,model:'custom-declared-window',maxInputTokens:2097152,maxOutputTokens:524288,configSource:'upstream'};
 const small={providerId:p.id,model:'small-window',maxInputTokens:128000,maxOutputTokens:16384};
 const initial=selectModels([large,small]).selected;
 const updated=selectModels([initial[1],{...initial[0],displayName:'Custom capacity preserved'}]).selected;
 assert.equal(updated[1].alias,initial[0].alias);
 assert.equal(updated[1].maxInputTokens,2097152);assert.equal(updated[1].maxOutputTokens,524288);
 const {extractUpstreamCapabilities}=await import('../lib/provider.mjs');
 const declared=extractUpstreamCapabilities({context_length:2097152,max_output_tokens:524288});
 assert.equal(declared.detectedContextTokens,2097152);assert.equal(declared.detectedOutputTokens,524288);
 assert.throws(()=>selectModels([{...large,maxOutputTokens:3000000}]),/不超过上下文窗口/);
});

test('UI custom properties use isolated --mb- namespace and survive host preload inline variables',()=>{
 const html=readFileSync(new URL('../ui/index.html',import.meta.url),'utf8');
 const app=readFileSync(new URL('../ui/app.js',import.meta.url),'utf8');
 const declarations=[...html.matchAll(/(--[a-z][a-z0-9-]*)\s*:/g)].map(m=>m[1]);
 const references=[...html.matchAll(/var\(\s*(--[a-z][a-z0-9-]*)/g)].map(m=>m[1]);
 assert.ok(declarations.length>60);assert.ok(references.length>100);
 for(const name of [...declarations,...references])assert.ok(name.startsWith('--mb-'),name);
 for(const name of references)assert.ok(declarations.includes(name),'Missing declaration '+name);
 const palette=theme=>html.match(new RegExp('html\\[data-theme="'+theme+'"\\] body\\{([\\s\\S]*?)\\}'))?.[1];
 assert.match(palette('dark'),/--mb-text-muted:#94949e;/);
 assert.match(palette('light'),/--mb-text-muted:#63636e;/);
 assert.doesNotMatch(html,/var\(\s*--(?:muted|background|foreground)\b/);
 const helpers=app.slice(app.indexOf('function parseColorLuminance('),app.indexOf('function applyTheme('));
 const {parseColorLuminance:lum,themeFromHostVars:detect}=runInNewContext(helpers+';({parseColorLuminance,themeFromHostVars})');
 for(const [color,theme] of [['#070708','dark'],['#fafafa','light'],['#000','dark'],['#ffff','light'],['#000000ff','dark'],['rgb(7 7 8)','dark'],['rgb(250 250 250 / 1)','light'],['rgba(250.5, 250, 250, 1)','light'],['color(srgb 0.02 0.02 0.03)','dark']]){
   assert.equal(detect({'--background':color}),theme,color);
   assert.ok(Number.isFinite(lum(color)),color);
 }
 assert.equal(detect({'--vscode-editor-background':'#fafafa'}),'light');
 assert.equal(detect({'--content':'#070708'}),'dark');
 assert.equal(detect({'--foreground':'#ffffff'}),'dark');
 assert.equal(detect({'--vscode-foreground':'#111113'}),'light');
 assert.equal(detect({'--muted':'rgb(255 255 255 / 0.042)'}),null);
 assert.equal(detect({'--background':'#070708','--muted':'rgb(255 255 255 / 0.042)'}),'dark');
 assert.equal(lum('invalid'),null);assert.equal(detect(undefined),null);
 // Execute the actual initialization and message handlers with synthetic host state.
 const themeSource=app.slice(app.indexOf('function parseColorLuminance('),app.indexOf('/* Close floating window'));
 const fixture=({urlTheme=null,host={},standalone=false,systemLight=false}={})=>{
   const root={dataset:{},style:{getPropertyValue:name=>host[name]||''}};
   const controls=new Map(),events={};
   const window={addEventListener:(type,fn)=>{events[type]=fn},matchMedia:()=>({matches:systemLight})};
   window.parent=standalone?window:{};if(!standalone)window.sidecar={};
   const sandbox={document:{documentElement:root},window,params:{get:()=>urlTheme},
     $:id=>{if(!controls.has(id))controls.set(id,{toggleAttribute:()=>{}});return controls.get(id)}};
   runInNewContext('let manualTheme=null,usageData=null;'+themeSource,sandbox);
   return {root,controls,message:data=>events.message({data})};
 };
 const pane=fixture({host:{'--background':'#fafafa'}});
 assert.equal(pane.root.dataset.theme,'light');assert.equal(pane.root.style.colorScheme,'light');
 pane.message({type:'theme-change',payload:{cssVariables:{'--background':'#070708','--muted':'rgb(255 255 255 / 0.042)'}}});
 assert.equal(pane.root.dataset.theme,'dark');
 pane.controls.get('themeToggle').onclick();assert.equal(pane.root.dataset.theme,'light');
 pane.message({type:'theme-change',payload:{cssVariables:{'--background':'#070708'}}});
 assert.equal(pane.root.dataset.theme,'light','Manual selection remains authoritative');
 const sidebar=fixture({urlTheme:'dark',host:{'--background':'#fafafa'}});
 assert.equal(sidebar.root.dataset.theme,'dark','URL overrides preloaded host state');
 sidebar.message({type:'bridge-host-theme',theme:'light'});assert.equal(sidebar.root.dataset.theme,'light');
 assert.equal(fixture({standalone:true,systemLight:true}).root.dataset.theme,'light');
 assert.equal(fixture().root.dataset.theme,'dark');
});

test('management footer omits duplicate counters and keeps accessible sync and usage views',()=>{
 const html=readFileSync(new URL('../ui/index.html',import.meta.url),'utf8');
 const app=readFileSync(new URL('../ui/app.js',import.meta.url),'utf8');
 for(const source of [html,app]){
  assert.doesNotMatch(source,/diagDrawer|requestCount|第三方调用|\u2014|\u2013|\u00b7/);
 }
 assert.match(html,/<footer class="channel-foot">[\s\S]*?id="syncNativeBtn"/);
 assert.match(html,/id="usageView"/);assert.match(html,/id="usageDetailDialog"/);
 assert.match(html,/<button id="statusPill"[^>]*type="button"/);
 assert.doesNotMatch(html,/transition:\s*all\b|font-size:\s*10(?:\.5)?px/);
});


test('sandbox dialogs and option B controls handle cancellation, empty states and busy recovery',async()=>{
 const html=readFileSync(new URL('../ui/index.html',import.meta.url),'utf8');
 const app=readFileSync(new URL('../ui/app.js',import.meta.url),'utf8');
 assert.doesNotMatch(app,/\b(?:prompt|confirm|alert)\s*\(/);
 const ids=new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m=>m[1]));
 for(const [,id] of app.matchAll(/\$\('([^']+)'\)/g))assert.ok(ids.has(id),'Missing DOM ID '+id);
 for(const id of ['manualAddDialog','manualModelInput','manualAddForm','confirmDialog','confirmCancel','confirmAccept'])assert.ok(ids.has(id));
 const controls=new Map(),calls={api:[],draft:[],messages:[],parent:0};
 const node=id=>{
   if(!controls.has(id)){
     const listeners=new Map();
     controls.set(id,{value:'',open:false,returnValue:'',disabled:false,hidden:false,textContent:'',dataset:{},checked:false,
       classList:{toggle(){},add(){},remove(){}},focus(){this.focused=true},
       addEventListener(type,fn,opts){const list=listeners.get(type)||[];list.push({fn,once:opts?.once});listeners.set(type,list)},
       emit(type,event={}){for(const entry of [...(listeners.get(type)||[])]){if(entry.once)listeners.set(type,listeners.get(type).filter(x=>x!==entry));entry.fn(event)}},
       showModal(){this.open=true},close(value=''){this.returnValue=value;this.open=false;this.emit('close')},
       click(){if(!this.disabled)return this.onclick?.({target:this})},
       requestSubmit(){return this.onsubmit?.({preventDefault(){}})},
     });
   }
   return controls.get(id);
 };
 for(const id of ids)node(id);
 const tabs=['all','available','imported'].map(tab=>({dataset:{tab}}));
 const windowEvents={};
 const context={pending:false,current:'',activeTab:'all',models:[],metadata:{},checked:new Set(),editing:null,usageData:null,
   state:{providers:[{id:'p'}],selected:[]},$:node,
   document:{body:{classList:{add(){},remove(){}}},querySelectorAll:selector=>selector==='button'?[...controls.values()]:tabs},
   window:{addEventListener:(type,fn)=>{windowEvents[type]=fn},parent:{postMessage(){calls.parent++}}},
   message:(...args)=>calls.messages.push(args),saveDraft:patch=>calls.draft.push(patch),setTabActive(){},renderStatus(){},updateProtocolHint(){},
   api:async(action,body)=>{calls.api.push({action,body});return {providers:[],selected:[]}},
   renderProviders(){},fieldProvider(){},refresh:async()=>{},
 };
 context.renderModels=()=>context.syncControlStates();
 const slice=(start,end)=>{const a=app.indexOf(start),b=app.indexOf(end,a+start.length);assert.ok(a>=0&&b>a);return app.slice(a,b)};
 runInNewContext(slice('function askConfirm(','function syncCapacityPreviews(')+
   slice('function record(','function syncProviderKeyBadge(')+slice('async function busy(','function providerById(')+
   slice('let manualDialogClosedAt =',"$('import').onclick =")+
   slice("$('remove').onclick =","$('applyNative').onclick =")+
   slice("$('addProvider').onclick =","$('toggleKey').onclick =")+
   slice('/* Close floating window','/* ---------------- Formatting'),context);
 context.syncControlStates();
 for(const id of ['manualAdd','discover','selectVisible','import','usageClear','openUsageDetails'])assert.equal(node(id).disabled,true,id);
 context.current='p';context.models=['mounted','alpha','beta','embed','alpha'];
 context.state.selected=[{providerId:'p',model:'mounted'}];context.metadata={embed:{supportsGeneration:false}};
 context.syncControlStates();
 assert.equal(node('selectVisible').textContent,'全选未导入 (2)');
 assert.equal(node('manualAdd').disabled,false);
 node('selectVisible').click();assert.deepEqual([...context.checked],['alpha','beta']);
 assert.equal(node('selectVisible').textContent,'取消全选');
 node('selectVisible').click();assert.equal(context.checked.size,0);
 node('filter').value='beta';context.syncControlStates();node('selectVisible').click();
 assert.deepEqual([...context.checked],['beta']);
 node('filter').value='missing';context.syncControlStates();assert.equal(node('selectVisible').disabled,true);
 context.activeTab='imported';context.syncControlStates();assert.equal(node('selectVisible').hidden,true);
 context.checked.clear();context.syncControlStates();assert.equal(node('import').hidden,true);
 context.activeTab='all';node('filter').value='';context.models=[];context.syncControlStates();
 assert.equal(node('selectVisible').disabled,true);
 await context.busy(async()=>{});assert.equal(node('selectVisible').disabled,true,'busy completion must retain empty-state disablement');
 context.usageData={totals:{requests:3},recent:[]};context.syncControlStates();
 assert.equal(node('usageClear').disabled,false);assert.equal(node('openUsageDetails').disabled,true);
 context.usageData.recent=[{}];context.syncControlStates();assert.equal(node('openUsageDetails').disabled,false);
 // The modal opens even though the iframe cannot show native prompt/confirm windows.
 node('manualAdd').click();assert.equal(node('manualAddDialog').open,true);
 node('manualModelInput').value='  ';node('manualAddForm').requestSubmit();
 assert.equal(node('manualAddError').hidden,false);assert.equal(node('manualAddDialog').open,true);
 node('manualModelInput').value='x'.repeat(241);node('manualAddForm').requestSubmit();
 assert.equal(context.models.length,0,'invalid IDs never mutate the local list');
 node('manualModelInput').value='alpha, alpha，mounted\nbeta';node('filter').value='hidden-by-filter';
 node('manualModelInput').emit('keydown',{key:'Enter',shiftKey:true,isComposing:false,preventDefault(){assert.fail('Shift+Enter should insert a newline')}});
 assert.equal(node('manualAddDialog').open,true);
 node('manualModelInput').emit('keydown',{key:'Enter',shiftKey:false,isComposing:true,preventDefault(){assert.fail('IME input should not submit')}});
 node('manualModelInput').emit('keydown',{key:'Enter',shiftKey:false,isComposing:false,preventDefault(){},stopPropagation(){}});
 assert.equal(node('manualAddDialog').open,false);assert.equal(node('filter').value,'');
 node('manualAdd').onclick({detail:0});assert.equal(node('manualAddDialog').open,false,'same keyboard activation must not reopen modal');
 node('manualAdd').onclick({detail:1});assert.equal(node('manualAddDialog').open,true,'pointer clicks can immediately reopen modal');
 node('manualAddDialog').close();
 assert.equal(node('filter').focused,true,'submission moves focus away from the opener');
 assert.deepEqual([...context.checked],['alpha','beta']);assert.equal(context.activeTab,'all');
 assert.equal(calls.api.length,0,'manual IDs remain local until explicitly imported');
 assert.match(calls.messages.at(-1)[0],/1 个模型已挂载/);
 node('manualAdd').click();node('manualModelInput').value='mounted';node('manualAddForm').requestSubmit();
 assert.match(calls.messages.at(-1)[0],/均已挂载/);
 node('manualAdd').click();node('manualAddDialog').emit('cancel',{preventDefault(){}});
 assert.equal(node('manualAddDialog').open,false);
 // Each dismissal must settle the promise to false and must not reach a mutation API.
 for(const dismiss of ['button','escape','backdrop','close']){
   const question=context.askConfirm({title:'Synthetic confirmation',body:'Synthetic body',confirmText:'Delete'});
   assert.equal(node('confirmDialog').open,true);assert.equal(context.pending,false);
   if(dismiss==='button')node('confirmCancel').click();
   else if(dismiss==='escape')node('confirmDialog').emit('cancel',{preventDefault(){}});
   else if(dismiss==='backdrop')node('confirmDialog').onclick({target:node('confirmDialog')});
   else node('confirmDialog').close();
   assert.equal(await question,false,dismiss);
 }
 const accepted=context.askConfirm({title:'Approve',body:'Synthetic only'});
 assert.equal(await context.askConfirm({title:'Duplicate',body:''}),false,'duplicate modal requests are rejected');
 node('confirmAccept').click();assert.equal(await accepted,true);
 const cancelledRemoval=node('remove').click();assert.equal(node('confirmDialog').open,true);
 assert.equal(calls.api.length,0);node('confirmCancel').click();await cancelledRemoval;
 assert.equal(calls.api.length,0,'cancelled provider removal never reaches backend');
 context.pending=true;assert.equal(await context.askConfirm({title:'Busy',body:''}),false);context.pending=false;
 const escape=target=>windowEvents.keydown({key:'Escape',target,defaultPrevented:false});
 node('manualAdd').click();escape({closest:()=>node('manualAddDialog')});
 assert.equal(calls.parent,0,'inner dialog Escape must not close floating parent');
 node('manualAddDialog').close();escape({closest:()=>null});assert.equal(calls.parent,1);
 node('addProvider').click();assert.equal(context.current,'');assert.equal(context.models.length,0);
 assert.equal(context.checked.size,0);assert.equal(Object.keys(context.metadata).length,0);
 assert.equal(node('manualAdd').disabled,true);assert.equal(node('discover').disabled,true);
 assert.equal(calls.draft.at(-1).providerId,'');
 runInNewContext(slice('function parseHeadersJson(','function fieldProvider(')+slice("$('save').onclick =","$('discover').onclick ="),context);
 node('baseUrl').value='not-a-url';
 node('apiKey').emit('keydown',{key:'Enter',isComposing:true,preventDefault(){assert.fail('IME should not save')}});
 assert.equal(calls.api.length,0);
 await node('save').click();assert.match(calls.messages.at(-1)[0],/https:\/\//);assert.equal(calls.api.length,0);
 let saved=0;node('save').onclick=()=>saved++;
 node('apiKey').emit('keydown',{key:'Enter',isComposing:false,preventDefault(){}});
 assert.equal(saved,1,'provider form supports Enter without triggering IME saves');
 context.current='p';context.activeTab='all';context.checked.add('manual-keep');context.models=['manual-keep'];
 context.syncControlStates();
 context.api=async action=>{assert.equal(action,'discover');return {models:['synth-alpha'],metadata:{}}};
 runInNewContext(slice("$('discover').onclick =",'let manualDialogClosedAt ='),context);
 await node('discover').click();
 assert.deepEqual([...context.models],['manual-keep','synth-alpha'],'discovery retains checked manual cards in view');
 assert.equal(context.checked.has('manual-keep'),true);
 assert.equal(node('import').textContent,'导入并挂载 (1)');
});
