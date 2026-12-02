// Schema locations and literal JSON values are deliberately traversed differently.
const schemaMaps = new Set(['properties', '$defs', 'definitions', 'patternProperties', 'dependentSchemas']);
const schemaArrays = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems']);
const schemaChildren = new Set(['items', 'additionalItems', 'additionalProperties', 'unevaluatedItems', 'unevaluatedProperties', 'contains', 'propertyNames', 'not', 'if', 'then', 'else', 'contentSchema']);
const descriptorFields = new Set(['propertyOrdering', 'nullable', 'example']);
const protoFormats = new Set(['enum', 'int32', 'int64', 'uint32', 'uint64', 'float', 'double']);
const integerLimits = new Set(['minItems', 'maxItems', 'minLength', 'maxLength', 'minProperties', 'maxProperties']);

export function schemaForOpenAI(schema) {
  if (Array.isArray(schema)) return schema.map(schemaForOpenAI);
  if (schema === null || typeof schema !== 'object') return schema;
  const fields = [];
  for (const [key, value] of Object.entries(schema)) {
    if (descriptorFields.has(key)) continue;
    if (key === 'type') {
      const types = (Array.isArray(value) ? value : [value])
        .filter(type => typeof type === 'string' && type.toUpperCase() !== 'TYPE_UNSPECIFIED')
        .map(type => type.toLowerCase());
      if (types.length) fields.push([key, Array.isArray(value) ? types : types[0]]);
      continue;
    }
    if (key === 'format' && typeof value === 'string' && protoFormats.has(value.toLowerCase())) continue;
    if (integerLimits.has(key) && typeof value === 'string' && /^\d+$/.test(value)) {
      fields.push([key, Number(value)]);
    } else if (schemaMaps.has(key) && value && !Array.isArray(value) && typeof value === 'object') {
      fields.push([key, Object.fromEntries(Object.entries(value).map(([name, child]) => [name, schemaForOpenAI(child)]))]);
    } else if (schemaChildren.has(key) || schemaArrays.has(key)) {
      fields.push([key, schemaForOpenAI(value)]);
    } else {
      // const, enum, default and extension payloads contain data, not schema keywords.
      fields.push([key, structuredClone(value)]);
    }
  }
  return Object.fromEntries(fields);
}

export function toolsFor(request) {
  const tools = [];
  let unsupported = false;
  for (const group of request.tools || []) {
    if (!group || !Object.keys(group).length) continue;
    if (!Array.isArray(group.functionDeclarations)) { unsupported = true; continue; }
    for (const declaration of group.functionDeclarations) {
      if (typeof declaration?.name !== 'string' || !declaration.name.trim()) throw new Error('工具声明缺少名称');
      let parameters = schemaForOpenAI(declaration.parametersJsonSchema ?? declaration.parameters ?? {});
      if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) parameters = {};
      if (!['type', 'anyOf', 'oneOf', 'allOf', '$ref'].some(key => parameters[key])) parameters.type = 'object';
      if (parameters.type === 'object' && !parameters.properties) parameters.properties = {};
      const fn = {name: declaration.name, parameters};
      if (declaration.description) fn.description = declaration.description;
      tools.push({type: 'function', function: fn});
    }
  }
  if (unsupported && !tools.length) throw new Error('不支持请求中的非函数工具类型');
  return tools;
}

const textMimes = new Set(['application/json', 'application/xml', 'application/javascript', 'application/x-javascript', 'application/typescript', 'application/yaml', 'application/x-yaml', 'application/toml', 'application/x-sh']);
const cleanMime = value => String(value || '').split(';', 1)[0].trim().toLowerCase();
const isTextMime = mime => mime.startsWith('text/') || mime === 'image/svg+xml' || /\+(?:json|xml)$/.test(mime) || textMimes.has(mime);

function attachmentPart(part) {
  if (!part || !Object.keys(part).length) return {type: 'text', text: ''};
  if (typeof part.text === 'string') return {type: 'text', text: part.text};
  const inline = part.inlineData;
  if (inline && typeof inline.data === 'string' && typeof inline.mimeType === 'string') {
    const mime = cleanMime(inline.mimeType), data = inline.data;
    if (isTextMime(mime)) {
      const label = inline.displayName ? `[File: ${inline.displayName}]\n` : '';
      return {type: 'text', text: label + Buffer.from(data, 'base64').toString('utf8')};
    }
    if (mime.startsWith('image/')) return {type: 'image_url', image_url: {url: `data:${mime};base64,${data}`}};
    if (mime === 'application/pdf') return {type: 'file', file: {filename: inline.displayName || 'document.pdf', file_data: `data:${mime};base64,${data}`}};
    if (mime.startsWith('audio/')) {
      const subtype = mime.slice(6);
      const format = ['mpeg', 'mp3'].includes(subtype) ? 'mp3' : ['wav', 'x-wav', 'wave'].includes(subtype) ? 'wav' : subtype;
      return {type: 'input_audio', input_audio: {data, format}};
    }
  }
  const file = part.fileData;
  if (typeof file?.fileUri === 'string') {
    const mime = cleanMime(file.mimeType), uri = file.fileUri;
    if (mime.startsWith('image/') && /^(?:https:|data:image\/)/i.test(uri)) return {type: 'image_url', image_url: {url: uri}};
    if (mime === 'application/pdf' && /^(?:https:|data:application\/pdf)/i.test(uri)) return {type: 'file', file: {filename: file.displayName || 'document.pdf', file_data: uri}};
  }
  throw new Error('所选协议不支持此消息附件');
}

function joinContent(parts) {
  if (parts.every(part => part.type === 'text')) return parts.map(part => part.text).join('');
  return parts.filter(part => part.type !== 'text' || part.text.length > 0);
}
const textParts = content => typeof content === 'string' ? (content ? [{type: 'text', text: content}] : []) : content || [];

// A turn ledger separates call pairing from role labels: host tool results can have model role.
export function messagesFor(request, options = {}) {
  const {omitReasoningHistory = false, requireToolReasoningContent = false, includeThoughtSignatures = true} = options;
  const output = [], pending = [], userBuffer = [];
  let sequence = 0;
  const system = (request.systemInstruction?.parts || []).map(attachmentPart);
  if (system.length) {
    if (system.some(part => part.type !== 'text')) throw new Error('系统指令只支持文本');
    output.push({role: 'system', content: joinContent(system)});
  }

  function flushUser() {
    if (!userBuffer.length) return;
    const previous = output.at(-1);
    if (previous?.role === 'user') {
      const before = textParts(previous.content);
      if (typeof previous.content === 'string' && previous.content) before[0].text += '\n';
      previous.content = joinContent([...before, ...userBuffer]);
    } else output.push({role: 'user', content: joinContent(userBuffer)});
    userBuffer.length = 0;
  }
  function cancelOutstanding() {
    for (const call of pending.splice(0)) output.push({role: 'tool', tool_call_id: call.id,
      content: JSON.stringify({cancelled: true, error: 'Tool execution was cancelled or interrupted before completion.'})});
  }
  function pairIndex(result) {
    return pending.findIndex(call => result.id ? call.id === result.id : call.name === result.name);
  }
  function resultMessage(result) {
    const index = pairIndex(result);
    const value = typeof result.response === 'string' ? result.response : JSON.stringify(result.response ?? {});
    if (index >= 0) {
      const [call] = pending.splice(index, 1);
      output.push({role: 'tool', tool_call_id: call.id, content: value});
    } else userBuffer.push({type: 'text', text: `[Tool ${result.name || 'result'}]: ${value}`});
    userBuffer.push(...(result.parts || []).map(attachmentPart));
  }
  function assistantMessage(parts) {
    const calls = [], thoughts = [], visible = [];
    for (const part of parts) {
      if (part?.functionCall) {
        const call = part.functionCall;
        if (!call.name) throw new Error('历史工具调用缺少名称');
        const id = call.id || `call_history_${++sequence}`;
        const tool = {id, type: 'function', function: {name: call.name, arguments: JSON.stringify(call.args ?? {})}};
        if (includeThoughtSignatures && part.thoughtSignature && part.thoughtSignature !== 'skip_thought_signature_validator') {
          tool.extra_content = {google: {thought_signature: part.thoughtSignature}};
        }
        calls.push(tool); pending.push({id, name: call.name});
      } else if (part?.thought && typeof part.text === 'string') thoughts.push(part.text);
      else visible.push(attachmentPart(part));
    }
    const previous = output.at(-1);
    const merge = previous?.role === 'assistant' && !previous.tool_calls?.length;
    const message = merge ? previous : {role: 'assistant'};
    const content = joinContent([...(merge ? textParts(previous.content) : []), ...visible]);
    message.content = content || (calls.length ? null : '');
    if (!omitReasoningHistory && thoughts.length) message.reasoning_content = (message.reasoning_content || '') + thoughts.join('');
    else if (calls.length && requireToolReasoningContent && message.reasoning_content === undefined) message.reasoning_content = '';
    if (calls.length) message.tool_calls = calls;
    if (!merge) output.push(message);
  }

  for (const item of request.contents || []) {
    if (item.role && !['user', 'model'].includes(item.role)) throw new Error('不支持的历史消息角色: ' + item.role);
    const parts = [], deferred = [];
    const hasCalls = item.role === 'model' && (item.parts || []).some(part => part?.functionCall);
    for (const part of item.parts || []) {
      if (!part?.functionResponse) parts.push(part);
      else if (hasCalls && pairIndex(part.functionResponse) < 0) deferred.push(part.functionResponse);
      else resultMessage(part.functionResponse);
    }
    if (item.role === 'model') {
      if (parts.length) {
        if (pending.length) cancelOutstanding();
        flushUser(); assistantMessage(parts);
      }
      for (const result of deferred) resultMessage(result);
    } else {
      userBuffer.push(...parts.map(attachmentPart));
      if (!pending.length) flushUser();
    }
  }
  cancelOutstanding(); flushUser();
  return output;
}
