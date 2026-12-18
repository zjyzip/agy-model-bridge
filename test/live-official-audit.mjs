import {requireLiveOptIn} from './require-live-opt-in.mjs';
requireLiveOptIn('--live-readonly');
// Explicit live audit: catalogue/account reads and reversible endpoint/UI refresh.
// Never starts a conversation, generates model output, writes entitlements or buys credits.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {targets,cdpEvalWithBindings} from '../lib/sidebar.mjs';
import {root} from '../lib/store.mjs';
import {resolveRoleModelIds} from '../lib/native-host.mjs';
import {HOOK_VERSION} from '../lib/native-request-hooks.mjs';
import {isUserStatusSlice,resolveModelCache,resolveRendererCapabilities} from '../lib/native-renderer.mjs';
import {compareOfficialAccountSnapshots} from './helpers/official-audit.mjs';

const rt = JSON.parse(readFileSync(join(root,'runtime.json'),'utf8'));
const api = async action => {
  const response = await fetch(`http://127.0.0.1:${rt.port}/api/${action}`, {
    method:'POST',headers:{'Content-Type':'application/json','X-Bridge-Token':rt.token},body:'{}',signal:AbortSignal.timeout(35000),
  });
  const result = await response.json();
  if (!response.ok) throw Error(result.error || 'Audit control failed');
  return result;
};
const requested = await api('status'), initiallyEnabled = requested.native.enabled;
const page = (await targets({strict:true}))[0];
if (!page) throw Error('No live Antigravity window');
const roles = resolveRoleModelIds();
const captureScript = `(async()=>{
  const native=(${resolveRendererCapabilities.toString()})(window,__AGY_RENDERER_BINDINGS__,{isSlice:${isUserStatusSlice.toString()},findCache:${resolveModelCache.toString()}});
  const {core,client,store,mendelProvider}=native;
  const status=(await client.getUserStatus({})).userStatus;
  // Role augmentation wraps this RPC. Compare the actual official response,
  // then independently validate the allowed UI role extension below.
  const rawFlags=client.getMendelFlags.__agyBridgeWrapper?client.getMendelFlags.__agyBridgeOriginal:(client.getMendelFlags.__raw||client.getMendelFlags);
  const experiments=(await rawFlags.call(client,{})).experimentConfig;
  const quota=(await client.retrieveUserQuotaSummary({})).response;
  const sort=x=>{if(typeof x==='bigint')return x.toString();if(Array.isArray(x))return x.map(sort);if(!x||typeof x!=='object')return x;return Object.fromEntries(Object.keys(x).sort().filter(k=>k!=='$typeName').map(k=>[k,sort(x[k])]))};
  const accountOf=x=>Object.fromEntries(Object.keys(x||{}).filter(k=>k!=='cascadeModelConfigData').map(k=>[k,x[k]]));
  const models=(status.cascadeModelConfigData?.clientModelConfigs||[]).filter(m=>!m.modelId?.startsWith('agy-native-'));
  const officialModels=models.map(m=>{const result={...m};delete result.quotaInfo;return result});
  const quotaMutable=sort({modelQuota:models.map(m=>({id:m.modelId,quota:m.quotaInfo})),quota});
  const roleState=mendelProvider?.stateProvider?.getState?.()||{};
  const roleValue=roleState['orchestrator-model-roles']?.payload?.value;
  const parsed=typeof roleValue==='string'?JSON.parse(roleValue):null;
  const officialRole=experiments?.experiments?.find(e=>e.keyString==='orchestrator-model-roles');
  const featureValues=[];
  for(const element of document.querySelectorAll('[data-testid="model-selector-trigger"],a[href="/customizations"]')){
    let fiber=element[Object.keys(element).find(k=>k.startsWith('__reactFiber$'))];
    for(;fiber;fiber=fiber.return){const value=fiber.tag===10?fiber.memoizedProps?.value:null;if(value?.runtimeEnvironment&&typeof value.get==='function')featureValues.push(value)}
  }
  return JSON.stringify({account:sort(accountOf(status)),storeAccount:sort(accountOf(store.getState()?.userStatus)),officialModels:sort(officialModels),quotaMutable,
    experiments:sort({...experiments,experiments:[...(experiments?.experiments||[])].sort((a,b)=>String(a.keyString||a.key).localeCompare(String(b.keyString||b.key))||Number(a.source||0)-Number(b.source||0))}),
    upgradeFlag:featureValues.find(v=>v.get('inputComponent'))?.get('inputComponent')?.showModelSelectorUpgradePrompts,
    hooks:!!window.__agyNativeModelHooks,hookVersion:window.__agyNativeModelHooks?.version,
    officialCount:models.length,allOfficialEnabled:models.every(m=>m.disabled!==true),
    modelIds:(store.getState()?.userStatus?.cascadeModelConfigData?.clientModelConfigs||[]).map(m=>m.modelId),
    roleState:sort(roleState),roleParsed:parsed,officialRoleParsed:officialRole?.payload?.case==='string'?JSON.parse(officialRole.payload.value):null,
    activeEndpoint:window.__agyNativeModelHooks?.activeEndpoint||null,compatibility:native.diagnostics},(_k,v)=>typeof v==='bigint'?v.toString():v);
})()`;
const capture = async () => JSON.parse(await cdpEvalWithBindings(page,captureScript));
const digest = value => createHash('sha256').update(JSON.stringify(value) ?? 'undefined').digest('hex');
const changes = (a,b,path='',out=[]) => {
  if (JSON.stringify(a)===JSON.stringify(b)) return out;
  if (!a||!b||typeof a!=='object'||typeof b!=='object') {out.push(path);return out;}
  for (const key of new Set([...Object.keys(a),...Object.keys(b)])) changes(a[key],b[key],path?path+'.'+key:key,out);
  return out;
};
const roleAccount = state => Object.fromEntries(Object.entries(state).filter(([key])=>key!=='orchestrator-model-roles'));
try {
  if (initiallyEnabled) await api('detach');
  const directBefore = await capture();
  await api('apply');
  const attached = await capture();
  await api('apply');
  const reapplied = await capture();
  await api('detach');
  const directAfter = await capture();
  const counters = await api('status');
  const expectedOfficial = counters.native?.officialEndpoint || requested.native?.officialEndpoint;
  const stageQuotaChanges = [
    ...changes(directBefore.quotaMutable,attached.quotaMutable).map(p=>({stage:'attached',path:p})),
    ...changes(directBefore.quotaMutable,reapplied.quotaMutable).map(p=>({stage:'reapplied',path:p})),
    ...changes(directBefore.quotaMutable,directAfter.quotaMutable).map(p=>({stage:'restored',path:p})),
  ];
  const quotaChanges = [...new Set(stageQuotaChanges.map(x=>`${x.stage}:${x.path}`))];
  const quotaBalanceChanges = stageQuotaChanges
    .filter(({path})=>!/(^|\.)resetTime(\.|$)/.test(path)&&!/^quota\.groups\.\d+\.buckets\.\d+\.description$/.test(path))
    .map(x=>`${x.stage}:${x.path}`);
  const equalAll = key => [attached,reapplied,directAfter].every(x=>digest(x[key])===digest(directBefore[key]));
  const accountComparisons = [attached,reapplied,directAfter].map(x=>compareOfficialAccountSnapshots(directBefore.account,x.account));
  const storeComparisons = [attached,reapplied,directAfter].map(x=>compareOfficialAccountSnapshots(x.account,x.storeAccount));
  const officialRolesPreserved = attached.roleParsed && directBefore.roleParsed &&
    ['executors','orchestrators'].every(key=>JSON.stringify(attached.roleParsed[key].filter(id=>!id.startsWith('agy-native-')))===JSON.stringify(directBefore.roleParsed[key]));
  const authorizedRolesMatch = attached.roleParsed &&
    JSON.stringify(attached.roleParsed.executors.filter(id=>id.startsWith('agy-native-')))===JSON.stringify(roles.executorIds)&&
    JSON.stringify(attached.roleParsed.orchestrators.filter(id=>id.startsWith('agy-native-')))===JSON.stringify(roles.plannerIds);
  const result = {
    appVersion:attached.compatibility.appVersion,compatibility:attached.compatibility,
    officialModelGenerationCalls:counters.officialGenerations-requested.officialGenerations,
    thirdPartyRequests:counters.thirdPartyRequests-requested.thirdPartyRequests,
    originalEnableState:initiallyEnabled,
    accountAndEntitlementsIdentical:accountComparisons.every(x=>x.stable.length===0),
    accountStoreMatchesOfficial:storeComparisons.every(x=>x.stable.length===0),
    accountChangedFieldPaths:[...new Set(accountComparisons.flatMap(x=>x.stable))],
    accountStoreChangedFieldPaths:[...new Set(storeComparisons.flatMap(x=>x.stable))],
    accountQuotaResetChangedFieldPaths:[...new Set([...accountComparisons,...storeComparisons].flatMap(x=>x.resetTimes))],
    officialModelPermissionsAndMetadataIdentical:equalAll('officialModels'),
    experimentConfigurationIdentical:equalAll('experiments'),
    experimentChangedFieldPaths:[...new Set([attached,reapplied,directAfter].flatMap(x=>changes(directBefore.experiments,x.experiments)))],
    upgradeDisplayFlagUnchanged:equalAll('upgradeFlag'),
    officialModelCount:directAfter.officialCount,allOfficialModelsEnabled:directAfter.allOfficialEnabled,
    nativeHooksInstalledWhenEnabled:attached.hooks,nativeHookVersion:attached.hookVersion,
    modelIdsMatchSavedOrder:JSON.stringify(attached.modelIds.filter(id=>roles.externalIds.includes(id)))===JSON.stringify(roles.externalIds),
    repeatedApplyStable:digest(attached.modelIds)===digest(reapplied.modelIds)&&digest(attached.roleState)===digest(reapplied.roleState),
    unrelatedRoleFlagsUnchanged:digest(roleAccount(directBefore.roleState))===digest(roleAccount(attached.roleState)),
    officialRolesPreserved:Boolean(officialRolesPreserved),authorizedRolesMatch:Boolean(authorizedRolesMatch),
    roleStateRestoredOnPause:digest(directBefore.roleState)===digest(directAfter.roleState),
    hooksRemovedOnPause:!directAfter.hooks,externalModelsRemovedOnPause:!directAfter.modelIds.some(id=>roles.externalIds.includes(id)),
    hookRecordedEndpointOnOfficialWhenIdle:Boolean(expectedOfficial)&&attached.activeEndpoint===expectedOfficial&&reapplied.activeEndpoint===expectedOfficial,
    currentHookInstalled:[attached,reapplied].every(stage=>stage.hookVersion===HOOK_VERSION),
    quotaBalancesAndLimitsIdentical:quotaBalanceChanges.length===0,quotaBalanceChangedFieldPaths:quotaBalanceChanges,
    quotaChangedFieldPaths:quotaChanges,
  };
  console.log(JSON.stringify(result,null,2));
  for (const [key,value] of Object.entries(result)) if (typeof value==='boolean'&&key!=='originalEnableState') assert.equal(value,true,key);
  assert.equal(result.officialModelGenerationCalls,0);
  assert.equal(result.thirdPartyRequests,0);
} finally {
  if (initiallyEnabled) await api('apply'); else await api('detach');
  console.log('Original third-party enable/pause state restored');
}
