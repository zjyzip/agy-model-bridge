import {openSync,fstatSync,readSync,closeSync} from 'node:fs';
import {join} from 'node:path';
import {targets,cdpEval,cdpEvalWithBindings} from './sidebar.mjs';
import {isUserStatusSlice,resolveRendererCapabilities,resolveModelCache} from './native-renderer.mjs';
import {load} from './store.mjs';
import {idFor,PREFIX} from './native-protocol.mjs';
import {
  mergeNativeModelState,
  accountStateFingerprint,
  appendExternalModelsToConfigData,
  installNativeModelKeeper,
  augmentOrchestratorRolesData,
  installNativeOrchestratorRolesKeeper,
} from './native-model-state.mjs';
import {installNativeRequestHooks,HOOK_VERSION} from './native-request-hooks.mjs';
import {refreshNativeModelEndpoint} from './native-model-refresh.mjs';
import {OFFICIAL_ORIGINS} from './native-proxy.mjs';

export const OFFICIAL_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com';

export function resolveRoleModelIds(selected = load().selected) {
  const externalIds = selected.map(idFor);
  const executorIds = selected.filter(m => m.allowOrchestratorExecutor === true).map(idFor);
  const plannerIds = selected.filter(m => m.allowOrchestratorPlanner === true).map(idFor);
  return {externalIds, executorIds, plannerIds};
}

export function resolveOfficialEndpoint() {
  try {
    if (!process.env.APPDATA) return OFFICIAL_ENDPOINT;
    const logPath = join(process.env.APPDATA, 'Antigravity', 'logs', 'main.log');
    const fd = openSync(logPath, 'r');
    try {
      const size = fstatSync(fd).size;
      const len = Math.min(size, 65536);
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, Math.max(0, size - len));
      const text = buf.toString('utf8');
      const matches = [...text.matchAll(/--cloud_code_endpoint\s+(https:\/\/[^\s"']+)/g)];
      const candidate = matches.at(-1)?.[1];
      if (candidate) {
        const parsed = new URL(candidate);
        if (OFFICIAL_ORIGINS.has(parsed.origin)) return parsed.origin;
      }
    } finally {
      closeSync(fd);
    }
  } catch {}
  return OFFICIAL_ENDPOINT;
}

// Discover the actual slice by semantics. Never dispatch trial actions: the
// upstream reducer normalizes/clones payloads and may return an existing state.
export function resolveUserStatusReducer(store, explicitReducer, candidates = []) {
  if (!store?.getState?.()?.userStatus || typeof store.dispatch !== 'function') return null;
  const matches = [...new Set([explicitReducer, ...candidates].filter(isUserStatusSlice))];
  return matches.length === 1 ? matches[0] : null;
}

const discovery = (mode = 'attach') => `const resolve=${resolveRendererCapabilities.toString()};const native=resolve(window,${mode === 'transport' ? '[]' : '__AGY_RENDERER_BINDINGS__'},{isSlice:${isUserStatusSlice.toString()},findCache:${resolveModelCache.toString()},mode:${JSON.stringify(mode)}});const {core,client,store,prefsProvider,mendelProvider,reducer,cache}=native;`;

export async function inspectNative(
  expectedIds = load().selected.map(idFor),
  {parkIdle = false, executorIds = null, plannerIds = null} = {},
) {
  const roleDefaults = resolveRoleModelIds();
  const expectedExec = executorIds ?? roleDefaults.executorIds;
  const expectedPlan = plannerIds ?? roleDefaults.plannerIds;
  const pages = await targets();
  const out = [];
  for (const page of pages) {
    const script = `(async()=>{${discovery('inspect')}const expected=new Set(${JSON.stringify(expectedIds)});const expectedExec=${JSON.stringify(expectedExec)};const expectedPlan=${JSON.stringify(expectedPlan)};const userStatus=store.getState()?.userStatus;if(!userStatus)return {origin:location.origin,signedIn:false,synced:false,hooksInstalled:false,imported:[],userModelCount:0,activeEndpoint:null};const hooks=window.__agyNativeModelHooks;if(${JSON.stringify(Boolean(parkIdle))}&&hooks?.parkIfIdle){await hooks.parkIfIdle().catch(()=>{})}const storeConfigs=store.getState()?.userStatus?.cascadeModelConfigData?.clientModelConfigs||[];const storeImported=storeConfigs.filter(m=>expected.has(m.modelId)).map(m=>({id:m.modelId,label:m.label}));const hooksOk=!!hooks&&hooks.version===${JSON.stringify(HOOK_VERSION)}&&expected.size===Object.keys(hooks.ids||{}).length&&[...expected].every(id=>Object.values(hooks.ids||{}).includes(id));let rolesOk=true;if(mendelProvider?.stateProvider?.getState){const roleEntry=mendelProvider.stateProvider.getState()?.['orchestrator-model-roles'];if(roleEntry?.payload?.case==='string'){try{const parsed=JSON.parse(roleEntry.payload.value);const extExec=(parsed?.executors||[]).filter(x=>typeof x==='string'&&x.startsWith('agy-native-'));const extPlan=(parsed?.orchestrators||[]).filter(x=>typeof x==='string'&&x.startsWith('agy-native-'));rolesOk=extExec.length===expectedExec.length&&expectedExec.every(id=>extExec.includes(id))&&extPlan.length===expectedPlan.length&&expectedPlan.every(id=>extPlan.includes(id))}catch{rolesOk=false}}}if(storeImported.length===expected.size&&[...expected].every((id,i)=>storeImported[i]?.id===id)&&hooksOk&&rolesOk){return {origin:location.origin,compatibility:native.diagnostics,signedIn:true,synced:true,hooksInstalled:true,rolesSynced:rolesOk,activeEndpoint:hooks.activeEndpoint||null,modelIds:storeConfigs.map(m=>m.modelId),imported:storeImported,userModelCount:storeConfigs.length}}const d=await client.getCascadeModelConfigData({});const lsConfigs=d.clientModelConfigs||[];const lsImported=lsConfigs.filter(m=>expected.has(m.modelId)||m.modelId?.startsWith(${JSON.stringify(PREFIX)})).map(m=>({id:m.modelId,label:m.label}));return {origin:location.origin,compatibility:native.diagnostics,signedIn:true,synced:false,hooksInstalled:hooksOk,rolesSynced:rolesOk,activeEndpoint:hooks?.activeEndpoint||null,modelIds:lsConfigs.map(m=>m.modelId),imported:lsImported,storeImportedCount:storeImported.length,userModelCount:storeConfigs.length}})()`;
    out.push(await cdpEvalWithBindings(page, script));
  }
  return out;
}

export async function applyNativeEndpoint(
  endpoint,
  {
    officialEndpoint = resolveOfficialEndpoint(),
    externalIds = null,
    executorIds = null,
    plannerIds = null,
    allowPark = true,
  } = {},
) {
  const roles = resolveRoleModelIds();
  const targetExternalIds = endpoint === officialEndpoint ? [] : externalIds ?? roles.externalIds;
  const targetExecutorIds = endpoint === officialEndpoint ? [] : executorIds ?? roles.executorIds;
  const targetPlannerIds = endpoint === officialEndpoint ? [] : plannerIds ?? roles.plannerIds;

  const pages = await targets({strict:true});
  if (!pages.length) throw new Error('当前没有可连接的 Antigravity 原生窗口');
  const results = [];
  let needRollback = false;
  const touched=[];
  try {
    // Validate every window before changing any endpoint. Concurrent sends are
    // checked again inside the per-renderer transaction below.
    for(const page of pages)await cdpEvalWithBindings(page,`(()=>{${discovery('attach')}if(window.__agyNativeModelHooks?.hasRunningExternalCascade?.())throw new Error('第三方会话活动中，请结束后重新同步目录');return true})()`);
    for (const page of pages) {
      const script = `(async()=>{
        const hadBridge=Boolean(window.__agyNativeModelHooks||window.__agyNativeModelKeeper||window.__agyNativeOrchestratorKeeper);
        let native;
        try {
          native=(()=>{${discovery('attach')}
            if((${JSON.stringify(targetExecutorIds.length + targetPlannerIds.length)} > 0)&&!mendelProvider)throw new Error('未定位到已授权角色的 Orchestrator provider，未修改端点');
            return native;
          })();
        } catch(e) {
          if(!hadBridge)throw new Error('__AGY_UNTOUCHED__'+e.message);
          throw e;
        }
        const {core,client,store,prefsProvider,mendelProvider,reducer,cache}=native;
        const refresh=${refreshNativeModelEndpoint.toString()};const merge=${mergeNativeModelState.toString()};const fingerprint=${accountStateFingerprint.toString()};const append=${appendExternalModelsToConfigData.toString()};const installKeeper=${installNativeModelKeeper.toString()};const augmentRoles=${augmentOrchestratorRolesData.toString()};const installRolesKeeper=${installNativeOrchestratorRolesKeeper.toString()};const hooks=window.__agyNativeModelHooks;const transact=hooks?.withTransport?fn=>hooks.withTransport(fn):async fn=>fn();return transact(async()=>{if(hooks?.hasRunningExternalCascade?.())throw new Error('__AGY_BUSY__第三方会话活动中，请结束后重新同步目录');await hooks?.prepareMaintenance?.();try{const shouldPark=${JSON.stringify(Boolean(allowPark) && endpoint !== officialEndpoint)};window.__agyNativeOrchestratorKeeper?.dispose?.();window.__agyNativeModelKeeper?.dispose?.();if(window.__agyNativeModelHooks)window.__agyNativeModelHooks.externalConfigs=[];const result=await refresh({client,core,store,reducer,cache,endpoint:${JSON.stringify(endpoint)},restoreEndpoint:${JSON.stringify(officialEndpoint)},parkOfficialEndpoint:shouldPark,merge,fingerprint,externalIds:${JSON.stringify(targetExternalIds)}});if(${JSON.stringify(endpoint !== officialEndpoint)}&&result.importedConfigs?.length){installKeeper(window,store,reducer,{externalConfigs:result.importedConfigs,merge,append,fingerprint});installRolesKeeper(window,mendelProvider,{executorIds:${JSON.stringify(targetExecutorIds)},plannerIds:${JSON.stringify(targetPlannerIds)},augment:augmentRoles});}else{window.__agyNativeModelKeeper?.dispose?.();window.__agyNativeOrchestratorKeeper?.dispose?.();}const {importedConfigs:_omit,...publicResult}=result;if(hooks)hooks.activeEndpoint=result.parkedOfficial?${JSON.stringify(officialEndpoint)}:${JSON.stringify(endpoint)};return {origin:location.origin,compatibility:native.diagnostics,...publicResult}}finally{hooks?.resumeMaintenance?.()}})})()`;
      try {
        results.push(await cdpEvalWithBindings(page, script));
        touched.push(page);needRollback = true;
      } catch (error) {
        // CDP exception descriptions include the JavaScript error class prefix.
        const message = error.message.replace(/^Error:\s*/, '');
        if(message.startsWith('__AGY_BUSY__'))throw new Error(message.slice('__AGY_BUSY__'.length));
        if (message.startsWith('__AGY_UNTOUCHED__')) throw new Error(message.slice('__AGY_UNTOUCHED__'.length));
        touched.push(page);needRollback = true;
        throw error;
      }
    }
  } catch (error) {
    if (endpoint !== officialEndpoint && needRollback) {
      try { await removeNativeEndpoint({officialEndpoint,pages:touched}); }
      catch { throw new Error(error.message + '；官方连接或模型目录清理未全部确认，请保留本地服务并检查连接'); }
    }
    throw error;
  }
  return {pages: results, requested: targetExternalIds, executorIds: targetExecutorIds, plannerIds: targetPlannerIds, officialEndpoint};
}

export async function installNativeHooks({
  managerUrl,
  managerToken,
  nativeUrl,
  officialEndpoint = resolveOfficialEndpoint(),
  externalIds = null,
  executorIds = null,
  plannerIds = null,
  externalSessionHashes = [],
  allowPark = true,
}) {
  const roles = resolveRoleModelIds();
  const targetExternalIds = externalIds ?? roles.externalIds;
  const targetExecutorIds = executorIds ?? roles.executorIds;
  const targetPlannerIds = plannerIds ?? roles.plannerIds;

  const pages = await targets({strict:true});
  if (!pages.length) throw new Error('安装路由前宿主窗口已关闭');
  const results = [];
  for (const page of pages) {
    results.push(
      await cdpEvalWithBindings(
        page,
        `(async()=>{${discovery('inspect')}const storeData=store.getState()?.userStatus?.cascadeModelConfigData;const config=storeData?.clientModelConfigs?.length?storeData:await client.getCascadeModelConfigData({});const install=${installNativeRequestHooks.toString()};const append=${appendExternalModelsToConfigData.toString()};const augmentRoles=${augmentOrchestratorRolesData.toString()};const shouldPark=${JSON.stringify(Boolean(allowPark))}&&!window.__agyNativeModelHooks?.hasRunningExternalCascade?.();const res=install(window,client,{config,hookVersion:${JSON.stringify(HOOK_VERSION)},externalIds:${JSON.stringify(targetExternalIds)},executorIds:${JSON.stringify(targetExecutorIds)},plannerIds:${JSON.stringify(targetPlannerIds)},externalSessionHashes:${JSON.stringify(externalSessionHashes)},managerUrl:${JSON.stringify(managerUrl)},managerToken:${JSON.stringify(managerToken)},nativeUrl:${JSON.stringify(nativeUrl)},officialUrl:${JSON.stringify(officialEndpoint)},parked:shouldPark,append,augmentRoles,store,prefsProvider});res.needsActivation=shouldPark&&window.__agyNativeModelHooks.hasRunningExternalCascade();return res})()`,
      ),
    );
  }
  return results;
}

export async function reassertNativeEndpoints() {
  const pages = await targets({strict: true});
  const result = {confirmed: 0, unconfirmed: 0, skipped: 0, failed: 0};
  if (!pages.length) result.unconfirmed++;
  for (const page of pages) {
    try {
      const status = await cdpEval(page, `(async()=>{
        const h=window.__agyNativeModelHooks;
        if(!h || (h.activeEndpoint===h.officialUrl&&!h.hasRunningExternalCascade()))return 'skipped';
        return await h.reassertNativeEndpoint()?'confirmed':'unconfirmed';
      })()`);
      if (['confirmed','skipped','unconfirmed'].includes(status)) result[status]++;
      else result.failed++;
    } catch { result.failed++; }
  }
  return result;
}

export async function removeNativeEndpoint({officialEndpoint = resolveOfficialEndpoint(),pages:providedPages=null} = {}) {
  let pages;
  try {
    pages = providedPages||await targets({strict: true});
  } catch (error) {
    const closed =
      error?.code === 'ENOENT' ||
      error?.cause?.code === 'ECONNREFUSED';
    if (!closed) throw new Error('无法枚举宿主窗口以确认官方连接恢复：' + (error?.message || String(error)));
    pages = [];
  }
  if (!pages.length) return {pages: [], requested: []};
  const results = [], restoredPages = [], errors = [];
  // Attempt transport recovery in every window before optional directory cleanup.
  // One window changing shape must not prevent other windows from recovering.
  for (const page of pages) {
    try {
      await cdpEval(page, `(async()=>{${discovery('transport')}const h=window.__agyNativeModelHooks;const run=async()=>{if(h?.hasRunningExternalCascade?.())throw new Error('第三方会话仍活动，未卸载该窗口');await h?.prepareMaintenance?.();try{if(h?.hasRunningExternalCascade?.())throw new Error('第三方会话仍活动，未卸载该窗口');await client.setCloudCodeURL({url:${JSON.stringify(officialEndpoint)}});if(h)h.activeEndpoint=${JSON.stringify(officialEndpoint)};window.__agyNativeOrchestratorKeeper?.dispose?.();window.__agyNativeModelKeeper?.dispose?.();h?.dispose?.();return true}finally{if(!h?.disposed)h?.resumeMaintenance?.()}};return h?.withTransport?h.withTransport(run):run()})()`);
      restoredPages.push(page);
    } catch (error) { errors.push(error.message); }
  }
  for (const page of restoredPages) {
    const script = `(async()=>{
      ${discovery('restore')}
      if(!store.getState()?.userStatus)return {origin:location.origin,restored:true,accountStatePreserved:true,imported:[]};
      if(!reducer)throw new Error('官方端点已恢复，但无法定位 userStatus slice 以清理模型目录');
      if(!cache)throw new Error('官方端点已恢复，但无法定位模型缓存以清理目录');
      const refresh=${refreshNativeModelEndpoint.toString()};
      const result=await refresh({client,core,store,reducer,cache,endpoint:${JSON.stringify(officialEndpoint)},restoreEndpoint:${JSON.stringify(officialEndpoint)},externalIds:[],merge:${mergeNativeModelState.toString()},fingerprint:${accountStateFingerprint.toString()}});
      return {origin:location.origin,restored:true,compatibility:native.diagnostics,accountStatePreserved:result.accountStatePreserved,imported:[]};
    })()`;
    try { results.push(await cdpEvalWithBindings(page, script)); }
    catch (error) { errors.push(error.message); }
  }
  if (errors.length) throw new Error('部分窗口恢复未完成：' + [...new Set(errors)].join('；'));
  return {pages: results, requested: []};
}
