import test from 'node:test';
import {testTransport} from './helpers/transport.mjs';
import assert from 'node:assert/strict';
import {readFileSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const tempRoot = mkdtempSync(join(tmpdir(), 'agy-v105-unit-'));
process.env.AGY_MODEL_BRIDGE_TEST_ROOT = tempRoot;

const {installNativeRequestHooks} = await import('../lib/native-request-hooks.mjs');
const {NativeSessions, sessionHash} = await import('../lib/native-sessions.mjs');
const {injectCatalogue, idFor} = await import('../lib/native-protocol.mjs');
const {atomicJson} = await import('../lib/store.mjs');
const {pluginDir} = await import('../lib/runtime.mjs');

test.after(() => rmSync(tempRoot, {recursive: true, force: true}));

function makeHarness({externalSessionHashes = [], reduxState = null, failGetConfig = false} = {}) {
  const officialUrl = 'https://daily-cloudcode-pa.googleapis.com';
  const nativeUrl = 'http://127.0.0.1:29998/native/v105';
  const extId = 'agy-native-extmodel';
  const events = [];
  const pins = [];
  let canParkDaemon = true;
  let state = reduxState || {
    trajectorySummaries: {summaries: {}},
    conversation: {startingConversations: {}},
    modelSelection: {byConversation: {}},
  };

  const rawMethods = {
    setCloudCodeURL: async ({url}) => {
      events.push(`url:${url}`);
    },
    getCascadeModelConfigData: async () => {
      events.push('rawGetConfig');
      if (failGetConfig) throw new Error('synthetic getConfig failure');
      return {clientModelConfigs: [{modelId: 'official', modelOrAlias: {choice: {value: 1400}}}, {modelId: extId, modelOrAlias: {choice: {value: 2201}}}]};
    },
    startCascade: async payload => {
      events.push(`start:${payload.cascadeId || 'new'}`);
      return {cascadeId: payload.cascadeId || 'generated-cid'};
    },
    sendUserCascadeMessage: async payload => {
      events.push(`send:${payload.cascadeId}`);
      return {ok: true};
    },
    handleCascadeUserInteraction: async payload => {
      events.push(`interact:${payload.cascadeId}`);
      return {ok: true};
    },
    forkConversation: async payload => {
      const forkedId = payload.__mockNewCascadeId || 'forked-1111-2222-3333-444444444444';
      events.push(`fork:${payload.sourceCascadeId}->${forkedId}`);
      return {newCascadeId: forkedId};
    },
    revertToCascadeStep: async payload => {
      events.push(`revert:${payload.cascadeId}:${Boolean(payload.conversationOnly)}`);
      return {ok: true};
    },
    skipBrowserSubagent: async payload => {
      events.push(`skipBrowser:${payload.cascadeId}`);
      return {ok: true};
    },
    sendStepsToBackground: async payload => {
      events.push(`sendBg:${payload.cascadeId}`);
      return {ok: true};
    },
    sendAllQueuedMessages: async payload => {
      events.push(`flushQueue:${payload.cascadeId}`);
      return {ok: true};
    },
    browserValidateCascadeOrCancelOverlay: async payload => {
      events.push(`browserValidate:${payload.cascadeId}`);
      return {ok: true};
    },
    startBattleMode: async payload => {
      events.push(`battle:${(payload.childrenConversationIds || []).join(',')}`);
      return {ok: true};
    },
  };

  const client = {...rawMethods};
  const transport = testTransport(nativeUrl, officialUrl);
  const host = {
    fetch: async (url, req) => {
      if(url.endsWith('/health'))return new Response('{}');
      if(url.includes('/api/native-transport-'))return transport(url,req);
      if (url.endsWith('/api/native-can-park')) {
        events.push('checkCanPark');
        return new Response(JSON.stringify({canPark: canParkDaemon}), {status: 200});
      }
      const b = JSON.parse(req.body);
      pins.push(b);
      events.push(`pin:${b.cascadeId}:${b.modelId || 'inherit:' + b.baseCascadeId}`);
      const isExt = b.modelId === extId || Boolean(b.baseCascadeId);
      return new Response(JSON.stringify({external: isExt, modelId: isExt ? extId : null}), {status: 200});
    },
  };

  installNativeRequestHooks(host, client, {
    config: {
      clientModelConfigs: [
        {modelId: 'official', label: 'Official Model', modelOrAlias: {choice: {value: 1400}}},
        {modelId: extId, label: 'gpt-5.4-mini', modelOrAlias: {choice: {value: 2201}}},
      ],
    },
    externalIds: [extId],
    externalSessionHashes,
    managerUrl: 'http://127.0.0.1:18889',
    managerToken: 'tok',
    nativeUrl,
    officialUrl,
    parked: true,
    store: {getState: () => state},
  });

  return {
    host,
    client,
    rawMethods,
    officialUrl,
    nativeUrl,
    extId,
    events,
    pins,
    getState: () => state,
    setState: next => {
      state = next;
    },
    setCanPark: v => {
      canParkDaemon = v;
    },
  };
}

test('hashCascadeId matches NativeSessions sessionHash byte-for-byte and externalHashes filters official routes', () => {
  const model = {alias: 'p1/gpt-5.4-mini', providerId: 'p1', model: 'gpt-5.4-mini', maxInputTokens: 400000, maxOutputTokens: 128000};
  atomicJson(join(tempRoot, 'connections.json'), {
    providers: [{id: 'p1', baseUrl: 'https://provider.test/v1'}],
    selected: [model],
  });
  const cat = injectCatalogue(
    {models: {official: {displayName: 'Official', model: 'MODEL_PLACEHOLDER_M1200'}}, agentModelSorts: []},
    [model],
  );
  const sessions = new NativeSessions({persist: false});
  sessions.setCatalogue(cat, {externalIds: [idFor(model)]});

  const c1 = '01b51100-eb55-4f4b-8875-c2aa61b39550';
  const c2 = 'session_with_underscores-and-digits-9876543210';
  const h = makeHarness();

  for (const sample of [c1, c2, 'utf8-会话-🚀-test']) {
    assert.equal(h.host.__agyNativeModelHooks.hashCascadeId(sample), sessionHash(sample));
  }

  sessions.pin({cascadeId: c1, modelId: idFor(model)});
  sessions.pin({cascadeId: c2, modelId: idFor(model)});
  assert.deepEqual(sessions.externalHashes(), [sessionHash(c1), sessionHash(c2)]);

  // Switching c1 back to official removes c1 from externalHashes:
  sessions.pin({cascadeId: c1, modelEnum: 2200, modelId: 'official'});
  assert.deepEqual(sessions.externalHashes(), [sessionHash(c2)]);
});

test('waitingSteps, backgroundTaskCount, hasActivity, BUSY/CANCELING status, and subagent waitingSteps prevent premature parking (>6s)', async () => {
  const extCid = '11111111-aaaa-bbbb-cccc-000000000001';
  const subCid = '22222222-aaaa-bbbb-cccc-000000000002';
  const offCid = '33333333-aaaa-bbbb-cccc-000000000003';
  const h = makeHarness();

  await h.client.startCascade({cascadeId: extCid, requestedModel: 2201});
  await h.client.startCascade({cascadeId: offCid, requestedModel: 1400});
  // Re-activate external so activeEndpoint === nativeUrl, and simulate > 60 seconds elapsed:
  await h.client.sendUserCascadeMessage({cascadeId: extCid, cascadeConfig: {plannerConfig: {planModel: 2201}}});
  h.host.__agyNativeModelHooks.lastExternalSendAt = Date.now() - 60000;
  assert.equal(h.host.__agyNativeModelHooks.activeEndpoint, h.nativeUrl);

  // 1. Positive: waitingSteps non-empty (tool approval pending > 60s) blocks parking:
  h.getState().trajectorySummaries.summaries[extCid] = {
    status: 1,
    waitingSteps: [{stepIndex: 4}],
    notFullyIdle: false,
    hasActivity: false,
    backgroundTaskCount: 0,
    interrupted: false,
    killed: false,
  };
  assert.equal(await h.host.__agyNativeModelHooks.parkIfIdle(), false);
  assert.equal(h.host.__agyNativeModelHooks.activeEndpoint, h.nativeUrl);

  // 2. Positive: backgroundTaskCount > 0 blocks parking even when status === 1 and waitingSteps empty:
  h.getState().trajectorySummaries.summaries[extCid] = {
    status: 1,
    waitingSteps: [],
    notFullyIdle: false,
    hasActivity: false,
    backgroundTaskCount: 1,
  };
  assert.equal(await h.host.__agyNativeModelHooks.parkIfIdle(), false);

  // 3. Positive: status === 4 (BUSY) or hasActivity === true blocks parking:
  h.getState().trajectorySummaries.summaries[extCid] = {status: 4, waitingSteps: [], backgroundTaskCount: 0};
  assert.equal(await h.host.__agyNativeModelHooks.parkIfIdle(), false);
  h.getState().trajectorySummaries.summaries[extCid] = {status: 1, hasActivity: true, waitingSteps: []};
  assert.equal(await h.host.__agyNativeModelHooks.parkIfIdle(), false);

  // 4. Positive: backend-spawned subagent (subCid NOT in externalSessions, linked via parentConversationId) waiting on tool approval blocks parking:
  h.getState().trajectorySummaries.summaries[extCid] = {status: 1, waitingSteps: [], hasActivity: false};
  h.getState().trajectorySummaries.summaries[subCid] = {
    status: 1,
    waitingSteps: [{stepIndex: 2}],
    trajectoryMetadata: {parentConversationId: extCid, rootConversationId: extCid},
  };
  assert.equal(await h.host.__agyNativeModelHooks.parkIfIdle(), false);

  // 5. Negative control: interrupted or killed waitingSteps do NOT stick forever; official waitingSteps do NOT block parking:
  h.getState().trajectorySummaries.summaries[subCid] = {
    status: 1,
    interrupted: true,
    waitingSteps: [{stepIndex: 2}],
    trajectoryMetadata: {parentConversationId: extCid},
  };
  h.getState().trajectorySummaries.summaries[offCid] = {
    status: 2,
    waitingSteps: [{stepIndex: 1}],
    backgroundTaskCount: 2,
    hasActivity: true,
  };
  assert.equal(await h.host.__agyNativeModelHooks.parkIfIdle(), true);
  assert.equal(h.host.__agyNativeModelHooks.activeEndpoint, h.officialUrl);
});

test('handleCascadeUserInteraction and continuation RPCs activate nativeUrl on demand when parked, including subagents, while official stays untouched', async () => {
  const extCid = '44444444-aaaa-bbbb-cccc-000000000004';
  const subCid = '55555555-aaaa-bbbb-cccc-000000000005';
  const offCid = '66666666-aaaa-bbbb-cccc-000000000006';
  const h = makeHarness();

  await h.client.startCascade({cascadeId: extCid, requestedModel: 2201});
  h.host.__agyNativeModelHooks.lastExternalSendAt = Date.now() - 30000;
  assert.equal(await h.host.__agyNativeModelHooks.parkIfIdle(), true);
  assert.equal(h.host.__agyNativeModelHooks.activeEndpoint, h.officialUrl);

  // 1. Official handleCascadeUserInteraction while parked makes ZERO endpoint/pin calls:
  h.events.length = 0;
  await h.client.handleCascadeUserInteraction({cascadeId: offCid, interaction: {approve: true}});
  assert.deepEqual(h.events, [`interact:${offCid}`]);

  // 2. External handleCascadeUserInteraction (>30s later, while parked on officialUrl!) activates nativeUrl BEFORE RPC:
  h.events.length = 0;
  await h.client.handleCascadeUserInteraction({cascadeId: extCid, interaction: {approve: true}});
  assert.deepEqual(h.events, [`url:${h.nativeUrl}`, 'rawGetConfig', `interact:${extCid}`]);
  assert.equal(h.host.__agyNativeModelHooks.activeEndpoint, h.nativeUrl);

  // 3. Subagent handleCascadeUserInteraction while parked activates nativeUrl AND pins subagent from parent:
  h.host.__agyNativeModelHooks.lastExternalSendAt = Date.now() - 30000;
  await h.host.__agyNativeModelHooks.parkIfIdle();
  h.getState().trajectorySummaries.summaries[subCid] = {
    status: 1,
    trajectoryMetadata: {parentConversationId: extCid},
  };
  h.events.length = 0;
  await h.client.handleCascadeUserInteraction({cascadeId: subCid, interaction: {confirm: true}});
  assert.deepEqual(h.events, [
    `url:${h.nativeUrl}`,
    'rawGetConfig',
    `pin:${subCid}:inherit:${extCid}`,
    `interact:${subCid}`,
  ]);

  // 4. Continuation RPCs (skipBrowserSubagent, sendStepsToBackground, sendAllQueuedMessages, revertToCascadeStep):
  for (const [fnName, tag] of [
    ['skipBrowserSubagent', 'skipBrowser'],
    ['sendStepsToBackground', 'sendBg'],
    ['sendAllQueuedMessages', 'flushQueue'],
    ['browserValidateCascadeOrCancelOverlay', 'browserValidate'],
  ]) {
    h.host.__agyNativeModelHooks.lastExternalSendAt = Date.now() - 30000;
    await h.host.__agyNativeModelHooks.parkIfIdle();
    h.events.length = 0;
    await h.client[fnName]({cascadeId: extCid, stepIndex: 1});
    assert.deepEqual(h.events, [`url:${h.nativeUrl}`, 'rawGetConfig', `${tag}:${extCid}`]);
  }

  // revertToCascadeStep negative control (conversationOnly: true does not flip endpoint) vs active revert:
  h.host.__agyNativeModelHooks.lastExternalSendAt = Date.now() - 30000;
  await h.host.__agyNativeModelHooks.parkIfIdle();
  h.events.length = 0;
  await h.client.revertToCascadeStep({cascadeId: extCid, stepIndex: 1, conversationOnly: true});
  assert.deepEqual(h.events, [`revert:${extCid}:true`]);
  await h.client.revertToCascadeStep({cascadeId: extCid, stepIndex: 1, conversationOnly: false});
  assert.deepEqual(h.events, [`revert:${extCid}:true`, `url:${h.nativeUrl}`, 'rawGetConfig', `revert:${extCid}:false`]);

  // Dispose restores every single wrapped method to its exact original reference:
  h.host.__agyNativeModelHooks.dispose();
  for (const key of Object.keys(h.rawMethods)) {
    assert.equal(h.client[key], h.rawMethods[key], `Method ${key} was not restored on dispose`);
  }
});

test('client restart recognizes persisted external sessions (native-sessions.json hashes & Redux byConversation) and cleans up on official switch', async () => {
  const persistedCid = '77777777-aaaa-bbbb-cccc-000000000007';
  const reduxCid = '88888888-aaaa-bbbb-cccc-000000000008';
  const unhydratedCid = '99999999-aaaa-bbbb-cccc-000000000009';

  const h = makeHarness({
    externalSessionHashes: [sessionHash(persistedCid)],
    reduxState: {
      trajectorySummaries: {summaries: {}},
      conversation: {startingConversations: {}},
      modelSelection: {
        byConversation: {
          [reduxCid]: {model: 2201},
          [unhydratedCid]: {model: 2201, seededWhileUnhydrated: true},
        },
      },
    },
  });

  // Memory externalSessions starts completely empty after client restart:
  assert.equal(h.host.__agyNativeModelHooks.externalSessions.size, 0);
  assert.equal(h.host.__agyNativeModelHooks.activeEndpoint, h.officialUrl);

  // 1. Follow-up message WITHOUT planModel in persistedCid activates nativeUrl immediately:
  await h.client.sendUserCascadeMessage({cascadeId: persistedCid, items: [{text: 'continue after restart'}]});
  assert.deepEqual(h.events, [`url:${h.nativeUrl}`, 'rawGetConfig', `send:${persistedCid}`]);
  assert.equal(h.host.__agyNativeModelHooks.externalSessions.has(persistedCid), true);

  // 2. Redux-hydrated external conversation without planModel activates nativeUrl AND pins:
  h.host.__agyNativeModelHooks.lastExternalSendAt = Date.now() - 30000;
  await h.host.__agyNativeModelHooks.parkIfIdle();
  h.events.length = 0;
  await h.client.sendUserCascadeMessage({cascadeId: reduxCid, items: [{text: 'redux hydrated'}]});
  assert.deepEqual(h.events, [`url:${h.nativeUrl}`, 'rawGetConfig', `pin:${reduxCid}:${h.extId}`, `send:${reduxCid}`]);

  // 3. Negative control: seededWhileUnhydrated entry is NOT treated as confirmed external:
  h.host.__agyNativeModelHooks.lastExternalSendAt = Date.now() - 30000;
  await h.host.__agyNativeModelHooks.parkIfIdle();
  h.events.length = 0;
  await h.client.sendUserCascadeMessage({cascadeId: unhydratedCid, items: []});
  assert.deepEqual(h.events, [`send:${unhydratedCid}`]);

  // 4. Explicitly switching persistedCid back to official clears pin and parks to official:
  const persistedCid2 = 'aaaaaaaa-1234-5678-90ab-cccccccccccc';
  const h2 = makeHarness({externalSessionHashes: [sessionHash(persistedCid2)]});
  await h2.client.sendUserCascadeMessage({
    cascadeId: persistedCid2,
    cascadeConfig: {plannerConfig: {planModel: 1400}},
  });
  assert.deepEqual(h2.events, [`pin:${persistedCid2}:official`, `send:${persistedCid2}`]);
  h2.events.length = 0;
  // Subsequent inherited message on persistedCid2 stays 100% official:
  await h2.client.sendUserCascadeMessage({cascadeId: persistedCid2, items: []});
  assert.deepEqual(h2.events, [`send:${persistedCid2}`]);
});

test('forkConversation and forkParentConversationId inherit third-party routing while allowing independent official switch', async () => {
  const parentCid = 'parent00-1111-2222-3333-444444444444';
  const forkedCid = 'forked00-5555-6666-7777-888888888888';
  const preForkedCid = 'prefork0-9999-aaaa-bbbb-cccccccccccc';
  const offParent = 'official-dddd-eeee-ffff-000000000000';

  const h = makeHarness({externalSessionHashes: [sessionHash(parentCid)]});

  // 1. Official forkConversation makes ZERO pin or endpoint calls:
  await h.client.forkConversation({sourceCascadeId: offParent, __mockNewCascadeId: 'off-fork-id'});
  assert.deepEqual(h.events, [`fork:${offParent}->off-fork-id`]);

  // 2. Forking persisted external parentCid immediately pins forkedCid via pinInherited:
  h.events.length = 0;
  const forkRes = await h.client.forkConversation({
    sourceCascadeId: parentCid,
    forkAtStepIndex: 5,
    targetForkWorkspace: 1,
    __mockNewCascadeId: forkedCid,
  });
  assert.equal(forkRes.newCascadeId, forkedCid);
  assert.deepEqual(h.events, [`fork:${parentCid}->${forkedCid}`, `pin:${forkedCid}:inherit:${parentCid}`]);

  // Sending inherited message or tool approval in forkedCid activates nativeUrl:
  h.events.length = 0;
  await h.client.handleCascadeUserInteraction({cascadeId: forkedCid, interaction: {approve: true}});
  assert.deepEqual(h.events, [`url:${h.nativeUrl}`, 'rawGetConfig', `interact:${forkedCid}`]);

  // 3. Pre-existing forked conversation via Redux forkParentConversationId inherits external route:
  h.host.__agyNativeModelHooks.lastExternalSendAt = Date.now() - 30000;
  await h.host.__agyNativeModelHooks.parkIfIdle();
  h.getState().trajectorySummaries.summaries[preForkedCid] = {
    status: 1,
    forkParentConversationId: parentCid,
  };
  h.events.length = 0;
  await h.client.sendUserCascadeMessage({cascadeId: preForkedCid, items: []});
  assert.deepEqual(h.events, [
    `url:${h.nativeUrl}`,
    'rawGetConfig',
    `pin:${preForkedCid}:inherit:${parentCid}`,
    `send:${preForkedCid}`,
  ]);

  // 4. Switching forkedCid to official does NOT affect parentCid:
  h.events.length = 0;
  await h.client.sendUserCascadeMessage({
    cascadeId: forkedCid,
    cascadeConfig: {plannerConfig: {planModel: 1400}},
  });
  assert.equal(h.host.__agyNativeModelHooks.resolveExternalCascade(forkedCid).external, false);
  assert.equal(h.host.__agyNativeModelHooks.resolveExternalCascade(parentCid).external, true);
});

test('activateNative restores officialUrl and keeps activeEndpoint consistent if getCascadeModelConfigData throws', async () => {
  const h = makeHarness({failGetConfig: true});
  await assert.rejects(
    h.client.startCascade({cascadeId: 'err-cid-12345678', requestedModel: 2201}),
    /synthetic getConfig failure/,
  );
  assert.equal(h.host.__agyNativeModelHooks.activeEndpoint, h.officialUrl);
  assert.deepEqual(h.events, [`url:${h.nativeUrl}`, 'rawGetConfig', `url:${h.officialUrl}`]);
});

test('UI narrow-viewport (380px Aux Pane) notice bar uses sticky in-flow layout without covering hero header and reduces card visual noise', () => {
  const html = readFileSync(join(pluginDir, 'ui', 'index.html'), 'utf8');
  const appJs = readFileSync(join(pluginDir, 'ui', 'app.js'), 'utf8');

  // Verify .alert is sticky in-flow below header.hero rather than fixed top-center over title:
  const alertBlock = html.match(/\.alert\{[\s\S]*?\}/)?.[0] || '';
  assert.ok(alertBlock, '.alert CSS block exists');
  assert.match(alertBlock, /position:\s*sticky/);
  assert.doesNotMatch(alertBlock, /position:\s*fixed/);
  assert.ok(html.indexOf('</header>') < html.indexOf('id="message"'), '#message appears after </header> in DOM flow');

  // Verify unselected model cards keep .state-mark quiet (opacity:0) at rest and remove slash separators:
  assert.match(html, /\.state-mark\{[\s\S]*?opacity:\s*0;/);
  assert.doesNotMatch(appJs, /spec-sep/);
  assert.match(appJs, /\$\('message'\)\.onclick/);
  assert.doesNotMatch(html, /\u00b7/);
});
