import test from 'node:test';
import {testTransport} from './helpers/transport.mjs';
import assert from 'node:assert/strict';
import {installNativeRequestHooks} from '../lib/native-request-hooks.mjs';
const external='agy-native-test',cid='11111111-2222-3333-4444-555555555555';
function fixture({pinResult,fail=false}={}){
 const sent=[],pins=[],endpoints=[];
 const start=async function(payload,options){sent.push({type:'start',payload,options,self:this});return{cascadeId:cid}};
 const send=async function(payload,options){sent.push({type:'send',payload,options,self:this});return{ok:true}};
 const client={startCascade:start,sendUserCascadeMessage:send,setCloudCodeURL:async value=>endpoints.push(value)};
 const transport=testTransport('http://127.0.0.1:2/native/synthetic');
 const host={fetch:async(_url,request)=>{if(_url.endsWith('/health')){if(fail)throw Error('synthetic local manager unavailable');return new Response('{}');}if(_url.includes('/api/native-transport-'))return transport(_url,request);const value=JSON.parse(request.body);pins.push(value);if(fail)throw new Error('synthetic local manager unavailable');return new Response(JSON.stringify(pinResult||{external:value.modelEnum===2200||value.modelId===external,modelId:value.modelEnum===2200||value.modelId===external?external:null}),{status:200})}};
 const options={config:{clientModelConfigs:[{modelId:'official',modelOrAlias:{choice:{case:'model',value:1400}}},{modelId:external,modelOrAlias:{choice:{case:'model',value:2200}}}]},externalIds:[external],managerUrl:'http://127.0.0.1:1',managerToken:'synthetic',nativeUrl:'http://127.0.0.1:2/native/synthetic'};
 installNativeRequestHooks(host,client,options);return{client,host,options,sent,pins,endpoints,start,send};
}
test('official payload, options, model, useAiCredits and permission references pass unchanged',async()=>{
 const f=fixture();const permissions={manualOnly:true};const payload={cascadeId:cid,cascadeConfig:{plannerConfig:{planModel:1400,modelName:external,useAiCredits:true},permissions}};const options={signal:new AbortController().signal};
 await f.client.sendUserCascadeMessage(payload,options);
 assert.equal(f.sent[0].payload,payload);assert.equal(f.sent[0].options,options);assert.equal(payload.cascadeConfig.permissions,permissions);
 assert.equal(payload.cascadeConfig.plannerConfig.useAiCredits,true);assert.equal(f.pins.length,0);assert.equal(f.endpoints.length,0);
});
test('unknown or stale third-party enum is rejected before model send',async()=>{
 const f=fixture();await assert.rejects(f.client.sendUserCascadeMessage({cascadeId:cid,cascadeConfig:{plannerConfig:{planModel:999999,modelName:external}}}),/不匹配/);assert.equal(f.sent.length,0);assert.equal(f.pins.length,0);
});
test('routing handshake disagreement stops third-party traffic without an official fallback',async()=>{
 const f=fixture({pinResult:{external:false,modelId:null}});await assert.rejects(f.client.sendUserCascadeMessage({cascadeId:cid,cascadeConfig:{plannerConfig:{planModel:2200,modelName:external}}}),/不一致/);assert.equal(f.sent.length,0);assert.equal(f.endpoints.length,1);assert.equal(f.endpoints[0].url,f.options.nativeUrl);
});
test('manager failure does not globally reset another window or allow third-party request fallback',async()=>{
 const f=fixture({fail:true});await assert.rejects(f.client.sendUserCascadeMessage({cascadeId:cid,cascadeConfig:{plannerConfig:{planModel:2200,modelName:external}}}),/unavailable/);assert.equal(f.sent.length,0);assert.ok(f.endpoints.every(e=>e.url===f.options.nativeUrl));assert.ok(f.host.__agyNativeModelHooks);
});
test('official start clears a reused conversation pin before a later message',async()=>{
 const f=fixture();f.host.__agyNativeModelHooks.externalSessions.add(cid);await f.client.startCascade({requestedModel:1400});assert.equal(f.pins[0].modelEnum,1400);assert.equal(f.pins[0].modelId,'official');assert.equal(f.endpoints.length,0);
});
test('unrelated official calls have no dependency on the supplier management service',async()=>{const f=fixture({fail:true});await f.client.startCascade({requestedModel:1400});await f.client.sendUserCascadeMessage({cascadeId:cid,cascadeConfig:{plannerConfig:{planModel:1400}}});assert.equal(f.sent.length,2);assert.equal(f.pins.length,0);assert.equal(f.endpoints.length,0)});
test('repeat installation does not stack wrappers; detach restores exact client methods',()=>{
 const f=fixture();const wrapped=f.client.sendUserCascadeMessage;installNativeRequestHooks(f.host,f.client,f.options);assert.equal(f.client.sendUserCascadeMessage,wrapped);f.host.__agyNativeModelHooks.dispose();assert.equal(f.client.sendUserCascadeMessage,f.send);assert.equal(f.client.startCascade,f.start);assert.equal(f.host.__agyNativeModelHooks,undefined);
});
