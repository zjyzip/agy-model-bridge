import test from 'node:test';
import {testTransport} from './helpers/transport.mjs';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {gzipSync} from 'node:zlib';

const temp = mkdtempSync(join(tmpdir(), 'agy-v1-opt-'));
process.env.AGY_MODEL_BRIDGE_TEST_ROOT = temp;

const {
  saveProvider,
  provider,
  removeProvider,
  selectModels,
  clearSecretCache,
  atomicJson,
} = await import('../lib/store.mjs');
const {
  extractUpstreamCapabilities,
  suggestModelDefaults,
  discover,
  testModel,
  testStream,
} = await import('../lib/provider.mjs');
const {prepareUpstreamRequest} = await import('../lib/gateway.mjs');
const {injectCatalogue,idFor,nativePayload,generateNative} = await import('../lib/native-protocol.mjs');
const {mergeNativeModelState,accountStateFingerprint,accountReferencesIdentical} = await import('../lib/native-model-state.mjs');
const {refreshNativeModelEndpoint} = await import('../lib/native-model-refresh.mjs');
const {resolveUserStatusReducer} = await import('../lib/native-host.mjs');
const {isUserStatusSlice} = await import('../lib/native-renderer.mjs');
const {startNativeProxy} = await import('../lib/native-proxy.mjs');
const {installNativeRequestHooks} = await import('../lib/native-request-hooks.mjs');
const {createSidecarProxyServer} = await import('../sidecars/manager/main.mjs');

const listen = s => new Promise(r => s.listen(0, '127.0.0.1', r));
const close = s => new Promise(r => {
  s.closeAllConnections();
  s.close(r);
});

test('in-memory credential cache avoids repeated decrypt calls and invalidates on update or delete', () => {
  clearSecretCache();
  let encryptCalls = 0;
  let decryptCalls = 0;
  const saved = saveProvider(
    {name: 'CacheTest', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-initial-secret'},
    {encrypt: plain => `enc:${++encryptCalls}:${plain}`},
  );
  const id = saved.providers[0].id;
  clearSecretCache(); // Force cold read from disk first.

  const decrypt = cipher => {
    decryptCalls++;
    return cipher.split(':').slice(2).join(':');
  };
  assert.equal(provider(id, {decrypt}).apiKey, 'sk-initial-secret');
  assert.equal(provider(id, {decrypt}).apiKey, 'sk-initial-secret');
  assert.equal(provider(id, {decrypt}).apiKey, 'sk-initial-secret');
  assert.equal(decryptCalls, 1);

  // Rotating key refreshes cache immediately.
  saveProvider(
    {id, name: 'CacheTest', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-rotated-secret'},
    {encrypt: plain => `enc:${++encryptCalls}:${plain}`},
  );
  assert.equal(provider(id, {decrypt}).apiKey, 'sk-rotated-secret');
  assert.equal(decryptCalls, 1);

  removeProvider(id);
  assert.throws(() => provider(id, {decrypt}), /连接不存在/);
});

test('model context and output remove 256K ceiling, support 1M-2M+ windows, and reject invalid bounds', () => {
  const s = saveProvider(
    {name: 'Frontier', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-frontier'},
    {encrypt: plain => `enc:${plain}`},
  );
  const pid = s.providers.at(-1).id;
  const updated = selectModels([
    {
      providerId: pid,
      model: 'custom-long-context',
      maxInputTokens: 2097152,
      maxOutputTokens: 65536,
      supportsImages: true,
      maxTokensMode: 'both',
      configSource: 'upstream',
    },
    {
      providerId: pid,
      model: 'gpt-5-reasoning',
      maxInputTokens: 400000,
      maxOutputTokens: 128000,
      maxTokensMode: 'completion',
      includeUsage: true,
    },
    {
      providerId: pid,
      model: 'equal-window-model',
      maxInputTokens: 128000,
      maxOutputTokens: 128000,
      maxTokensMode: 'omit',
    },
  ]);
  assert.equal(updated.selected.length, 3);
  assert.equal(updated.selected[0].maxInputTokens, 2097152);
  assert.equal(updated.selected[0].supportsImages, true);
  assert.equal(updated.selected[1].maxTokensMode, 'completion');
  assert.equal(updated.selected[1].maxTokensCompat, false);

  // Negative controls: below minimum or output > context must fail.
  assert.throws(
    () => selectModels([{providerId: pid, model: 'too-small', maxInputTokens: 512, maxOutputTokens: 64}]),
    /上下文窗口/,
  );
  assert.throws(
    () => selectModels([{providerId: pid, model: 'inverted', maxInputTokens: 32768, maxOutputTokens: 65536}]),
    /不超过上下文窗口/,
  );
});

test('discover extracts upstream context, output and vision metadata and syncs catalogue 1-to-1', async () => {
  const mockFetch = async url => {
    if (String(url).endsWith('/models')) {
      return new Response(
        JSON.stringify({
          data: [
            {
              id: 'vendor/custom-1m-vl',
              context_length: 1048576,
              top_provider: {max_completion_tokens: 65536},
              architecture: {input_modalities: ['text', 'image']},
              supported_parameters: ['reasoning_effort', 'tools'],
            },
            {id: 'claude-sonnet-4-6'},
          ],
        }),
        {status: 200, headers: {'Content-Type': 'application/json'}},
      );
    }
    return new Response('{}', {status: 404});
  };
  const d = await discover('mock', {
    credentials: () => ({id: 'mock', name: 'Mock', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test'}),
    fetchImpl: mockFetch,
  });
  const customMeta = d.metadata['vendor/custom-1m-vl'];
  assert.equal(customMeta.detectedContextTokens, 1048576);
  assert.equal(customMeta.detectedOutputTokens, 65536);
  assert.equal(customMeta.detectedSupportsImages, true);
  assert.equal(customMeta.suggested.configSource, 'upstream');

  const claudeSug = d.metadata['claude-sonnet-4-6'].suggested;
  assert.equal(claudeSug.maxInputTokens, 200000);
  assert.equal(claudeSug.maxOutputTokens, 64000);
  assert.equal(claudeSug.supportsImages, true);
  assert.equal(claudeSug.configSource, 'preset');

  // Verify native catalogue syncs 1M context, vision MIME types, and thinking via extraParams.
  const injected = injectCatalogue(
    {models: {official: {model: 'MODEL_PLACEHOLDER_M1200'}}},
    [
      {
        providerId: 'mock',
        alias: 'mock/custom-1m-vl',
        model: 'vendor/custom-1m-vl',
        maxInputTokens: 1048576,
        maxOutputTokens: 65536,
        supportsImages: true,
        reasoningEffort: 'off',
        extraParams: {enable_thinking: true},
      },
    ],
  );
  const entry = injected.models[idFor({alias: 'mock/custom-1m-vl'})];
  assert.equal(entry.maxTokens, 1048576);
  assert.equal(entry.maxOutputTokens, 65536);
  assert.equal(entry.supportsImages, true);
  assert.equal(entry.supportsThinking, true);
  assert.equal(entry.supportedMimeTypes['image/png'], true);
});

test('prepareUpstreamRequest respects completion-only, legacy-only, both and omit token modes', () => {
  const base = {messages: [{role: 'user', content: 'hi'}], max_tokens: 99999};
  const completionOnly = prepareUpstreamRequest(base, {model: 'o3', maxOutputTokens: 32768, maxTokensMode: 'completion'});
  assert.equal(completionOnly.max_completion_tokens, 32768);
  assert.equal(completionOnly.max_tokens, undefined);

  const legacyOnly = prepareUpstreamRequest(base, {model: 'legacy', maxOutputTokens: 8192, maxTokensMode: 'max_tokens'});
  assert.equal(legacyOnly.max_tokens, 8192);
  assert.equal(legacyOnly.max_completion_tokens, undefined);

  const omitted = prepareUpstreamRequest(base, {model: 'auto', maxOutputTokens: 8192, maxTokensMode: 'omit'});
  assert.equal(omitted.max_tokens, undefined);
  assert.equal(omitted.max_completion_tokens, undefined);

  const native = nativePayload(
    {model: 'x', request: {contents: [{role: 'user', parts: [{text: 'hi'}]}], generationConfig: {maxOutputTokens: 4096}}},
    {model: 'o3', maxOutputTokens: 32768, maxTokensMode: 'completion', includeUsage: true},
  );
  assert.equal(native.max_completion_tokens, 4096);
  assert.equal(native.max_tokens, undefined);
  assert.deepEqual(native.stream_options, {include_usage: true});
});

test('generateNative retries refused connections and surfaces detailed HTTP errors', async () => {
  const model = {alias: 'p/m', providerId: 'p', model: 'm', maxInputTokens: 128000, maxOutputTokens: 8192, maxTokensMode: 'completion'};
  let attempts = 0;
  const app = createServer(async (req, res) => {
    const mode = req.url;
    await generateNative(
      {model: 'test', request: {contents: [{role: 'user', parts: [{text: 'hi'}]}]}},
      res,
      {
        resolve: () => model,
        credentials: () => ({name: 'mock', baseUrl: 'https://provider.test/v1', apiKey: 'sk-only'}),
        retryDelay: 5,
        fetchImpl: async () => {
          if (mode === '/retry') {
            attempts++;
            if (attempts < 3) {
              const err = new TypeError('fetch failed');
              err.cause = {code: 'ECONNREFUSED', message: 'connection refused'};
              throw err;
            }
            return new Response(
              'data: {"choices":[{"index":0,"delta":{"content":"Recovered"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
              {status: 200, headers: {'Content-Type': 'text/event-stream'}},
            );
          }
          return new Response(JSON.stringify({error: {message: 'Unsupported parameter: reasoning_effort'}}), {
            status: 400,
            headers: {'Content-Type': 'application/json'},
          });
        },
      },
    );
  });
  await listen(app);
  try {
    const ok = await fetch(`http://127.0.0.1:${app.address().port}/retry`);
    assert.equal(ok.status, 200);
    assert.equal(attempts, 3);
    assert.match(await ok.text(), /Recovered/);

    const bad = await fetch(`http://127.0.0.1:${app.address().port}/error`);
    assert.equal(bad.status, 400);
    const errJson = await bad.json();
    assert.match(errJson.error.message, /Unsupported parameter: reasoning_effort/);
  } finally {
    await close(app);
  }
});

test('account state prototype, object references and dynamic RTK reducer discovery remain strictly isolated', async () => {
  class ProtoStatus {
    get isProtoInstance() {
      return true;
    }
  }
  const tier = {id: 'standard-tier', upgradeUri: 'https://official.example'};
  const syncState = {lastSyncedAt: '2026-11-28T15:00:00Z', credits: 500n};
  const current = Object.assign(new ProtoStatus(), {
    $typeName: 'exa.UserStatus',
    userTier: tier,
    syncState,
    cascadeModelConfigData: {clientModelConfigs: [{modelId: 'official'}], defaultOverrideModelConfig: {id: 'def'}},
  });

  const merged = mergeNativeModelState(current, {clientModelConfigs: [{modelId: 'official'}, {modelId: 'agy-native-1'}]});
  assert.equal(merged.isProtoInstance, true);
  assert.equal(merged.userTier, tier);
  assert.equal(merged.syncState, syncState);
  assert.equal(accountReferencesIdentical(current, merged), true);
  assert.equal(accountStateFingerprint(current), accountStateFingerprint(merged));

  const reducer = {
    name: 'userStatus',
    reducer: (state = current) => state,
    actions: {setUserStatus: Object.assign(payload => ({type: 'userStatus/setUserStatus', payload}), {type: 'userStatus/setUserStatus'})},
  };
  const store = {getState: () => ({userStatus: current}), dispatch() {throw new Error('discovery must not dispatch')}};
  assert.equal(isUserStatusSlice(reducer), true);
  assert.equal(resolveUserStatusReducer(store, reducer), reducer);
  assert.equal(resolveUserStatusReducer(store, null, [reducer]), reducer);
  assert.equal(resolveUserStatusReducer(store, null, [reducer, {...reducer}]), null);
  assert.equal(isUserStatusSlice({name: 'userStatus', actions: reducer.actions}), false);

  // Negative control: if a reducer clones an account sub-object (breaking reference identity), refresh reverts!
  let badState = {userStatus: current};
  const badStore = {
    getState: () => badState,
    dispatch: action => {
      if (action.payload === current) {
        badState = {userStatus: action.payload};
      } else {
        badState = {userStatus: {...action.payload, userTier: {...action.payload.userTier}}};
      }
    },
  };
  const calls = [];
  await assert.rejects(
    refreshNativeModelEndpoint({
      client: {
        setCloudCodeURL: async v => calls.push(v.url),
        getCascadeModelConfigData: async () => ({clientModelConfigs: [{modelId: 'official'}, {modelId: 'agy-native-1'}]}),
      },
      core: {cloudCodeService: {getAvailableModels: async () => ({models: {official: {}, 'agy-native-1': {}}})}},
      store: badStore,
      reducer: {actions: {setUserStatus: payload => ({payload})}},
      cache: null,
      endpoint: 'http://127.0.0.1:9/native/x',
      restoreEndpoint: 'https://daily-cloudcode-pa.googleapis.com',
      merge: mergeNativeModelState,
      fingerprint: accountStateFingerprint,
      externalIds: ['agy-native-1'],
    }),
    /账号状态保护检查失败/,
  );
  assert.equal(badStore.getState().userStatus, current);
  assert.deepEqual(calls, ['http://127.0.0.1:9/native/x', 'https://daily-cloudcode-pa.googleapis.com']);
});

test('proxy passes non-v1internal official sync routes and untouched 0-external catalogue byte-for-byte', async () => {
  const compressedCatalogue = gzipSync(Buffer.from(JSON.stringify({models: {official: {model: 'MODEL_PLACEHOLDER_M1'}}})));
  let lastPath = '';
  const official = createServer((req, res) => {
    lastPath = req.url;
    if (req.url === '/v1internal:fetchAvailableModels') {
      res.writeHead(200, {'Content-Type': 'application/json', 'Content-Encoding': 'gzip', ETag: '"keep-etag"'});
      return res.end(compressedCatalogue);
    }
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end('{"synced":true}');
  });
  await listen(official);
  const proxy = await startNativeProxy({
    upstream: `http://127.0.0.1:${official.address().port}`,
    inject: x => x, // 0 external models added
  });
  try {
    const syncRes = await fetch(proxy.url + '/v1/userinfo:sync', {method: 'POST', body: '{}'});
    assert.equal(syncRes.status, 200);
    assert.equal(lastPath, '/v1/userinfo:sync');

    const catRes = await fetch(proxy.url + '/v1internal:fetchAvailableModels', {method: 'POST', body: '{}'});
    assert.equal(catRes.status, 200);
    assert.equal(catRes.headers.get('etag'), '"keep-etag"');

    const traversal = await fetch(proxy.url + '/v1/../secret', {method: 'POST', body: '{}'});
    assert.equal(traversal.status, 404);
  } finally {
    await proxy.close();
    await close(official);
  }
});

test('request hooks preserve externalSessions across reinstalls and handle object requestedModel', async () => {
  const pins = [];
  const client = {
    startCascade: async () => ({cascadeId: '22222222-2222-2222-2222-222222222222'}),
    sendUserCascadeMessage: async () => ({ok: true}),
    setCloudCodeURL: async () => {},
  };
  const transport = testTransport('http://127.0.0.1:2/native/abc');
  const host = {
    fetch: async (_url, req) => {
      if(_url.endsWith('/health'))return new Response('{}');
      if(_url.includes('/api/native-transport-'))return transport(_url,req);
      const b = JSON.parse(req.body);
      pins.push(b);
      const isExt = b.modelEnum === 2201;
      return new Response(JSON.stringify({external: isExt, modelId: isExt ? 'agy-native-x' : null}), {status: 200});
    },
  };
  const opts = {
    config: {
      clientModelConfigs: [
        {modelId: 'official', modelOrAlias: {choice: {value: 1400}}},
        {modelId: 'agy-native-x', modelOrAlias: {choice: {value: 2201}}},
      ],
    },
    externalIds: ['agy-native-x'],
    managerUrl: 'http://127.0.0.1:1',
    managerToken: 'tok',
    nativeUrl: 'http://127.0.0.1:2/native/abc',
  };
  installNativeRequestHooks(host, client, opts);
  await client.startCascade({requestedModel: {choice: {value: 2201}}});
  assert.equal(pins.length, 1);
  assert.equal(host.__agyNativeModelHooks.externalSessions.has('22222222-2222-2222-2222-222222222222'), true);

  // Reinstall with new client wrapper check preserves session tracking:
  host.__agyNativeModelHooks.version = 3;
  installNativeRequestHooks(host, client, opts);
  assert.equal(host.__agyNativeModelHooks.externalSessions.has('22222222-2222-2222-2222-222222222222'), true);
});

test('live probe helpers verify chat, tools and stream using model token mode', async () => {
  atomicJson(join(temp, 'connections.json'), {
    providers: [{id: 'p1', name: 'Mock', baseUrl: 'https://api.example.com/v1'}],
    selected: [{providerId: 'p1', model: 'o3-pro', alias: 'p1/o3-pro', maxInputTokens: 200000, maxOutputTokens: 64000, maxTokensMode: 'completion'}],
  });
  let step = 0;
  const mockFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    assert.equal(body.max_tokens, undefined);
    assert.equal(body.max_completion_tokens, 512);
    if (body.stream) {
      return new Response('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: {'Content-Type': 'text/event-stream'},
      });
    }
    if (body.tools && step++ === 0) {
      return new Response(
        JSON.stringify({
          choices: [{message: {role: 'assistant', tool_calls: [{id: 'c1', type: 'function', function: {name: 'bridge_probe', arguments: '{"value":"ok"}'}}]}}],
        }),
        {status: 200},
      );
    }
    return new Response(JSON.stringify({choices: [{message: {role: 'assistant', content: 'OK'}}]}), {status: 200});
  };
  const creds = () => ({id: 'p1', name: 'Mock', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-probe'});
  assert.equal((await testModel({providerId: 'p1', model: 'o3-pro', kind: 'chat'}, {fetchImpl: mockFetch, credentials: creds})).ok, true);
  assert.equal((await testModel({providerId: 'p1', model: 'o3-pro', kind: 'tools'}, {fetchImpl: mockFetch, credentials: creds})).ok, true);
  assert.equal((await testStream({providerId: 'p1', model: 'o3-pro'}, {fetchImpl: mockFetch, credentials: creds})).ok, true);
});

test('sidecar web proxy accepts plugin:// custom protocol host headers and enforces X-Sidecar-Token on POST', async () => {
  const daemon = createServer((req, res) => {
    if (req.headers['x-bridge-token'] !== 'daemon-secret') {
      res.writeHead(401, {'Content-Type': 'application/json'});
      return res.end('{"error":"bad-bridge-token"}');
    }
    res.writeHead(200, {'Content-Type': 'application/json', 'Content-Security-Policy': "default-src 'self'"});
    res.end(JSON.stringify({ok: true, path: req.url}));
  });
  await listen(daemon);
  const sidecar = createSidecarProxyServer({
    token: 'sidecar-ui-secret',
    getRuntime: async () => ({port: daemon.address().port, token: 'daemon-secret'}),
  });
  await listen(sidecar);
  try {
    // Simulate Electron custom scheme plugin://agy-model-bridge--manager-50105/ GET:
    const getRes = await new Promise((resolve, reject) => {
      const req = createServer; // unused
      import('node:http').then(({request}) => {
        const r = request(
          `http://127.0.0.1:${sidecar.address().port}/?token=sidecar-ui-secret`,
          {method: 'GET', headers: {Host: 'agy-model-bridge--manager-50105'}},
          inc => {
            let b = '';
            inc.on('data', c => (b += c));
            inc.on('end', () => resolve({status: inc.statusCode, headers: inc.headers, body: b}));
          },
        );
        r.on('error', reject);
        r.end();
      });
    });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers['content-security-policy'], undefined);

    // POST without sidecar token fails 401; with token succeeds 200:
    const unauth = await fetch(`http://127.0.0.1:${sidecar.address().port}/api/state`, {method: 'POST', body: '{}'});
    assert.equal(unauth.status, 401);
    const auth = await fetch(`http://127.0.0.1:${sidecar.address().port}/api/state`, {
      method: 'POST',
      headers: {'X-Sidecar-Token': 'sidecar-ui-secret', 'Content-Type': 'application/json'},
      body: '{}',
    });
    assert.equal(auth.status, 200);
  } finally {
    await close(sidecar);
    await close(daemon);
  }
});

test.after(() => rmSync(temp, {recursive: true, force: true}));
