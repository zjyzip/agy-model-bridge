import {createHash, randomUUID} from 'node:crypto';
import {readResponseText} from './local-http.mjs';
import {messagesFor, toolsFor, schemaForOpenAI} from './schema-adapter.mjs';
import {sseData, responseChunk, extractProviderError} from './sse-transport.mjs';
import {normalizeTokenMode, validateExtraParams} from './store.mjs';
import {protocolTurnState} from './protocol-state.mjs';
import {clampOutputTokens, normalizedUsage, nativeUsage} from './protocols.mjs';

function responseContent(content, assistant = false) {
  const parts = typeof content === 'string' ? [{type: 'text', text: content}] : content || [];
  return parts.flatMap(p => {
    if (p.type === 'text') return p.text ? [{type: assistant ? 'output_text' : 'input_text', text: p.text}] : [];
    if (!assistant && p.type === 'image_url') return [{type: 'input_image', image_url: p.image_url.url, detail: 'auto'}];
    if (!assistant && p.type === 'file') {
      const data = p.file.file_data;
      return /^https:\/\//.test(data) ? [{type: 'input_file', file_url: data}] : [{type: 'input_file', filename: p.file.filename || 'document.pdf', file_data: data}];
    }
    throw new Error('Responses 接口不支持此附件类型');
  });
}

export function buildResponsesPayload(envelope, model, {turnState = protocolTurnState, stream = true} = {}) {
  const request = envelope.request || {}, input = [], instructions = [];
  const messages = messagesFor(request, {omitReasoningHistory: true, includeThoughtSignatures: false});
  for (const m of messages) {
    if (m.role === 'system') { instructions.push(m.content); continue; }
    if (m.role === 'tool') { input.push({type: 'function_call_output', call_id: m.tool_call_id, output: m.content || ' '}); continue; }
    const calls = m.tool_calls || [];
    if (m.role === 'assistant') {
      const saved = turnState.getTurn({sessionId: request.sessionId, alias: model.alias, protocol: 'openai-responses', callIds: calls.map(c => c.id)});
      for (const r of saved?.reasoningItems || []) if (r.encrypted_content) input.push(r);
    }
    const content = responseContent(m.content, m.role === 'assistant');
    if (content.length) input.push({type: 'message', role: m.role, content});
    for (const c of calls) input.push({type: 'function_call', call_id: c.id, name: c.function.name, arguments: c.function.arguments || '{}'});
  }
  const extras = validateExtraParams(model.extraParams || {}), payload = {};
  const allowed = new Set(['reasoning', 'text', 'include', 'parallel_tool_calls', 'metadata', 'service_tier', 'prompt_cache_key', 'prompt_cache_retention', 'truncation']);
  for (const [key, value] of Object.entries({...extras, ...(extras.extra_body || {})})) if (allowed.has(key)) payload[key] = value;
  Object.assign(payload, {model: model.model, input, stream, store: extras.store === true});
  if (instructions.length) payload.instructions = instructions.join('\n');
  let tools = toolsFor(request).map(t => ({type: 'function', name: t.function.name, ...(t.function.description ? {description: t.function.description} : {}), parameters: t.function.parameters, strict: false}));
  const tc = request.toolConfig?.functionCallingConfig;
  if (tc?.allowedFunctionNames?.length) tools = tools.filter(t => tc.allowedFunctionNames.includes(t.name));
  if (tc?.mode === 'ANY' && !tools.length) throw new Error('请求要求调用工具但未提供可用工具');
  if (tools.length) payload.tools = tools;
  if (tools.length && tc?.mode === 'NONE') payload.tool_choice = 'none';
  if (tc?.mode === 'ANY') payload.tool_choice = 'required';
  if (model.reasoningEffort && model.reasoningEffort !== 'off') {
    payload.reasoning = {...payload.reasoning, effort: model.reasoningEffort === 'max' ? 'xhigh' : model.reasoningEffort};
    if (model.reasoningEffort !== 'none') payload.reasoning.summary ??= 'auto';
    else delete payload.reasoning.summary;
  } else if (model.supportsThinking === true && !payload.reasoning) payload.reasoning = {summary: 'auto'};
  if (!payload.store && payload.reasoning?.effort !== 'none' && payload.reasoning) payload.include = [...new Set([...(Array.isArray(payload.include) ? payload.include : []), 'reasoning.encrypted_content'])];
  if (model.temperature != null) payload.temperature = model.temperature;
  if (model.topP != null) payload.top_p = model.topP;
  if (extras.verbosity) payload.text = {...payload.text, verbosity: extras.verbosity};
  if (request.generationConfig?.responseMimeType === 'application/json') {
    const schema = request.generationConfig.responseJsonSchema ?? request.generationConfig.responseSchema;
    payload.text = {...payload.text, format: schema ? {type: 'json_schema', name: 'structured_output', schema: schemaForOpenAI(schema), strict: false} : {type: 'json_object'}};
  }
  if (!payload.prompt_cache_key && model.sendPromptCacheKey && request.sessionId != null) payload.prompt_cache_key = 'agy_' + createHash('sha256').update(String(request.sessionId) + ':' + String(model.alias || model.model)).digest('hex').slice(0, 24);
  if (normalizeTokenMode(model) !== 'omit') payload.max_output_tokens = clampOutputTokens(model, request.generationConfig?.maxOutputTokens, Buffer.byteLength(JSON.stringify({input, tools, instructions}), 'utf8'));
  return payload;
}

export async function consumeResponsesStream(upstream, {emit, sessionId, model, turnState = protocolTurnState, placeholderSig = 'skip_thought_signature_validator'} = {}) {
  const items = new Map(), deltas = new Set(), indexIds = new Map();
  let firstTokenAtMs = null, response = null, completed = false, usage = {};
  const mark = () => { firstTokenAtMs ??= Date.now(); };
  const itemKey = ev => ev.item_id || ev.item?.id || indexIds.get(ev.output_index) || 'index_' + ev.output_index;
  const upsert = (ev, item) => {
    const key = itemKey({...ev, item});
    if (ev.output_index != null) indexIds.set(ev.output_index, key);
    items.set(key, {...items.get(key), ...structuredClone(item), _index: ev.output_index ?? items.get(key)?._index ?? items.size});
    return key;
  };
  const outputItem = async (ev, item) => {
    const key = upsert(ev, item);
    if (item.type === 'message') {
      for (const [i, part] of (item.content || []).entries()) {
        const deltaKey = key + ':text:' + i;
        if (!deltas.has(deltaKey)) {
          const text = part.text || part.refusal;
          if (text) {mark(); await emit(responseChunk([{text}])); deltas.add(deltaKey);}
        }
      }
    } else if (item.type === 'reasoning') {
      for (const [i, part] of (item.summary || []).entries()) {
        const deltaKey = key + ':thought:' + i;
        if (!deltas.has(deltaKey) && part.text) {mark(); await emit(responseChunk([{text: part.text, thought: true}])); deltas.add(deltaKey);}
      }
    } else if (item.type === 'function_call') mark();
    else if (!['message', 'reasoning'].includes(item.type)) throw new Error('Responses 返回了尚不支持的输出项: ' + item.type);
  };
  const finish = async body => {
    if (body.error || body.status === 'failed' || body.status === 'cancelled') throw new Error(extractProviderError(body) || 'Responses 生成失败');
    for (const [i, item] of (body.output || []).entries()) await outputItem({output_index: i}, item);
    usage = body.usage || usage; response = body; completed = true;
  };
  try {
    if ((upstream.headers.get('content-type') || '').includes('application/json')) {
      const text = await readResponseText(upstream);
      if (text.length > 16 * 1024 * 1024) throw new Error('供应商响应过大');
      const body = JSON.parse(text);
      if (!body.output && !body.error) throw new Error('Responses 返回格式无效');
      await finish(body);
    } else {
      for await (const raw of sseData(upstream.body)) {
        if (raw === '[DONE]') break;
        const ev = JSON.parse(raw);
        if (ev.type === 'error' || ev.type === 'response.failed' || ev.error) throw new Error(extractProviderError(ev.response || ev) || 'Responses 流式错误');
        if (ev.type === 'response.output_item.added') upsert(ev, ev.item);
        else if (ev.type === 'response.output_item.done') await outputItem(ev, ev.item);
        else if (['response.output_text.delta', 'response.refusal.delta', 'response.reasoning_summary_text.delta', 'response.reasoning_text.delta'].includes(ev.type)) {
          const thought = ev.type.includes('reasoning'), key = itemKey(ev) + (thought ? ':thought:' + (ev.summary_index ?? 0) : ':text:' + (ev.content_index ?? 0));
          if (ev.delta) { deltas.add(key); mark(); await emit(responseChunk([{text: ev.delta, ...(thought ? {thought: true} : {})}])); }
        } else if (ev.type === 'response.function_call_arguments.delta') {
          const key = itemKey(ev), old = items.get(key) || {type: 'function_call', _index: ev.output_index ?? items.size};
          old.arguments = (old.arguments || '') + ev.delta; items.set(key, old); mark();
        } else if (ev.type === 'response.function_call_arguments.done') {
          const key = itemKey(ev); items.set(key, {...items.get(key), type: 'function_call', arguments: ev.arguments, ...(ev.name ? {name: ev.name} : {})});
        } else if (ev.type === 'response.completed' || ev.type === 'response.incomplete') await finish(ev.response);
      }
    }
    if (!completed) throw new Error('Responses 流式响应未完整结束');
    const ordered = [...items.values()].sort((a, b) => a._index - b._index);
    const calls = ordered.filter(x => x.type === 'function_call').map(x => {
      const args = JSON.parse(x.arguments || '{}');
      if (!x.name || !args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Responses 工具参数无效');
      return {functionCall: {id: x.call_id || x.id || 'call_' + randomUUID(), name: x.name, args}, thoughtSignature: placeholderSig};
    });
    const reasoningItems = ordered.filter(x => x.type === 'reasoning' && x.encrypted_content).map(x => ({type: 'reasoning', ...(x.id ? {id: x.id} : {}), summary: Array.isArray(x.summary) ? x.summary : [], encrypted_content: x.encrypted_content}));
    if (calls.length && reasoningItems.length) turnState.saveTurn({sessionId, alias: model.alias, protocol: 'openai-responses', callIds: calls.map(c => c.functionCall.id)}, {reasoningItems});
    const reason = response?.incomplete_details?.reason;
    if (response?.status === 'incomplete' && !['max_output_tokens', 'content_filter'].includes(reason)) throw new Error('Responses 未完整结束: ' + (reason || 'unknown'));
    await emit(responseChunk(calls, reason === 'max_output_tokens' ? 'MAX_TOKENS' : reason === 'content_filter' ? 'SAFETY' : 'STOP'));
    const usageStats = normalizedUsage(usage, 'openai-responses');
    if (usageStats.usageReported) await emit(nativeUsage(usageStats));
    return {usageStats, firstTokenAtMs};
  } catch (error) { error.usageStats = normalizedUsage(usage, 'openai-responses'); error.firstTokenAtMs = firstTokenAtMs; throw error; }
}
