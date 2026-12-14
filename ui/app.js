function setTabActive(button, active) {button.classList.toggle('active', active); button.setAttribute('aria-selected', String(active));}
const $ = id => document.getElementById(id);
const params = new URLSearchParams(location.search);
const token = new URLSearchParams(location.hash?.slice(1)||'').get('token') || params.get('token') || '';
if(token&&typeof history!=='undefined'&&history.replaceState){const clean=new URL(location.href);clean.searchParams.delete('token');clean.hash='';history.replaceState(null,'',clean.pathname+clean.search);}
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
let hostVisible=true;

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

/* ---------------- Spatial Continuity Motion Engine ---------------- */
const SPRING_EASE = 'cubic-bezier(0.32, 0.72, 0, 1)';
const activeAnims = new WeakMap();
const animationSettlers = new WeakMap();
const closingDrawers = new WeakMap();
const anchoredDialogs = new WeakMap();
const closingDialogs = new WeakMap();
let dialogOriginKey = '';
let dialogClosing = false;

function reducedMotion() {
  return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
}

function cancelMotion(el) {
  const prev = el && activeAnims.get(el);
  if (prev) {
    activeAnims.delete(el);
    animationSettlers.get(prev)?.();
    try { prev.cancel(); } catch {}
  }
}

function runMotion(el, keyframes, {duration = 210, delay = 0, easing = SPRING_EASE, onFinish = null, onSettled = null} = {}) {
  if (!el || typeof el.animate !== 'function') {
    onSettled?.();
    onFinish?.();
    return null;
  }
  cancelMotion(el);
  const animOpts = delay > 0 ? {duration, delay, easing, fill: 'backwards'} : {duration, easing};
  const anim = el.animate(keyframes, animOpts);
  let settled = false;
  const settle = () => {
    if (settled) return;
    settled = true;
    animationSettlers.delete(anim);
    if (activeAnims.get(el) === anim) activeAnims.delete(el);
    onSettled?.();
  };
  animationSettlers.set(anim, settle);
  activeAnims.set(el, anim);
  anim.onfinish = () => { settle(); onFinish?.(); };
  anim.oncancel = settle;
  return anim;
}

function gridMoveFrames(dx, dy) {
  if (Math.abs(dx) > 24 && Math.abs(dy) > 24) {
    const forward = dy < 0;
    return [
      {transform: `translate3d(${dx}px, ${dy}px, 0)`, opacity: 1, offset: 0},
      {transform: `translate3d(${dx + (forward ? 26 : -26)}px, ${dy}px, 0)`, opacity: 0, offset: 0.46},
      {transform: `translate3d(${forward ? -26 : 26}px, 0, 0)`, opacity: 0, offset: 0.48},
      {transform: 'translate3d(0, 0, 0)', opacity: 1, offset: 1},
    ];
  }
  return [{transform: `translate3d(${dx}px, ${dy}px, 0)`}, {transform: 'translate3d(0, 0, 0)'}];
}

function rectTransform(baseRect, targetRect) {
  const dx = targetRect.left + targetRect.width / 2 - (baseRect.left + baseRect.width / 2);
  const dy = targetRect.top + targetRect.height / 2 - (baseRect.top + baseRect.height / 2);
  const sx = Math.max(0.08, Math.min(1.05, targetRect.width / baseRect.width));
  const sy = Math.max(0.045, Math.min(1.05, targetRect.height / baseRect.height));
  return `translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy})`;
}

function anchoredModalTransform(baseRect, anchorRect, {scale = 0.95, pull = 0.2, maxDx = 48, maxDy = 38} = {}) {
  if (!anchorRect || anchorRect.width <= 0 || baseRect.width <= 0) {
    return `translate3d(0px, 8px, 0) scale(${scale}, ${scale})`;
  }
  const rawDx = anchorRect.left + anchorRect.width / 2 - (baseRect.left + baseRect.width / 2);
  const rawDy = anchorRect.top + anchorRect.height / 2 - (baseRect.top + baseRect.height / 2);
  const dx = Math.max(-maxDx, Math.min(maxDx, Math.round(rawDx * pull * 10) / 10));
  const dy = Math.max(-maxDy, Math.min(maxDy, Math.round(rawDy * pull * 10) / 10));
  return `translate3d(${dx}px, ${dy}px, 0) scale(${scale}, ${scale})`;
}

function ensureTabPill(tabsEl) {
  if (!tabsEl || typeof document.createElement !== 'function') return null;
  let pill = tabsEl.querySelector?.(':scope > .tab-pill');
  if (!pill) {
    pill = document.createElement('span');
    pill.className = 'tab-pill';
    pill.setAttribute('aria-hidden', 'true');
    tabsEl.prepend?.(pill);
  }
  return pill;
}

function syncTabPill(tabsEl, {animate = false, keyboard = false} = {}) {
  if (!tabsEl || typeof tabsEl.getBoundingClientRect !== 'function') return;
  const activeBtn = tabsEl.querySelector?.('.tab.active');
  if (!activeBtn || typeof activeBtn.getBoundingClientRect !== 'function') return;
  const trackRect = tabsEl.getBoundingClientRect();
  const targetRect = activeBtn.getBoundingClientRect();
  if (trackRect.width <= 0 || targetRect.width <= 0) return;
  const pill = ensureTabPill(tabsEl);
  if (!pill) return;
  const wasReady = tabsEl.classList.contains('has-pill');
  const prevRect = wasReady ? pill.getBoundingClientRect() : null;
  cancelMotion(pill);
  const borderLeft = Number(tabsEl.clientLeft || 0);
  const targetX = targetRect.left - trackRect.left - borderLeft;
  const targetW = targetRect.width;
  tabsEl.classList.add('has-pill');
  pill.style.width = `${targetW}px`;
  pill.style.transform = `translate3d(${targetX}px, 0, 0)`;
  if (!animate || !wasReady || !prevRect || prevRect.width <= 0 || reducedMotion()) return;
  const fromX = prevRect.left - trackRect.left - borderLeft;
  const fromScaleX = prevRect.width / targetW;
  if (Math.abs(fromX - targetX) < 0.5 && Math.abs(fromScaleX - 1) < 0.01) return;
  pill.style.transformOrigin = '0 50%';
  runMotion(
    pill,
    [
      {transform: `translate3d(${fromX}px, 0, 0) scaleX(${fromScaleX})`},
      {transform: `translate3d(${targetX}px, 0, 0) scaleX(1)`},
    ],
    {duration: keyboard ? 145 : 210},
  );
}

function syncAllTabPills() {
  for (const id of ['mainNavTabs', 'viewTabs', 'usageRangeTabs']) syncTabPill($(id), {animate: false});
}

window.addEventListener('resize', syncAllTabPills);

function isDrawerLogicallyOpen(detailsEl) {
  return Boolean(detailsEl?.open) && !closingDrawers.has(detailsEl);
}

function toggleDrawer(detailsEl, nextOpen, {pushEls = [], surfaceEl = null, radius = '13px', animate = true} = {}) {
  if (!detailsEl) return;
  const target = Boolean(nextOpen), closing = closingDrawers.get(detailsEl);
  const surface = surfaceEl || detailsEl.closest?.('.provider-card') || detailsEl;
  const content = detailsEl.querySelector?.(':scope > .adv-content') || detailsEl;
  const siblings = [...new Set(pushEls)].filter(node => node && !node.hidden && typeof node.getBoundingClientRect === 'function');
  if (!animate || reducedMotion() || typeof surface.animate !== 'function' || typeof surface.getBoundingClientRect !== 'function') {
    closing?.cancelClose();
    for (const node of [surface, content, ...siblings]) cancelMotion(node);
    detailsEl.open = target;
    return;
  }
  if (Boolean(detailsEl.open) === target && !closing) return;
  if (!target && closing) return;
  const before = new Map(siblings.map(node => [node, node.getBoundingClientRect()]));
  const surfaceBefore = surface.getBoundingClientRect();
  const liveClip = typeof getComputedStyle === 'function' ? getComputedStyle(surface).clipPath : 'none';
  const contentOpacity = typeof getComputedStyle === 'function' ? getComputedStyle(content).opacity : '1';
  closing?.cancelClose();
  for (const node of [surface, content, ...siblings]) cancelMotion(node);
  const fullClip = `inset(0px 0px 0px 0px round ${radius})`;
  if (target) {
    detailsEl.open = true;
    const surfaceAfter = surface.getBoundingClientRect();
    const crop = Math.max(0, surfaceAfter.height - surfaceBefore.height);
    const fromClip = closing && liveClip !== 'none' ? liveClip : `inset(0px 0px ${crop}px 0px round ${radius})`;
    for (const sibling of siblings) {
      const dy = before.get(sibling).top - sibling.getBoundingClientRect().top;
      runMotion(sibling, [{transform: `translate3d(0, ${dy}px, 0)`}, {transform: 'translate3d(0, 0, 0)'}], {duration: 205});
    }
    runMotion(surface, [{clipPath: fromClip}, {clipPath: fullClip}], {duration: 205});
    if (content !== surface) {
      runMotion(content, [
        {opacity: closing ? contentOpacity : 0, transform: 'translate3d(0, -6px, 0)'},
        {opacity: closing ? contentOpacity : 0.35, offset: 0.38},
        {opacity: 1, transform: 'translate3d(0, 0, 0)'},
      ], {duration: 205});
    }
    return;
  }
  const openSurface = surface.getBoundingClientRect();
  const openSiblings = new Map(siblings.map(node => [node, node.getBoundingClientRect()]));
  // Measure the exact collapsed layout without painting an intermediate closed state.
  detailsEl.open = false;
  const closedSurface = surface.getBoundingClientRect();
  const closedSiblings = new Map(siblings.map(node => [node, node.getBoundingClientRect()]));
  detailsEl.open = true;
  const crop = Math.max(0, openSurface.height - closedSurface.height);
  const token = {cancelClose() {
    closingDrawers.delete(detailsEl);
    for (const node of [surface, content, ...siblings]) cancelMotion(node);
  }};
  closingDrawers.set(detailsEl, token);
  for (const sibling of siblings) {
    const base = openSiblings.get(sibling).top;
    runMotion(sibling, [
      {transform: `translate3d(0, ${before.get(sibling).top - base}px, 0)`},
      {transform: `translate3d(0, ${closedSiblings.get(sibling).top - base}px, 0)`},
    ], {duration: 180});
  }
  if (content !== surface) runMotion(content, [{opacity: contentOpacity}, {opacity: 0}], {duration: 100});
  runMotion(surface, [{clipPath: liveClip === 'none' ? fullClip : liveClip}, {clipPath: `inset(0px 0px ${crop}px 0px round ${radius})`}], {
    duration: 180,
    onFinish() {
      if (closingDrawers.get(detailsEl) !== token) return;
      closingDrawers.delete(detailsEl);
      detailsEl.open = false;
      for (const node of [content, ...siblings]) cancelMotion(node);
    },
  });
}

function findCardByKey(key) {
  if (!key || typeof document.querySelectorAll !== 'function') return null;
  for (const card of document.querySelectorAll('#models .model-card')) {
    if (card.dataset?.modelKey === key) return card;
  }
  return null;
}

function closeModelDialog({immediate = false, restoreFocus = true} = {}) {
  const dialog = $('modelDialog');
  if (!dialog?.open) {
    if (!hasOtherOpenModal(dialog)) document.body?.classList?.remove('has-modal-depth');
    dialogClosing = false;
    return;
  }
  const returnCard = findCardByKey(dialogOriginKey);
  const finish = () => {
    dialogClosing = false;
    if (dialog.open) dialog.close();
    notifyHostModalState();
    if (restoreFocus && returnCard?.isConnected) returnCard.focus?.({preventScroll: true});
  };
  if (immediate || typeof dialog.animate !== 'function') {
    cancelMotion(dialog);
    if (!hasOtherOpenModal(dialog)) document.body?.classList?.remove('has-modal-depth');
    finish();
    return;
  }
  if (dialogClosing) return;
  const hadActiveAnim = activeAnims.has(dialog);
  const visualRect = dialog.getBoundingClientRect();
  const visualOpacity = opacityOf(dialog);
  cancelMotion(dialog);
  const restRect = dialog.getBoundingClientRect();
  const interrupted = hadActiveAnim || (restRect.width > 0 && Math.abs(visualRect.width - restRect.width) > 0.5) || visualOpacity < 0.99;
  const startTransform = interrupted && visualRect.width > 0 && restRect.width > 0
    ? rectTransform(restRect, visualRect)
    : 'translate3d(0, 0, 0) scale(1, 1)';
  const cardRect = returnCard?.isConnected ? returnCard.getBoundingClientRect() : null;
  const openSpan = cardRect ? Math.max(1, restRect.width - cardRect.width) : 1;
  const sizeRatio = cardRect && restRect.width > 0 ? (visualRect.width - cardRect.width) / openSpan : 1;
  const progress = interrupted ? Math.max(0.35, Math.min(1, Math.min(visualOpacity, sizeRatio > 0 ? sizeRatio : visualOpacity))) : 1;
  const duration = reducedMotion() ? 120 : Math.round(145 * progress);
  dialogClosing = true;
  notifyHostModalState();
  if (!hasOtherOpenModal(dialog)) document.body?.classList?.remove('has-modal-depth');
  if (reducedMotion()) {
    runMotion(dialog, [{opacity: visualOpacity}, {opacity: 0}], {duration, easing: 'ease-out', onFinish: finish});
    return;
  }
  const endTransform = cardRect && restRect.width > 0
    ? anchoredModalTransform(restRect, cardRect, {scale: 0.955})
    : 'translate3d(0px, 6px, 0) scale(0.96, 0.96)';
  runMotion(dialog, [
    {transform: startTransform, opacity: visualOpacity},
    {transform: endTransform, opacity: 0},
  ], {duration, onFinish: finish});
}

function notifyHostModalState() {
  if (document.documentElement?.dataset?.embed !== '1') return;
  const open = hasOtherOpenModal(null);
  try { window.parent?.postMessage({type: 'bridge-modal-state', open}, '*'); } catch {}
}

function closeTopModalOnEscape() {
  for (const id of ['confirmDialog', 'manualAddDialog', 'usageDetailDialog', 'modelDialog']) {
    const dialog = $(id);
    if (!dialog?.open || closingDialogs.has(dialog) || (id === 'modelDialog' && dialogClosing)) continue;
    if (id === 'manualAddDialog') manualDialogClosedAt = Date.now();
    if (id === 'modelDialog') closeModelDialog();
    else closeAnchoredDialog(dialog, id === 'confirmDialog' ? 'cancel' : '');
    return true;
  }
  return false;
}

function hasOtherOpenModal(excludeDialog = null) {
  return ['modelDialog', 'manualAddDialog', 'confirmDialog', 'usageDetailDialog'].some(id => {
    const d = $(id);
    return d && d !== excludeDialog && d.open && !closingDialogs.has(d) && !(d === $('modelDialog') && dialogClosing);
  });
}

function isDialogClosing(dialog) {
  return Boolean(dialog && closingDialogs.has(dialog));
}

function opacityOf(node) {
  return node && typeof getComputedStyle === 'function' ? Number(getComputedStyle(node).opacity || 1) : 1;
}

function openAnchoredDialog(dialog, anchorEl = null, {keyboard = false} = {}) {
  if (!dialog) return;
  const pendingClose = closingDialogs.get(dialog);
  const resumeRect = pendingClose && typeof dialog.getBoundingClientRect === 'function' ? dialog.getBoundingClientRect() : null;
  const resumeOpacity = pendingClose ? opacityOf(dialog) : 0;
  pendingClose?.abortClose();
  anchoredDialogs.set(dialog, {anchorEl});
  const anchorRect = !resumeRect && !dialog.open && anchorEl?.isConnected && typeof anchorEl.getBoundingClientRect === 'function' ? anchorEl.getBoundingClientRect() : null;
  const wasOpen = Boolean(dialog.open);
  if (!wasOpen) dialog.showModal();
  const body = dialog.querySelector?.('.modal-body');
  if (!wasOpen && !resumeRect) {
    dialog.scrollTop = 0;
    if (body) body.scrollTop = 0;
  }
  document.body?.classList?.add('has-modal-depth');
  notifyHostModalState();
  if (typeof dialog.animate !== 'function') return;
  if (reducedMotion()) {
    runMotion(dialog, [{opacity: 0}, {opacity: 1}], {duration: 120, easing: 'ease-out'});
    return;
  }
  const restRect = dialog.getBoundingClientRect();
  if (restRect.width <= 0) return;
  if (!resumeRect && !anchorRect) return;
  const duration = keyboard ? 130 : 165;
  const fromTransform = resumeRect && resumeRect.width > 0
    ? rectTransform(restRect, resumeRect)
    : anchoredModalTransform(restRect, anchorRect, {scale: 0.95});
  runMotion(dialog, [
    {transform: fromTransform, opacity: resumeRect ? resumeOpacity : 0},
    {transform: 'translate3d(0, 0, 0) scale(1, 1)', opacity: 1},
  ], {duration});
}

function closeAnchoredDialog(dialog, returnValue = '', {immediate = false, restoreFocus = true, focusTarget = null} = {}) {
  if (!dialog?.open) {
    if (!hasOtherOpenModal(dialog)) document.body?.classList?.remove('has-modal-depth');
    closingDialogs.delete(dialog);
    return;
  }
  if (closingDialogs.has(dialog) && !immediate) return;
  const anchorEl = anchoredDialogs.get(dialog)?.anchorEl || null;
  const finish = () => {
    closingDialogs.delete(dialog);
    if (dialog.open) dialog.close(returnValue);
    notifyHostModalState();
    const target = focusTarget || (restoreFocus ? anchorEl : null);
    if (target?.isConnected && !target.disabled) target.focus?.({preventScroll: true});
  };
  if (immediate || typeof dialog.animate !== 'function' || typeof dialog.getBoundingClientRect !== 'function') {
    cancelMotion(dialog);
    if (!hasOtherOpenModal(dialog)) document.body?.classList?.remove('has-modal-depth');
    finish();
    return;
  }
  const hadActiveAnim = activeAnims.has(dialog);
  const visualRect = dialog.getBoundingClientRect(), visualOp = opacityOf(dialog);
  cancelMotion(dialog);
  const restRect = dialog.getBoundingClientRect();
  const anchorRect = anchorEl?.isConnected && typeof anchorEl.getBoundingClientRect === 'function' ? anchorEl.getBoundingClientRect() : null;
  const interrupted = hadActiveAnim || (restRect.width > 0 && Math.abs(visualRect.width - restRect.width) > 0.5) || visualOp < 0.99;
  const startTransform = interrupted && visualRect.width > 0 && restRect.width > 0
    ? rectTransform(restRect, visualRect)
    : 'translate3d(0, 0, 0) scale(1, 1)';
  const span = anchorRect ? Math.max(1, restRect.width - anchorRect.width) : 1;
  const sizeRatio = anchorRect && visualRect.width > 0 ? (visualRect.width - anchorRect.width) / span : 1;
  const progress = interrupted ? Math.max(0.35, Math.min(1, Math.min(visualOp, sizeRatio > 0 ? sizeRatio : visualOp))) : 1;
  const duration = reducedMotion() ? 115 : Math.round((returnValue === 'accept' ? 110 : 135) * progress);
  const token = {abortClose() {
    closingDialogs.delete(dialog);
    cancelMotion(dialog);
  }};
  closingDialogs.set(dialog, token);
  notifyHostModalState();
  if (!hasOtherOpenModal(dialog)) document.body?.classList?.remove('has-modal-depth');
  const onFinish = () => { if (closingDialogs.get(dialog) === token) finish(); };
  if (reducedMotion()) {
    runMotion(dialog, [{opacity: visualOp}, {opacity: 0}], {duration, easing: 'ease-out', onFinish});
    return;
  }
  const endTransform = anchorRect && anchorRect.width > 0 && restRect.width > 0
    ? anchoredModalTransform(restRect, anchorRect, {scale: 0.95})
    : 'translate3d(0px, 6px, 0) scale(0.96, 0.96)';
  runMotion(dialog, [
    {transform: startTransform, opacity: visualOp},
    {transform: endTransform, opacity: 0},
  ], {duration, onFinish});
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
  const root = document.documentElement;
  root.classList?.add('is-theme-switching');
  root.dataset.theme = next;
  root.style.colorScheme = next;
  $('themeIconMoon').toggleAttribute('hidden', next !== 'dark');
  $('themeIconSun').toggleAttribute('hidden', next === 'dark');
  $('themeToggle').title = next === 'dark' ? '当前深色（点击切换浅色）' : '当前浅色（点击切换深色）';
  if (usageData) renderUsage(usageData, {animate: false});
  void root.offsetHeight;
  root.classList?.remove('is-theme-switching');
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
    if(e.source!==window.parent||window.parent===window)return;
    if(e.data?.type==='bridge-host-visibility'){hostVisible=e.data.visible===true;if(hostVisible)api('status').then(d=>{runtime=d;renderStatus();}).catch(()=>{runtime={...runtime,native:{...runtime.native,attached:false,error:'本地服务连接中断'}};renderStatus();});return;}
    if (e.data?.type === 'bridge-host-escape') {
      if (!closeTopModalOnEscape()) {
        try { window.parent?.postMessage({type: 'bridge-request-close'}, '*'); } catch {}
      }
      return;
    }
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
  if (e.key !== 'Escape' || e.defaultPrevented) return;
  const innerOpen = typeof hasOtherOpenModal === 'function' ? hasOtherOpenModal(null) : ['confirmDialog', 'manualAddDialog', 'usageDetailDialog', 'modelDialog'].some(id => $(id)?.open);
  if (innerOpen) {
    if (typeof closeTopModalOnEscape === 'function') {
      e.preventDefault?.();
      closeTopModalOnEscape();
    }
    return;
  }
  if (!e.target?.closest?.('dialog')) {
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
  const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),action==='test'||action==='discover'?60000:45000);
  try{
    const r = await send('/api/' + action, {method: 'POST', headers, body: JSON.stringify(body),signal:controller.signal});
    const text=await r.text();let d;
    try{d=JSON.parse(text);}catch{throw new Error(`本地服务返回了无效响应（HTTP ${r.status}），请检查连接`);}
    if (!r.ok) throw new Error(d.error || `请求失败（HTTP ${r.status}）`);
    return d;
  }catch(error){if(controller.signal.aborted)throw new Error('操作超时，请检查本地服务与供应商连接');throw error;}
  finally{clearTimeout(timer);}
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

function askConfirm({title, body, confirmText = '确认', danger = true, anchorEl = null}) {
  const dialog = $('confirmDialog');
  const midClose = typeof isDialogClosing === 'function' && isDialogClosing(dialog);
  if (pending || (dialog.open && !midClose)) return Promise.resolve(false);
  if (askConfirm._session) askConfirm._session.settle(false);
  const origin = anchorEl || (typeof document !== 'undefined' && document.activeElement && document.activeElement !== document.body ? document.activeElement : null);
  $('confirmTitle').textContent = title;
  $('confirmBody').textContent = body;
  $('confirmAccept').textContent = confirmText;
  $('confirmAccept').classList.toggle('danger', danger);
  dialog.returnValue = '';
  showDialogFrom(dialog, origin);
  return new Promise(resolve => {
    const session = {
      settled: false,
      settle(accepted) {
        if (session.settled) return;
        session.settled = true;
        if (askConfirm._session === session) askConfirm._session = null;
        dialog.removeEventListener?.('close', onClose);
        resolve(Boolean(accepted));
      },
    };
    function onClose() {
      if (dialog.open) return;
      session.settle(dialog.returnValue === 'accept');
    }
    askConfirm._session = session;
    dialog.addEventListener('close', onClose);
    $('confirmCancel').focus();
  });
}
function showDialogFrom(dialog, anchorEl, opts) {
  if (typeof openAnchoredDialog === 'function') return openAnchoredDialog(dialog, anchorEl, opts);
  if (dialog && !dialog.open) dialog.showModal();
}
function dismissDialog(dialog, returnValue = '', opts) {
  if (typeof closeAnchoredDialog === 'function') return closeAnchoredDialog(dialog, returnValue, opts);
  if (dialog?.open) dialog.close(returnValue);
}
$('confirmCancel').onclick = () => dismissDialog($('confirmDialog'), 'cancel');
$('confirmAccept').onclick = () => dismissDialog($('confirmDialog'), 'accept', {restoreFocus: false});
$('confirmDialog').onclick = e => {if (e.target === $('confirmDialog')) dismissDialog($('confirmDialog'), 'cancel');};
$('confirmDialog').addEventListener('cancel', e => {e.preventDefault(); dismissDialog($('confirmDialog'), 'cancel');});

function visibleSelectableModels() {
  if (!current || activeTab === 'imported') return [];
  const q = $('filter').value.trim().toLowerCase();
  const items = [...new Set(models)].filter(m => m.toLowerCase().includes(q) && !record(m, current));
  const generatable = items.filter(m => metadata[m]?.supportsGeneration !== false);
  return generatable.length ? generatable : items;
}

function syncControlStates() {
  $('provider').disabled=pending;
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
  $('provider').disabled=true;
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

function fieldProvider(forceOpen = null, {animate = false} = {}) {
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
  const desiredOpen = forceOpen !== null ? forceOpen : !p;
  toggleDrawer($('providerEditor'), desiredOpen, {
    animate,
    pushEls: [$('modelShelfCard'), document.querySelector?.('.channel-foot')],
  });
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

function renderModels({animate = false, animateTabs = false, keyboard = false, movedKey = ''} = {}) {
  const list = $('models');
  const spatial = animate && !reducedMotion();
  const gridPrev = spatial && typeof list.getBoundingClientRect === 'function' ? list.getBoundingClientRect() : null;
  const footerEls = spatial ? [document.querySelector?.('.actions-bar'), document.querySelector?.('.channel-foot')].filter(Boolean) : [];
  const beforeFooterRects = new Map(footerEls.map(node => [node, node.getBoundingClientRect()]));
  for (const node of footerEls) cancelMotion(node);
  for (const ghost of list.querySelectorAll?.(':scope > .model-exit-ghost') || []) {
    cancelMotion(ghost);
    ghost.remove();
  }
  const existingCards = typeof list.querySelectorAll === 'function' ? [...list.querySelectorAll(':scope > .model-card')] : [];
  const prevNodes = new Map();
  const prevRects = new Map();
  let restoreFocusKey = '';
  let restoreOrderOffset = '';
  const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
  // Read every visual rect before cancelling any motion so layout is resolved once.
  for (const oldCard of existingCards) {
    const k = oldCard.dataset?.modelKey;
    if (!k) continue;
    prevNodes.set(k, oldCard);
    if (animate && typeof oldCard.getBoundingClientRect === 'function') prevRects.set(k, oldCard.getBoundingClientRect());
    if (activeEl && (oldCard === activeEl || oldCard.contains?.(activeEl))) {
      restoreFocusKey = k;
      restoreOrderOffset = activeEl.dataset?.orderOffset || '';
    }
  }
  if (animate) {
    for (const oldCard of prevNodes.values()) {
      cancelMotion(oldCard);
      oldCard.classList.remove('is-moving');
    }
  }

  const q = $('filter').value.trim().toLowerCase();
  const allForProvider = [...new Set([...models, ...state.selected.filter(x => x.providerId === current).map(x => x.model)])];
  const providerImportedCount = allForProvider.filter(n => !!record(n, current)).length;
  const availableCount = allForProvider.length - providerImportedCount;

  $('countAll').textContent = String(allForProvider.length);
  $('countImported').textContent = String(state.selected.length);
  $('countAvailable').textContent = String(availableCount);
  syncTabPill($('viewTabs'), {animate: animateTabs, keyboard});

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
  const nextNodes = [], exitGhosts = [];
  if (gridPrev) {
    const nextKeys = new Set(entries.map(entry => `${entry.providerId}::${entry.imported?.alias || entry.name}`));
    for (const [key, oldCard] of prevNodes) {
      if (nextKeys.has(key) || exitGhosts.length >= 6 || typeof oldCard.cloneNode !== 'function') continue;
      const r = prevRects.get(key), ghost = oldCard.cloneNode(true);
      if (!r) continue;
      ghost.className = oldCard.className.replace(/\bmodel-card\b/g, '') + ' model-exit-ghost';
      ghost.removeAttribute('id');
      ghost.removeAttribute('tabindex');
      ghost.setAttribute('aria-hidden', 'true');
      ghost.inert = true;
      for (const child of ghost.querySelectorAll('[id]')) child.removeAttribute('id');
      Object.assign(ghost.style, {left: `${r.left - gridPrev.left}px`, top: `${r.top - gridPrev.top}px`, width: `${r.width}px`, height: `${r.height}px`});
      exitGhosts.push(ghost);
    }
  }

  for (const entry of entries) {
    const {name, providerId, imported: m} = entry;
    const modelKey = `${providerId}::${m?.alias || name}`;
    const metaInfo = providerId === current ? metadata[name] || {} : {};
    const isChecked = !m && checked.has(name);
    const card = prevNodes.get(modelKey) || document.createElement('div');
    card.dataset.modelKey = modelKey;
    card.setAttribute('role', 'button'); card.tabIndex = 0;
    card.className = 'model-card' + (m ? ' imported' : isChecked ? ' checked' : '') + (card.classList.contains('is-moving') ? ' is-moving' : '');
    card.setAttribute('aria-label', `${m?.displayName || name} ${m ? '调整参数' : '勾选导入'}`);
    card.onkeydown = e => {if (e.target === card && ['Enter', ' '].includes(e.key)) {e.preventDefault(); card.click();}};
    card.onclick = e => {
      if (pending || e.target.closest('.order-group, .order-btn')) return;
      if (m) openModel(m, card);
      else {
        isChecked ? checked.delete(name) : checked.add(name);
        renderModels({animate: false});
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
        b.dataset.orderOffset = String(offset);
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
      else if (tagClass === 'mono') segment.className = 'mono-readout';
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

    if (m?.displayName && m.displayName !== name) addSeg(name, 'mono');
    const resolvedProtocol = clientProtocol(m);
    if (resolvedProtocol !== 'chat-completions') addSeg(protocolLabel(resolvedProtocol), 'mono');
    const cfg = m || clientSuggestDefaults(name, metaInfo);
    addSeg(`${formatTokens(cfg.maxInputTokens)} 输入，${formatTokens(cfg.maxOutputTokens)} 输出`, 'mono');
    if (cfg.supportsImages) addSeg('视觉', ' ');
    if (m?.allowOrchestratorExecutor === true) addSeg('执行', 'role-tag');
    if (m?.allowOrchestratorPlanner === true) addSeg('规划', 'role-tag');
    if (m && m.reasoningEffort && m.reasoningEffort !== 'off') {
      addSeg(`推理 ${m.reasoningEffort}`, 'mono');
    }
    const epTypes = metaInfo.endpointTypes?.length ? metaInfo.endpointTypes : m?.endpointTypes || [];
    const nonChat = metaInfo.supportsGeneration === false || (metaInfo.supportsGeneration === undefined && epTypes.length > 0 && !epTypes.some(t => ['openai','chat','chat-completions','chat_completions','anthropic','claude','messages','anthropic-messages','openai-response','openai-responses','response','responses'].includes(String(t).toLowerCase())));
    if (nonChat && epTypes.length) {
      addSeg(`仅 ${epTypes[0]}`, ' ');
    }

    card.replaceChildren(top, spec);
    nextNodes.push(card);
  }

  if (!entries.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = !current && activeTab !== 'imported'
      ? '先在上方保存一个服务商连接，即可拉取或手动添加模型'
      : activeTab === 'imported'
        ? '当前暂无已挂载模型，切回“当前服务”并拉取或勾选导入即可'
        : '列表为空，点击上方“拉取模型”自动读取，或点左下角“手动添加 ID”';
    list.replaceChildren(empty);
  } else {
    if (typeof list.insertBefore === 'function' && list.children) {
      const nextSet = new Set(nextNodes);
      for (const child of [...list.children]) {
        if (!nextSet.has(child)) child.remove();
      }
      nextNodes.forEach((node, idx) => {
        const atIdx = list.children[idx];
        if (atIdx !== node) list.insertBefore(node, atIdx || null);
      });
    } else {
      list.replaceChildren(...nextNodes);
    }
    if (restoreFocusKey) {
      const restoredCard = nextNodes.find(c => c.dataset.modelKey === restoreFocusKey);
      if (restoredCard) {
        const btn = restoreOrderOffset ? restoredCard.querySelector(`.order-btn[data-order-offset="${restoreOrderOffset}"]:not(:disabled)`) : null;
        (btn || restoredCard).focus?.({preventScroll: true});
      }
    }
    if (animate && !reducedMotion()) {
      if (nextNodes.length <= 36) {
        // Batch all layout reads strictly before any animation/class writes to avoid layout thrashing.
        const measuredMoves = [];
        const enteringCards = [];
        for (const card of nextNodes) {
          if (typeof card.getBoundingClientRect !== 'function') continue;
          const key = card.dataset.modelKey;
          const prev = prevRects.get(key);
          if (prev) {
            const next = card.getBoundingClientRect();
            const dx = prev.left - next.left;
            const dy = prev.top - next.top;
            if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) measuredMoves.push({card, key, dx, dy});
          } else if (prevRects.size > 0 && enteringCards.length < 10) {
            enteringCards.push(card);
          }
        }
        for (const {card, key, dx, dy} of measuredMoves) {
          cancelMotion(card);
          card.classList.remove('is-moving');
          if (key === movedKey) card.classList.add('is-moving');
          runMotion(card, gridMoveFrames(dx, dy), {
            duration: Math.abs(dx) > 24 && Math.abs(dy) > 24 ? 195 : 185,
            onSettled: () => card.classList.remove('is-moving'),
          });
        }
        enteringCards.forEach((card, enterIdx) => {
          cancelMotion(card);
          if (typeof card.animate === 'function') {
            runMotion(card, [
              {opacity: 0, transform: 'translate3d(0, 6px, 0) scale(0.985)'},
              {opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)'},
            ], {duration: 165, delay: enterIdx * 14});
          }
        });
      } else if (typeof list.animate === 'function') {
        runMotion(list, [{opacity: 0.72}, {opacity: 1}], {duration: 120, easing: 'ease-out'});
      }
    }
  }
  for (const ghost of exitGhosts) {
    list.append(ghost);
    runMotion(ghost, [{opacity: 1, transform: 'scale(1)'}, {opacity: 0, transform: 'scale(0.96)'}], {duration: 95, onSettled: () => ghost.remove()});
  }
  for (const node of footerEls) {
    const dy = beforeFooterRects.get(node).top - node.getBoundingClientRect().top;
    if (Math.abs(dy) > 0.5) runMotion(node, [{transform: `translate3d(0, ${dy}px, 0)`}, {transform: 'translate3d(0, 0, 0)'}], {duration: 205});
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
  const storageWarning=runtime.warnings?.[0];
  $('isolationSummary').textContent = native.error
    ? `挂载待检查：${native.error}`
    : storageWarning ? storageWarning : native.attached
      ? parked
        ? '官方会话保持直连，第三方模型按需路由'
        : '第三方模型传输中，空闲后自动归位官方直连'
      : '当前为纯官方直连模式';
  $('isolationSummary').classList.toggle('is-error', Boolean(native.error||storageWarning));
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
  if (!tab || tab.dataset.tab === activeTab) return;
  activeTab = tab.dataset.tab;
  saveDraft({activeTab});
  document.querySelectorAll('#viewTabs .tab').forEach(b => setTabActive(b, b === tab));
  renderModels({animate: true, animateTabs: true, keyboard: e.detail === 0});
});

$('provider').onchange = () => {
  current = $('provider').value;
  saveDraft({providerId: current});
  models = [];
  metadata = {};
  checked.clear();
  fieldProvider(current ? false : true, {animate: true});
  renderModels({animate: true});
};

let filterTimer;
$('filter').oninput = () => {
  saveDraft({filter: $('filter').value});
  clearTimeout(filterTimer);filterTimer=setTimeout(()=>renderModels({animate:true}),120);
};

$('editProviderBtn').onclick = () => {
  fieldProvider(!isDrawerLogicallyOpen($('providerEditor')), {animate: true});
  if ($('providerEditor').open) $('name').focus();
};

$('cancelProviderEdit').onclick = () => {
  toggleDrawer($('providerEditor'), false, {
    animate: true,
    pushEls: [$('modelShelfCard'), document.querySelector?.('.channel-foot')],
  });
};

$('providerHeadersSection').querySelector('summary')?.addEventListener('click', e => {
  e.preventDefault();
  toggleDrawer($('providerHeadersSection'), !isDrawerLogicallyOpen($('providerHeadersSection')), {
    animate: true,
    pushEls: [document.querySelector?.('.provider-form-foot'), $('modelShelfCard'), document.querySelector?.('.channel-foot')],
  });
});

$('addProvider').onclick = () => {
  current = '';
  $('provider').value = '';
  models = [];
  metadata = {};
  checked.clear();
  saveDraft({providerId: ''});
  fieldProvider(true, {animate: true});
  renderModels({animate: true});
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
    fieldProvider(false, {animate: true});
    renderModels({animate: true});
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
    const providerId=current;
    const d = await api('discover', {id: providerId});
    if(current!==providerId)return;
    const preservedChecked = [...checked].filter(id => !record(id, current));
    models = [...new Set([...preservedChecked, ...(d.models || [])])];
    metadata = d.metadata || {};
    let tabSwitched = false;
    if (activeTab === 'imported') {
      activeTab = 'all';
      tabSwitched = true;
      saveDraft({activeTab});
      document.querySelectorAll('#viewTabs .tab').forEach(b => setTabActive(b, b.dataset.tab === 'all'));
    }
    renderModels({animate: true, animateTabs: tabSwitched});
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
  showDialogFrom($('manualAddDialog'), $('manualAdd'), {keyboard: e?.detail === 0});
  $('manualModelInput').focus();
};
$('manualAddDialog').addEventListener('close', () => { manualDialogClosedAt = Date.now(); });
$('manualAddClose').onclick = $('manualAddCancel').onclick = () => { manualDialogClosedAt = Date.now(); dismissDialog($('manualAddDialog')); };
$('manualAddDialog').onclick = e => {if (e.target === $('manualAddDialog')) { manualDialogClosedAt = Date.now(); dismissDialog($('manualAddDialog')); }};
$('manualAddDialog').addEventListener('cancel', e => {e.preventDefault(); manualDialogClosedAt = Date.now(); dismissDialog($('manualAddDialog')); });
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
  const tabSwitched = activeTab !== 'all';
  activeTab = 'all';
  $('filter').value = '';
  saveDraft({activeTab, filter: ''});
  document.querySelectorAll('#viewTabs .tab').forEach(b => setTabActive(b, b.dataset.tab === 'all'));
  renderModels({animate: true, animateTabs: tabSwitched});
  manualDialogClosedAt = Date.now();
  dismissDialog($('manualAddDialog'), '', {restoreFocus: false, focusTarget: $('filter')});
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
  if (!await askConfirm({title: '删除服务商', body: '确定删除该服务商连接及其已导入模型吗？', confirmText: '删除服务商', anchorEl: $('remove')})) return;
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

function openModel(m, triggerCard = null) {
  editing = m.alias;
  dialogOriginKey = `${m.providerId}::${m.alias}`;
  const dialog = $('modelDialog');
  const resumeRect = dialog.open && dialogClosing ? dialog.getBoundingClientRect() : null;
  const resumeOpacity = resumeRect ? opacityOf(dialog) : 0;
  if (dialogClosing) {
    cancelMotion(dialog);
    dialogClosing = false;
  }
  const sourceEl = triggerCard || findCardByKey(dialogOriginKey);
  const cardRect = !resumeRect && !dialog.open && sourceEl && typeof sourceEl.getBoundingClientRect === 'function' ? sourceEl.getBoundingClientRect() : null;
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
  const wasModelDialogOpen = Boolean($('modelDialog').open);
  if (!wasModelDialogOpen) $('modelDialog').showModal();
  if (!wasModelDialogOpen && !resumeRect) {
    $('modelDialog').scrollTop = 0;
    const modalBody = $('modelDialog').querySelector?.('.modal-body');
    if (modalBody) modalBody.scrollTop = 0;
  }
  document.body?.classList?.add('has-modal-depth');
  notifyHostModalState();
  if (reducedMotion()) {
    runMotion($('modelDialog'), [{opacity: 0}, {opacity: 1}], {duration: 120, easing: 'ease-out'});
  } else if ((resumeRect || cardRect) && typeof $('modelDialog').getBoundingClientRect === 'function') {
    const targetRect = $('modelDialog').getBoundingClientRect();
    if (targetRect.width > 0 && targetRect.height > 0) {
      const fromTransform = resumeRect && resumeRect.width > 0
        ? rectTransform(targetRect, resumeRect)
        : anchoredModalTransform(targetRect, cardRect, {scale: 0.955});
      runMotion(
        $('modelDialog'),
        [
          {transform: fromTransform, opacity: resumeRect ? resumeOpacity : 0},
          {transform: 'translate3d(0, 0, 0) scale(1, 1)', opacity: 1},
        ],
        {duration: 175},
      );
    }
  }
}

$('advancedSection').querySelector('summary')?.addEventListener('click', e => {
  e.preventDefault();
  const details = $('advancedSection');
  const nextOpen = !details.open;
  details.open = nextOpen;
  if (nextOpen && !reducedMotion()) {
    const content = details.querySelector?.(':scope > .adv-content');
    if (content) {
      runMotion(content, [
        {opacity: 0, transform: 'translate3d(0, -4px, 0)'},
        {opacity: 1, transform: 'translate3d(0, 0, 0)'},
      ], {duration: 145});
    }
  }
});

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

$('dialogClose').onclick = $('dialogCancel').onclick = () => closeModelDialog();
$('modelDialog').onclick = e => {
  if (e.target === $('modelDialog')) closeModelDialog();
};
$('modelDialog').addEventListener('cancel', e => {
  e.preventDefault();
  closeModelDialog();
});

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
    if (!state.runtime?.native?.attached) await apply();
    await refresh();
    closeModelDialog();
    message(`${updated.model} 已更新并同步（${formatTokens(updated.maxInputTokens)} / ${formatTokens(updated.maxOutputTokens)}）`);
  });

$('dialogRemove').onclick = async () => {
  if (pending || !editing) return;
  const alias = editing;
  if (!await askConfirm({title: '移除模型', body: '确定从原生模型列表中移除该模型吗？', confirmText: '移除模型', anchorEl: $('dialogRemove')})) return;
  await busy(async () => {
    state = await api('select', {
      selected: state.selected.filter(m => m.alias !== alias),
      defaultModel: state.defaultModel,
    });
    closeModelDialog({immediate: true, restoreFocus: false});
    await refresh();
    renderModels({animate: true});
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
    const prevSelected = [...state.selected];
    const list = [...prevSelected], i = list.findIndex(m => m.alias === alias), j = i + offset;
    if (i < 0 || j < 0 || j >= list.length) return;
    const moved = list[i];
    const movedKey = `${moved.providerId}::${moved.alias}`;
    [list[i], list[j]] = [list[j], list[i]];
    state = {...state, selected: list};
    renderModels({animate: true, movedKey});
    try {
      state = await api('select', {selected: list, defaultModel: state.defaultModel});
    } catch (err) {
      state = {...state, selected: prevSelected};
      renderModels({animate: true, movedKey});
      throw err;
    }
    if (state.warning) message(state.warning, true);
    await refresh();
  });
}

function switchMainView(view, {keyboard = false} = {}) {
  const changed = mainView !== view;
  const dir = view === 'usage' ? 1 : -1;
  mainView = view;
  $('manageView').hidden = view !== 'manage';
  $('usageView').hidden = view !== 'usage';
  document.querySelectorAll('#mainNavTabs [data-main-view]').forEach(b => {
    setTabActive(b, b.dataset.mainView === view);
    b.setAttribute('aria-selected', String(b.dataset.mainView === view));
  });
  syncTabPill($('mainNavTabs'), {animate: changed, keyboard});
  if (view === 'usage') {
    syncTabPill($('usageRangeTabs'), {animate: false});
    refreshUsage({animate: true}).catch(e => message(e.message, true));
  } else {
    syncTabPill($('viewTabs'), {animate: false});
  }
  if (changed) {
    const panel = $(view === 'usage' ? 'usageView' : 'manageView');
    if (reducedMotion()) {
      runMotion(panel, [{opacity: 0}, {opacity: 1}], {duration: 130, easing: 'ease-out'});
    } else {
      runMotion(
        panel,
        [
          {opacity: 0, transform: `translate3d(${dir * 12}px, 0, 0)`},
          {opacity: 1, transform: 'translate3d(0, 0, 0)'},
        ],
        {duration: keyboard ? 145 : 195},
      );
    }
  }
}

$('mainNavTabs').onclick = e => {
  const b = e.target.closest('[data-main-view]');
  if (b) switchMainView(b.dataset.mainView, {keyboard: e.detail === 0});
};
$('usageRangeTabs').onclick = e => {
  const b = e.target.closest('[data-range]');
  if (!b || b.dataset.range === usageRange) return;
  usageRange = b.dataset.range;
  document.querySelectorAll('#usageRangeTabs .tab').forEach(t => setTabActive(t, t === b));
  syncTabPill($('usageRangeTabs'), {animate: true, keyboard: e.detail === 0});
  refreshUsage({animate: true}).catch(e => message(e.message, true));
};
syncAllTabPills();
$('usageProvider').onchange = () => refreshUsage({animate: true}).catch(e => message(e.message, true));
$('usageRefresh').onclick = () => refreshUsage({animate: true}).catch(e => message(e.message, true));
$('usageClear').onclick = async () => {
  if (pending) return;
  const providerId = $('usageProvider').value;
  const body = providerId ? '清空该服务商全部本地统计记录？不影响连接配置。' : '清空全部本地统计记录？不影响连接配置。';
  if (!await askConfirm({title: '清空用量统计', body, confirmText: '清空统计', anchorEl: $('usageClear')})) return;
  await busy(async () => {
    await api('usage-clear', {providerId});
    await refreshUsage({animate: true});
  });
};
let usageSequence = 0;
async function refreshUsage({animate = false} = {}) {
  const seq = ++usageSequence; usageLoading = true;
  try {
    const d = await api('usage', {range: usageRange, providerId: $('usageProvider').value});
    if(seq !== usageSequence) return;
    usageData = d; renderUsage(d, {animate});
  } finally {if(seq === usageSequence) usageLoading = false;}
}
const pct = n => n == null ? '--' : Number(n).toFixed(1) + '%';
const money = n => n == null ? '--' : '$' + Number(n).toFixed(n > 0 && n < .1 ? 4 : 2);
const latency = n => n == null ? '--' : n >= 1000 ? (n / 1000).toFixed(2) + ' s' : Math.round(n) + ' ms';
const speed = n => n == null ? '--' : Number(n).toFixed(1);
function el(tag, cls, text) {const node = document.createElement(tag); if(cls) node.className = cls; if(text != null) node.textContent = text; return node;}
function renderUsage(data, {animate = false} = {}) {
  const shouldAnimate = Boolean(animate && !reducedMotion() && !$('usageView')?.hidden);
  const t = data.totals, series = data.series || [], ranks = data.models || [];
  $('usageTotalTokens').textContent = formatTokens(t.totalTokens);
  $('usageTokenBreakdown').textContent = `输入 ${formatTokens(t.inputTokens)}（含缓存读取 ${formatTokens(t.cachedTokens)}） / 输出 ${formatTokens(t.outputTokens)}` + (t.reasoningTokens ? `（含推理 ${formatTokens(t.reasoningTokens)}）` : '');
  $('usageRangeLabel').textContent = ({today:'今日', '7d':'近 7 天','30d':'近 30 天', all:'全部保留记录'})[data.range] + '用量';
  $('usageCoverage').textContent = `仅统计本插件第三方请求，保留 90 天。${t.usageRequests} / ${t.requests} 次请求返回用量。缓存计入输入，推理计入输出。`;
  const peak = Math.max(0, ...series.map(b => b.totalTokens));
  $('usagePeakLabel').textContent = '峰值 ' + formatTokens(peak);
  const barTrack = $('usageBars'), prevCols = [...(barTrack.children || [])];
  const prevScales = prevCols.map(col => {
    const bar = col.firstElementChild;
    const colRect = shouldAnimate && typeof col.getBoundingClientRect === 'function' ? col.getBoundingClientRect() : null;
    const barRect = colRect && bar && typeof bar.getBoundingClientRect === 'function' ? bar.getBoundingClientRect() : null;
    const scale = colRect && colRect.height > 0 && barRect ? Math.max(0.022, Math.min(1, barRect.height / colRect.height)) : Number(col.dataset?.scale || 0.022);
    cancelMotion(bar);
    return scale;
  });
  series.forEach((b, i) => {
    const col = prevCols[i] || el('button', 'bar-col');
    const bar = col.firstElementChild || el('span', 'bar');
    if (!col.firstElementChild) col.append(bar);
    if (!prevCols[i]) barTrack.append(col);
    col.type = 'button';
    col.title = `${b.label}：${formatTokens(b.totalTokens)} Token / ${b.requests} 次请求 / ${money(b.costUsd)}`;
    col.setAttribute('aria-label', col.title);
    const targetScale = !b.totalTokens || !peak ? 0.022 : Math.max(0.032, Math.min(1, b.totalTokens / peak));
    col.dataset.scale = String(targetScale);
    bar.className = 'bar' + (!b.totalTokens ? ' is-empty' : '');
    bar.style.transform = `scaleY(${targetScale})`;
    if (shouldAnimate) {
      const fromScale = prevScales.length === series.length ? prevScales[i] : prevScales.length > 0 ? prevScales[Math.min(prevScales.length - 1, Math.floor(i * prevScales.length / series.length))] : 0.022;
      if (Math.abs(fromScale - targetScale) > 0.004) runMotion(bar, [
        {transform: `scaleY(${fromScale})`}, {transform: `scaleY(${targetScale})`},
      ], {duration: 220, delay: Math.min(i * 8, 96)});
    }
  });
  while ((barTrack.children?.length || 0) > series.length) barTrack.lastElementChild.remove();
  const axis = data.range === 'today' ? ['00时','06时','12时','18时','23时'] : [series[0]?.label || '', series[Math.floor(series.length/2)]?.label || '', series.at(-1)?.label || ''];
  $('usageAxis').replaceChildren(...axis.map(x => el('span', '', x)));
  $('usageCacheRate').textContent = pct(t.cacheHitRate);
  const cacheBar = $('usageCacheBar'), cacheTrack = cacheBar.parentElement;
  const nextCache = Math.max(0, Math.min(1, (t.cacheHitRate || 0) / 100));
  let prevCache = Number(cacheBar.dataset?.scale || 0);
  if (shouldAnimate && cacheBar.dataset?.ready === '1' && typeof cacheBar.getBoundingClientRect === 'function' && cacheTrack && typeof cacheTrack.getBoundingClientRect === 'function') {
    const trackWidth = cacheTrack.getBoundingClientRect().width;
    if (trackWidth > 0) prevCache = Math.max(0, Math.min(1, cacheBar.getBoundingClientRect().width / trackWidth));
  }
  cancelMotion(cacheBar);
  cacheBar.dataset.ready = '1'; cacheBar.dataset.scale = String(nextCache);
  cacheBar.style.transform = `scaleX(${nextCache})`;
  if (shouldAnimate && Math.abs(prevCache - nextCache) > 0.003) runMotion(cacheBar, [
    {transform: `scaleX(${prevCache})`}, {transform: `scaleX(${nextCache})`},
  ], {duration: 220});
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
  const shareTrack = $('usageShareBar');
  const shareTrackRect = shouldAnimate && typeof shareTrack.getBoundingClientRect === 'function' ? shareTrack.getBoundingClientRect() : null;
  const prevSegs = [...(shareTrack.children || [])];
  const prevSegRects = prevSegs.map(seg => shareTrackRect && typeof seg.getBoundingClientRect === 'function' ? seg.getBoundingClientRect() : null);
  for (const seg of prevSegs) cancelMotion(seg);
  $('usageCostLegend').replaceChildren();
  chunks.forEach((c,i) => {
    const share = denominator ? c.value / denominator * 100 : 0;
    const seg = prevSegs[i] || el('span', 'share-seg');
    if (!prevSegs[i]) shareTrack.append(seg);
    seg.style.width = share + '%'; seg.style.background = shades[i]; seg.title = `${c.name} ${pct(share)}`;
    seg.style.transform = 'translate3d(0, 0, 0) scaleX(1)';
    const row = el('div','legend-row'), name = el('span','legend-name'), swatch = el('span','swatch'); swatch.style.background = shades[i]; name.append(swatch,el('span','',c.name)); row.append(name,el('span','',`${costMode ? money(c.value) : formatTokens(c.value)} / ${pct(share)}`)); $('usageCostLegend').append(row);
  });
  while ((shareTrack.children?.length || 0) > chunks.length) shareTrack.lastElementChild.remove();
  if (shareTrackRect && shareTrackRect.width > 0) {
    [...shareTrack.children].forEach((seg, i) => {
      const nextRect = seg.getBoundingClientRect();
      if (nextRect.width <= 0.5) return;
      const prevR = prevSegRects[i];
      const fromLeft = prevR && prevR.width > 0 ? prevR.left : prevSegRects.length ? nextRect.left : shareTrackRect.left;
      const fromWidth = prevR && prevR.width > 0 ? prevR.width : 0.5;
      const dx = fromLeft - nextRect.left, sx = Math.max(0.01, fromWidth / nextRect.width);
      if (Math.abs(dx) > 0.5 || Math.abs(sx - 1) > 0.01) runMotion(seg, [
        {transform: `translate3d(${dx}px, 0, 0) scaleX(${sx})`},
        {transform: 'translate3d(0, 0, 0) scaleX(1)'},
      ], {duration: 220});
    });
  }
  if(costMode && unpricedRanks.length) {
    const row = el('div', 'legend-row usage-sub');
    row.append(el('span', '', `${unpricedRanks.length} 个模型未设费率`), el('span', '', `Token ${pct(unpricedRanks.reduce((sum, m) => sum + m.tokenSharePct, 0))}`));
    $('usageCostLegend').append(row);
  }
  if(!chunks.length) $('usageCostLegend').append(el('p','inline-note','暂无数据，完成一次第三方模型对话后自动显示。'));
  $('usageModelCount').textContent = ranks.length + ' 个模型';
  const rankList = $('usageModelList'), prevRows = new Map(), prevRowRects = new Map();
  for (const row of [...(rankList.children || [])]) {
    const key = row.dataset?.rankKey;
    if (!key) continue;
    prevRows.set(key, row);
    if (shouldAnimate && typeof row.getBoundingClientRect === 'function') prevRowRects.set(key, row.getBoundingClientRect());
    cancelMotion(row);
  }
  const nextRows = [];
  for (const m of ranks) {
    const rankKey = `${m.providerId || m.providerName}::${m.model || m.displayName}::${m.protocol}`;
    const row = prevRows.get(rankKey) || el('div','rank-row'), copy = el('div','rank-copy'), right = el('div','rank-right');
    row.dataset.rankKey = rankKey;
    copy.append(el('div','model-name',m.displayName),el('div','usage-sub',`${m.providerName} / ${protocolLabel(m.protocol)}`),el('div','usage-sub',`${formatTokens(m.totalTokens)} Token / ${m.requests} 次 / 缓存 ${pct(m.cacheHitRate)} / ${latency(m.avgTtftMs)} / ${speed(m.avgTokPerSec)} tok/s`));
    right.append(el('strong','',money(m.costUsd)),el('div','usage-sub','占比 ' + pct(m.tokenSharePct)));
    row.replaceChildren(copy, right); nextRows.push(row);
  }
  if (!ranks.length) rankList.replaceChildren(el('p','inline-note','当前范围没有完成的第三方请求。'));
  else {
    const nextSet = new Set(nextRows);
    for (const child of [...rankList.children]) if (!nextSet.has(child)) child.remove();
    nextRows.forEach((row, idx) => {
      const atIdx = rankList.children[idx];
      if (atIdx !== row) rankList.insertBefore(row, atIdx || null);
    });
    if (shouldAnimate) {
      let enterIdx = 0;
      for (const row of nextRows) {
        const prevR = prevRowRects.get(row.dataset.rankKey);
        if (prevR && typeof row.getBoundingClientRect === 'function') {
          const dy = prevR.top - row.getBoundingClientRect().top;
          if (Math.abs(dy) > 0.5) runMotion(row, [{transform: `translate3d(0, ${dy}px, 0)`}, {transform: 'translate3d(0, 0, 0)'}], {duration: 210});
        } else if (prevRowRects.size > 0 && enterIdx < 8) {
          runMotion(row, [{opacity: 0, transform: 'translate3d(0, 6px, 0)'}, {opacity: 1, transform: 'translate3d(0, 0, 0)'}], {duration: 180, delay: enterIdx++ * 18});
        }
      }
    }
  }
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
$('openUsageDetails').onclick = e => showDialogFrom($('usageDetailDialog'), $('openUsageDetails'), {keyboard: e?.detail === 0});
$('usageDetailClose').onclick = () => dismissDialog($('usageDetailDialog'));
$('usageDetailDialog').onclick = e => {if (e.target === $('usageDetailDialog')) dismissDialog($('usageDetailDialog'));};
$('usageDetailDialog').addEventListener('cancel', e => {e.preventDefault(); dismissDialog($('usageDetailDialog'));});
setInterval(() => {if(mainView === 'usage' && !usageLoading && !pending && !document.hidden && hostVisible) refreshUsage({animate: false}).catch(()=>{});}, 10000);

refresh().catch(e => message(e.message, true));
setInterval(() => {
  if (pending||document.hidden||!hostVisible) return;
  api('status')
    .then(d => {
      runtime = d;
      renderStatus();
    })
    .catch(() => {runtime={...runtime,native:{...runtime.native,attached:false,error:'本地服务连接中断，等待恢复'}};renderStatus();});
}, 6000);
for(const id of ['mainNavTabs','viewTabs','usageRangeTabs'])$(id)?.addEventListener('keydown',event=>{
  if(!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;
  const buttons=[...$(id).querySelectorAll('.tab')].filter(b=>!b.disabled);if(!buttons.length)return;
  const index=buttons.indexOf(event.target);if(index<0)return;event.preventDefault();
  const next=event.key==='Home'?0:event.key==='End'?buttons.length-1:(index+(event.key==='ArrowRight'?1:-1)+buttons.length)%buttons.length;
  buttons[next].focus();buttons[next].click();
});
