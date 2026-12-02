import {createServer} from 'node:http';
import {readFileSync,mkdirSync,existsSync,unlinkSync,openSync,closeSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {root,publicState,saveProvider,removeProvider,selectModels,atomicJson,load,readJson} from '../../lib/store.mjs';
import {discover,testModel,testStream} from '../../lib/provider.mjs';
import {bodyJson,json} from '../../lib/gateway.mjs';
import {BRIDGE_VERSION,pluginDir,runtimePath,ensureRuntime,compareVersions,desiredBridgeVersion} from '../../lib/runtime.mjs';
import {mountSidebar} from '../../lib/sidebar.mjs';
import {startNativeProxy} from '../../lib/native-proxy.mjs';
import {
  applyNativeEndpoint,
  removeNativeEndpoint,
  installNativeHooks,
  inspectNative,
  resolveOfficialEndpoint,
  resolveRoleModelIds,
} from '../../lib/native-host.mjs';
import {NativeSessions} from '../../lib/native-sessions.mjs';
import {idFor} from '../../lib/native-protocol.mjs';
import {UsageLedger} from '../../lib/usage-stats.mjs';

const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'";
const sidecarPort = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0);
const sidecarToken = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '';

export function createSidecarProxyServer({token = sidecarToken, getRuntime = ensureRuntime} = {}) {
  return createServer(async (req, res) => {
    try {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      const supplied = req.headers['x-sidecar-token'] || u.searchParams.get('token');
      const authorized = u.pathname === '/preload.js' || !token || supplied === token;
      if (req.method !== 'GET' && !authorized) {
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
      res.writeHead(upstream.status, {
        'Content-Type': upstream.headers.get('content-type') || 'text/plain',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(Buffer.from(await upstream.arrayBuffer()));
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
    const supervise = async () => {
      await ensureRuntime();
      if (compareVersions(desiredBridgeVersion(), BRIDGE_VERSION) > 0) {
        process.exit(0);
      }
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
    try {
      const fd = openSync(lock, 'wx');
      closeSync(fd);
    } catch {
      const old = readJson(runtimePath, null);
      if (old) {
        try {
          const response = await fetch(`http://127.0.0.1:${old.port}/health`, {
            headers: {'X-Bridge-Token': old.token},
            signal: AbortSignal.timeout(1200),
          });
          if (response.ok) {
            const d = await response.json();
            if (d.version === BRIDGE_VERSION) process.exit(0);
          }
        } catch {}
      }
      try {
        unlinkSync(lock);
      } catch {}
      const fd = openSync(lock, 'wx');
      closeSync(fd);
    }

    const token = randomBytes(32).toString('hex');
    const records = [];
    const usageLedger = new UsageLedger();
    const sessions = new NativeSessions();
    const corsOrigins = new Set();
    let nativeState = {enabled: false, attached: false, modelCount: 0, error: '', pages: []};
    let sidebar = {mounted: 0};
    let busy = false;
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
    const proxy = await startNativeProxy({sessions, onRecord: record, upstream: officialEndpoint});

    async function apply() {
      if (busy) throw new Error('正在刷新原生模型，请稍候');
      const selected = load().selected;
      if (!selected.length) return detach();
      busy = true;
      let endpointApplied = false;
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
        nativeState = {
          enabled: true,
          attached: true,
          parkedOfficial: hookRes.every(h => !h?.activeEndpoint || h.activeEndpoint === officialEndpoint),
          officialEndpoint,
          modelCount: result.pages[0]?.imported?.length || 0,
          error: '',
          pages: result.pages.map(p => ({origin: p.origin, modelCount: p.modelCount, imported: p.imported, compatibility: p.compatibility})),
        };
        atomicJson(join(root, 'native-settings.json'), {enabled: true});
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
      }
    }

    async function detach() {
      if (busy) throw new Error('模型连接正在更新');
      busy = true;
      try {
        await removeNativeEndpoint({officialEndpoint});
        nativeState = {enabled: false, attached: false, parkedOfficial: true, officialEndpoint, modelCount: 0, error: '', pages: []};
        atomicJson(join(root, 'native-settings.json'), {enabled: false});
        resetAutoRetry();
        return nativeState;
      } finally {
        busy = false;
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
      ...totals,
    });

    const server = createServer(async (req, res) => {
      const origin = req.headers.origin;
      if (origin && corsOrigins.has(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Bridge-Token');
        res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(origin && corsOrigins.has(origin) ? 204 : 403);
        return res.end();
      }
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
          case 'native-can-park':
            out = {
              canPark: proxy.activeExternalStreams() === 0 && Date.now() - proxy.lastExternalAt() > 1500,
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
        json(res, 400, {error: e.message});
      }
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
        mountedSidebar = await mountSidebar(managerUrl + '/?token=' + token);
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
              parkedOfficial: inspection.every(p => !p.activeEndpoint || p.activeEndpoint === officialEndpoint),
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
      clearInterval(timer);
      if (nativeState.enabled || nativeState.attached) {
        try {
          await removeNativeEndpoint({officialEndpoint});
        } catch {}
      }
      await proxy.close();
      usageLedger.flushSync();
      server.closeAllConnections();
      server.close();
      try {
        unlinkSync(lock);
      } catch {}
      process.exit(0);
    }
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
    console.log('Native Model Bridge listening on loopback');
  }
}
