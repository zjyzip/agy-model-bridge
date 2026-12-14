import test from 'node:test';
import {testTransport} from './helpers/transport.mjs';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const tempRoot = mkdtempSync(join(tmpdir(), 'agy-v110-executor-'));
process.env.AGY_MODEL_BRIDGE_TEST_ROOT = tempRoot;

const {
  augmentOrchestratorRolesData,
  installNativeOrchestratorRolesKeeper,
} = await import('../lib/native-model-state.mjs');
const {installNativeRequestHooks} = await import('../lib/native-request-hooks.mjs');
const {NativeSessions, sessionHash} = await import('../lib/native-sessions.mjs');
const {injectCatalogue, idFor, nativePayload, generateNative} = await import('../lib/native-protocol.mjs');
const {startNativeProxy} = await import('../lib/native-proxy.mjs');
const {prepareUpstreamRequest} = await import('../lib/gateway.mjs');
const {saveProvider, selectModels, atomicJson} = await import('../lib/store.mjs');
const {resolveRoleModelIds} = await import('../lib/native-host.mjs');

const listen = s => new Promise(r => s.listen(0, '127.0.0.1', r));
const close = s =>
  new Promise(r => {
    s.closeAllConnections();
    s.close(r);
  });

test.after(() => rmSync(tempRoot, {recursive: true, force: true}));

test('augmentOrchestratorRolesData and installNativeOrchestratorRolesKeeper register third-party Executor models while keeping all other Mendel flags untouched by reference', () => {
  class ProtoExp {}
  class ProtoPayload {}

  const makeOfficialRoleFlag = () =>
    Object.assign(new ProtoExp(), {
      $typeName: 'exa.codeium_common_pb.ExperimentWithVariant',
      keyString: 'orchestrator-model-roles',
      disabled: false,
      source: 2,
      payload: Object.assign(new ProtoPayload(), {
        case: 'string',
        value: JSON.stringify({
          orchestrators: ['gemini-4-neon', 'gemini-4-carbon', 'claude-opus-5-5'],
          executors: ['gemini-4-hydrogen', 'gemini-4-neon', 'claude-sonnet-5-5'],
        }),
      }),
    });

  const upgradeFlag = {
    keyString: 'enable-model-selector-upgrade-prompts',
    disabled: false,
    source: 2,
  };
  const unrelatedFlag = {
    keyString: 'permission-v2',
    disabled: false,
    source: 2,
  };

  // 1. Test ConnectRPC GetMendelFlagsResponse shape:
  const rpcResp = {
    experimentConfig: {
      experiments: [upgradeFlag, makeOfficialRoleFlag(), unrelatedFlag],
    },
  };
  const augRpc = augmentOrchestratorRolesData(rpcResp, {
    executorIds: ['agy-native-exec1', 'agy-native-exec2'],
    plannerIds: ['agy-native-plan1'],
  });
  assert.equal(augRpc.experimentConfig.experiments[0], upgradeFlag);
  assert.equal(augRpc.experimentConfig.experiments[2], unrelatedFlag);
  const roleExp = augRpc.experimentConfig.experiments[1];
  assert.equal(roleExp instanceof ProtoExp, true);
  assert.equal(roleExp.payload instanceof ProtoPayload, true);
  const parsedRpc = JSON.parse(roleExp.payload.value);
  assert.deepEqual(parsedRpc.executors, [
    'gemini-4-hydrogen',
    'gemini-4-neon',
    'claude-sonnet-5-5',
    'agy-native-exec1',
    'agy-native-exec2',
  ]);
  assert.deepEqual(parsedRpc.orchestrators, [
    'gemini-4-neon',
    'gemini-4-carbon',
    'claude-opus-5-5',
    'agy-native-plan1',
  ]);
  // Idempotent on second pass:
  assert.equal(
    augmentOrchestratorRolesData(augRpc, {
      executorIds: ['agy-native-exec1', 'agy-native-exec2'],
      plannerIds: ['agy-native-plan1'],
    }),
    augRpc,
  );

  // 2. Test live MendelExperimentProvider (Cj.stateProvider) keeper lifecycle & clean dispose:
  let mendelState = {
    'enable-model-selector-upgrade-prompts': upgradeFlag,
    'orchestrator-model-roles': makeOfficialRoleFlag(),
    'permission-v2': unrelatedFlag,
  };
  const listeners = new Set();
  const mendelProvider = {
    stateProvider: {
      getState: () => mendelState,
      setState: next => {
        mendelState = next;
        for (const fn of [...listeners]) fn();
      },
      onDidChange: fn => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    },
  };
  const host = {};
  const installed = installNativeOrchestratorRolesKeeper(host, mendelProvider, {
    executorIds: ['agy-native-sol'],
    plannerIds: [],
    augment: augmentOrchestratorRolesData,
  });
  assert.equal(installed.installed, true);
  assert.equal(mendelState['enable-model-selector-upgrade-prompts'], upgradeFlag);
  assert.equal(mendelState['permission-v2'], unrelatedFlag);
  assert.deepEqual(JSON.parse(mendelState['orchestrator-model-roles'].payload.value).executors, [
    'gemini-4-hydrogen',
    'gemini-4-neon',
    'claude-sonnet-5-5',
    'agy-native-sol',
  ]);

  // Simulate 5-minute background Mendel poll overwriting stateProvider with fresh official flags:
  mendelProvider.stateProvider.setState({
    'enable-model-selector-upgrade-prompts': upgradeFlag,
    'orchestrator-model-roles': makeOfficialRoleFlag(),
    'permission-v2': unrelatedFlag,
  });
  assert.deepEqual(JSON.parse(mendelState['orchestrator-model-roles'].payload.value).executors, [
    'gemini-4-hydrogen',
    'gemini-4-neon',
    'claude-sonnet-5-5',
    'agy-native-sol',
  ]);
  assert.equal(mendelState['enable-model-selector-upgrade-prompts'], upgradeFlag);

  // Reinstalling keeper with BOTH switches turned off ([], []) immediately strips previously injected agy-native-* IDs:
  installNativeOrchestratorRolesKeeper(host, mendelProvider, {
    executorIds: [],
    plannerIds: [],
    augment: augmentOrchestratorRolesData,
  });
  assert.deepEqual(JSON.parse(mendelState['orchestrator-model-roles'].payload.value).executors, [
    'gemini-4-hydrogen',
    'gemini-4-neon',
    'claude-sonnet-5-5',
  ]);
  assert.deepEqual(JSON.parse(mendelState['orchestrator-model-roles'].payload.value).orchestrators, [
    'gemini-4-neon',
    'gemini-4-carbon',
    'claude-opus-5-5',
  ]);

  // Re-enable planner only: appears ONLY in orchestrators, absent from executors:
  installNativeOrchestratorRolesKeeper(host, mendelProvider, {
    executorIds: [],
    plannerIds: ['agy-native-plan-only'],
    augment: augmentOrchestratorRolesData,
  });
  assert.deepEqual(JSON.parse(mendelState['orchestrator-model-roles'].payload.value).executors, [
    'gemini-4-hydrogen',
    'gemini-4-neon',
    'claude-sonnet-5-5',
  ]);
  assert.deepEqual(JSON.parse(mendelState['orchestrator-model-roles'].payload.value).orchestrators, [
    'gemini-4-neon',
    'gemini-4-carbon',
    'claude-opus-5-5',
    'agy-native-plan-only',
  ]);

  // Dispose cleanly strips external IDs and restores pure official roles:
  host.__agyNativeOrchestratorKeeper.dispose();
  assert.equal(host.__agyNativeOrchestratorKeeper, undefined);
  assert.equal(listeners.size, 0);
  assert.deepEqual(JSON.parse(mendelState['orchestrator-model-roles'].payload.value).executors, [
    'gemini-4-hydrogen',
    'gemini-4-neon',
    'claude-sonnet-5-5',
  ]);
  assert.deepEqual(JSON.parse(mendelState['orchestrator-model-roles'].payload.value).orchestrators, [
    'gemini-4-neon',
    'gemini-4-carbon',
    'claude-opus-5-5',
  ]);
});

test('Hybrid Orchestrator session (Official Planner + Third-Party Executor) routes Phase 1/3 to Official and Phase 2 to Supplier while preserving parking & approval safety', async () => {
  const saved = saveProvider(
    {name: 'Relay', baseUrl: 'https://relay.example.com/v1', apiKey: 'sk-relay'},
    {encrypt: s => `enc:${s}`},
  );
  const pid = saved.providers[0].id;
  // Negative control first: newly imported model with omitted role flags defaults BOTH switches to false!
  const defaultSelected = selectModels([
    {
      providerId: pid,
      model: 'gpt-5.4-mini',
      maxInputTokens: 400000,
      maxOutputTokens: 128000,
      maxTokensMode: 'completion',
    },
  ]);
  assert.equal(defaultSelected.selected[0].allowOrchestratorExecutor, false);
  assert.equal(defaultSelected.selected[0].allowOrchestratorPlanner, false);
  const defaultRoles = resolveRoleModelIds(defaultSelected.selected);
  assert.deepEqual(defaultRoles.executorIds, []);
  assert.deepEqual(defaultRoles.plannerIds, []);

  const stateAfterSelect = selectModels([
    {
      providerId: pid,
      model: 'gpt-5.4-mini',
      maxInputTokens: 400000,
      maxOutputTokens: 128000,
      maxTokensMode: 'completion',
      allowOrchestratorExecutor: true,
      allowOrchestratorPlanner: false,
    },
  ]);
  const model = stateAfterSelect.selected[0];
  const extId = idFor(model);
  const roles = resolveRoleModelIds(stateAfterSelect.selected);
  assert.deepEqual(roles.executorIds, [extId]);
  assert.deepEqual(roles.plannerIds, []);

  const cat = injectCatalogue(
    {
      models: {
        'gemini-4-carbon-high': {displayName: 'Gemini 4 Carbon (High)', model: 'MODEL_PLACEHOLDER_M427'},
        'gemini-pro-orchestrator': {displayName: 'Orchestrator', model: 'MODEL_PLACEHOLDER_M667'},
      },
      agentModelSorts: [],
    },
    [model],
  );
  const extEnum = Number(/^MODEL_PLACEHOLDER_M(\d+)$/.exec(cat.models[extId].model)[1]) + 1000;
  const sessions = new NativeSessions({persist: true});
  sessions.setCatalogue(cat, {externalIds: [extId]});

  let officialGenCount = 0;
  let officialCheckpointCount = 0;
  let externalExecCount = 0;

  const officialServer = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw || '{}');
    if (body.requestType === 'checkpoint') officialCheckpointCount++;
    else officialGenCount++;
    res.writeHead(200, {'Content-Type': 'text/event-stream'});
    res.end('data: {"response":{"candidates":[{"index":0,"content":{"role":"model","parts":[{"text":"Official Planner OK"}]},"finishReason":"STOP"}]}}\r\n\r\n');
  });
  await listen(officialServer);

  const proxy = await startNativeProxy({
    sessions,
    upstream: `http://127.0.0.1:${officialServer.address().port}`,
    inject: p => injectCatalogue(p, [model]),
    generate: async (env, res) => {
      assert.equal(env.model, extId);
      externalExecCount++;
      res.writeHead(200, {'Content-Type': 'text/event-stream'});
      res.end('data: {"response":{"candidates":[{"index":0,"content":{"role":"model","parts":[{"text":"External Executor OK"}]},"finishReason":"STOP"}]}}\r\n\r\n');
    },
  });

  try {
    const officialUrl = `http://127.0.0.1:${officialServer.address().port}`;
    const hybridCid = 'hybrid00-1111-2222-3333-444444444444';
    const restartedOrchCid = 'restarted-5555-6666-7777-888888888888';
    const events = [];
    let currentExecPref = extEnum;
    let reduxState = {
      trajectorySummaries: {summaries: {}},
      conversation: {startingConversations: {}},
      modelSelection: {
        byConversation: {
          [restartedOrchCid]: {model: 1667},
        },
      },
    };

    const client = {
      setCloudCodeURL: async ({url}) => events.push(`url:${url}`),
      getCascadeModelConfigData: async () => ({clientModelConfigs: [{modelId:extId,modelOrAlias:{choice:{value:extEnum}}}]}),
      getMendelFlags: async () => ({
        experimentConfig: {
          experiments: [
            {
              keyString: 'orchestrator-model-roles',
              disabled: false,
              payload: {case: 'string', value: JSON.stringify({orchestrators: ['gemini-4-carbon'], executors: ['gemini-4-hydrogen']})},
            },
          ],
        },
      }),
      startCascade: async payload => {
        events.push(`start:${payload.cascadeId}`);
        return {cascadeId: payload.cascadeId};
      },
      sendUserCascadeMessage: async payload => {
        events.push(`send:${payload.cascadeId}`);
        return {ok: true};
      },
      handleCascadeUserInteraction: async payload => {
        events.push(`interact:${payload.cascadeId}`);
        return {ok: true};
      },
      forkConversation: async payload => ({newCascadeId: 'forked-hybrid-1234-5678'}),
    };

    const transport = testTransport(proxy.url, officialUrl, {proxy});
    const host = {
      fetch: async (url, req) => {
        if(url.endsWith('/health'))return new Response('{}');
        if(url.includes('/api/native-transport-'))return transport(url,req);
        if (url.endsWith('/api/native-can-park')) {
          return new Response(JSON.stringify({canPark: proxy.activeExternalStreams() === 0}), {status: 200});
        }
        const b = JSON.parse(req.body);
        return new Response(JSON.stringify(sessions.pin(b)), {status: 200});
      },
    };

    installNativeRequestHooks(host, client, {
      config: {
        clientModelConfigs: [
          {modelId: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon High', modelOrAlias: {choice: {value: 1427}}},
          {modelId: 'gemini-pro-orchestrator', label: 'Orchestrator', modelOrAlias: {choice: {value: 1667}}},
          {modelId: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen High', modelOrAlias: {choice: {value: 1490}}},
          {modelId: extId, label: 'gpt-5.4-mini / relay.example.com', modelOrAlias: {choice: {value: extEnum}}},
        ],
      },
      externalIds: [extId],
      executorIds: [extId],
      plannerIds: [],
      externalSessionHashes: [],
      managerUrl: 'http://127.0.0.1:19991',
      managerToken: 'tok',
      nativeUrl: proxy.url,
      officialUrl,
      parked: true,
      augmentRoles: augmentOrchestratorRolesData,
      store: {getState: () => reduxState},
      prefsProvider: {getState: () => ({getPrefValue: k => (k === 'orchestratorExecutorModel' ? currentExecPref : 0)})},
    });

    // Verify wrapped client.getMendelFlags includes extId in executors:
    const flagsResp = await client.getMendelFlags({});
    assert.equal(
      JSON.parse(flagsResp.experimentConfig.experiments[0].payload.value).executors.includes(extId),
      true,
    );

    // 1. Send Hybrid Orchestrator turn: Official Planner (1427) + External Executor (extEnum)
    await client.sendUserCascadeMessage({
      cascadeId: hybridCid,
      cascadeConfig: {
        plannerConfig: {
          planModel: 1427,
          planExecuteConfig: {executionModel: extEnum},
        },
      },
    });
    assert.equal(host.__agyNativeModelHooks.activeEndpoint, proxy.url);
    assert.equal(sessions.externalHashes().includes(sessionHash(hybridCid)), true);

    // 2. Phase 1 (Official Planner) -> Phase 2 (External Executor) -> Checkpoint -> Phase 3 (Official Review):
    const p1 = await fetch(proxy.url + '/v1internal:streamGenerateContent', {
      method: 'POST',
      headers: {'Content-Type': 'application/json', Authorization: 'Bearer official-oauth'},
      body: JSON.stringify({model: 'gemini-4-carbon-high', requestType: 'agent', request: {sessionId: sessionHash(hybridCid), contents: []}}),
    });
    assert.equal(p1.status, 200);
    assert.equal(officialGenCount, 1);
    // Crucial: Official Phase 1 agent turn MUST NOT wipe hybridExecutors!
    assert.equal(sessions.externalHashes().includes(sessionHash(hybridCid)), true);

    const p2 = await fetch(proxy.url + '/v1internal:streamGenerateContent', {
      method: 'POST',
      headers: {'Content-Type': 'application/json', Authorization: 'Bearer official-oauth'},
      body: JSON.stringify({model: extId, requestType: 'agent', request: {sessionId: sessionHash(hybridCid), contents: []}}),
    });
    assert.equal(p2.status, 200);
    assert.equal(externalExecCount, 1);

    // Hybrid checkpoint with Official Planner stays Official (not hijacked to third-party):
    const cp = await fetch(proxy.url + '/v1internal:streamGenerateContent', {
      method: 'POST',
      headers: {'Content-Type': 'application/json', Authorization: 'Bearer official-oauth'},
      body: JSON.stringify({model: 'gemini-4-carbon-high', requestType: 'checkpoint', request: {sessionId: sessionHash(hybridCid), contents: []}}),
    });
    assert.equal(cp.status, 200);
    assert.equal(officialCheckpointCount, 1);

    // 3. Tool-approval pause during Phase 2 blocks parking, and handleCascadeUserInteraction re-activates if parked:
    host.__agyNativeModelHooks.lastExternalSendAt = Date.now() - 30000;
    reduxState.trajectorySummaries.summaries[hybridCid] = {status: 1, waitingSteps: [{stepIndex: 3}]};
    assert.equal(await host.__agyNativeModelHooks.parkIfIdle(), false);

    reduxState.trajectorySummaries.summaries[hybridCid] = {status: 1, waitingSteps: []};
    assert.equal(await host.__agyNativeModelHooks.parkIfIdle(), true);
    assert.equal(host.__agyNativeModelHooks.activeEndpoint, officialUrl);

    events.length = 0;
    await client.handleCascadeUserInteraction({cascadeId: restartedOrchCid, interaction: {approve: true}});
    assert.equal(events[0], `url:${proxy.url}`);
    assert.equal(host.__agyNativeModelHooks.activeEndpoint, proxy.url);

    // 4. Negative control: stale/deleted external executionModel enum (2299) fails closed before send:
    await assert.rejects(
      client.sendUserCascadeMessage({
        cascadeId: hybridCid,
        cascadeConfig: {plannerConfig: {planModel: 1427, planExecuteConfig: {executionModel: 2299}}},
      }),
      /执行模型已移除/,
    );

    // 5. Switching Executor back to Official (1490) clears hybrid session and parks back to officialUrl:
    currentExecPref = 1490;
    host.__agyNativeModelHooks.lastExternalSendAt = Date.now() - 30000;
    await client.sendUserCascadeMessage({
      cascadeId: hybridCid,
      cascadeConfig: {plannerConfig: {planModel: 1427, planExecuteConfig: {executionModel: 1490}}},
    });
    assert.equal(sessions.externalHashes().includes(sessionHash(hybridCid)), false);
    assert.equal(host.__agyNativeModelHooks.activeEndpoint, officialUrl);
  } finally {
    await proxy.close();
    await close(officialServer);
  }
});

test('Hybrid handoff scrubs foreign CloudCode thoughtSignatures, clamps context headroom on deep Executor runs, and supports prompt_cache_key + Anthropic cache stats', async () => {
  // 1. Foreign Official Gemini Planner signature on exit_plan_mode is scrubbed before external Gemini Executor:
  const hybridHistoryEnvelope = {
    model: 'native-ext-gemini',
    request: {
      sessionId: '-8811223344556677',
      contents: [
        {role: 'user', parts: [{text: 'Implement feature X'}]},
        {
          role: 'model',
          parts: [
            {thought: true, text: 'Official Gemini Carbon planning...'},
            {
              functionCall: {id: 'official_exit_1', name: 'exit_plan_mode', args: {plan: 'Step 1, Step 2'}},
              thoughtSignature: 'OFFICIAL_CLOUDCODE_INTERNAL_SIGNATURE_DO_NOT_FORWARD',
            },
          ],
        },
        {role: 'model', parts: [{functionResponse: {id: 'official_exit_1', name: 'exit_plan_mode', response: {ok: true}}}]},
        {role: 'user', parts: [{text: '[Handoff] Execute the plan above.'}]},
      ],
    },
  };

  const extGeminiPayload = nativePayload(
    hybridHistoryEnvelope,
    {
      alias: 'relay/gemini-2.5-flash',
      model: 'gemini-2.5-flash',
      maxInputTokens: 1048576,
      maxOutputTokens: 65536,
      maxTokensMode: 'both',
      sendPromptCacheKey: true,
    },
    {providerBaseUrl: 'https://relay.example.com/v1'},
  );
  const assistantTurn = extGeminiPayload.messages.find(m => m.role === 'assistant');
  assert.equal(assistantTurn.tool_calls[0].extra_content, undefined);
  assert.match(extGeminiPayload.prompt_cache_key, /^agy_[0-9a-f]{24}$/);
  // Deterministic across turns in the same session:
  const extGeminiPayload2 = nativePayload(
    hybridHistoryEnvelope,
    {
      alias: 'relay/gemini-2.5-flash',
      model: 'gemini-2.5-flash',
      maxInputTokens: 1048576,
      maxOutputTokens: 65536,
      maxTokensMode: 'both',
      sendPromptCacheKey: true,
    },
    {providerBaseUrl: 'https://relay.example.com/v1'},
  );
  assert.equal(extGeminiPayload.prompt_cache_key, extGeminiPayload2.prompt_cache_key);

  // 2. Context-headroom clamping prevents prompt + max_completion_tokens > context_length on heavy Executor file loops:
  const hugeToolOutput = 'x'.repeat(500_000); // ~100,000+ min tokens
  const clamped = prepareUpstreamRequest(
    {messages: [{role: 'user', content: hugeToolOutput}]},
    {model: 'deepseek-v3', maxInputTokens: 128000, maxOutputTokens: 64000, maxTokensMode: 'completion'},
  );
  assert.ok(clamped.max_completion_tokens < 30000 && clamped.max_completion_tokens >= 1024);

  // Equal context/output config (128K / 128K) leaves prompt headroom rather than requesting 100% completion:
  const equalWindow = prepareUpstreamRequest(
    {messages: [{role: 'user', content: 'short'}]},
    {model: 'gpt-5.4-mini', maxInputTokens: 128000, maxOutputTokens: 128000, maxTokensMode: 'completion'},
  );
  assert.equal(equalWindow.max_completion_tokens, 125952);

  // 3. Anthropic-via-NewAPI `cache_read_input_tokens` maps into native `cachedContentTokenCount`:
  const srv = createServer(async (_req, res) => {
    await generateNative(
      {model: 'm', request: {contents: [{role: 'user', parts: [{text: 'hi'}]}]}},
      res,
      {
        resolve: () => ({alias: 'p/claude', providerId: 'p', model: 'claude-sonnet-4-6', maxInputTokens: 200000, maxOutputTokens: 64000}),
        credentials: () => ({name: 'Mock', baseUrl: 'https://relay.example.com/v1', apiKey: 'sk-x'}),
        fetchImpl: async () =>
          new Response(
            'data: {"choices":[{"index":0,"delta":{"content":"Done"},"finish_reason":"stop"}],"usage":{"prompt_tokens":12000,"completion_tokens":100,"cache_read_input_tokens":11200}}\n\ndata: [DONE]\n\n',
            {status: 200, headers: {'Content-Type': 'text/event-stream'}},
          ),
      },
    );
  });
  await listen(srv);
  try {
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/`);
    const txt = await r.text();
    assert.match(txt, /"cachedContentTokenCount":11200/);
  } finally {
    await close(srv);
  }
});

test('2.40.0 AntigravityHubAuthProvider silent UpdateEndpointURL clobber is healed mid-turn without looping or unparking idle sessions', async () => {
  const saved = saveProvider(
    {name: 'A6Relay', baseUrl: 'https://relay.example.com/v1', apiKey: 'sk-a6'},
    {encrypt: s => `enc:${s}`},
  );
  const pid = saved.providers[0].id;
  const selectedState = selectModels([
    {
      providerId: pid,
      model: 'gpt-6.1-sol',
      maxInputTokens: 400000,
      maxOutputTokens: 128000,
      maxTokensMode: 'completion',
      allowOrchestratorExecutor: true,
      allowOrchestratorPlanner: false,
    },
  ]);
  const model = selectedState.selected[0];
  const extId = idFor(model);
  const cat = injectCatalogue(
    {
      models: {
        'gemini-4-carbon-high': {displayName: 'Gemini 4 Carbon (High)', model: 'MODEL_PLACEHOLDER_M427'},
        'gemini-pro-orchestrator-neon': {displayName: 'Orchestrator', model: 'MODEL_PLACEHOLDER_M537'},
      },
      agentModelSorts: [],
    },
    [model],
  );
  const extEnum = Number(/^MODEL_PLACEHOLDER_M(\d+)$/.exec(cat.models[extId].model)[1]) + 1000;
  const sessions = new NativeSessions({persist: false});
  sessions.setCatalogue(cat, {externalIds: [extId]});

  let externalCalls = 0;
  let clobberNotifications = 0;
  let hooksRef = null;
  let recovered;

  // Official Google ESF mock: returns 404 NOT_FOUND if an external agy-native-* model ever leaks past local proxy!
  const officialServer = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    if (req.url?.startsWith('/v1internal:loadCodeAssist')) {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({currentTier: {id: 'g1-ultra-tier'}}));
      return;
    }
    if (req.url?.startsWith('/v1internal:fetchAvailableModels')) {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({models: {'gemini-4-carbon-high': {displayName: 'Gemini 4 Carbon (High)', model: 'MODEL_PLACEHOLDER_M427'}}}));
      return;
    }
    const body = JSON.parse(raw || '{}');
    if (String(body.model || '').startsWith('agy-native-')) {
      res.writeHead(404, {'Content-Type': 'text/event-stream', Server: 'ESF'});
      res.end(JSON.stringify({error: {code: 404, message: 'Requested entity was not found.', status: 'NOT_FOUND'}}));
      return;
    }
    res.writeHead(200, {'Content-Type': 'text/event-stream'});
    res.end('data: {"response":{"candidates":[{"index":0,"content":{"role":"model","parts":[{"text":"Carbon plan"}]}}]}}\r\n\r\n');
  });
  await listen(officialServer);

  const officialUrl = `http://127.0.0.1:${officialServer.address().port}`;
  let lsEndpoint = officialUrl;

  const proxy = await startNativeProxy({
    sessions,
    upstream: officialUrl,
    inject: p => injectCatalogue(p, [model]),
    onAuthEndpointClobber: () => { clobberNotifications++; },
    generate: async (env, res) => {
      assert.equal(env.model, extId);
      externalCalls++;
      res.writeHead(200, {'Content-Type': 'text/event-stream'});
      res.end('data: {"response":{"candidates":[{"index":0,"content":{"role":"model","parts":[{"text":"Executor OK"}]},"finishReason":"STOP"}]}}\r\n\r\n');
    },
  });
  const transport = testTransport(proxy.url, officialUrl, {proxy});

  try {
    // Negative control first: sending extId directly to officialUrl returns Google ESF HTTP 404!
    const directLeak = await fetch(officialUrl + '/v1internal:streamGenerateContent?alt=sse', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({model: extId, requestType: 'agent', request: {contents: []}}),
    });
    assert.equal(directLeak.status, 404);

    const cid = 'cf1d0568-fa75-4206-b8e7-75f923f7c8fb';
    const reduxState = {
      trajectorySummaries: {summaries: {[cid]: {status: 2, notFullyIdle: true, hasActivity: true}}},
      conversation: {startingConversations: {}},
      modelSelection: {byConversation: {[cid]: {model: 1537}}},
    };

    const setUrlCalls = [];
    const origGetAuthStatus = async payload => {
      // Simulate AntigravityHubAuthProvider.UpdateEndpointURL silently resetting Go's p.endpointURL:
      lsEndpoint = officialUrl;
      return {authenticated: true, probe: payload?.probe === true};
    };

    const client = {
      setCloudCodeURL: async ({url}) => {
        lsEndpoint = url;
        setUrlCalls.push(url);
        // Simulate CodeAssistClient.SetEndpointURL -> resetCaches(refresh=true) firing 1 loadCodeAssist:
        await fetch(lsEndpoint + '/v1internal:loadCodeAssist', {method: 'POST', body: '{}'});
      },
      getCascadeModelConfigData: async () => {
        const r = await fetch(lsEndpoint + '/v1internal:fetchAvailableModels', {method: 'POST', body: '{}'});
        const catalogue = await r.json();
        return {clientModelConfigs: Object.entries(catalogue.models).map(([modelId, entry]) => ({
          modelId, modelOrAlias:{choice:{value: Number(entry.model.split('_M').at(-1)) + 1000}},
        }))};
      },
      getAuthStatus: origGetAuthStatus,
      sendUserCascadeMessage: async () => ({ok: true}),
    };

    const host = {
      fetch: async (url, req) => {
        if (url.endsWith('/health')) return new Response('{}');
        if (url.includes('/api/native-transport-')) return transport(url, req);
        if (url.endsWith('/api/native-can-park')) {
          const idle = !host.__agyNativeModelHooks?.hasRunningExternalCascade?.();
          return new Response(JSON.stringify({canPark: idle}), {status: 200});
        }
        return new Response(JSON.stringify(sessions.pin(JSON.parse(req.body))), {status: 200});
      },
    };

    installNativeRequestHooks(host, client, {
      config: {
        clientModelConfigs: [
          {modelId: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)', modelOrAlias: {choice: {value: 1427}}},
          {modelId: 'gemini-pro-orchestrator-neon', label: 'Orchestrator', modelOrAlias: {choice: {value: 1537}}},
          {modelId: extId, label: 'gpt-6.1-sol', modelOrAlias: {choice: {value: extEnum}}},
        ],
      },
      externalIds: [extId],
      executorIds: [extId],
      plannerIds: [],
      externalSessionHashes: [],
      managerUrl: 'http://127.0.0.1:19992',
      managerToken: 'tok',
      nativeUrl: proxy.url,
      officialUrl,
      parked: true,
      store: {getState: () => reduxState},
      prefsProvider: {getState: () => ({getPrefValue: k => (k === 'orchestratorExecutorModel' ? extEnum : 1427)})},
    });
    hooksRef = host.__agyNativeModelHooks;

    // 1. A single resetCaches refresh inside a real setter does not self-trigger.
    await client.sendUserCascadeMessage({
      cascadeId: cid,
      cascadeConfig: {plannerConfig: {planModel: 1427, planExecuteConfig: {executionModel: extEnum}}},
    });
    assert.equal(lsEndpoint, proxy.url);
    assert.equal(clobberNotifications, 0, 'resetCaches loadCodeAssist after setCloudCodeURL must not self-trigger');

    // 2. Simulate 6-minute background ValidateAndOnboardAccount mid-Carbon-stream:
    //    First hits /v1internal:loadCodeAssist on lsEndpoint (proxy.url), then silently resets lsEndpoint = officialUrl!
    const bgResp = await fetch(lsEndpoint + '/v1internal:loadCodeAssist', {method: 'POST', body: '{}'});
    assert.equal(bgResp.status, 200);
    lsEndpoint = officialUrl; // AntigravityHubAuthProvider.UpdateEndpointURL silent clobber!
    assert.equal(clobberNotifications, 1, 'unexpected background refresh notifies exactly once');
    recovered = await hooksRef.reassertNativeEndpoint();
    assert.equal(recovered, true);
    assert.equal(clobberNotifications, 1);
    assert.equal(lsEndpoint, proxy.url, 'lsEndpoint is healed back to local proxy without looping');

    // 3. Carbon Planner calls exit_plan_mode -> Executor sends model: extId to lsEndpoint -> 200 OK (NOT 404!):
    const execResp = await fetch(lsEndpoint + '/v1internal:streamGenerateContent?alt=sse', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({model: extId, requestType: 'agent', request: {sessionId: sessionHash(cid), contents: []}}),
    });
    assert.equal(execResp.status, 200);
    assert.equal(externalCalls, 1);

    // 4. Renderer focus check calls client.getAuthStatus while session is active -> return value returns immediately without blocking, marks stale, and background re-assert heals clobber:
    const authRes = await client.getAuthStatus({probe: true});
    assert.deepEqual(authRes, {authenticated: true, probe: true});
    await hooksRef.reassertNativeEndpoint();
    assert.equal(clobberNotifications, 1, 'auth-triggered write also consumes only its own echo');
    assert.equal(lsEndpoint, proxy.url);

    // 5. Out-of-band drift after the 60s reuse window is also healed by activateNative() on next user send:
    lsEndpoint = officialUrl;
    hooksRef.lastEndpointAssertAt = Date.now() - 61000;
    await client.sendUserCascadeMessage({
      cascadeId: cid,
      cascadeConfig: {plannerConfig: {planModel: 1427, planExecuteConfig: {executionModel: extEnum}}},
    });
    assert.equal(lsEndpoint, proxy.url);

    // 6. Negative control: once idle & parked, client.getAuthStatus does NOT unpark or call setCloudCodeURL(proxy.url):
    reduxState.trajectorySummaries.summaries[cid] = {status: 1, notFullyIdle: false, hasActivity: false, waitingSteps: []};
    hooksRef.lastExternalSendAt = Date.now() - 10000;
    assert.equal(await hooksRef.parkIfIdle(), true);
    assert.equal(lsEndpoint, officialUrl);
    setUrlCalls.length = 0;
    const idleAuth = await client.getAuthStatus({probe: false});
    assert.deepEqual(idleAuth, {authenticated: true, probe: false});
    assert.deepEqual(setUrlCalls, []);

    // 7. Dispose cleanly unwraps getAuthStatus:
    hooksRef.dispose();
    assert.equal(client.getAuthStatus, origGetAuthStatus);
  } finally {
    await proxy.close();
    await close(officialServer);
  }
});

test('2.40.0 per-conversation orchestratorByConversation override, array startingConversations/forkingCascadeIds, pendingWorking, externalSummaries, sendAgentMessage and selfAssignLicense work with positive and negative controls', async () => {
  const saved = saveProvider(
    {name: 'ConvOverrideRelay', baseUrl: 'https://relay.example.com/v1', apiKey: 'sk-conv'},
    {encrypt: s => `enc:${s}`},
  );
  const pid = saved.providers[0].id;
  const selectedState = selectModels([
    {
      providerId: pid,
      model: 'gpt-6.1-sol',
      maxInputTokens: 400000,
      maxOutputTokens: 128000,
      maxTokensMode: 'completion',
      allowOrchestratorExecutor: true,
      allowOrchestratorPlanner: true,
    },
  ]);
  const model = selectedState.selected[0];
  const extId = idFor(model);
  const cat = injectCatalogue(
    {
      models: {
        'gemini-4-carbon-high': {displayName: 'Gemini 4 Carbon (High)', model: 'MODEL_PLACEHOLDER_M427'},
        'gemini-4-hydrogen-high': {displayName: 'Gemini 4 Hydrogen (High)', model: 'MODEL_PLACEHOLDER_M525'},
        'gemini-pro-orchestrator': {displayName: 'Orchestrator', model: 'MODEL_PLACEHOLDER_M667'},
      },
      agentModelSorts: [],
    },
    [model],
  );
  const extEnum = Number(/^MODEL_PLACEHOLDER_M(\d+)$/.exec(cat.models[extId].model)[1]) + 1000;
  const sessions = new NativeSessions({persist: false});
  sessions.setCatalogue(cat, {externalIds: [extId]});

  const officialUrl = 'https://daily-cloudcode-pa.googleapis.com';
  const nativeUrl = 'http://127.0.0.1:29999/native/testprefix';
  let lsEndpoint = officialUrl;
  let globalPlanPref = 1427; // Official Carbon
  let globalExecPref = 1525; // Official Hydrogen

  const convExtPlanCid = 'conv-ext-plan-1111-2222-333333333333';
  const convOffPlanCid = 'conv-off-plan-4444-5555-666666666666';
  const subExtChildCid = 'sub-ext-child-7777-8888-999999999999';

  const reduxState = {
    trajectorySummaries: {
      summaries: {},
      externalSummaries: {},
      pendingWorking: {},
    },
    conversation: {
      startingConversations: [],
      forkingCascadeIds: [],
    },
    modelSelection: {
      byConversation: {
        [convExtPlanCid]: {model: 1667},
        [convOffPlanCid]: {model: 1667},
      },
      orchestratorByConversation: {
        [convExtPlanCid]: extEnum,
      },
    },
  };

  const agentMessages = [];
  const origSelfAssign = async req => {
    lsEndpoint = officialUrl;
    return {assigned: true, tier: req?.tier || 'ultra'};
  };
  const origSendAgentMsg = async req => {
    agentMessages.push(req.recipient);
    return {delivered: true};
  };

  const client = {
    setCloudCodeURL: async ({url}) => {
      lsEndpoint = url;
    },
    getCascadeModelConfigData: async () => ({clientModelConfigs: [{modelId:extId,modelOrAlias:{choice:{value:extEnum}}}]}),
    sendUserCascadeMessage: async () => ({ok: true}),
    handleCascadeUserInteraction: async () => ({ok: true}),
    sendAgentMessage: origSendAgentMsg,
    selfAssignLicense: origSelfAssign,
  };

  const pins = [];
  const transport = testTransport(nativeUrl, officialUrl);
  const host = {
    fetch: async (url, req) => {
      if (url.endsWith('/health')) return new Response('{}');
      if (url.includes('/api/native-transport-')) return transport(url,req);
      if (url.endsWith('/api/native-can-park')) {
        const idle = !host.__agyNativeModelHooks?.hasRunningExternalCascade?.();
        return new Response(JSON.stringify({canPark: idle}), {status: 200});
      }
      const body = JSON.parse(req.body);
      pins.push(body);
      return new Response(JSON.stringify(sessions.pin(body)), {status: 200});
    },
  };

  installNativeRequestHooks(host, client, {
    config: {
      clientModelConfigs: [
        {modelId: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)', modelOrAlias: {choice: {value: 1427}}},
        {modelId: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)', modelOrAlias: {choice: {value: 1525}}},
        {modelId: 'gemini-pro-orchestrator', label: 'Orchestrator', modelOrAlias: {choice: {value: 1667}}},
        {modelId: extId, label: 'gpt-6.1-sol', modelOrAlias: {choice: {value: extEnum}}},
      ],
    },
    externalIds: [extId],
    executorIds: [extId],
    plannerIds: [extId],
    externalSessionHashes: [],
    managerUrl: 'http://127.0.0.1:19993',
    managerToken: 'tok',
    nativeUrl,
    officialUrl,
    parked: true,
    store: {getState: () => reduxState},
    prefsProvider: {
      getState: () => ({
        getPrefValue: k => (k === 'orchestratorModel' ? globalPlanPref : k === 'orchestratorExecutorModel' ? globalExecPref : 0),
      }),
    },
  });
  const hooks = host.__agyNativeModelHooks;

  // 1. Positive control: Global prefs are BOTH Official (Carbon + Hydrogen), but chat popup set orchestratorByConversation[convExtPlanCid] = extEnum.
  //    Resuming via 2.40.0 sendAgentMessage({recipient}) must activate nativeUrl and pin convExtPlanCid to extId!
  const resolvedExt = hooks.resolveExternalCascade(convExtPlanCid);
  assert.equal(resolvedExt.external, true);
  assert.equal(resolvedExt.model?.id, extId);
  await client.sendAgentMessage({recipient: convExtPlanCid, content: 'Resume after plugin card'});
  assert.equal(lsEndpoint, nativeUrl);
  assert.deepEqual(agentMessages, [convExtPlanCid]);
  assert.equal(pins.at(-1)?.cascadeId, convExtPlanCid);
  assert.equal(pins.at(-1)?.modelId, extId);

  // 2. Positive control: selfAssignLicense returns without blocking while marking endpointStale and healing clobber in background:
  const lic = await client.selfAssignLicense({tier: 'pro'});
  assert.deepEqual(lic, {assigned: true, tier: 'pro'});
  await hooks.reassertNativeEndpoint();
  assert.equal(lsEndpoint, nativeUrl);

  // 3. Positive controls for 2.40.0 array startingConversations, forkingCascadeIds, pendingWorking, and externalSummaries blocking premature park:
  hooks.lastExternalSendAt = Date.now() - 20000;
  reduxState.conversation.startingConversations = [convExtPlanCid];
  assert.equal(await hooks.parkIfIdle(), false, 'array startingConversations must block premature park');
  reduxState.conversation.startingConversations = [];

  reduxState.conversation.forkingCascadeIds = [{cascadeId: convExtPlanCid}];
  assert.equal(await hooks.parkIfIdle(), false, 'array forkingCascadeIds must block premature park');
  reduxState.conversation.forkingCascadeIds = [];

  reduxState.trajectorySummaries.pendingWorking = {[convExtPlanCid]: true};
  assert.equal(await hooks.parkIfIdle(), false, 'pendingWorking optimistic turn must block premature park');
  reduxState.trajectorySummaries.pendingWorking = {};

  reduxState.trajectorySummaries.externalSummaries = {
    [subExtChildCid]: {
      status: 2,
      notFullyIdle: true,
      trajectoryMetadata: {parentConversationId: convExtPlanCid},
    },
  };
  assert.equal(await hooks.parkIfIdle(), false, 'active child in externalSummaries must block premature park');
  reduxState.trajectorySummaries.externalSummaries = {};

  // Now completely idle -> parks to officialUrl:
  assert.equal(await hooks.parkIfIdle(), true);
  assert.equal(lsEndpoint, officialUrl);

  // 4. Negative control: Global orchestratorModel is External (extEnum) + Global Executor is Official (1525),
  //    while chat popup explicitly overrode convOffPlanCid to Official Carbon (1427) in orchestratorByConversation!
  globalPlanPref = extEnum;
  globalExecPref = 1525;
  reduxState.modelSelection.orchestratorByConversation[convOffPlanCid] = 1427;
  assert.equal(hooks.resolveExternalCascade(convOffPlanCid).external, false);
  // Array startingConversations with Official-overridden conversation must NOT count as running external:
  reduxState.conversation.startingConversations = [convOffPlanCid];
  assert.equal(hooks.hasRunningExternalCascade(), false);
  reduxState.conversation.startingConversations = [];
  // sendAgentMessage on convOffPlanCid stays parked on officialUrl:
  await client.sendAgentMessage({recipient: convOffPlanCid, content: 'Official auto-resume'});
  assert.equal(lsEndpoint, officialUrl);

  // 5. Clean dispose unwraps both sendAgentMessage and selfAssignLicense:
  hooks.dispose();
  assert.equal(client.sendAgentMessage, origSendAgentMsg);
  assert.equal(client.selfAssignLicense, origSelfAssign);
});
