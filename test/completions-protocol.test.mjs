import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync, rmSync, writeFileSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const tempRoot = mkdtempSync(join(tmpdir(), 'agy-completions-proto-'));
process.env.AGY_MODEL_BRIDGE_TEST_ROOT = tempRoot;

const {
  endpoint,
  serviceRootUrls,
  saveProvider,
  selectModels,
  atomicJson,
} = await import('../lib/store.mjs');
const {prepareUpstreamRequest} = await import('../lib/gateway.mjs');
const {
  resolveSupportsThinking,
  nativePayload,
  generateNative,
} = await import('../lib/native-protocol.mjs');
const {
  discover,
  suggestModelDefaults,
  testModel,
  testStream,
} = await import('../lib/provider.mjs');
const {httpError} = await import('../lib/sse-transport.mjs');
const {SignatureStore, PLACEHOLDER_SIGNATURE} = await import('../lib/signature-vault.mjs');
const {appendExternalModelsToConfigData} = await import('../lib/native-model-state.mjs');

const listen = s => new Promise(r => s.listen(0, '127.0.0.1', r));
const close = s =>
  new Promise(r => {
    s.closeAllConnections();
    s.close(r);
  });

test.after(() => rmSync(tempRoot, {recursive: true, force: true}));

test('endpoint and serviceRootUrls normalize bare New API hosts, pasted full endpoints, and subpath deployments', async () => {
  assert.equal(endpoint('https://api.newapi.pro'), 'https://api.newapi.pro/v1');
  assert.equal(endpoint('https://api.newapi.pro/'), 'https://api.newapi.pro/v1');
  assert.equal(endpoint('https://api.newapi.pro/v1/chat/completions'), 'https://api.newapi.pro/v1');
  assert.equal(endpoint('https://api.newapi.pro/v1/models/'), 'https://api.newapi.pro/v1');
  assert.equal(endpoint('https://api.newapi.pro/chat/completions'), 'https://api.newapi.pro/v1');
  assert.equal(endpoint('https://open.bigmodel.cn/api/paas/v4'), 'https://open.bigmodel.cn/api/paas/v4');
  assert.equal(endpoint('https://open.bigmodel.cn/api/paas/v4/chat/completions'), 'https://open.bigmodel.cn/api/paas/v4');
  assert.equal(endpoint('https://openrouter.ai/api/v1/'), 'https://openrouter.ai/api/v1');
  assert.equal(endpoint('https://generativelanguage.googleapis.com/v1beta/openai/'), 'https://generativelanguage.googleapis.com/v1beta/openai');
  assert.equal(endpoint('https://gateway.example.com/newapi'), 'https://gateway.example.com/newapi/v1');

  assert.deepEqual(serviceRootUrls('https://api.newapi.pro'), ['https://api.newapi.pro']);
  assert.deepEqual(serviceRootUrls('https://gateway.example.com/newapi'), [
    'https://gateway.example.com/newapi',
    'https://gateway.example.com',
  ]);

  // Subpath /api/pricing discovery (even when user enters subpath without /v1) + tags/endpointTypes:
  const seenUrls = [];
  const d = await discover('subpath-p', {
    credentials: () => ({
      id: 'subpath-p',
      name: 'SubpathNewAPI',
      baseUrl: 'https://gateway.example.com/newapi',
      apiKey: 'sk-subpath',
    }),
    fetchImpl: async url => {
      seenUrls.push(String(url));
      if (String(url) === 'https://gateway.example.com/newapi/v1/models') {
        return new Response(
          JSON.stringify({
            object: 'list',
            data: [
              {id: 'kimi-k2.5'},
              {id: 'custom-tag-model'},
              {id: 'text-embedding-3-large'},
            ],
          }),
          {status: 200, headers: {'Content-Type': 'application/json'}},
        );
      }
      if (String(url) === 'https://gateway.example.com/newapi/api/pricing') {
        return new Response(
          JSON.stringify({
            success: true,
            data: [
              {
                model_name: 'custom-tag-model',
                tags: '视觉,深度思考',
                quota_type: 1,
                model_price: 0.05,
                supported_endpoint_types: ['openai', 'anthropic'],
              },
              {
                model_name: 'text-embedding-3-large',
                supported_endpoint_types: ['embeddings'],
              },
            ],
          }),
          {status: 200, headers: {'Content-Type': 'application/json'}},
        );
      }
      return new Response('{}', {status: 404});
    },
  });

  assert.equal(seenUrls.includes('https://gateway.example.com/newapi/v1/models'), true);
  assert.equal(seenUrls.includes('https://gateway.example.com/newapi/api/pricing'), true);
  assert.equal(d.metadata['custom-tag-model'].detectedSupportsImages, true);
  assert.equal(d.metadata['custom-tag-model'].detectedSupportsReasoning, true);
  assert.equal(d.metadata['custom-tag-model'].supportsChatCompletions, true);
  assert.equal(d.metadata['custom-tag-model'].quotaType, 1);
  assert.equal(d.metadata['custom-tag-model'].modelPrice, 0.05);
  assert.equal(d.metadata['text-embedding-3-large'].supportsChatCompletions, false);
  assert.equal(d.metadata['kimi-k2.5'].suggested.maxInputTokens, 256000);
  assert.equal(suggestModelDefaults('claude-sonnet-4-6-thinking').supportsThinking, true);

  // Negative control: New API HTTP 200 {success: false, message: "..."} surfaces exact error:
  await assert.rejects(
    discover('bad-token', {
      credentials: () => ({id: 'bad-token', baseUrl: 'https://api.newapi.pro', apiKey: 'sk-invalid'}),
      fetchImpl: async () =>
        new Response(JSON.stringify({success: false, message: '无效的令牌'}), {
          status: 200,
          headers: {'Content-Type': 'application/json'},
        }),
    }),
    /无效的令牌/,
  );
});

test('reasoning_effort full spectrum and unified extraParams allow New API controls while blocking reserved keys', () => {
  const savedState = saveProvider(
    {name: 'NewAPI', baseUrl: 'https://api.newapi.pro', apiKey: 'sk-test'},
    {encrypt: plain => `enc:${plain}`},
  );
  const pid = savedState.providers.at(-1).id;
  assert.equal(savedState.providers.at(-1).baseUrl, 'https://api.newapi.pro/v1');

  for (const effort of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
    const res = selectModels([
      {
        providerId: pid,
        model: `gpt-5.4-${effort}`,
        maxInputTokens: 400000,
        maxOutputTokens: 64000,
        reasoningEffort: effort,
        extraParams: {
          parallel_tool_calls: true,
          verbosity: 'low',
          presence_penalty: 0.1,
          seed: 42,
          prompt_cache_key: 'agy-cache-v1',
          extra_body: {provider: {order: ['OpenAI']}},
        },
      },
    ]);
    const item = res.selected[0];
    assert.equal(item.reasoningEffort, effort);
    assert.equal(resolveSupportsThinking(item), effort !== 'none');
    const upstream = prepareUpstreamRequest({messages: [{role: 'user', content: 'hi'}]}, item);
    assert.equal(upstream.reasoning_effort, effort);
    assert.equal(upstream.parallel_tool_calls, true);
    assert.equal(upstream.verbosity, 'low');
    assert.equal(upstream.presence_penalty, 0.1);
    assert.equal(upstream.seed, 42);
    assert.equal(upstream.prompt_cache_key, 'agy-cache-v1');
    assert.deepEqual(upstream.extra_body, {provider: {order: ['OpenAI']}});
  }

  // Negative controls: auth, wire-structural, and Google keys rejected in BOTH selectModels and prepareUpstreamRequest:
  for (const badKey of ['Authorization', 'api-key', 'x-api-key', 'google_project', 'messages', 'tools', 'stream_options']) {
    assert.throws(
      () => selectModels([{providerId: pid, model: 'm', extraParams: {[badKey]: 'bad'}}]),
      /保留字段/,
    );
    assert.throws(
      () => prepareUpstreamRequest({messages: []}, {model: 'm', extraParams: {[badKey]: 'bad'}}),
      /保留字段/,
    );
  }
});

test('schemaForOpenAI, toolsFor, and nativePayload handle property-name collisions, TYPE_UNSPECIFIED, tool_choice and structured output', () => {
  const req = {
    contents: [{role: 'user', parts: [{text: 'check'}]}],
    tools: [
      {},
      {
        functionDeclarations: [
          {
            name: 'call_mcp_tool',
            description: 'MCP call',
            parameters: {
              type: 'OBJECT',
              propertyOrdering: ['type', 'Arguments', 'items'],
              nullable: false,
              properties: {
                type: {type: 'STRING', nullable: true, description: 'Literal property named type'},
                minLength: {type: 'INTEGER', description: 'Literal property named minLength'},
                Arguments: {type: 'TYPE_UNSPECIFIED', description: 'Arbitrary JSON payload'},
                items: {type: 'ARRAY', minItems: '1', maxItems: '10', items: {type: 'STRING'}},
              },
              required: ['type'],
            },
          },
          {
            name: 'empty_obj_tool',
            parameters: {type: 'OBJECT'},
          },
        ],
      },
      {googleSearch: {}}, // Non-function metadata alongside valid declarations must not crash toolsFor
    ],
    generationConfig: {
      maxOutputTokens: 2048,
      stopSequences: ['S1', 'S2', 'S3', 'S4', 'S5'],
      responseMimeType: 'application/json',
      responseSchema: {type: 'OBJECT', propertyOrdering: ['ok'], properties: {ok: {type: 'BOOLEAN'}}},
    },
    toolConfig: {functionCallingConfig: {mode: 'VALIDATED'}},
  };

  const claudePayload = nativePayload(
    {model: 'x', request: req},
    {model: 'claude-sonnet-4-6', maxOutputTokens: 16384, maxTokensMode: 'completion'},
  );
  const mcpParams = claudePayload.tools[0].function.parameters;
  assert.equal(mcpParams.type, 'object');
  assert.equal(mcpParams.propertyOrdering, undefined);
  assert.equal(mcpParams.nullable, undefined);
  assert.deepEqual(mcpParams.properties.type, {type: 'string', description: 'Literal property named type'});
  assert.deepEqual(mcpParams.properties.minLength, {type: 'integer', description: 'Literal property named minLength'});
  assert.deepEqual(mcpParams.properties.Arguments, {description: 'Arbitrary JSON payload'});
  assert.equal(mcpParams.properties.items.minItems, 1);
  assert.equal(mcpParams.properties.items.maxItems, 10);
  assert.deepEqual(claudePayload.tools[1].function.parameters, {type: 'object', properties: {}});
  assert.deepEqual(claudePayload.stop, ['S1', 'S2', 'S3', 'S4']);
  assert.deepEqual(claudePayload.response_format, {
    type: 'json_schema',
    json_schema: {name: 'structured_output', schema: {type: 'object', properties: {ok: {type: 'boolean'}}}},
  });

  // Reasoning models (o3 / gpt-5) omit automatic stopSequences unless reasoningEffort === 'none':
  const o3Payload = nativePayload(
    {model: 'x', request: req},
    {model: 'o3', maxOutputTokens: 16384, maxTokensMode: 'completion', reasoningEffort: 'high'},
  );
  assert.equal(o3Payload.stop, undefined);

  // toolConfig.mode === 'NONE' without tools must NOT send invalid tool_choice: 'none':
  const noToolsNone = nativePayload(
    {
      model: 'x',
      request: {
        contents: [{role: 'user', parts: [{text: 'plain'}]}],
        toolConfig: {functionCallingConfig: {mode: 'NONE'}},
      },
    },
    {model: 'gpt-4o', maxOutputTokens: 4096},
  );
  assert.equal(noToolsNone.tools, undefined);
  assert.equal(noToolsNone.tool_choice, undefined);

  // Negative control: mode === 'ANY' with 0 tools must fail explicitly:
  assert.throws(
    () =>
      nativePayload(
        {
          model: 'x',
          request: {
            contents: [{role: 'user', parts: [{text: 'plain'}]}],
            toolConfig: {functionCallingConfig: {mode: 'ANY'}},
          },
        },
        {model: 'gpt-4o', maxOutputTokens: 4096},
      ),
    /未提供可用工具/,
  );
});

test('messagesFor recovers from cancelled tool calls, orphan tool results, multimodal PDF/audio, and cross-provider reasoning switches', () => {
  const historyRequest = {
    systemInstruction: {parts: [{text: 'Be concise.'}]},
    contents: [
      // Orphan functionResponse from context-truncated history:
      {role: 'user', parts: [{functionResponse: {id: 'old_trimmed', name: 'read_file', response: {content: 'header'}}}]},
      {
        role: 'user',
        parts: [
          {},
          {text: 'Inspect multimodal inputs'},
          {inlineData: {mimeType: 'application/pdf', displayName: 'spec.pdf', data: 'UERG'}},
          {inlineData: {mimeType: 'audio/mpeg', data: 'TVAz'}},
        ],
      },
      // Turn with thoughts + tool call that was cancelled by user before completion:
      {
        role: 'model',
        parts: [
          {thought: true, text: 'I should run a command first.'},
          {functionCall: {id: 'cancelled_call_1', name: 'run_command', args: {CommandLine: 'dir'}}},
        ],
      },
      // User cancelled tool execution and sent a follow-up instruction, followed by another model tool call without thought:
      {role: 'user', parts: [{text: 'Skip running dir; read notes.md instead.'}]},
      {
        role: 'model',
        parts: [{functionCall: {id: 'call_2', name: 'read_file', args: {Path: 'notes.md'}}}],
      },
      {role: 'model', parts: [{functionResponse: {id: 'call_2', name: 'read_file', response: 'hello'}}]},
      // Thought-only assistant message (no tool calls, no visible text) must have content: '' rather than null:
      {role: 'model', parts: [{thought: true, text: 'Done thinking.'}]},
      {role: 'user', parts: [{text: 'Summarize'}]},
    ],
  };

  // 1. DeepSeek Reasoner requires reasoning_content: '' even on assistant tool_calls turns that had no thought part:
  const dsPayload = nativePayload(
    {model: 'x', request: historyRequest},
    {model: 'deepseek-reasoner', maxOutputTokens: 8192, maxTokensMode: 'both'},
    {providerBaseUrl: 'https://api.newapi.pro/v1'},
  );
  const roles = dsPayload.messages.map(m => m.role);
  assert.deepEqual(roles, ['system', 'user', 'assistant', 'tool', 'user', 'assistant', 'tool', 'assistant', 'user']);

  const multimodalContent = dsPayload.messages[1].content;
  assert.equal(Array.isArray(multimodalContent), true);
  assert.match(multimodalContent[0].text, /\[Tool read_file\]/);
  assert.deepEqual(multimodalContent[2], {
    type: 'file',
    file: {filename: 'spec.pdf', file_data: 'data:application/pdf;base64,UERG'},
  });
  assert.deepEqual(multimodalContent[3], {
    type: 'input_audio',
    input_audio: {data: 'TVAz', format: 'mp3'},
  });

  // Cancelled call_1 received a synthetic tool cancellation before the user's follow-up message:
  assert.equal(dsPayload.messages[3].role, 'tool');
  assert.equal(dsPayload.messages[3].tool_call_id, 'cancelled_call_1');
  assert.equal(dsPayload.messages[4].content, 'Skip running dir; read notes.md instead.');

  // Assistant turn 2 (call_2 without thought) gets reasoning_content: '' for DeepSeek Reasoner:
  assert.equal(dsPayload.messages[5].reasoning_content, '');
  // Thought-only assistant turn without tool_calls gets content: '' (never null):
  assert.equal(dsPayload.messages[7].content, '');
  assert.equal(dsPayload.messages[7].reasoning_content, 'Done thinking.');

  // 2. Direct api.openai.com strips reasoning_content from input history to avoid OpenAI 400:
  const oaiPayload = nativePayload(
    {model: 'x', request: historyRequest},
    {model: 'gpt-5.4', maxOutputTokens: 8192, maxTokensMode: 'completion'},
    {providerBaseUrl: 'https://api.openai.com/v1'},
  );
  for (const msg of oaiPayload.messages) {
    assert.equal(Object.hasOwn(msg, 'reasoning_content'), false);
  }
});

test('generateNative handles parallel tool_calls quirks, delta.reasoning, duplicate finish_reason, thoughtsTokenCount, JSON fallback, and thought_signature round-trip', async () => {
  const model = {
    alias: 'newapi/gemini-3-pro',
    providerId: 'newapi',
    model: 'gemini-3-pro',
    maxInputTokens: 1048576,
    maxOutputTokens: 65536,
    maxTokensMode: 'both',
  };

  let mode = 'parallel-stream';
  let lastRequestBody = null;

  const server = createServer(async (_req, res) => {
    await generateNative(
      {
        model: 'native-id',
        request:
          mode === 'roundtrip-check'
            ? {
                contents: [
                  {role: 'user', parts: [{text: 'read two files'}]},
                  {
                    role: 'model',
                    parts: [
                      {
                        functionCall: {id: 'call_alpha', name: 'read_file', args: {Path: 'a.txt'}},
                        thoughtSignature: 'skip_thought_signature_validator',
                      },
                    ],
                  },
                  {role: 'model', parts: [{functionResponse: {id: 'call_alpha', name: 'read_file', response: {ok: true}}}]},
                ],
              }
            : {contents: [{role: 'user', parts: [{text: 'test'}]}]},
      },
      res,
      {
        resolve: () => model,
        credentials: () => ({name: 'NewAPI', baseUrl: 'https://api.newapi.pro', apiKey: 'sk-secret'}),
        retryDelay: 5,
        fetchImpl: async (_url, init) => {
          lastRequestBody = JSON.parse(init.body);
          if (mode === 'parallel-stream') {
            // Exercises:
            // 1. SSE comment & empty data: heartbeat
            // 2. delta.reasoning (fallback field)
            // 3. Echoed id + echoed function.name across argument chunks
            // 4. Reused index: 0 with a NEW id (call_beta) + extra_content.google.thought_signature
            // 5. Omitted index with "arguments": "null" (zero-arg tool)
            // 6. Duplicate finish_reason on final usage chunk + reasoning_tokens + prompt_cache_hit_tokens
            // 7. Stream ending with `data: [DONE]` WITHOUT trailing \n\n!
            const rawSse = [
              ': OPENROUTER PROCESSING\n\n',
              'data:\n\n',
              'data: ' + JSON.stringify({choices: [{index: 0, delta: {reasoning: 'Thinking via delta.reasoning...'}}]}) + '\n\n',
              'data: ' +
                JSON.stringify({
                  choices: [
                    {
                      index: 0,
                      delta: {
                        tool_calls: [
                          {
                            index: 0,
                            id: 'call_alpha',
                            type: 'function',
                            function: {name: 'read_file', arguments: '{"Path":'},
                            extra_content: {google: {thought_signature: 'real-provider-sig-alpha'}},
                          },
                        ],
                      },
                    },
                  ],
                }) +
                '\n\n',
              'data: ' +
                JSON.stringify({
                  choices: [
                    {
                      index: 0,
                      delta: {
                        tool_calls: [
                          {
                            index: 0,
                            id: 'call_alpha',
                            function: {name: 'read_file', arguments: '"a.txt"}'},
                          },
                        ],
                      },
                    },
                  ],
                }) +
                '\n\n',
              'data: ' +
                JSON.stringify({
                  choices: [
                    {
                      index: 0,
                      delta: {
                        tool_calls: [
                          {index: 0, id: 'call_beta', function: {name: 'read_file', arguments: '{"Path":"b.txt"}'}},
                          {id: 'call_zero', function: {name: 'list_tasks', arguments: 'null'}},
                        ],
                      },
                      finish_reason: 'tool_calls',
                    },
                  ],
                }) +
                '\n\n',
              'data: ' +
                JSON.stringify({
                  choices: [{index: 0, delta: {}, finish_reason: 'tool_calls'}],
                  usage: {
                    prompt_tokens: 1000,
                    completion_tokens: 350,
                    total_tokens: 1350,
                    prompt_cache_hit_tokens: 600,
                    completion_tokens_details: {reasoning_tokens: 200},
                  },
                }) +
                '\n\n',
              'data: [DONE]',
            ].join('');
            return new Response(rawSse, {status: 200, headers: {'Content-Type': 'text/event-stream'}});
          }

          if (mode === 'roundtrip-check' || mode === 'json-fallback') {
            return new Response(
              JSON.stringify({
                id: 'chatcmpl-nonstream',
                object: 'chat.completion',
                choices: [
                  {
                    index: 0,
                    message: {role: 'assistant', reasoning: 'Quick thought', content: 'Non-stream OK'},
                    finish_reason: 'stop',
                  },
                ],
                usage: {prompt_tokens: 20, completion_tokens: 10, total_tokens: 30},
              }),
              {status: 200, headers: {'Content-Type': 'application/json; charset=utf-8'}},
            );
          }

          if (mode === 'json-200-error') {
            return new Response(JSON.stringify({success: false, msg: '分组可用渠道已耗尽'}), {
              status: 200,
              headers: {'Content-Type': 'application/json'},
            });
          }

          // Truncated SSE negative control:
          return new Response('data: {"choices":[{"index":0,"delta":{"content":"cut', {
            status: 200,
            headers: {'Content-Type': 'text/event-stream'},
          });
        },
      },
    );
  });

  await listen(server);
  try {
    const port = server.address().port;

    // 1. Parallel tool calls + delta.reasoning + duplicate finish_reason + thoughtsTokenCount + no trailing \n\n:
    const res1 = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(res1.status, 200);
    const events1 = (await res1.text())
      .trim()
      .split(/\r\n\r\n/)
      .map(line => JSON.parse(line.replace(/^data:\s*/, '')).response);

    assert.deepEqual(events1[0].candidates[0].content.parts, [{text: 'Thinking via delta.reasoning...', thought: true}]);
    const stopEvent = events1.find(e => e.candidates?.[0]?.finishReason === 'STOP');
    assert.ok(stopEvent);
    const fnParts = stopEvent.candidates[0].content.parts;
    assert.equal(fnParts.length, 3);
    assert.deepEqual(fnParts[0].functionCall, {id: 'call_alpha', name: 'read_file', args: {Path: 'a.txt'}});
    // Provider signature concealed from Antigravity host:
    assert.equal(fnParts[0].thoughtSignature, 'skip_thought_signature_validator');
    assert.deepEqual(fnParts[1].functionCall, {id: 'call_beta', name: 'read_file', args: {Path: 'b.txt'}});
    assert.deepEqual(fnParts[2].functionCall, {id: 'call_zero', name: 'list_tasks', args: {}});

    const usageEvent = events1.find(e => e.usageMetadata);
    assert.deepEqual(usageEvent.usageMetadata, {
      promptTokenCount: 1000,
      candidatesTokenCount: 150,
      totalTokenCount: 1350,
      cachedContentTokenCount: 600,
      thoughtsTokenCount: 200,
    });

    // 2. Round-trip SignatureStore restores real provider thought_signature into extra_content.google.thought_signature,
    // AND non-stream application/json response converts seamlessly to native SSE:
    mode = 'roundtrip-check';
    const res2 = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(res2.status, 200);
    const body2 = await res2.text();
    assert.match(body2, /Quick thought/);
    assert.match(body2, /Non-stream OK/);
    const replayedAssistant = lastRequestBody.messages.find(m => m.role === 'assistant');
    assert.equal(
      replayedAssistant.tool_calls[0].extra_content?.google?.thought_signature,
      'real-provider-sig-alpha',
    );

    // 3. Negative control: HTTP 200 JSON {success: false, msg: "..."} fails closed with 400 and exact msg:
    mode = 'json-200-error';
    const res3 = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(res3.status, 502);
    assert.match((await res3.json()).error.message, /分组可用渠道已耗尽/);

    // 4. Negative control: truncated JSON at SSE EOF fails instead of silently succeeding:
    mode = 'truncated-sse';
    const res4 = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(res4.status, 502);
    assert.match((await res4.json()).error.message, /incomplete event/);
  } finally {
    await close(server);
  }
});

test('httpError, testModel, and testStream handle New API error shapes and reasoning token budget exhaustion on probes', async () => {
  // 1. Various New API / OpenRouter / FastAPI / plain-text HTTP errors:
  const errStr = await httpError(new Response(JSON.stringify({error: '该令牌额度已用尽'}), {status: 403}));
  assert.match(errStr.message, /HTTP 403: 该令牌额度已用尽/);

  const errOpenRouter = await httpError(
    new Response(
      JSON.stringify({
        error: {message: 'Provider returned error', code: 429, metadata: {raw: 'Upstream rate limit reached'}},
      }),
      {status: 429},
    ),
  );
  assert.match(errOpenRouter.message, /Upstream rate limit reached \(429\)/);

  const errPlain = await httpError(new Response(' upstream connect timeout ', {status: 502}));
  assert.match(errPlain.message, /HTTP 502: upstream connect timeout/);

  const errHtml = await httpError(new Response('<!DOCTYPE html><html><body>502</body></html>', {status: 502}));
  assert.equal(errHtml.message, 'Model provider returned HTTP 502');

  // 2. testModel('tools') auto-retries with larger budget when 512 tokens are exhausted by reasoning_content:
  atomicJson(join(tempRoot, 'connections.json'), {
    providers: [{id: 'p-reason', name: 'NewAPI', baseUrl: 'https://api.newapi.pro'}],
    selected: [
      {
        providerId: 'p-reason',
        model: 'deepseek-reasoner',
        alias: 'p-reason/deepseek-reasoner',
        maxInputTokens: 128000,
        maxOutputTokens: 32768,
        maxTokensMode: 'completion',
        reasoningEffort: 'high',
        extraParams: {parallel_tool_calls: false},
      },
    ],
  });

  const budgetsSeen = [];
  const toolRes = await testModel(
    {providerId: 'p-reason', model: 'deepseek-reasoner', kind: 'tools'},
    {
      credentials: () => ({id: 'p-reason', name: 'NewAPI', baseUrl: 'https://api.newapi.pro', apiKey: 'sk-r1'}),
      fetchImpl: async (_url, init) => {
        const b = JSON.parse(init.body);
        assert.equal(b.reasoning_effort, 'high');
        assert.equal(b.parallel_tool_calls, false);
        budgetsSeen.push(b.max_completion_tokens);
        if (budgetsSeen.length === 1) {
          // Simulate 512 tokens spent entirely in thinking before tool_call could be emitted:
          return new Response(
            JSON.stringify({
              choices: [{finish_reason: 'length', message: {role: 'assistant', content: '', reasoning_content: 'Long CoT...'}}],
            }),
            {status: 200},
          );
        }
        if (budgetsSeen.length === 2) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  finish_reason: 'tool_calls',
                  message: {
                    role: 'assistant',
                    reasoning_content: 'Thought before calling probe',
                    refusal: null,
                    tool_calls: [{id: 'call_r1', type: 'function', function: {name: 'bridge_probe', arguments: '{"value":"ok"}'}}],
                  },
                },
              ],
            }),
            {status: 200},
          );
        }
        // Verify replayed assistant message kept reasoning_content and stripped refusal:
        const assistantMsg = b.messages.find(m => m.role === 'assistant');
        assert.equal(assistantMsg.reasoning_content, 'Thought before calling probe');
        assert.equal(Object.hasOwn(assistantMsg, 'refusal'), false);
        return new Response(
          JSON.stringify({choices: [{finish_reason: 'stop', message: {role: 'assistant', reasoning: 'Final OK'}}]}),
          {status: 200},
        );
      },
    },
  );
  assert.equal(toolRes.ok, true);
  assert.deepEqual(budgetsSeen, [512, 4096, 4096]);

  // 3. testStream flushes non-newline-terminated SSE tail, supports delta.reasoning, and surfaces SSE error payloads:
  const streamOk = await testStream(
    {providerId: 'p-reason', model: 'deepseek-reasoner'},
    {
      credentials: () => ({id: 'p-reason', name: 'NewAPI', baseUrl: 'https://api.newapi.pro', apiKey: 'sk-r1'}),
      fetchImpl: async () =>
        new Response('data: {"choices":[{"delta":{"reasoning":"OK"}}]}', {
          status: 200,
          headers: {'Content-Type': 'text/event-stream'},
        }),
    },
  );
  assert.equal(streamOk.ok, true);

  await assert.rejects(
    testStream(
      {providerId: 'p-reason', model: 'deepseek-reasoner'},
      {
        credentials: () => ({id: 'p-reason', name: 'NewAPI', baseUrl: 'https://api.newapi.pro', apiKey: 'sk-r1'}),
        fetchImpl: async () =>
          new Response('data: {"error":{"message":"上游流式限流","code":"rate_limit"}}\n\n', {
            status: 200,
            headers: {'Content-Type': 'text/event-stream'},
          }),
      },
    ),
    /上游流式限流 \(rate_limit\)/,
  );
});

test('SignatureStore prevents cross-session/cross-model thought_signature leakage and handles missing dirs + concurrent saves', async () => {
  const sigPath = join(tempRoot, 'deep-nested', 'sub', 'native-signatures.json');
  writeFileSync(join(tempRoot, 'corrupt-signatures.json'), '{not-valid-json', 'utf8');
  const healed = new SignatureStore(join(tempRoot, 'corrupt-signatures.json'));
  healed.conceal([{functionCall: {id: 'heal_1', name: 'ping', args: {}}, thoughtSignature: 'sig-healed'}]);
  await healed.flush();
  assert.match(readFileSync(join(tempRoot, 'corrupt-signatures.json'), 'utf8'), /sig-healed/);

  const store = new SignatureStore(sigPath);
  // Parallel saves into a non-existent nested directory must not collide or throw ENOENT/EPERM:
  await Promise.all(
    Array.from({length: 16}, (_, idx) =>
      Promise.resolve().then(() =>
        store.conceal([
          {
            functionCall: {id: `call_gem_${idx}`, name: 'list_tasks', args: {}},
            thoughtSignature: `gem-sig-${idx}`,
          },
        ]),
      ),
    ),
  );

  await store.flush();
  // Exact id restores its own signature, while a DIFFERENT id with identical (name, args) MUST NOT inherit a foreign signature:
  const mixedHistory = [
    {
      role: 'model',
      parts: [
        {functionCall: {id: 'call_gem_3', name: 'list_tasks', args: {}}, thoughtSignature: PLACEHOLDER_SIGNATURE},
        {functionCall: {id: 'call_openai_other', name: 'list_tasks', args: {}}, thoughtSignature: PLACEHOLDER_SIGNATURE},
        {functionCall: {name: 'list_tasks', args: {}}, thoughtSignature: PLACEHOLDER_SIGNATURE},
      ],
    },
  ];
  store.reveal(mixedHistory);
  assert.equal(mixedHistory[0].parts[0].thoughtSignature, 'gem-sig-3');
  assert.equal(mixedHistory[0].parts[1].thoughtSignature, undefined);
  assert.equal(mixedHistory[0].parts[2].thoughtSignature, 'gem-sig-15');

  // Mid-session switch from Gemini/DeepSeek to GPT-5 or Claude via reverse proxy strips foreign extra_content & OpenAI reasoning_content:
  const switchReq = {
    contents: [
      {role: 'user', parts: [{text: 'check'}]},
      {
        role: 'model',
        parts: [
          {thought: true, text: 'Previous Gemini thought'},
          {functionCall: {id: 'call_gem_3', name: 'list_tasks', args: {}}, thoughtSignature: 'gem-sig-3'},
        ],
      },
      {role: 'model', parts: [{functionResponse: {id: 'call_gem_3', name: 'list_tasks', response: {tasks: []}}}]},
      {role: 'user', parts: [{text: 'next'}]},
    ],
  };
  const gptViaProxy = nativePayload(
    {model: 'x', request: switchReq},
    {model: 'openai/gpt-5.4', maxOutputTokens: 8192, maxTokensMode: 'completion'},
    {providerBaseUrl: 'https://transparent-proxy.example.com/v1'},
  );
  const gptAssistant = gptViaProxy.messages.find(m => m.role === 'assistant');
  assert.equal(Object.hasOwn(gptAssistant, 'reasoning_content'), false);
  assert.equal(gptAssistant.tool_calls[0].extra_content, undefined);

  const claudeViaNewApi = nativePayload(
    {model: 'x', request: switchReq},
    {model: 'claude-sonnet-4-6', maxOutputTokens: 8192, maxTokensMode: 'both'},
    {providerBaseUrl: 'https://api.newapi.pro/v1'},
  );
  const claudeAssistant = claudeViaNewApi.messages.find(m => m.role === 'assistant');
  assert.equal(claudeAssistant.reasoning_content, 'Previous Gemini thought');
  assert.equal(claudeAssistant.tool_calls[0].extra_content, undefined);
});

test('generateNative handles same-name parallel tool calls without id, split function.name chunks, refusal, image output, and plain-text SSE error events', async () => {
  const model = {
    alias: 'newapi/gemini-image-tool',
    providerId: 'newapi',
    model: 'gemini-3-pro',
    maxInputTokens: 1048576,
    maxOutputTokens: 65536,
    maxTokensMode: 'both',
  };

  let scenario = 'same-name-and-split-name';
  const server = createServer(async (_req, res) => {
    await generateNative(
      {model: 'native-id', request: {contents: [{role: 'user', parts: [{text: 'go'}]}]}},
      res,
      {
        resolve: () => model,
        credentials: () => ({name: 'NewAPI', baseUrl: 'https://api.newapi.pro', apiKey: 'sk-secret'}),
        retryDelay: 5,
        fetchImpl: async () => {
          if (scenario === 'same-name-and-split-name') {
            const sse = [
              // Tool 1: split function.name WITH echoed id across chunks:
              'data: ' + JSON.stringify({choices: [{index: 0, delta: {tool_calls: [{index: 0, id: 'call_s1', function: {name: 'edit_'}}]}}]}) + '\n\n',
              'data: ' + JSON.stringify({choices: [{index: 0, delta: {tool_calls: [{index: 0, id: 'call_s1', function: {name: 'file', arguments: '{"Path":"1.js"}'}}]}}]}) + '\n\n',
              // Tool 2 & Tool 3: TWO same-name parallel calls WITHOUT id, resetting index: 1 on both!
              'data: ' + JSON.stringify({choices: [{index: 0, delta: {tool_calls: [{index: 1, function: {name: 'read_'}}]}, finish_reason: 'null'}]}) + '\n\n',
              'data: ' + JSON.stringify({choices: [{index: 0, delta: {tool_calls: [{index: 1, function: {name: 'file', arguments: '{"Path":"a.txt"}'}}]}}]}) + '\n\n',
              'data: ' + JSON.stringify({choices: [{index: 0, delta: {tool_calls: [{index: 1, function: {name: 'read_file', arguments: '{"Path":"b.txt"}'}}]}, finish_reason: 'pause_turn'}]}) + '\n\n',
              'data: [DONE]\n\n',
            ].join('');
            return new Response(sse, {status: 200, headers: {'Content-Type': 'text/event-stream'}});
          }

          if (scenario === 'refusal-and-image') {
            const sse = [
              'data: ' +
                JSON.stringify({
                  choices: [
                    {
                      index: 0,
                      delta: {
                        content: [{type: 'text', text: 'Generated: '}, {type: 'image_url', image_url: {url: 'data:image/png;base64,iVBORw0KGgo='}}],
                      },
                      finish_reason: 'other',
                    },
                  ],
                }) +
                '\n\n',
              'data: [DONE]\n\n',
            ].join('');
            return new Response(sse, {status: 200, headers: {'Content-Type': 'text/event-stream'}});
          }

          if (scenario === 'refusal-only') {
            return new Response(
              JSON.stringify({
                choices: [{index: 0, message: {role: 'assistant', content: null, refusal: 'Safety policy refusal.'}, finish_reason: 'refusal'}],
              }),
              {status: 200, headers: {'Content-Type': 'application/json'}},
            );
          }

          // Plain-text SSE `event: error` negative control:
          return new Response('event: error\ndata: Upstream channel overloaded\n\n', {
            status: 200,
            headers: {'Content-Type': 'text/event-stream'},
          });
        },
      },
    );
  });

  await listen(server);
  try {
    const port = server.address().port;

    const r1 = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(r1.status, 200);
    const ev1 = (await r1.text())
      .trim()
      .split(/\r\n\r\n/)
      .map(l => JSON.parse(l.replace(/^data:\s*/, '')).response);
    const fnParts = ev1.at(-1).candidates[0].content.parts;
    assert.equal(fnParts.length, 3);
    assert.deepEqual(fnParts[0].functionCall, {id: 'call_s1', name: 'edit_file', args: {Path: '1.js'}});
    assert.equal(fnParts[1].functionCall.name, 'read_file');
    assert.deepEqual(fnParts[1].functionCall.args, {Path: 'a.txt'});
    assert.equal(fnParts[2].functionCall.name, 'read_file');
    assert.deepEqual(fnParts[2].functionCall.args, {Path: 'b.txt'});

    scenario = 'refusal-and-image';
    const r2 = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(r2.status, 200);
    const ev2 = (await r2.text())
      .trim()
      .split(/\r\n\r\n/)
      .map(l => JSON.parse(l.replace(/^data:\s*/, '')).response);
    assert.deepEqual(ev2[0].candidates[0].content.parts, [
      {text: 'Generated: '},
      {inlineData: {mimeType: 'image/png', data: 'iVBORw0KGgo='}},
    ]);
    assert.equal(ev2[1].candidates[0].finishReason, 'STOP');

    scenario = 'refusal-only';
    const r3 = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(r3.status, 200);
    const ev3 = (await r3.text())
      .trim()
      .split(/\r\n\r\n/)
      .map(l => JSON.parse(l.replace(/^data:\s*/, '')).response);
    assert.deepEqual(ev3[0].candidates[0].content.parts, [{text: 'Safety policy refusal.'}]);
    assert.equal(ev3[1].candidates[0].finishReason, 'SAFETY');

    scenario = 'plain-sse-error';
    const r4 = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(r4.status, 502);
    assert.match((await r4.json()).error.message, /Upstream channel overloaded/);
  } finally {
    await close(server);
  }
});

test('schemaForOpenAI, toolsFor, contentParts, and messagesFor handle root TYPE_UNSPECIFIED, $defs maps, text attachments, and consecutive model turns', () => {
  const payload = nativePayload(
    {
      model: 'x',
      request: {
        contents: [
          {
            role: 'user',
            parts: [
              {inlineData: {mimeType: 'text/plain; charset=utf-8', displayName: 'readme.txt', data: Buffer.from('Hello text').toString('base64')}},
              {inlineData: {mimeType: 'application/json', data: Buffer.from('{"k":1}').toString('base64')}},
            ],
          },
          // Consecutive model turns (separate thought item then tool_call item) + same-item functionCall & functionResponse:
          {role: 'model', parts: [{thought: true, text: 'Step 1 plan. '}]},
          {role: 'model', parts: [{text: 'Checking.'}, {functionCall: {id: 'c_merge', name: 'mcp_any', args: {x: 1}}}]},
          {role: 'model', parts: [{functionResponse: {id: 'c_merge', name: 'mcp_any', response: {ok: true}}}]},
          {
            role: 'model',
            parts: [
              {functionCall: {id: 'c_same', name: 'mcp_any', args: {x: 2}}},
              {functionResponse: {id: 'c_same', name: 'mcp_any', response: {ok: 2}}},
            ],
          },
          {role: 'user', parts: [{text: 'Done?'}]},
        ],
        tools: [
          {
            functionDeclarations: [
              {
                name: 'mcp_any',
                parameters: {type: 'TYPE_UNSPECIFIED'},
              },
              {
                name: 'mcp_defs',
                parametersJsonSchema: {
                  type: 'OBJECT',
                  $defs: {
                    nullable: {type: ['STRING', 'NULL', 'TYPE_UNSPECIFIED'], format: 'enum', example: 'sample'},
                  },
                  properties: {
                    count: {type: 'INTEGER', format: 'int64'},
                    refField: {$ref: '#/$defs/nullable'},
                  },
                },
              },
            ],
          },
        ],
        generationConfig: {stopSequences: ['END']},
      },
    },
    {model: 'gpt-5.4-mini', maxOutputTokens: 8192, maxTokensMode: 'completion', reasoningEffort: 'medium'},
    {providerBaseUrl: 'https://api.newapi.pro/v1'},
  );

  // Root TYPE_UNSPECIFIED normalized to valid { type: 'object', properties: {} }:
  assert.deepEqual(payload.tools[0].function.parameters, {type: 'object', properties: {}});
  // $defs.nullable preserved while proto formats & example stripped and type array lowercased:
  assert.deepEqual(payload.tools[1].function.parameters.$defs.nullable, {type: ['string', 'null']});
  assert.deepEqual(payload.tools[1].function.parameters.properties.count, {type: 'integer'});
  // gpt-6 reasoning blocks automatic stopSequences:
  assert.equal(payload.stop, undefined);

  // Text/JSON inlineData decoded cleanly into user text:
  assert.match(payload.messages[0].content, /\[File: readme\.txt\]\nHello text/);
  assert.match(payload.messages[0].content, /\{"k":1\}/);

  // Consecutive model items merged into a single assistant turn (no consecutive assistant roles!):
  assert.deepEqual(
    payload.messages.map(m => m.role),
    ['user', 'assistant', 'tool', 'assistant', 'tool', 'user'],
  );
  assert.equal(payload.messages[1].content, 'Checking.');
  assert.equal(payload.messages[1].tool_calls[0].id, 'c_merge');
  assert.equal(payload.messages[2].tool_call_id, 'c_merge');
  assert.equal(payload.messages[3].tool_calls[0].id, 'c_same');
  assert.equal(payload.messages[4].tool_call_id, 'c_same');
});

test('v2-prefix subpath URLs, Gemini thought_signature tool probes, HTTP 200 JSON stream errors, extra_body auth guard, and UI supportsThinking sync work end-to-end', async () => {
  assert.equal(endpoint('https://gateway.example.com/v2-relay'), 'https://gateway.example.com/v2-relay/v1');
  assert.deepEqual(serviceRootUrls('https://gateway.example.com/subpath/api/v1'), [
    'https://gateway.example.com/subpath/api',
    'https://gateway.example.com/subpath',
    'https://gateway.example.com',
  ]);

  // Caller sampling & New API vendor params pass through when model profile leaves overrides unset, while extra_body auth keys are blocked:
  const passthrough = prepareUpstreamRequest(
    {
      messages: [{role: 'user', content: 'hi'}],
      temperature: 0.35,
      top_p: 0.85,
      reasoning_effort: 'low',
      think: true,
      chat_template_kwargs: {enable_thinking: true},
    },
    {model: 'qwen3-235b', maxOutputTokens: 4096, temperature: null, topP: null, reasoningEffort: 'off'},
  );
  assert.equal(passthrough.temperature, 0.35);
  assert.equal(passthrough.top_p, 0.85);
  assert.equal(passthrough.reasoning_effort, 'low');
  assert.equal(passthrough.think, true);
  assert.deepEqual(passthrough.chat_template_kwargs, {enable_thinking: true});

  assert.throws(
    () => prepareUpstreamRequest({messages: []}, {model: 'm', extraParams: {extra_body: {api_key: 'sk-leak'}}}),
    /保留字段/,
  );

  // Gemini 3 tool probe preserves extra_content.google.thought_signature and m.reasoning on Turn 2:
  let probeTurn = 0;
  const gemProbe = await testModel(
    {providerId: 'p-gem', model: 'gemini-3-pro-preview', kind: 'tools'},
    {
      credentials: () => ({id: 'p-gem', name: 'NewAPI', baseUrl: 'https://api.newapi.pro', apiKey: 'sk-gem'}),
      fetchImpl: async (_url, init) => {
        probeTurn++;
        const b = JSON.parse(init.body);
        if (probeTurn === 1) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  finish_reason: 'tool_calls',
                  message: {
                    role: 'assistant',
                    reasoning: 'Gemini probe thought',
                    tool_calls: [
                      {
                        id: 'call_gem_probe',
                        type: 'function',
                        function: {name: 'bridge_probe', arguments: '{"value":"ok"}'},
                        extra_content: {google: {thought_signature: 'sig-probe-ok'}},
                      },
                    ],
                  },
                },
              ],
            }),
            {status: 200},
          );
        }
        const replayed = b.messages.find(m => m.role === 'assistant');
        assert.equal(replayed.reasoning_content, 'Gemini probe thought');
        assert.equal(replayed.tool_calls[0].extra_content?.google?.thought_signature, 'sig-probe-ok');
        return new Response(
          JSON.stringify({choices: [{finish_reason: 'stop', message: {role: 'assistant', content: 'OK'}}]}),
          {status: 200},
        );
      },
    },
  );
  assert.equal(gemProbe.ok, true);

  // testStream surfaces HTTP 200 application/json {success: false, message} and plain-text SSE event:error:
  await assert.rejects(
    testStream(
      {providerId: 'p-gem', model: 'gemini-3-pro-preview'},
      {
        credentials: () => ({id: 'p-gem', name: 'NewAPI', baseUrl: 'https://api.newapi.pro', apiKey: 'sk-gem'}),
        fetchImpl: async () =>
          new Response(JSON.stringify({success: false, message: '当前分组无可用流式渠道'}), {
            status: 200,
            headers: {'Content-Type': 'application/json'},
          }),
      },
    ),
    /当前分组无可用流式渠道/,
  );

  // UI app.js propagates supportsThinking on import and appendExternalModelsToConfigData upserts supportsThinking/maxTokens changes:
  const uiCode = readFileSync(new URL('../ui/app.js', import.meta.url), 'utf8');
  assert.match(uiCode, /supportsThinking:\s*sug\.supportsThinking/);

  const baseCfg = {
    clientModelConfigs: [
      {modelId: 'agy-native-1', label: 'r1', supportsImages: false, supportsThinking: false, maxTokens: 128000, maxOutputTokens: 16384},
    ],
  };
  const updatedCfg = appendExternalModelsToConfigData(baseCfg, [
    {modelId: 'agy-native-1', label: 'r1', supportsImages: false, supportsThinking: true, maxTokens: 128000, maxOutputTokens: 32768},
  ]);
  assert.notEqual(updatedCfg, baseCfg);
  assert.equal(updatedCfg.clientModelConfigs[0].supportsThinking, true);
  assert.equal(updatedCfg.clientModelConfigs[0].maxOutputTokens, 32768);
});
