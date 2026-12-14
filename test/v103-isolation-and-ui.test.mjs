import test from 'node:test';
import {testTransport} from './helpers/transport.mjs';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {createServer, request} from 'node:http';
import {readFileSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const tempRoot = mkdtempSync(join(tmpdir(), 'agy-v104-unit-'));
process.env.AGY_MODEL_BRIDGE_TEST_ROOT = tempRoot;

const {
  mergeNativeModelState,
  accountStateFingerprint,
  appendExternalModelsToConfigData,
  installNativeModelKeeper,
} = await import('../lib/native-model-state.mjs');
const {refreshNativeModelEndpoint} = await import('../lib/native-model-refresh.mjs');
const {installNativeRequestHooks, HOOK_VERSION} = await import('../lib/native-request-hooks.mjs');
const {startNativeProxy, OFFICIAL_ORIGINS} = await import('../lib/native-proxy.mjs');
const {NativeSessions, sessionHash} = await import('../lib/native-sessions.mjs');
const {injectCatalogue, idFor} = await import('../lib/native-protocol.mjs');
const {atomicJson} = await import('../lib/store.mjs');
const {sidebarScript} = await import('../lib/sidebar.mjs');
const {pluginDir, BRIDGE_VERSION, compareVersions, desiredBridgeVersion} = await import('../lib/runtime.mjs');

const listen = s => new Promise(r => s.listen(0, '127.0.0.1', r));
const close = s =>
  new Promise(r => {
    s.closeAllConnections();
    s.close(r);
  });

test.after(() => rmSync(tempRoot, {recursive: true, force: true}));

test('refreshNativeModelEndpoint with parkOfficialEndpoint immediately restores official URL and ignores wrapped getConfig', async () => {
  const official = 'https://daily-cloudcode-pa.googleapis.com';
  const local = 'http://127.0.0.1:19999/native/test';
  const calls = [];
  const cache = new Map();
  const ccs = {
    getAvailableModels: async () => {
      cache.set(ccs, {cached: true});
      return {models: {official: {}, 'agy-native-1': {}}};
    },
  };
  cache.set(ccs, {stale: true});

  const rawGetConfig = async () => ({
    clientModelConfigs: [{modelId: 'official'}, {modelId: 'agy-native-1', label: 'gpt-5.4-mini'}],
    clientModelSorts: [],
    groupedModels: {},
  });
  const wrappedGetConfig = async () => ({
    clientModelConfigs: [
      {modelId: 'official'},
      {modelId: 'agy-native-1', label: 'gpt-5.4-mini'},
      {modelId: 'agy-native-stale-removed', label: 'removed'},
    ],
  });
  wrappedGetConfig.__raw = rawGetConfig;

  const userTier = {id: 'standard-tier', upgradeSubscriptionUri: 'https://official.example/upgrade'};
  let state = {
    userStatus: {
      email: 'user@example.com',
      userTier,
      planStatus: {credits: 500n},
      cascadeModelConfigData: {clientModelConfigs: [{modelId: 'official'}]},
    },
  };
  const store = {
    getState: () => state,
    dispatch: action => {
      state = {userStatus: action.payload};
    },
  };

  const res = await refreshNativeModelEndpoint({
    client: {
      setCloudCodeURL: async ({url}) => calls.push(url),
      getCascadeModelConfigData: wrappedGetConfig,
    },
    core: {cloudCodeService: ccs},
    store,
    reducer: {actions: {setUserStatus: payload => ({payload})}},
    cache,
    endpoint: local,
    restoreEndpoint: official,
    parkOfficialEndpoint: true,
    merge: mergeNativeModelState,
    fingerprint: accountStateFingerprint,
    externalIds: ['agy-native-1'],
  });

  assert.equal(res.parkedOfficial, true);
  assert.deepEqual(calls, [local, official]);
  assert.deepEqual(cache.get(ccs), {cached: true});
  assert.equal(res.importedConfigs.length, 1);
  assert.equal(res.importedConfigs[0].modelId, 'agy-native-1');
  assert.deepEqual(
    store.getState().userStatus.cascadeModelConfigData.clientModelConfigs.map(m => m.modelId),
    ['official', 'agy-native-1'],
  );
  assert.equal(store.getState().userStatus.userTier, userTier);
});

test('appendExternalModelsToConfigData and installNativeModelKeeper preserve prototypes, upsert edited capabilities, and reject signed-out or mutated states', () => {
  class ProtoConfig {}
  class ProtoSort {}
  class ProtoGroup {}

  const makeOfficialConfig = () => {
    const grp = Object.assign(new ProtoGroup(), {modelLabels: ['Claude Opus 4.6']});
    const sort = Object.assign(new ProtoSort(), {name: 'Recommended', groups: [grp]});
    return Object.assign(new ProtoConfig(), {
      clientModelConfigs: [{modelId: 'official-opus', label: 'Claude Opus 4.6'}],
      clientModelSorts: [sort],
      defaultOverrideModelConfig: {modelId: 'official-opus'},
    });
  };
  const extV1 = [{modelId: 'agy-native-ext', label: 'gpt-5.4-mini', supportsImages: false, modelOrAlias: {choice: {value: 2201}}}];
  const extV2 = [{modelId: 'agy-native-ext', label: 'gpt-5.4-mini', supportsImages: true, modelOrAlias: {choice: {value: 2201}}}];

  const mergedCfg = appendExternalModelsToConfigData(makeOfficialConfig(), extV1);
  assert.equal(mergedCfg instanceof ProtoConfig, true);
  assert.equal(mergedCfg.clientModelSorts[0] instanceof ProtoSort, true);
  assert.equal(mergedCfg.clientModelSorts[0].groups[0] instanceof ProtoGroup, true);
  assert.deepEqual(mergedCfg.clientModelConfigs.map(m => m.modelId), ['official-opus', 'agy-native-ext']);
  assert.equal(mergedCfg.clientModelConfigs[1].supportsImages, false);
  // Idempotent on second pass (including shallow-cloned entry with identical fields):
  assert.equal(appendExternalModelsToConfigData(mergedCfg, [{...extV1[0]}]), mergedCfg);

  // Upserts edited capabilities (supportsImages: false -> true) in-place:
  const upgradedCfg = appendExternalModelsToConfigData(mergedCfg, extV2);
  assert.notEqual(upgradedCfg, mergedCfg);
  assert.equal(upgradedCfg.clientModelConfigs[1].supportsImages, true);
  assert.equal(appendExternalModelsToConfigData(upgradedCfg, extV2), upgradedCfg);

  // Install keeper on mock Redux store:
  const listeners = new Set();
  const tier1 = {id: 'standard-tier'};
  let dispatches = 0;
  let corruptAccount = false;
  let state = {
    userStatus: {
      email: 'u@example.com',
      userTier: tier1,
      planStatus: {credits: 100n},
      cascadeModelConfigData: upgradedCfg,
    },
  };
  const store = {
    getState: () => state,
    subscribe: fn => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    dispatch: action => {
      dispatches++;
      if (corruptAccount && !action.isRollback) {
        state = {userStatus: {...action.payload, userTier: {id: 'tampered'}}};
      } else {
        state = {userStatus: action.payload};
      }
      for (const fn of [...listeners]) fn();
    },
  };
  const reducer = {
    actions: {
      setUserStatus: payload => ({payload, isRollback: payload.cascadeModelConfigData?.clientModelConfigs?.length === 1}),
    },
  };
  const host = {};
  const installed = installNativeModelKeeper(host, store, reducer, {
    externalConfigs: extV2,
    merge: mergeNativeModelState,
    append: appendExternalModelsToConfigData,
    fingerprint: accountStateFingerprint,
  });
  assert.equal(installed.installed, true);

  // 1. Positive: Antigravity periodic getUserStatus dispatches fresh official userStatus (credits updated to 250n, external model wiped):
  const tier2 = {id: 'standard-tier', name: 'Standard Plan'};
  const freshOfficial = {
    email: 'u@example.com',
    userTier: tier2,
    planStatus: {credits: 250n},
    cascadeModelConfigData: makeOfficialConfig(),
  };
  dispatches = 0;
  store.dispatch({payload: freshOfficial, isRollback: true});
  assert.equal(dispatches, 2);
  assert.equal(store.getState().userStatus.userTier, tier2);
  assert.equal(store.getState().userStatus.planStatus.credits, 250n);
  assert.deepEqual(
    store.getState().userStatus.cascadeModelConfigData.clientModelConfigs.map(m => m.modelId),
    ['official-opus', 'agy-native-ext'],
  );

  // 2. Negative control: signed-out state (!email && !userTier) or empty models is never injected:
  const signedOut = {email: '', userTier: null, cascadeModelConfigData: {clientModelConfigs: []}};
  dispatches = 0;
  store.dispatch({payload: signedOut, isRollback: true});
  assert.equal(dispatches, 1);
  assert.equal(store.getState().userStatus, signedOut);

  // 3. Negative control: if reducer corrupts account fields during keeper merge, keeper immediately rolls back to fresh official state:
  corruptAccount = true;
  const freshOfficial2 = {
    email: 'u@example.com',
    userTier: tier2,
    cascadeModelConfigData: makeOfficialConfig(),
  };
  store.dispatch({payload: freshOfficial2, isRollback: true});
  assert.equal(store.getState().userStatus, freshOfficial2);
  corruptAccount = false;

  host.__agyNativeModelKeeper.dispose();
  assert.equal(host.__agyNativeModelKeeper, undefined);
  assert.equal(listeners.size, 0);
});

test('installNativeRequestHooks v6 handles Coordinator/side-question inherited turns, serializes switches, and prevents TOCTOU or fail-open parking', async () => {
  const officialUrl = 'https://daily-cloudcode-pa.googleapis.com';
  const nativeUrl = 'http://127.0.0.1:29999/native/mock';
  const extId = 'agy-native-sol';
  const extCid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const sideCid = '12121212-3434-5656-7878-909090909090';
  const offCid = 'ffffffff-1111-2222-3333-444444444444';

  const events = [];
  let canParkDaemon = true;
  let canParkStatus = 200;
  let canParkGate = null;
  let failPin = false;
  let reduxState = {
    trajectorySummaries: {summaries: {}},
    conversation: {startingConversations: {}},
  };

  const client = {
    setCloudCodeURL: async ({url}) => {
      events.push(`url:${url}`);
      await new Promise(r => setTimeout(r, 10));
    },
    getCascadeModelConfigData: async () => {
      events.push('rawGetConfig');
      return {clientModelConfigs: [{modelId: 'official', modelOrAlias: {choice: {value: 1400}}}, {modelId: extId, modelOrAlias: {choice: {value: 2201}}}]};
    },
    startCascade: async payload => {
      events.push(`start:${payload.cascadeId || 'new'}`);
      return {cascadeId: payload.cascadeId || extCid};
    },
    sendUserCascadeMessage: async payload => {
      events.push(`send:${payload.cascadeId}`);
      return {ok: true};
    },
  };

  const transport = testTransport(nativeUrl, officialUrl);
  const host = {
    fetch: async (url, req) => {
      if(url.endsWith('/health'))return new Response('{}');
      if(url.includes('/api/native-transport-'))return transport(url,req);
      if (url.endsWith('/api/native-can-park')) {
        events.push('checkCanPark');
        if (canParkGate) await canParkGate;
        if (canParkStatus >= 500) return new Response('error', {status: canParkStatus});
        return new Response(JSON.stringify({canPark: canParkDaemon}), {status: canParkStatus});
      }
      const b = JSON.parse(req.body);
      events.push(`pin:${b.cascadeId}:${b.modelId || 'inherit:' + b.baseCascadeId}`);
      if (failPin) throw new Error('pin failed');
      const isExt = b.modelId === extId || b.baseCascadeId === extCid;
      return new Response(JSON.stringify({external: isExt, modelId: isExt ? extId : null}), {status: 200});
    },
  };

  installNativeRequestHooks(host, client, {
    config: {
      clientModelConfigs: [
        {modelId: 'official', label: 'Official', modelOrAlias: {choice: {value: 1400}}},
        {modelId: extId, label: 'gpt-5.4-mini', modelOrAlias: {choice: {value: 2201}}},
      ],
    },
    externalIds: [extId],
    managerUrl: 'http://127.0.0.1:18888',
    managerToken: 'tok',
    nativeUrl,
    officialUrl,
    parked: true,
    append: appendExternalModelsToConfigData,
    store: {getState: () => reduxState},
  });

  assert.equal(host.__agyNativeModelHooks.version, HOOK_VERSION);
  assert.equal(host.__agyNativeModelHooks.activeEndpoint, officialUrl);

  // 1. Official turn (and official Coordinator turn omitting planModel) makes ZERO setCloudCodeURL calls:
  await client.startCascade({cascadeId: offCid, requestedModel: 1400});
  await client.sendUserCascadeMessage({cascadeId: offCid, cascadeConfig: {plannerConfig: {planModel: 1400}}});
  await client.sendUserCascadeMessage({cascadeId: offCid, items: []});
  assert.deepEqual(events, [`start:${offCid}`, `send:${offCid}`, `send:${offCid}`]);

  // 2. Concurrent external startCascade calls serialize activation and call setCloudCodeURL(nativeUrl) ONLY ONCE:
  events.length = 0;
  const extCid2 = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';
  await Promise.all([
    client.startCascade({cascadeId: extCid, requestedModel: 2201}),
    client.startCascade({cascadeId: extCid2, requestedModel: 2201}),
  ]);
  assert.equal(events.filter(e => e === `url:${nativeUrl}`).length, 1);
  assert.equal(host.__agyNativeModelHooks.activeEndpoint, nativeUrl);

  // 3. Park back to officialUrl once idle:
  host.__agyNativeModelHooks.lastExternalSendAt = Date.now() - 10000;
  assert.equal(await host.__agyNativeModelHooks.parkIfIdle(), true);
  assert.equal(host.__agyNativeModelHooks.activeEndpoint, officialUrl);

  // 4. Coordinator / inherited-model turn (omitting plannerConfig.planModel while parked!) re-activates nativeUrl:
  events.length = 0;
  await client.sendUserCascadeMessage({
    cascadeId: extCid,
    cascadeConfig: {plannerConfig: {toolConfig: {forceDisableToolCalling: true}}},
  });
  assert.deepEqual(events, [`url:${nativeUrl}`, 'rawGetConfig', `send:${extCid}`]);
  assert.equal(host.__agyNativeModelHooks.activeEndpoint, nativeUrl);

  // 5. Side-question child startCascade (inheriting via baseTrajectoryIdentifier while parked!) activates nativeUrl & pins child:
  host.__agyNativeModelHooks.lastExternalSendAt = Date.now() - 10000;
  await host.__agyNativeModelHooks.parkIfIdle();
  events.length = 0;
  await client.startCascade({
    cascadeId: sideCid,
    trajectoryType: 22,
    baseTrajectoryIdentifier: {identifier: {case: 'cascadeId', value: extCid}},
  });
  await client.sendUserCascadeMessage({cascadeId: sideCid, items: []});
  assert.deepEqual(events, [
    `url:${nativeUrl}`,
    'rawGetConfig',
    `pin:${sideCid}:inherit:${extCid}`,
    `start:${sideCid}`,
    `send:${sideCid}`,
  ]);

  // 6. A lost manager restores official transport when all external work is idle:
  host.__agyNativeModelHooks.lastExternalSendAt = Date.now() - 10000;
  canParkStatus = 502;
  events.length = 0;
  assert.equal(await host.__agyNativeModelHooks.parkIfIdle(), true);
  assert.deepEqual(events, ['checkCanPark',`url:${officialUrl}`]);
  assert.equal(host.__agyNativeModelHooks.activeEndpoint, officialUrl);
  canParkStatus = 200;
  await client.sendUserCascadeMessage({cascadeId:extCid,items:[]});
  host.__agyNativeModelHooks.lastExternalSendAt=Date.now()-10000;

  // 7. Negative control: TOCTOU race — external send arrives while parkIfIdle is awaiting /api/native-can-park:
  let releaseCanPark;
  canParkGate = new Promise(r => {
    releaseCanPark = r;
  });
  events.length = 0;
  const parkPromise = host.__agyNativeModelHooks.parkIfIdle();
  await new Promise(r => setTimeout(r, 10));
  const sendPromise = client.sendUserCascadeMessage({cascadeId: extCid, items: []});
  releaseCanPark();
  const [parkedDuringSend] = await Promise.all([parkPromise, sendPromise]);
  assert.equal(parkedDuringSend, true);
  assert.ok(events.indexOf(`url:${officialUrl}`)<events.indexOf(`url:${nativeUrl}`));
  assert.equal(host.__agyNativeModelHooks.activeEndpoint, nativeUrl);
  canParkGate = null;

  host.__agyNativeModelHooks.dispose();
  assert.equal(client.getCascadeModelConfigData.__raw, undefined);
});

test('NativeSessions inherits external pin via baseCascadeId and rejects official parent inheritance', () => {
  const model = {alias: 'p1/gpt-sol', providerId: 'p1', model: 'gpt-sol', maxInputTokens: 400000, maxOutputTokens: 128000};
  atomicJson(join(tempRoot, 'connections.json'), {
    providers: [{id: 'p1', baseUrl: 'https://provider.test/v1'}],
    selected: [model],
  });
  const cat = injectCatalogue(
    {models: {official: {displayName: 'Official', model: 'MODEL_PLACEHOLDER_M1200'}}, agentModelSorts: []},
    [model],
  );
  const s = new NativeSessions({persist: false});
  s.setCatalogue(cat, {externalIds: [idFor(model)]});

  const parentCid = '11111111-aaaa-bbbb-cccc-222222222222';
  const childCid = '33333333-dddd-eeee-ffff-444444444444';
  const unpinnedParent = '55555555-6666-7777-8888-999999999999';

  s.pin({cascadeId: parentCid, modelId: idFor(model)});
  const inherited = s.pin({cascadeId: childCid, baseCascadeId: parentCid});
  assert.deepEqual(inherited, {external: true, modelId: idFor(model)});
  assert.equal(
    s.resolve({model: 'official', requestType: 'checkpoint', request: {sessionId: sessionHash(childCid)}}),
    idFor(model),
  );

  const notInherited = s.pin({cascadeId: 'abababab-cdcd-efef-1212-343434343434', baseCascadeId: unpinnedParent});
  assert.deepEqual(notInherited, {external: false, modelId: null});
});

test('startNativeProxy supports /v1main endpoints, streams non-generate official requests without buffering, and tracks activeExternalStreams', async () => {
  assert.equal(OFFICIAL_ORIGINS.has('https://daily-cloudcode-pa.googleapis.com'), true);
  assert.equal(OFFICIAL_ORIGINS.has('https://cloudcode-pa.googleapis.com'), true);
  await assert.rejects(startNativeProxy({upstream: 'https://evil.example.com'}), /固定官方端点/);

  let firstChunkReceivedBeforeClientEnd = false;
  let clientEnded = false;
  let notifyFirstChunk;
  const firstChunkPromise = new Promise(r => {
    notifyFirstChunk = r;
  });

  const official = createServer((req, res) => {
    if (req.url === '/v1main:fetchLicenses') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      return res.end('{"licenses":["standard"]}');
    }
    if (req.url === '/v1internal:streamedUpload') {
      req.once('data', () => {
        firstChunkReceivedBeforeClientEnd = !clientEnded;
        notifyFirstChunk();
      });
      req.on('end', () => {
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end('{"streamed":true}');
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await listen(official);

  let releaseExternal;
  const externalGate = new Promise(r => {
    releaseExternal = r;
  });
  let observedActiveDuringGenerate = 0;

  let proxy;
  proxy = await startNativeProxy({
    upstream: `http://127.0.0.1:${official.address().port}`,
    generate: async (_env, res) => {
      observedActiveDuringGenerate = proxy.activeExternalStreams();
      await externalGate;
      res.writeHead(200, {'Content-Type': 'text/event-stream'});
      res.end('data: [DONE]\n\n');
    },
  });

  try {
    const v1mainRes = await fetch(proxy.url + '/v1main:fetchLicenses', {method: 'POST', body: '{}'});
    assert.equal(v1mainRes.status, 200);
    assert.deepEqual(await v1mainRes.json(), {licenses: ['standard']});

    await new Promise((resolve, reject) => {
      const outgoing = request(
        proxy.url + '/v1internal:streamedUpload',
        {method: 'POST', headers: {'Transfer-Encoding': 'chunked'}},
        inc => {
          inc.resume();
          inc.on('end', resolve);
        },
      );
      outgoing.on('error', reject);
      outgoing.write('part-1');
      firstChunkPromise.then(() => {
        clientEnded = true;
        outgoing.end('part-2');
      });
    });
    assert.equal(firstChunkReceivedBeforeClientEnd, true);

    assert.equal(proxy.activeExternalStreams(), 0);
    const genPromise = fetch(proxy.url + '/v1internal:streamGenerateContent', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({model: 'agy-native-stream-check', request: {contents: []}}),
    });
    await new Promise(r => setTimeout(r, 40));
    assert.equal(proxy.activeExternalStreams(), 1);
    releaseExternal();
    const genRes = await genPromise;
    assert.equal(genRes.status, 200);
    assert.equal(observedActiveDuringGenerate, 1);
    assert.equal(proxy.activeExternalStreams(), 0);
    assert.ok(proxy.lastExternalAt() > 0);
  } finally {
    await proxy.close();
    await close(official);
  }
});

test('UI bundle syntax, DOM ID bindings, formatTokens decimal/binary precision, and sidebar v6 floating window script are valid', () => {
  assert.equal(BRIDGE_VERSION, '1.4.7');
  assert.equal(desiredBridgeVersion(), '1.4.7');
  assert.equal(compareVersions('1.4.0', '1.3.2'), 1);
  assert.equal(compareVersions('1.4.0', '1.4.0'), 0);
  assert.equal(compareVersions('1.0.2', '1.0.10'), -1);
  const html = readFileSync(join(pluginDir, 'ui', 'index.html'), 'utf8');
  const appJs = readFileSync(join(pluginDir, 'ui', 'app.js'), 'utf8');
  const pkg = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8'));
  const manifest = JSON.parse(readFileSync(join(pluginDir, 'plugin.json'), 'utf8'));
  assert.equal(pkg.version, BRIDGE_VERSION);
  assert.equal(manifest.version, BRIDGE_VERSION);

  assert.doesNotThrow(() => new vm.Script(appJs, {filename: 'ui/app.js'}));

  // Verify formatTokens handles both decimal (128000 -> 128K, 256000 -> 256K) and binary (131072 -> 128K, 1048576 -> 1M) capacities accurately:
  const fnMatch = appJs.match(/function formatTokens\(n\)\s*\{[\s\S]*?\n\}/);
  assert.ok(fnMatch, 'formatTokens definition present');
  const formatTokens = vm.runInNewContext(`(${fnMatch[0]})`);
  assert.equal(formatTokens(128000), '128K');
  assert.equal(formatTokens(131072), '128K');
  assert.equal(formatTokens(256000), '256K');
  assert.equal(formatTokens(262144), '256K');
  assert.equal(formatTokens(64000), '64K');
  assert.equal(formatTokens(65536), '64K');
  assert.equal(formatTokens(32768), '32K');
  assert.equal(formatTokens(700000), '700K');
  assert.equal(formatTokens(1000000), '1M');
  assert.equal(formatTokens(1048576), '1M');
  assert.equal(formatTokens(2097152), '2M');

  // Verify closed provider drawer hides cleanly and SVG theme icons use toggleAttribute:
  assert.match(html, /\.provider-drawer:not\(\[open\]\)\{\s*display:none!important;\s*\}/);
  assert.match(appJs, /toggleAttribute\('hidden'/);

  const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));
  const referencedIds = [...new Set([...appJs.matchAll(/\$\('([^']+)'\)/g)].map(m => m[1]))];
  assert.ok(referencedIds.length >= 30);
  for (const id of referencedIds) {
    assert.equal(htmlIds.has(id), true, `Missing DOM element #${id} in ui/index.html`);
  }

  const sb = sidebarScript('http://127.0.0.1:50000/?token=abc');
  assert.doesNotThrow(() => new vm.Script(sb, {filename: 'sidebarScript.js'}));
  assert.match(sb, /version:6/);
  assert.match(sb, /modelBridgeBackdrop/);
  assert.match(sb, /bridge-request-close/);
  assert.match(sb, /dataset\.open='false'/);
  assert.match(sb, /Escape/);
});
