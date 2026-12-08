// These helpers are embedded verbatim into the renderer. Discovery reads native
// providers/bindings and inspects source; it never dispatches probe actions. Only
// validated binding names are cached in bridge-owned renderer state for inspection.
export function isUserStatusSlice(value) {
  try {
    if (!value || typeof value !== 'object') return false;
    const own = Object.getOwnPropertyDescriptors(value);
    const action = own.actions?.value?.setUserStatus;
    return own.name?.value === 'userStatus' && typeof own.reducer?.value === 'function' &&
      typeof action === 'function' && action.type === 'userStatus/setUserStatus';
  } catch { return false; }
}

// Follow the model loader -> cache accessor -> WeakMap relation without calling
// discovered functions. Entry shape alone cannot identify an initially empty map.
export function resolveModelCache(bindings, service, WeakMapType) {
  const functions = new Map();
  for (const [name, value] of bindings) {
    if (typeof value !== 'function') continue;
    const source = Function.prototype.toString.call(value);
    if (source.length < 8000) functions.set(name, source);
  }
  const matches = new Map();
  for (const [loaderName, source] of functions) {
    if (!/\.getAvailableModels\s*\(/.test(source) ||
        !['fetchedAtMs', 'inFlight', 'result', 'response'].every(key => source.includes('.' + key))) continue;
    const candidates = [], seenAccessors = new Set();
    for (const call of source.matchAll(/([A-Za-z_$][\w$]*)\s*\(\s*[A-Za-z_$][\w$]*\s*\)/g)) {
      const accessor = functions.get(call[1]);
      if (accessor && call[1] !== loaderName && !seenAccessors.has(call[1])) {
        seenAccessors.add(call[1]);
        candidates.push([call[1], accessor]);
      }
    }
    // A bundler may inline the cache accessor into the model loader itself.
    candidates.push([loaderName, source]);
    for (const [accessorName, accessor] of candidates) {
      const sets = new Set([...accessor.matchAll(/([A-Za-z_$][\w$]*)\.set\s*\(/g)].map(m => m[1]));
      for (const get of accessor.matchAll(/([A-Za-z_$][\w$]*)\.get\s*\(/g)) {
        if (!sets.has(get[1])) continue;
        const map = bindings.get(get[1]);
        if (!(map instanceof WeakMapType)) continue;
        const entry = WeakMapType.prototype.get.call(map, service);
        if (entry !== undefined) {
          if (!entry || typeof entry !== 'object') continue;
          const keys = Object.keys(entry);
          if (keys.some(key => key !== 'result' && key !== 'inFlight')) continue;
          if (entry.result && (!Number.isFinite(entry.result.fetchedAtMs) || !entry.result.response?.models)) continue;
        }
        matches.set(map, {cache: map, name: get[1], loader: loaderName, accessor: accessorName});
      }
    }
  }
  if (matches.size > 1) throw new Error('原生模型缓存存在歧义，未修改端点');
  return matches.size === 1 ? [...matches.values()][0] : null;
}

export function resolveRendererCapabilities(host, bindingNames, {isSlice, findCache, mode = 'attach'}) {
  const providers = [], seen = new Set();
  const anchors = [...host.document.querySelectorAll(
    '[data-testid="model-selector-trigger"], a[href="/customizations"], [contenteditable="true"], #root > *'
  )].slice(0, 20);
  for (const anchor of anchors) {
    const key = Object.keys(anchor).find(k => k.startsWith('__reactFiber$'));
    let fiber = key ? anchor[key] : null;
    for (let depth = 0; fiber && depth < 200; depth++, fiber = fiber.return) {
      const value = fiber.tag === 10 ? fiber.memoizedProps?.value : null;
      if (value && !seen.has(value)) {seen.add(value); providers.push(value);}
    }
  }
  const cores = [...new Set(providers.map(v => v?.core).filter(core => core?.authService?._lsClient))];
  if (cores.length !== 1) throw new Error(cores.length ? '原生服务对象存在歧义，未修改端点' : '原生服务尚未就绪');
  const core = cores[0], client = core.authService._lsClient;
  if (typeof client.setCloudCodeURL !== 'function') throw new Error('原生 RPC 缺少 setCloudCodeURL，未修改端点');
  const stores = [...new Set(providers.map(v => v?.store).filter(store =>
    typeof store?.getState === 'function' && typeof store?.dispatch === 'function' && typeof store?.subscribe === 'function'))];
  // Restoring transport must not depend on a signed-in Redux slice or enumeration.
  if (mode !== 'transport' && stores.length !== 1) throw new Error('未定位到唯一的原生 Redux store');
  const store = stores.length === 1 ? stores[0] : null;
  if (mode === 'transport') return {core,client,store,reducer:null,cache:null};
  if (typeof core.cloudCodeService?.getAvailableModels !== 'function' ||
      typeof client.getCascadeModelConfigData !== 'function') throw new Error('原生模型读取 RPC 契约已改变');
  const prefsProvider = providers.find(v => typeof v?.getState === 'function' &&
    typeof v.getState()?.setPrefValue === 'function') || null;
  const supplied=Array.isArray(bindingNames)?null:bindingNames;
  const lexical = new Set(supplied?.names || bindingNames || []);
  const scan = names => {
    const bindings = new Map();
    for (const name of new Set(names)) {
      if(supplied?.values?.has(name)){bindings.set(name,supplied.values.get(name));continue;}
      if (typeof name !== 'string' || !/^[A-Za-z_$][\w$]*$/.test(name)) continue;
      try {
        const descriptor = Object.getOwnPropertyDescriptor(host, name);
        if (!lexical.has(name) && (!descriptor || !Object.hasOwn(descriptor, 'value'))) continue;
        bindings.set(name, lexical.has(name) ? (0, host.eval)(name) : descriptor.value);
      } catch { /* Ignore inaccessible, uninitialized and unrelated bindings. */ }
    }
    const slices = new Map(), mendels = new Map();
    for (const [name, value] of bindings) {
      if (!value || typeof value !== 'object') continue;
      try {
        if (isSlice(value)) slices.set(value, name);
        const provider = Object.getOwnPropertyDescriptor(value, 'stateProvider')?.value;
        if (typeof provider?.getState === 'function' && typeof provider?.setState === 'function' &&
            typeof provider?.onDidChange === 'function') {
          const state = provider.getState();
          const entry = state && Object.getOwnPropertyDescriptor(state, 'orchestrator-model-roles')?.value;
          if (entry?.keyString === 'orchestrator-model-roles' && entry.payload?.case === 'string') mendels.set(value, name);
        }
      } catch { /* An unrelated global is not a candidate. */ }
    }
    return {slices,mendels,cacheMatch:findCache(bindings, core.cloudCodeService, host.WeakMap)};
  };
  const oldHints = Object.getOwnPropertyDescriptor(host, '__agyNativeRendererHints')?.value;
  let found, discovery = 'full';
  if (mode === 'inspect' && oldHints?.resolver === 'semantic-runtime-v1') {
    try {
      const cached = scan([oldHints.userStatusSlice,oldHints.orchestratorProvider,oldHints.modelCache,oldHints.modelLoader,oldHints.modelCacheAccessor]);
      if (cached.slices.size === 1 && cached.cacheMatch &&
          (!oldHints.orchestratorProvider || cached.mendels.size === 1)) {
        found = cached; discovery = 'validated-hints';
      }
    } catch { /* A stale hint triggers full discovery. */ }
  }
  if (!found) found = scan([...lexical,...Object.getOwnPropertyNames(host)]);
  const {slices,mendels,cacheMatch} = found;
  const attachError =
    slices.size !== 1 ? (slices.size ? '原生 userStatus slice 存在歧义，未修改账号状态' : '未定位到语义匹配的 userStatus slice，未修改账号状态') :
    mendels.size > 1 ? '原生 Orchestrator provider 存在歧义，未修改角色配置' :
    !cacheMatch ? '未定位到原生模型缓存调用关系，未修改端点' : null;
  if (mode === 'attach' && attachError) throw new Error(attachError);
  const diagnostics = {appVersion: host.__APP_CONFIG__?.appVersion || '', resolver: 'semantic-runtime-v1',discovery,attachError,
    userStatusSlice: slices.size === 1 ? [...slices.values()][0] : null,
    orchestratorProvider: mendels.size === 1 ? [...mendels.values()][0] : null,
    modelCache: cacheMatch?.name || null, modelLoader: cacheMatch?.loader || null,
    modelCacheAccessor:cacheMatch?.accessor || null,lexicalBindings:lexical.size,bindingSource:supplied?.source||'global'};
  if (slices.size === 1 && mendels.size <= 1 && cacheMatch) host.__agyNativeRendererHints = diagnostics;
  return {core,client,store,prefsProvider,reducer:slices.size === 1 ? [...slices.keys()][0] : null,
    mendelProvider:mendels.size === 1 ? [...mendels.keys()][0] : null,cache:cacheMatch?.cache || null,diagnostics};
}
