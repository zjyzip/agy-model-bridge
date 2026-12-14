import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const html = readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8');
const app = readFileSync(new URL('../ui/app.js', import.meta.url), 'utf8');
const sidebar = readFileSync(new URL('../lib/sidebar.mjs', import.meta.url), 'utf8');

test('matte instrument surfaces eliminate frosted backdrop-filter and enforce --mb-* monospace tokens', () => {
  assert.doesNotMatch(html, /backdrop-filter/);
  assert.doesNotMatch(sidebar, /backdrop-filter/);
  assert.match(html, /--mb-font-mono:/);
  assert.match(html, /--mb-ease-spring:\s*cubic-bezier\(\.32,\.72,0,1\)/);
  assert.match(html, /body\.has-modal-depth > main\{[\s\S]*?transform:scale\(\.982\)/);
  assert.match(html, /\.tab-pill\{[\s\S]*?will-change:transform/);
  assert.match(html, /\.model-card\.is-moving\{/);
  assert.match(html, /@media\(prefers-reduced-motion:reduce\)[\s\S]*body\.has-modal-depth > main\{transform:none!important\}/);
});

test('sliding tab capsule, reduced-motion guard, resize exemption, drawer push and modal morph work deterministically', () => {
  const motionSource = app.slice(
    app.indexOf('/* ---------------- Spatial Continuity Motion Engine ---------------- */'),
    app.indexOf('/* ---------------- Theme Sync'),
  );
  const animLog = [];
  let reduceMotion = false;
  let resizeHandler = null;

  const makeEl = (tag, rectFn) => {
    const classes = new Set();
    const children = [];
    const el = {
      tagName: tag.toUpperCase(),
      style: {},
      dataset: {},
      hidden: false,
      open: false,
      clientLeft: 1,
      isConnected: true,
      children,
      classList: {
        add: (...c) => c.forEach(x => classes.add(x)),
        remove: (...c) => c.forEach(x => classes.delete(x)),
        contains: c => classes.has(c),
      },
      setAttribute() {},
      prepend(child) { children.unshift(child); },
      getBoundingClientRect: rectFn,
      focus() { el.focused = true; },
      close() { el.open = false; },
      querySelector(sel) {
        if (sel === ':scope > .tab-pill') return children.find(c => c.className === 'tab-pill') || null;
        if (sel === '.tab.active') return children.find(c => c._active) || null;
        if (sel === ':scope > .adv-content') return el._advContent || null;
        if (sel === '.modal-body') return el._modalBody || null;
        if (sel === '.modal-foot') return el._modalFoot || null;
        return null;
      },
      animate(keyframes, options) {
        const record = {el, keyframes, options, cancelled: false, onfinish: null, oncancel: null};
        record.cancel = () => { record.cancelled = true; el._visualRect = null; record.oncancel?.(); };
        animLog.push(record);
        return record;
      },
    };
    return el;
  };

  let pillRect = {left: 13, top: 2, width: 68, height: 24};
  const tabA = makeEl('button', () => ({left: 13, top: 2, width: 68, height: 24}));
  const tabB = makeEl('button', () => ({left: 83, top: 2, width: 92, height: 24}));
  tabA._active = true;
  const tabsTrack = makeEl('div', () => ({left: 10, top: 0, width: 190, height: 30}));
  tabsTrack.children.push(tabA, tabB);

  let shelfTop = 120;
  const drawer = makeEl('details', () => ({left: 0, top: 60, width: 500, height: drawer.open ? 140 : 0}));
  drawer._advContent = makeEl('div', () => ({left: 0, top: 60, width: 500, height: 140}));
  const shelf = makeEl('section', () => ({left: 0, top: shelfTop, width: 500, height: 300}));

  const originCard = makeEl('div', () => ({left: 20, top: 180, width: 220, height: 76}));
  originCard.dataset.modelKey = 'p1::p1/claude-opus-4-8';
  const modalRest = {left: 140, top: 80, width: 520, height: 480};
  const modelDialog = makeEl('dialog', () => modelDialog._visualRect || modalRest);
  modelDialog._modalBody = makeEl('div', () => ({}));
  modelDialog._modalFoot = makeEl('div', () => ({}));

  const domById = {mainNavTabs: tabsTrack, viewTabs: null, usageRangeTabs: null, modelDialog};
  const bodyClasses = new Set();
  const sandbox = {
    $: id => domById[id] || null,
    window: {
      matchMedia: () => ({matches: reduceMotion}),
      addEventListener: (ev, fn) => { if (ev === 'resize') resizeHandler = fn; },
    },
    getComputedStyle: el => ({clipPath: el._clip || 'none', opacity: el._opacity || '1'}),
    document: {
      body: {classList: {add: c => bodyClasses.add(c), remove: c => bodyClasses.delete(c)}},
      createElement: tag => makeEl(tag, () => pillRect),
      querySelectorAll: () => [originCard],
    },
  };

  const api = runInNewContext(
    `${motionSource}; ({syncTabPill, toggleDrawer, isDrawerLogicallyOpen, closeModelDialog, gridMoveFrames, rectTransform, runMotion, cancelMotion, setOrigin: k => { dialogOriginKey = k; }, isClosing: () => dialogClosing})`,
    sandbox,
  );

  // 1. Initial pill placement does not animate; switching tab animates via pure transform.
  api.syncTabPill(tabsTrack, {animate: false});
  assert.equal(tabsTrack.classList.contains('has-pill'), true);
  assert.equal(animLog.length, 0);

  tabA._active = false;
  tabB._active = true;
  api.syncTabPill(tabsTrack, {animate: true, keyboard: false});
  assert.equal(animLog.length, 1);
  assert.equal(animLog[0].options.duration, 210);
  assert.match(animLog[0].keyframes[0].transform, /translate3d\(2px, 0, 0\) scaleX\(/);
  assert.equal(animLog[0].keyframes[1].transform, 'translate3d(72px, 0, 0) scaleX(1)');

  // Mid-flight interruption cancels previous animation cleanly; keyboard trigger shortens duration to 145ms.
  pillRect = {left: 48, top: 2, width: 80, height: 24};
  const firstTabAnim = animLog[0];
  tabB._active = false;
  tabA._active = true;
  api.syncTabPill(tabsTrack, {animate: true, keyboard: true});
  assert.equal(firstTabAnim.cancelled, true);
  assert.equal(animLog.at(-1).options.duration, 145);

  // Static exemption: window resize updates pill geometry with zero animation.
  const countBeforeResize = animLog.length;
  resizeHandler();
  assert.equal(animLog.length, countBeforeResize);

  // 2. Drawer open/close FLIP-pushes sibling cards without animating height.
  animLog.length = 0;
  Object.defineProperty(drawer, 'open', {
    get() { return this._open || false; },
    set(v) { this._open = v; shelfTop = v ? 260 : 120; },
  });
  api.toggleDrawer(drawer, true, {pushEls: [shelf], animate: true});
  assert.equal(drawer.open, true);
  assert.equal(animLog.length, 3); // shelf translation, surface clip and body reveal
  assert.equal(animLog[0].el, shelf);
  assert.equal(animLog[0].keyframes[0].transform, 'translate3d(0, -140px, 0)');
  assert.equal(animLog[1].keyframes[0].clipPath, 'inset(0px 0px 140px 0px round 13px)');
  api.toggleDrawer(drawer, false, {pushEls:[shelf], animate:true});
  assert.equal(drawer.open,true,'closing retains expanded layout until clipping finishes');
  assert.equal(api.isDrawerLogicallyOpen(drawer),false);
  const abortedClose=animLog.at(-1);
  drawer._clip='inset(0px 0px 70px 0px round 13px)';
  api.toggleDrawer(drawer,true,{pushEls:[shelf],animate:true});
  assert.equal(abortedClose.cancelled,true);
  assert.equal(api.isDrawerLogicallyOpen(drawer),true);
  assert.equal(animLog.at(-2).keyframes[0].clipPath,drawer._clip,'reverse from live clipping, not fully collapsed geometry');
  api.toggleDrawer(drawer,false,{pushEls:[shelf],animate:true});
  animLog.at(-1).onfinish();
  assert.equal(drawer.open,false);
  assert.equal(api.isDrawerLogicallyOpen(drawer),false);

  // 3. Reduced motion disables spatial translation on tab pills and drawers, and uses pure fade on modal close.
  reduceMotion = true;
  animLog.length = 0;
  api.toggleDrawer(drawer, true, {pushEls: [shelf], animate: true});
  assert.equal(drawer.open, true);
  assert.equal(animLog.length, 0);

  // 4. Reverse modal collapse removes depth class, animates back to origin card, and restores focus on finish.
  reduceMotion = false;
  modelDialog.open = true;
  bodyClasses.add('has-modal-depth');
  api.setOrigin('p1::p1/claude-opus-4-8');
  api.closeModelDialog();
  assert.equal(bodyClasses.has('has-modal-depth'), false);
  assert.equal(api.isClosing(), true);
  const closeAnim = animLog.at(-1);
  assert.equal(closeAnim.el, modelDialog);
  assert.equal(closeAnim.options.duration, 145);
  assert.equal('borderRadius' in closeAnim.keyframes[0], false, 'modal WAAPI must stay purely on GPU compositor');
  assert.match(closeAnim.keyframes[1].transform, /translate3d\(/);
  closeAnim.onfinish();
  assert.equal(modelDialog.open, false);
  assert.equal(originCard.focused, true);

  // Closing midway reverses from the visual rect, never snapping to the resting size.
  modelDialog.open=true;
  api.runMotion(modelDialog,[{transform:'scale(0.5)'},{transform:'scale(1)'}]);
  const midway={left:60,top:160,width:260,height:120};
  modelDialog._visualRect=midway;modelDialog._opacity='.8';
  api.closeModelDialog();
  const reverse=animLog.at(-1);
  assert.equal(reverse.keyframes[0].transform,api.rectTransform(modalRest,midway));
  assert.equal(reverse.keyframes[0].opacity,.8);
  assert.ok(reverse.options.duration<=120,'early abort duration is proportional to opening progress');
  reverse.onfinish();assert.equal(modelDialog.open,false);

  let cleaned=0;
  const moving=makeEl('div',()=>({}));
  api.runMotion(moving,[{opacity:0},{opacity:1}],{onSettled:()=>cleaned++});
  const cancelled=animLog.at(-1);
  api.cancelMotion(moving);cancelled.oncancel?.();
  assert.equal(cleaned,1,'cleanup is synchronous and once-only on cancellation');
  const down=api.gridMoveFrames(350,-120),up=api.gridMoveFrames(-350,120);
  assert.equal(down.length,4);assert.equal(up.length,4);
  assert.equal(down[1].transform,'translate3d(376px, -120px, 0)');
  assert.equal(down[2].transform,'translate3d(-26px, 0, 0)');
  assert.equal(up[1].transform,'translate3d(-376px, 120px, 0)');
  assert.equal(up[2].transform,'translate3d(26px, 0, 0)');
  assert.equal(down[1].opacity,0);assert.equal(down[2].opacity,0);
  assert.equal(api.gridMoveFrames(100,0).length,2);
  assert.equal(api.gridMoveFrames(0,120).length,2);
});

// Layout-aware DOM double: geometry follows real node order and compositor transforms.
function motionHarness() {
  const animations = [], nodes = new Map(), windowEvents = new Map();
  let reduce = false;
  const toData = name => name.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  const doc = {activeElement: null, asyncClose: true};
  class Node {
    constructor(tag = 'div') {
      this.tagName = tag.toUpperCase(); this.children = []; this.style = {}; this.dataset = {};
      this.listeners = new Map(); this.attrs = {}; this.className = ''; this.open = false;
      this.hidden = false; this.disabled = false; this.isConnected = true; this.returnValue = '';
      this.classList = {
        contains: c => this.className.split(/\s+/).includes(c),
        add: (...cs) => { this.className = [...new Set([...this.className.split(/\s+/).filter(Boolean), ...cs])].join(' '); },
        remove: (...cs) => { this.className = this.className.split(/\s+/).filter(c => !cs.includes(c)).join(' '); },
        toggle: (c, force) => { const on = force ?? !this.classList.contains(c); this.classList[on ? 'add' : 'remove'](c); return on; },
      };
    }
    get firstElementChild() { return this.children[0] || null; }
    get lastElementChild() { return this.children.at(-1) || null; }
    append(...children) { for (const child of children) { child.remove(); child.parentElement = this; this.children.push(child); } }
    prepend(child) { child.remove(); child.parentElement = this; this.children.unshift(child); }
    remove() { const p = this.parentElement; if (p) p.children.splice(p.children.indexOf(this), 1); this.parentElement = null; }
    replaceChildren(...children) { for (const child of [...this.children]) child.remove(); this.append(...children); }
    insertBefore(child, before) { child.remove(); child.parentElement = this; const i = this.children.indexOf(before); this.children.splice(i < 0 ? this.children.length : i, 0, child); }
    setAttribute(name, value) { this.attrs[name] = String(value); if (name.startsWith('data-')) this.dataset[toData(name.slice(5))] = String(value); }
    matches(sel) {
      if (sel.startsWith('[')) {
        const [, name, value] = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(sel) || [];
        const actual = name?.startsWith('data-') ? this.dataset[toData(name.slice(5))] : this.attrs[name];
        return actual !== undefined && (value === undefined || actual === value);
      }
      if (sel.startsWith('.')) return sel.slice(1).split('.').every(c => this.classList.contains(c));
      return this.tagName.toLowerCase() === sel;
    }
    querySelectorAll(sel) {
      if (sel.startsWith(':scope > ')) return this.children.filter(c => c.matches(sel.slice(9)));
      return this.children.flatMap(c => [...(c.matches(sel) ? [c] : []), ...c.querySelectorAll(sel)]);
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    closest(sel) { return this.matches(sel) ? this : this.parentElement?.closest(sel) || null; }
    addEventListener(type, fn, opts) { const list = this.listeners.get(type) || []; list.push({fn, once: opts?.once}); this.listeners.set(type, list); }
    removeEventListener(type, fn) { this.listeners.set(type, (this.listeners.get(type) || []).filter(e => e.fn !== fn)); }
    emit(type, event = {}) { for (const e of [...(this.listeners.get(type) || [])]) { if (e.once) this.removeEventListener(type, e.fn); e.fn({target: this, ...event}); } }
    focus() { doc.activeElement = this; }
    showModal() { this.open = true; this.showCount = (this.showCount || 0) + 1; }
    close(value = '') { this.open = false; this.returnValue = value; this.closeCount = (this.closeCount || 0) + 1; if (doc.asyncClose) queueMicrotask(() => this.emit('close')); else this.emit('close'); }
    click(event = {}) { return this.onclick?.({target: this, preventDefault() {}, stopPropagation() {}, detail: 1, ...event}); }
    setPointerCapture() {}
    releasePointerCapture() {}
    animate(keyframes, options) {
      const anim = {el: this, keyframes, options, cancel: () => { anim.cancelled = true; this._visualRect = null; anim.oncancel?.(); }, finish: () => { anim.onfinish?.(); }};
      animations.push(anim); return anim;
    }
    getBoundingClientRect() {
      if (this._visualRect) return {...this._visualRect};
      if (this._rect) return typeof this._rect === 'function' ? this._rect() : {...this._rect};
      const parent = this.parentElement, r = parent?.getBoundingClientRect() || {left: 0, top: 0, width: 300, height: 100};
      const idx = parent?.children.indexOf(this) || 0;
      if (this.dataset.modelBridgeOverlay !== undefined) {
        const width = this.style.width?.includes('960') ? 960 : 740, height = this.style.height?.includes('740px') ? 740 : 620;
        const match = /translate3d\(([-\d.]+)px,([-\d.]+)px/.exec(this.style.transform || '');
        return {left: (1280 - width) / 2 + Number(match?.[1] || 0), top: (900 - height) / 2 + Number(match?.[2] || 0), width, height};
      }
      if (this.classList.contains('bar-col')) return {left: r.left + idx * r.width / parent.children.length, top: r.top, width: r.width / parent.children.length, height: 100};
      if (this.classList.contains('bar')) {
        const scale = Number(/scaleY\(([^)]+)/.exec(this.style.transform || '')?.[1] || 1);
        return {...r, top: r.top + r.height * (1 - scale), height: r.height * scale};
      }
      if (this.classList.contains('meter-fill')) return {...r, width: r.width * Number(/scaleX\(([^)]+)/.exec(this.style.transform || '')?.[1] || 0)};
      if (this.classList.contains('share-seg')) {
        const width = r.width * parseFloat(this.style.width || '0') / 100;
        const left = r.left + parent.children.slice(0, idx).reduce((s, n) => s + r.width * parseFloat(n.style.width || '0') / 100, 0);
        return {...r, left, width};
      }
      if (this.classList.contains('rank-row')) return {...r, top: r.top + idx * 76, height: 76};
      return {...r};
    }
  }
  doc.body = new Node('body'); doc.documentElement = new Node('html'); doc.documentElement.dataset.theme = 'dark';
  doc.createElement = tag => new Node(tag);
  doc.getElementById = id => { if (!nodes.has(id)) nodes.set(id, new Node()); return nodes.get(id); };
  doc.querySelector = sel => doc.body.querySelector(sel);
  doc.querySelectorAll = sel => doc.body.querySelectorAll(sel);
  const win = {innerWidth: 1280, innerHeight: 900, matchMedia: () => ({matches: reduce}), addEventListener: (k, fn) => windowEvents.set(k, fn), removeEventListener: k => windowEvents.delete(k)};
  const sandbox = {$: doc.getElementById, document: doc, window: win, queueMicrotask, URL,
    getComputedStyle: n => ({opacity: n?._opacity ?? n?.style.opacity ?? '1', clipPath: n?._clip || 'none', backgroundColor: '#09090b'}),
    MutationObserver: class {observe() {} disconnect() {}}, setTimeout, clearTimeout};
  return {animations, doc, win, nodes, Node, sandbox, windowEvents, reduce: value => { reduce = value; }};
}

function engineSource() {
  return app.slice(app.indexOf('/* ---------------- Spatial Continuity Motion Engine'), app.indexOf('/* ---------------- Theme Sync'));
}

test('anchored dialogs preserve stacked depth, focus and async confirmation sessions across reversals', async () => {
  const h = motionHarness(), {doc, Node, sandbox, animations} = h;
  const node = doc.getElementById;
  const dialog = node('confirmDialog');
  dialog._rect = {left: 200, top: 100, width: 690, height: 520};
  for (const cls of ['modal-head', 'modal-body', 'modal-foot']) { const n = new Node(); n.className = cls; dialog.append(n); }
  const anchor = new Node('button'); anchor._rect = {left: 40, top: 680, width: 64, height: 24};
  sandbox.pending = false;
  const confirmSource = app.slice(app.indexOf('function askConfirm('), app.indexOf('function visibleSelectableModels('));
  const api = runInNewContext(engineSource() + confirmSource + ';({openAnchoredDialog, closeAnchoredDialog, closeModelDialog, askConfirm, rectTransform, isDialogClosing})', sandbox);
  const lastDialogAnim = () => animations.filter(a => a.el === dialog).at(-1);
  api.openAnchoredDialog(dialog, anchor);
  assert.equal(lastDialogAnim().options.duration, 165);
  assert.equal('borderRadius' in lastDialogAnim().keyframes[0], false, 'anchored dialog WAAPI must not animate non-composited borderRadius');
  assert.equal('borderRadius' in lastDialogAnim().keyframes[1], false);
  const scale = /scale\(([^,]+), ([^)]+)/.exec(lastDialogAnim().keyframes[0].transform);
  assert.equal(Number(scale[1]), 0.95);
  assert.equal(Number(scale[2]), 0.95);
  api.closeAnchoredDialog(dialog, '', {immediate: true});
  assert.equal(doc.activeElement, anchor);
  await Promise.resolve();
  api.openAnchoredDialog(dialog, anchor, {keyboard: true});
  assert.equal(lastDialogAnim().options.duration, 130);
  node('modelDialog').open = true;
  api.closeAnchoredDialog(dialog);
  assert.equal(doc.body.classList.contains('has-modal-depth'), true);
  lastDialogAnim().finish(); await Promise.resolve();
  api.closeModelDialog({immediate: true});
  assert.equal(doc.body.classList.contains('has-modal-depth'), false);

  api.openAnchoredDialog(dialog, anchor);
  const midway = {left: 100, top: 500, width: 160, height: 90};
  dialog._visualRect = midway; dialog._opacity = '.73';
  api.closeAnchoredDialog(dialog);
  const reverse = lastDialogAnim();
  assert.equal(reverse.keyframes[0].transform, api.rectTransform(dialog._rect, midway));
  assert.equal(reverse.keyframes[0].opacity, .73);
  assert.ok(reverse.options.duration < 100);
  const focusTarget = new Node('input');
  api.closeAnchoredDialog(dialog, '', {immediate: true, restoreFocus: false, focusTarget});
  assert.equal(doc.activeElement, focusTarget);
  await Promise.resolve();

  const first = api.askConfirm({title: 'First', body: 'Cancel only', anchorEl: anchor});
  api.closeAnchoredDialog(dialog, 'cancel');
  dialog._visualRect = midway;
  const showsBefore = dialog.showCount, closesBefore = dialog.closeCount;
  const second = api.askConfirm({title: 'Second', body: 'Independent approval', anchorEl: anchor});
  assert.equal(await first, false);
  assert.equal(dialog.showCount, showsBefore, 'mid-close reversal must not call showModal again');
  assert.equal(dialog.closeCount, closesBefore, 'mid-close reversal must not queue native close');
  assert.equal(api.isDialogClosing(dialog), false);
  assert.equal(lastDialogAnim().keyframes[0].transform, api.rectTransform(dialog._rect, midway));
  let secondResult = 'pending'; second.then(v => { secondResult = v; });
  queueMicrotask(() => dialog.emit('close')); await Promise.resolve(); await Promise.resolve();
  assert.equal(secondResult, 'pending', 'stale queued close while open cannot resolve a new question');
  assert.equal(await api.askConfirm({title: 'Duplicate', body: ''}), false);
  api.closeAnchoredDialog(dialog, 'accept', {restoreFocus: false});
  lastDialogAnim().finish();
  assert.equal(await second, true, 'only the current accept settles the active session');
  h.reduce(true); animations.length = 0;
  api.openAnchoredDialog(dialog, anchor);
  assert.deepEqual(Object.keys(lastDialogAnim().keyframes[0]), ['opacity']);
  api.closeAnchoredDialog(dialog); lastDialogAnim().finish(); await Promise.resolve();
  assert.equal(dialog.open, false);
});

test('usage charts reuse nodes and morph only compositor transforms with static and reduced-motion controls', () => {
  const h = motionHarness(), {doc, Node, sandbox, animations} = h, node = doc.getElementById;
  assert.doesNotMatch(html.match(/\.meter-fill\{[^}]+\}/)[0], /transition:\s*width/);
  assert.match(html, /\.meter-fill\{[^}]*transform:scaleX\(0\)/);
  const cacheTrack = new Node(); cacheTrack._rect = {left: 0, top: 0, width: 300, height: 7};
  cacheTrack.append(node('usageCacheBar')); node('usageCacheBar').className = 'meter-fill';
  node('usageBars')._rect = {left: 0, top: 0, width: 700, height: 100};
  node('usageShareBar')._rect = {left: 0, top: 0, width: 300, height: 7};
  node('usageModelList')._rect = {left: 0, top: 500, width: 700, height: 200};
  sandbox.syncControlStates = () => {}; sandbox.renderUsageDetails = () => {};
  sandbox.protocolLabel = p => p; sandbox.Date = Date;
  const format = app.slice(app.indexOf('function formatTokens('), app.indexOf('function clientSuggestDefaults('));
  const usage = app.slice(app.indexOf('const pct ='), app.indexOf('function renderUsageDetails('));
  const api = runInNewContext(engineSource() + format + usage + ';({renderUsage})', sandbox);
  const sample = (count, swap = false) => {
    const models = ['a', 'b'].map((name, i) => ({providerId: 'p', providerName: 'Synthetic', model: name, displayName: name, protocol: 'chat-completions', totalTokens: i ? 300 : 700, requests: 3, cacheHitRate: 50, avgTtftMs: 200, avgTokPerSec: 35, hasPricing: true, costUsd: i ? 3 : 7, tokenSharePct: i ? 30 : 70}));
    if (swap) { models.reverse(); models[0].costUsd = 8; models[1].costUsd = 2; }
    return {range: count === 24 ? 'today' : '7d', series: Array.from({length: count}, (_, i) => ({label: String(i), totalTokens: (swap ? count - i : i + 1) * 10, requests: i, costUsd: .1})),
      totals: {totalTokens: 1000, inputTokens: 700, cachedTokens: 400, outputTokens: 300, usageRequests: 6, requests: 6, cacheHitRate: swap ? 20 : 60, totalCostUsd: 10, pricedRequests: 6}, models, recent: []};
  };
  api.renderUsage(sample(24));
  assert.equal(animations.length, 0);
  const col0 = node('usageBars').children[0], seg0 = node('usageShareBar').children[0], rankA = node('usageModelList').children[0];
  const oldScales = node('usageBars').children.map(c => Number(c.dataset.scale));
  api.renderUsage(sample(7, true), {animate: true});
  assert.equal(node('usageBars').children.length, 7);
  assert.equal(node('usageBars').children[0], col0);
  assert.equal(node('usageShareBar').children[0], seg0);
  assert.equal(node('usageModelList').children[1], rankA);
  const bar0Anim = animations.find(a => a.el === col0.firstElementChild);
  assert.ok(Math.abs(Number(/scaleY\(([^)]+)/.exec(bar0Anim.keyframes[0].transform)[1]) - oldScales[0]) < 1e-10);
  const col3 = node('usageBars').children[3];
  const bar3Anim = animations.find(a => a.el === col3.firstElementChild);
  assert.ok(Math.abs(Number(/scaleY\(([^)]+)/.exec(bar3Anim.keyframes[0].transform)[1]) - oldScales[Math.floor(3 * 24 / 7)]) < 1e-10);
  assert.ok(animations.some(a => a.el === node('usageCacheBar') && a.keyframes[1].transform === 'scaleX(0.2)'));
  assert.ok(animations.some(a => a.el === seg0 && a.keyframes[0].transform.includes('scaleX(')));
  assert.ok(animations.some(a => a.el === rankA && a.keyframes[0].transform === 'translate3d(0, -76px, 0)'));
  assert.ok(animations.every(a => a.keyframes.every(k => !('height' in k) && !('width' in k))));
  animations.length = 0; api.renderUsage(sample(7), {animate: true});
  assert.equal(node('usageBars').children[0], col0);
  assert.equal(node('usageModelList').children[0], rankA);
  animations.length = 0; api.renderUsage(sample(30), {animate: false}); assert.equal(animations.length, 0);
  h.reduce(true); api.renderUsage(sample(7, true), {animate: true}); assert.equal(animations.length, 0);
  const empty = sample(0); empty.models = []; empty.totals.totalCostUsd = null; empty.totals.totalTokens = 0;
  api.renderUsage(empty, {animate: true});
  assert.equal(node('usageBars').children.length, 0); assert.equal(node('usageShareBar').children.length, 0);
  assert.equal(node('usageModelList').firstElementChild.textContent, '当前范围没有完成的第三方请求。');
});

test('host floating shell uses anchored reversible transforms, composes drag offsets and honors reduced motion', async () => {
  const {sidebarScript} = await import('../lib/sidebar.mjs');
  const source = sidebarScript('http://127.0.0.1:50000/?token=abc');
  assert.doesNotMatch(source, /transition:(?:width|height)/);
  assert.match(source, /version:6/); assert.match(source, /motion:2/);
  const h = motionHarness(), {doc, Node, sandbox, animations} = h;
  const nav = new Node(); nav.dataset.testid = 'sidebar-navigation-items'; doc.body.append(nav);
  runInNewContext(source, sandbox);
  const trigger = nav.querySelector('[data-model-bridge-manage-nav]');
  assert.ok(trigger);
  trigger._rect = {left: 16, top: 200, width: 180, height: 30};
  trigger.click();
  const backdrop = doc.querySelector('[data-model-bridge-backdrop]');
  const shell = doc.querySelector('[data-model-bridge-overlay]');
  const state = sandbox.window.__agyModelBridgeSidebar;
  const hostMessages = [];
  shell.querySelector('iframe').contentWindow = {postMessage: message => hostMessages.push(message)};
  state.msgHandler({data: {type: 'bridge-modal-state', open: true},source:shell.querySelector('iframe').contentWindow,origin:'http://127.0.0.1:50000'});
  const activeAnim = state.shellAnim;
  state.keyHandler({key: 'Escape'});
  assert.equal(backdrop.dataset.open, 'true', 'parent Escape cannot close outer shell while an inner dialog is open');
  assert.equal(state.shellAnim, activeAnim);
  assert.equal(hostMessages.at(-1).type, 'bridge-host-escape');
  state.msgHandler({data: {type: 'bridge-modal-state', open: false},source:shell.querySelector('iframe').contentWindow,origin:'http://127.0.0.1:50000'});
  const header = shell.querySelector('header'), sizeBtn = shell.querySelector('[data-bridge-size]');
  assert.equal(backdrop.dataset.open, 'true');
  const openAnim = state.shellAnim;
  assert.equal(openAnim.options.duration, 175);
  assert.equal('borderRadius' in openAnim.keyframes[0], false, 'host floating shell must not animate non-composited borderRadius');
  assert.match(openAnim.keyframes[0].transform, /scale\(0\.955,0\.955\)/);
  assert.equal(openAnim.keyframes[1].transform, 'translate3d(0px,0px,0) scale(1,1)');
  header.emit('pointerdown', {button: 0, clientX: 600, clientY: 200, pointerId: 1});
  assert.equal(openAnim.cancelled, true);
  header.emit('pointermove', {clientX: 680, clientY: 160, pointerId: 1});
  header.emit('pointerup', {pointerId: 1});
  assert.equal(state.offsetX, 80); assert.equal(state.offsetY, -40);
  assert.equal(shell.style.transform, 'translate3d(80px,-40px,0)');
  sizeBtn.click();
  assert.equal(state.expanded, true);
  assert.equal(shell.style.width, 'min(960px, calc(100vw - 40px))');
  assert.equal(state.shellAnim.options.duration, 155);
  assert.match(state.shellAnim.keyframes[0].transform, /^translate3d\(80px,-40px,0\) scale\(0\.955,0\.955\)$/);
  assert.equal(state.shellAnim.keyframes[1].transform, 'translate3d(0px,0px,0) scale(1,1)');
  state.shellAnim.finish();
  assert.equal(state.shellAnim, null, 'completed size animation releases its state');
  const controlGroup = sizeBtn.parentElement;
  let stopped = 0;
  controlGroup.emit('pointerdown', {stopPropagation() { stopped++; }});
  controlGroup.emit('dblclick', {stopPropagation() { stopped++; }});
  assert.equal(stopped, 2, 'control padding cannot start a header drag or double toggle');
  sizeBtn.click(); assert.equal(state.expanded, false);

  shell._visualRect = {left: 150, top: 250, width: 260, height: 110}; shell._opacity = '.82';
  state.keyHandler({key: 'Escape'});
  const closingAnim = state.shellAnim;
  assert.equal(backdrop.dataset.open, 'false'); assert.equal(state.closing, true);
  assert.ok(closingAnim.options.duration < 100);
  assert.equal(closingAnim.keyframes[0].opacity, .82);
  shell._visualRect = {left: 100, top: 220, width: 220, height: 65};
  trigger.click();
  assert.equal(state.closing, false); assert.equal(closingAnim.cancelled, true);
  assert.equal(backdrop.dataset.open, 'true');
  assert.ok(state.shellAnim.keyframes[0].transform.includes(`scale(${220 / 740},${65 / 620})`));
  closingAnim.finish(); assert.equal(backdrop.style.visibility, 'visible', 'stale collapse completion must not hide reopened shell');
  state.keyHandler({key: 'Escape'}); state.shellAnim.finish();
  assert.equal(backdrop.style.visibility, 'hidden'); assert.equal(doc.activeElement, trigger);
  h.reduce(true); animations.length = 0;
  trigger.click(); assert.equal(state.shellAnim, null);
  assert.equal(state.backdropAnim.options.duration, 120);
  assert.ok(state.backdropAnim.keyframes.every(k => !('transform' in k)));
  animations.length = 0; sizeBtn.click(); assert.equal(animations.length, 0);
  state.keyHandler({key: 'Escape'}); state.backdropAnim.finish();
  assert.equal(backdrop.style.visibility, 'hidden'); assert.equal(doc.activeElement, trigger);
  state.dispose();
  assert.equal(doc.querySelector('[data-model-bridge-overlay]'), null);
});

test('theme swaps commit atomic colors and inner Escape closes one modal layer before the host', async () => {
  assert.match(html, /html\.is-theme-switching \*,html\.is-theme-switching \*::before,html\.is-theme-switching \*::after\{transition:none!important\}/);
  assert.match(html.match(/\.btn\{[^}]+\}/)[0], /color 160ms/);
  const h = motionHarness(), {doc, sandbox, animations} = h;
  const posted = [];
  sandbox.window.parent = {postMessage: value => posted.push(value)};
  doc.documentElement.dataset.embed = '1';
  doc.getElementById('modelDialog')._rect = {left: 200, top: 80, width: 520, height: 660};
  doc.getElementById('confirmDialog')._rect = {left: 250, top: 250, width: 390, height: 150};
  sandbox.usageData = null;
  doc.getElementById('themeIconMoon').toggleAttribute = () => {};
  doc.getElementById('themeIconSun').toggleAttribute = () => {};
  let flushes = 0;
  Object.defineProperty(doc.documentElement, 'offsetHeight', {get() {
    assert.equal(doc.documentElement.classList.contains('is-theme-switching'), true);
    assert.equal(doc.documentElement.dataset.theme, 'light'); flushes++; return 900;
  }});
  const themeFn = app.slice(app.indexOf('function applyTheme('), app.indexOf('function initTheme('));
  const escapeHandler = app.slice(app.indexOf('/* Close floating window'), app.indexOf('/* ---------------- Formatting'));
  const api = runInNewContext(engineSource() + themeFn + escapeHandler + ';({applyTheme, closeTopModalOnEscape, openAnchoredDialog})', sandbox);
  api.applyTheme('light');
  assert.equal(flushes, 1);
  assert.equal(doc.documentElement.classList.contains('is-theme-switching'), false);
  const model = doc.getElementById('modelDialog'), confirm = doc.getElementById('confirmDialog');
  model.open = true;
  api.openAnchoredDialog(confirm);
  assert.equal(posted.at(-1).type, 'bridge-modal-state');
  assert.equal(posted.at(-1).open, true);
  let prevented = 0;
  const keydown = h.windowEvents.get('keydown');
  keydown({key: 'Escape', preventDefault() { prevented++; }, target: {closest: () => null}});
  assert.equal(prevented, 1);
  assert.equal(model.open, true);
  animations.filter(a => a.el === confirm).at(-1).finish(); await Promise.resolve();
  assert.equal(confirm.open, false); assert.equal(model.open, true);
  assert.equal(posted.at(-1).open, true);
  keydown({key: 'Escape', preventDefault() { prevented++; }, target: {closest: () => null}});
  animations.filter(a => a.el === model).at(-1).finish(); await Promise.resolve();
  assert.equal(model.open, false); assert.equal(posted.at(-1).open, false);
  keydown({key: 'Escape', target: {closest: () => null}});
  assert.equal(posted.at(-1).type, 'bridge-request-close');
  assert.equal(prevented, 2);
});

test('modals isolate top-layer compositor scroll/clip nodes and reset stale scrollTop on open', () => {
  const modalBlock = html.match(/\.modal\{[^}]+\}/)?.[0] || '';
  const bodyBlock = html.match(/\.modal-body\{[^}]+\}/)?.[0] || '';
  assert.match(modalBlock, /overflow:clip/);
  assert.match(modalBlock, /contain:layout paint/);
  assert.match(modalBlock, /transform:translate3d\(0,0,0\)/);
  assert.match(modalBlock, /overscroll-behavior:contain/);
  assert.match(bodyBlock, /overscroll-behavior:contain/);
  assert.match(bodyBlock, /contain:layout paint/);
  assert.match(html, /html:has\(body\.has-modal-depth\),body\.has-modal-depth\{\s*overflow:hidden;\s*\}/);

  const h = motionHarness(), {doc, Node, sandbox} = h;
  const dialog = doc.getElementById('confirmDialog');
  const body = new Node();
  body.className = 'modal-body';
  body.scrollTop = 420;
  dialog.scrollTop = 180;
  dialog.append(body);
  const api = runInNewContext(engineSource() + ';({openAnchoredDialog})', sandbox);
  api.openAnchoredDialog(dialog);
  assert.equal(dialog.scrollTop, 0);
  assert.equal(body.scrollTop, 0);
});
