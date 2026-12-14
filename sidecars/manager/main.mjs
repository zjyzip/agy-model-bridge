import {createServer} from 'node:http';
import {readFileSync,mkdirSync,existsSync,unlinkSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {root,publicState,saveProvider,removeProvider,selectModels,atomicJson,load,readJson} from '../../lib/store.mjs';
import {discover,testModel,testStream} from '../../lib/provider.mjs';
import {bodyJson,json} from '../../lib/gateway.mjs';
import {BRIDGE_VERSION,pluginDir,runtimePath,ensureRuntime,compareVersions,desiredBridgeVersion} from '../../lib/runtime.mjs';
import {mountSidebar,targets,cdpEval} from '../../lib/sidebar.mjs';
import {startNativeProxy} from '../../lib/native-proxy.mjs';
import {
  applyNativeEndpoint,
  removeNativeEndpoint,
  installNativeHooks,
  inspectNative,
  reassertNativeEndpoints,
  resolveOfficialEndpoint,
  resolveRoleModelIds,
} from '../../lib/native-host.mjs';
import {NativeSessions} from '../../lib/native-sessions.mjs';
import {idFor,flushNativeSignatures,signaturePersistenceWarning} from '../../lib/native-protocol.mjs';
import {UsageLedger} from '../../lib/usage-stats.mjs';
import {isLoopbackAuthority,tokenMatches,readResponseText} from '../../lib/local-http.mjs';
import {acquireProcessLock} from '../../lib/process-lock.mjs';

const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'";
const sidecarPort = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0);
const sidecarToken = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '';

export function createSidecarProxyServer({token = sidecarToken, getRuntime = ensureRuntime} = {}) {
  return createServer(async (req, res) => {
    try {
      if(!isLoopbackAuthority(req.headers.host, res.socket?.localPort,{pluginHost:true,gatewayHost:true}))return json(res,403,{error:'Invalid host'});
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      const supplied = req.headers['x-sidecar-token'] || u.searchParams.get('token');
      const isStatic=req.method==='GET'&&['/','/app.js','/preload.js'].includes(u.pathname);
      const authorized = tokenMatches(supplied,token);
      if (!isStatic && !authorized) {
        return json(res, 401, {error: 'Unauthorized'});
      }
      const runtime = await getRuntime();
      u.searchParams.delete('token');
      const body = req.method === 'POST' ? JSON.stringify(await bodyJson(req, 256 * 1024)) : undefined;
      const upstream = await fetch(`http://127.0.0.1:${runtime.port}${u.pathname}${u.search}`, {
        method: req.method,
        headers: {'Content-Type': 'application/json', 'X-Bridge-Token': runtime.token},
        body,
        signal: AbortSignal.timeout(90000),
      });
      const content=await readResponseText(upstream,16*1024*1024);
      res.writeHead(upstream.status, {
        'Content-Type': upstream.headers.get('content-type') || 'text/plain',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(content);
    } catch {
      json(res, 502, {error: '本地模型管理服务不可用'});
    }
  });
}

const isMainModule = (() => {
  if (!process.argv[1]) return false;
  const norm = p => p.replace(/\\/g, '/').toLowerCase();
  return norm(new URL(import.meta.url).pathname).endsWith(norm(process.argv[1]).replace(/^[a-z]:/i, ''));
})();

if (isMainModule) {
  if (sidecarPort > 0 && !process.argv.includes('--daemon')) {
    const app = createSidecarProxyServer();
    let supervising=false;
    const supervise = async () => {
      if(supervising)return;supervising=true;
      try{await ensureRuntime();
      if (compareVersions(desiredBridgeVersion(), BRIDGE_VERSION) > 0) {
        process.exit(0);
      }}finally{supervising=false;}
    };
    app.listen(sidecarPort, '127.0.0.1', () => {
      // Eagerly start and supervise the local daemon on Antigravity startup so the
      // left sidebar and saved native models attach automatically without waiting
      // for the user to open the Aux Pane first.
      void supervise().catch(() => {});
      const keepAlive = setInterval(() => {
        void supervise().catch(() => {});
      }, 6000);
      keepAlive.unref();
    });
  } else {
    mkdirSync(root, {recursive: true});
    const lock = join(root, 'daemon.lock');
    if(existsSync(lock)&&Date.now()-statSync(lock).mtimeMs>30000&&readFileSync(lock,'utf8')===''){
      const old=readJson(runtimePath,null);let alive=false;
      if(Number.isInteger(old?.pid)){try{process.kill(old.pid,0);alive=true;}catch{}}
      if(alive)process.exit(0);
      unlinkSync(lock);
    }
    const releaseLock=acquireProcessLock(lock);if(!releaseLock)process.exit(0);

    const token = randomBytes(32).toString('hex');
    const records = [];
    const usageLedger = new UsageLedger();
    const sessions = new NativeSessions();
    const corsOrigins = new Set();
    let nativeState = {enabled: false, attached: false, modelCount: 0, error: '', pages: []};
    let sidebar = {mounted: 0};
    let busy = false;
    const transportLeases=new Map();
    let sharedEndpoint=resolveOfficialEndpoint();
    const activeLeases=()=>{for(const [key,deadline] of transportLeases)if(deadline<=Date.now())transportLeases.delete(key);return transportLeases.size;};
    let managerUrl = '';
    let nextAutoRetryAt = 0, autoRetryDelayMs = 0;
    const resetAutoRetry = () => { nextAutoRetryAt = 0; autoRetryDelayMs = 0; };

    const preferences = () => {
      try {
        return readJson(join(root, 'native-settings.json'), {enabled: false});
      } catch {
        return {enabled: false};
      }
    };
    const officialEndpoint = resolveOfficialEndpoint();
    const totals = {officialRequests: 0, officialGenerations: 0, thirdPartyRequests: 0};
    const record = r => {
      if (r.destination === 'official') totals.officialRequests++;
      if (r.destination === 'official' && r.generation) totals.officialGenerations++;
      if (r.destination === 'third-party') {totals.thirdPartyRequests++; usageLedger.record(r);}
      records.push(r);
      if (records.length > 50) records.shift();
    };
    let reassertTimer = null, reasserting = false, reassertPending = false, reassertFollowUps = 0, reassertEpoch = 0, reassertInFlight = Promise.resolve();
    const cancelEndpointReassert = async () => {
      reassertEpoch++;
      reassertPending = false;
      reassertFollowUps = 0;
      if (reassertTimer) { clearTimeout(reassertTimer); reassertTimer = null; }
      await reassertInFlight.catch(() => {});
    };
    const resumeEndpointChecks = () => {
      if (!busy && !reasserting && reassertPending && preferences().enabled && nativeState.attached) {
        reassertPending = false;
        if (!reassertTimer) scheduleEndpointReassert();
      }
    };
    const scheduleEndpointReassert = () => {
      if (reasserting || busy) reassertPending = true;
      if (reassertTimer) clearTimeout(reassertTimer);
      const scheduledEpoch = reassertEpoch;
      reassertTimer = setTimeout(async () => {
        reassertTimer = null;
        if (scheduledEpoch !== reassertEpoch || !preferences().enabled || !nativeState.attached) return;
        if (reasserting || busy) {
          reassertPending = true;
          return;
        }
        reassertPending = false;
        reasserting = true;
        const runPromise = (async () => {
          const seqBefore = proxy.clobberSeq();
          try {
            const result = await reassertNativeEndpoints();
            const confirmed = typeof result === 'number' ? result : result.confirmed;
            if (scheduledEpoch !== reassertEpoch || busy || !preferences().enabled || !nativeState.attached) return;
            if (result.failed || result.unconfirmed) {
              nativeState = {...nativeState, maintenanceWarning: '部分窗口的端点或目录尚未确认'};
              reassertPending = true;
            } else if (confirmed > 0 && proxy.acknowledgeClobber(seqBefore)) {
              sharedEndpoint = proxy.url;
              nativeState = {...nativeState, parkedOfficial: false, maintenanceWarning: ''};
            } else if (confirmed === 0 && proxy.acknowledgeClobber(seqBefore)) {
              nativeState = {...nativeState, maintenanceWarning: ''};
            }
          } catch {
            if (scheduledEpoch === reassertEpoch) {
              nativeState = {...nativeState, maintenanceWarning: '端点核验未完成'};
              reassertPending = true;
            }
          } finally {
            reasserting = false;
            if (
              reassertPending &&
              scheduledEpoch === reassertEpoch &&
              preferences().enabled &&
              nativeState.attached
            ) {
              reassertPending = false;
              if (reassertFollowUps < 2) {
                reassertFollowUps++;
                if (!reassertTimer) scheduleEndpointReassert();
              } else if (reassertTimer) {
                clearTimeout(reassertTimer);
                reassertTimer = null;
              }
            } else if (!reassertPending && !reassertTimer) {
              reassertFollowUps = 0;
            }
          }
        })();
        reassertInFlight = runPromise;
        await runPromise;
      }, 45);
      reassertTimer.unref?.();
    };
    const proxy = await startNativeProxy({
      sessions,
      onRecord: record,
      onAuthEndpointClobber: scheduleEndpointReassert,
      upstream: officialEndpoint,
    });
    const warnings=()=>[...sessions.warnings,usageLedger.warning,sessions.persistenceError,usageLedger.persistenceError,signaturePersistenceWarning(),nativeState.maintenanceWarning].filter(Boolean);
    const renderersIdle=async()=>{
      try{
        const pages=await targets({strict:true});if(!pages.length)return false;
        const states=await Promise.all(pages.map(page=>cdpEval(page,`Boolean(window.__agyNativeModelHooks?.hasRunningExternalCascade?.())`)));
        return states.every(active=>active===false);
      }catch{return false;}
    };

    async function apply() {
      if (busy) throw new Error('正在刷新原生模型，请稍候');
      if(activeLeases()||proxy.activeExternalStreams()>0)throw new Error('第三方请求仍活动，请结束后同步目录');
      const selected = load().selected;
      if (!selected.length) return detach();
      busy = true;
      let endpointApplied = false;
      await cancelEndpointReassert();
      try {
        const {externalIds: expectedIds, executorIds, plannerIds} = resolveRoleModelIds(selected);
        const allowPark = proxy.activeExternalStreams() === 0 && Date.now() - proxy.lastExternalAt() > 2000;
        const result = await applyNativeEndpoint(proxy.url, {
          externalIds: expectedIds,
          executorIds,
          plannerIds,
          officialEndpoint,
          allowPark,
        });
        endpointApplied = true;
        sharedEndpoint=result.pages.every(p=>p.parkedOfficial)?officialEndpoint:proxy.url;
        for (const p of result.pages) {
          if (p.imported.length !== selected.length) throw new Error('原生目录返回的模型数与配置不符，请检查客户端版本');
          corsOrigins.add(p.origin);
        }
        const hookRes = await installNativeHooks({
          managerUrl,
          managerToken: token,
          nativeUrl: proxy.url,
          officialEndpoint,
          externalIds: result.requested,
          executorIds: result.executorIds,
          plannerIds: result.plannerIds,
          externalSessionHashes: sessions.externalHashes(),
          allowPark,
        });
        if (hookRes.length !== result.pages.length) throw new Error('挂载期间窗口发生变化，请重新同步');
        // On restart the hydrated store can reveal an already running cascade.
        // Never call back into a write RPC from inside the busy apply transaction.
        if (hookRes.some(h => h.needsActivation)) reassertPending = true;
        nativeState = {
          enabled: true,
          attached: true,
          parkedOfficial: hookRes.every(h => h.activeEndpoint === officialEndpoint),
          officialEndpoint,
          modelCount: result.pages[0]?.imported?.length || 0,
          error: '',
          pages: result.pages.map(p => ({origin: p.origin, modelCount: p.modelCount, imported: p.imported, compatibility: p.compatibility})),
        };
        atomicJson(join(root, 'native-settings.json'), {enabled: true});
        // Our own refresh echoes are harmless only when every window parked official.
        if (!reassertPending && nativeState.parkedOfficial) proxy.acknowledgeClobber(proxy.clobberSeq());
        resetAutoRetry();
        return nativeState;
      } catch (e) {
        nativeState = {...nativeState, attached: false, error: e.message};
        // applyNativeEndpoint owns its rollback; only later hook failures need this.
        if (endpointApplied) {
          try {
            await removeNativeEndpoint({officialEndpoint});
          } catch {}
        }
        throw e;
      } finally {
        busy = false;
        resumeEndpointChecks();
      }
    }

    async function detach() {
      if (busy) throw new Error('模型连接正在更新');
      if(activeLeases()||proxy.activeExternalStreams()>0)throw new Error('第三方请求仍活动，暂未暂停');
      busy = true;
      await cancelEndpointReassert();
      try {
        await removeNativeEndpoint({officialEndpoint});
        proxy.acknowledgeClobber(proxy.clobberSeq());
        nativeState = {enabled: false, attached: false, parkedOfficial: true, officialEndpoint, modelCount: 0, error: '', pages: []};
        sharedEndpoint=officialEndpoint;
        atomicJson(join(root, 'native-settings.json'), {enabled: false});
        resetAutoRetry();
        return nativeState;
      } finally {
        busy = false;
        resumeEndpointChecks();
      }
    }

    async function syncAfterConfigMutation(out) {
      resetAutoRetry();
      if (!nativeState.enabled && !preferences().enabled) return;
      try {
        if (!load().selected.length) await detach();
        else await apply();
      } catch (e) {
        out.warning = e.message;
      }
    }

    const status = () => ({
      version: BRIDGE_VERSION,
      native: nativeState,
      sidebar,
      modelCount: load().selected.length,
      requests: records.filter(r => r.destination === 'third-party'),
      warnings:warnings(),
      ...totals,
    });

    const server = createServer(async (req, res) => {
      const origin = req.headers.origin;
      if (origin && corsOrigins.has(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Bridge-Token');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(origin && corsOrigins.has(origin) ? 204 : 403);
        return res.end();
      }
      try{
      const u = new URL(req.url, 'http://localhost');
      if (req.headers.host !== `127.0.0.1:${server.address().port}`) {
        return json(res, 403, {error: 'Invalid host'});
      }
      const isStatic = ['/', '/app.js', '/preload.js'].includes(u.pathname);
      const supplied = req.headers['x-bridge-token'] || u.searchParams.get('token');
      if (!isStatic && supplied !== token) return json(res, 401, {error: 'Unauthorized'});

      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('X-Content-Type-Options', 'nosniff');

      if (req.method === 'GET' && isStatic) {
        let content = '';
        const js = u.pathname.endsWith('.js');
        if (u.pathname === '/preload.js') {
          const preload = join(process.env.USERPROFILE, '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js');
          if (existsSync(preload)) content = readFileSync(preload, 'utf8');
        } else {
          content = readFileSync(join(pluginDir, 'ui', js ? 'app.js' : 'index.html'), 'utf8');
        }
        res.writeHead(200, {
          'Content-Type': js ? 'application/javascript; charset=utf-8' : 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Security-Policy': CSP,
        });
        return res.end(content);
      }

      if (req.method === 'GET' && u.pathname === '/health') return json(res, 200, {ok: true, pid: process.pid, version: BRIDGE_VERSION});
      if (req.method !== 'POST' || !u.pathname.startsWith('/api/')) return json(res, 404, {error: 'Not found'});

      try {
        const data = await bodyJson(req, 256 * 1024);
        let out;
        switch (u.pathname.slice(5)) {
          case 'state':
            out = {...publicState(), runtime: status()};
            break;
          case 'status':
            out = status();
            break;
          case 'usage':
            out = usageLedger.query(data);
            break;
          case 'usage-clear':
            out = usageLedger.clear(data);
            break;
          case 'native-pin':
            out = sessions.pin(data);
            break;
          case 'native-transport-begin': {
            const deadline=Date.now()+20000;
            while(!busy && (activeLeases() || proxy.writeInProgress()) && Date.now()<deadline) await wait(25);
            if(busy || activeLeases() || proxy.writeInProgress())return json(res,409,{error:'模型通道正在更新，请稍后发送'});
            // The caller may have timed out while queued; never grant it an orphan lease.
            if (res.destroyed || res.socket?.destroyed) return;
            const lease = randomBytes(16).toString('hex');
            transportLeases.set(lease, Date.now()+30000);
            const trafficAgeMs = typeof data.sessionHash === 'string' ? proxy.sessionSeenAgo?.(data.sessionHash) ?? null : null;
            out = {lease, activeEndpoint:sharedEndpoint, endpointStale:proxy.hasPendingClobber(), clobberSeq:proxy.clobberSeq(), trafficAgeMs};
            break;
          }
          case 'native-transport-renew':
            activeLeases();
            if (transportLeases.has(data.lease)) transportLeases.set(data.lease, Date.now() + 30000);
            out = {renewed: transportLeases.has(data.lease)};
            break;
          case 'native-transport-write-begin': {
            // Must stay below the renderer's 5s transport RPC timeout.
            const writeDeadline = Date.now() + 4000;
            while (!busy && !data.lease && !activeLeases() && proxy.writeInProgress() && Date.now() < writeDeadline) {
              await wait(25);
            }
            activeLeases();
            if (busy || (data.lease ? !transportLeases.has(data.lease) : transportLeases.size > 0)) {
              throw new Error('模型通道正在更新，无法确认端点写入');
            }
            // A caller that already gave up must not leave a write window open.
            if (res.destroyed || res.socket?.destroyed) return;
            out = proxy.beginEndpointWrite();
            break;
          }
          case 'native-transport-write-end': {
            const closed = proxy.endEndpointWrite(data.writeId, data.success === true);
            if (closed && data.success === true) sharedEndpoint = proxy.url;
            out = {closed, clobberSeq:proxy.clobberSeq()};
            break;
          }
          case 'native-transport-check': {
            activeLeases();
            const valid = !busy && transportLeases.has(data.lease) && !proxy.writeInProgress();
            const seq = proxy.clobberSeq();
            if (valid && data.confirmedSeq === seq && proxy.acknowledgeClobber(seq)) {
              sharedEndpoint = proxy.url;
              if (reassertTimer) { clearTimeout(reassertTimer); reassertTimer = null; }
              // A send just verified the local route, so an earlier deferred background check is resolved.
              if (nativeState.maintenanceWarning) nativeState = {...nativeState, maintenanceWarning: ''};
            }
            out = {valid, clobberSeq: seq, endpointStale: proxy.hasPendingClobber(), activeEndpoint: sharedEndpoint};
            break;
          }
          case 'native-transport-end':
            activeLeases();
            if (transportLeases.has(data.lease) && [officialEndpoint, proxy.url].includes(data.activeEndpoint)) {
              sharedEndpoint = data.activeEndpoint;
            }
            transportLeases.delete(data.lease);
            out = {released:true};
            break;
          case 'native-can-park':
            out = {
              canPark: !busy&&activeLeases()<=1&&proxy.activeExternalStreams() === 0 && Date.now() - proxy.lastExternalAt() > 1500 && await renderersIdle(),
              activeExternalStreams: proxy.activeExternalStreams(),
            };
            break;
          case 'apply':
            resetAutoRetry();
            out = await apply();
            break;
          case 'detach':
            out = await detach();
            break;
          case 'save':
            out = saveProvider(data);
            await syncAfterConfigMutation(out);
            out.runtime = status();
            break;
          case 'remove':
            out = removeProvider(data.id);
            await syncAfterConfigMutation(out);
            out.runtime = status();
            break;
          case 'select':
            out = selectModels(data.selected, data.defaultModel);
            await syncAfterConfigMutation(out);
            out.runtime = status();
            break;
          case 'discover':
            out = await discover(data.id);
            break;
          case 'test':
            out = data.kind === 'stream' ? await testStream(data) : await testModel(data);
            break;
          case 'shutdown':
            if (data?.reason === 'upgrade' && data?.callerVersion && compareVersions(data.callerVersion, BRIDGE_VERSION) < 0) {
              json(res, 200, {ok: true, keptNewerDaemon: true});
              return;
            }
            if (nativeState.enabled || nativeState.attached) await detach();
            json(res, 200, {ok: true});
            setTimeout(stop, 200).unref();
            return;
          default:
            return json(res, 404, {error: 'Unknown operation'});
        }
        json(res, 200, out);
      } catch (e) {
        json(res, /正在刷新|仍活动|正在更新/.test(e.message)?409:400, {error: e.message});
      }
      }catch{json(res,500,{error:'本地管理请求失败'});}
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    managerUrl = `http://127.0.0.1:${server.address().port}`;
    atomicJson(runtimePath, {
      pid: process.pid,
      port: server.address().port,
      token,
      nativePort: proxy.port,
      started: new Date().toISOString(),
    });

    let attaching = false;
    const mount = async () => {
      if (attaching) return;
      attaching = true;
      let mountedSidebar = {mounted: 0};
      try {
        mountedSidebar = await mountSidebar(managerUrl + '/#token=' + token);
        sidebar = mountedSidebar;
        if (preferences().enabled && !busy) {
          const selected = load().selected;
          if (!selected.length) {
            if (nativeState.attached) await detach();
            resetAutoRetry();
            return;
          }
          if (Date.now() < nextAutoRetryAt) return;
          const {externalIds: expectedIds, executorIds, plannerIds} = resolveRoleModelIds(selected);
          const canParkIdle = proxy.activeExternalStreams() === 0 && Date.now() - proxy.lastExternalAt() > 2000;
          const inspection = await inspectNative(expectedIds, {parkIdle: canParkIdle, executorIds, plannerIds});
          if (!inspection.length || inspection.some(p => !p.signedIn)) return;
          const blocked = inspection.find(p => p.compatibility?.attachError ||
            ((executorIds.length + plannerIds.length > 0) && !p.compatibility?.orchestratorProvider && p.compatibility?.discovery === 'full'));
          if (blocked) throw new Error(blocked.compatibility?.attachError || '未定位到已授权角色的 Orchestrator provider，未修改端点');
          const needsApply = !nativeState.attached || inspection.some(p => !p.synced);
          if (needsApply) {
            await apply();
          } else {
            nativeState = {
              ...nativeState,
              parkedOfficial: inspection.every(p => p.activeEndpoint === officialEndpoint),
            };
          }
          resetAutoRetry();
        }
      } catch (e) {
        sidebar = mountedSidebar;
        if (preferences().enabled) {
          nativeState = {...nativeState, attached: false, error: e.message};
          autoRetryDelayMs = autoRetryDelayMs ? Math.min(autoRetryDelayMs * 2, 60000) : 15000;
          nextAutoRetryAt = Date.now() + autoRetryDelayMs;
        }
      } finally {
        attaching = false;
      }
    };

    await mount();
    for (const delay of [800, 2200, 4500]) {
      setTimeout(() => {
        if (!sidebar.mounted) void mount();
      }, delay).unref();
    }
    const timer = setInterval(mount, 6000);
    timer.unref();

    let stopping = false;
    async function stop() {
      if (stopping) return;
      stopping = true;
      try {
        if (nativeState.enabled || nativeState.attached) {
          if (busy || activeLeases() || proxy.activeExternalStreams()) throw new Error('模型通道仍活动');
          busy = true;
          try {
            await cancelEndpointReassert();
            await removeNativeEndpoint({officialEndpoint});
          } finally { busy = false; }
        } else await cancelEndpointReassert();
      } catch (error) {
        stopping = false;
        nativeState = {...nativeState, maintenanceWarning: '停止时官方连接未确认，已保留服务：' + error.message};
        resumeEndpointChecks();
        return;
      }
      clearInterval(timer);
      await proxy.close();
      usageLedger.flushSync();await flushNativeSignatures();
      server.closeAllConnections();
      server.close();
      releaseLock();
      process.exit(0);
    }
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
    console.log('Native Model Bridge listening on loopback');
  }
}
