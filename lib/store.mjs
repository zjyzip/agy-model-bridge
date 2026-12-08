import {mkdirSync,readFileSync,writeFileSync,renameSync,unlinkSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {homedir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';

export const root = process.env.AGY_MODEL_BRIDGE_TEST_ROOT || join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-model-bridge');
export const MIN_CONTEXT_TOKENS = 1024;
export const MAX_CONTEXT_TOKENS = 10_000_000;
export const MIN_OUTPUT_TOKENS = 64;
export const MAX_OUTPUT_TOKENS = 1_000_000;
export const TOKEN_MODES = ['both', 'completion', 'max_tokens', 'omit'];
export const REASONING_EFFORTS = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export const API_PROTOCOLS = ['chat-completions', 'anthropic-messages', 'openai-responses'];
export const RESERVED_EXTRA_PARAM_KEYS = new Set([
  'model',
  'messages',
  'input',
  'instructions',
  'system',
  'max_output_tokens',
  'stream',
  'stream_options',
  'tools',
  'tool_choice',
  'max_tokens',
  'max_completion_tokens',
  'reasoning_effort',
  'temperature',
  'top_p',
  'n',
  'authorization',
  'api_key',
  'apikey',
  'x_api_key',
  'access_token',
  'project',
  'user_agent',
]);

const secretCache = new Map();
export function clearSecretCache() {
  secretCache.clear();
}

export function atomicJson(path, value) {
  mkdirSync(dirname(path), {recursive: true});
  const tmp = path + '.' + randomUUID() + '.tmp';
  try{writeFileSync(tmp, JSON.stringify(value, null, 2), {mode: 0o600});renameSync(tmp, path);}
  catch(error){try{unlinkSync(tmp);}catch{}throw error;}
}

export function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    throw new Error('本地配置损坏，请先备份后恢复。');
  }
}

function dpapi(value, decrypt = false) {
  if (process.platform !== 'win32') throw new Error('当前凭据存储仅支持 Windows DPAPI');
  const code = `$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security; $s=[Console]::In.ReadToEnd();$b=[Convert]::FromBase64String($s);$r=[Security.Cryptography.ProtectedData]::${decrypt ? 'Unprotect' : 'Protect'}($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);[Console]::Out.Write([Convert]::ToBase64String($r))`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', code], {
    input: Buffer.from(value).toString('base64'),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
  });
  if (r.status !== 0) throw new Error('Windows 凭据加密操作失败');
  return Buffer.from(r.stdout.trim(), 'base64');
}

export const seal = s => dpapi(Buffer.from(s)).toString('base64');
export const unseal = s => dpapi(Buffer.from(s, 'base64'), true).toString('utf8');

export function endpoint(raw) {
  const source=String(raw).trim();
  const u = new URL(source);
  if (u.username || u.password || source.includes('?') || source.includes('#')) throw new Error('服务地址不能包含用户名、密码或查询参数');
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname))) {
    throw new Error('远程服务必须使用 HTTPS');
  }
  let pathname = u.pathname.replace(/\/+$/, '');
  pathname = pathname.replace(/\/(?:chat\/completions|messages|responses|models)$/i, '');
  if (!/\/v\d+(?:alpha\d*|beta\d*)?(?:\/|$)/i.test(pathname)) pathname = (pathname || '') + '/v1';
  u.pathname = pathname;
  return u.href.replace(/\/+$/, '');
}

export function serviceRootUrls(raw) {
  const normalized = endpoint(raw);
  const u = new URL(normalized);
  const stripped = u.pathname.replace(/\/v1$/i, '').replace(/\/+$/, '');
  const roots = [`${u.origin}${stripped}`];
  if (/\/api$/i.test(stripped)) {
    roots.push(`${u.origin}${stripped.replace(/\/api$/i, '')}`);
  }
  roots.push(u.origin);
  return [...new Set(roots)];
}

const AUTH_EXTRA_KEYS = new Set(['authorization', 'api_key', 'apikey', 'x_api_key', 'access_token']);

export function validateExtraParams(raw, {reservedMsg = '额外参数包含保留字段'} = {}) {
  let extraParams = {};
  if (raw !== undefined && (raw === null || Array.isArray(raw))) throw new Error('额外参数必须是 JSON 对象');
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) extraParams = raw;
  else if (typeof raw === 'string' && raw.trim()) {
    try {
      extraParams = JSON.parse(raw);
    } catch {
      throw new Error('额外参数必须是有效 JSON 对象');
    }
  }
  if (!extraParams || Array.isArray(extraParams) || typeof extraParams !== 'object') throw new Error('额外参数必须是 JSON 对象');
  if (Object.keys(extraParams).length > 24 || JSON.stringify(extraParams).length > 4096) throw new Error('额外参数过多');
  for (const key of Object.keys(extraParams)) {
    const normalizedKey = key.toLowerCase().replace(/-/g, '_');
    if (
      !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(key) ||
      RESERVED_EXTRA_PARAM_KEYS.has(key.toLowerCase()) ||
      RESERVED_EXTRA_PARAM_KEYS.has(normalizedKey) ||
      /^google[_-]/i.test(key)
    ) {
      throw new Error(reservedMsg);
    }
  }
  if (extraParams.extra_body !== undefined && extraParams.extra_body !== null) {
    if (typeof extraParams.extra_body !== 'object' || Array.isArray(extraParams.extra_body)) {
      throw new Error('extra_body 必须是 JSON 对象');
    }
    for (const nestedKey of Object.keys(extraParams.extra_body)) {
      const normNested = nestedKey.toLowerCase().replace(/-/g, '_');
      if (AUTH_EXTRA_KEYS.has(normNested)) throw new Error(reservedMsg);
    }
  }
  return extraParams;
}

const PROTECTED_HEADER_KEYS = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'api-key',
  'apikey',
  'x-goog-api-key',
  'cookie',
  'set-cookie',
  'host',
  'content-length',
  'content-type',
  'accept',
  'accept-encoding',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'upgrade',
  'te',
  'trailer',
  'expect',
  'x-bridge-token',
  'x-sidecar-token',
  'anthropic-version',
]);

export function validateUserAgent(raw) {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') throw new Error('User-Agent 必须是字符串');
  const ua = raw.trim();
  if (!ua) return '';
  if (!/^[\x20-\x7e]{1,256}$/.test(ua)) {
    throw new Error('User-Agent 须为 1–256 个可见 ASCII 字符，且不能包含换行或控制字符');
  }
  return ua;
}

export function validateCustomHeaders(raw, {reservedMsg = '自定义请求头包含受保护或保留字段'} = {}) {
  if (raw === undefined || raw === null || raw === '') return {};
  let parsed = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) return {};
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('自定义请求头必须是有效 JSON 对象');
    }
  }
  if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') {
    throw new Error('自定义请求头必须是 JSON 对象');
  }
  const entries = Object.entries(parsed);
  if (entries.length > 16 || JSON.stringify(parsed).length > 4096) {
    throw new Error('自定义请求头数量过多（最多 16 项）');
  }
  const out = {};
  const seenLower = new Set();
  for (const [key, value] of entries) {
    if (!/^[A-Za-z][A-Za-z0-9-]{0,63}$/.test(key)) {
      throw new Error('自定义请求头名称格式无效：' + key);
    }
    const lower = key.toLowerCase();
    if (PROTECTED_HEADER_KEYS.has(lower) || /^x-(?:goog|google|codeium|antigravity)-/i.test(key)) {
      throw new Error(reservedMsg);
    }
    if (seenLower.has(lower)) {
      throw new Error('自定义请求头包含重复字段：' + key);
    }
    if (typeof value !== 'string') {
      throw new Error(`请求头 ${key} 的值必须是字符串`);
    }
    const trimmed = value.trim();
    if (!/^[\x20-\x7e]{1,512}$/.test(trimmed)) {
      throw new Error(`请求头 ${key} 的值须为 1–512 个可见 ASCII 字符`);
    }
    seenLower.add(lower);
    out[key] = trimmed;
  }
  return out;
}

export function load() {
  return readJson(join(root, 'connections.json'), {version: 1, providers: [], selected: [], defaultModel: '', revision: 0});
}

export function publicState(s = load()) {
  return {
    ...s,
    providers: s.providers.map(({secret, ...p}) => ({...p, hasKey: !!secret})),
  };
}

export function saveProvider(input, {encrypt = seal} = {}) {
  const s = load(), id = input.id || randomUUID();
  let p = s.providers.find(x => x.id === id);
  const name = String(input.name || '第三方服务').trim().slice(0, 80);
  const baseUrl = endpoint(input.baseUrl);
  const key = String(input.apiKey || '').trim();
  if (/[\r\n\x00]/.test(key)) throw new Error('Key 格式无效');
  if (!key && !p?.secret) throw new Error('请输入 API Key');
  if(p?.secret&&!key&&new URL(p.baseUrl).origin!==new URL(baseUrl).origin)throw new Error('更换服务商主机时需重新输入 API Key，防止旧密钥被发送到新地址');
  const userAgent = input.userAgent !== undefined ? validateUserAgent(input.userAgent) : (p?.userAgent || '');
  const customHeaders = input.customHeaders !== undefined ? validateCustomHeaders(input.customHeaders) : (p?.customHeaders || {});
  if (!p) {
    p = {id};
    s.providers.push(p);
  }
  Object.assign(p, {
    name,
    baseUrl,
    userAgent,
    customHeaders,
    namespace: p.namespace || new URL(baseUrl).hostname.replace(/[^a-z0-9-]/gi, '-').toLowerCase() + '-' + id.slice(0, 4),
  });
  if (key) {
    p.secret = encrypt(key);
    while (secretCache.size >= 64) secretCache.delete(secretCache.keys().next().value);
    secretCache.set(id, {cipher: p.secret, plain: key});
  }
  s.revision++;
  atomicJson(join(root, 'connections.json'), s);
  return publicState(s);
}

export function normalizeTokenMode(model) {
  if (TOKEN_MODES.includes(model?.maxTokensMode)) return model.maxTokensMode;
  return model?.maxTokensCompat === false ? 'completion' : 'both';
}

export function selectModels(selected, defaultModel) {
  const s = load();
  if (!Array.isArray(selected) || selected.length > 200) throw new Error('最多可导入 200 个模型');
  const seen = new Set();
  const existingModels = s.selected || [];
  s.selected = selected.map(x => {
    const connection = s.providers.find(p => p.id === x.providerId);
    if (!connection) throw new Error('连接不存在');
    const model = String(x.model || '').trim();
    if (!model || model.length > 240 || /[,\r\n\x00]/.test(model)) throw new Error('模型名称无效');
    const defaultAlias = (connection.namespace || connection.id.slice(0, 8)) + '/' + model;
    const legacyAlias = typeof x.alias === 'string' && x.alias.startsWith(defaultAlias + '#') &&
      /^#[A-Za-z0-9_-]{1,16}$/.test(x.alias.slice(defaultAlias.length)) &&
      existingModels.some(m => m.alias === x.alias && m.providerId === x.providerId && m.model === model);
    const id = legacyAlias ? x.alias : defaultAlias;
    if (seen.has(id)) throw new Error('模型重复');
    seen.add(id);
    const displayName = String(x.displayName || '').replace(/[\r\n\x00\u00b7]/g, '').trim().slice(0, 80);
    const apiProtocol = API_PROTOCOLS.includes(x.apiProtocol) ? x.apiProtocol : 'chat-completions';
    const optionalPrice = value => value === '' || value === null || value === undefined ? null : Number(value);
    const customInputPrice = optionalPrice(x.customInputPrice), customOutputPrice = optionalPrice(x.customOutputPrice);
    for (const price of [customInputPrice, customOutputPrice]) {
      if (price !== null && (!Number.isFinite(price) || price < 0 || price > 10000)) throw new Error('自定义单价无效');
    }
    const nonNegative = value => {
      const n = optionalPrice(value);
      return n !== null && Number.isFinite(n) && n >= 0 ? n : null;
    };

    const maxInputTokens = Number(x.contextTokens ?? x.maxInputTokens ?? 128000);
    const maxOutputTokens = Number(x.maxOutputTokens ?? 16384);
    if (
      !Number.isInteger(maxInputTokens) ||
      maxInputTokens < MIN_CONTEXT_TOKENS ||
      maxInputTokens > MAX_CONTEXT_TOKENS ||
      !Number.isInteger(maxOutputTokens) ||
      maxOutputTokens < MIN_OUTPUT_TOKENS ||
      maxOutputTokens > MAX_OUTPUT_TOKENS ||
      maxOutputTokens > maxInputTokens
    ) {
      throw new Error(`上下文窗口须为 ${MIN_CONTEXT_TOKENS.toLocaleString()}–${MAX_CONTEXT_TOKENS.toLocaleString()} tokens，最大输出须为 ${MIN_OUTPUT_TOKENS.toLocaleString()}–${MAX_OUTPUT_TOKENS.toLocaleString()} 且不超过上下文窗口`);
    }

    const effort = REASONING_EFFORTS.includes(x.reasoningEffort) ? x.reasoningEffort : 'off';
    const temperature = x.temperature === '' || x.temperature === null || x.temperature === undefined ? null : Number(x.temperature);
    const topP = x.topP === '' || x.topP === null || x.topP === undefined ? null : Number(x.topP);
    if (temperature !== null && (!Number.isFinite(temperature) || temperature < 0 || temperature > 2)) throw new Error('温度需在 0–2 之间');
    if (topP !== null && (!Number.isFinite(topP) || topP <= 0 || topP > 1)) throw new Error('Top P 需大于 0 且不超过 1');

    const extraParams = validateExtraParams(x.extraParams);
    const customHeaders = validateCustomHeaders(x.customHeaders, {reservedMsg: '模型请求头包含受保护或保留字段'});

    const maxTokensMode = normalizeTokenMode(x);
    const supportsImages = Boolean(x.supportsImages);
    const supportsThinking = x.supportsThinking === true ? true : x.supportsThinking === false ? false : 'auto';
    const includeUsage = x.includeUsage !== false;
    const sendPromptCacheKey = Boolean(x.sendPromptCacheKey);
    const allowOrchestratorExecutor = Boolean(x.allowOrchestratorExecutor);
    const allowOrchestratorPlanner = Boolean(x.allowOrchestratorPlanner);
    const configSource = ['upstream', 'preset', 'custom'].includes(x.configSource) ? x.configSource : 'custom';
    const endpointTypes = Array.isArray(x.endpointTypes) ? x.endpointTypes.filter(s => typeof s === 'string' && s.length < 40) : [];
    const billingMode = typeof x.billingMode === 'string' ? x.billingMode.slice(0, 40) : '';
    const modelRatio = x.modelRatio !== null && x.modelRatio !== undefined && x.modelRatio !== '' && Number.isFinite(Number(x.modelRatio)) ? Number(x.modelRatio) : null;
    const completionRatio = x.completionRatio !== null && x.completionRatio !== undefined && x.completionRatio !== '' && Number.isFinite(Number(x.completionRatio)) ? Number(x.completionRatio) : null;

    return {
      providerId: x.providerId,
      model,
      alias: id,
      displayName,
      apiProtocol,
      quotaType: Number.isFinite(x.quotaType) ? x.quotaType : null,
      modelPrice: nonNegative(x.modelPrice),
      cacheRatio: nonNegative(x.cacheRatio),
      customInputPrice,
      customOutputPrice,
      maxInputTokens,
      maxOutputTokens,
      reasoningEffort: effort,
      temperature,
      topP,
      extraParams,
      customHeaders,
      maxTokensMode,
      maxTokensCompat: maxTokensMode === 'both',
      supportsImages,
      supportsThinking,
      includeUsage,
      sendPromptCacheKey,
      allowOrchestratorExecutor,
      allowOrchestratorPlanner,
      configSource,
      endpointTypes,
      billingMode,
      modelRatio,
      completionRatio,
    };
  });
  s.defaultModel = seen.has(defaultModel) ? defaultModel : (s.selected[0]?.alias || '');
  s.revision++;
  atomicJson(join(root, 'connections.json'), s);
  return publicState(s);
}

export function provider(id, {decrypt = unseal} = {}) {
  const p = load().providers.find(x => x.id === id);
  if (!p) throw new Error('连接不存在');
  if (!p.secret) throw new Error('连接缺少加密凭据');
  const cached = secretCache.get(id);
  if (cached && cached.cipher === p.secret) {
    return {...p, apiKey: cached.plain};
  }
  const plain = decrypt(p.secret);
  while (secretCache.size >= 64) secretCache.delete(secretCache.keys().next().value);
  secretCache.set(id, {cipher: p.secret, plain});
  return {...p, apiKey: plain};
}

export function removeProvider(id) {
  secretCache.delete(id);
  const s = load();
  s.providers = s.providers.filter(p => p.id !== id);
  s.selected = s.selected.filter(m => m.providerId !== id);
  if (!s.selected.some(m => m.alias === s.defaultModel)) s.defaultModel = s.selected[0]?.alias || '';
  s.revision++;
  atomicJson(join(root, 'connections.json'), s);
  return publicState(s);
}
