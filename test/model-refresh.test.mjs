import test from 'node:test';import assert from 'node:assert/strict';
import {refreshNativeModelEndpoint} from '../lib/native-model-refresh.mjs';
import {mergeNativeModelState,accountStateFingerprint} from '../lib/native-model-state.mjs';
const official='https://daily-cloudcode-pa.googleapis.com',local='http://127.0.0.1:2/native/synthetic';
function setup({failFetch=false,badCount=false,badReducer=false}={}){
 let state={userStatus:{userTier:{id:'official'},planStatus:{credits:11n},permissions:{original:true},cascadeModelConfigData:{clientModelConfigs:[{modelId:'official'}],defaultOverrideModelConfig:{model:'official-default'}}}};
 const calls=[],originalTier=state.userStatus.userTier;
 const client={setCloudCodeURL:async value=>calls.push(value.url),getCascadeModelConfigData:async()=>({clientModelConfigs:badCount?[{modelId:'official'}]:[{modelId:'official'},{modelId:'agy-native-test'}],clientModelSorts:[],groupedModels:{}})};
 const core={cloudCodeService:{getAvailableModels:async()=>{if(failFetch)throw Error('synthetic catalogue failure');state={userStatus:{...state.userStatus,planStatus:{credits:22n}}};return{models:{official:{},'agy-native-test':{}}}}}};
 const store={getState:()=>state,dispatch:action=>{state={userStatus:action.payload};if(badReducer&&!action.rollback)state.userStatus={...state.userStatus,permissions:{original:false}}}};
 let actions=0;const reducer={actions:{setUserStatus:payload=>({payload,rollback:actions++>0})}};
 const options={client,core,store,reducer,cache:new Map(),endpoint:local,restoreEndpoint:official,merge:mergeNativeModelState,fingerprint:accountStateFingerprint,externalIds:['agy-native-test']};
 return{calls,store,options,originalTier};
}
test('refresh preserves latest concurrent quota/account update instead of replacing it with stale data',async()=>{const f=setup();const r=await refreshNativeModelEndpoint(f.options);assert.equal(r.accountStatePreserved,true);assert.equal(f.store.getState().userStatus.planStatus.credits,22n);assert.equal(f.store.getState().userStatus.userTier,f.originalTier);assert.deepEqual(f.calls,[local]);assert.equal(f.store.getState().userStatus.cascadeModelConfigData.defaultOverrideModelConfig.model,'official-default')});
test('catalogue fetch failure restores official endpoint before reporting an error',async()=>{const f=setup({failFetch:true});await assert.rejects(refreshNativeModelEndpoint(f.options),/catalogue failure/);assert.deepEqual(f.calls,[local,official]);assert.equal(f.store.getState().userStatus.cascadeModelConfigData.clientModelConfigs.length,1)});
test('missing imported model restores official transport without publishing a partial model list',async()=>{const f=setup({badCount:true});await assert.rejects(refreshNativeModelEndpoint(f.options),/目录与已导入模型不符/);assert.deepEqual(f.calls,[local,official]);assert.equal(f.store.getState().userStatus.cascadeModelConfigData.clientModelConfigs.length,1)});
test('unexpected account mutation is reverted and official transport restored',async()=>{const f=setup({badReducer:true});await assert.rejects(refreshNativeModelEndpoint(f.options),/账号状态保护/);assert.deepEqual(f.calls,[local,official]);assert.deepEqual(f.store.getState().userStatus.permissions,{original:true})});
test('unknown renderer reducer is rejected before touching transport or account',async()=>{const f=setup();f.options.reducer=null;await assert.rejects(refreshNativeModelEndpoint(f.options),/未定位到唯一的原生 userStatus 更新器/);assert.deepEqual(f.calls,[])});
