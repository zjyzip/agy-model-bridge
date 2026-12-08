import {
  provider,
  endpoint,
  serviceRootUrls,
  load,
  MIN_CONTEXT_TOKENS,
  MAX_CONTEXT_TOKENS,
  MIN_OUTPUT_TOKENS,
  MAX_OUTPUT_TOKENS,
} from './store.mjs';
import {prepareUpstreamRequest} from './gateway.mjs';
import {resolveApiProtocol, buildProtocolEndpointAndHeaders, buildProviderRequestHeaders} from './protocols.mjs';
import {buildAnthropicPayload, consumeAnthropicResponse} from './protocol-anthropic.mjs';
import {buildResponsesPayload, consumeResponsesStream} from './protocol-responses.mjs';
import {ProtocolTurnStateStore} from './protocol-state.mjs';
import {randomUUID} from 'node:crypto';
import {readResponseText} from './local-http.mjs';
import {httpError, extractProviderError, sseData} from './sse-transport.mjs';


function positiveIntInRange(candidates, min, max) {
  for (const raw of candidates) {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= min && n <= max) return Math.trunc(n);
  }
  return null;
}

function detectImageModality(raw, pricingEntry = null) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.vision === true || raw.supports_vision === true || raw.multimodal === true || raw.supportsImages === true) return true;
  if (raw.vision === false || raw.supports_vision === false) return false;
  const modalityLists = [raw.input_modalities, raw.modalities, raw.architecture?.input_modalities];
  for (const list of modalityLists) {
    if (Array.isArray(list)) return list.some(x => typeof x === 'string' && x.toLowerCase().includes('image'));
  }
  if (typeof raw.architecture?.modality === 'string') {
    return raw.architecture.modality.toLowerCase().includes('image');
  }
  if (Number(pricingEntry?.image_ratio) > 0) return true;
  const tags = [raw.tags, pricingEntry?.tags].filter(t => typeof t === 'string' && t.trim()).join(',');
  if (tags && /(?:^|[,;\s|/])(?:vision|multimodal|视觉|多模态|图像理解)(?:$|[,;\s|/])/i.test(tags)) {
    return true;
  }
  return null;
}

function detectReasoningSupport(raw, pricingEntry = null) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.reasoning === true || raw.supports_reasoning === true || raw.thinking === true) return true;
  if (Array.isArray(raw.supported_parameters)) {
    if (raw.supported_parameters.some(x => x === 'reasoning' || x === 'reasoning_effort' || x === 'thinking')) return true;
  }
  const tags = [raw.tags, pricingEntry?.tags].filter(t => typeof t === 'string' && t.trim()).join(',');
  if (tags && /(?:^|[,;\s|/])(?:reasoning|thinking|推理|深度思考|思考)(?:$|[,;\s|/])/i.test(tags)) {
    return true;
  }
  return null;
}

export function extractUpstreamCapabilities(rawModel = {}, pricingEntry = null) {
  const contextTokens = positiveIntInRange(
    [
      rawModel?.context_length,
      rawModel?.context_window,
      rawModel?.max_model_len,
      rawModel?.max_context_length,
      rawModel?.max_input_tokens,
      rawModel?.input_token_limit,
      rawModel?.top_provider?.context_length,
      rawModel?.limits?.context_window,
      pricingEntry?.context_length,
      pricingEntry?.max_context_length,
    ],
    MIN_CONTEXT_TOKENS,
    MAX_CONTEXT_TOKENS,
  );
  const explicitOutput = positiveIntInRange(
    [
      rawModel?.max_completion_tokens,
      rawModel?.max_output_tokens,
      rawModel?.output_token_limit,
      rawModel?.top_provider?.max_completion_tokens,
      rawModel?.limits?.max_output_tokens,
      pricingEntry?.max_output_tokens,
      pricingEntry?.max_completion_tokens,
      contextTokens ? rawModel?.max_tokens : null,
    ],
    MIN_OUTPUT_TOKENS,
    MAX_OUTPUT_TOKENS,
  );
  const maxOutputTokens = explicitOutput && contextTokens ? Math.min(explicitOutput, contextTokens) : explicitOutput;
  const supportsImages = detectImageModality(rawModel, pricingEntry);
  const supportsReasoning = detectReasoningSupport(rawModel, pricingEntry);
  return {
    ...(contextTokens ? {detectedContextTokens: contextTokens} : {}),
    ...(maxOutputTokens ? {detectedOutputTokens: maxOutputTokens} : {}),
    ...(supportsImages !== null ? {detectedSupportsImages: supportsImages} : {}),
    ...(supportsReasoning !== null ? {detectedSupportsReasoning: supportsReasoning} : {}),
  };
}

export function suggestModelDefaults(modelId, upstream = {}) {
  const base = String(modelId || '').trim().split('/').pop().toLowerCase();
  let preset = {
    maxInputTokens: 128000,
    maxOutputTokens: 16384,
    supportsImages: false,
    supportsThinking: 'auto',
    maxTokensMode: 'both',
  };

  if (/^gemini[-_]/i.test(base)) {
    preset = {
      maxInputTokens: 1048576,
      maxOutputTokens: 65536,
      supportsImages: true,
      supportsThinking: 'auto',
      maxTokensMode: 'both',
    };
  } else if (/^claude[-_]/i.test(base)) {
    const modern = /claude-(?:opus|sonnet|haiku)-[45]|claude-[45]|claude-3[-.]7/i.test(base);
    preset = {
      maxInputTokens: /1m/i.test(base) ? 1000000 : 200000,
      maxOutputTokens: modern ? 64000 : 8192,
      supportsImages: true,
      supportsThinking: 'auto',
      maxTokensMode: 'both',
    };
  } else if (/^gpt-4\.1/i.test(base)) {
    preset = {
      maxInputTokens: 1047576,
      maxOutputTokens: 32768,
      supportsImages: true,
      supportsThinking: 'auto',
      maxTokensMode: 'completion',
    };
  } else if (/^(?:gpt-[56]|codex)/i.test(base)) {
    preset = {
      maxInputTokens: 400000,
      maxOutputTokens: 128000,
      supportsImages: true,
      supportsThinking: 'auto',
      maxTokensMode: 'completion',
    };
  } else if (/^o[134](?:[-_]|$)/i.test(base)) {
    preset = {
      maxInputTokens: 200000,
      maxOutputTokens: 100000,
      supportsImages: !/^o1-(?:mini|preview)|^o3-mini/i.test(base),
      supportsThinking: true,
      maxTokensMode: 'completion',
    };
  } else if (/^gpt-4o/i.test(base)) {
    preset = {
      maxInputTokens: 128000,
      maxOutputTokens: 16384,
      supportsImages: true,
      supportsThinking: 'auto',
      maxTokensMode: 'both',
    };
  } else if (/deepseek/i.test(base)) {
    const reasoner = /r1|reasoner/i.test(base);
    preset = {
      maxInputTokens: 128000,
      maxOutputTokens: reasoner ? 32768 : 16384,
      supportsImages: /vl/i.test(base),
      supportsThinking: reasoner ? true : 'auto',
      maxTokensMode: 'both',
    };
  } else if (/^(?:qwen|qwq)/i.test(base)) {
    preset = {
      maxInputTokens: /1m|long/i.test(base) ? 1000000 : 131072,
      maxOutputTokens: /qwq|qwen3/i.test(base) ? 32768 : 16384,
      supportsImages: /vl|omni/i.test(base),
      supportsThinking: /qwq|thinking/i.test(base) ? true : 'auto',
      maxTokensMode: 'both',
    };
  } else if (/^grok[-_]/i.test(base)) {
    preset = {
      maxInputTokens: /grok-[45]/i.test(base) ? 256000 : 131072,
      maxOutputTokens: 32768,
      supportsImages: /vision|grok-[45]/i.test(base),
      supportsThinking: 'auto',
      maxTokensMode: 'both',
    };
  } else if (/^(?:kimi|moonshot)/i.test(base)) {
    preset = {
      maxInputTokens: /k2/i.test(base) ? 256000 : /128k/i.test(base) ? 131072 : /32k/i.test(base) ? 32768 : 131072,
      maxOutputTokens: /k2/i.test(base) ? 32768 : 16384,
      supportsImages: /vision|vl|k2\.5/i.test(base),
      supportsThinking: /thinking|k2\.5/i.test(base) ? true : 'auto',
      maxTokensMode: 'both',
    };
  } else if (/^glm[-_]/i.test(base)) {
    preset = {
      maxInputTokens: /glm-5/i.test(base) ? 200000 : 131072,
      maxOutputTokens: /glm-(?:4\.[56]|5|z1)/i.test(base) ? 32768 : 16384,
      supportsImages: /\d+v\b|vision/i.test(base),
      supportsThinking: /z1|thinking/i.test(base) ? true : 'auto',
      maxTokensMode: 'both',
    };
  } else if (/^minimax/i.test(base)) {
    preset = {
      maxInputTokens: /1m|m1/i.test(base) ? 1000000 : 200000,
      maxOutputTokens: 32768,
      supportsImages: /vl|vision/i.test(base),
      supportsThinking: /m[12]|reasoning|thinking/i.test(base) ? true : 'auto',
      maxTokensMode: 'both',
    };
  } else if (/^doubao/i.test(base)) {
    preset = {
      maxInputTokens: /256k|seed/i.test(base) ? 256000 : 128000,
      maxOutputTokens: 32768,
      supportsImages: /vision|seed/i.test(base),
      supportsThinking: /thinking|seed/i.test(base) ? true : 'auto',
      maxTokensMode: 'both',
    };
  }

  if (preset.supportsThinking === 'auto' && /-(?:thinking|reasoner|low|medium|high|xhigh|max)$/i.test(base)) {
    preset.supportsThinking = true;
  }

  const maxInputTokens = upstream.detectedContextTokens || preset.maxInputTokens;
  const rawOutput = upstream.detectedOutputTokens || Math.min(preset.maxOutputTokens, maxInputTokens);
  const maxOutputTokens = Math.max(MIN_OUTPUT_TOKENS, Math.min(rawOutput, maxInputTokens, MAX_OUTPUT_TOKENS));
  const supportsImages = upstream.detectedSupportsImages ?? preset.supportsImages;
  const supportsThinking = upstream.detectedSupportsReasoning === true ? true : preset.supportsThinking;
  const configSource = upstream.detectedContextTokens || upstream.detectedOutputTokens ? 'upstream' : 'preset';

  return {
    maxInputTokens,
    maxOutputTokens,
    supportsImages,
    supportsThinking,
    maxTokensMode: preset.maxTokensMode,
    maxTokensCompat: preset.maxTokensMode === 'both',
    includeUsage: true,
    configSource,
  };
}

export async function requestJson(p, path, body, {timeout = 45000, fetchImpl = fetch, rootUrl = null, model = null} = {}) {
  const baseRoot = rootUrl || serviceRootUrls(p.baseUrl)[0];
  const url = path.startsWith('/api/') ? `${baseRoot}${path}` : endpoint(p.baseUrl) + path;
  const res = await fetchImpl(url, {
    method: body ? 'POST' : 'GET',
    redirect: 'error',
    headers: buildProviderRequestHeaders(p, {jsonBody: Boolean(body), model}),
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeout),
  });
  if (!res.ok) {
    throw await httpError(res);
  }
  const text = await readResponseText(res,4*1024*1024);
  if (text.length > 4 * 1024 * 1024) throw new Error('供应商响应过大');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('供应商返回的不是 JSON');
  }
  if (parsed && typeof parsed === 'object' && (parsed.error || parsed.success === false)) {
    throw new Error(extractProviderError(parsed, text) || '供应商返回错误');
  }
  return parsed;
}

async function fetchPricing(p, {fetchImpl = fetch} = {}) {
  for (const rootUrl of serviceRootUrls(p.baseUrl)) {
    try {
      const data = await requestJson(p, '/api/pricing', undefined, {fetchImpl, rootUrl, timeout: 15000});
      if (Array.isArray(data?.data)) return data;
    } catch {}
  }
  return null;
}

export async function discover(id, {fetchImpl = fetch, credentials = provider} = {}) {
  const p = credentials(id);
  const d = await requestJson(p, '/models', undefined, {fetchImpl});
  const modelItems = Array.isArray(d?.data) ? d.data : Array.isArray(d) ? d : [];
  const rawById = new Map();
  for (const item of modelItems) {
    if (item && typeof item.id === 'string' && item.id.length < 241 && !rawById.has(item.id)) {
      rawById.set(item.id, item);
    }
  }
  const models = [...rawById.keys()].sort();
  if (!models.length) throw new Error('没有找到模型，可使用手动导入');
  const pricing = await fetchPricing(p, {fetchImpl});
  const pricingById = new Map();
  const pricingByLower = new Map();
  for (const item of pricing?.data || []) {
    const name = typeof item?.model_name === 'string' ? item.model_name.trim() : typeof item?.id === 'string' ? item.id.trim() : '';
    if (!name) continue;
    if (rawById.has(name)) pricingById.set(name, item);
    if (!pricingByLower.has(name.toLowerCase())) pricingByLower.set(name.toLowerCase(), item);
  }

  const metadata = {};
  for (const name of models) {
    const raw = rawById.get(name);
    const price = pricingById.get(name) || pricingByLower.get(name.toLowerCase());
    const caps = extractUpstreamCapabilities(raw, price);
    const suggested = suggestModelDefaults(name, caps);
    const endpointTypes = Array.isArray(price?.supported_endpoint_types)
      ? price.supported_endpoint_types
      : Array.isArray(raw?.supported_endpoint_types)
        ? raw.supported_endpoint_types
        : [];
    const supportsChatCompletions =
      endpointTypes.length === 0 ||
      endpointTypes.some(t => ['openai', 'chat', 'chat-completions'].includes(String(t).toLowerCase()));
    metadata[name] = {
      endpointTypes,
      supportsChatCompletions,
      supportsGeneration: endpointTypes.length === 0 || endpointTypes.some(t => ['openai', 'chat', 'chat-completions', 'chat_completions', 'anthropic', 'claude', 'messages', 'anthropic-messages', 'openai-response', 'openai-responses', 'response', 'responses'].includes(String(t).toLowerCase())),
      cacheRatio: price?.cache_ratio != null && price.cache_ratio !== '' && Number.isFinite(Number(price.cache_ratio)) ? Number(price.cache_ratio) : null,
      billingMode: price?.billing_mode || '',
      quotaType: typeof price?.quota_type === 'number' ? price.quota_type : null,
      modelPrice: Number(price?.model_price) || null,
      modelRatio: Number(price?.model_ratio) || null,
      completionRatio: Number(price?.completion_ratio) || null,
      pricingInfo: price?.billing_mode === 'tiered_expr' ? '分层计费；上下文总量可能影响阶梯费率' : '',
      ...caps,
      suggested,
    };
  }
  return {
    models,
    metadata,
    source: 'openai',
    docs: 'https://docs.newapi.pro/zh/docs/api/ai-model/chat/openai/createchatcompletion',
  };
}

function buildProbePayload(savedModel, modelName, baseInput, budget = 512) {
  const effectiveModel = savedModel
    ? {
        ...savedModel,
        model: modelName,
        maxOutputTokens: Math.max(budget, Number(savedModel.maxOutputTokens || budget)),
      }
    : {
        model: modelName,
        maxOutputTokens: budget,
        maxTokensMode: 'completion',
      };
  return prepareUpstreamRequest({...baseInput, max_completion_tokens: budget}, effectiveModel);
}

function extractProbeText(obj) {
  let contentText = '';
  if (typeof obj?.content === 'string') contentText = obj.content;
  else if (Array.isArray(obj?.content)) {
    contentText = obj.content.map(part => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : '')).join('');
  }
  return contentText + (obj?.reasoning_content || obj?.reasoning || obj?.refusal || '');
}

function hasMessageReply(m) {
  return Boolean(extractProbeText(m).trim());
}

export async function testModel({providerId, model, alias, kind = 'chat'}, {fetchImpl = fetch, credentials = provider} = {}) {
  if (!model || typeof model !== 'string') throw new Error('请选择测试模型');
  const p = credentials(providerId);
  const saved = load().selected.find(x => alias ? x.alias === alias && x.providerId === providerId : x.providerId === providerId && x.model === model);
  const protocol = resolveApiProtocol(saved || {model}, p.baseUrl);
  if (protocol !== 'chat-completions') return testNativeProtocol(p, saved || {model, providerId}, kind, {fetchImpl});
  const start = Date.now();
  const tools = [
    {
      type: 'function',
      function: {
        name: 'bridge_probe',
        description: 'Return a local probe result. No file or network access.',
        parameters: {type: 'object', properties: {value: {type: 'string'}}, required: ['value'], additionalProperties: false},
      },
    },
  ];
  const messages = [
    {
      role: 'user',
      content: kind === 'tools' ? 'Call bridge_probe with value "ok". Do not access files or the internet.' : 'Reply with exactly OK. This is a synthetic connection test.',
    },
  ];
  const baseInput = {
    messages,
    ...(kind === 'tools' ? {tools, tool_choice: {type: 'function', function: {name: 'bridge_probe'}}} : {}),
  };
  let budget = 512;
  let d = await requestJson(p, '/chat/completions', buildProbePayload(saved, model, baseInput, budget), {fetchImpl, model: saved});
  let choice = d.choices?.[0];
  let m = choice?.message;
  if (
    choice?.finish_reason === 'length' &&
    (m?.reasoning_content || m?.reasoning) &&
    (kind === 'tools' ? !m?.tool_calls?.length : !m?.content)
  ) {
    budget = Math.min(Math.max(Number(saved?.maxOutputTokens || 4096), 2048), 4096);
    d = await requestJson(p, '/chat/completions', buildProbePayload(saved, model, baseInput, budget), {fetchImpl, model: saved});
    choice = d.choices?.[0];
    m = choice?.message;
  }
  if (kind === 'tools') {
    const call = m?.tool_calls?.find(x => x.function?.name === 'bridge_probe');
    if (!call) throw new Error('该模型未返回标准 function tool_call');
    let args;
    try {
      args = JSON.parse(call.function.arguments);
    } catch {
      throw new Error('工具参数不是有效 JSON');
    }
    if (args.value !== 'ok') throw new Error('工具参数不符合测试要求');
    const callId = call.id || 'call_probe_1';
    let host = '';
    try {
      host = new URL(p.baseUrl).hostname.toLowerCase();
    } catch {}
    const baseModel = String(model || '').trim().split('/').pop().toLowerCase();
    const omitReasoning =
      host === 'api.openai.com' ||
      host.endsWith('.openai.azure.com') ||
      /^(?:gpt-|o[134](?:[-_]|$)|chatgpt-|codex)/i.test(baseModel);
    const rawThought =
      typeof m.reasoning_content === 'string'
        ? m.reasoning_content
        : typeof m.reasoning === 'string'
          ? m.reasoning
          : null;
    const requireToolThought =
      !omitReasoning &&
      (/deepseek.*(?:reasoner|r1|thinking)|^kimi[-_]k2|(?:kimi|moonshot).*thinking/i.test(baseModel) ||
        saved?.extraParams?.enable_thinking === true ||
        saved?.extraParams?.thinking?.type === 'enabled');
    const assistantMsg = {
      role: 'assistant',
      content: typeof m.content === 'string' ? m.content : null,
      tool_calls: (m.tool_calls || []).map((tc, idx) => ({
        id: tc === call ? callId : tc.id || `call_probe_${idx + 1}`,
        type: 'function',
        function: {name: tc.function?.name || '', arguments: tc.function?.arguments || '{}'},
        ...(tc.extra_content && !omitReasoning ? {extra_content: tc.extra_content} : {}),
      })),
      ...(!omitReasoning && rawThought !== null
        ? {reasoning_content: rawThought}
        : requireToolThought
          ? {reasoning_content: ''}
          : {}),
    };
    const finish = await requestJson(
      p,
      '/chat/completions',
      buildProbePayload(
        saved,
        model,
        {
          messages: [
            ...messages,
            assistantMsg,
            {role: 'tool', tool_call_id: callId, content: '{"value":"ok","source":"local synthetic probe"}'},
            {role: 'user', content: 'The tool succeeded. Reply with exactly OK.'},
          ],
          tools,
        },
        budget,
      ),
      {fetchImpl, model: saved},
    );
    if (!hasMessageReply(finish.choices?.[0]?.message)) {
      throw new Error('工具结果回传后没有文本回复');
    }
  } else if (!hasMessageReply(m)) {
    throw new Error('未收到文本回复');
  }
  return {ok: true, kind, protocol, latencyMs: Date.now() - start};
}

export async function testStream({providerId, model, alias}, {fetchImpl = fetch, credentials = provider} = {}) {
  if (!model || typeof model !== 'string') throw new Error('请选择测试模型');
  const p = credentials(providerId);
  const saved = load().selected.find(x => alias ? x.alias === alias && x.providerId === providerId : x.providerId === providerId && x.model === model);
  const protocol = resolveApiProtocol(saved || {model}, p.baseUrl);
  if (protocol !== 'chat-completions') return testNativeProtocol(p, saved || {model, providerId}, 'stream', {fetchImpl});
  const payload = buildProbePayload(
    saved,
    model,
    {
      messages: [{role: 'user', content: 'Reply with exactly OK. Synthetic stream test.'}],
      stream: true,
    },
    512,
  );
  const start = Date.now();
  const res = await fetchImpl(endpoint(p.baseUrl) + '/chat/completions', {
    method: 'POST',
    redirect: 'error',
    headers: buildProviderRequestHeaders(p, {jsonBody: true, accept: 'text/event-stream', model: saved}),
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(45000),
  });
  if (!res.ok) throw await httpError(res);

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('application/json')) {
    const rawBody = await readResponseText(res,4*1024*1024);
    if (rawBody.length > 1024 * 1024) throw new Error('流式响应过大');
    let parsed;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      throw new Error(extractProviderError(null, rawBody) || '供应商返回的不是有效 SSE 或 JSON');
    }
    if (parsed && typeof parsed === 'object' && (parsed.error || parsed.success === false)) {
      throw new Error(extractProviderError(parsed, rawBody) || '流式生成返回错误');
    }
    if (hasMessageReply(parsed?.choices?.[0]?.message)) {
      return {ok: true, kind: 'stream', protocol, latencyMs: Date.now() - start, events: 1, jsonFallback: true};
    }
    throw new Error('未收到标准 SSE 文本片段');
  }

  let text = '', events = 0, bytes = 0;
  for await (const raw of sseData(res.body)) {
    bytes += raw.length;
    if (bytes > 1024 * 1024) throw new Error('流式响应过大');
    const trimmed = raw.trim();
    if (!trimmed || trimmed === '[DONE]') continue;
    let d;
    try {
      d = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (d && typeof d === 'object' && (d.error || d.success === false)) {
      throw new Error(extractProviderError(d) || '流式生成返回错误');
    }
    events++;
    const delta = d.choices?.[0]?.delta ?? d.choices?.[0]?.message;
    text += extractProbeText(delta);
  }
  if (!text.trim()) throw new Error('未收到标准 SSE 文本片段');
  return {ok: true, kind: 'stream', protocol, latencyMs: Date.now() - start, events};
}

// Synthetic native-protocol probes use the same builders and consumers as real turns.
async function testNativeProtocol(p, saved, kind, {fetchImpl}) {
  const started = Date.now(), protocol = resolveApiProtocol(saved, p.baseUrl);
  const turnState = new ProtocolTurnStateStore();
  const model = {...saved, alias: saved.alias || 'probe', maxOutputTokens: Math.min(saved.maxOutputTokens || 2048, 4096)};
  const sessionId = 'probe-' + randomUUID();
  const request = {sessionId, generationConfig: {maxOutputTokens: model.maxOutputTokens}, contents: [{role: 'user', parts: [{text: kind === 'tools' ? 'Call bridge_probe with value "ok". This is a synthetic test.' : 'Reply with exactly OK. This is a synthetic connection test.'}]}]};
  if (kind === 'tools') {
    request.tools = [{functionDeclarations: [{name: 'bridge_probe', description: 'Synthetic local probe', parameters: {type: 'OBJECT', properties: {value: {type: 'STRING'}}, required: ['value']}}]}];
  }
  const send = async () => {
    const stream = kind === 'stream';
    const builder = protocol === 'anthropic-messages' ? buildAnthropicPayload : buildResponsesPayload;
    const consume = protocol === 'anthropic-messages' ? consumeAnthropicResponse : consumeResponsesStream;
    const payload = builder({request}, model, {stream, turnState});
    const {url, headers} = buildProtocolEndpointAndHeaders(protocol, p, {stream, model});
    const res = await fetchImpl(url, {method: 'POST', redirect: 'error', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(60000)});
    if (!res.ok) throw await httpError(res);
    const parts = [];
    await consume(res, {sessionId, model, turnState, emit: chunk => { for (const c of chunk.candidates || []) parts.push(...(c.content?.parts || [])); }});
    return parts;
  };
  const parts = await send();
  if (kind === 'tools') {
    const calls = parts.filter(p => p.functionCall);
    const probe = calls.find(p => p.functionCall.name === 'bridge_probe');
    if (!probe || probe.functionCall.args.value !== 'ok') throw new Error('未收到有效的 bridge_probe 工具调用');
    request.contents.push({role: 'model', parts}, {role: 'model', parts: calls.map(p => ({functionResponse: {id: p.functionCall.id, name: p.functionCall.name, response: {value: 'ok', source: 'synthetic'}}}))}, {role: 'user', parts: [{text: 'The tool succeeded. Reply with exactly OK.'}]});
    delete request.toolConfig;
    const final = await send();
    if (!final.some(p => p.text && !p.thought)) throw new Error('工具结果回传后没有文本回复');
  } else if (!parts.some(p => p.text)) throw new Error('未收到文本回复');
  return {ok: true, kind, protocol, latencyMs: Date.now() - started};
}
