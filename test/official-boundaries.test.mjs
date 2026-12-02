import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
const temp=mkdtempSync(join(tmpdir(),'agy-official-boundaries-'));
process.env.AGY_MODEL_BRIDGE_TEST_ROOT=temp;
const {atomicJson}=await import('../lib/store.mjs');
const {injectCatalogue,idFor}=await import('../lib/native-protocol.mjs');
const {NativeSessions,sessionHash}=await import('../lib/native-sessions.mjs');
const model={providerId:'synthetic',alias:'synthetic/test-model',model:'test-model',maxInputTokens:32768,maxOutputTokens:4096,reasoningEffort:'off'};
atomicJson(join(temp,'connections.json'),{providers:[{id:'synthetic',baseUrl:'https://synthetic.invalid/v1'}],selected:[model]});
const cid='11111111-2222-3333-4444-555555555555';
function registry(){const s=new NativeSessions({persist:false});s.setCatalogue(injectCatalogue({models:{official:{model:'MODEL_PLACEHOLDER_M400'}}},[model]));return s}
test('stale third-party session pin must never redirect an explicit official main generation',()=>{
 const s=registry();s.pin({cascadeId:cid,modelId:idFor(model)});
 assert.equal(s.resolve({model:'official-title',requestType:'checkpoint',request:{sessionId:sessionHash(cid)}}),idFor(model));
 assert.equal(s.resolve({model:'official',requestType:'agent',request:{sessionId:sessionHash(cid)}}),undefined);
 assert.equal(s.resolve({model:'official-title',requestType:'checkpoint',request:{sessionId:sessionHash(cid)}}),undefined);
});
test('a known third-party model cannot silently become official when its enum is stale',()=>{
 const s=registry();assert.throws(()=>s.pin({cascadeId:cid,modelId:idFor(model),modelEnum:999999}),/编号|冲突|不匹配/);
});
test('original catalogue entries are preserved even if their id resembles the plugin namespace',()=>{
 const original={models:{'agy-native-official-id':{displayName:'Official namespace collision',model:'MODEL_PLACEHOLDER_M400',disabled:true,quotaInfo:{remainingFraction:.2}},normal:{model:'MODEL_PLACEHOLDER_M401'}},agentModelSorts:[{displayName:'Recommended',groups:[{displayName:'Official',modelIds:['agy-native-official-id','normal']}]}],tier:{id:'untouched'},defaultAgentModelId:'normal',upgradeSubscriptionUri:'https://official.invalid/upgrade'};
 const result=injectCatalogue(original,[model]);
 assert.deepEqual(result.models['agy-native-official-id'],original.models['agy-native-official-id']);
 assert.deepEqual(result.agentModelSorts[0].groups[0].modelIds.slice(0,2),['agy-native-official-id','normal']);
 assert.deepEqual(result.tier,original.tier);assert.equal(result.defaultAgentModelId,'normal');assert.equal(result.upgradeSubscriptionUri,original.upgradeSubscriptionUri);
});
test.after(()=>rmSync(temp,{recursive:true,force:true}));
