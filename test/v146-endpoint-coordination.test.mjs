import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createServer} from 'node:http';
import {runInNewContext} from 'node:vm';
import {testTransport} from './helpers/transport.mjs';

const tempRoot = mkdtempSync(join(tmpdir(), 'agy-v146-coord-'));
process.env.AGY_MODEL_BRIDGE_TEST_ROOT = tempRoot;

const {installNativeRequestHooks, HOOK_VERSION} = await import('../lib/native-request-hooks.mjs');
const {startNativeProxy} = await import('../lib/native-proxy.mjs');

const official = 'https://official.invalid';
const local = 'http://127.0.0.1:1/synthetic';
const A = 'cascade-active-aaa';
const B = 'cascade-second-bbb';

const gate = () => {
  let resolve;
  const wait = new Promise(r => { resolve = r; });
  return {wait, resolve};
};
const tick = () => new Promise(r => setImmediate(r));

const managerSrc = readFileSync(new URL('../sidecars/manager/main.mjs', import.meta.url), 'utf8');
function sliceManager(startMarker, endMarker) {
  const i = managerSrc.indexOf(startMarker);
  const j = managerSrc.indexOf(endMarker, i);
  assert.ok(i >= 0 && j > i, `Missing manager slice markers: ${startMarker} .. ${endMarker}`);
  return managerSrc.slice(i, j);
}
const schedulerCode = sliceManager('let reassertTimer =', 'const proxy = await startNativeProxy(');
const detachCode = sliceManager('async function detach()', 'async function syncAfterConfigMutation(');

function createManagedScheduler(proxy, reassertNativeEndpoints) {
  let timer = null;
  const runtime = {
    busy: false,
    nativeState: {attached: true, parkedOfficial: false},
    sharedEndpoint: proxy.url,
    preferences: () => ({enabled: true}),
    proxy,
    reassertNativeEndpoints,
    clearTimeout: () => { timer = null; },
    setTimeout: (fn, ms) => { timer = {fn, ms}; return timer; },
  };
  const exported = runInNewContext(`${schedulerCode}\n${detachCode}\n({scheduleEndpointReassert, cancelEndpointReassert, resumeEndpointChecks, detach})`, runtime);
  return {
    runtime,
    schedule: exported.scheduleEndpointReassert,
    cancel: exported.cancelEndpointReassert,
    resume: exported.resumeEndpointChecks,
    detach: exported.detach,
    hasTimer: () => Boolean(timer),
    run: async () => {
      const t = timer;
      assert.ok(t, 'Expected scheduled timer');
      timer = null;
      await t.fn();
    },
  };
}

function makeFixture({
  url = local,
  parked = false,
  redux = {},
  overrides = {},
  onSet = null,
  onRead = null,
  proxy, onPin, onDispatch, onTransport,
  onPark = () => false,
  setTimeoutImpl = undefined,
  clearTimeoutImpl = undefined,
} = {}) {
  const s = {actual: parked ? official : url, sets: [], sends: [], pins: [], reads: 0, failRead: false, failSetOfficial: false};
  const transport = testTransport(url, official, {proxy, initial:s.actual});
  const recordSend = async () => {
    s.sends.push(s.actual === official ? 'official' : 'local');
    if (onDispatch) await onDispatch(s.actual);
  };
  const client = {
    setCloudCodeURL: async ({url: next}) => {
      if (next === official && s.failSetOfficial) throw new Error('setter rejected');
      if (onSet) await onSet(next);
      s.actual = next;
      s.sets.push(next === official ? 'official' : 'local');
    },
    getCascadeModelConfigData: async () => {
      s.reads++;
      if (s.failRead) throw new Error('offline catalogue unavailable');
      if (onRead) await onRead(s);
      return {clientModelConfigs: s.catalogue ?? entries};
    },
    sendUserCascadeMessage: recordSend,
    sendAgentMessage: recordSend,
    handleCascadeUserInteraction: recordSend,
    startCascade: recordSend,
    revertToCascadeStep: recordSend,
    startBattleMode: recordSend,
    getAuthStatus: async () => ({ok: true}),
    ...overrides,
  };
  const host = {
    ...(setTimeoutImpl ? {setTimeout: setTimeoutImpl} : {}),
    ...(clearTimeoutImpl ? {clearTimeout: clearTimeoutImpl} : {}),
    fetch: async (path, init) => {
      if (path.includes('/native-transport-')) {
        await onTransport?.(path, transport.ctx);
        return transport(path, init);
      }
      if (path.endsWith('/native-can-park')) return Response.json({canPark: onPark()});
      if (path.endsWith('/native-pin')) {
        const p = JSON.parse(init.body);
        s.pins.push(p.modelEnum);
        await onPin?.(s);
        return Response.json({
          external: p.modelEnum === 2200 || p.executionModelEnum === 2200,
          modelId: p.modelEnum === 2200 ? p.modelId : null,
          executionModelId: p.executionModelEnum === 2200 ? p.executionModelId : null,
        });
      }
      if (path.endsWith('/health')) return Response.json({ok: true});
      throw new Error('Unexpected mock operation: ' + path);
    },
  };
  const entries = [
    ['agy-native-x', 2200],
    ['official', 1400],
    ['gemini-pro-orchestrator', 1667],
  ].map(([modelId, value]) => ({modelId, modelOrAlias: {choice: {value}}}));
  installNativeRequestHooks(host, client, {
    config: {clientModelConfigs: entries},
    externalIds: ['agy-native-x'],
    plannerIds: ['agy-native-x'],
    store: {getState: () => redux},
    nativeUrl: url,
    officialUrl: official,
    managerUrl: 'http://127.0.0.1:2',
    managerToken: 'mock',
    parked,
  });
  const hooks = host.__agyNativeModelHooks;
  assert.equal(hooks.version, HOOK_VERSION);
  return {
    hooks,
    host,
    client,
    transport,
    s,
    send: (cascadeId, planModel = 2200) =>
      client.sendUserCascadeMessage({cascadeId, cascadeConfig: {plannerConfig: {planModel}}}),
  };
}

test.after(() => rmSync(tempRoot, {recursive: true, force: true}));

test('F1: catalogue read failure on secondary send blocks B without switching active session A back to official', async () => {
  const redux = {
    trajectorySummaries: {summaries: {[A]: {status: 2}}},
    modelSelection: {byConversation: {[A]: {model: 2200}}},
  };
  const {s, send, hooks} = makeFixture({parked: true, redux});
  await send(A);
  assert.equal(s.actual, local);

  // Expire 2.5s confirmation window while A is still running (status=2) and inject catalogue failure for B:
  s.failRead = true;
  hooks.lastExternalSendAt = hooks.lastEndpointAssertAt = Date.now() - 65000;
  await assert.rejects(send(B), /offline catalogue unavailable/);
  assert.deepEqual(s.sends, ['local'], 'B must not dispatch');
  assert.equal(hooks.hasRunningExternalCascade(), true);
  assert.equal(s.actual, local, 'Active session A must retain local endpoint');
  assert.equal(s.sets.includes('official'), false);
  hooks.dispose();

  // Negative control: first activation from official when NO other task is running and setter itself fails does not record fake official state:
  const solo = makeFixture({parked: true, redux: {}});
  solo.s.failRead = true;
  solo.s.failSetOfficial = true;
  await assert.rejects(solo.send(B), /offline catalogue unavailable/);
  assert.equal(solo.hooks.activeEndpoint, null, 'failed official restore setter must not be recorded as official');
  solo.hooks.dispose();
});

test('F2: no-op leases never swallow real refresh signals and sends before debounce timer verify endpoint before dispatch', async () => {
  let officialLeaks = 0, localCalls = 0;
  const upstream = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    if (req.url?.includes('streamGenerateContent')) {
      const body = JSON.parse(raw || '{}');
      if (String(body.model || '').startsWith('agy-native-')) officialLeaks++;
      res.writeHead(404, {'Content-Type': 'text/event-stream'});
      res.end('{"error":{"code":404}}');
      return;
    }
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end('{}');
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));

  let onNotice = () => {};
  const proxy = await startNativeProxy({
    upstream: `http://127.0.0.1:${upstream.address().port}`,
    onAuthEndpointClobber: () => onNotice(),
    generate: async (env, res) => {assert.equal(env.model, 'agy-native-x');localCalls++;res.end('{}');},
  });
  try {
    const onDispatch = async endpoint => {
      const dst = endpoint === official ? `http://127.0.0.1:${upstream.address().port}` : proxy.url;
      const r = await fetch(dst + '/v1internal:streamGenerateContent', {method:'POST',body:JSON.stringify({model:'agy-native-x',request:{contents:[]}})});
      await r.text();
      return r.status;
    };
    assert.equal(await onDispatch(official), 404);
    assert.equal(officialLeaks, 1, 'receiver positive control');
    officialLeaks = 0;
    const load = async () => {
      const r = await fetch(proxy.url + '/v1internal:loadCodeAssist', {method: 'POST', body: '{}'});
      await r.text();
      assert.equal(r.status, 200);
      await tick();
    };
    const options = {url: proxy.url, proxy, onDispatch};
    let notices = 0;
    onNotice = () => { notices++; };

    const redux = {
      trajectorySummaries: {summaries: {[A]: {status: 2}}},
      modelSelection: {byConversation: {[A]: {model: 2200}}},
    };
    const f = makeFixture({...options, redux});

    // 1. No-op parkIfIdle acquires a lease without setting endpoint; subsequent loadCodeAssist MUST NOT be swallowed:
    await f.hooks.parkIfIdle();
    assert.equal(f.s.sets.length, 0);
    await load();
    assert.equal(notices, 1, 'real loadCodeAssist after no-op lease must notify');
    f.s.actual = official; // simulate host AntigravityHubAuthProvider reset

    // 2. Send arrives BEFORE any background timer runs: lease marks endpointStale=true, forcing pre-send verification:
    await f.send(B);
    assert.deepEqual(f.s.sends, ['local']);
    assert.equal(f.s.sets.length, 1);
    assert.equal(officialLeaks, 0);
    f.hooks.dispose();

    // 3. Explicit delayed scheduler test: notice queued on 45ms timer, send runs first, then timer runs:
    const early = makeFixture({...options, redux});
    const delayed = createManagedScheduler(proxy, async () => Number(await early.hooks.reassertNativeEndpoint()));
    onNotice = () => { delayed.schedule(); };
    await load();
    early.s.actual = official;
    assert.equal(delayed.hasTimer(), true);
    await early.send(B);
    assert.deepEqual(early.s.sends, ['local'], 'send before debounce timer must re-assert local first');
    if (delayed.hasTimer()) await delayed.run();
    assert.equal(early.s.actual, proxy.url);
    assert.equal(officialLeaks, 0);
    early.hooks.dispose();
    onNotice = () => { notices++; };
    const mid = makeFixture({...options, redux, onPin: async s => { await load(); s.actual = official; }});
    await mid.send(B);
    assert.deepEqual(mid.s.sends, ['local']);
    assert.equal(localCalls, 3, 'one local receiver call per send, no replays');
    assert.equal(officialLeaks, 0);
    assert.equal(proxy.hasPendingClobber(), false);
    mid.hooks.dispose();
  } finally {
    await proxy.close();
    upstream.closeAllConnections();
    await new Promise(r => upstream.close(r));
  }
});

test('R1: missing or expired leases block all third-party entry points before dispatch', async () => {
  const model={cascadeId:A, cascadeConfig:{plannerConfig:{planModel:2200}}};
  const calls=[
    c=>c.sendUserCascadeMessage(model), c=>c.startCascade(model),
    c=>c.handleCascadeUserInteraction({cascadeId:A}), c=>c.sendAgentMessage({recipient:A}),
    c=>c.revertToCascadeStep({cascadeId:A,overrideConfig:model.cascadeConfig}),
    c=>c.startBattleMode({models:[2200],childrenConversationIds:[A]}),
  ];
  for (const op of ['begin','check']) {
    const f=makeFixture({redux:{modelSelection:{byConversation:{[A]:{model:2200}}}},onTransport:(path,ctx)=>{
      if (path.endsWith('transport-begin') && op==='begin') throw Error('lease unavailable');
      if (path.endsWith('transport-check') && op==='check') ctx.transportLeases.clear();
    }});
    try {
      for(const call of calls) await assert.rejects(call(f.client),op==='begin'?/lease unavailable/:/租约失效/);
      assert.deepEqual(f.s.sends, []);
      assert.equal(f.transport.ctx.transportLeases.size,0);
    } finally { f.hooks.dispose(); }
  }
});

test('R2: a separate refresh during catalogue sync survives the setter echo and stale completion', async () => {
  const upstream=createServer((req,res)=>{req.resume();res.end('{}')});
  await new Promise(r=>upstream.listen(0,'127.0.0.1',r));
  let mgr;
  const proxy=await startNativeProxy({upstream:`http://127.0.0.1:${upstream.address().port}`,onAuthEndpointClobber:()=>mgr.schedule()});
  const load=async()=>{
    const r=await fetch(proxy.url+'/v1internal:loadCodeAssist',{method:'POST',body:'{}'});
    assert.equal(r.status,200);await r.text();await tick();
  };
  let drift=true;
  const f=makeFixture({proxy,url:proxy.url,onSet:load,onRead:async s=>{
    if(drift){drift=false;await load();s.actual=official;}
  }});
  mgr=createManagedScheduler(proxy,async()=>Number(await f.hooks.reassertNativeEndpoint()));
  try {
    await load();f.s.actual=official;
    await mgr.run();
    assert.equal(proxy.clobberSeq(),2);
    assert.equal(proxy.hasPendingClobber(),true);
    assert.equal(mgr.hasTimer(),true);
    await f.send(B);
    assert.deepEqual(f.s.sends,['local']);
    assert.equal(proxy.hasPendingClobber(),false);
    assert.equal(f.s.sets.length,2);
    const dirty=makeFixture({proxy,url:proxy.url,onSet:load,onRead:async s=>{await load();s.actual=official;}});
    try {
      dirty.hooks.lastEndpointAssertAt=0;
      await assert.rejects(dirty.send(B),/持续变化|通道已变化/);
      assert.deepEqual(dirty.s.sends,[]);
      assert.equal(proxy.hasPendingClobber(),true);
    } finally {dirty.hooks.dispose()}
  } finally {f.hooks.dispose();await proxy.close();upstream.closeAllConnections();await new Promise(r=>upstream.close(r))}
});

test('real-host async loadCodeAssist echo completing during getCascadeModelConfigData after fast setCloudCodeURL return dispatches on first attempt', async () => {
  const upstream = createServer((req, res) => { req.resume(); res.end('{}'); });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  let clobberNotices = 0;
  const proxy = await startNativeProxy({
    upstream: `http://127.0.0.1:${upstream.address().port}`,
    onAuthEndpointClobber: () => { clobberNotices++; },
  });
  try {
    let inFlightAsyncEcho = null;
    const f = makeFixture({
      proxy,
      url: proxy.url,
      parked: true,
      onSet: async url => {
        if (url === proxy.url) {
          // Real language_server SetCloudCodeURL returns in ~15ms while its background
          // ValidateAndOnboardAccount (/v1internal:loadCodeAssist) finishes ~1.5s later
          // inside GetCascadeModelConfigData before /v1internal:fetchAvailableModels.
          inFlightAsyncEcho = (async () => {
            await new Promise(r => setTimeout(r, 15));
            const r = await fetch(proxy.url + '/v1internal:loadCodeAssist', {method: 'POST', body: '{}'});
            assert.equal(r.status, 200);
            await r.text();
            await tick();
          })();
        }
      },
      onRead: async () => {
        if (inFlightAsyncEcho) {
          await inFlightAsyncEcho;
          inFlightAsyncEcho = null;
        }
      },
    });
    try {
      await f.send(A);
      assert.deepEqual(f.s.sends, ['local']);
      assert.deepEqual(f.s.sets, ['local'], 'must succeed on first attempt without retry loop');
      assert.equal(proxy.clobberSeq(), 0);
      assert.equal(proxy.hasPendingClobber(), false);
      assert.equal(clobberNotices, 0);

      // Background reassertNativeEndpoint with the same async echo timing also confirms cleanly:
      f.hooks.endpointStale = true;
      assert.equal(await f.hooks.reassertNativeEndpoint(), true);
      assert.equal(proxy.clobberSeq(), 0);
      assert.equal(proxy.hasPendingClobber(), false);
      assert.equal(clobberNotices, 0);
    } finally {
      f.hooks.dispose();
    }
  } finally {
    await proxy.close();
    upstream.closeAllConnections();
    await new Promise(r => upstream.close(r));
  }
});

function delayedSetter() {
  const started=gate(),release=gate(),timers=new Map();
  const f=makeFixture({
    setTimeoutImpl:(fn,ms)=>{timers.set(ms,fn);return ms},clearTimeoutImpl:ms=>timers.delete(ms),
    onSet:async url=>{if(url===local){started.resolve();await release.wait}},
  });
  const proxy=f.transport.ctx.proxy;
  proxy.activeExternalStreams=()=>0;
  const mgr=createManagedScheduler(proxy,async()=>Number(await f.hooks.reassertNativeEndpoint().catch(()=>false)));
  Object.assign(mgr.runtime,{activeLeases:()=>0,officialEndpoint:official,root:tempRoot,atomicJson(){},join,resetAutoRetry(){},
    removeNativeEndpoint:()=>f.hooks.withTransport(async()=>{
      await f.hooks.prepareMaintenance();
      await f.client.setCloudCodeURL({url:official});
      f.hooks.activeEndpoint=official;f.hooks.dispose();
    }),
  });
  const expire=ms=>{const timer=timers.get(ms);assert.ok(timer,`expected ${ms}ms deadline`);timer()};
  return {f,mgr,started,release,expire};
}

test('R3: manager pause drains a timed-out setter before reporting recovery', async () => {
  const {f,mgr,started,release,expire}=delayedSetter();
  mgr.schedule();const run=mgr.run();await started.wait;
  let done=false;
  const pause=mgr.detach().then(()=>{done=true});
  expire(4000);await run;await tick();
  assert.equal(done,false);assert.equal(f.hooks.pendingWrites.size,1);
  release.resolve();await pause;
  assert.equal(f.hooks.pendingWrites.size,0);
  assert.equal(f.hooks.disposed,true);assert.equal(f.s.actual,official);
  assert.equal(mgr.runtime.sharedEndpoint,official);assert.equal(mgr.runtime.nativeState.attached,false);
});

test('R3: unresolved writes prevent a successful detach and an old hook cannot park its replacement', async () => {
  const {f,mgr,started,release,expire}=delayedSetter();
  mgr.schedule();const run=mgr.run();await started.wait;
  const pause=mgr.detach();expire(4000);await run;await tick();expire(20000);
  await assert.rejects(pause,/endpoint-drain/);
  assert.equal(mgr.runtime.nativeState.attached,true);assert.equal(f.hooks.disposed,false);
  f.hooks.dispose();
  const newUrl='http://127.0.0.1:3/replacement';
  installNativeRequestHooks(f.host,f.client,{config:{clientModelConfigs:[]},externalIds:[],nativeUrl:newUrl,officialUrl:official,parked:false});
  const replacement=f.host.__agyNativeModelHooks;
  release.resolve();await Promise.all([...f.hooks.pendingWrites]);
  assert.equal(f.s.actual,newUrl);assert.equal(f.s.sets.includes('official'),false);
  replacement.dispose();
});

test('F3: late in-flight re-assertion completing after pause/dispose compensates back to official and never corrupts manager state', async () => {
  const started = gate();
  const release = gate();
  const f = makeFixture({
    onSet: async url => {
      if (url === local) {
        started.resolve();
        await release.wait;
      }
    },
  });
  const mgr = createManagedScheduler(f.transport.ctx.proxy, async () => Number(await f.hooks.reassertNativeEndpoint()));
  mgr.schedule();
  const inFlight = mgr.run();
  await started.wait;

  // Pause & dispose while local setCloudCodeURL is suspended in flight:
  await f.hooks.withTransport(async () => {
    await f.client.setCloudCodeURL({url: official});
    f.hooks.activeEndpoint = official;
    f.hooks.dispose();
  });
  await f.client.setCloudCodeURL({url: official});
  mgr.runtime.nativeState = {attached: false, parkedOfficial: true};
  mgr.runtime.sharedEndpoint = official;

  // Release the stale local setter: hook compensates back to official and manager keeps parked state:
  release.resolve();
  await inFlight;
  assert.equal(f.s.actual, official, 'final host endpoint after late task must remain official');
  assert.equal(mgr.runtime.sharedEndpoint, official);
  assert.equal(mgr.runtime.nativeState.parkedOfficial, true);
  assert.equal(mgr.runtime.nativeState.attached, false);
});

test('F4: two-window re-assertion converges in a single round and signals arriving during recovery queue one bounded follow-up', async () => {
  const upstream = createServer((req, res) => { req.resume(); res.end('{}'); });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  let onNotice = () => {};
  const proxy = await startNativeProxy({
    upstream: `http://127.0.0.1:${upstream.address().port}`,
    onAuthEndpointClobber: () => onNotice(),
  });
  try {
    const load = async () => {
      const r = await fetch(proxy.url + '/v1internal:loadCodeAssist', {method: 'POST', body: '{}'});
      await r.text();
      await tick();
    };
    const peers = [0, 1].map(() => makeFixture({url: proxy.url, proxy, onSet: load}));
    const mgr = createManagedScheduler(proxy, async () => {
      let count = 0;
      for (const p of peers) if (await p.hooks.reassertNativeEndpoint()) count++;
      return count;
    });
    onNotice = mgr.schedule;
    mgr.schedule();
    let rounds = 0;
    while (mgr.hasTimer() && rounds < 4) {
      rounds++;
      await mgr.run();
    }
    assert.equal(rounds, 1, 'two windows must converge in 1 round without self-amplification');
    assert.deepEqual(peers.map(p => p.s.sets.length), [1, 1]);
    assert.equal(mgr.hasTimer(), false);
    for (const p of peers) p.hooks.dispose();

    // Signal arriving while a recovery is already running queues a bounded follow-up check:
    const started = gate();
    const release = gate();
    let calls = 0;
    const busyMgr = createManagedScheduler(proxy, async () => {
      calls++;
      if (calls === 1) {
        started.resolve();
        await release.wait;
      }
      return 1;
    });
    busyMgr.schedule();
    const first = busyMgr.run();
    await started.wait;
    busyMgr.schedule(); // independent clobber signal during in-flight recovery
    await busyMgr.run(); // debounce timer fires while recovery is still in-flight
    release.resolve();
    await first;
    assert.equal(busyMgr.hasTimer(), true, 'signal firing during recovery must queue a follow-up check');
    await busyMgr.run();
    assert.equal(calls, 2);
  } finally {
    await proxy.close();
    upstream.closeAllConnections();
    await new Promise(r => upstream.close(r));
  }
});

test('busy refresh is resumed once and a partial window failure cannot acknowledge a shared change', async () => {
  let acks = 0, attempts = 0;
  const proxy = {url: local, clobberSeq: () => 5, acknowledgeClobber(seq) {
    assert.equal(seq, 5);
    acks++;
    return true;
  }};
  const mgr = createManagedScheduler(proxy, async () => {
    attempts++;
    return {confirmed: 1, skipped: 0, failed: attempts === 1 ? 1 : 0, unconfirmed: 0};
  });
  mgr.runtime.busy = true;
  mgr.runtime.sharedEndpoint = official;
  mgr.schedule();
  await mgr.run();
  assert.equal(attempts, 0);
  mgr.runtime.busy = false;
  mgr.resume();
  mgr.resume();
  await mgr.run();
  assert.equal(acks, 0);
  assert.equal(mgr.runtime.sharedEndpoint, official);
  assert.match(mgr.runtime.nativeState.maintenanceWarning, /未确认/);
  await mgr.run();
  assert.equal(attempts, 2);
  assert.equal(acks, 1);
  assert.equal(mgr.runtime.sharedEndpoint, local);
  assert.equal(mgr.runtime.nativeState.maintenanceWarning, '');
  assert.equal(mgr.hasTimer(), false);
});

test('two completed auth calls during a single catalogue read cannot clear the newer change', async () => {
  const reading = gate(), finish = gate(), secondRead = gate();
  const f = makeFixture({
    overrides: {getAuthStatus: async () => { f.s.actual = official; return {ok:true}; }},
    onRead: async s => {
      if (s.reads === 1) { reading.resolve(); await finish.wait; }
      else secondRead.resolve();
    },
  });
  try {
    await f.client.getAuthStatus({});
    await reading.wait;
    await f.client.getAuthStatus({});
    assert.equal(f.hooks.endpointConfirmed, false);
    finish.resolve();
    await secondRead.wait;
    await tick();
    assert.equal(f.s.actual, local);
    assert.equal(f.hooks.endpointConfirmed, true);
    assert.equal(f.hooks.catalogueReady, true);
    assert.deepEqual(f.s.sets, ['local','local']);
  } finally { finish.resolve(); f.hooks.dispose(); }
});

test('F5: failed background catalogue read returns false and blocks unverified sends, while slow catalogue read never delays getAuthStatus', async () => {
  const redux = {
    trajectorySummaries: {summaries: {[A]: {status: 2}}},
    modelSelection: {byConversation: {[A]: {model: 2200}}},
  };
  const f = makeFixture({redux});
  f.s.failRead = true;
  f.hooks.endpointStale = true;
  const ok = await f.hooks.reassertNativeEndpoint();
  assert.equal(ok, false, 'failed catalogue read must not report success');
  assert.equal(f.hooks.catalogueReady, false);
  assert.equal(f.hooks.endpointStale, true);
  await assert.rejects(f.send(B), /offline catalogue unavailable/);
  assert.equal(f.s.sends.length, 0);
  f.hooks.dispose();

  // Slow catalogue read: getAuthStatus resolves immediately without waiting for catalogue read, and timeouts bound hung RPCs:
  const started = gate();
  const release = gate();
  const slow = makeFixture({
    onRead: async () => {
      started.resolve();
      await release.wait;
    },
  });
  let authSettled = false;
  const authRes = await slow.client.getAuthStatus({check: 1}).finally(() => { authSettled = true; });
  assert.deepEqual(authRes, {ok: true});
  assert.equal(authSettled, true, 'auth RPC must return without waiting for background catalogue read');
  await started.wait;
  const pendingSend = slow.send(A);
  await tick();
  assert.equal(slow.s.sends.length, 0, 'send waits for catalogue confirmation');
  release.resolve();
  await pendingSend;
  assert.deepEqual(slow.s.sends, ['local']);
  slow.hooks.dispose();
});

test('empty or mismatched local catalogue cannot confirm a third-party dispatch',async()=>{
  for (const catalogue of [[],[{modelId:'agy-native-x',modelOrAlias:{choice:{value:2201}}}]]) {
    const f=makeFixture();f.s.catalogue=catalogue;f.hooks.lastEndpointAssertAt=0;
    await assert.rejects(f.send(B),/目录/);assert.deepEqual(f.s.sends,[]);
    assert.equal(f.hooks.catalogueReady,false);f.hooks.dispose();
  }
});

test('a pending official approval keeps its route until idle despite a new external selection',async()=>{
  const redux={trajectorySummaries:{summaries:{}},modelSelection:{byConversation:{[A]:{model:1400}}}};
  const f=makeFixture({redux,parked:true,onPark:()=>true});
  await f.send(A,1400);
  redux.trajectorySummaries.summaries[A]={status:1,waitingSteps:[{}]};
  redux.modelSelection.byConversation[A]={model:2200};
  await f.client.handleCascadeUserInteraction({cascadeId:A});
  assert.deepEqual(f.s.sends,['official','official']);assert.deepEqual(f.s.pins,[]);
  redux.trajectorySummaries.summaries[A]={status:1};await f.client.sendAgentMessage({recipient:A});
  assert.deepEqual(f.s.sends,['official','official','local']);assert.deepEqual(f.s.pins,[2200]);f.hooks.dispose();
});

test('F6 & F7: idle same-ID planner change switches back to official with new pin, overlapping summary tables preserve parent lineage, and pre-existing wrappers stay intact', async () => {
  // 1. Same-ID planner change from external (2200) -> official (1400) after idle:
  const redux = {
    trajectorySummaries: {summaries: {[A]: {status: 1}}, externalSummaries: {}},
    modelSelection: {
      byConversation: {[A]: {model: 1667}},
      orchestratorByConversation: {[A]: 2200},
    },
  };
  const f = makeFixture({redux, parked: true, onPark: () => true});
  await f.client.sendAgentMessage({recipient: A});
  f.hooks.lastExternalSendAt = 0;
  assert.equal(await f.hooks.parkIfIdle(), true);
  redux.modelSelection.orchestratorByConversation[A] = 1400;
  assert.equal(f.hooks.resolveExternalCascade(A).external, false);
  await f.client.sendAgentMessage({recipient: A});
  assert.deepEqual(f.s.sends, ['local', 'official']);
  assert.deepEqual(f.s.pins, [2200, 1400]);

  // 2. Overlapping summary tables where primary table has empty metadata and externalSummaries has active child + parent link:
  redux.modelSelection.byConversation[A] = {model: 2200};
  redux.trajectorySummaries.externalSummaries[B] = {status: 2, trajectoryMetadata: {parentConversationId: A}};
  redux.trajectorySummaries.summaries[B] = {status: 1, trajectoryMetadata: {}};
  assert.equal(f.hooks.hasRunningExternalCascade(), true);
  f.hooks.dispose();

  // 3. Pre-existing wrapper with __raw is invoked and restored by exact reference, and errors propagate untouched:
  let outerCalls = 0;
  const rawFn = async req => {
    if (req?.fail) throw new Error('auth upstream error');
    return {ok: true};
  };
  const preexisting = Object.assign(async req => {
    outerCalls++;
    return rawFn(req);
  }, {__raw: rawFn});
  const w = makeFixture({parked: true, overrides: {getAuthStatus: preexisting}});
  assert.deepEqual(await w.client.getAuthStatus({}), {ok: true});
  await assert.rejects(w.client.getAuthStatus({fail: true}), /auth upstream error/);
  assert.equal(outerCalls, 2);
  w.hooks.dispose();
  assert.equal(w.client.getAuthStatus, preexisting);
});

test('concurrent background auth reassertions across two windows serialize on write-begin and unexpanded Orchestrator enum resolves external role prefs', async () => {
  const upstream = createServer((req, res) => { req.resume(); res.end('{}'); });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  const proxy = await startNativeProxy({upstream: `http://127.0.0.1:${upstream.address().port}`});
  try {
    const sharedTransport = testTransport(proxy.url, official, {proxy, initial: proxy.url});
    const firstStarted = gate(), releaseFirst = gate();
    const w1 = makeFixture({
      url: proxy.url,
      proxy,
      onSet: async () => { firstStarted.resolve(); await releaseFirst.wait; },
    });
    const w2 = makeFixture({url: proxy.url, proxy});
    // Point both windows at the same daemon transport coordinator:
    w1.hooks.url = w2.hooks.url = 'http://127.0.0.1:2';
    w1.host.fetch = w2.host.fetch = async (path, init) => {
      if (path.endsWith('/health')) return Response.json({ok: true});
      if (path.includes('/native-transport-')) return sharedTransport(path, init);
      throw new Error('Unexpected path: ' + path);
    };

    const p1 = w1.hooks.reassertNativeEndpoint();
    await firstStarted.wait;
    const p2 = w2.hooks.reassertNativeEndpoint();
    await new Promise(r => setTimeout(r, 40));
    releaseFirst.resolve();
    const [ok1, ok2] = await Promise.all([p1, p2]);
    assert.equal(ok1, true);
    assert.equal(ok2, true, 'second window must wait for write-begin rather than failing with 409');
    w1.hooks.dispose();
    w2.hooks.dispose();

    // Unexpanded Orchestrator enum (1667) with external executor in prefsProvider activates local route:
    const orch = makeFixture({
      parked: true,
      prefsProvider: {
        getState: () => ({
          getPrefValue: k => (k === 'orchestratorExecutorModel' ? 2200 : k === 'orchestratorModel' ? 1400 : 0),
        }),
      },
    });
    // Inject prefsProvider on installed hook state:
    orch.hooks.prefsProvider = {
      getState: () => ({
        getPrefValue: k => (k === 'orchestratorExecutorModel' ? 2200 : k === 'orchestratorModel' ? 1400 : 0),
      }),
    };
    await orch.client.startCascade({cascadeId: A, cascadeConfig: {plannerConfig: {planModel: 1667}}});
    assert.deepEqual(orch.s.sends, ['local']);
    orch.hooks.dispose();
  } finally {
    await proxy.close();
    upstream.closeAllConnections();
    await new Promise(r => upstream.close(r));
  }
});

test('R1: callers that give up while queued never receive an orphan write window or lease, and write-begin queueing stays under the renderer timeout', async () => {
  let writing = false, begun = 0, now = 1_000_000;
  const proxy = {
    url: local,
    beginEndpointWrite() { begun++; if (writing) throw Error('模型通道正在更新，请稍后发送'); writing = true; return {writeId: 'w', clobberSeq: 0}; },
    endEndpointWrite() { writing = false; return true; },
    writeInProgress: () => writing,
    clobberSeq: () => 0, hasPendingClobber: () => false, acknowledgeClobber: () => true,
  };
  const res = {destroyed: false};
  const clock = {now: () => now};
  // Fake clock: each 25ms poll advances time; an optional hook fires mid-queue.
  let onPoll = null;
  const fakeWait = async ms => { now += ms; await onPoll?.(); };
  const t = testTransport(local, official, {proxy});
  // testTransport installs real wait/res defaults; swap in the controlled ones.
  Object.assign(t.ctx, {res, Date: clock, wait: fakeWait});
  const call = (action, data = {}) => t('/api/native-transport-' + action, {body: JSON.stringify(data)});

  // 1. Another window holds the write; this caller times out (socket closes) while queued.
  writing = true;
  onPoll = () => { if (now - 1_000_000 >= 1000) { res.destroyed = true; writing = false; } };
  await assert.rejects(call('write-begin'), /Unexpected transport operation/);
  assert.equal(begun, 0, 'aborted caller must not open a write window');
  assert.equal(writing, false);

  // 2. A live caller queues at most 4s (renderer RPC timeout is 5s), then fails closed.
  res.destroyed = false; writing = true; onPoll = null;
  const startedAt = now;
  await assert.rejects(call('write-begin'), /正在更新/);
  assert.ok(now - startedAt <= 4025, `queued ${now - startedAt}ms`);

  // 3. transport-begin: a caller that left while waiting does not leave a 30s lease behind.
  writing = true;
  onPoll = () => { res.destroyed = true; writing = false; };
  await assert.rejects(call('begin'), /Unexpected transport operation/);
  assert.equal(t.ctx.transportLeases.size, 0);

  // Positive control: a connected caller still gets its lease.
  res.destroyed = false; onPoll = null;
  const lease = await (await call('begin')).json();
  assert.equal(typeof lease.lease, 'string');
  assert.equal(t.ctx.transportLeases.size, 1);
});

test('R2: apply keeps refresh signals observed mid-apply unless every window parked official', () => {
  const applyCode = sliceManager('async function apply()', 'async function detach()');
  assert.match(applyCode, /if \(hookRes\.some\(h => h\.needsActivation\)\) reassertPending = true;/);
  assert.doesNotMatch(applyCode, /reassertPending = hookRes\.some/);
  assert.match(applyCode, /!reassertPending && nativeState\.parkedOfficial\) proxy\.acknowledgeClobber/);
});

test('reuse window: recent local generate traffic for the same session skips re-assert, while other sessions, clobbers and aged evidence still re-assert', async () => {
  const upstream = createServer((req, res) => { req.resume(); res.end('{}'); });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  const proxy = await startNativeProxy({upstream: `http://127.0.0.1:${upstream.address().port}`});
  const f = makeFixture({url: proxy.url, proxy});
  const generate = async cid => {
    const r = await fetch(proxy.url + '/v1internal:streamGenerateContent', {
      method: 'POST', body: JSON.stringify({model: 'official-model', request: {sessionId: f.hooks.hashCascadeId(cid)}}),
    });
    await r.text();
    await tick();
  };
  const age = () => { f.hooks.lastEndpointAssertAt = Date.now() - 120000; };
  try {
    // Negative control: no assert and no traffic inside the window -> re-assert.
    age(); await f.send(A);
    assert.equal(f.s.sets.length, 1);

    // This session's generate just reached the local endpoint -> reuse without a new set.
    age(); await generate(A); await f.send(A);
    assert.equal(f.s.sets.length, 1, 'fresh same-session traffic proves the endpoint is still local');
    assert.deepEqual(f.s.sends, ['local', 'local']);

    // Traffic from another session is not evidence for this one.
    age(); await f.send(B);
    assert.equal(f.s.sets.length, 2);

    // A clobber after the traffic overrides the evidence.
    age(); await generate(A);
    const r = await fetch(proxy.url + '/v1internal:loadCodeAssist', {method: 'POST', body: '{}'});
    await r.text(); await tick();
    assert.equal(proxy.hasPendingClobber(), true);
    await f.send(A);
    assert.equal(f.s.sets.length, 3, 'clobber signal forces an immediate re-assert');

    // Evidence older than the window no longer counts.
    age(); await generate(A);
    const realAgo = proxy.sessionSeenAgo.bind(proxy);
    proxy.sessionSeenAgo = id => realAgo(id) + 61000;
    await f.send(A);
    assert.equal(f.s.sets.length, 4);
    proxy.sessionSeenAgo = realAgo;
    assert.deepEqual(f.s.sends, ['local', 'local', 'local', 'local', 'local']);
  } finally {
    f.hooks.dispose();
    await proxy.close();
    upstream.closeAllConnections();
    await new Promise(r => upstream.close(r));
  }
});
