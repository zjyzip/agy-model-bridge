import {createServer} from 'node:http';
import {once} from 'node:events';
import {load,provider,endpoint,normalizeTokenMode,validateExtraParams} from './store.mjs';
import {postStream, httpError} from './sse-transport.mjs';
import {buildProviderRequestHeaders} from './protocols.mjs';
import {sendJson} from './local-http.mjs';


export async function bodyJson(req, max = 16 * 1024 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > max) throw new Error('请求过大');
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString() || '{}');
}

export const json=sendJson;

export function prepareUpstreamRequest(input, model) {
  const allowed = new Set([
    'messages',
    'stream',
    'stream_options',
    'tools',
    'tool_choice',
    'parallel_tool_calls',
    'response_format',
    'temperature',
    'top_p',
    'reasoning_effort',
    'n',
    'presence_penalty',
    'frequency_penalty',
    'seed',
    'stop',
    'user',
    'logit_bias',
    'logprobs',
    'top_logprobs',
    'service_tier',
    'metadata',
    'modalities',
    'audio',
    'verbosity',
    'web_search_options',
    'prediction',
    'store',
    'prompt_cache_key',
    'prompt_cache_options',
    'prompt_cache_retention',
    'extra_body',
    'imageConfig',
    'search_parameters',
    'reasoning',
    'reasoning_split',
    'thinking',
    'think',
    'enable_thinking',
    'thinking_budget',
    'thinking_token_budget',
    'include_reasoning',
    'separate_reasoning',
    'stream_reasoning',
    'chat_template_kwargs',
    'vl_high_resolution_images',
    'enable_search',
    'search_options',
    'web_search',
    'top_k',
    'min_p',
    'min_tokens',
    'repetition_penalty',
  ]);
  const payload = {model: model.model};
  for (const [key, value] of Object.entries(input)) {
    if (allowed.has(key)) payload[key] = value;
  }

  const extras = validateExtraParams(model.extraParams || {}, {reservedMsg: '模型额外参数包含保留字段'});
  Object.assign(payload, extras);

  if (model.temperature !== null && model.temperature !== undefined) payload.temperature = model.temperature;
  if (model.topP !== null && model.topP !== undefined) payload.top_p = model.topP;
  if (model.reasoningEffort && model.reasoningEffort !== 'off') payload.reasoning_effort = model.reasoningEffort;
  if(payload.reasoning_effort&&!['none','off'].includes(payload.reasoning_effort)&&/^(?:o[134](?:[-.]|$)|gpt-[56](?:[-.]|$))/i.test(String(model.model).split('/').pop())){delete payload.temperature;delete payload.top_p;}

  const mode = normalizeTokenMode(model);
  if (mode === 'omit') {
    delete payload.max_tokens;
    delete payload.max_completion_tokens;
  } else {
    const limit = Number(model.maxOutputTokens || 16384);
    const requested = Number(input.max_completion_tokens ?? input.max_tokens ?? limit);
    let max = Math.max(1, Math.min(Number.isFinite(requested) && requested > 0 ? requested : limit, limit));
    const contextLimit = Number(model.contextTokens ?? model.maxInputTokens ?? 0);
    if (Number.isFinite(contextLimit) && contextLimit >= 4096) {
      if (max >= contextLimit) {
        max = Math.max(64, contextLimit - Math.min(2048, Math.floor(contextLimit / 4)));
      }
      if (Array.isArray(payload.messages) && payload.messages.length) {
        const promptBytes =
          Buffer.byteLength(JSON.stringify(payload.messages), 'utf8') +
          (payload.tools ? Buffer.byteLength(JSON.stringify(payload.tools), 'utf8') : 0);
        // Conservative lower-bound token estimate (~5 UTF-8 bytes/token) avoids shrinking normal turns
        // while preventing HTTP 400 context-overflow rejections on deep multi-step Executor runs.
        const minPromptTokens = Math.floor(promptBytes / 5);
        if (minPromptTokens + max > contextLimit) {
          const available = contextLimit - minPromptTokens - 256;
          max = Math.max(Math.min(1024, max), Math.min(max, available));
        }
      }
    }
    if (mode === 'max_tokens') {
      delete payload.max_completion_tokens;
      payload.max_tokens = max;
    } else if (mode === 'completion') {
      delete payload.max_tokens;
      payload.max_completion_tokens = max;
    } else {
      payload.max_completion_tokens = max;
      payload.max_tokens = max;
    }
  }
  return payload;
}

export function createGateway({token, onRequest = () => {}, resolveModel} = {}) {
  return createServer(async (req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname;
    if (req.headers.authorization !== 'Bearer ' + token) {
      return json(res, 401, {error: {message: 'Local gateway authentication required'}});
    }
    if (req.method === 'GET' && ['/v1/models', '/models'].includes(path)) {
      return json(res, 200, {
        object: 'list',
        data: load().selected.map(m => ({id: m.alias, object: 'model', owned_by: 'local-bridge'})),
      });
    }
    // Metrics are acknowledged locally, never forwarded to a model provider or Google.
    if (req.method === 'POST' && /^\/v1beta:[a-zA-Z]+$/.test(path)) {
      req.resume();
      return json(res, 200, {});
    }
    if (req.method !== 'POST' || !['/v1/chat/completions', '/chat/completions'].includes(path)) {
      return json(res, 404, {error: {message: 'Unsupported local gateway route'}});
    }
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    const timer = setTimeout(() => controller.abort(), 30 * 60 * 1000);
    timer.unref();
    try {
      const input = await bodyJson(req);
      const selected = resolveModel?null:load().selected.find(m => m.alias === input.model);
      const resolved = resolveModel ? await resolveModel(input.model) : selected ? {...selected, provider: provider(selected.providerId)} : null;
      if (!resolved) return json(res, 400, {error: {message: 'Model is not imported; no fallback is allowed'}});
      const p = resolved.provider;
      const payload = prepareUpstreamRequest(input, resolved);
      // Rebuild headers: do not forward Google credentials, client attribution, cookies or project headers.
      const upstream = await postStream(
        endpoint(p.baseUrl) + '/chat/completions',
        {
          method: 'POST',
          headers: buildProviderRequestHeaders(p, {
            jsonBody: true,
            accept: input.stream ? 'text/event-stream' : 'application/json',
            model: resolved,
          }),
          body: JSON.stringify(payload),
          redirect: 'error',
          signal: controller.signal,
        },
        {delay: 600},
      );
      onRequest({time: new Date().toISOString(), provider: p.name, model: resolved.model, status: upstream.status, stream: !!input.stream});
      if (!upstream.ok) {
        const err = await httpError(upstream);
        return json(res, upstream.status, {error: {message: err.message}});
      }
      res.writeHead(200, {
        'Content-Type': input.stream ? 'text/event-stream; charset=utf-8' : 'application/json',
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
      });
      for await (const chunk of upstream.body) {
        if (res.destroyed) break;
        if (!res.write(chunk)) await once(res, 'drain', {signal: controller.signal});
      }
      res.end();
    } catch (e) {
      if (!res.headersSent) {
        json(res, 502, {
          error: {message: e.name === 'AbortError' ? 'Gateway request cancelled or timed out' : e.message || 'Gateway request failed; check the configured provider'},
        });
      } else {
        res.destroy();
      }
    } finally {
      clearTimeout(timer);
    }
  });
}
