import {endpoint,validateCustomHeaders} from './store.mjs';

export function resolveApiProtocol(model) {
  return ['chat-completions', 'anthropic-messages', 'openai-responses'].includes(model?.apiProtocol)
    ? model.apiProtocol
    : 'chat-completions';
}

export function applyCustomHeaders(target, ...sources) {
  const keyMap = new Map(Object.keys(target).map(k => [k.toLowerCase(), k]));
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    for (const [k, v] of Object.entries(validateCustomHeaders(src))) {
      if (typeof v !== 'string' || !v) continue;
      const lower = k.toLowerCase();
      const prev = keyMap.get(lower);
      if (prev && prev !== k) delete target[prev];
      target[k] = v;
      keyMap.set(lower, k);
    }
  }
  return target;
}

export function buildProviderRequestHeaders(p, {jsonBody = false, accept = null, model = null} = {}) {
  const headers = {
    ...(jsonBody ? {'Content-Type': 'application/json'} : {}),
    ...(accept ? {Accept: accept} : {}),
  };
  applyCustomHeaders(headers, p?.userAgent ? {'User-Agent': p.userAgent} : null, p?.customHeaders, model?.customHeaders);
  headers.Authorization = 'Bearer ' + p.apiKey;
  return headers;
}

export function buildProtocolEndpointAndHeaders(protocol, p, {stream = true, model = null} = {}) {
  const base = endpoint(p.baseUrl), host = new URL(base).hostname.toLowerCase();
  const headers = {
    'Content-Type': 'application/json',
    Accept: stream ? 'text/event-stream' : 'application/json',
    ...(protocol === 'anthropic-messages' ? {'anthropic-version': '2023-06-01'} : {}),
  };
  applyCustomHeaders(headers, p?.userAgent ? {'User-Agent': p.userAgent} : null, p?.customHeaders, model?.customHeaders);
  if (protocol === 'anthropic-messages') {
    headers['x-api-key'] = p.apiKey;
    if (host !== 'api.anthropic.com') headers.Authorization = 'Bearer ' + p.apiKey;
  } else headers.Authorization = 'Bearer ' + p.apiKey;
  const path = protocol === 'anthropic-messages' ? '/messages' : protocol === 'openai-responses' ? '/responses' : '/chat/completions';
  return {url: base + path, headers};
}

export function clampOutputTokens(model, requestedTokens, promptSerializedBytes = 0) {
  const limit = Number(model.maxOutputTokens || 16384), requested = Number(requestedTokens ?? limit);
  let max = Math.max(1, Math.min(Number.isFinite(requested) && requested > 0 ? requested : limit, limit));
  const context = Number(model.contextTokens ?? model.maxInputTokens ?? 0);
  if (context >= 4096) {
    if (max >= context) max = Math.max(64, context - Math.min(2048, Math.floor(context / 4)));
    const available = context - Math.floor(promptSerializedBytes / 5) - 256;
    if (available < 1) throw new Error('上下文已超出模型窗口，请压缩会话后重试');
    max = Math.min(max, available);
  }
  return Math.max(1, Math.floor(max));
}

export function normalizedUsage(usage = {}, protocol = 'chat-completions') {
  const n = v => Number.isFinite(Number(v)) ? Math.max(0, Number(v)) : 0;
  const cachedTokens = n(usage.input_tokens_details?.cached_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? usage.cache_read_input_tokens);
  const cacheWriteTokens = n(usage.cache_creation_input_tokens);
  const inputTokens = n(usage.input_tokens ?? usage.prompt_tokens) + (protocol === 'anthropic-messages' ? cachedTokens + cacheWriteTokens : 0);
  const outputTokens = n(usage.output_tokens ?? usage.completion_tokens);
  const reasoningTokens = n(usage.output_tokens_details?.reasoning_tokens ?? usage.completion_tokens_details?.reasoning_tokens);
  return {inputTokens, outputTokens, cachedTokens, cacheWriteTokens, reasoningTokens, usageReported: Object.keys(usage).length > 0};
}
export function nativeUsage(stats) {
  return {usageMetadata: {promptTokenCount: stats.inputTokens, candidatesTokenCount: Math.max(0, stats.outputTokens - (stats.reasoningTokens || 0)), totalTokenCount: stats.inputTokens + stats.outputTokens, cachedContentTokenCount: stats.cachedTokens, ...(stats.reasoningTokens > 0 ? {thoughtsTokenCount: stats.reasoningTokens} : {})}};
}
