// Self-contained because the exact same function runs inside the renderer.
// Auth RPCs retain their original arguments/results. Model role extensions
// stay in memory; no account, entitlement, balance or permission writes.
export const HOOK_VERSION = 17;

export function installNativeRequestHooks(host, client, options) {
  // The embedded renderer receives the version explicitly, module callers use the export.
  const VERSION = options.hookVersion ?? HOOK_VERSION;
  // Reuse a confirmed local endpoint without re-setting it when it was asserted, or
  // this session's generate traffic was seen locally, within this window. Clobber
  // signals, parking, restarts and failures still force an immediate re-assert.
  const ENDPOINT_REUSE_MS = 60000;
  const utf8 = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
  const scheduleTimer = typeof host?.setTimeout === 'function' ? host.setTimeout.bind(host) : setTimeout;
  const cancelTimer = typeof host?.clearTimeout === 'function' ? host.clearTimeout.bind(host) : clearTimeout;
  function hashCascadeId(id) {
    if (typeof id !== 'string' || !id) return '';
    const bytes = utf8 ? utf8.encode(id) : Uint8Array.from(Array.from(id, c => c.charCodeAt(0) & 0xff));
    let hash = 0xcbf29ce484222325n;
    for (const byte of bytes) {
      hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
    }
    return BigInt.asIntN(64, hash).toString();
  }
  function extractEnum(raw) {
    if (raw === undefined || raw === null) return undefined;
    return typeof raw === 'object' ? raw.choice?.value : raw;
  }

  const previous = host.__agyNativeModelHooks;
  const entries = options.config.clientModelConfigs || [];
  const externalIds = new Set(options.externalIds || []);
  const executorIds = Array.isArray(options.executorIds) ? [...options.executorIds] : [];
  const plannerIds = Array.isArray(options.plannerIds) ? [...options.plannerIds] : [];
  const externalConfigs = entries.filter(m => externalIds.has(m.modelId));
  const choices = new Map(
    entries.map(m => [
      m.modelOrAlias?.choice?.value,
      {id: m.modelId, external: externalIds.has(m.modelId)},
    ]),
  );
  const ids = Object.fromEntries([...choices].filter(([, v]) => v.external).map(([k, v]) => [k, v.id]));

  if (previous?.client === client && previous.version === VERSION && !previous.disposed) {
    previous.choices = choices;
    previous.ids = ids;
    previous.executorIds = executorIds;
    previous.plannerIds = plannerIds;
    previous.externalConfigs = externalConfigs;
    previous.url = options.managerUrl;
    previous.token = options.managerToken;
    previous.nativeUrl = options.nativeUrl;
    if (options.officialUrl !== undefined) previous.officialUrl = options.officialUrl || null;
    if (options.parked && previous.officialUrl) {
      previous.switchEpoch++;
      previous.activeEndpoint = previous.officialUrl;
      previous.lastEndpointAssertAt = 0;
      previous.endpointConfirmed = false;
      previous.catalogueReady = false;
      previous.endpointStale = false;
    } else if (options.parked === false && options.nativeUrl) {
      previous.activeEndpoint = options.nativeUrl;
      previous.lastEndpointAssertAt = Date.now();
      previous.endpointConfirmed = true;
      previous.catalogueReady = true;
      previous.endpointStale = false;
    }
    if (options.append) previous.append = options.append;
    if (options.augmentRoles) previous.augmentRoles = options.augmentRoles;
    if (options.store) previous.store = options.store;
    if (options.prefsProvider) previous.prefsProvider = options.prefsProvider;
    if (options.externalSessionHashes) {
      const nextHashes = new Set(options.externalSessionHashes);
      for (const cid of previous.externalSessions) nextHashes.add(hashCascadeId(cid));
      for (const cid of previous.officialSessions) nextHashes.delete(hashCascadeId(cid));
      previous.externalSessionHashes = nextHashes;
    }
    return {installed: true, models: externalIds.size, activeEndpoint: previous.activeEndpoint};
  }

  const preservedSessions = new Set(previous?.externalSessions || []);
  const preservedOfficial = new Set(previous?.officialSessions || []);
  const preservedHashes = new Set([
    ...(options.externalSessionHashes || previous?.externalSessionHashes || []),
    ...[...preservedSessions].map(hashCascadeId).filter(Boolean),
  ]);
  for (const cid of preservedOfficial) preservedHashes.delete(hashCascadeId(cid));
  const preservedEndpoint =
    options.parked && options.officialUrl
      ? options.officialUrl
      : options.parked === false && options.nativeUrl
        ? options.nativeUrl
        : previous?.activeEndpoint || null;
  const preservedLastSend = previous?.lastExternalSendAt || 0;
  const preservedLastAssert =
    options.parked === false && options.nativeUrl
      ? Date.now()
      : options.parked
        ? 0
        : previous?.lastEndpointAssertAt || 0;
  previous?.dispose?.();

  const initiallyLocal = preservedEndpoint === options.nativeUrl && Boolean(options.nativeUrl);
  const state = {
    version: VERSION,
    disposed: false,
    switchEpoch: 0,
    refreshEpoch: 0,
    maintenancePaused: false,
    pendingWrites: new Set(),
    client,
    choices,
    ids,
    executorIds,
    plannerIds,
    externalConfigs,
    url: options.managerUrl,
    token: options.managerToken,
    nativeUrl: options.nativeUrl,
    officialUrl: options.officialUrl || null,
    activeEndpoint: preservedEndpoint,
    lastExternalSendAt: preservedLastSend,
    lastEndpointAssertAt: preservedLastAssert,
    endpointConfirmed: initiallyLocal,
    catalogueReady: initiallyLocal,
    endpointStale: false,
    lastMaintenanceError: '',
    lastPinnedEnum: new Map(),
    lastPinnedOrch: new Map(),
    authOriginals: {},
    authWrappers: {},
    append: options.append || null,
    augmentRoles: options.augmentRoles || null,
    store: options.store || null,
    prefsProvider: options.prefsProvider || null,
    start: client.startCascade,
    send: client.sendUserCascadeMessage,
    interact: typeof client.handleCascadeUserInteraction === 'function' ? client.handleCascadeUserInteraction : null,
    fork: typeof client.forkConversation === 'function' ? client.forkConversation : null,
    revert: typeof client.revertToCascadeStep === 'function' ? client.revertToCascadeStep : null,
    battle: typeof client.startBattleMode === 'function' ? client.startBattleMode : null,
    continuations: {},
    continuationWrappers: {},
    getConfig:
      typeof client.getCascadeModelConfigData === 'function'
        ? client.getCascadeModelConfigData.__agyBridgeWrapper
          ? client.getCascadeModelConfigData.__agyBridgeOriginal
          : client.getCascadeModelConfigData
        : null,
    getMendelFlags:
      typeof client.getMendelFlags === 'function'
        ? client.getMendelFlags.__agyBridgeWrapper
          ? client.getMendelFlags.__agyBridgeOriginal
          : client.getMendelFlags
        : null,
    externalSessions: preservedSessions,
    externalSessionHashes: preservedHashes,
    officialSessions: preservedOfficial,
  };

  function withBoundedRpc(fn, ms, stage, onLateWrite) {
    let timer, timedOut = false;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const operation = Promise.resolve().then(() => fn({signal: controller?.signal, timeoutMs: ms}));
    const timeout = new Promise((_, reject) => {
      timer = scheduleTimer(() => {
        timedOut = true;
        state.lastMaintenanceError = `timeout:${stage}`;
        reject(new Error(`宿主 ${stage} 响应超时，操作未继续`));
        controller?.abort();
      }, ms);
      timer?.unref?.();
    });
    if (onLateWrite) {
      // A timed-out caller releases its queue slot. Keep the real operation
      // visible to pause/apply until it settles, including any compensation.
      const pending = operation.then(() => timedOut ? onLateWrite() : undefined, () => {})
        .catch(() => { state.lastMaintenanceError = 'late-write-unconfirmed'; })
        .finally(() => state.pendingWrites.delete(pending));
      state.pendingWrites.add(pending);
    }
    return Promise.race([operation, timeout]).finally(() => cancelTimer(timer));
  }

  function invalidateLocal() {
    state.endpointConfirmed = false;
    state.catalogueReady = false;
    state.endpointStale = true;
    state.lastEndpointAssertAt = 0;
  }

  async function writeEndpoint(url, stage) {
    const epoch = state.switchEpoch;
    const late = async () => {
      const live = host.__agyNativeModelHooks;
      // A replacement hook owns its own destination. Never park a new session
      // merely because an older setter completed after its deadline.
      if (live && live !== state) return live.reconcileLateWrite?.(url);
      const target = state.disposed || state.maintenancePaused ? state.officialUrl :
        (hasRunningExternalCascade(null) ? state.nativeUrl : state.activeEndpoint || state.officialUrl);
      invalidateLocal();
      if (target && url !== target) await client.setCloudCodeURL({url: target});
      if (!state.disposed && state.switchEpoch === epoch) state.activeEndpoint = target;
    };
    try {
      await withBoundedRpc(rpc => client.setCloudCodeURL({url}, rpc), 4000, stage, late);
    } catch (error) {
      invalidateLocal();
      state.activeEndpoint = null;
      throw error;
    }
  }
  state.reconcileLateWrite = url => serializeSwitch(async () => {
    const target = hasRunningExternalCascade(null) ? state.nativeUrl : state.activeEndpoint || state.officialUrl;
    invalidateLocal();
    if (target && target !== url) await writeEndpoint(target, 'late-reconcile');
    if (!state.disposed) state.activeEndpoint = target;
  });
  state.prepareMaintenance = async () => {
    state.maintenancePaused = true;
    state.switchEpoch++;
    try {
      await withBoundedRpc(async () => {
        await switchChain;
        await Promise.all([...state.pendingWrites]);
      }, 20000, 'endpoint-drain');
    } catch (error) {
      state.maintenancePaused = false;
      throw error;
    }
  };
  state.resumeMaintenance = () => { state.maintenancePaused = false; };

  async function syncCatalogue(stage) {
    if (!state.getConfig) return;
    const data = await withBoundedRpc(rpc => state.getConfig.call(client, {}, rpc), 20000, stage);
    const configs = data?.clientModelConfigs;
    if (!Array.isArray(configs) || !configs.length || !state.externalConfigs.length ||
        !state.externalConfigs.every(expected => configs.some(actual =>
          actual?.modelId === expected.modelId && actual.modelOrAlias?.choice?.value === expected.modelOrAlias?.choice?.value))) {
      throw new Error('原生模型目录与当前第三方模型不匹配，消息未发送');
    }
  }

  function choice(modelEnum, modelId) {
    const explicit = modelEnum !== undefined && modelEnum !== null && modelEnum !== 0;
    const known = state.choices.get(modelEnum);
    if (known) return {...known, modelEnum}; // A known official enum wins over a stale modelName.
    const external = [...state.choices.values()].some(v => v.external && v.id === modelId);
    if (explicit && external) throw new Error('第三方模型编号与原生目录不匹配，请重新应用模型');
    if (explicit && !modelId && Number.isInteger(modelEnum) && modelEnum >= 2200 && modelEnum < 2650) {
      throw new Error('所选第三方执行模型已移除或编号已变更，请在模型设置中重新选择');
    }
    if (typeof modelId === 'string' && modelId.startsWith('agy-native-') && !known) {
      if (!external) throw new Error('该第三方模型已移除，消息未发送');
      return {id: modelId, external: true, modelEnum: undefined};
    }
    if (explicit) return {id: modelId, external: false, modelEnum};
    return null;
  }

  function resolveExecutionChoice(planner) {
    const execEnum = extractEnum(planner?.planExecuteConfig?.executionModel);
    return choice(execEnum, undefined);
  }

  function isOrchestratorModelId(modelId) {
    return (
      typeof modelId === 'string' &&
      (modelId === 'gemini-pro-coordinator' ||
        modelId === 'gemini-pro-orchestrator' ||
        modelId.startsWith('gemini-pro-orchestrator-'))
    );
  }

  function extractConvOrchestratorEnum(raw) {
    if (raw === undefined || raw === null || raw === 0) return undefined;
    if (typeof raw === 'number') return raw;
    if (typeof raw === 'object') {
      const val = raw.model ?? raw.choice?.value;
      return val !== undefined && val !== null && val !== 0 ? val : undefined;
    }
    return undefined;
  }

  function resolveOrchestratorPrefs(convId, reduxState) {
    let globalPlanEnum;
    let globalExecEnum;
    try {
      const pState = state.prefsProvider?.getState?.();
      if (pState) {
        const readPref = key => {
          if (typeof pState.getPrefValue === 'function') return pState.getPrefValue(key);
          return pState.userConfig?.userSettings?.[key];
        };
        globalExecEnum = readPref('orchestratorExecutorModel');
        globalPlanEnum = readPref('orchestratorModel');
      }
    } catch {}
    const convPlanEnum = convId ? extractConvOrchestratorEnum(reduxState?.modelSelection?.orchestratorByConversation?.[convId]) : undefined;
    const effectivePlanEnum = convPlanEnum !== undefined ? convPlanEnum : globalPlanEnum;
    const planKnown = effectivePlanEnum ? state.choices.get(effectivePlanEnum) : null;
    const execKnown = globalExecEnum ? state.choices.get(globalExecEnum) : null;
    const planChoice = planKnown?.external ? {...planKnown, modelEnum: effectivePlanEnum} : null;
    const execChoice = execKnown?.external ? {...execKnown, modelEnum: globalExecEnum} : null;
    const officialPlanOverride = !planChoice && planKnown ? {...planKnown, modelEnum: effectivePlanEnum} : null;
    if (!planChoice && !execChoice) return {external: false, officialPlanOverride};
    return {external: true, planChoice, officialPlanOverride, execChoice};
  }

  function markExternal(cid) {
    if (typeof cid !== 'string' || !cid) return;
    state.externalSessions.add(cid);
    state.externalSessionHashes.add(hashCascadeId(cid));
    state.officialSessions.delete(cid);
  }
  function markOfficial(cid) {
    if (typeof cid !== 'string' || !cid) return;
    state.externalSessions.delete(cid);
    state.externalSessionHashes.delete(hashCascadeId(cid));
    state.lastPinnedEnum.delete(cid);
    state.lastPinnedOrch.delete(cid);
    state.officialSessions.add(cid);
  }
  function isTrackedExternal(cid) {
    if (typeof cid !== 'string' || !cid) return false;
    return state.externalSessions.has(cid) || state.externalSessionHashes.has(hashCascadeId(cid));
  }

  function parentFromSummary(curr, sum) {
    if (!sum) return '';
    const meta = sum.trajectoryMetadata;
    const toolParent = meta?.sourceMetadata?.payload?.case === 'tool' ? meta?.sourceMetadata?.payload?.value?.conversationId : '';
    return (
      (meta?.parentConversationId && meta.parentConversationId !== curr ? meta.parentConversationId : '') ||
      (toolParent && toolParent !== curr ? toolParent : '') ||
      (meta?.rootConversationId && meta.rootConversationId !== curr ? meta.rootConversationId : '') ||
      (sum.forkParentConversationId && sum.forkParentConversationId !== curr ? sum.forkParentConversationId : '') ||
      ''
    );
  }

  function isConversationCurrentlyWorking(cid, reduxState) {
    if (!cid || !reduxState) return false;
    const summaries = reduxState.trajectorySummaries?.summaries || {};
    const externalSummaries = reduxState.trajectorySummaries?.externalSummaries || {};
    if (isSummaryActiveOrWaiting(summaries[cid]) || isSummaryActiveOrWaiting(externalSummaries[cid])) return true;
    const pendingIds = new Set();
    collectPendingIds(reduxState.conversation?.startingConversations, pendingIds);
    collectPendingIds(reduxState.conversation?.forkingCascadeIds, pendingIds);
    collectPendingIds(reduxState.trajectorySummaries?.pendingWorking, pendingIds);
    return pendingIds.has(cid);
  }

  function resolveExternalCascade(cascadeId, reduxState = state.store?.getState?.()) {
    if (typeof cascadeId !== 'string' || !cascadeId) return {external: false};
    const summaries = reduxState?.trajectorySummaries?.summaries || {};
    const externalSummaries = reduxState?.trajectorySummaries?.externalSummaries || {};
    const byConv = reduxState?.modelSelection?.byConversation || {};
    const visited = new Set();
    let curr = cascadeId;
    let depth = 0;
    while (curr && !visited.has(curr) && depth < 8) {
      visited.add(curr);
      const isSelf = depth === 0;
      const convSel = byConv[curr];
      const hasHydratedConvSel = Boolean(
        convSel && !convSel.seededWhileUnhydrated && convSel.model !== undefined && convSel.model !== null && convSel.model !== 0,
      );
      const activeNow = isConversationCurrentlyWorking(curr, reduxState);

      // While a turn is actively running or awaiting approval, preserve its in-flight route;
      // once idle, a hydrated Redux selection takes precedence over cached history.
      if (!hasHydratedConvSel || activeNow) {
        if (state.externalSessions.has(curr)) {
          return {external: true, sourceId: curr, needsPin: !isSelf && !isTrackedExternal(cascadeId)};
        }
        if (state.officialSessions.has(curr)) {
          return {external: false};
        }
        if (state.externalSessionHashes.has(hashCascadeId(curr))) {
          state.externalSessions.add(curr);
          return {external: true, sourceId: curr, needsPin: !isSelf && !isTrackedExternal(cascadeId)};
        }
      }

      if (hasHydratedConvSel) {
        const known = state.choices.get(convSel.model);
        if (known?.external) {
          const changed = isSelf && state.lastPinnedEnum.get(curr) !== convSel.model;
          return {
            external: true,
            sourceId: curr,
            model: {...known, modelEnum: convSel.model},
            needsPin: !isSelf || changed || !isTrackedExternal(curr),
          };
        }
        if (known && isOrchestratorModelId(known.id)) {
          const orch = resolveOrchestratorPrefs(curr, reduxState);
          if (orch.external) {
            const effModel = orch.planChoice || orch.officialPlanOverride || {...known, modelEnum: convSel.model};
            const pinKey = `${effModel?.modelEnum || 0}:${orch.execChoice?.modelEnum || 0}`;
            const changed = isSelf && state.lastPinnedOrch.get(curr) !== pinKey;
            return {
              external: true,
              sourceId: curr,
              model: effModel,
              execModel: orch.execChoice || null,
              needsPin: !isSelf || changed || !isTrackedExternal(curr),
            };
          }
          const offModel = orch.officialPlanOverride || {...known, modelEnum: convSel.model};
          return {
            external: false,
            switchedToOfficial: isSelf && isTrackedExternal(curr),
            model: offModel,
          };
        }
        if (known && !known.external) {
          return {
            external: false,
            switchedToOfficial: isSelf && isTrackedExternal(curr),
            model: {...known, modelEnum: convSel.model},
          };
        }
      }

      if (state.externalSessions.has(curr)) {
        return {external: true, sourceId: curr, needsPin: !isSelf && !isTrackedExternal(cascadeId)};
      }
      if (state.officialSessions.has(curr)) {
        return {external: false};
      }
      if (state.externalSessionHashes.has(hashCascadeId(curr))) {
        state.externalSessions.add(curr);
        return {external: true, sourceId: curr, needsPin: !isSelf && !isTrackedExternal(cascadeId)};
      }

      const sumPrimary = summaries[curr];
      const sumExternal = externalSummaries[curr];
      if (!sumPrimary && !sumExternal) break;
      const preferExternal = isSummaryActiveOrWaiting(sumExternal) && !isSummaryActiveOrWaiting(sumPrimary);
      const nextParent = preferExternal
        ? parentFromSummary(curr, sumExternal) || parentFromSummary(curr, sumPrimary)
        : parentFromSummary(curr, sumPrimary) || parentFromSummary(curr, sumExternal);
      curr = nextParent || '';
      depth++;
    }
    return {external: false};
  }

  function isSummaryActiveOrWaiting(sum) {
    if (!sum || sum.killed === true) return false;
    if (typeof sum.status === 'number' && sum.status > 1) return true;
    if (
      sum.notFullyIdle === true ||
      sum.hasActivity === true ||
      sum.hasRunningSubagents === true ||
      sum.hasActiveChildren === true
    ) {
      return true;
    }
    if (typeof sum.backgroundTaskCount === 'number' && sum.backgroundTaskCount > 0) return true;
    if (!sum.interrupted && Array.isArray(sum.waitingSteps) && sum.waitingSteps.length > 0) return true;
    return false;
  }

  function collectPendingIds(collection, out) {
    if (!collection) return;
    if (Array.isArray(collection)) {
      for (const entry of collection) {
        const id = typeof entry === 'string' ? entry : entry?.cascadeId || entry?.conversationId;
        if (typeof id === 'string' && id) out.add(id);
      }
      return;
    }
    if (typeof collection === 'object') {
      for (const [id, active] of Object.entries(collection)) {
        if (active && id) out.add(id);
      }
    }
  }

  function hasRunningExternalCascade(excludeCascadeId) {
    if (Date.now() - state.lastExternalSendAt < 4000) {
      const trackedHashes = new Set(state.externalSessionHashes);
      for (const cid of state.externalSessions) trackedHashes.add(hashCascadeId(cid));
      if (
        !excludeCascadeId ||
        trackedHashes.size > 1 ||
        (trackedHashes.size === 1 && !trackedHashes.has(hashCascadeId(excludeCascadeId)))
      ) {
        return true;
      }
    }
    const redux = state.store?.getState?.();
    if (!redux) return false;
    const summaries = redux.trajectorySummaries?.summaries || {};
    const externalSummaries = redux.trajectorySummaries?.externalSummaries || {};
    const pendingIds = new Set();
    collectPendingIds(redux.conversation?.startingConversations, pendingIds);
    collectPendingIds(redux.conversation?.forkingCascadeIds, pendingIds);
    collectPendingIds(redux.trajectorySummaries?.pendingWorking, pendingIds);
    for (const cid of pendingIds) {
      if (cid === excludeCascadeId) continue;
      if (resolveExternalCascade(cid, redux).external) return true;
    }
    for (const table of [summaries, externalSummaries]) {
      for (const [cid, sum] of Object.entries(table)) {
        if (cid === excludeCascadeId) continue;
        if (!isSummaryActiveOrWaiting(sum)) continue;
        if (resolveExternalCascade(cid, redux).external) return true;
      }
    }
    return false;
  }

  let transport = null;
  function requestedChoice(payload, planner) {
    const value = [payload?.requestedModel, planner?.planModel, planner?.requestedModel]
      .map(extractEnum).find(v => v !== undefined && v !== null && v !== 0);
    return choice(value, planner?.modelName);
  }
  function expandOrchestratorChoices(cid, selected, execSelected) {
    if (selected && isOrchestratorModelId(selected.id) && !execSelected) {
      const orch = resolveOrchestratorPrefs(cid);
      if (orch.external) {
        return {
          selected: orch.planChoice || orch.officialPlanOverride || selected,
          execSelected: orch.execChoice || null,
        };
      }
      if (orch.officialPlanOverride) return {selected: orch.officialPlanOverride, execSelected: null};
    }
    return {selected, execSelected};
  }
  async function transportRpc(action, data) {
    const response = await managerFetch('/api/native-transport-' + action, {
      method: 'POST', headers: {'Content-Type':'application/json','X-Bridge-Token':state.token},
      body: JSON.stringify(data), signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error('模型通道未确认，消息未发送');
    return response.json();
  }

  // afterWrite runs inside the write window so the host's async loadCodeAssist
  // echo (finishing during catalogue sync) is attributed to this write.
  async function setLocal(stage, route, afterWrite) {
    const {writeId, clobberSeq} = await transportRpc('write-begin', {lease: route?.lease});
    if (!writeId || !Number.isSafeInteger(clobberSeq)) throw new Error('本地端点写入未确认');
    let wroteEndpoint = false;
    let innerError = null;
    try {
      if (state.disposed || state.maintenancePaused || state.pendingWrites.size) throw new Error('模型通道正在更新');
      await writeEndpoint(state.nativeUrl, stage);
      wroteEndpoint = true;
      state.activeEndpoint = state.nativeUrl;
      if (afterWrite) await afterWrite();
    } catch (err) {
      innerError = err;
      throw err;
    } finally {
      // Report the endpoint write itself; a later catalogue failure is not a clobber.
      const ended = await transportRpc('write-end', {writeId, success: wroteEndpoint}).catch(() => ({closed: false, clobberSeq: -1}));
      if (!ended.closed || ended.clobberSeq !== clobberSeq) {
        invalidateLocal();
        if (!innerError) throw new Error('写入期间模型通道已变化，消息未发送');
      }
    }
    if (route) route.confirmedSeq = clobberSeq;
  }

  // Only the preflight may be retried. Invoke the host RPC exactly once,
  // synchronously after the last lease check, never replay a dispatched turn.
  async function dispatch(external, cid, invoke) {
    if (!external) return invoke();
    const route = transport;
    if (!route?.lease) throw new Error('第三方请求缺少有效通道租约，消息未发送');
    for (let attempt = 0; attempt < 2; attempt++) {
      const epoch = state.refreshEpoch;
      const check = await transportRpc('check', {lease:route.lease, confirmedSeq:route.confirmedSeq});
      if (!check.valid || state.disposed || state.maintenancePaused || state.pendingWrites.size ||
          !Number.isSafeInteger(check.clobberSeq)) throw new Error('模型通道租约失效，消息未发送');
      if (check.clobberSeq === (route.confirmedSeq ?? route.seq) && check.endpointStale === false &&
          check.activeEndpoint === state.nativeUrl && state.activeEndpoint === state.nativeUrl &&
          state.refreshEpoch === epoch && state.endpointConfirmed && state.catalogueReady && !state.endpointStale) {
        return invoke();
      }
      invalidateLocal();
      if (attempt === 0) await activateNative(cid);
    }
    throw new Error('模型通道持续变化，消息未发送');
  }

  let routeChain=Promise.resolve();
  state.withTransport=fn=>{const run=routeChain.then(fn,fn);routeChain=run.catch(()=>{});return run;};
  const routed=fn=>function(...args){return state.withTransport(async()=>{
    const payload=args[0],planner=payload?.cascadeConfig?.plannerConfig||payload?.overrideConfig?.plannerConfig;
    const cid=payload?.sourceCascadeId||payload?.cascadeId||payload?.conversationId||payload?.recipient;
    const {selected,execSelected}=expandOrchestratorChoices(cid,requestedChoice(payload,planner),resolveExecutionChoice(planner));
    const inherited=!selected&&!execSelected&&(resolveExternalCascade(cid).external||resolveExternalCascade(payload?.baseTrajectoryIdentifier?.identifier?.value).external);
    const battleExternal=Array.isArray(payload?.models)&&payload.models.some(m=>choice(extractEnum(m))?.external);
    const externalIntent=selected?.external||execSelected?.external||inherited||battleExternal;
    const needsLease=state.officialUrl||state.activeEndpoint===state.nativeUrl||externalIntent;
    if(!needsLease)return fn.apply(this,args);
    let lease,leaseClobberSeq=null,trafficAgeMs=null;
    if (state.disposed || state.maintenancePaused) throw new Error('模型连接正在更新');
    try{
      const r=await managerFetch('/api/native-transport-begin',{method:'POST',headers:{'Content-Type':'application/json','X-Bridge-Token':state.token},body:JSON.stringify(typeof cid==='string'&&cid?{sessionHash:hashCascadeId(cid)}:{}),signal:AbortSignal.timeout(23000)});
      if(!r.ok){if(r.status===409)throw new Error('模型目录正在刷新，请稍后发送');throw new Error('本地模型服务不可用');}
      const d=await r.json();
      if (typeof d.lease !== 'string' || !d.lease) throw new Error('模型通道租约无效，消息未发送');
      lease=d.lease;
      if([state.nativeUrl,state.officialUrl].includes(d.activeEndpoint))state.activeEndpoint=d.activeEndpoint;
      if(d.endpointStale) invalidateLocal();
      if(Number.isSafeInteger(d.clobberSeq))leaseClobberSeq=d.clobberSeq;
      if(Number.isFinite(d.trafficAgeMs)&&d.trafficAgeMs>=0)trafficAgeMs=d.trafficAgeMs;
    }catch(error){if(externalIntent || !state.daemonLost)throw error;await restoreAfterDaemonLoss();}
    transport = lease ? {lease, seq:leaseClobberSeq, trafficAgeMs} : null;
    const heartbeat=lease&&typeof host.setInterval==='function'?host.setInterval(()=>{void managerFetch('/api/native-transport-renew',{method:'POST',headers:{'Content-Type':'application/json','X-Bridge-Token':state.token},body:JSON.stringify({lease}),signal:AbortSignal.timeout(1500)}).catch(()=>{});},5000):null;
    try{return await fn.apply(this,args);}
    finally{
      transport = null;
      if(heartbeat!==null)host.clearInterval?.(heartbeat);
      if(lease){
        await managerFetch('/api/native-transport-end',{
          method:'POST',
          headers:{'Content-Type':'application/json','X-Bridge-Token':state.token},
          body:JSON.stringify({lease,activeEndpoint:state.activeEndpoint}),
          signal:AbortSignal.timeout(1500),
        }).catch(()=>{});
      }
    }
  });};
  let switchChain = Promise.resolve();
  state.daemonLost=false;
  const managerFetch=async(path,init)=>{
    try{const r=await host.fetch(state.url+path,init);state.daemonLost=!r.ok&&r.status!==409;return r;}
    catch(e){state.daemonLost=true;throw e;}
  };
  const peerId=Math.random().toString(36).slice(2),peers=new Map();
  const peerChannel=typeof host.BroadcastChannel==='function'?new host.BroadcastChannel('agy-native-recovery-v1'):null;
  const publishPeer=(kind='state')=>peerChannel?.postMessage({kind,id:peerId,active:hasRunningExternalCascade(null)});
  if(peerChannel){peerChannel.onmessage=event=>{const m=event.data;if(!m||typeof m.id!=='string'||m.id===peerId)return;if(m.kind==='closed')peers.delete(m.id);else if(typeof m.active==='boolean')peers.set(m.id,m.active);if(m.kind==='probe')publishPeer();};publishPeer('probe');}
  async function otherRenderersIdle(){
    if(!peerChannel)return true;
    publishPeer('probe');await new Promise(resolve=>host.setTimeout(resolve,250));
    return [...peers.values()].every(active=>active===false);
  }
  async function restoreAfterDaemonLoss(){
    if(!state.officialUrl)return false;
    // Autonomous tool continuations must stop before parking a failed local
    // route; otherwise an external cascade could continue against Google.
    if(hasRunningExternalCascade(null)){
      if(typeof client.cancelCascadeInvocation!=='function')throw new Error('本地服务失联，第三方会话仍活动；无法确认取消，端点暂未切回');
      const redux=state.store?.getState?.();
      const ids=new Set(state.externalSessions);
      const pendingIds=new Set();
      collectPendingIds(redux?.conversation?.startingConversations,pendingIds);
      collectPendingIds(redux?.conversation?.forkingCascadeIds,pendingIds);
      collectPendingIds(redux?.trajectorySummaries?.pendingWorking,pendingIds);
      for(const cid of pendingIds)if(resolveExternalCascade(cid,redux).external)ids.add(cid);
      for(const table of [redux?.trajectorySummaries?.summaries||{},redux?.trajectorySummaries?.externalSummaries||{}]){
        for(const [cid,summary] of Object.entries(table))if(isSummaryActiveOrWaiting(summary)&&resolveExternalCascade(cid,redux).external)ids.add(cid);
      }
      if(!ids.size)throw new Error('本地服务失联，无法确认活动第三方会话，端点暂未切回');
      for(const cid of ids)await client.cancelCascadeInvocation({cascadeId:cid});
      state.lastExternalSendAt=0;
      if(hasRunningExternalCascade(null))throw new Error('已请求取消第三方会话，等待宿主确认停止后恢复官方连接');
    }
    publishPeer();
    if(!await otherRenderersIdle())throw new Error('本地服务失联，其他窗口仍有第三方任务，等待取消确认后恢复');
    await writeEndpoint(state.officialUrl,'lost-daemon-restore');state.switchEpoch++;state.activeEndpoint=state.officialUrl;state.lastEndpointAssertAt=0;state.endpointConfirmed=false;state.catalogueReady=false;state.endpointStale=false;state.daemonLost=true;
    return true;
  };
  function serializeSwitch(fn) {
    const run = switchChain.then(fn, fn);
    switchChain = run.catch(() => {});
    return run;
  }
  function activateNative(currentCid = '__activating__') {
    return serializeSwitch(async () => {
      if (state.disposed || state.maintenancePaused || state.pendingWrites.size) throw new Error('模型通道仍在更新，消息未发送');
      if (!state.nativeUrl) throw new Error('第三方本地通道未配置，消息未发送');
      const health=await managerFetch('/health',{headers:{'X-Bridge-Token':state.token},signal:AbortSignal.timeout(1000)});
      if(!health.ok)throw new Error('本地模型服务不可用，第三方消息未发送');
      if (
        state.activeEndpoint === state.nativeUrl &&
        state.endpointConfirmed &&
        state.catalogueReady &&
        !state.endpointStale &&
        (Date.now() - state.lastEndpointAssertAt < ENDPOINT_REUSE_MS ||
          (Number.isFinite(transport?.trafficAgeMs) && transport.trafficAgeMs < ENDPOINT_REUSE_MS))
      ) {
        return false;
      }
      const prevEndpoint = state.activeEndpoint;
      const wasLocalOrShared =
        prevEndpoint === state.nativeUrl || hasRunningExternalCascade(currentCid);
      const epoch = state.refreshEpoch;
      invalidateLocal();
      try {
        await setLocal('endpoint-set', transport, async () => {
          await syncCatalogue('catalogue-sync');
          if (epoch !== state.refreshEpoch || state.disposed || state.maintenancePaused) {
            throw new Error('同步目录时通道已变化，消息未发送');
          }
        });
      } catch (err) {
        if (!wasLocalOrShared && !hasRunningExternalCascade(currentCid)) {
          state.activeEndpoint = null;
          if (state.officialUrl) {
            try {
              await writeEndpoint(state.officialUrl, 'endpoint-restore');
              state.activeEndpoint = state.officialUrl;
            } catch { /* unknown until the next confirmed write */ }
          }
          state.switchEpoch++;
        }
        throw err;
      }
      state.endpointConfirmed = true;
      state.endpointStale = false;
      state.catalogueReady = true;
      state.lastEndpointAssertAt = Date.now();
      state.lastMaintenanceError = '';
      return true;
    });
  }
  let inFlightReassert = null;
  function reassertNativeEndpoint() {
    if (inFlightReassert) return inFlightReassert;
    const task = serializeSwitch(async () => {
      if (state.disposed || state.maintenancePaused || state.pendingWrites.size || !state.nativeUrl || state.daemonLost || transport) return false;
      if (state.activeEndpoint !== state.nativeUrl && !hasRunningExternalCascade(null)) return false;
      const startEpoch = state.switchEpoch;
      const health = await managerFetch('/health', {
        headers: {'X-Bridge-Token': state.token},
        signal: AbortSignal.timeout(1000),
      });
      if (!health.ok) return false;
      if (
        state.disposed ||
        state.switchEpoch !== startEpoch ||
        transport ||
        (state.activeEndpoint !== state.nativeUrl && !hasRunningExternalCascade(null))
      ) {
        return false;
      }
      const refreshEpoch = state.refreshEpoch;
      let wroteLocal = false;
      let syncOk = true;
      try {
        await setLocal('reassert-set', null, async () => {
          wroteLocal = true;
          invalidateLocal();
          if (
            state.disposed ||
            state.switchEpoch !== startEpoch ||
            (state.activeEndpoint === state.officialUrl && !hasRunningExternalCascade(null))
          ) {
            return;
          }
          await syncCatalogue('reassert-catalogue');
        });
      } catch {
        syncOk = false;
      }
      if (
        wroteLocal &&
        (state.disposed ||
          state.switchEpoch !== startEpoch ||
          (state.activeEndpoint === state.officialUrl && !hasRunningExternalCascade(null)))
      ) {
        if (state.officialUrl && !hasRunningExternalCascade(null)) {
          let restored = false;
          try {
            await writeEndpoint(state.officialUrl, 'reassert-compensate');
            restored = true;
          } catch {}
          if (!state.disposed) {
            state.activeEndpoint = restored ? state.officialUrl : null;
            state.endpointConfirmed = false;
            state.catalogueReady = false;
          }
        }
        return false;
      }
      if (!syncOk) {
        invalidateLocal();
        return false;
      }
      if (refreshEpoch !== state.refreshEpoch) return false;
      state.endpointConfirmed = true;
      state.catalogueReady = true;
      state.endpointStale = false;
      state.lastEndpointAssertAt = Date.now();
      state.lastMaintenanceError = '';
      return true;
    });
    const tracked = task.finally(() => {
      if (inFlightReassert === tracked) inFlightReassert = null;
    });
    inFlightReassert = tracked;
    return tracked;
  }
  function rollbackEndpoint(prevEndpoint, currentCid = '__activating__') {
    return serializeSwitch(async () => {
      if (
        prevEndpoint &&
        prevEndpoint === state.officialUrl &&
        state.activeEndpoint !== state.officialUrl &&
        !hasRunningExternalCascade(currentCid)
      ) {
        let restored = false;
        try {
          await writeEndpoint(state.officialUrl, 'rollback-restore');
          restored = true;
        } catch {}
        state.switchEpoch++;
        state.activeEndpoint = restored ? state.officialUrl : null;
        state.lastEndpointAssertAt = 0;
        state.endpointConfirmed = false;
        state.catalogueReady = false;
        state.endpointStale = false;
      } else if (!prevEndpoint && !hasRunningExternalCascade(currentCid)) {
        state.activeEndpoint = null;
        state.lastEndpointAssertAt = 0;
        state.endpointConfirmed = false;
        state.catalogueReady = false;
        state.endpointStale = false;
      }
    });
  }
  function parkOfficialIfSafe(excludeCascadeId) {
    return serializeSwitch(async () => {
      if (!state.officialUrl || state.activeEndpoint !== state.nativeUrl) return false;
      try {
        const r = await managerFetch('/api/native-can-park', {
          method: 'POST',
          headers: {'Content-Type': 'application/json', 'X-Bridge-Token': state.token},
          body: '{}',
          signal: AbortSignal.timeout(800),
        });
        if (!r.ok) return restoreAfterDaemonLoss();
        const d = await r.json();
        if (d.canPark!==true) return false;
      } catch {
        // A slow can-park check is not proof that the proxy died. Confirm the
        // independent health endpoint before cancelling work or changing URLs.
        try{const health=await managerFetch('/health',{headers:{'X-Bridge-Token':state.token},signal:AbortSignal.timeout(1500)});if(health.ok)return false;}catch{}
        return restoreAfterDaemonLoss();
      }
      if (state.activeEndpoint !== state.nativeUrl || hasRunningExternalCascade(excludeCascadeId)) return false;
      await writeEndpoint(state.officialUrl, 'park-official');
      state.switchEpoch++;
      state.activeEndpoint = state.officialUrl;
      state.lastEndpointAssertAt = 0;
      state.endpointConfirmed = false;
      state.catalogueReady = false;
      state.endpointStale = false;
      return true;
    });
  }

  async function pin(cascadeId, selected, execSelected = null) {
    if (!cascadeId || (!selected && !execSelected)) return;
    const payload = {
      cascadeId,
      ...(selected ? {modelEnum: selected.modelEnum, modelId: selected.id} : {}),
      ...(execSelected ? {executionModelEnum: execSelected.modelEnum, executionModelId: execSelected.id} : {}),
    };
    const response = await managerFetch('/api/native-pin', {
      method: 'POST',
      headers: {'Content-Type': 'application/json', 'X-Bridge-Token': state.token},
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) throw new Error('本地模型路由未确认，消息未发送；请检查模型连接');
    const result = await response.json();
    const expectedExternal = Boolean(selected?.external || execSelected?.external);
    if (
      result.external !== expectedExternal ||
      (selected?.external && result.modelId !== selected.id) ||
      (execSelected?.external && result.executionModelId !== execSelected.id)
    ) {
      throw new Error('原生模型路由与所选模型不一致，消息未发送');
    }
    if (expectedExternal) {
      if (selected?.modelEnum !== undefined) state.lastPinnedEnum.set(cascadeId, selected.modelEnum);
      state.lastPinnedOrch.set(cascadeId, `${selected?.modelEnum || 0}:${execSelected?.modelEnum || 0}`);
    } else {
      state.lastPinnedEnum.delete(cascadeId);
      state.lastPinnedOrch.delete(cascadeId);
    }
  }

  async function pinInherited(cascadeId, baseCascadeId) {
    if (!cascadeId || !baseCascadeId) return;
    const response = await managerFetch('/api/native-pin', {
      method: 'POST',
      headers: {'Content-Type': 'application/json', 'X-Bridge-Token': state.token},
      body: JSON.stringify({cascadeId, baseCascadeId}),
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) throw new Error('本地模型路由未确认，消息未发送；请检查模型连接');
    const result = await response.json();
    if (!result.external) throw new Error('原生子会话模型路由未确认，消息未发送');
  }

  if (state.getConfig) {
    state.getConfigWrapper = async function (payload, ...args) {
      const data = await state.getConfig.call(this, payload, ...args);
      if (state.append && state.externalConfigs.length) {
        return state.append(data, state.externalConfigs);
      }
      return data;
    };
    state.getConfigWrapper.__agyBridgeWrapper = true;
    state.getConfigWrapper.__agyBridgeOriginal = state.getConfig;
    state.getConfigWrapper.__raw = state.getConfig;
    client.getCascadeModelConfigData = state.getConfigWrapper;
  }

  if (state.getMendelFlags) {
    state.getMendelFlagsWrapper = async function (payload, ...args) {
      const data = await state.getMendelFlags.call(this, payload, ...args);
      if (state.augmentRoles) {
        return state.augmentRoles(data, {executorIds: state.executorIds, plannerIds: state.plannerIds});
      }
      return data;
    };
    state.getMendelFlagsWrapper.__agyBridgeWrapper = true;
    state.getMendelFlagsWrapper.__agyBridgeOriginal = state.getMendelFlags;
    state.getMendelFlagsWrapper.__raw = state.getMendelFlags;
    client.getMendelFlags = state.getMendelFlagsWrapper;
  }

  async function activateForExistingExternal(cid, ext) {
    const prevEndpoint = state.activeEndpoint;
    const prevLastSend = state.lastExternalSendAt;
    state.lastExternalSendAt = Date.now();
    try {
      await activateNative(cid || '__activating__');
      if (cid && ext.needsPin) {
        if (ext.model || ext.execModel) await pin(cid, ext.model || null, ext.execModel || null);
        else if (ext.sourceId) await pinInherited(cid, ext.sourceId);
      }
    } catch (err) {
      state.lastExternalSendAt = prevLastSend;
      await rollbackEndpoint(prevEndpoint, cid || '__activating__');
      throw err;
    }
    if (cid) markExternal(cid);
    state.lastExternalSendAt = Date.now();
  }

  async function syncOfficialTransition(cid, ext) {
    if (cid && ext?.switchedToOfficial && !state.daemonLost) {
      try {
        if (ext.model) await pin(cid, ext.model, null);
      } catch (e) {
        if (!state.daemonLost) throw e;
        await restoreAfterDaemonLoss();
      }
      markOfficial(cid);
    }
    if (cid) await parkOfficialIfSafe(cid);
  }

  state.startWrapper = async function (payload, ...args) {
    const planner = payload?.cascadeConfig?.plannerConfig;
    const {selected, execSelected} = expandOrchestratorChoices(
      payload?.cascadeId,
      requestedChoice(payload, planner),
      resolveExecutionChoice(planner),
    );
    const usesExternal = Boolean(selected?.external || execSelected?.external);
    const baseIdent = payload?.baseTrajectoryIdentifier?.identifier;
    const baseCid =
      baseIdent && (!baseIdent.case || baseIdent.case === 'cascadeId') && typeof baseIdent.value === 'string'
        ? baseIdent.value
        : null;
    const inheritedInfo =
      !selected && !execSelected
        ? baseCid
          ? resolveExternalCascade(baseCid)
          : payload?.cascadeId
            ? resolveExternalCascade(payload.cascadeId)
            : {external: false}
        : {external: false};
    const inheritedExternal = inheritedInfo.external;
    const prevEndpoint = state.activeEndpoint;
    const prevLastSend = state.lastExternalSendAt;

    if (usesExternal || inheritedExternal) {
      const targetCid = payload?.cascadeId || baseCid || '__activating__';
      state.lastExternalSendAt = Date.now();
      try {
        await activateNative(targetCid);
        if (payload?.cascadeId) {
          if (usesExternal) await pin(payload.cascadeId, selected, execSelected);
          else if (inheritedInfo.model || inheritedInfo.execModel) {
            await pin(payload.cascadeId, inheritedInfo.model || null, inheritedInfo.execModel || null);
          } else if (inheritedInfo.sourceId && inheritedInfo.sourceId !== payload.cascadeId) {
            await pinInherited(payload.cascadeId, inheritedInfo.sourceId);
          }
        }
      } catch (err) {
        state.lastExternalSendAt = prevLastSend;
        await rollbackEndpoint(prevEndpoint, targetCid);
        throw err;
      }
      state.lastExternalSendAt = Date.now();
    } else if (selected) {
      if (payload?.cascadeId && isTrackedExternal(payload.cascadeId) && !state.daemonLost) {
        try{await pin(payload.cascadeId, selected, execSelected);}catch(e){if(!state.daemonLost)throw e;await restoreAfterDaemonLoss();}
        markOfficial(payload.cascadeId);
      } else if (payload?.cascadeId) {
        markOfficial(payload.cascadeId);
      }
      await parkOfficialIfSafe(payload?.cascadeId);
    }

    const result = await dispatch(usesExternal || inheritedExternal, payload?.cascadeId || baseCid, () => state.start.call(this, payload, ...args));
    const cid = result?.cascadeId || payload?.cascadeId;
    if (usesExternal || inheritedExternal) {
      if (result?.cascadeId && result.cascadeId !== payload?.cascadeId) {
        if (usesExternal) await pin(result.cascadeId, selected, execSelected);
        else if (inheritedInfo.model || inheritedInfo.execModel) {
          await pin(result.cascadeId, inheritedInfo.model || null, inheritedInfo.execModel || null);
        } else if (inheritedInfo.sourceId) {
          await pinInherited(result.cascadeId, inheritedInfo.sourceId);
        }
      }
      if (cid) markExternal(cid);
      state.lastExternalSendAt = Date.now();
    } else if (selected && cid && isTrackedExternal(cid)) {
      await pin(cid, selected, execSelected);
      markOfficial(cid);
      await parkOfficialIfSafe(cid);
    } else if (selected && cid) {
      state.officialSessions.add(cid);
    }
    return result;
  };

  state.sendWrapper = async function (payload, ...args) {
    const planner = payload?.cascadeConfig?.plannerConfig;
    const {selected, execSelected} = expandOrchestratorChoices(
      payload?.cascadeId,
      requestedChoice(payload, planner),
      resolveExecutionChoice(planner),
    );
    const usesExternal = Boolean(selected?.external || execSelected?.external);
    const prevEndpoint = state.activeEndpoint;
    const prevLastSend = state.lastExternalSendAt;

    let external = usesExternal;
    if (usesExternal) {
      const targetCid = payload?.cascadeId || '__activating__';
      state.lastExternalSendAt = Date.now();
      try {
        await activateNative(targetCid);
        await pin(payload.cascadeId, selected, execSelected);
      } catch (err) {
        state.lastExternalSendAt = prevLastSend;
        await rollbackEndpoint(prevEndpoint, targetCid);
        throw err;
      }
      if (payload?.cascadeId) markExternal(payload.cascadeId);
      state.lastExternalSendAt = Date.now();
    } else if (selected) {
      if (isTrackedExternal(payload?.cascadeId) && !state.daemonLost) {
        try{await pin(payload.cascadeId, selected, execSelected);}catch(e){if(!state.daemonLost)throw e;await restoreAfterDaemonLoss();}
        markOfficial(payload.cascadeId);
      } else if (payload?.cascadeId) {
        markOfficial(payload.cascadeId);
      }
      await parkOfficialIfSafe(payload?.cascadeId);
    } else if (payload?.cascadeId) {
      const ext = resolveExternalCascade(payload.cascadeId);
      if (ext.external) {
        external = true;
        await activateForExistingExternal(payload.cascadeId, ext);
      } else {
        await syncOfficialTransition(payload.cascadeId, ext);
      }
    }
    return dispatch(external, payload?.cascadeId, () => state.send.call(this, payload, ...args));
  };

  if (state.interact) {
    state.interactWrapper = async function (payload, ...args) {
      const cid = payload?.cascadeId || payload?.conversationId;
      const ext = cid ? resolveExternalCascade(cid) : {external: false};
      if (ext.external) {
        await activateForExistingExternal(cid, ext);
      } else if (cid) {
        await syncOfficialTransition(cid, ext);
      }
      return dispatch(ext.external, cid, () => state.interact.call(this, payload, ...args));
    };
    client.handleCascadeUserInteraction = state.interactWrapper;
  }

  if (state.fork) {
    state.forkWrapper = async function (payload, ...args) {
      const sourceCid = payload?.sourceCascadeId || payload?.cascadeId || payload?.conversationId;
      const ext = sourceCid ? resolveExternalCascade(sourceCid) : {external: false};
      // Fork only copies a trajectory. Pin its new ID here, leaving endpoint
      // activation and the dispatch check to the first actual continuation.
      if (ext.external && !transport?.lease) throw new Error('第三方分支缺少有效通道租约');
      const result = await state.fork.call(this, payload, ...args);
      const newCid = result?.newCascadeId || result?.cascadeId || result?.conversationId;
      if (ext.external && newCid) {
        markExternal(newCid);
        if (ext.model || ext.execModel) await pin(newCid, ext.model || null, ext.execModel || null);
        else await pinInherited(newCid, ext.sourceId || sourceCid);
      }
      return result;
    };
    client.forkConversation = state.forkWrapper;
  }

  if (state.revert) {
    state.revertWrapper = async function (payload, ...args) {
      const cid = payload?.cascadeId || payload?.conversationId;
      let external = false;
      if (!payload?.conversationOnly && cid) {
        const planner = payload?.overrideConfig?.plannerConfig;
        const {selected, execSelected} = expandOrchestratorChoices(
          cid,
          requestedChoice(payload, planner),
          resolveExecutionChoice(planner),
        );
        const usesExternal = Boolean(selected?.external || execSelected?.external);
        if (usesExternal) {
          external = true;
          await activateForExistingExternal(cid, {
            external: true,
            model: selected,
            execModel: execSelected,
            needsPin: true,
          });
        } else if (selected) {
          if (isTrackedExternal(cid)) {
            await pin(cid, selected, execSelected);
            markOfficial(cid);
          } else {
            state.officialSessions.add(cid);
          }
          await parkOfficialIfSafe(cid);
        } else {
          const ext = resolveExternalCascade(cid);
          external = ext.external;
          if (external) await activateForExistingExternal(cid, ext);
          else await syncOfficialTransition(cid, ext);
        }
      }
      return dispatch(external, cid, () => state.revert.call(this, payload, ...args));
    };
    client.revertToCascadeStep = state.revertWrapper;
  }

  if (state.battle) {
    state.battleWrapper = async function (payload, ...args) {
      const rawModels = Array.isArray(payload?.models) ? payload.models : [];
      const chosen = rawModels.map(m => choice(extractEnum(m), undefined));
      if (chosen.some(c => c?.external)) {
        const prevEndpoint = state.activeEndpoint;
        const prevLastSend = state.lastExternalSendAt;
        state.lastExternalSendAt = Date.now();
        try {
          await activateNative('__battle__');
        } catch (err) {
          state.lastExternalSendAt = prevLastSend;
          await rollbackEndpoint(prevEndpoint, '__battle__');
          throw err;
        }
        const childIds = Array.isArray(payload?.childrenConversationIds) ? payload.childrenConversationIds : [];
        for (let i = 0; i < childIds.length; i++) {
          const sel = chosen[i] || chosen.find(c => c?.external);
          if (childIds[i] && sel?.external) {
            await pin(childIds[i], sel, null);
            markExternal(childIds[i]);
          }
        }
        state.lastExternalSendAt = Date.now();
      }
      return dispatch(chosen.some(c => c?.external), '__battle__', () => state.battle.call(this, payload, ...args));
    };
    client.startBattleMode = state.battleWrapper;
  }

  for (const methodName of [
    'sendAllQueuedMessages',
    'sendStepsToBackground',
    'skipBrowserSubagent',
    'browserValidateCascadeOrCancelOverlay',
    'sendAgentMessage',
  ]) {
    if (typeof client[methodName] !== 'function') continue;
    const orig = client[methodName];
    state.continuations[methodName] = orig;
    const wrapper = async function (payload, ...args) {
      const cid = payload?.cascadeId || payload?.conversationId || payload?.recipient;
      const ext = cid ? resolveExternalCascade(cid) : {external: false};
      if (ext.external) {
        await activateForExistingExternal(cid, ext);
      } else if (cid) {
        await syncOfficialTransition(cid, ext);
      }
      return dispatch(ext.external, cid, () => orig.call(this, payload, ...args));
    };
    state.continuationWrappers[methodName] = wrapper;
    client[methodName] = wrapper;
  }

  for (const authMethod of ['getAuthStatus', 'selectLicense', 'selfAssignLicense', 'submitLoginAuthCode', 'validateProject']) {
    if (typeof client[authMethod] !== 'function') continue;
    const currentFn = client[authMethod];
    const origAuth = currentFn.__agyBridgeWrapper ? currentFn.__agyBridgeOriginal : currentFn;
    state.authOriginals[authMethod] = origAuth;
    const authWrapper = async function (payload, ...args) {
      try {
        return await origAuth.call(this, payload, ...args);
      } finally {
        if (!state.disposed && !state.maintenancePaused && (state.activeEndpoint === state.nativeUrl || hasRunningExternalCascade(null))) {
          const epoch = ++state.refreshEpoch;
          invalidateLocal();
          void reassertNativeEndpoint().then(ok => {
            if (!ok && epoch === state.refreshEpoch && !state.disposed && !state.maintenancePaused && !transport) {
              return reassertNativeEndpoint();
            }
          }).catch(() => {});
        }
      }
    };
    authWrapper.__agyBridgeWrapper = true;
    authWrapper.__agyBridgeOriginal = origAuth;
    state.authWrappers[authMethod] = authWrapper;
    client[authMethod] = authWrapper;
  }

  state.startWrapper=routed(state.startWrapper);state.sendWrapper=routed(state.sendWrapper);
  for(const [method,key] of [['handleCascadeUserInteraction','interactWrapper'],['revertToCascadeStep','revertWrapper'],['startBattleMode','battleWrapper'],['forkConversation','forkWrapper']]){
    if(state[key]){state[key]=routed(state[key]);client[method]=state[key];}
  }
  for(const [method,wrapper] of Object.entries(state.continuationWrappers)){
    state.continuationWrappers[method]=routed(wrapper);client[method]=state.continuationWrappers[method];
  }
  state.parkIfIdle = routed(()=>parkOfficialIfSafe(null));
  let watchdogBusy=false;
  const watchdog=typeof host.setInterval==='function'?host.setInterval(async()=>{
    publishPeer();
    if(watchdogBusy||state.activeEndpoint!==state.nativeUrl)return;watchdogBusy=true;
    try{const r=await managerFetch('/health',{headers:{'X-Bridge-Token':state.token},signal:AbortSignal.timeout(1000)});if(!r.ok)throw Error('daemon unavailable');}
    catch{await state.withTransport(()=>serializeSwitch(restoreAfterDaemonLoss)).catch(error=>{state.recoveryError=error.message;});}
    finally{watchdogBusy=false;}
  },3000):null;
  state.hasRunningExternalCascade = () => hasRunningExternalCascade(null);
  state.reassertNativeEndpoint = reassertNativeEndpoint;
  state.hashCascadeId = hashCascadeId;
  state.resolveExternalCascade = resolveExternalCascade;
  client.startCascade = state.startWrapper;
  client.sendUserCascadeMessage = state.sendWrapper;
  state.dispose = () => {
    state.disposed = true;
    state.switchEpoch++;
    if(watchdog!==null)host.clearInterval?.(watchdog);
    publishPeer('closed');peerChannel?.close();
    if (client.startCascade === state.startWrapper) client.startCascade = state.start;
    if (client.sendUserCascadeMessage === state.sendWrapper) client.sendUserCascadeMessage = state.send;
    if (state.interact && client.handleCascadeUserInteraction === state.interactWrapper) {
      client.handleCascadeUserInteraction = state.interact;
    }
    if (state.fork && client.forkConversation === state.forkWrapper) {
      client.forkConversation = state.fork;
    }
    if (state.revert && client.revertToCascadeStep === state.revertWrapper) {
      client.revertToCascadeStep = state.revert;
    }
    if (state.battle && client.startBattleMode === state.battleWrapper) {
      client.startBattleMode = state.battle;
    }
    for (const [methodName, orig] of Object.entries(state.continuations)) {
      if (client[methodName] === state.continuationWrappers[methodName]) {
        client[methodName] = orig;
      }
    }
    for (const [authMethod, origAuth] of Object.entries(state.authOriginals)) {
      if (client[authMethod] === state.authWrappers[authMethod]) {
        client[authMethod] = origAuth;
      }
    }
    if (state.getConfig && client.getCascadeModelConfigData === state.getConfigWrapper) {
      client.getCascadeModelConfigData = state.getConfig;
    }
    if (state.getMendelFlags && client.getMendelFlags === state.getMendelFlagsWrapper) {
      client.getMendelFlags = state.getMendelFlags;
    }
    if (host.__agyNativeModelHooks === state) delete host.__agyNativeModelHooks;
  };
  host.__agyNativeModelHooks = state;
  return {installed: true, models: externalIds.size, activeEndpoint: state.activeEndpoint};
}
