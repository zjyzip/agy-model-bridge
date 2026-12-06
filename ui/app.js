function setTabActive(button, active) {button.classList.toggle('active', active); button.setAttribute('aria-selected', String(active));}
const $ = id => document.getElementById(id);
const params = new URLSearchParams(location.search);
const token = params.get('token') || '';
if (params.get('embed') === '1') {
  document.documentElement.dataset.embed = '1';
}

const DRAFT_KEY = 'agy_model_bridge_draft_v1';

let state = {providers: [], selected: []};
let runtime = {};
let current = '';
let models = [];
let checked = new Set();
let metadata = {};
let editing = null;
let pending = false;
let activeTab = 'all';
let manualTheme = null;
let mainView = 'manage', usageRange = 'today', usageData = null, usageLoading = false;

/* ---------------- Non-Secret Draft Persistence ---------------- */
function readDraft() {
  try {
    return JSON.parse(sessionStorage.getItem(DRAFT_KEY) || '{}') || {};
  } catch {
    return {};
  }
}

function saveDraft(patch) {
  try {
    const next = {...readDraft(), ...patch};
    sessionStorage.setItem(DRAFT_KEY, JSON.stringify(next));
  } catch {}
}

/* ---------------- Theme Sync (Host Aux Pane + Sidebar + System) ---------------- */
function parseColorLuminance(raw, resolveCss = true) {
  if (!raw || typeof raw !== 'string') return null;
  const v = raw.trim();
  const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(v);
  if (hex) {
    const h = hex[1].length <= 4 ? hex[1].split('').map(c => c + c).join('') : hex[1];
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  }
  const rgb = /^rgba?\(\s*(\d+(?:\.\d+)?)[\s,]+(\d+(?:\.\d+)?)[\s,]+(\d+(?:\.\d+)?)(?:\s*[,/]|\s*\))/i.exec(v);
  if (rgb) {
    return (0.2126 * Number(rgb[1]) + 0.7152 * Number(rgb[2]) + 0.0722 * Number(rgb[3])) / 255;
  }
  const srgb = /^color\(\s*srgb\s+([-\d.e+]+)\s+([-\d.e+]+)\s+([-\d.e+]+)(?:\s*\/|\s*\))/i.exec(v);
  if (srgb) {
    const channels = srgb.slice(1).map(Number);
    if (channels.every(Number.isFinite)) return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  }
  if (resolveCss && typeof document !== 'undefined' && globalThis.CSS?.supports?.('color', v)) {
    const probe = document.createElement('span');
    try {
      probe.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none';
      // Ask the browser to normalize modern color spaces without changing host tokens.
      probe.style.color = `color(from ${v} srgb r g b)`;
      if (!probe.style.color) probe.style.color = v;
      (document.body || document.documentElement).append(probe);
      return parseColorLuminance(getComputedStyle(probe).color, false);
    } finally { probe.remove(); }
  }
  return null;
}

function themeFromHostVars(vars) {
  const background = vars?.['--background'] || vars?.['--vscode-editor-background'] || vars?.['--content'];
  const backgroundLum = parseColorLuminance(background);
  if (backgroundLum !== null) return backgroundLum < 0.55 ? 'dark' : 'light';
  const foreground = vars?.['--foreground'] || vars?.['--vscode-foreground'];
  const foregroundLum = parseColorLuminance(foreground);
  return foregroundLum === null ? null : foregroundLum > 0.5 ? 'dark' : 'light';
}

function applyTheme(theme) {
  const next = theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  document.documentElement.style.colorScheme = next;
  $('themeIconMoon').toggleAttribute('hidden', next !== 'dark');
  $('themeIconSun').toggleAttribute('hidden', next === 'dark');
  $('themeToggle').title = next === 'dark' ? '当前深色（点击切换浅色）' : '当前浅色（点击切换深色）';
  if (usageData) renderUsage(usageData);
}

function initTheme() {
  const urlTheme = params.get('theme');
  const inlineStyle = document.documentElement.style;
  const hostTheme = themeFromHostVars(Object.fromEntries([
    '--background', '--vscode-editor-background', '--content', '--foreground', '--vscode-foreground',
  ].map(name => [name, inlineStyle.getPropertyValue(name)])));
  const systemTheme = !window.sidecar && window.parent === window &&
    window.matchMedia?.('(prefers-color-scheme: light)')?.matches ? 'light' : 'dark';
  applyTheme(urlTheme === 'dark' || urlTheme === 'light' ? urlTheme : hostTheme || systemTheme);
  window.addEventListener('message', e => {
    if (manualTheme) return;
    if (e.data?.type === 'bridge-host-theme' && (e.data.theme === 'dark' || e.data.theme === 'light')) {
      applyTheme(e.data.theme);
    } else if (e.data?.type === 'theme-change') {
      const detected = themeFromHostVars(e.data.payload?.cssVariables);
      if (detected) applyTheme(detected);
    }
  });
}
initTheme();

$('themeToggle').onclick = () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  manualTheme = next;
  applyTheme(next);
};

/* Close floating window on Escape when no inner modal is open */
window.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !e.defaultPrevented && !e.target?.closest?.('dialog') &&
      !$('modelDialog').open && !$('usageDetailDialog').open && !$('manualAddDialog').open && !$('confirmDialog').open) {
    try {
      window.parent?.postMessage({type: 'bridge-request-close'}, '*');
    } catch {}
  }
});

/* ---------------- Formatting & Defaults ---------------- */
function formatTokens(n) {
  const num = Number(n || 0);
  if (!Number.isFinite(num) || num <= 0) return '0';
  if (num >= 1000000) {
    if (num % 1000000 === 0) return `${num / 1000000}M`;
    if (num % 1048576 === 0) return `${num / 1048576}M`;
    const m = num / 1000000;
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (num < 1000) return String(Math.round(num));
  if (num % 1000 === 0) return `${num / 1000}K`;
  if (num % 1024 === 0) return `${num / 1024}K`;
  const k = num / 1000;
  return k >= 10 ? `${Math.round(k)}K` : `${k.toFixed(1).replace(/\.0$/, '')}K`;
}

function clientSuggestDefaults(modelId, meta = {}) {
  if (meta?.suggested) return {...meta.suggested};
  const base = String(modelId || '').trim().split('/').pop().toLowerCase();
  let preset = {maxInputTokens: 128000, maxOutputTokens: 16384, supportsImages: false, supportsThinking: 'auto', maxTokensMode: 'both', includeUsage: true, configSource: 'preset'};
  if (/^gemini[-_]/i.test(base)) preset = {maxInputTokens: 1048576, maxOutputTokens: 65536, supportsImages: true, supportsThinking: 'auto', maxTokensMode: 'both', includeUsage: true, configSource: 'preset'};
  else if (/^claude[-_]/i.test(base)) {
    const modern = /claude-(?:opus|sonnet|haiku)-[45]|claude-[45]|claude-3[-.]7/i.test(base);
    preset = {maxInputTokens: /1m/i.test(base) ? 1000000 : 200000, maxOutputTokens: modern ? 64000 : 8192, supportsImages: true, supportsThinking: 'auto', maxTokensMode: 'both', includeUsage: true, configSource: 'preset'};
  } else if (/^gpt-4\.1/i.test(base)) preset = {maxInputTokens: 1047576, maxOutputTokens: 32768, supportsImages: true, supportsThinking: 'auto', maxTokensMode: 'completion', includeUsage: true, configSource: 'preset'};
  else if (/^(?:gpt-[56]|codex)/i.test(base)) preset = {maxInputTokens: 400000, maxOutputTokens: 128000, supportsImages: true, supportsThinking: 'auto', maxTokensMode: 'completion', includeUsage: true, configSource: 'preset'};
  else if (/^o[134](?:[-_]|$)/i.test(base)) preset = {maxInputTokens: 200000, maxOutputTokens: 100000, supportsImages: !/^o1-(?:mini|preview)|^o3-mini/i.test(base), supportsThinking: true, maxTokensMode: 'completion', includeUsage: true, configSource: 'preset'};
  else if (/^gpt-4o/i.test(base)) preset = {maxInputTokens: 128000, maxOutputTokens: 16384, supportsImages: true, supportsThinking: 'auto', maxTokensMode: 'both', includeUsage: true, configSource: 'preset'};
  else if (/deepseek/i.test(base)) preset = {maxInputTokens: 128000, maxOutputTokens: /r1|reasoner/i.test(base) ? 32768 : 16384, supportsImages: /vl/i.test(base), supportsThinking: /r1|reasoner/i.test(base) ? true : 'auto', maxTokensMode: 'both', includeUsage: true, configSource: 'preset'};
  else if (/^(?:qwen|qwq)/i.test(base)) preset = {maxInputTokens: /1m|long/i.test(base) ? 1000000 : 131072, maxOutputTokens: /qwq|qwen3/i.test(base) ? 32768 : 16384, supportsImages: /vl|omni/i.test(base), supportsThinking: /qwq|thinking/i.test(base) ? true : 'auto', maxTokensMode: 'both', includeUsage: true, configSource: 'preset'};
  else if (/^grok[-_]/i.test(base)) preset = {maxInputTokens: /grok-[45]/i.test(base) ? 256000 : 131072, maxOutputTokens: 32768, supportsImages: /vision|grok-[45]/i.test(base), supportsThinking: 'auto', maxTokensMode: 'both', includeUsage: true, configSource: 'preset'};
  else if (/^(?:kimi|moonshot)/i.test(base)) preset = {maxInputTokens: /k2/i.test(base) ? 256000 : /32k/i.test(base) ? 32768 : 131072, maxOutputTokens: /k2/i.test(base) ? 32768 : 16384, supportsImages: /vision|vl|k2\.5/i.test(base), supportsThinking: /thinking|k2\.5/i.test(base) ? true : 'auto', maxTokensMode: 'both', includeUsage: true, configSource: 'preset'};
  else if (/^glm[-_]/i.test(base)) preset = {maxInputTokens: /glm-5/i.test(base) ? 200000 : 131072, maxOutputTokens: /glm-(?:4\.[56]|5|z1)/i.test(base) ? 32768 : 16384, supportsImages: /\d+v\b|vision/i.test(base), supportsThinking: /z1|thinking/i.test(base) ? true : 'auto', maxTokensMode: 'both', includeUsage: true, configSource: 'preset'};
  else if (/^minimax/i.test(base)) preset = {maxInputTokens: /1m|m1/i.test(base) ? 1000000 : 200000, maxOutputTokens: 32768, supportsImages: /vl|vision/i.test(base), supportsThinking: /m[12]|reasoning|thinking/i.test(base) ? true : 'auto', maxTokensMode: 'both', includeUsage: true, configSource: 'preset'};
  else if (/^doubao/i.test(base)) preset = {maxInputTokens: /256k|seed/i.test(base) ? 256000 : 128000, maxOutputTokens: 32768, supportsImages: /vision|seed/i.test(base), supportsThinking: /thinking|seed/i.test(base) ? true : 'auto', maxTokensMode: 'both', includeUsage: true, configSource: 'preset'};
  if (preset.supportsThinking === 'auto' && /-(?:thinking|reasoner|low|medium|high|xhigh|max)$/i.test(base)) {
    preset.supportsThinking = true;
  }
  return preset;
}

/* ---------------- API & UI Helpers ---------------- */
async function api(action, body = {}) {
  const headers = {'Content-Type': 'application/json'};
  if (token) {
    headers['X-Bridge-Token'] = token;
    headers['X-Sidecar-Token'] = token;
  }
  const send = window.sidecar?.fetch ? (url, opts) => window.sidecar.fetch(url, opts) : fetch;
  const r = await send('/api/' + action, {method: 'POST', headers, body: JSON.stringify(body)});
  const d = await r.json();
  if (!r.ok) throw new Error(d.error || '请求失败');
  return d;
}

function message(text, error = false) {
  $('message').textContent = text;
  $('message').classList.toggle('error', error);
  $('message').style.display = 'block';
  clearTimeout(message.timer);
  message.timer = setTimeout(() => {
    $('message').style.display = 'none';
  }, 6000);
}

$('message').onclick = () => {
  clearTimeout(message.timer);
  $('message').style.display = 'none';
};

function askConfirm({title, body, confirmText = '确认', danger = true}) {
  const dialog = $('confirmDialog');
  if (pending || dialog.open) return Promise.resolve(false);
  $('confirmTitle').textContent = title;
  $('confirmBody').textContent = body;
  $('confirmAccept').textContent = confirmText;
  $('confirmAccept').classList.toggle('danger', danger);
  dialog.returnValue = '';
  return new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'accept'), {once: true});
    dialog.showModal();
    $('confirmCancel').focus();
  });
}
$('confirmCancel').onclick = () => $('confirmDialog').close('cancel');
$('confirmAccept').onclick = () => $('confirmDialog').close('accept');
$('confirmDialog').onclick = e => {if (e.target === $('confirmDialog')) $('confirmDialog').close('cancel');};
$('confirmDialog').addEventListener('cancel', e => {e.preventDefault(); $('confirmDialog').close('cancel');});

function visibleSelectableModels() {
  if (!current || activeTab === 'imported') return [];
  const q = $('filter').value.trim().toLowerCase();
  const items = [...new Set(models)].filter(m => m.toLowerCase().includes(q) && !record(m, current));
  const generatable = items.filter(m => metadata[m]?.supportsGeneration !== false);
  return generatable.length ? generatable : items;
}

function syncControlStates() {
  $('discover').disabled = pending || !current;
  $('editProviderBtn').hidden = !current;
  $('editProviderBtn').disabled = pending || !current;
  $('manualAdd').disabled = pending || !current;
  $('manualAdd').title = !current ? '请先保存或选择一个服务商连接' : '';
  const targets = visibleSelectableModels();
  const allSelected = targets.length > 0 && targets.every(m => checked.has(m));
  $('selectVisible').hidden = activeTab === 'imported';
  $('selectVisible').disabled = pending || !current || targets.length === 0;
  $('selectVisible').textContent = allSelected ? '取消全选' : targets.length ? `全选未导入 (${targets.length})` : '全选未导入';
  $('selectVisible').title = !current ? '请先选择服务商连接' : targets.length === 0 ? '当前没有可选的未导入模型，请拉取模型或调整筛选' : '';
  const hasUsage = Boolean(usageData && ((usageData.totals?.requests || 0) > 0 || (usageData.recent?.length || 0) > 0));
  $('usageClear').disabled = pending || !hasUsage;
  $('openUsageDetails').disabled = pending || !(usageData?.recent?.length > 0);
  updateImportButton();
}

function updateImportButton() {
  const btn = $('import');
  const count = checked.size;
  btn.hidden = activeTab === 'imported' && count === 0;
  btn.disabled = pending || !current || count === 0;
  btn.classList.toggle('primary', count > 0);
  btn.textContent = count > 0 ? `导入并挂载 (${count})` : '勾选模型以添加';
}

function syncCapacityPreviews() {
  const ctxVal = Number($('context').value || 0);
  const outVal = Number($('output').value || 0);
  $('contextPreview').textContent = formatTokens(ctxVal);
  $('outputPreview').textContent = formatTokens(outVal);
  document.querySelectorAll('#contextPresets [data-ctx]').forEach(b => {
    setTabActive(b, Number(b.dataset.ctx) === ctxVal || (ctxVal > 0 && formatTokens(Number(b.dataset.ctx)) === formatTokens(ctxVal)));
  });
  document.querySelectorAll('#outputPresets [data-out]').forEach(b => {
    setTabActive(b, Number(b.dataset.out) === outVal || (outVal > 0 && formatTokens(Number(b.dataset.out)) === formatTokens(outVal)));
  });
}

async function busy(fn) {
  if (pending) return;
  pending = true;
  document.body.classList.add('is-busy');
  document.querySelectorAll('button').forEach(b => (b.disabled = true));
  try {
    await fn();
  } catch (e) {
    message(e.message, true);
  } finally {
    pending = false;
    document.body.classList.remove('is-busy');
    document.querySelectorAll('button').forEach(b => {b.disabled = b.dataset.edgeDisabled === '1';});
    if ($('modelDialog').open && editing) {
      const activeModel = state.selected.find(x => x.alias === editing);
      if (activeModel) updateProtocolHint(activeModel);
    }
    $('temperature').disabled = !$('temperatureEnabled').checked;
    syncControlStates();
    renderStatus();
  }
}

function providerById(id) {
  return state.providers.find(x => x.id === id);
}

function providerRecord() {
  return providerById(current);
}

function providerShortLabel(id) {
  const p = providerById(id);
  if (!p) return id || '未知服务';
  let host = p.baseUrl || '';
  try {
    host = new URL(p.baseUrl).host;
  } catch {}
  return host ? `${p.name} (${host})` : p.name;
}

function record(model, providerId = current) {
  return state.selected.find(x => x.providerId === providerId && x.model === model);
}

function syncProviderKeyBadge(p) {
  const missingKey = Boolean(p && !p.hasKey);
  $('providerState').hidden = !missingKey;
  $('providerState').textContent = missingKey ? '待填 Key' : '';
}

function syncKeyVisibilityIcons() {
  const visible = $('apiKey').type === 'text';
  $('eyeOpenIcon').toggleAttribute('hidden', visible);
  $('eyeOffIcon').toggleAttribute('hidden', !visible);
}

function parseHeadersJson(raw, label = '自定义请求头') {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return {};
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error(`${label}不是有效 JSON 对象`);
  }
  if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') {
    throw new Error(`${label}必须是 JSON 对象`);
  }
  return parsed;
}

function hasObjectEntries(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return false;
  try {
    const parsed = JSON.parse(trimmed);
    return Boolean(parsed && !Array.isArray(parsed) && typeof parsed === 'object' && Object.keys(parsed).length > 0);
  } catch {
    return true;
  }
}

function updateProviderHeadersBadge() {
  const custom = Boolean($('providerUserAgent').value.trim()) || hasObjectEntries($('providerHeaders').value);
  $('providerHeadersBadge').textContent = custom ? '已自定义' : '默认';
  return custom;
}

function fieldProvider(forceOpen = null) {
  const p = providerRecord();
  const draft = readDraft();
  if (p) {
    $('name').value = p.name || '';
    $('baseUrl').value = p.baseUrl || '';
    $('providerUserAgent').value = p.userAgent || '';
    $('providerHeaders').value = Object.keys(p.customHeaders || {}).length ? JSON.stringify(p.customHeaders, null, 2) : '';
  } else {
    $('name').value = draft.draftName || '';
    $('baseUrl').value = draft.draftBaseUrl || '';
    $('providerUserAgent').value = draft.draftUserAgent || '';
    $('providerHeaders').value = draft.draftHeaders || '';
  }
  $('providerHeadersSection').open = updateProviderHeadersBadge();
  $('apiKey').value = '';
  $('apiKey').type = 'password';
  syncKeyVisibilityIcons();
  syncProviderKeyBadge(p);
  $('remove').hidden = !p;
  if (forceOpen !== null) {
    $('providerEditor').open = forceOpen;
  } else {
    $('providerEditor').open = !p;
  }
  syncControlStates();
}

function renderProviders() {
  const select = $('provider');
  select.replaceChildren(new Option('选择或新建服务商…', ''));
  state.providers.forEach(p => {
    let host = p.baseUrl;
    try {
      host = new URL(p.baseUrl).host;
    } catch {}
    select.add(new Option(`${p.name} (${host})`, p.id));
  });
  if (!state.providers.some(x => x.id === current)) {
    const saved = readDraft().providerId;
    current = state.providers.some(x => x.id === saved) ? saved : state.providers[0]?.id || '';
  }
  select.value = current;
  const chosen = $('usageProvider').value;
  $('usageProvider').replaceChildren(new Option('全部服务商', ''));
  for (const p of state.providers) $('usageProvider').add(new Option(p.name, p.id));
  $('usageProvider').value = state.providers.some(p => p.id === chosen) ? chosen : '';
  syncControlStates();
}

function renderModels() {
  const list = $('models');
  list.replaceChildren();
  const q = $('filter').value.trim().toLowerCase();
  const allForProvider = [...new Set([...models, ...state.selected.filter(x => x.providerId === current).map(x => x.model)])];
  const providerImportedCount = allForProvider.filter(n => !!record(n, current)).length;
  const availableCount = allForProvider.length - providerImportedCount;

  $('countAll').textContent = String(allForProvider.length);
  $('countImported').textContent = String(state.selected.length);
  $('countAvailable').textContent = String(availableCount);

  const entries = [];
  if (activeTab === 'imported') {
    for (const m of state.selected) {
      const pName = providerById(m.providerId)?.name || '';
      if (!q || m.model.toLowerCase().includes(q) || (m.displayName || '').toLowerCase().includes(q) || pName.toLowerCase().includes(q)) {
        entries.push({name: m.model, providerId: m.providerId, imported: m});
      }
    }
  } else {
    for (const name of allForProvider) {
      if (q && !name.toLowerCase().includes(q)) continue;
      const m = record(name, current);
      if (activeTab === 'available' && m) continue;
      entries.push({name, providerId: current, imported: m});
    }
  }

  const multiProvider = state.providers.length > 1;

  for (const entry of entries) {
    const {name, providerId, imported: m} = entry;
    const metaInfo = providerId === current ? metadata[name] || {} : {};
    const isChecked = !m && checked.has(name);
    const card = document.createElement('div');
    card.setAttribute('role', 'button'); card.tabIndex = 0;
    card.className = 'model-card' + (m ? ' imported' : isChecked ? ' checked' : '');
    card.setAttribute('aria-label', `${m?.displayName || name} ${m ? '调整参数' : '勾选导入'}`);
    card.onkeydown = e => {if (e.target === card && ['Enter', ' '].includes(e.key)) {e.preventDefault(); card.click();}};
    card.onclick = e => {
      if (pending || e.target.closest('.order-group, .order-btn')) return;
      if (m) openModel(m);
      else {
        isChecked ? checked.delete(name) : checked.add(name);
        renderModels();
      }
    };

    const top = document.createElement('div');
    top.className = 'model-top';
    const title = document.createElement('div');
    title.className = 'model-name';
    title.textContent = m?.displayName || name;

    const mark = document.createElement('span');
    mark.className = 'state-mark';
    mark.textContent = m ? '已挂载' : isChecked ? '已选' : '选择';
    const right = document.createElement('div'); right.className = 'model-top-right';
    if (m && activeTab === 'imported' && !q) {
      const index = state.selected.findIndex(x => x.alias === m.alias), order = document.createElement('span'); order.className = 'order-group';
      for (const [offset, label] of [[-1, '上移'], [1, '下移']]) {
        const b = document.createElement('button'); b.type = 'button'; b.className = 'order-btn';
        b.textContent = offset < 0 ? '↑' : '↓'; b.title = label; b.setAttribute('aria-label', `${label} ${m.displayName || name}`);
        const edgeDisabled = index + offset < 0 || index + offset >= state.selected.length;
        b.dataset.edgeDisabled = edgeDisabled ? '1' : '0';
        b.disabled = pending || edgeDisabled;
        b.onclick = e => {e.stopPropagation(); moveModel(m.alias, offset);}; order.append(b);
      }
      right.append(order);
    }
    right.append(mark); top.append(title, right);

    const spec = document.createElement('div');
    spec.className = 'model-spec';
    const addSeg = (text, tagClass = '') => {
      const segment = document.createElement('span');
      if (tagClass === 'role-tag') segment.className = 'role-tag';
      if (spec.children.length && tagClass !== 'role-tag') {
        const divider = document.createElement('span');
        divider.className = 'metadata-divider'; divider.textContent = '/';
        divider.setAttribute('aria-hidden', 'true'); spec.append(divider);
      }
      segment.textContent = text;
      spec.append(segment);
    };

    if (m && (activeTab === 'imported' || multiProvider)) {
      const p = providerById(m.providerId);
      if (p?.name) addSeg(p.name, ' ');
    }

    if (m?.displayName && m.displayName !== name) addSeg(name);
    const resolvedProtocol = clientProtocol(m);
    if (resolvedProtocol !== 'chat-completions') addSeg(protocolLabel(resolvedProtocol), ' ');
    const cfg = m || clientSuggestDefaults(name, metaInfo);
    addSeg(`${formatTokens(cfg.maxInputTokens)} 输入，${formatTokens(cfg.maxOutputTokens)} 输出`);
    if (cfg.supportsImages) addSeg('视觉', ' ');
    if (m?.allowOrchestratorExecutor === true) addSeg('执行', 'role-tag');
    if (m?.allowOrchestratorPlanner === true) addSeg('规划', 'role-tag');
    if (m && m.reasoningEffort && m.reasoningEffort !== 'off') {
      addSeg(`推理 ${m.reasoningEffort}`, ' ');
    }
    const epTypes = metaInfo.endpointTypes?.length ? metaInfo.endpointTypes : m?.endpointTypes || [];
    const nonChat = metaInfo.supportsGeneration === false || (metaInfo.supportsGeneration === undefined && epTypes.length > 0 && !epTypes.some(t => ['openai','chat','chat-completions','chat_completions','anthropic','claude','messages','anthropic-messages','openai-response','openai-responses','response','responses'].includes(String(t).toLowerCase())));
    if (nonChat && epTypes.length) {
      addSeg(`仅 ${epTypes[0]}`, ' ');
    }

    card.append(top, spec);
    list.append(card);
  }

  if (!entries.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = !current && activeTab !== 'imported'
      ? '先在上方保存一个服务商连接，即可拉取或手动添加模型'
      : activeTab === 'imported'
        ? '当前暂无已挂载模型，切回“当前服务”并拉取或勾选导入即可'
        : '列表为空，点击上方“拉取模型”自动读取，或点左下角“手动添加 ID”';
    list.append(empty);
  }
  syncControlStates();
}

function renderStatus() {
  const native = runtime.native || {};
  if (runtime.version) $('versionBadge').textContent = 'v' + runtime.version;

  const pill = $('statusPill');
  pill.className = 'status-pill' + (native.error ? ' error' : '');

  const dot = $('headerDot');
  dot.className = 'dot' + (native.attached ? '' : native.error ? ' error' : ' paused');

  $('connectionSummary').textContent = native.attached
    ? `已挂载 ${native.modelCount}`
    : native.error
      ? '挂载待检查'
      : `未挂载 (${state.selected.length})`;

  const hasModels = state.selected.length > 0;
  $('applyNative').hidden = Boolean(native.attached) || !hasModels;
  $('applyNative').disabled = pending || !hasModels;
  $('detachNative').hidden = !native.enabled;
  $('detachNative').disabled = pending || !native.enabled;
  $('syncNativeBtn').disabled = pending || !hasModels;

  const parked = native.parkedOfficial !== false;
  $('isolationSummary').textContent = native.error
    ? `挂载待检查：${native.error}`
    : native.attached
      ? parked
        ? '官方会话保持直连，第三方模型按需路由'
        : '第三方模型传输中，空闲后自动归位官方直连'
      : '当前为纯官方直连模式';
  $('isolationSummary').classList.toggle('is-error', Boolean(native.error));
}

async function refresh() {
  const d = await api('state');
  const initial = !state.providers.length;
  state = d;
  runtime = d.runtime || {};
  renderProviders();
  if (initial) fieldProvider();
  else {
    const p = providerRecord();
    syncProviderKeyBadge(p);
    $('remove').hidden = !p;
  }
  renderModels();
  renderStatus();
}

async function apply() {
  const result = await api('apply');
  runtime.native = result;
  renderStatus();
  message(`已同步 ${result.modelCount} 个模型至原生菜单`);
}

/* ---------------- Events ---------------- */
const initialDraft = readDraft();
if (initialDraft.filter) $('filter').value = initialDraft.filter;
if (['all', 'imported', 'available'].includes(initialDraft.activeTab)) {
  activeTab = initialDraft.activeTab;
  document.querySelectorAll('#viewTabs .tab').forEach(b => setTabActive(b, b.dataset.tab === activeTab));
}

$('name').addEventListener('input', () => {
  if (!current) saveDraft({draftName: $('name').value});
});
$('baseUrl').addEventListener('input', () => {
  if (!current) saveDraft({draftBaseUrl: $('baseUrl').value});
});
$('providerUserAgent').addEventListener('input', () => {
  updateProviderHeadersBadge();
  if (!current) saveDraft({draftUserAgent: $('providerUserAgent').value});
});
$('providerHeaders').addEventListener('input', () => {
  updateProviderHeadersBadge();
  if (!current) saveDraft({draftHeaders: $('providerHeaders').value});
});

$('statusPill').onclick = () => {
  if (!pending) switchMainView('manage');
};

$('viewTabs').addEventListener('click', e => {
  const tab = e.target.closest('[data-tab]');
  if (!tab) return;
  activeTab = tab.dataset.tab;
  saveDraft({activeTab});
  document.querySelectorAll('#viewTabs .tab').forEach(b => setTabActive(b, b === tab));
  renderModels();
});

$('provider').onchange = () => {
  current = $('provider').value;
  saveDraft({providerId: current});
  models = [];
  metadata = {};
  checked.clear();
  fieldProvider(current ? false : true);
  renderModels();
};

$('filter').oninput = () => {
  saveDraft({filter: $('filter').value});
  renderModels();
};

$('editProviderBtn').onclick = () => {
  fieldProvider(!$('providerEditor').open);
  if ($('providerEditor').open) $('name').focus();
};

$('cancelProviderEdit').onclick = () => {
  $('providerEditor').open = false;
};

$('addProvider').onclick = () => {
  current = '';
  $('provider').value = '';
  models = [];
  metadata = {};
  checked.clear();
  saveDraft({providerId: ''});
  fieldProvider(true);
  renderModels();
  $('name').focus();
};

$('toggleKey').onclick = () => {
  $('apiKey').type = $('apiKey').type === 'password' ? 'text' : 'password';
  syncKeyVisibilityIcons();
};

$('save').onclick = () =>
  busy(async () => {
    const before = current;
    const baseUrl = $('baseUrl').value.trim();
    if (!/^https?:\/\//i.test(baseUrl)) throw new Error('请输入以 https:// 开头的服务商 API 地址（本机网关可用 http://）');
    const customHeaders = parseHeadersJson($('providerHeaders').value, '服务商请求头');
    state = await api('save', {
      id: current,
      name: $('name').value,
      baseUrl,
      apiKey: $('apiKey').value,
      userAgent: $('providerUserAgent').value,
      customHeaders,
    });
    current = before || state.providers.at(-1)?.id || '';
    saveDraft({draftName: '', draftBaseUrl: '', draftUserAgent: '', draftHeaders: '', providerId: current});
    renderProviders();
    fieldProvider(false);
    renderModels();
    message('连接凭据已加密保存，可点击“拉取模型”选择导入');
  });

for (const id of ['name', 'baseUrl', 'apiKey', 'providerUserAgent']) {
  $(id).addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.isComposing && !pending) {e.preventDefault(); $('save').click();}
  });
}

$('discover').onclick = () =>
  busy(async () => {
    if (!current) throw new Error('请先选择或新建一个服务商连接');
    const d = await api('discover', {id: current});
    const preservedChecked = [...checked].filter(id => !record(id, current));
    models = [...new Set([...preservedChecked, ...(d.models || [])])];
    metadata = d.metadata || {};
    if (activeTab === 'imported') {
      activeTab = 'all';
      saveDraft({activeTab});
      document.querySelectorAll('#viewTabs .tab').forEach(b => setTabActive(b, b.dataset.tab === 'all'));
    }
    renderModels();
    const upstreamCount = Object.values(metadata).filter(m => m.detectedContextTokens || m.detectedOutputTokens).length;
    message(
      upstreamCount
        ? `已拉取 ${models.length} 个模型（${upstreamCount} 个同步上游容量声明）`
        : `已拉取 ${models.length} 个模型`,
    );
  });

let manualDialogClosedAt = 0;
$('manualAdd').onclick = e => {
  if (pending || !current || (e?.detail === 0 && Date.now() - manualDialogClosedAt < 150)) return;
  $('manualModelInput').value = '';
  $('manualAddError').hidden = true;
  $('manualAddDialog').showModal();
  $('manualModelInput').focus();
};
$('manualAddDialog').addEventListener('close', () => { manualDialogClosedAt = Date.now(); });
$('manualAddClose').onclick = $('manualAddCancel').onclick = () => $('manualAddDialog').close();
$('manualAddDialog').onclick = e => {if (e.target === $('manualAddDialog')) $('manualAddDialog').close();};
$('manualAddDialog').addEventListener('cancel', e => {e.preventDefault(); $('manualAddDialog').close();});
$('manualModelInput').addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {e.preventDefault(); e.stopPropagation(); $('manualAddForm').requestSubmit();}
});
$('manualAddForm').onsubmit = e => {
  e.preventDefault();
  if (pending || !current) return;
  const ids = [...new Set($('manualModelInput').value.split(/[\r\n,，]+/).map(id => id.trim()).filter(Boolean))];
  if (!ids.length) {
    $('manualAddError').textContent = '请输入至少一个模型 ID';
    $('manualAddError').hidden = false;
    $('manualModelInput').focus();
    return;
  }
  if (ids.some(id => id.length > 240 || /\x00/.test(id))) {
    $('manualAddError').textContent = '每个模型 ID 最多 240 个字符，且不能包含空字符';
    $('manualAddError').hidden = false;
    return;
  }
  let added = 0;
  for (const id of ids) {
    if (!models.includes(id)) models.push(id);
    if (!record(id, current)) {checked.add(id); added++;}
  }
  activeTab = 'all';
  $('filter').value = '';
  saveDraft({activeTab, filter: ''});
  document.querySelectorAll('#viewTabs .tab').forEach(b => setTabActive(b, b.dataset.tab === 'all'));
  renderModels();
  $('manualAddDialog').close();
  $('filter')?.focus?.();
  message(added ? `已勾选 ${added} 个模型，点击“导入并挂载”生效` + (ids.length > added ? `；${ids.length - added} 个模型已挂载` : '') : '输入的模型均已挂载，点击对应卡片可调整参数');
};

$('selectVisible').onclick = () => {
  if (pending) return;
  const targets = visibleSelectableModels();
  const all = targets.length > 0 && targets.every(m => checked.has(m));
  targets.forEach(m => (all ? checked.delete(m) : checked.add(m)));
  renderModels();
};

$('import').onclick = () =>
  busy(async () => {
    if (!current || !checked.size) throw new Error('请先点击选择至少一个未导入模型');
    const additions = [...checked]
      .filter(m => !record(m, current))
      .map(model => {
        const meta = metadata[model] || {};
        const sug = clientSuggestDefaults(model, meta);
        return {
          providerId: current,
          model,
          displayName: '', apiProtocol: 'chat-completions', quotaType: meta.quotaType ?? null, modelPrice: meta.modelPrice ?? null, cacheRatio: meta.cacheRatio ?? null, customInputPrice: null, customOutputPrice: null,
          endpointTypes: meta.endpointTypes,
          billingMode: meta.billingMode,
          modelRatio: meta.modelRatio,
          completionRatio: meta.completionRatio,
          maxInputTokens: sug.maxInputTokens,
          maxOutputTokens: sug.maxOutputTokens,
          supportsImages: sug.supportsImages,
          supportsThinking: sug.supportsThinking,
          maxTokensMode: sug.maxTokensMode,
          maxTokensCompat: sug.maxTokensMode === 'both',
          includeUsage: sug.includeUsage !== false,
          allowOrchestratorExecutor: false,
          allowOrchestratorPlanner: false,
          configSource: sug.configSource,
          reasoningEffort: 'off',
          temperature: null,
          topP: null,
          extraParams: {},
          customHeaders: {},
        };
      });
    const next = [...state.selected, ...additions];
    state = await api('select', {selected: next, defaultModel: state.defaultModel});
    checked.clear();
    if (state.warning) throw new Error('模型已保存，但原生同步失败：' + state.warning);
    if (!state.runtime?.native?.attached) await apply();
    await refresh();
    message('模型已导入并挂载至原生菜单（Orchestrator 角色默认关闭，点击卡片可按需开启）');
  });

$('remove').onclick = async () => {
  if (pending || !current) return;
  const providerId = current;
  if (!await askConfirm({title: '删除服务商', body: '确定删除该服务商连接及其已导入模型吗？', confirmText: '删除服务商'})) return;
  await busy(async () => {
    state = await api('remove', {id: providerId});
    current = '';
    models = [];
    metadata = {};
    checked.clear();
    saveDraft({providerId: ''});
    renderProviders();
    fieldProvider();
    renderModels();
    await refresh();
    message(state.warning || '服务连接已删除');
  });
};

$('applyNative').onclick = $('syncNativeBtn').onclick = () => busy(apply);
$('detachNative').onclick = () =>
  busy(async () => {
    runtime.native = await api('detach');
    renderStatus();
    message('已暂停第三方接入，客户端保持纯官方直连');
  });

/* ---------------- Modal Profile ---------------- */
function sourceLabel(src, detectedContextTokens = null) {
  if (src === 'upstream') return detectedContextTokens ? `渠道声明 ${formatTokens(detectedContextTokens)}` : '渠道容量声明';
  if (src === 'preset') return '预设容量';
  return '自定义容量';
}

function resolveMode(m) {
  if (['both', 'completion', 'max_tokens', 'omit'].includes(m.maxTokensMode)) return m.maxTokensMode;
  return m.maxTokensCompat === false ? 'completion' : 'both';
}

function updateAdvancedBadge() {
  const hasCustomTemp = $('temperatureEnabled').checked;
  const hasTopP = $('topP').value.trim() !== '';
  const hasExtra = hasObjectEntries($('extraParams').value);
  const hasModelHeaders = hasObjectEntries($('modelHeaders').value);
  const custom =
    hasCustomTemp ||
    hasTopP ||
    hasExtra ||
    hasModelHeaders ||
    $('customInputPrice').value !== '' || $('customOutputPrice').value !== '' ||
    !$('includeUsage').checked ||
    $('sendPromptCacheKey').checked;
  $('advancedBadge').textContent = custom ? '已自定义' : '默认';
  return custom;
}

function openModel(m) {
  editing = m.alias;
  $('dialogModel').textContent = m.displayName || m.model;
  $('displayName').value = m.displayName || '';
  $('apiProtocol').value = clientProtocol(m);
  $('customInputPrice').value = m.customInputPrice ?? '';
  $('customOutputPrice').value = m.customOutputPrice ?? '';
  updateProtocolHint(m);
  $('dialogProviderBadge').textContent = providerShortLabel(m.providerId);
  const detectedContext = m.providerId === current ? metadata[m.model]?.detectedContextTokens : null;
  $('configSourceTag').textContent = sourceLabel(m.configSource, detectedContext);
  $('reasoning').value = m.reasoningEffort || 'off';
  $('context').value = m.maxInputTokens;
  $('output').value = m.maxOutputTokens;
  syncCapacityPreviews();
  $('maxTokensMode').value = resolveMode(m);
  $('supportsImages').checked = Boolean(m.supportsImages);
  $('includeUsage').checked = m.includeUsage !== false;
  $('sendPromptCacheKey').checked = Boolean(m.sendPromptCacheKey);
  $('allowOrchestratorExecutor').checked = Boolean(m.allowOrchestratorExecutor);
  $('allowOrchestratorPlanner').checked = Boolean(m.allowOrchestratorPlanner);
  $('temperatureEnabled').checked = m.temperature !== null && m.temperature !== undefined;
  $('temperature').disabled = !$('temperatureEnabled').checked;
  $('temperature').value = m.temperature ?? 1;
  $('temperatureValue').textContent = $('temperatureEnabled').checked ? Number(m.temperature).toFixed(2) : '默认';
  $('topP').value = m.topP ?? '';
  $('modelHeaders').value = Object.keys(m.customHeaders || {}).length ? JSON.stringify(m.customHeaders, null, 2) : '';
  $('extraParams').value = Object.keys(m.extraParams || {}).length ? JSON.stringify(m.extraParams, null, 2) : '';
  $('probeResult').textContent = '按需验证';
  $('probeResult').className = 'probe-status idle';
  $('paramWarning').textContent = '支持 parallel_tool_calls / verbosity / thinking / extra_body 等；禁止覆盖 model / messages / 鉴权与保留字段。';
  $('advancedSection').open = updateAdvancedBadge();
  if (!$('modelDialog').open) $('modelDialog').showModal();
}

$('contextPresets').addEventListener('click', e => {
  const btn = e.target.closest('[data-ctx]');
  if (!btn) return;
  const ctx = Number(btn.dataset.ctx);
  $('context').value = ctx;
  if (Number($('output').value) > ctx) $('output').value = Math.min(64000, ctx);
  $('configSourceTag').textContent = '自定义容量';
  syncCapacityPreviews();
});

$('outputPresets').addEventListener('click', e => {
  const btn = e.target.closest('[data-out]');
  if (!btn) return;
  const out = Number(btn.dataset.out);
  $('output').value = out;
  if (Number($('context').value) < out) $('context').value = out;
  $('configSourceTag').textContent = '自定义容量';
  syncCapacityPreviews();
});

$('context').oninput = $('output').oninput = () => {
  $('configSourceTag').textContent = '自定义容量';
  syncCapacityPreviews();
};

$('syncSuggested').onclick = () => {
  const m = state.selected.find(x => x.alias === editing);
  if (!m) return;
  const meta = m.providerId === current ? metadata[m.model] || {} : {};
  const sug = clientSuggestDefaults(m.model, meta);
  $('context').value = sug.maxInputTokens;
  $('output').value = sug.maxOutputTokens;
  $('supportsImages').checked = Boolean(sug.supportsImages);
  $('maxTokensMode').value = sug.maxTokensMode;
  $('includeUsage').checked = sug.includeUsage !== false;
  $('configSourceTag').textContent = sourceLabel(sug.configSource, meta.detectedContextTokens);
  syncCapacityPreviews();
  updateAdvancedBadge();
};

async function runProbe(kind, label) {
  const m = state.selected.find(x => x.alias === editing);
  if (!m) return;
  $('probeResult').textContent = `测试${label}中…`;
  $('probeResult').className = 'probe-status idle';
  await busy(async () => {
    try {
      const r = await api('test', {providerId: m.providerId, model: m.model, alias: m.alias, kind});
      $('probeResult').textContent = `通过 ${label} [${protocolLabel(r.protocol)}] (${r.latencyMs} ms)`;
      $('probeResult').className = 'probe-status';
    } catch (e) {
      $('probeResult').textContent = `失败: ${e.message}`;
      $('probeResult').className = 'probe-status error';
    }
  });
}

$('probeChat').onclick = () => runProbe('chat', '对话');
$('probeStream').onclick = () => runProbe('stream', '流式');
$('probeTools').onclick = () => runProbe('tools', '工具调用');

$('temperatureEnabled').onchange = () => {
  $('temperature').disabled = !$('temperatureEnabled').checked;
  $('temperatureValue').textContent = $('temperatureEnabled').checked ? Number($('temperature').value).toFixed(2) : '默认';
  updateAdvancedBadge();
};
$('temperature').oninput = () => {
  $('temperatureValue').textContent = Number($('temperature').value).toFixed(2);
};
$('topP').oninput =
  $('modelHeaders').oninput =
  $('extraParams').oninput =
  $('includeUsage').onchange =
  $('sendPromptCacheKey').onchange =
    updateAdvancedBadge;

$('dialogClose').onclick = $('dialogCancel').onclick = () => $('modelDialog').close();
$('modelDialog').onclick = e => {
  if (e.target === $('modelDialog')) $('modelDialog').close();
};

$('dialogSave').onclick = () =>
  busy(async () => {
    const extras = parseHeadersJson($('extraParams').value, '额外参数');
    const customHeaders = parseHeadersJson($('modelHeaders').value, '模型自定义请求头');
    const old = state.selected.find(m => m.alias === editing);
    if (!old) throw new Error('该模型已删除');
    const mode = $('maxTokensMode').value;
    const srcText = $('configSourceTag').textContent;
    const configSource = srcText.includes('渠道') || srcText.includes('上游') ? 'upstream' : srcText.includes('预设') ? 'preset' : 'custom';
    const updated = {
      ...old,
      displayName: $('displayName').value, apiProtocol: $('apiProtocol').value,
      customInputPrice: $('customInputPrice').value, customOutputPrice: $('customOutputPrice').value,
      maxInputTokens: Number($('context').value),
      maxOutputTokens: Number($('output').value),
      maxTokensMode: mode,
      maxTokensCompat: mode === 'both',
      supportsImages: $('supportsImages').checked,
      includeUsage: $('includeUsage').checked,
      sendPromptCacheKey: $('sendPromptCacheKey').checked,
      allowOrchestratorExecutor: $('allowOrchestratorExecutor').checked,
      allowOrchestratorPlanner: $('allowOrchestratorPlanner').checked,
      configSource,
      reasoningEffort: $('reasoning').value,
      temperature: $('temperatureEnabled').checked ? Number($('temperature').value) : null,
      topP: $('topP').value.trim() === '' ? null : Number($('topP').value),
      extraParams: extras,
      customHeaders,
    };
    state = await api('select', {
      selected: state.selected.map(m => (m.alias === editing ? updated : m)),
      defaultModel: state.defaultModel,
    });
    if (state.warning) throw new Error('参数已保存，但原生同步失败：' + state.warning);
    $('modelDialog').close();
    if (!state.runtime?.native?.attached) await apply();
    await refresh();
    message(`${updated.model} 已更新并同步（${formatTokens(updated.maxInputTokens)} / ${formatTokens(updated.maxOutputTokens)}）`);
  });

$('dialogRemove').onclick = async () => {
  if (pending || !editing) return;
  const alias = editing;
  if (!await askConfirm({title: '移除模型', body: '确定从原生模型列表中移除该模型吗？', confirmText: '移除模型'})) return;
  await busy(async () => {
    state = await api('select', {
      selected: state.selected.filter(m => m.alias !== alias),
      defaultModel: state.defaultModel,
    });
    $('modelDialog').close();
    await refresh();
    message('模型已移除。若当前会话曾选中该模型，请在底部菜单切回其他模型');
  });
};

function protocolLabel(protocol) {
  return protocol === 'anthropic-messages' ? 'Messages' : protocol === 'openai-responses' ? 'Responses' : 'Chat';
}
function clientProtocol(m) {
  return ['anthropic-messages', 'openai-responses'].includes(m?.apiProtocol) ? m.apiProtocol : 'chat-completions';
}
function updateProtocolHint(m) {
  const next = {...m, apiProtocol: $('apiProtocol').value};
  const protocol = clientProtocol(next);
  const path = protocol === 'anthropic-messages' ? '/v1/messages' : protocol === 'openai-responses' ? '/v1/responses' : '/v1/chat/completions';
  $('protocolHint').textContent = `请求路径：${path}，保存后生效`;
  const isChat = protocol === 'chat-completions';
  $('maxTokensMode').disabled = !isChat; $('includeUsage').disabled = !isChat;
  $('maxTokensMode').title = isChat ? '' : '原生协议自动使用自身输出字段';
}
$('apiProtocol').onchange = () => {const m = state.selected.find(x => x.alias === editing); if(m) updateProtocolHint(m);};
$('customInputPrice').oninput = $('customOutputPrice').oninput = updateAdvancedBadge;
async function moveModel(alias, offset) {
  await busy(async () => {
    const list = [...state.selected], i = list.findIndex(m => m.alias === alias), j = i + offset;
    if (i < 0 || j < 0 || j >= list.length) return;
    [list[i], list[j]] = [list[j], list[i]];
    state = await api('select', {selected: list, defaultModel: state.defaultModel});
    if(state.warning) message(state.warning, true);
    await refresh();
  });
}
function switchMainView(view) {
  mainView = view; $('manageView').hidden = view !== 'manage'; $('usageView').hidden = view !== 'usage';
  document.querySelectorAll('#mainNavTabs [data-main-view]').forEach(b => {setTabActive(b, b.dataset.mainView === view); b.setAttribute('aria-selected', String(b.dataset.mainView === view));});
  if(view === 'usage') refreshUsage().catch(e => message(e.message, true));
}
$('mainNavTabs').onclick = e => {const b = e.target.closest('[data-main-view]'); if(b) switchMainView(b.dataset.mainView);};
$('usageRangeTabs').onclick = e => {
  const b = e.target.closest('[data-range]'); if(!b) return;
  usageRange = b.dataset.range;
  document.querySelectorAll('#usageRangeTabs .tab').forEach(t => setTabActive(t, t === b));
  refreshUsage().catch(e => message(e.message, true));
};
$('usageProvider').onchange = () => refreshUsage().catch(e => message(e.message, true));
$('usageRefresh').onclick = () => refreshUsage().catch(e => message(e.message, true));
$('usageClear').onclick = async () => {
  if (pending) return;
  const providerId = $('usageProvider').value;
  const body = providerId ? '清空该服务商全部本地统计记录？不影响连接配置。' : '清空全部本地统计记录？不影响连接配置。';
  if (!await askConfirm({title: '清空用量统计', body, confirmText: '清空统计'})) return;
  await busy(async () => {
    await api('usage-clear', {providerId});
    await refreshUsage();
  });
};
let usageSequence = 0;
async function refreshUsage() {
  const seq = ++usageSequence; usageLoading = true;
  try {
    const d = await api('usage', {range: usageRange, providerId: $('usageProvider').value});
    if(seq !== usageSequence) return;
    usageData = d; renderUsage(d);
  } finally {if(seq === usageSequence) usageLoading = false;}
}
const pct = n => n == null ? '--' : Number(n).toFixed(1) + '%';
const money = n => n == null ? '--' : '$' + Number(n).toFixed(n > 0 && n < .1 ? 4 : 2);
const latency = n => n == null ? '--' : n >= 1000 ? (n / 1000).toFixed(2) + ' s' : Math.round(n) + ' ms';
const speed = n => n == null ? '--' : Number(n).toFixed(1);
function el(tag, cls, text) {const node = document.createElement(tag); if(cls) node.className = cls; if(text != null) node.textContent = text; return node;}
function renderUsage(data) {
  const t = data.totals, series = data.series || [], ranks = data.models || [];
  $('usageTotalTokens').textContent = formatTokens(t.totalTokens);
  $('usageTokenBreakdown').textContent = `输入 ${formatTokens(t.inputTokens)}（含缓存读取 ${formatTokens(t.cachedTokens)}） / 输出 ${formatTokens(t.outputTokens)}` + (t.reasoningTokens ? `（含推理 ${formatTokens(t.reasoningTokens)}）` : '');
  $('usageRangeLabel').textContent = ({today:'今日', '7d':'近 7 天','30d':'近 30 天', all:'全部保留记录'})[data.range] + '用量';
  $('usageCoverage').textContent = `仅统计本插件第三方请求，保留 90 天。${t.usageRequests} / ${t.requests} 次请求返回用量。缓存计入输入，推理计入输出。`;
  const peak = Math.max(0, ...series.map(b => b.totalTokens));
  $('usagePeakLabel').textContent = '峰值 ' + formatTokens(peak);
  $('usageBars').replaceChildren();
  for (const b of series) {
    const col = el('button', 'bar-col'), bar = el('span', 'bar' + (!b.totalTokens ? ' is-empty' : ''));
    col.type = 'button';
    col.title = `${b.label}：${formatTokens(b.totalTokens)} Token / ${b.requests} 次请求 / ${money(b.costUsd)}`;
    col.setAttribute('aria-label', col.title); bar.style.height = (peak ? Math.max(b.totalTokens ? 3 : 0, b.totalTokens / peak * 100) : 0) + '%'; col.append(bar); $('usageBars').append(col);
  }
  const axis = data.range === 'today' ? ['00时','06时','12时','18时','23时'] : [series[0]?.label || '', series[Math.floor(series.length/2)]?.label || '', series.at(-1)?.label || ''];
  $('usageAxis').replaceChildren(...axis.map(x => el('span', '', x)));
  $('usageCacheRate').textContent = pct(t.cacheHitRate); $('usageCacheBar').style.width = Math.max(0, Math.min(100, t.cacheHitRate || 0)) + '%';
  $('usageCacheSub').textContent = '缓存读取 ' + formatTokens(t.cachedTokens) + ' Token';
  $('usageReqCount').textContent = t.requests + ' 次'; $('usageReqSub').textContent = t.avgTokensPerReq == null ? '暂无用量样本' : `均约 ${formatTokens(t.avgTokensPerReq)} / 次`;
  $('usageTtft').textContent = latency(t.avgTtftMs); $('usageSuccessSub').textContent = '成功率 ' + pct(t.successRate); $('usageSpeed').textContent = speed(t.avgTokPerSec);
  $('usageTotalCost').textContent = t.totalCostUsd == null ? '未声明费率' : money(t.totalCostUsd);
  $('usageCostNote').textContent = t.totalCostUsd == null ? '无可用费率，以下按 Token 占比展示' : `${t.pricedRequests} / ${t.requests} 次请求计入估算；非实际账单，渠道倍率与缓存折扣可能有差异`;
  const costMode = t.totalCostUsd > 0;
  const unpricedRanks = ranks.filter(m => !m.hasPricing || m.costUsd === null);
  const eligible = costMode ? ranks.filter(m => m.hasPricing && m.costUsd !== null) : ranks;
  const sorted = [...eligible].sort((a,b) => costMode ? (b.costUsd || 0) - (a.costUsd || 0) : b.totalTokens - a.totalTokens);
  const chunks = sorted.slice(0,4).map(m => ({name:m.displayName, value:costMode ? m.costUsd || 0 : m.totalTokens}));
  if(sorted.length > 4) chunks.push({name:'其他', value:sorted.slice(4).reduce((s,m) => s + (costMode ? m.costUsd || 0 : m.totalTokens),0)});
  const denominator = costMode ? t.totalCostUsd : t.totalTokens;
  const shades = document.documentElement.dataset.theme === 'dark' ? ['#e4e4e7','#a1a1aa','#71717a','#52525b','#3f3f46'] : ['#18181b','#52525b','#71717a','#a1a1aa','#d4d4d8'];
  $('usageShareBar').replaceChildren(); $('usageCostLegend').replaceChildren();
  chunks.forEach((c,i) => {
    const share = denominator ? c.value / denominator * 100 : 0, seg = el('span','share-seg'); seg.style.width = share + '%'; seg.style.background = shades[i]; seg.title = `${c.name} ${pct(share)}`; $('usageShareBar').append(seg);
    const row = el('div','legend-row'), name = el('span','legend-name'), swatch = el('span','swatch'); swatch.style.background = shades[i]; name.append(swatch,el('span','',c.name)); row.append(name,el('span','',`${costMode ? money(c.value) : formatTokens(c.value)} / ${pct(share)}`)); $('usageCostLegend').append(row);
  });
  if(costMode && unpricedRanks.length) {
    const row = el('div', 'legend-row usage-sub');
    row.append(el('span', '', `${unpricedRanks.length} 个模型未设费率`), el('span', '', `Token ${pct(unpricedRanks.reduce((sum, m) => sum + m.tokenSharePct, 0))}`));
    $('usageCostLegend').append(row);
  }
  if(!chunks.length) $('usageCostLegend').append(el('p','inline-note','暂无数据，完成一次第三方模型对话后自动显示。'));
  $('usageModelCount').textContent = ranks.length + ' 个模型'; $('usageModelList').replaceChildren();
  for (const m of ranks) {
    const row = el('div','rank-row'), copy = el('div','rank-copy'), right = el('div','rank-right');
    copy.append(el('div','model-name',m.displayName),el('div','usage-sub',`${m.providerName} / ${protocolLabel(m.protocol)}`),el('div','usage-sub',`${formatTokens(m.totalTokens)} Token / ${m.requests} 次 / 缓存 ${pct(m.cacheHitRate)} / ${latency(m.avgTtftMs)} / ${speed(m.avgTokPerSec)} tok/s`));
    right.append(el('strong','',money(m.costUsd)),el('div','usage-sub','占比 ' + pct(m.tokenSharePct))); row.append(copy,right); $('usageModelList').append(row);
  }
  if(!ranks.length) $('usageModelList').append(el('p','inline-note','当前范围没有完成的第三方请求。'));
  renderUsageDetails(data.recent || []);
  syncControlStates();
}
function renderUsageDetails(recent) {
  $('usageDetailList').replaceChildren();
  for (const r of recent) {
    const row = el('div','detail-row'), copy = el('div','rank-copy'), right = el('div','rank-right');
    copy.append(el('div','model-name',r.displayName),el('div','usage-sub',`${new Date(r.ts).toLocaleString()} / ${r.providerName} / ${protocolLabel(r.protocol)}`),el('div','usage-sub',r.usageReported ? `输入 ${formatTokens(r.inputTokens)} / 缓存 ${formatTokens(r.cachedTokens)} / 输出 ${formatTokens(r.outputTokens)}` : '上游未返回用量'),el('div','usage-sub',`首个增量 ${latency(r.ttftMs)} / ${speed(r.tokPerSec)} tok/s`));
    right.append(el('strong','',r.ok ? `HTTP ${r.status}` : r.error === 'cancelled' ? '已取消' : `失败 ${r.status || ''}`),el('div','usage-sub',money(r.costUsd))); row.append(copy,right); $('usageDetailList').append(row);
  }
  if(!recent.length) $('usageDetailList').append(el('p','inline-note','暂无请求记录。'));
}
$('openUsageDetails').onclick = () => $('usageDetailDialog').showModal();
$('usageDetailClose').onclick = () => $('usageDetailDialog').close();
$('usageDetailDialog').onclick = e => {if(e.target === $('usageDetailDialog')) $('usageDetailDialog').close();};
setInterval(() => {if(mainView === 'usage' && !usageLoading && !pending && !document.hidden) refreshUsage().catch(()=>{});}, 10000);

refresh().catch(e => message(e.message, true));
setInterval(() => {
  if (pending) return;
  api('status')
    .then(d => {
      runtime = d;
      renderStatus();
    })
    .catch(() => {});
}, 6000);
