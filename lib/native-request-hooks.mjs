// Self-contained because the exact same function runs inside the renderer.
// It never touches login, entitlements, balances or permissions, and only augments
// `orchestrator-model-roles` in memory while keeping all other flags identical.
export function installNativeRequestHooks(host, client, options) {
  const utf8 = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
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

  if (previous?.client === client && previous.version === 10) {
    previous.choices = choices;
    previous.ids = ids;
    previous.executorIds = executorIds;
    previous.plannerIds = plannerIds;
    previous.externalConfigs = externalConfigs;
    previous.url = options.managerUrl;
    previous.token = options.managerToken;
    previous.nativeUrl = options.nativeUrl;
    if (options.officialUrl !== undefined) previous.officialUrl = options.officialUrl || null;
    if (options.parked && previous.officialUrl) previous.activeEndpoint = previous.officialUrl;
    else if (options.parked === false && options.nativeUrl) previous.activeEndpoint = options.nativeUrl;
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
  previous?.dispose?.();

  const state = {
    version: 10,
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
        ? client.getCascadeModelConfigData.__raw || client.getCascadeModelConfigData
        : null,
    getMendelFlags:
      typeof client.getMendelFlags === 'function'
        ? client.getMendelFlags.__raw || client.getMendelFlags
        : null,
    externalSessions: preservedSessions,
    externalSessionHashes: preservedHashes,
    officialSessions: preservedOfficial,
  };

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

  function resolveGlobalOrchestratorPrefs() {
    try {
      const pState = state.prefsProvider?.getState?.();
      if (!pState) return null;
      const readPref = key => {
        if (typeof pState.getPrefValue === 'function') return pState.getPrefValue(key);
        return pState.userConfig?.userSettings?.[key];
      };
      const execEnum = readPref('orchestratorExecutorModel');
      const planEnum = readPref('orchestratorModel');
      const execKnown = execEnum ? state.choices.get(execEnum) : null;
      const planKnown = planEnum ? state.choices.get(planEnum) : null;
      const planChoice = planKnown?.external ? {...planKnown, modelEnum: planEnum} : null;
      const execChoice = execKnown?.external ? {...execKnown, modelEnum: execEnum} : null;
      if (planChoice || execChoice) return {planChoice, execChoice};
    } catch {}
    return null;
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
    state.officialSessions.add(cid);
  }
  function isTrackedExternal(cid) {
    if (typeof cid !== 'string' || !cid) return false;
    return state.externalSessions.has(cid) || state.externalSessionHashes.has(hashCascadeId(cid));
  }

  function resolveExternalCascade(cascadeId, reduxState = state.store?.getState?.()) {
    if (typeof cascadeId !== 'string' || !cascadeId) return {external: false};
    const summaries = reduxState?.trajectorySummaries?.summaries || {};
    const byConv = reduxState?.modelSelection?.byConversation || {};
    const visited = new Set();
    let curr = cascadeId;
    let depth = 0;
    while (curr && !visited.has(curr) && depth < 8) {
      visited.add(curr);
      const isSelf = depth === 0;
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
      const convSel = byConv[curr];
      if (convSel && !convSel.seededWhileUnhydrated && convSel.model !== undefined && convSel.model !== null && convSel.model !== 0) {
        const known = state.choices.get(convSel.model);
        if (known?.external) {
          return {external: true, sourceId: curr, model: {...known, modelEnum: convSel.model}, needsPin: true};
        }
        if (known && isOrchestratorModelId(known.id)) {
          const globalOrch = resolveGlobalOrchestratorPrefs();
          if (globalOrch) {
            return {
              external: true,
              sourceId: curr,
              model: globalOrch.planChoice || {...known, modelEnum: convSel.model},
              execModel: globalOrch.execChoice || null,
              needsPin: true,
            };
          }
        }
        if (known && !known.external) {
          return {external: false};
        }
      }
      const sum = summaries[curr];
      if (!sum) break;
      const meta = sum.trajectoryMetadata;
      const toolParent = meta?.sourceMetadata?.payload?.case === 'tool' ? meta?.sourceMetadata?.payload?.value?.conversationId : '';
      const nextParent =
        (meta?.parentConversationId && meta.parentConversationId !== curr ? meta.parentConversationId : '') ||
        (toolParent && toolParent !== curr ? toolParent : '') ||
        (meta?.rootConversationId && meta.rootConversationId !== curr ? meta.rootConversationId : '') ||
        (sum.forkParentConversationId && sum.forkParentConversationId !== curr ? sum.forkParentConversationId : '');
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

  function hasRunningExternalCascade(excludeCascadeId) {
    if (Date.now() - state.lastExternalSendAt < 4000) {
      const trackedHashes = new Set(state.externalSessionHashes);
      for (const cid of state.externalSessions) trackedHashes.add(hashCascadeId(cid));
      if (!excludeCascadeId || trackedHashes.size > 1 || !trackedHashes.has(hashCascadeId(excludeCascadeId))) {
        return true;
      }
    }
    const redux = state.store?.getState?.();
    if (!redux) return false;
    const summaries = redux.trajectorySummaries?.summaries || {};
    const starting = redux.conversation?.startingConversations || {};
    for (const cid of Object.keys(starting)) {
      if (cid === excludeCascadeId || !starting[cid]) continue;
      if (resolveExternalCascade(cid, redux).external) return true;
    }
    for (const [cid, sum] of Object.entries(summaries)) {
      if (cid === excludeCascadeId) continue;
      if (!isSummaryActiveOrWaiting(sum)) continue;
      if (resolveExternalCascade(cid, redux).external) return true;
    }
    return false;
  }

  let routeChain=Promise.resolve();
  state.withTransport=fn=>{const run=routeChain.then(fn,fn);routeChain=run.catch(()=>{});return run;};
  const routed=fn=>function(...args){return state.withTransport(async()=>{
    const payload=args[0],planner=payload?.cascadeConfig?.plannerConfig||payload?.overrideConfig?.plannerConfig;
    const selected=choice(extractEnum(payload?.requestedModel??planner?.planModel??planner?.requestedModel),planner?.modelName);
    const execSelected=resolveExecutionChoice(planner);
    const cid=payload?.cascadeId||payload?.conversationId;
    const inherited=!selected&&!execSelected&&(resolveExternalCascade(cid).external||resolveExternalCascade(payload?.baseTrajectoryIdentifier?.identifier?.value).external);
    const battleExternal=Array.isArray(payload?.models)&&payload.models.some(m=>choice(extractEnum(m))?.external);
    const externalIntent=selected?.external||execSelected?.external||inherited||battleExternal;
    const needsLease=state.officialUrl||state.activeEndpoint===state.nativeUrl||externalIntent;
    if(!needsLease)return fn.apply(this,args);
    let lease;
    try{
      const r=await managerFetch('/api/native-transport-begin',{method:'POST',headers:{'Content-Type':'application/json','X-Bridge-Token':state.token},body:'{}',signal:AbortSignal.timeout(3000)});
      if(!r.ok){if(r.status===409)throw new Error('模型目录正在刷新，请稍后发送');throw new Error('本地模型服务不可用');}
      const d=await r.json();lease=d.lease;if([state.nativeUrl,state.officialUrl].includes(d.activeEndpoint))state.activeEndpoint=d.activeEndpoint;
    }catch(error){if(!state.daemonLost)throw error;if(!externalIntent)await restoreAfterDaemonLoss();}
    const heartbeat=lease&&typeof host.setInterval==='function'?host.setInterval(()=>{void managerFetch('/api/native-transport-renew',{method:'POST',headers:{'Content-Type':'application/json','X-Bridge-Token':state.token},body:JSON.stringify({lease}),signal:AbortSignal.timeout(1500)}).catch(()=>{});},5000):null;
    try{return await fn.apply(this,args);}
    finally{if(heartbeat!==null)host.clearInterval?.(heartbeat);if(lease)await managerFetch('/api/native-transport-end',{method:'POST',headers:{'Content-Type':'application/json','X-Bridge-Token':state.token},body:JSON.stringify({lease,activeEndpoint:state.activeEndpoint}),signal:AbortSignal.timeout(1500)}).catch(()=>{});}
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
      for(const [cid,summary] of Object.entries(redux?.trajectorySummaries?.summaries||{}))if(isSummaryActiveOrWaiting(summary)&&resolveExternalCascade(cid,redux).external)ids.add(cid);
      if(!ids.size)throw new Error('本地服务失联，无法确认活动第三方会话，端点暂未切回');
      for(const cid of ids)await client.cancelCascadeInvocation({cascadeId:cid});
      state.lastExternalSendAt=0;
      if(hasRunningExternalCascade(null))throw new Error('已请求取消第三方会话，等待宿主确认停止后恢复官方连接');
    }
    publishPeer();
    if(!await otherRenderersIdle())throw new Error('本地服务失联，其他窗口仍有第三方任务，等待取消确认后恢复');
    await client.setCloudCodeURL({url:state.officialUrl});state.activeEndpoint=state.officialUrl;state.daemonLost=true;
    return true;
  };
  function serializeSwitch(fn) {
    const run = switchChain.then(fn, fn);
    switchChain = run.catch(() => {});
    return run;
  }
  function activateNative() {
    return serializeSwitch(async () => {
      if (!state.nativeUrl) throw new Error('第三方本地通道未配置，消息未发送');
      const health=await managerFetch('/health',{headers:{'X-Bridge-Token':state.token},signal:AbortSignal.timeout(1000)});
      if(!health.ok)throw new Error('本地模型服务不可用，第三方消息未发送');
      if(state.activeEndpoint===state.nativeUrl)return false;
      await client.setCloudCodeURL({url: state.nativeUrl});
      state.activeEndpoint = state.nativeUrl;
      if (state.getConfig) {
        try {
          await state.getConfig.call(client, {});
        } catch (err) {
          if (state.officialUrl) {
            await client.setCloudCodeURL({url: state.officialUrl}).catch(() => {});
            state.activeEndpoint = state.officialUrl;
          } else {
            state.activeEndpoint = null;
          }
          throw err;
        }
      }
      return true;
    });
  }
  function rollbackEndpoint(prevEndpoint) {
    return serializeSwitch(async () => {
      if (
        prevEndpoint &&
        prevEndpoint === state.officialUrl &&
        state.activeEndpoint !== state.officialUrl &&
        !hasRunningExternalCascade(null)
      ) {
        await client.setCloudCodeURL({url: state.officialUrl}).catch(() => {});
        state.activeEndpoint = state.officialUrl;
      } else if (!prevEndpoint) {
        state.activeEndpoint = null;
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
      await client.setCloudCodeURL({url: state.officialUrl});
      state.activeEndpoint = state.officialUrl;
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
    state.getMendelFlagsWrapper.__raw = state.getMendelFlags;
    client.getMendelFlags = state.getMendelFlagsWrapper;
  }

  async function activateForExistingExternal(cid, ext) {
    const prevEndpoint = state.activeEndpoint;
    const prevLastSend = state.lastExternalSendAt;
    state.lastExternalSendAt = Date.now();
    try {
      await activateNative();
      if (cid && ext.needsPin) {
        if (ext.model || ext.execModel) await pin(cid, ext.model || null, ext.execModel || null);
        else if (ext.sourceId) await pinInherited(cid, ext.sourceId);
      }
    } catch (err) {
      state.lastExternalSendAt = prevLastSend;
      await rollbackEndpoint(prevEndpoint);
      throw err;
    }
    if (cid) markExternal(cid);
    state.lastExternalSendAt = Date.now();
  }

  state.startWrapper = async function (payload, ...args) {
    const planner = payload?.cascadeConfig?.plannerConfig;
    const rawRequested = payload?.requestedModel ?? planner?.planModel ?? planner?.requestedModel;
    const startEnum = extractEnum(rawRequested);
    const selected = choice(startEnum, planner?.modelName);
    const execSelected = resolveExecutionChoice(planner);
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
      state.lastExternalSendAt = Date.now();
      try {
        await activateNative();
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
        await rollbackEndpoint(prevEndpoint);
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

    const result = await state.start.call(this, payload, ...args);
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
    const modelEnum = planner?.planModel || planner?.requestedModel?.choice?.value;
    const selected = choice(modelEnum, planner?.modelName);
    const execSelected = resolveExecutionChoice(planner);
    const usesExternal = Boolean(selected?.external || execSelected?.external);
    const prevEndpoint = state.activeEndpoint;
    const prevLastSend = state.lastExternalSendAt;

    if (usesExternal) {
      state.lastExternalSendAt = Date.now();
      try {
        await activateNative();
        await pin(payload.cascadeId, selected, execSelected);
      } catch (err) {
        state.lastExternalSendAt = prevLastSend;
        await rollbackEndpoint(prevEndpoint);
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
        await activateForExistingExternal(payload.cascadeId, ext);
      } else {
        await parkOfficialIfSafe(payload.cascadeId);
      }
    }
    return state.send.call(this, payload, ...args);
  };

  if (state.interact) {
    state.interactWrapper = async function (payload, ...args) {
      const cid = payload?.cascadeId || payload?.conversationId;
      const ext = cid ? resolveExternalCascade(cid) : {external: false};
      if (ext.external) {
        await activateForExistingExternal(cid, ext);
      } else if (cid) {
        await parkOfficialIfSafe(cid);
      }
      return state.interact.call(this, payload, ...args);
    };
    client.handleCascadeUserInteraction = state.interactWrapper;
  }

  if (state.fork) {
    state.forkWrapper = async function (payload, ...args) {
      const sourceCid = payload?.sourceCascadeId || payload?.cascadeId || payload?.conversationId;
      const ext = sourceCid ? resolveExternalCascade(sourceCid) : {external: false};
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
      if (!payload?.conversationOnly && cid) {
        const planner = payload?.overrideConfig?.plannerConfig;
        const modelEnum = planner?.planModel || planner?.requestedModel?.choice?.value;
        const selected = choice(modelEnum, planner?.modelName);
        const execSelected = resolveExecutionChoice(planner);
        const usesExternal = Boolean(selected?.external || execSelected?.external);
        if (usesExternal) {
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
          if (ext.external) await activateForExistingExternal(cid, ext);
          else await parkOfficialIfSafe(cid);
        }
      }
      return state.revert.call(this, payload, ...args);
    };
    client.revertToCascadeStep = state.revertWrapper;
  }

  if (state.battle) {
    state.battleWrapper = async function (payload, ...args) {
      const rawModels = Array.isArray(payload?.models) ? payload.models : [];
      const chosen = rawModels.map(m => choice(extractEnum(m), undefined));
      if (chosen.some(c => c?.external)) {
        state.lastExternalSendAt = Date.now();
        await activateNative();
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
      return state.battle.call(this, payload, ...args);
    };
    client.startBattleMode = state.battleWrapper;
  }

  for (const methodName of [
    'sendAllQueuedMessages',
    'sendStepsToBackground',
    'skipBrowserSubagent',
    'browserValidateCascadeOrCancelOverlay',
  ]) {
    if (typeof client[methodName] !== 'function') continue;
    const orig = client[methodName];
    state.continuations[methodName] = orig;
    const wrapper = async function (payload, ...args) {
      const cid = payload?.cascadeId || payload?.conversationId;
      const ext = cid ? resolveExternalCascade(cid) : {external: false};
      if (ext.external) {
        await activateForExistingExternal(cid, ext);
      } else if (cid) {
        await parkOfficialIfSafe(cid);
      }
      return orig.call(this, payload, ...args);
    };
    state.continuationWrappers[methodName] = wrapper;
    client[methodName] = wrapper;
  }

  state.startWrapper=routed(state.startWrapper);state.sendWrapper=routed(state.sendWrapper);
  for(const [method,key] of [['handleCascadeUserInteraction','interactWrapper'],['revertToCascadeStep','revertWrapper'],['startBattleMode','battleWrapper']]){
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
  state.activateIfRunning = () => state.withTransport(()=>hasRunningExternalCascade(null) ? activateNative() : Promise.resolve(false));
  state.hashCascadeId = hashCascadeId;
  state.resolveExternalCascade = resolveExternalCascade;
  client.startCascade = state.startWrapper;
  client.sendUserCascadeMessage = state.sendWrapper;
  state.dispose = () => {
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
