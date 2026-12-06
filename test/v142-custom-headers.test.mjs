import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync, rmSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const temp = mkdtempSync(join(tmpdir(), 'agy-v142-headers-'));
process.env.AGY_MODEL_BRIDGE_TEST_ROOT = temp;

const {
  saveProvider,
  provider,
  selectModels,
  validateUserAgent,
  validateCustomHeaders,
} = await import('../lib/store.mjs');
const {buildProtocolEndpointAndHeaders, buildProviderRequestHeaders} = await import('../lib/protocols.mjs');
const {discover, testModel, testStream} = await import('../lib/provider.mjs');
const {generateNative} = await import('../lib/native-protocol.mjs');
const {createGatewayServer} = await import('../lib/gateway.mjs');
const {startNativeProxy} = await import('../lib/native-proxy.mjs');
const {pluginDir} = await import('../lib/runtime.mjs');

test.after(() => rmSync(temp, {recursive: true, force: true}));

test('validateUserAgent and validateCustomHeaders accept valid gateway headers and block injection or protected keys', () => {
  assert.equal(validateUserAgent(undefined), '');
  assert.equal(validateUserAgent('   '), '');
  assert.equal(validateUserAgent('  Mozilla/5.0 (Windows NT 10.0; Win64; x64)  '), 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)');
  assert.throws(() => validateUserAgent('Bad\r\nHeader: 1'), /ASCII/);
  assert.throws(() => validateUserAgent('非ASCII标识'), /ASCII/);
  assert.throws(() => validateUserAgent('x'.repeat(257)), /256/);

  assert.deepEqual(validateCustomHeaders(''), {});
  assert.deepEqual(
    validateCustomHeaders('{"anthropic-beta":" context-1m-2025-08-07 ","HTTP-Referer":"https://example.com"}'),
    {'anthropic-beta': 'context-1m-2025-08-07', 'HTTP-Referer': 'https://example.com'},
  );
  assert.throws(() => validateCustomHeaders('["not-object"]'), /JSON 对象/);
  assert.throws(() => validateCustomHeaders({'x-test': '1', 'X-Test': '2'}), /重复字段/);
  assert.throws(() => validateCustomHeaders({'Bad_Underscore': '1'}), /格式无效/);
  assert.throws(() => validateCustomHeaders({'X-Inject': 'ok\r\nEvil: 1'}), /ASCII/);

  for (const forbidden of [
    'Authorization',
    'authorization',
    'x-api-key',
    'X-API-Key',
    'api-key',
    'Cookie',
    'Set-Cookie',
    'Host',
    'Content-Length',
    'Content-Type',
    'Accept',
    'X-Goog-Api-Key',
    'x-google-internal',
    'x-codeium-csrf-token',
    'x-antigravity-session',
    'X-Bridge-Token',
    'X-Sidecar-Token',
  ]) {
    assert.throws(() => validateCustomHeaders({[forbidden]: 'evil'}), /受保护或保留字段/, forbidden);
  }
});

test('provider and model custom headers merge with model precedence while keeping auth pinned across all third-party paths', async () => {
  const saved = saveProvider(
    {
      name: 'ShieldedRelay',
      baseUrl: 'https://relay.example/v1',
      apiKey: 'sk-real-provider-secret',
      userAgent: 'Mozilla/5.0 CustomRelayClient/1.0',
      customHeaders: {'HTTP-Referer': 'https://app.example', 'X-Shared': 'from-provider'},
    },
    {encrypt: s => `enc:${s}`},
  );
  const pid = saved.providers[0].id;
  assert.equal(saved.providers[0].userAgent, 'Mozilla/5.0 CustomRelayClient/1.0');
  assert.deepEqual(saved.providers[0].customHeaders, {'HTTP-Referer': 'https://app.example', 'X-Shared': 'from-provider'});

  // Updating name without passing userAgent/customHeaders preserves stored headers.
  saveProvider({id: pid, name: 'ShieldedRelay', baseUrl: 'https://relay.example/v1', apiKey: ''}, {encrypt: s => `enc:${s}`});
  const creds = provider(pid, {decrypt: s => s.slice(4)});
  assert.equal(creds.userAgent, 'Mozilla/5.0 CustomRelayClient/1.0');

  const selected = selectModels([
    {
      providerId: pid,
      model: 'claude-sonnet-4-6',
      apiProtocol: 'anthropic-messages',
      maxInputTokens: 200000,
      maxOutputTokens: 16384,
      customHeaders: {'anthropic-beta': 'context-1m-2025-08-07', 'x-shared': 'from-model', 'user-agent': 'ModelOverrideUA/2.0'},
    },
    {
      providerId: pid,
      model: 'gpt-5.4-chat',
      apiProtocol: 'chat-completions',
      maxInputTokens: 128000,
      maxOutputTokens: 8192,
      customHeaders: {'OpenAI-Beta': 'assistants=v2'},
    },
  ]).selected;

  // Check protocol header builder precedence & case-insensitive deduplication.
  const anthRoute = buildProtocolEndpointAndHeaders('anthropic-messages', creds, {model: selected[0]});
  assert.equal(anthRoute.headers['x-api-key'], 'sk-real-provider-secret');
  assert.equal(anthRoute.headers.Authorization, 'Bearer sk-real-provider-secret');
  assert.equal(anthRoute.headers['anthropic-beta'], 'context-1m-2025-08-07');
  assert.equal(anthRoute.headers['HTTP-Referer'], 'https://app.example');
  assert.equal(anthRoute.headers['x-shared'], 'from-model');
  assert.equal(anthRoute.headers['X-Shared'], undefined);
  assert.equal(anthRoute.headers['user-agent'], 'ModelOverrideUA/2.0');
  assert.equal(anthRoute.headers['User-Agent'], undefined);

  // Verify discover, testModel, and testStream forward custom headers.
  const seenCalls = [];
  const fakeFetch = async (url, opts) => {
    seenCalls.push({url: String(url), headers: opts.headers});
    if (String(url).endsWith('/models')) {
      return new Response(JSON.stringify({data: [{id: 'gpt-5.4-chat'}]}), {headers: {'Content-Type': 'application/json'}});
    }
    if (String(url).endsWith('/api/pricing')) {
      return new Response(JSON.stringify({data: []}), {headers: {'Content-Type': 'application/json'}});
    }
    if (opts.headers.Accept === 'text/event-stream') {
      return new Response('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n', {
        headers: {'Content-Type': 'text/event-stream'},
      });
    }
    return new Response(JSON.stringify({choices: [{message: {content: 'OK'}, finish_reason: 'stop'}]}), {
      headers: {'Content-Type': 'application/json'},
    });
  };

  await discover(pid, {fetchImpl: fakeFetch, credentials: () => creds});
  assert.equal(seenCalls[0].headers['User-Agent'], 'Mozilla/5.0 CustomRelayClient/1.0');
  assert.equal(seenCalls[0].headers['HTTP-Referer'], 'https://app.example');

  seenCalls.length = 0;
  await testModel({providerId: pid, model: 'gpt-5.4-chat', alias: selected[1].alias}, {fetchImpl: fakeFetch, credentials: () => creds});
  assert.equal(seenCalls[0].headers['User-Agent'], 'Mozilla/5.0 CustomRelayClient/1.0');
  assert.equal(seenCalls[0].headers['OpenAI-Beta'], 'assistants=v2');

  seenCalls.length = 0;
  await testStream({providerId: pid, model: 'gpt-5.4-chat', alias: selected[1].alias}, {fetchImpl: fakeFetch, credentials: () => creds});
  assert.equal(seenCalls[0].headers['OpenAI-Beta'], 'assistants=v2');
  assert.equal(seenCalls[0].headers.Authorization, 'Bearer sk-real-provider-secret');

  // Verify generateNative sends merged headers on Anthropic Messages.
  seenCalls.length = 0;
  const sink = createServer((req, res) =>
    generateNative(
      {model: 'ext-anth', request: {sessionId: 's1', contents: [{role: 'user', parts: [{text: 'hi'}]}]}},
      res,
      {
        resolve: () => selected[0],
        credentials: () => creds,
        fetchImpl: async (url, opts) => {
          seenCalls.push({url: String(url), headers: opts.headers});
          return new Response(
            JSON.stringify({
              type: 'message',
              role: 'assistant',
              content: [{type: 'text', text: 'OK'}],
              stop_reason: 'end_turn',
              usage: {input_tokens: 10, output_tokens: 2},
            }),
            {headers: {'Content-Type': 'application/json'}},
          );
        },
      },
    ),
  );
  await new Promise(r => sink.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${sink.address().port}`);
    await res.text();
    assert.equal(seenCalls.length, 1);
    assert.equal(seenCalls[0].headers['anthropic-beta'], 'context-1m-2025-08-07');
    assert.equal(seenCalls[0].headers['user-agent'], 'ModelOverrideUA/2.0');
  } finally {
    sink.closeAllConnections();
    await new Promise(r => sink.close(r));
  }
});

test('official Cloud Code proxy channel remains completely isolated from third-party custom headers and UI bindings match', async () => {
  let officialObservedHeaders = null;
  const officialUpstream = createServer((req, res) => {
    officialObservedHeaders = req.headers;
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end('{"official":true}');
  });
  await new Promise(r => officialUpstream.listen(0, '127.0.0.1', r));
  const proxy = await startNativeProxy({upstream: `http://127.0.0.1:${officialUpstream.address().port}`});
  try {
    const r = await fetch(proxy.url + '/v1internal:getUserStatus', {
      method: 'POST',
      headers: {'User-Agent': 'AntigravityOfficialHost/2.38.0', Authorization: 'Bearer google-oauth-token', 'Content-Type': 'application/json'},
      body: '{}',
    });
    assert.equal(r.status, 200);
    assert.equal(officialObservedHeaders['user-agent'], 'AntigravityOfficialHost/2.38.0');
    assert.equal(officialObservedHeaders['http-referer'], undefined);
    assert.equal(officialObservedHeaders['anthropic-beta'], undefined);
    assert.equal(officialObservedHeaders.authorization, 'Bearer google-oauth-token');
  } finally {
    await proxy.close();
    officialUpstream.closeAllConnections();
    await new Promise(r => officialUpstream.close(r));
  }

  const html = readFileSync(join(pluginDir, 'ui', 'index.html'), 'utf8');
  for (const id of ['providerHeadersSection', 'providerHeadersBadge', 'providerUserAgent', 'providerHeaders', 'modelHeaders']) {
    assert.match(html, new RegExp(`id="${id}"`), `Missing UI element #${id}`);
  }
});
