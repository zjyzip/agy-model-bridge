// Self-contained renderer transaction: either refresh model-only UI data, or
// restore the official transport. No account/credit/permission RPC is written.
export async function refreshNativeModelEndpoint({
  client,
  core,
  store,
  reducer,
  cache,
  endpoint,
  restoreEndpoint,
  parkOfficialEndpoint = false,
  merge,
  fingerprint,
  externalIds,
}) {
  if (typeof client?.setCloudCodeURL !== 'function' || typeof core?.cloudCodeService?.getAvailableModels !== 'function' || typeof client?.getCascadeModelConfigData !== 'function') throw new Error('原生模型 RPC 契约已改变，未修改端点');
  if (typeof store?.dispatch !== 'function' || typeof store?.getState !== 'function') throw new Error('原生 Redux store 契约已改变，未修改端点');
  if (!reducer?.actions?.setUserStatus) throw new Error('未定位到唯一的原生 userStatus 更新器，未修改端点或账号状态');
  const original = store.getState().userStatus;
  if (!original) throw new Error('原生账号状态尚未就绪');
  let transportChanged = false;
  try {
    await client.setCloudCodeURL({url: endpoint});
    transportChanged = true;
    cache?.delete?.(core.cloudCodeService);
    const available = await core.cloudCodeService.getAvailableModels();
    const rawGetConfig = client.getCascadeModelConfigData?.__raw || client.getCascadeModelConfigData;
    const config = await rawGetConfig.call(client, {});
    if (!config || !Array.isArray(config.clientModelConfigs)) throw new Error('原生模型目录格式已改变');
    const expectedModelIds = config.clientModelConfigs.map(m => m.modelId);
    const catalogueMatches = status => {
      const actual = status?.cascadeModelConfigData?.clientModelConfigs;
      return Array.isArray(actual) && actual.length === expectedModelIds.length && actual.every((m, i) => m.modelId === expectedModelIds[i]);
    };
    const selected = new Set(externalIds || []);
    const imported = config.clientModelConfigs.filter(m => selected.has(m.modelId));
    if (imported.length !== selected.size) throw new Error('原生模型目录与已导入模型不符，已恢复官方连接');
    // Use the latest account state after asynchronous reads; never overwrite a
    // new entitlement/quota refresh with the older state from before the RPC.
    const current = store.getState().userStatus;
    if (!current) throw new Error('原生账号状态在刷新期间变为空，已取消更新');
    const accountBefore = fingerprint(current);
    // RTK/Immer can freeze the payload it returns. Use a separate merged object
    // for preflight so the actual dispatch always receives a fresh writable shell.
    if (typeof reducer.reducer === 'function') {
      const predicted = reducer.reducer(current, reducer.actions.setUserStatus(merge(current, config)));
      const refsOk = predicted && Object.keys(current).every(k => k === 'cascadeModelConfigData' || Object.is(current[k], predicted[k]));
      if (!refsOk || fingerprint(predicted) !== accountBefore || !catalogueMatches(predicted)) {
        throw new Error('原生 reducer 预检未通过，未发布模型或修改账号状态');
      }
    }
    store.dispatch(reducer.actions.setUserStatus(merge(current, config)));
    const updated = store.getState().userStatus;
    const refsUnchanged =
      updated &&
      Object.keys(current).every(k => k === 'cascadeModelConfigData' || Object.is(current[k], updated[k])) &&
      Object.keys(updated).every(k => k === 'cascadeModelConfigData' || Object.prototype.hasOwnProperty.call(current, k));
    if (!refsUnchanged || fingerprint(updated) !== accountBefore || !catalogueMatches(updated)) {
      const rollback = typeof reducer.reducer === 'function' ? merge(current, current.cascadeModelConfigData) : current;
      store.dispatch(reducer.actions.setUserStatus(rollback));
      throw new Error('账号状态保护检查失败，已撤回模型界面刷新');
    }
    let parkedOfficial = false;
    if (parkOfficialEndpoint && restoreEndpoint && endpoint !== restoreEndpoint) {
      await client.setCloudCodeURL({url: restoreEndpoint});
      transportChanged = false;
      parkedOfficial = true;
    }
    return {
      accountStatePreserved: true,
      parkedOfficial,
      modelCount: config.clientModelConfigs.length,
      imported: imported.map(m => ({id: m.modelId, label: m.label})),
      importedConfigs: imported,
      catalogueModels: Object.keys(available?.models || {}).filter(id => selected.has(id)),
    };
  } catch (error) {
    if (transportChanged && endpoint !== restoreEndpoint) {
      try {
        await client.setCloudCodeURL({url: restoreEndpoint});
        cache?.delete?.(core.cloudCodeService);
      } catch {
        throw new Error('模型应用失败且官方端点恢复未确认，请保留本地服务并检查连接');
      }
    }
    throw error;
  }
}
