import {readResponseText} from './local-http.mjs';
import {providerFetch} from './provider-fetch.mjs';
import {createHash,randomUUID} from 'node:crypto';
import {schemaForOpenAI, messagesFor, toolsFor} from './schema-adapter.mjs';
import {sseData, responseChunk, postStream, extractProviderError, httpError} from './sse-transport.mjs';
import {SignatureStore, PLACEHOLDER_SIGNATURE} from './signature-vault.mjs';
import {provider,endpoint,load,atomicJson,root,readJson} from './store.mjs';
import {join} from 'node:path';
import {prepareUpstreamRequest} from './gateway.mjs';
import {resolveApiProtocol, buildProtocolEndpointAndHeaders, normalizedUsage} from './protocols.mjs';
import {buildAnthropicPayload, consumeAnthropicResponse} from './protocol-anthropic.mjs';
import {buildResponsesPayload, consumeResponsesStream} from './protocol-responses.mjs';


let signatureStore = null;
export async function flushNativeSignatures(){await signatureStore?.flush();}
export function signaturePersistenceWarning(){return signatureStore?.persistenceError||'';}
function getSignatureStore() {
  if (signatureStore) return signatureStore;
  try {
    signatureStore = new SignatureStore(join(root, 'native-signatures.json'));
  } catch {
    signatureStore = new SignatureStore(null);
  }
  return signatureStore;
}

export const PREFIX = 'agy-native-';
const file = join(root, 'native-slots.json');
export const idFor = m => PREFIX + createHash('sha256').update(m.alias).digest('hex').slice(0, 18);

export function resolveNative(id, models = load().selected) {
  return models.find(m => idFor(m) === id);
}

export function resolveSupportsThinking(m) {
  if (m?.supportsThinking === true) return true;
  if (m?.supportsThinking === false) return false;
  if (m?.reasoningEffort === 'none') return false;
  return Boolean(
    (m?.reasoningEffort && m.reasoningEffort !== 'off') ||
    m?.extraParams?.enable_thinking ||
    m?.extraParams?.thinking ||
    m?.extraParams?.reasoning,
  );
}

const IMAGE_MIME_TYPES = {
  'text/plain': true,
  'image/png': true,
  'image/jpeg': true,
  'image/webp': true,
  'image/gif': true,
};

export function injectCatalogue(original, models = null) {
  const state = models === null ? load() : null;
  const list = models ?? state.selected;
  const source = structuredClone(original);
  if (!list.length) return source;

  const providers = state?.providers ?? load().providers;
  const originalModels = source.models || {};
  const occupied = new Set(Object.values(originalModels).map(m => m.model));
  const slots = readJson(file, {});
  const ids = [];
  const details = {...originalModels};
  const usedLabels = new Set(Object.values(details).map(m => m?.displayName).filter(Boolean));
  let changed = false;

  for (const m of list) {
    const id = idFor(m);
    if (Object.hasOwn(originalModels, id) || Object.hasOwn(source.groupedModels || {}, id)) continue;
    let slot = slots[id];
    if (slot === undefined || occupied.has('MODEL_PLACEHOLDER_M' + slot)) {
      slot = undefined;
      for (let n = 1200; n < 1650; n++) {
        if (!occupied.has('MODEL_PLACEHOLDER_M' + n) && !Object.values(slots).includes(n)) {
          slot = n;
          break;
        }
      }
      if (slot === undefined) throw new Error('原生模型空闲编号不足');
      slots[id] = slot;
      changed = true;
    }
    occupied.add('MODEL_PLACEHOLDER_M' + slot);

    const contextTokens = Number(m.contextTokens ?? m.maxInputTokens ?? 128000);
    const maxOutputTokens = Number(m.maxOutputTokens ?? 16384);
    const supportsImages = Boolean(m.supportsImages);
    const supportsThinking = resolveSupportsThinking(m);
    const hostLabel = new URL(providers.find(p => p.id === m.providerId)?.baseUrl || 'https://unknown.invalid').host;

    let label = m.displayName || `${m.model} (${hostLabel})`;
    if (usedLabels.has(label)) label += ` (${hostLabel})`;
    const baseLabel = label;
    for (let n = 2; usedLabels.has(label); n++) label = `${baseLabel} #${n}`;
    usedLabels.add(label);
    // Provider enum describes the host codec only; external requests are caught locally before Google.
    details[id] = {
      displayName: label,
      model: 'MODEL_PLACEHOLDER_M' + slot,
      apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
      modelProvider: 'MODEL_PROVIDER_GOOGLE',
      maxTokens: contextTokens,
      maxOutputTokens,
      supportsImages,
      supportsThinking,
      recommended: true,
      quotaInfo: {remainingFraction: 1},
      supportedMimeTypes: supportsImages ? {...IMAGE_MIME_TYPES} : {'text/plain': true},
    };
    ids.push(id);
  }

  if (changed) atomicJson(file, slots);
  if (!ids.length) return source;

  const baseSorts = source.agentModelSorts?.length
    ? source.agentModelSorts
    : [{displayName: 'Recommended', groups: [{displayName: 'Models', modelIds: []}]}];
  const sorts = baseSorts.map(sort => {
    const [first, ...rest] = sort.groups || [];
    const head = first
      ? {...first, modelIds: [...(first.modelIds || []), ...ids.filter(id => !(first.modelIds || []).includes(id))]}
      : {displayName: 'Models', modelIds: [...ids]};
    return {...sort, groups: [head, ...rest]};
  });
  return {...source, models: details, agentModelSorts: sorts};
}

function isCompleteJsonObject(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return false;
  try {
    const parsed = JSON.parse(trimmed);
    return Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed));
  } catch {
    return false;
  }
}

function createToolAccumulator() {
  const list = [];
  const byIndex = new Map();
  const byId = new Map();

  function appendFragment(fragment, position = 0) {
    const index = fragment.index === undefined || fragment.index === null ? position : Number(fragment.index);
    if (!Number.isInteger(index) || index < 0) throw new Error('工具片段 index 无效');
    const incomingId = typeof fragment.id === 'string' ? fragment.id.trim() : '';
    const incomingName = typeof fragment.function?.name === 'string' ? fragment.function.name.trim() : '';
    const incomingArgs = typeof fragment.function?.arguments === 'string' ? fragment.function.arguments : '';
    const incomingSig = fragment.extra_content?.google?.thought_signature;

    let tool = (incomingId && byId.get(incomingId)) || byIndex.get(index) || null;
    if (tool && incomingId && tool.id && tool.id !== incomingId) {
      tool = null;
    } else if (tool && !incomingId && incomingName && tool.name && isCompleteJsonObject(tool.arguments)) {
      if (tool.name !== incomingName || incomingArgs.trim().startsWith('{') || fragment.type === 'function') {
        tool = null;
      }
    }
    if (!tool) {
      tool = {id: '', name: '', arguments: '', thoughtSignature: ''};
      list.push(tool);
    }
    byIndex.set(index, tool);

    if (incomingId) {
      tool.id = incomingId;
      byId.set(incomingId, tool);
    }
    if (incomingName) {
      if (!tool.name) {
        tool.name = incomingName;
      } else if (tool.name !== incomingName && !tool.arguments && (!incomingId || !tool.id || incomingId === tool.id)) {
        tool.name += incomingName;
      }
    }
    if (incomingArgs) {
      tool.arguments += incomingArgs;
    }
    if (typeof incomingSig === 'string' && incomingSig) {
      tool.thoughtSignature = incomingSig;
    }
  }

  function appendLegacyFunctionCall(fc) {
    let tool = byIndex.get(0);
    if (!tool) {
      tool = {id: '', name: '', arguments: '', thoughtSignature: ''};
      list.push(tool);
      byIndex.set(0, tool);
    }
    if (typeof fc.name === 'string' && fc.name) {
      if (!tool.name) tool.name = fc.name;
      else if (tool.name !== fc.name && !tool.arguments) tool.name += fc.name;
    }
    if (typeof fc.arguments === 'string' && fc.arguments) {
      tool.arguments += fc.arguments;
    }
  }

  function toParts() {
    const parts = list.map(call => {
      if (!call.name) throw new Error('模型返回的工具调用缺少名称');
      const rawArgs = call.arguments.trim();
      const args = !rawArgs || rawArgs === 'null' ? {} : JSON.parse(rawArgs);
      if (!args || Array.isArray(args) || typeof args !== 'object') throw new Error('工具参数不是 JSON 对象');
      return {
        functionCall: {id: call.id || 'call_' + randomUUID(), name: call.name, args},
        thoughtSignature: call.thoughtSignature || PLACEHOLDER_SIGNATURE,
      };
    });
    if (parts.length) getSignatureStore().conceal(parts);
    return parts;
  }

  return {appendFragment, appendLegacyFunctionCall, toParts, hasCalls: () => list.length > 0};
}

function imageUrlToNativePart(rawImageUrl) {
  const url = typeof rawImageUrl === 'string' ? rawImageUrl : rawImageUrl?.url;
  if (typeof url !== 'string' || !url) return null;
  const dataMatch = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(url.trim());
  if (dataMatch) {
    return {inlineData: {mimeType: dataMatch[1].toLowerCase(), data: dataMatch[2].replace(/\s+/g, '')}};
  }
  if (/^https?:\/\//i.test(url.trim())) {
    return {text: `![image](${url.trim()})`};
  }
  return null;
}

function extractOutputParts(obj) {
  const rawParts = [];
  const content = obj?.content;
  if (typeof content === 'string' && content) {
    rawParts.push({text: content});
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === 'string' && part) {
        rawParts.push({text: part});
      } else if (typeof part?.text === 'string' && part.text) {
        rawParts.push({text: part.text});
      } else if (part?.type === 'image_url') {
        const imgPart = imageUrlToNativePart(part.image_url);
        if (imgPart) rawParts.push(imgPart);
      }
    }
  }
  if (Array.isArray(obj?.images)) {
    for (const img of obj.images) {
      const imgPart = imageUrlToNativePart(img?.image_url ?? img);
      if (imgPart) rawParts.push(imgPart);
    }
  }
  if (!rawParts.length && typeof obj?.refusal === 'string' && obj.refusal) {
    rawParts.push({text: obj.refusal});
  }
  const merged = [];
  for (const part of rawParts) {
    const prev = merged[merged.length - 1];
    if (prev && typeof prev.text === 'string' && typeof part.text === 'string') {
      prev.text += part.text;
    } else {
      merged.push(part);
    }
  }
  return merged;
}

function extractReasoningDelta(obj) {
  if (typeof obj?.reasoning_content === 'string' && obj.reasoning_content) return obj.reasoning_content;
  if (typeof obj?.reasoning === 'string' && obj.reasoning) return obj.reasoning;
  return '';
}

function usageChunkFromOpenAI(usage) {
  const promptTokens = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0;
  const completionTokens = Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0;
  const reasoningTokens =
    Number(usage.completion_tokens_details?.reasoning_tokens ?? usage.output_tokens_details?.reasoning_tokens ?? 0) || 0;
  const totalTokens = Number(usage.total_tokens) || promptTokens + completionTokens;
  const cachedTokens =
    Number(
      usage.prompt_tokens_details?.cached_tokens ??
        usage.input_tokens_details?.cached_tokens ??
        usage.prompt_cache_hit_tokens ??
        usage.cache_read_input_tokens ??
        0,
    ) || 0;
  const candidatesTokenCount =
    reasoningTokens > 0 && completionTokens >= reasoningTokens ? completionTokens - reasoningTokens : completionTokens;
  return {
    usageMetadata: {
      promptTokenCount: promptTokens,
      candidatesTokenCount,
      totalTokenCount: totalTokens,
      cachedContentTokenCount: cachedTokens,
      ...(reasoningTokens > 0 ? {thoughtsTokenCount: reasoningTokens} : {}),
    },
  };
}

export function nativePayload(envelope, model, {providerBaseUrl = ''} = {}) {
  const request = structuredClone(envelope.request || {});
  getSignatureStore().reveal(request.contents, {stripUnknown: true});

  let host = '';
  try {
    if (providerBaseUrl) host = new URL(providerBaseUrl).hostname.toLowerCase();
  } catch {}
  const baseModel = String(model.model || '').trim().split('/').pop().toLowerCase();
  const isOpenAIFamily = /^(?:gpt-|o[134](?:[-_]|$)|chatgpt-|codex)/i.test(baseModel);
  const omitReasoningHistory =
    host === 'api.openai.com' || host.endsWith('.openai.azure.com') || isOpenAIFamily;
  const includeThoughtSignatures = !omitReasoningHistory && /gemini/i.test(baseModel);
  const requireToolReasoningContent =
    !omitReasoningHistory &&
    (/deepseek.*(?:reasoner|r1|thinking)|^kimi[-_]k2|(?:kimi|moonshot).*thinking/i.test(baseModel) ||
      model.extraParams?.enable_thinking === true ||
      model.extraParams?.thinking?.type === 'enabled');

  const messages = messagesFor(request, {
    omitReasoningHistory,
    requireToolReasoningContent,
    includeThoughtSignatures,
  });
  const toolConfig = request.toolConfig?.functionCallingConfig;
  let tools = toolsFor(request);
  if (toolConfig?.allowedFunctionNames?.length) {
    tools = tools.filter(t => toolConfig.allowedFunctionNames.includes(t.function.name));
    if (!tools.length) throw new Error('请求中的工具白名单与工具列表不匹配');
  }
  const hostMaxOut = Number(request.generationConfig?.maxOutputTokens);
  const stopSequences = Array.isArray(request.generationConfig?.stopSequences)
    ? request.generationConfig.stopSequences.filter(s => typeof s === 'string' && s.length > 0).slice(0, 4)
    : [];
  const stopBlockedByReasoning = /^(?:o[134](?:[-_]|$)|gpt-[56]|codex)/i.test(baseModel) && model.reasoningEffort !== 'none';

  let responseFormat;
  if (request.generationConfig?.responseMimeType === 'application/json') {
    const rawSchema = request.generationConfig.responseJsonSchema ?? request.generationConfig.responseSchema;
    responseFormat =
      rawSchema && typeof rawSchema === 'object'
        ? {type: 'json_schema', json_schema: {name: 'structured_output', schema: schemaForOpenAI(rawSchema)}}
        : {type: 'json_object'};
  }

  const derivedCacheKey =
    model.sendPromptCacheKey === true &&
    !model.extraParams?.prompt_cache_key &&
    request.sessionId !== undefined &&
    request.sessionId !== null &&
    String(request.sessionId).length > 0
      ? 'agy_' + createHash('sha256').update(String(request.sessionId) + ':' + String(model.alias || model.model)).digest('hex').slice(0, 24)
      : undefined;

  const payload = prepareUpstreamRequest(
    {
      messages,
      stream: true,
      ...(model.includeUsage !== false ? {stream_options: {include_usage: true}} : {}),
      ...(derivedCacheKey ? {prompt_cache_key: derivedCacheKey} : {}),
      ...(tools.length ? {tools} : {}),
      ...(Number.isFinite(hostMaxOut) && hostMaxOut > 0 ? {max_completion_tokens: hostMaxOut} : {}),
      ...(stopSequences.length && !stopBlockedByReasoning ? {stop: stopSequences} : {}),
      ...(responseFormat ? {response_format: responseFormat} : {}),
    },
    model,
  );
  const mode = toolConfig?.mode;
  if (mode === 'NONE') {
    if (payload.tools?.length) payload.tool_choice = 'none';
  } else if (mode === 'ANY') {
    if (!payload.tools?.length) throw new Error('请求要求调用工具但未提供可用工具');
    payload.tool_choice = 'required';
  } else if (mode && mode !== 'AUTO' && mode !== 'MODE_UNSPECIFIED' && mode !== 'VALIDATED') {
    throw new Error('不支持的工具调用策略');
  }
  return payload;
}

const FINISH_REASONS = {
  stop: 'STOP',
  end_turn: 'STOP',
  stop_sequence: 'STOP',
  eos: 'STOP',
  pause_turn: 'STOP',
  compaction: 'STOP',
  other: 'STOP',
  finish_reason_unspecified: 'STOP',
  language: 'STOP',
  tool_calls: 'STOP',
  tool_use: 'STOP',
  function_call: 'STOP',
  length: 'MAX_TOKENS',
  max_tokens: 'MAX_TOKENS',
  model_context_window_exceeded: 'MAX_TOKENS',
  content_filter: 'SAFETY',
  safety: 'SAFETY',
  sensitive: 'SAFETY',
  refusal: 'SAFETY',
  recitation: 'SAFETY',
  prohibited_content: 'SAFETY',
  image_safety: 'SAFETY',
  image_prohibited_content: 'SAFETY',
  image_other: 'SAFETY',
  blocklist: 'SAFETY',
  spii: 'SAFETY',
};

const ERROR_FINISH_REASONS = new Set([
  'error',
  'network_error',
  'abort',
  'aborted',
  'cancelled',
  'canceled',
  'failed',
  'malformed_function_call',
  'unexpected_tool_call',
]);

function resolveFinishReason(rawReason, {hasOutput = false} = {}) {
  const key = String(rawReason || '').trim().toLowerCase();
  if (ERROR_FINISH_REASONS.has(key)) {
    throw new Error(`第三方流式生成异常中断 (${rawReason})`);
  }
  const mapped = FINISH_REASONS[key];
  if (!mapped) throw new Error('不支持的生成结束状态: ' + rawReason);
  return mapped;
}

export async function generateNative(
  envelope,
  res,
  {onRecord = () => {}, resolve = resolveNative, credentials = provider, fetchImpl = providerFetch, retryDelay = 600} = {},
) {
  const model = resolve(envelope.model);
  if (!model) throw new Error('未注册的第三方原生模型；不会回退官方服务');
  const startedAt = Date.now();
  let protocol = 'chat-completions', status = 0, ok = false, failure = '', firstTokenAtMs = null;
  let usageStats = normalizedUsage(), payload, p;
  const controller = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) controller.abort();
  });
  let sent = false;
  const emit = chunk => {
    if (chunk.candidates?.some(c => c.content?.parts?.some(p => p.text || p.functionCall || p.inlineData))) firstTokenAtMs ??= Date.now();
    if (!sent) {
      res.writeHead(200, {'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache'});
      sent = true;
    }
    return res.write('data: ' + JSON.stringify({response: chunk}) + '\r\n\r\n');
  };

  try {
    p = credentials(model.providerId);
    protocol = resolveApiProtocol(model, p.baseUrl);
    payload = protocol === 'anthropic-messages' ? buildAnthropicPayload(envelope, model) : protocol === 'openai-responses' ? buildResponsesPayload(envelope, model) : nativePayload(envelope, model, {providerBaseUrl: p.baseUrl});
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15 * 60 * 1000)]);
    const route = buildProtocolEndpointAndHeaders(protocol, p, {model});
    const upstream = await postStream(route.url, {method: 'POST', headers: route.headers, redirect: 'error', signal, body: JSON.stringify(payload)}, {fetch: fetchImpl, delay: retryDelay});
    status = upstream.status;
    if (!upstream.ok) throw await httpError(upstream);
    if (protocol !== 'chat-completions') {
      const consume = protocol === 'anthropic-messages' ? consumeAnthropicResponse : consumeResponsesStream;
      const result = await consume(upstream, {emit, sessionId: envelope.request?.sessionId, model});
      usageStats = result.usageStats;
      firstTokenAtMs = result.firstTokenAtMs ?? firstTokenAtMs;
      ok = true; res.end(); return;
    }

    const contentType = (upstream.headers.get('content-type') || '').toLowerCase();
    if (contentType.includes('application/json')) {
      const rawBody = await readResponseText(upstream);
      if (rawBody.length > 16 * 1024 * 1024) throw new Error('供应商响应过大');
      let body;
      try {
        body = JSON.parse(rawBody);
      } catch {
        throw new Error(extractProviderError(null, rawBody) || '供应商返回的不是有效 JSON');
      }
      if (body?.error || body?.success === false) {
        throw new Error(extractProviderError(body, rawBody) || '第三方生成失败');
      }
      const choice = body?.choices?.find(x => x.index === 0 || x.index === undefined) ?? body?.choices?.[0];
      if (!choice) throw new Error('第三方响应未包含有效生成结果');
      const m = choice.message || {};
      const toolsAcc = createToolAccumulator();
      const reasoning = extractReasoningDelta(m);
      if (reasoning) emit(responseChunk([{text: reasoning, thought: true}]));
      const outParts = extractOutputParts(m);
      if (outParts.length) emit(responseChunk(outParts));
      for (const [pos, tc] of (m.tool_calls || []).entries()) toolsAcc.appendFragment(tc, pos);
      if (m.function_call) toolsAcc.appendLegacyFunctionCall(m.function_call);
      const nonNullReason = choice.finish_reason && String(choice.finish_reason).toLowerCase() !== 'null' ? choice.finish_reason : '';
      const mapped = nonNullReason
        ? resolveFinishReason(nonNullReason, {hasOutput: Boolean(reasoning || outParts.length || toolsAcc.hasCalls())})
        : 'STOP';
      emit(responseChunk(toolsAcc.toParts(), mapped));
      if (body.usage) { usageStats = normalizedUsage(body.usage); emit(usageChunkFromOpenAI(body.usage)); }
      ok = true;
      res.end();
      return;
    }

    let finished = false;
    let sawOutput = false;
    const toolsAcc = createToolAccumulator();
    for await (const raw of sseData(upstream.body)) {
      if (!raw || !raw.trim()) continue;
      if (raw === '[DONE]') {
        if (!finished && sawOutput) {
          emit(responseChunk(toolsAcc.toParts(), 'STOP'));
          finished = true;
        }
        break;
      }
      const event = JSON.parse(raw);
      if (event.error || event.success === false) {
        const msg = extractProviderError(event) || '第三方生成失败';
        throw new Error(msg);
      }
      const choice = event.choices?.find(x => x.index === 0 || x.index === undefined);
      if (choice) {
        const d = choice.delta ?? choice.message ?? {};
        const reasoning = extractReasoningDelta(d);
        const outParts = extractOutputParts(d);
        const hasToolFragments = Boolean((d.tool_calls && d.tool_calls.length) || d.function_call);
        const hasDeltaPayload = Boolean(reasoning || outParts.length || hasToolFragments);
        if (hasDeltaPayload) firstTokenAtMs ??= Date.now();

        if (finished) {
          if (hasDeltaPayload) throw new Error('生成结束后收到额外输出片段');
        } else {
          if (reasoning) {
            sawOutput = true;
            emit(responseChunk([{text: reasoning, thought: true}]));
          }
          if (outParts.length) {
            sawOutput = true;
            emit(responseChunk(outParts));
          }
          for (const [pos, fragment] of (d.tool_calls || []).entries()) {
            sawOutput = true;
            toolsAcc.appendFragment(fragment, pos);
          }
          if (d.function_call) {
            sawOutput = true;
            toolsAcc.appendLegacyFunctionCall(d.function_call);
          }
          const rawReason =
            choice.finish_reason && String(choice.finish_reason).toLowerCase() !== 'null' ? choice.finish_reason : '';
          if (rawReason) {
            const mapped = resolveFinishReason(rawReason, {hasOutput: sawOutput || toolsAcc.hasCalls()});
            emit(responseChunk(toolsAcc.toParts(), mapped));
            finished = true;
          }
        }
      }
      if (event.usage) {
        usageStats = normalizedUsage(event.usage);
        emit(usageChunkFromOpenAI(event.usage));
      }
    }
    if (!finished) throw new Error('第三方流式响应未完成');
    ok = true;
    res.end();
  } catch (e) {
    failure = controller.signal.aborted ? 'cancelled' : e.name || 'Error';
    usageStats = e.usageStats || usageStats;
    firstTokenAtMs = e.firstTokenAtMs ?? firstTokenAtMs;
    if (controller.signal.aborted) return;
    if (sent) res.destroy();
    else {
      const failureStatus=Number.isInteger(e.status)&&e.status>=400&&e.status<=599?e.status:status>=200&&status<300?502:400;
      res.writeHead(failureStatus, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({error: {code: failureStatus, status: 'FAILED_PRECONDITION', message: e.message}}));
    }
  } finally {
    const endedAt = Date.now();
    onRecord({ts: startedAt, time: new Date(startedAt).toISOString(), alias: model.alias, model: model.model,
      displayName: model.displayName || model.model, providerId: model.providerId, provider: p?.name || '', protocol,
      status, ok, stream: true, destination: 'third-party', tools: payload?.tools?.length || 0, ...usageStats,
      ttftMs: firstTokenAtMs === null ? null : firstTokenAtMs - startedAt, durationMs: endedAt - startedAt,
      genWindowMs: firstTokenAtMs === null ? null : endedAt - firstTokenAtMs,
      modelRatio: model.modelRatio, completionRatio: model.completionRatio, quotaType: model.quotaType,
      modelPrice: model.modelPrice, cacheRatio: model.cacheRatio, customInputPrice: model.customInputPrice,
      customOutputPrice: model.customOutputPrice, error: failure});
  }
}
