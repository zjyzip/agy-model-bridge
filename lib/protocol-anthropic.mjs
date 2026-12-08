import {createHash, randomUUID} from 'node:crypto';
import {readResponseText} from './local-http.mjs';
import {messagesFor, toolsFor} from './schema-adapter.mjs';
import {sseData, responseChunk, extractProviderError} from './sse-transport.mjs';
import {validateExtraParams} from './store.mjs';
import {protocolTurnState} from './protocol-state.mjs';
import {clampOutputTokens, normalizedUsage, nativeUsage} from './protocols.mjs';
const PLACEHOLDER = 'skip_thought_signature_validator';

function isAdaptiveClaudeModel(modelId) {
  const base = String(modelId || '').trim().split('/').pop().toLowerCase();
  return /^claude-(?:(?:opus|sonnet|haiku)-)?(?:4[-.](?:[6-9]|\d{2,})|[5-9](?:[-.]|$))/i.test(base);
}

function contentBlocks(content) {
  const parts = typeof content === 'string' ? [{type: 'text', text: content}] : content || [];
  return parts.flatMap(p => {
    if (p.type === 'text') return p.text ? [{type: 'text', text: p.text}] : [];
    const url = p.image_url?.url || p.file?.file_data;
    if (url) {
      const match = /^data:([^;,]+);base64,([\s\S]+)$/.exec(url);
      const source = match ? {type: 'base64', media_type: match[1], data: match[2]} : {type: 'url', url};
      return [{type: p.type === 'file' ? 'document' : 'image', source}];
    }
    throw new Error('Messages 接口不支持此附件类型');
  });
}

export function buildAnthropicPayload(envelope, model, {turnState = protocolTurnState, stream = true} = {}) {
  const request = envelope.request || {}, messages = [], system = [];
  let missingActiveThinking=false;
  const normalized = messagesFor(request, {omitReasoningHistory: false, includeThoughtSignatures: false});
  const safeId = id => /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : 'call_' + createHash('sha256').update(id).digest('hex').slice(0, 40);
  const push = (role, blocks) => {
    if (!blocks.length) return;
    const prev = messages.at(-1);
    if (prev?.role === role) prev.content.push(...blocks);
    else messages.push({role, content: blocks});
  };
  for (const m of normalized) {
    if (m.role === 'system') { system.push(...contentBlocks(m.content)); continue; }
    if (m.role === 'tool') {
      let cancelled = false;
      try { cancelled = JSON.parse(m.content)?.cancelled === true; } catch {}
      push('user', [{type: 'tool_result', tool_use_id: safeId(m.tool_call_id), content: m.content || ' ', ...(cancelled ? {is_error: true} : {})}]);
    } else if (m.role === 'assistant') {
      const calls = m.tool_calls || [];
      const saved = turnState.getTurn({sessionId: request.sessionId, alias: model.alias, protocol: 'anthropic-messages', callIds: calls.map(c => c.id)});
      if(calls.length&&!saved?.thinkingBlocks?.length){
        const index=normalized.indexOf(m);
        const laterUser=normalized.slice(index+1).some(x=>x.role==='user');
        const cancelled=calls.every(call=>normalized.slice(index+1).some(x=>{if(x.role!=='tool'||x.tool_call_id!==call.id)return false;try{return JSON.parse(x.content)?.cancelled===true;}catch{return false;}}));
        if(!laterUser&&!cancelled)missingActiveThinking=true;
      }
      const blocks = [...(saved?.thinkingBlocks || []), ...contentBlocks(m.content)];
      if (!blocks.length && !calls.length && m.reasoning_content) blocks.push({type: 'text', text: m.reasoning_content});
      for (const c of calls) {
        const input = JSON.parse(c.function.arguments || '{}');
        blocks.push({type: 'tool_use', id: safeId(c.id), name: c.function.name, input});
      }
      push('assistant', blocks.length ? blocks : [{type: 'text', text: ' '}]);
    } else push('user', contentBlocks(m.content));
  }
  if (messages[0]?.role !== 'user') messages.unshift({role: 'user', content: [{type: 'text', text: 'Continue.'}]});
  for (const m of messages) if (m.role === 'user') m.content.sort((a, b) => Number(b.type === 'tool_result') - Number(a.type === 'tool_result'));
  let tools = toolsFor(request).map(t => ({name: t.function.name, ...(t.function.description ? {description: t.function.description} : {}), input_schema: t.function.parameters}));
  const tc = request.toolConfig?.functionCallingConfig;
  if (tc?.allowedFunctionNames?.length) tools = tools.filter(t => tc.allowedFunctionNames.includes(t.name));
  if (tc?.mode === 'ANY' && !tools.length) throw new Error('请求要求调用工具但未提供可用工具');
  const extras = validateExtraParams(model.extraParams || {}), payload = {};
  const allowed = new Set(['thinking', 'output_config', 'metadata', 'stop_sequences', 'top_k', 'service_tier']);
  for (const [key, value] of Object.entries({...extras, ...(extras.extra_body || {})})) if (allowed.has(key)) payload[key] = value;
  Object.assign(payload, {model: model.model, messages, stream});
  if (system.length) payload.system = system;
  if (tools.length) payload.tools = tools;
  if (tools.length && tc?.mode === 'NONE') payload.tool_choice = {type: 'none'};
  if (tc?.mode === 'ANY') payload.tool_choice = {type: 'any'};
  const bytes = Buffer.byteLength(JSON.stringify({messages, system, tools}), 'utf8');
  payload.max_tokens = clampOutputTokens(model, request.generationConfig?.maxOutputTokens, bytes);
  const budgets = {minimal: 1024, low: 2048, medium: 8192, high: 16384, xhigh: 32000, max: 64000};
  if (tc?.mode === 'ANY') {
    delete payload.thinking;
  } else if (!payload.thinking) {
    if (isAdaptiveClaudeModel(model.model)) {
      if (model.reasoningEffort === 'none') payload.thinking = {type: 'disabled'};
      else if (budgets[model.reasoningEffort]) {
        payload.thinking = {type: 'adaptive'};
        const effort = {minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: /opus/i.test(model.model) ? 'max' : 'high', max: /opus/i.test(model.model) ? 'max' : 'high'}[model.reasoningEffort];
        payload.output_config = {...payload.output_config, effort: payload.output_config?.effort || effort};
      }
    } else if (budgets[model.reasoningEffort] && payload.max_tokens >= 1536) {
      payload.thinking = {type: 'enabled', budget_tokens: budgets[model.reasoningEffort]};
    }
  }
  if(missingActiveThinking&&['enabled','adaptive'].includes(payload.thinking?.type))throw new Error('此工具轮次的思考签名已失效或未保存，请开始新一轮对话；未向供应商重复发送');
  if (payload.thinking?.type === 'enabled') {
    if (payload.max_tokens < 1536) delete payload.thinking;
    else payload.thinking = {...payload.thinking, budget_tokens: Math.max(1024, Math.min(Number(payload.thinking.budget_tokens) || 1024, payload.max_tokens - 512))};
  }
  if (!['enabled', 'adaptive'].includes(payload.thinking?.type)) {
    if (model.temperature != null) payload.temperature = Math.min(1, model.temperature);
    if (model.topP != null) payload.top_p = model.topP;
  }
  const stops = request.generationConfig?.stopSequences?.filter(s => typeof s === 'string' && s).slice(0, 4);
  if (stops?.length) payload.stop_sequences = stops;
  if (tools.length) tools.at(-1).cache_control = {type: 'ephemeral'};
  if (system.length) system.at(-1).cache_control = {type: 'ephemeral'};
  const user = messages.findLast(m => m.role === 'user');
  if (user?.content.length) user.content.at(-1).cache_control = {type: 'ephemeral'};
  return payload;
}

export async function consumeAnthropicResponse(upstream, {emit, sessionId, model, turnState = protocolTurnState, placeholderSig = PLACEHOLDER} = {}) {
  const blocks = new Map(), partial = new Map(), usage = {};
  let firstTokenAtMs = null, stopReason = '', stopped = false;
  const mark = () => { firstTokenAtMs ??= Date.now(); };
  const mergeUsage = value => { for (const [k, v] of Object.entries(value || {})) if (typeof v === 'number') usage[k] = Math.max(usage[k] || 0, v); };
  const addBlock = async (index, block) => {
    if (!['text', 'thinking', 'redacted_thinking', 'tool_use'].includes(block.type)) throw new Error('Messages 返回了尚不支持的内容块: ' + block.type);
    blocks.set(index, structuredClone(block));
    if (block.type === 'text' && block.text) { mark(); await emit(responseChunk([{text: block.text}])); }
    if (block.type === 'thinking' && block.thinking) { mark(); await emit(responseChunk([{text: block.thinking, thought: true}])); }
    if (block.type === 'tool_use') mark();
  };
  try {
    if ((upstream.headers.get('content-type') || '').includes('application/json')) {
      const raw = await readResponseText(upstream);
      if (raw.length > 16 * 1024 * 1024) throw new Error('供应商响应过大');
      const body = JSON.parse(raw);
      if (body.error || body.success === false) throw new Error(extractProviderError(body) || 'Messages 返回错误');
      if (body.type !== 'message' || !Array.isArray(body.content)) throw new Error('Messages 返回格式无效');
      for (const [i, b] of body.content.entries()) await addBlock(i, b);
      mergeUsage(body.usage); stopReason = body.stop_reason; stopped = true;
    } else {
      for await (const raw of sseData(upstream.body)) {
        if (raw === '[DONE]') break;
        const ev = JSON.parse(raw);
        if (ev.type === 'error' || ev.error || ev.success === false) throw new Error(extractProviderError(ev) || 'Messages 流式错误');
        if (ev.type === 'message_start') mergeUsage(ev.message?.usage);
        else if (ev.type === 'content_block_start') await addBlock(ev.index, ev.content_block);
        else if (ev.type === 'content_block_delta') {
          const b = blocks.get(ev.index), d = ev.delta;
          if (!b) throw new Error('Messages 收到缺少起始块的增量');
          if (d.type === 'text_delta') { b.text = (b.text || '') + d.text; mark(); await emit(responseChunk([{text: d.text}])); }
          else if (d.type === 'thinking_delta') { b.thinking = (b.thinking || '') + d.thinking; if (d.thinking) {mark(); await emit(responseChunk([{text: d.thinking, thought: true}]));} }
          else if (d.type === 'signature_delta') b.signature = (b.signature || '') + d.signature;
          else if (d.type === 'input_json_delta') partial.set(ev.index, (partial.get(ev.index) || '') + d.partial_json);
        } else if (ev.type === 'message_delta') { mergeUsage(ev.usage); stopReason = ev.delta?.stop_reason || stopReason; }
        else if (ev.type === 'message_stop') stopped = true;
      }
    }
    if (!stopped || !stopReason) throw new Error('Messages 流式响应未完整结束');
    const ordered = [...blocks.entries()].sort((a, b) => a[0] - b[0]);
    const calls = ordered.filter(([, b]) => b.type === 'tool_use').map(([i, b]) => {
      const args = partial.has(i) ? JSON.parse(partial.get(i) || '{}') : b.input || {};
      if (!args || typeof args !== 'object' || Array.isArray(args) || !b.name) throw new Error('Messages 工具参数无效');
      return {functionCall: {id: b.id || 'call_' + randomUUID(), name: b.name, args}, thoughtSignature: placeholderSig};
    });
    const thinkingBlocks = ordered.map(([, b]) => b).filter(b => b.type === 'thinking' ? Boolean(b.signature) : b.type === 'redacted_thinking' && Boolean(b.data)).map(b => b.type === 'thinking' ? {type: 'thinking', thinking: b.thinking || '', signature: b.signature} : {type: 'redacted_thinking', data: b.data});
    if (calls.length && thinkingBlocks.length) turnState.saveTurn({sessionId, alias: model.alias, protocol: 'anthropic-messages', callIds: calls.map(p => p.functionCall.id)}, {thinkingBlocks});
    const reasons = {end_turn: 'STOP', stop_sequence: 'STOP', tool_use: 'STOP', pause_turn: 'STOP', max_tokens: 'MAX_TOKENS', refusal: 'SAFETY', model_context_window_exceeded: 'MAX_TOKENS'};
    if (!reasons[stopReason]) throw new Error('Messages 不支持的结束状态: ' + stopReason);
    await emit(responseChunk(calls, reasons[stopReason]));
    const usageStats = normalizedUsage(usage, 'anthropic-messages');
    if (usageStats.usageReported) await emit(nativeUsage(usageStats));
    return {usageStats, firstTokenAtMs};
  } catch (error) { error.usageStats = normalizedUsage(usage, 'anthropic-messages'); error.firstTokenAtMs = firstTokenAtMs; throw error; }
}
