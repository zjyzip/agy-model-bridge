import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {evaluateCdp} from '../lib/native-cdp.mjs';
import {resolveRendererCapabilities,isUserStatusSlice,resolveModelCache} from '../lib/native-renderer.mjs';

test('real CDP closure scopes recover a tree-shaken Redux slice without exporting bundle globals',async()=>{
 const source=`
 (function(){
  const action=(()=>{const type='userStatus/setUserStatus';function c(payload){if(false)throw Error('prepareAction did not return an object');return{type,payload}}c.type=type;return c})();
  const state={userStatus:{email:'synthetic',userTier:{id:'official'},cascadeModelConfigData:{clientModelConfigs:[{modelId:'official'}]}}};
  const reducerTable={userStatus:(s,a)=>a.type===action.type?a.payload:s};
  const rootReducer=(function(c){return function(g={},h){const l={};for(const n of Object.keys(c)){l[n]=c[n](g[n],h);if(typeof l[n]==='undefined')throw Error('returned undefined')}return l}})(reducerTable);
  function createStore(k,l){let q=false;function getState(){if(q)throw Error('busy');return l}function dispatch(a){q=true;try{l=k(l,a)}finally{q=false}return a}return{getState,dispatch,subscribe:()=>()=>{}}}
  const store=createStore(rootReducer,state);
  const modelCache=new WeakMap();
  function entry(s){let e=modelCache.get(s);if(!e){e={};modelCache.set(s,e)}return e}
  function loadModels(s){let e=entry(s);if(e.result&&e.result.fetchedAtMs>0)return e.result.response;e.inFlight=s.getAvailableModels().then(response=>{e.result={response,fetchedAtMs:Date.now()};return response});return e.inFlight}
  const roles={stateProvider:{getState:()=>({'orchestrator-model-roles':{keyString:'orchestrator-model-roles',payload:{case:'string',value:'{"executors":[],"orchestrators":[]}'}}}),setState(){},onDidChange(){}}};
  const client={setCloudCodeURL:async()=>{},getCascadeModelConfigData:async()=>state.userStatus.cascadeModelConfigData};
  const core={authService:{_lsClient:client},cloudCodeService:{getAvailableModels:async()=>{if(false){loadModels();roles.stateProvider.getState()}return{models:{official:{}}}}}};
  const anchor={__reactFiber$test:{tag:10,memoizedProps:{value:{core}},return:{tag:10,memoizedProps:{value:{store}},return:null}}};
  global.window=global;global.document={querySelectorAll:()=>[anchor]};global.__APP_CONFIG__={appVersion:'2.39.0'};
  // Keep action/cache/provider bindings live inside the module closure, while
  // deliberately exposing no slice object and no global lexical declarations.
  global.keep=()=>[action,loadModels,modelCache,roles];
 })();
 setInterval(()=>{},10000);
 `;
 const child=spawn(process.execPath,['--inspect=127.0.0.1:0','-e',source],{stdio:['ignore','pipe','pipe'],windowsHide:true});
 let stderr='';
 try{
  const target=await new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>reject(Error('Inspector startup timeout: '+stderr)),5000);
   child.stderr.on('data',chunk=>{stderr+=chunk;const match=stderr.match(/ws:\/\/127\.0\.0\.1:\d+\/[^\s]+/);if(match){clearTimeout(timer);setTimeout(()=>resolve({webSocketDebuggerUrl:match[0]}),30);}});
   child.once('error',reject);
  });
  const expression=`(()=>{const n=(${resolveRendererCapabilities.toString()})(window,__AGY_RENDERER_BINDINGS__,{isSlice:${isUserStatusSlice.toString()},findCache:${resolveModelCache.toString()}});return{diagnostics:n.diagnostics,type:n.reducer.actions.setUserStatus.type,count:n.store.getState().userStatus.cascadeModelConfigData.clientModelConfigs.length}})()`;
  const first=await evaluateCdp(target,expression,true);
  assert.equal(first.type,'userStatus/setUserStatus');assert.equal(first.count,1);assert.equal(first.diagnostics.bindingSource,'closure');assert.equal(first.diagnostics.modelCache,'modelCache');
  const again=await evaluateCdp(target,expression,true);assert.equal(again.type,first.type);
 }finally{child.kill();await new Promise(resolve=>{if(child.exitCode!==null)resolve();else child.once('exit',resolve);});}
});
