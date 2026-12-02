import test from 'node:test';
import assert from 'node:assert/strict';
import {createContext,runInContext} from 'node:vm';
import {isUserStatusSlice,resolveModelCache,resolveRendererCapabilities} from '../lib/native-renderer.mjs';
import {refreshNativeModelEndpoint} from '../lib/native-model-refresh.mjs';
import {mergeNativeModelState,accountStateFingerprint} from '../lib/native-model-state.mjs';

function fixture({renamed = false} = {}) {
  const names = renamed ? ['sliceNext', 'flagsNext', 'mapNext', 'entryNext', 'loadNext'] : ['Y3a', 'Ij', 'xJd', 'yJd', 'zJd'];
  const [slice, flags, map, entry, loader] = names;
  const context = createContext({isUserStatusSlice,resolveModelCache,resolveRendererCapabilities});
  runInContext(`
    var writes = 0, endpoints = [], probes = 0;
    var state = {userStatus:{email:'synthetic@example.invalid',userTier:{id:'official'},cascadeModelConfigData:{clientModelConfigs:[{modelId:'official'}]}}};
    var client = {setCloudCodeURL:async v=>endpoints.push(v.url),getCascadeModelConfigData:async()=>({clientModelConfigs:[]})};
    var core = {authService:{_lsClient:client},cloudCodeService:{getAvailableModels:async()=>({models:{official:{}}})}};
    var store = {getState:()=>state,dispatch:()=>{writes++},subscribe:()=>()=>{}};
    var anchor = {__reactFiber$test:{tag:10,memoizedProps:{value:{core}},return:{tag:10,memoizedProps:{value:{store}},return:null}}};
    var document = {querySelectorAll:()=>[anchor]};
    var __APP_CONFIG__ = {appVersion:'2.37.0'};
    const ${slice} = {name:'userStatus',reducer:(s)=>s,actions:{setUserStatus:Object.assign(payload=>({type:'userStatus/setUserStatus',payload}),{type:'userStatus/setUserStatus'})}};
    var ${flags} = {stateProvider:{getState:()=>({'orchestrator-model-roles':{keyString:'orchestrator-model-roles',payload:{case:'string',value:'{"executors":[],"orchestrators":[]}'}}}),setState:()=>{writes++},onDidChange:()=>()=>{}}};
    const ${map} = new WeakMap;
    function ${entry}(service){var entry=${map}.get(service);entry||(entry={},${map}.set(service,entry));return entry}
    function ${loader}(service){var entry=${entry}(service);if(entry.result&&Date.now()-entry.result.fetchedAtMs<3e5)return Promise.resolve(entry.result.response);entry.inFlight||(entry.inFlight=service.getAvailableModels().then(response=>{entry.result={response,fetchedAtMs:Date.now()};return response}).finally(()=>{entry.inFlight=undefined}));return entry.inFlight}
    function X3a(payload){return payload.cascadeModelConfigData?.errorMessage}
    function bHd(payload){return JSON.stringify(payload)}
    var Cj = {unrelated:true};
    Object.defineProperty(globalThis,'throwingGetter',{get(){throw Error('must not evaluate accessor')}});
    var window = globalThis;
  `, context);
  const resolve = (mode = 'attach', additional = '') => runInContext(`resolveRendererCapabilities(window,${JSON.stringify([slice, map])}${additional},{isSlice:isUserStatusSlice,findCache:resolveModelCache,mode:${JSON.stringify(mode)}})`, context);
  return {context,resolve,names};
}

test('renderer locates renamed slice, var provider and empty lexical cache without dispatching', () => {
  for (const renamed of [false,true]) {
    const f = fixture({renamed}), found = f.resolve();
    assert.equal(found.diagnostics.userStatusSlice,f.names[0]);
    assert.equal(found.diagnostics.orchestratorProvider,f.names[1]);
    assert.equal(found.diagnostics.modelCache,f.names[2]);
    assert.equal(found.diagnostics.modelLoader,f.names[4]);
    assert.equal(runInContext('writes',f.context),0);
    assert.equal(runInContext(`${f.names[2]}.has(core.cloudCodeService)`,f.context),false);
    assert.equal(isUserStatusSlice(runInContext('X3a',f.context)),false);
  }
});

test('renderer rejects ambiguous slices and missing cache relation before changing transport', () => {
  const f = fixture();
  runInContext('var otherSlice={...Y3a}',f.context);
  assert.throws(()=>f.resolve(),/slice 存在歧义/);
  assert.equal(runInContext('writes+endpoints.length',f.context),0);
  const g = fixture();
  runInContext('zJd=function(){throw Error("must not call")}',g.context);
  assert.throws(()=>g.resolve(),/缓存调用关系/);
  assert.equal(runInContext('writes+endpoints.length',g.context),0);
});

test('cache discovery follows model loader relation and leaves unrelated service caches untouched', () => {
  const f = fixture();
  runInContext('var unrelated=new WeakMap;unrelated.set(core.cloudCodeService,{result:{response:{models:{}},fetchedAtMs:1}});xJd.set(core.cloudCodeService,{result:{response:{models:{official:{}}},fetchedAtMs:2}})',f.context);
  const found = f.resolve();
  found.cache.delete(found.core.cloudCodeService);
  assert.equal(runInContext('xJd.has(core.cloudCodeService)',f.context),false);
  assert.equal(runInContext('unrelated.has(core.cloudCodeService)',f.context),true);
});

test('transport recovery discovery works with missing Redux, signed-out state and no lexical names', () => {
  const f = fixture();
  runInContext('anchor.__reactFiber$test.return=null;state.userStatus=null;delete client.getCascadeModelConfigData',f.context);
  const found = f.resolve('transport');
  assert.equal(found.store,null);
  assert.equal(typeof found.client.setCloudCodeURL,'function');
});

test('inspection validates cached binding hints and falls back when symbols change', () => {
  const f = fixture();
  f.resolve();
  assert.equal(f.resolve('inspect').diagnostics.discovery,'validated-hints');
  runInContext('var newFlags=Ij;Ij=null',f.context);
  const changed=f.resolve('inspect');
  assert.equal(changed.diagnostics.discovery,'full');
  assert.equal(changed.diagnostics.orchestratorProvider,'newFlags');
  assert.equal(runInContext('writes',f.context),0);
});

test('restore discovery still identifies reducer and cache for clearing imported UI models', () => {
  const f = fixture(), found = f.resolve('restore');
  assert.equal(found.diagnostics.userStatusSlice,'Y3a');
  assert.equal(found.diagnostics.modelCache,'xJd');
  assert.equal(runInContext('writes',f.context),0);
});

test('inlined model cache accessor is located while two matching maps remain ambiguous', () => {
  const f = fixture();
  runInContext(`zJd=function(service){
    var entry=xJd.get(service);entry||(entry={},xJd.set(service,entry));
    if(entry.result&&Date.now()-entry.result.fetchedAtMs<3e5)return Promise.resolve(entry.result.response);
    entry.inFlight||(entry.inFlight=service.getAvailableModels().then(response=>{
      entry.result={response,fetchedAtMs:Date.now()};return response
    }));return entry.inFlight
  }`,f.context);
  const found=f.resolve();
  assert.equal(found.diagnostics.modelCache,'xJd');
  assert.equal(found.diagnostics.modelCacheAccessor,'zJd');
  assert.equal(found.diagnostics.modelLoader,'zJd');
  assert.equal(found.diagnostics.attachError,null);
  runInContext(`var otherMap=new WeakMap;
    zJd=function(service){
    var entry=xJd.get(service);entry||(entry={},xJd.set(service,entry));
    var second=otherMap.get(service);otherMap.set(service,second||{});
    if(entry.result&&entry.result.fetchedAtMs>0)return entry.result.response;
    entry.inFlight=service.getAvailableModels().then(response=>{
      entry.result={response,fetchedAtMs:Date.now()};return entry.result.response
    });return entry.inFlight
  }`,f.context);
  assert.throws(()=>f.resolve(),/缓存存在歧义/);
  assert.equal(runInContext('writes+endpoints.length',f.context),0);
});

test('inspection reports attach blockers without dispatching or changing transport', () => {
  const healthy=fixture();
  assert.equal(healthy.resolve('inspect').diagnostics.attachError,null);
  const noCache=fixture();
  runInContext('zJd=function(){}',noCache.context);
  assert.match(noCache.resolve('inspect').diagnostics.attachError,/缓存调用关系/);
  assert.throws(()=>noCache.resolve(),/缓存调用关系/);
  const noSlice=fixture();
  runInContext("Y3a.actions.setUserStatus.type='unrelated/action'",noSlice.context);
  assert.match(noSlice.resolve('inspect').diagnostics.attachError,/userStatus slice/);
  assert.throws(()=>noSlice.resolve(),/userStatus slice/);
  for(const f of [healthy,noCache,noSlice])assert.equal(runInContext('writes+endpoints.length',f.context),0);
});

test('equal-content native reducer and schema normalization work without reference-based discovery', async () => {
  const tier = {id:'official'}, marker = Symbol('loaded');
  let state = {userStatus:{userTier:tier,cascadeModelConfigData:{clientModelConfigs:[{modelId:'official'}]},[marker]:true}};
  const original = state.userStatus;
  let dispatches = 0;
  const nativeReducer = (previous,action) => {
    if (JSON.stringify(previous)===JSON.stringify(action.payload)) return previous;
    // Mirrors 2.37 normalization returning the same schema instance, assigning
    // status symbols, and Immer freezing it. Reusing the payload would throw.
    action.payload[marker] = true;
    return Object.freeze(action.payload);
  };
  const reducer = {name:'userStatus',reducer:nativeReducer,actions:{setUserStatus:Object.assign(payload=>({type:'userStatus/setUserStatus',payload}),{type:'userStatus/setUserStatus'})}};
  assert.equal(nativeReducer(original,reducer.actions.setUserStatus({...original})),original);
  const cache = new WeakMap(), service = {getAvailableModels:async()=>({models:{official:{},'agy-native-test':{}}})};
  cache.set(service,{result:{response:{models:{official:{}}},fetchedAtMs:1}});
  const options = {
    store:{getState:()=>state,dispatch:action=>{dispatches++;state={userStatus:nativeReducer(state.userStatus,action)}}},reducer,cache,
    client:{setCloudCodeURL:async()=>{},getCascadeModelConfigData:async()=>({clientModelConfigs:[{modelId:'official'},{modelId:'agy-native-test'}]})},
    core:{cloudCodeService:service},endpoint:'http://127.0.0.1:1/native/test',restoreEndpoint:'https://official.example',
    externalIds:['agy-native-test'],merge:mergeNativeModelState,fingerprint:accountStateFingerprint,
  };
  await refreshNativeModelEndpoint(options);
  assert.equal(state.userStatus.userTier,tier);
  assert.equal(state.userStatus[marker],true);
  assert.equal(state.userStatus.cascadeModelConfigData.clientModelConfigs.length,2);
  assert.equal(cache.has(service),false);
  assert.equal(dispatches,1);
  // Native schema changed: cloning an entitlement object must fail before Redux.
  options.reducer={...reducer,reducer:(previous,action)=>({...action.payload,userTier:{...action.payload.userTier}})};
  await assert.rejects(refreshNativeModelEndpoint(options),/reducer 预检/);
  assert.equal(dispatches,1);
  assert.equal(state.userStatus.userTier,tier);
});
