// The model picker needs a refresh, not an account refresh. Preserve the exact
// account/subscription objects, prototypes, and unrelated model configuration properties.
// These functions are also embedded verbatim into the renderer update script, so
// they must remain completely self-contained.
export function mergeNativeModelState(current, refreshed) {
  if (!current || typeof current !== 'object') throw new Error('原生账号状态尚未就绪');
  if (!refreshed || !Array.isArray(refreshed.clientModelConfigs)) {
    throw new Error('原生模型目录格式已改变，未更新账号状态');
  }
  const cloneWithProto = obj => {
    const proto = Object.getPrototypeOf(obj);
    return proto && proto !== Object.prototype ? Object.assign(Object.create(proto), obj) : {...obj};
  };
  const previous = current.cascadeModelConfigData && typeof current.cascadeModelConfigData === 'object'
    ? current.cascadeModelConfigData
    : {};
  const modelConfig = cloneWithProto(previous);
  for (const key of ['clientModelConfigs', 'clientModelSorts', 'groupedModels']) {
    if (Object.prototype.hasOwnProperty.call(refreshed, key)) modelConfig[key] = refreshed[key];
  }
  if (Array.isArray(refreshed.clientModelConfigs) && Array.isArray(previous.clientModelConfigs)) {
    const existingById = new Map(previous.clientModelConfigs.map(model => [model?.modelId, model]));
    modelConfig.clientModelConfigs = refreshed.clientModelConfigs.map(model => {
      const existing = existingById.get(model?.modelId);
      if (!existing || model?.modelId?.startsWith('agy-native-') || !Object.prototype.hasOwnProperty.call(existing, 'quotaInfo')) return model;
      const preserved = cloneWithProto(model);
      preserved.quotaInfo = existing.quotaInfo;
      return preserved;
    });
  }
  const next = cloneWithProto(current);
  next.cascadeModelConfigData = modelConfig;
  return next;
}

export function accountStateFingerprint(status) {
  const account = {};
  for (const key of Object.keys(status || {}).sort()) {
    if (key !== 'cascadeModelConfigData') account[key] = status[key];
  }
  return JSON.stringify(account, (_key, value) => (typeof value === 'bigint' ? value.toString() : value));
}

export function accountReferencesIdentical(before, after) {
  if (!before || !after || typeof before !== 'object' || typeof after !== 'object') return false;
  const beforeKeys = Object.keys(before).filter(k => k !== 'cascadeModelConfigData').sort();
  const afterKeys = Object.keys(after).filter(k => k !== 'cascadeModelConfigData').sort();
  if (beforeKeys.length !== afterKeys.length) return false;
  for (let i = 0; i < beforeKeys.length; i++) {
    const key = beforeKeys[i];
    if (key !== afterKeys[i] || !Object.is(before[key], after[key])) return false;
  }
  return true;
}

export function appendExternalModelsToConfigData(baseConfig, externalConfigs) {
  if (!baseConfig || typeof baseConfig !== 'object' || !Array.isArray(baseConfig.clientModelConfigs)) return baseConfig;
  if (!Array.isArray(externalConfigs) || !externalConfigs.length) return baseConfig;
  const cloneWithProto = obj => {
    const proto = Object.getPrototypeOf(obj);
    return proto && proto !== Object.prototype ? Object.assign(Object.create(proto), obj) : {...obj};
  };
  const sameEntry = (a, b) =>
    Object.is(a, b) ||
    Boolean(
      a &&
      b &&
      a.modelId === b.modelId &&
      a.label === b.label &&
      a.supportsImages === b.supportsImages &&
      a.supportsThinking === b.supportsThinking &&
      a.hasThinking === b.hasThinking &&
      a.maxTokens === b.maxTokens &&
      a.maxOutputTokens === b.maxOutputTokens &&
      a.modelOrAlias?.choice?.value === b.modelOrAlias?.choice?.value,
    );
  const existing = baseConfig.clientModelConfigs;
  const isExternal = m => typeof m?.modelId === 'string' && m.modelId.startsWith('agy-native-');
  const officialConfigs = existing.filter(m => !isExternal(m));
  const desiredConfigs = [...officialConfigs, ...externalConfigs];
  const configsChanged = desiredConfigs.length !== existing.length || desiredConfigs.some((m, i) => !sameEntry(existing[i], m));
  const oldExternalLabels = new Set(existing.filter(isExternal).map(m => m.label).filter(Boolean));
  const labelsToAdd = externalConfigs.map(m => m?.label).filter(Boolean);
  let sortsChanged = false;
  let nextSorts = baseConfig.clientModelSorts;
  if (Array.isArray(nextSorts)) {
    nextSorts = nextSorts.map(sort => {
      if (!sort || !Array.isArray(sort.groups) || !sort.groups.length) return sort;
      const [first, ...rest] = sort.groups;
      if (!Array.isArray(first?.modelLabels)) return sort;
      const officialLabels = first.modelLabels.filter(label => !oldExternalLabels.has(label) && !labelsToAdd.includes(label));
      const labels = [...officialLabels, ...labelsToAdd];
      if (labels.length === first.modelLabels.length && labels.every((label, i) => label === first.modelLabels[i])) return sort;
      sortsChanged = true;
      const nextFirst = cloneWithProto(first);
      nextFirst.modelLabels = labels;
      const nextSort = cloneWithProto(sort);
      nextSort.groups = [nextFirst, ...rest];
      return nextSort;
    });
  }
  if (!configsChanged && !sortsChanged) return baseConfig;
  const next = cloneWithProto(baseConfig);
  if (configsChanged) next.clientModelConfigs = desiredConfigs;
  if (sortsChanged) next.clientModelSorts = nextSorts;
  return next;
}

export function installNativeModelKeeper(host, store, reducer, {externalConfigs, merge, append, fingerprint}) {
  host.__agyNativeModelKeeper?.dispose?.();
  if (!store?.subscribe || !reducer?.actions?.setUserStatus || !Array.isArray(externalConfigs) || !externalConfigs.length) {
    return {installed: false};
  }
  const keeper = {
    externalConfigs,
    reentering: false,
    unsubscribe: null,
    dispose() {
      keeper.unsubscribe?.();
      keeper.unsubscribe = null;
      if (host.__agyNativeModelKeeper === keeper) delete host.__agyNativeModelKeeper;
    },
  };
  keeper.unsubscribe = store.subscribe(() => {
    if (keeper.reentering) return;
    const current = store.getState?.()?.userStatus;
    if (!current || (!current.email && !current.userTier)) return;
    const base = current.cascadeModelConfigData;
    if (!base || !Array.isArray(base.clientModelConfigs) || !base.clientModelConfigs.length) return;
    const nextConfig = append(base, keeper.externalConfigs);
    if (nextConfig === base) return;
    keeper.reentering = true;
    try {
      const before = fingerprint(current);
      store.dispatch(reducer.actions.setUserStatus(merge(current, nextConfig)));
      const updated = store.getState?.()?.userStatus;
      const refsOk =
        updated &&
        Object.keys(current).every(k => k === 'cascadeModelConfigData' || Object.is(current[k], updated[k])) &&
        Object.keys(updated).every(k => k === 'cascadeModelConfigData' || Object.prototype.hasOwnProperty.call(current, k));
      if (!refsOk || fingerprint(updated) !== before) {
        store.dispatch(reducer.actions.setUserStatus(current));
      }
    } finally {
      keeper.reentering = false;
    }
  });
  host.__agyNativeModelKeeper = keeper;
  return {installed: true};
}

// Self-contained helper that synchronizes external executor and planner model IDs
// into the renderer's `orchestrator-model-roles` string flag (including stripping
// disabled/unchecked `agy-native-*` IDs when switches are turned off) while keeping
// every other Mendel flag and official role entry untouched by exact reference.
export function augmentOrchestratorRolesData(target, {executorIds = [], plannerIds = []} = {}) {
  if (!target || typeof target !== 'object') return target;
  const execList = Array.isArray(executorIds) ? executorIds.filter(x => typeof x === 'string' && x) : [];
  const planList = Array.isArray(plannerIds) ? plannerIds.filter(x => typeof x === 'string' && x) : [];

  const cloneWithProto = obj => {
    if (!obj || typeof obj !== 'object') return {};
    const proto = Object.getPrototypeOf(obj);
    return proto && proto !== Object.prototype ? Object.assign(Object.create(proto), obj) : {...obj};
  };
  const stripExternal = arr =>
    Array.isArray(arr) ? arr.filter(x => typeof x === 'string' && !x.startsWith('agy-native-')) : [];

  const transformEntry = entry => {
    if (!entry || typeof entry !== 'object' || entry.disabled === true) return entry;
    if (entry.payload?.case !== 'string' || typeof entry.payload?.value !== 'string') return entry;
    let parsed;
    try {
      parsed = JSON.parse(entry.payload.value);
    } catch {
      return entry;
    }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.orchestrators) || !Array.isArray(parsed.executors)) {
      return entry;
    }
    const basePlanners = stripExternal(parsed.orchestrators);
    const baseExecutors = stripExternal(parsed.executors);
    const nextPlanners = [...basePlanners, ...planList.filter(id => !basePlanners.includes(id))];
    const nextExecutors = [...baseExecutors, ...execList.filter(id => !baseExecutors.includes(id))];
    const unchanged =
      nextPlanners.length === parsed.orchestrators.length &&
      nextPlanners.every((v, i) => v === parsed.orchestrators[i]) &&
      nextExecutors.length === parsed.executors.length &&
      nextExecutors.every((v, i) => v === parsed.executors[i]);
    if (unchanged) return entry;

    const nextJson = JSON.stringify({
      ...parsed,
      orchestrators: nextPlanners,
      executors: nextExecutors,
    });
    const nextPayload = cloneWithProto(entry.payload);
    nextPayload.value = nextJson;
    const nextEntry = cloneWithProto(entry);
    nextEntry.payload = nextPayload;
    return nextEntry;
  };

  // Shape A: ConnectRPC GetMendelFlagsResponse ({ experimentConfig: { experiments: [...] } })
  if (Array.isArray(target.experimentConfig?.experiments)) {
    const list = target.experimentConfig.experiments;
    const idx = list.findIndex(x => x?.keyString === 'orchestrator-model-roles');
    if (idx < 0) return target;
    const updatedEntry = transformEntry(list[idx]);
    if (updatedEntry === list[idx]) return target;
    const nextList = [...list];
    nextList[idx] = updatedEntry;
    const nextConfig = cloneWithProto(target.experimentConfig);
    nextConfig.experiments = nextList;
    const nextResp = cloneWithProto(target);
    nextResp.experimentConfig = nextConfig;
    return nextResp;
  }

  // Shape B: MendelExperimentProvider state map ({ 'orchestrator-model-roles': ExperimentWithVariant, ... })
  if (Object.prototype.hasOwnProperty.call(target, 'orchestrator-model-roles')) {
    const currentEntry = target['orchestrator-model-roles'];
    const updatedEntry = transformEntry(currentEntry);
    if (updatedEntry === currentEntry) return target;
    return {...target, 'orchestrator-model-roles': updatedEntry};
  }

  return target;
}

export function installNativeOrchestratorRolesKeeper(
  host,
  mendelProvider,
  {executorIds = [], plannerIds = [], augment} = {},
) {
  host.__agyNativeOrchestratorKeeper?.dispose?.();
  const stateProvider = mendelProvider?.stateProvider;
  if (
    !stateProvider ||
    typeof stateProvider.getState !== 'function' ||
    typeof stateProvider.setState !== 'function' ||
    typeof augment !== 'function'
  ) {
    return {installed: false};
  }

  const stripExternalFromEntry = entry => {
    if (!entry || entry.payload?.case !== 'string' || typeof entry.payload?.value !== 'string') return entry;
    try {
      const parsed = JSON.parse(entry.payload.value);
      if (!parsed || typeof parsed !== 'object') return entry;
      const cleanPlanners = Array.isArray(parsed.orchestrators)
        ? parsed.orchestrators.filter(x => typeof x === 'string' && !x.startsWith('agy-native-'))
        : parsed.orchestrators;
      const cleanExecutors = Array.isArray(parsed.executors)
        ? parsed.executors.filter(x => typeof x === 'string' && !x.startsWith('agy-native-'))
        : parsed.executors;
      const sameP =
        Array.isArray(parsed.orchestrators) &&
        cleanPlanners.length === parsed.orchestrators.length &&
        cleanPlanners.every((v, i) => v === parsed.orchestrators[i]);
      const sameE =
        Array.isArray(parsed.executors) &&
        cleanExecutors.length === parsed.executors.length &&
        cleanExecutors.every((v, i) => v === parsed.executors[i]);
      if (sameP && sameE) return entry;
      const protoP = Object.getPrototypeOf(entry.payload);
      const nextPayload =
        protoP && protoP !== Object.prototype ? Object.assign(Object.create(protoP), entry.payload) : {...entry.payload};
      nextPayload.value = JSON.stringify({...parsed, orchestrators: cleanPlanners, executors: cleanExecutors});
      const protoE = Object.getPrototypeOf(entry);
      const nextEntry = protoE && protoE !== Object.prototype ? Object.assign(Object.create(protoE), entry) : {...entry};
      nextEntry.payload = nextPayload;
      return nextEntry;
    } catch {
      return entry;
    }
  };

  const keeper = {
    executorIds: [...executorIds],
    plannerIds: [...plannerIds],
    reentering: false,
    subscription: null,
    syncNow() {
      if (keeper.reentering) return false;
      const current = stateProvider.getState();
      if (!current || typeof current !== 'object') return false;
      const next = augment(current, {executorIds: keeper.executorIds, plannerIds: keeper.plannerIds});
      if (next === current) return false;
      keeper.reentering = true;
      try {
        // Verify every unrelated flag kept its exact Object.is reference before committing:
        const otherKeysIdentical = Object.keys(current).every(
          k => k === 'orchestrator-model-roles' || Object.is(current[k], next[k]),
        );
        if (!otherKeysIdentical) return false;
        stateProvider.setState(next);
        return true;
      } finally {
        keeper.reentering = false;
      }
    },
    dispose() {
      if (typeof keeper.subscription === 'function') keeper.subscription();
      else keeper.subscription?.dispose?.();
      keeper.subscription = null;
      try {
        const current = stateProvider.getState();
        if (current && Object.prototype.hasOwnProperty.call(current, 'orchestrator-model-roles')) {
          const restoredEntry = stripExternalFromEntry(current['orchestrator-model-roles']);
          if (restoredEntry !== current['orchestrator-model-roles']) {
            keeper.reentering = true;
            stateProvider.setState({...current, 'orchestrator-model-roles': restoredEntry});
          }
        }
      } catch {} finally {
        keeper.reentering = false;
      }
      if (host.__agyNativeOrchestratorKeeper === keeper) delete host.__agyNativeOrchestratorKeeper;
    },
  };

  if (typeof stateProvider.onDidChange === 'function') {
    keeper.subscription = stateProvider.onDidChange(() => {
      keeper.syncNow();
    });
  }
  keeper.syncNow();
  host.__agyNativeOrchestratorKeeper = keeper;
  return {installed: true};
}
