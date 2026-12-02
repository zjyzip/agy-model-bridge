import {existsSync,lstatSync,readFileSync,readdirSync,mkdirSync,copyFileSync,rmSync} from 'node:fs';
import {resolve,parse,join,dirname,basename,sep} from 'node:path';
import {homedir,tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {root,readJson} from './store.mjs';
import {pluginDir,ensureRuntime} from './runtime.mjs';
import {targets,cdpEval} from './sidebar.mjs';

const PLUGIN_NAME = 'agy-model-bridge';
const ROOT_FILES = ['plugin.json','package.json','manage.mjs','launch.mjs','install.ps1','uninstall.ps1','README.md','SECURITY.md','LICENSE','.gitignore'];
const ROOT_DIRS = ['assets','docs','lib','sidecars','skills','test','ui'];
const KNOWN_DATA_FILES = new Set(['connections.json','runtime.json','native-settings.json','native-sessions.json','native-executor-sessions.json','native-slots.json','native-signatures.json','usage-ledger.json','daemon.lock']);
const normalized = path => {
  const value = resolve(path).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? value.toLowerCase() : value;
};
const isWithin = (parent, child) => normalized(parent) === normalized(child) || normalized(child).startsWith(normalized(parent) + sep);

export function assertSafePath(rawPath, label = '目录') {
  if (typeof rawPath !== 'string' || !rawPath.trim()) throw new Error(label + '不能为空');
  const full = resolve(rawPath.trim());
  const protectedPaths = [parse(full).root,homedir(),process.env.USERPROFILE,process.env.APPDATA,process.env.LOCALAPPDATA,tmpdir()].filter(Boolean);
  if (protectedPaths.some(path => normalized(path) === normalized(full))) throw new Error(label + '不能为磁盘根目录或系统用户目录');
  for (let path = full; ; path = dirname(path)) {
    try {
      if (lstatSync(path).isSymbolicLink()) throw new Error(label + '不能包含符号链接或目录联接');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (dirname(path) === path) break;
  }
  return full;
}

function readPluginIdentity(dir) {
  try {
    const manifest = join(dir, 'plugin.json'), stat = lstatSync(manifest);
    return stat.isFile() && !stat.isSymbolicLink() && JSON.parse(readFileSync(manifest, 'utf8').replace(/^\uFEFF/, '')).name === PLUGIN_NAME;
  } catch { return false; }
}

function assertNonOverlapping(a, b, message) {
  if (isWithin(a,b) || isWithin(b,a)) throw new Error(message);
}

function copyEntry(source, destination) {
  const stat = lstatSync(source);
  if (stat.isSymbolicLink() || /(?:\.(?:tmp|log)$|^\.DS_Store$|^Thumbs\.db$)/i.test(basename(source))) return;
  assertSafePath(destination, '写入路径');
  if (stat.isDirectory()) {
    mkdirSync(destination, {recursive: true});
    for (const name of readdirSync(source)) copyEntry(join(source,name), join(destination,name));
  } else if (stat.isFile()) {
    mkdirSync(dirname(destination), {recursive: true});
    copyFileSync(source,destination);
  }
}

function isConnectionRefused(error) {
  if (error?.cause?.code === 'ECONNREFUSED' || error?.code === 'ECONNREFUSED') return true;
  const sub = error?.cause?.errors;
  return Array.isArray(sub) && sub.length > 0 && sub.every(item => item?.code === 'ECONNREFUSED');
}

export async function stopBridgeRuntime({dataDir = root, fetchImpl = fetch, clearSidebar = null} = {}) {
  const data = assertSafePath(dataDir, '数据目录');
  const runtimeFile = join(data, 'runtime.json');
  assertSafePath(runtimeFile, '运行信息路径');
  const runtime = readJson(runtimeFile, null);
  if (!runtime) return {stopped: true, wasRunning: false};
  if (!Number.isInteger(runtime.port) || runtime.port < 1 || runtime.port > 65535 ||
      !Number.isInteger(runtime.pid) || typeof runtime.token !== 'string' || !runtime.token) {
    throw new Error('本地运行信息无效，已中止操作');
  }
  const url = `http://127.0.0.1:${runtime.port}`;
  const headers = {'X-Bridge-Token': runtime.token};
  const alive = async ({allowTransient = false} = {}) => {
    let response;
    try { response = await fetchImpl(url + '/health', {headers,signal:AbortSignal.timeout(2000)}); }
    catch (error) {
      if (isConnectionRefused(error)) return false;
      if (allowTransient) return true;
      throw new Error('无法确认本地服务运行状态，已中止操作');
    }
    if (!response.ok || (await response.json()).pid !== runtime.pid) throw new Error('本地服务身份未确认，已中止操作');
    return true;
  };
  if (!await alive()) return {stopped: true, wasRunning: false};
  try {
    if (clearSidebar) await clearSidebar();
    else if (normalized(data) === normalized(root)) {
      for (const target of await targets().catch(() => [])) {
        await cdpEval(target, '(()=>{window.__agyModelBridgeSidebar?.dispose?.();delete window.__agyModelBridgeSidebar;return true})()').catch(() => {});
      }
    }
  } catch { /* Sidebar cleanup must not prevent official endpoint recovery. */ }
  const recoveryError = '无法安全恢复官方端点，已中止更新或卸载，请先结束活跃会话后重试';
  let shutdownResponse;
  try {
    shutdownResponse = await fetchImpl(url + '/api/shutdown', {
      method: 'POST', headers: {...headers,'Content-Type':'application/json'},
      body: '{}', signal: AbortSignal.timeout(20000),
    });
  } catch (error) {
    if (isConnectionRefused(error)) return {stopped: true, wasRunning: true};
    if (await alive({allowTransient: true})) throw new Error(recoveryError);
    return {stopped: true, wasRunning: true};
  }
  if (!shutdownResponse.ok) throw new Error(recoveryError);
  for (let attempt = 0; attempt < 30; attempt++) {
    await delay(100);
    if (!await alive({allowTransient: true})) return {stopped: true, wasRunning: true};
  }
  throw new Error('本地服务未能按时退出，已中止操作');
}

export async function installPluginFiles({sourceDir, targetDir, dataDir = root, noStart = false, stopFn = stopBridgeRuntime, startFn = null}) {
  const src = assertSafePath(sourceDir, '源目录'), dst = assertSafePath(targetDir, '安装目录');
  const data = assertSafePath(dataDir, '数据目录');
  if (!readPluginIdentity(src)) throw new Error('源目录不是有效的 agy-model-bridge 插件目录');
  assertNonOverlapping(dst,data,'安装目录与数据目录不能重叠');
  const inPlace = normalized(src) === normalized(dst);
  if (!inPlace) {
    assertNonOverlapping(src,dst,'安装目录与源目录不能互相嵌套');
    if (existsSync(dst)) {
      if (!lstatSync(dst).isDirectory() || (readdirSync(dst).length && !readPluginIdentity(dst))) {
        throw new Error('目标目录已存在且不是 agy-model-bridge 插件，拒绝覆盖');
      }
      if (!noStart) await stopFn({dataDir: data});
    }
    mkdirSync(dst, {recursive: true});
    for (const name of [...ROOT_FILES,...ROOT_DIRS]) {
      const source = join(src,name);
      if (existsSync(source)) copyEntry(source,join(dst,name));
    }
  }
  if (!noStart) {
    if (startFn) await startFn({targetDir: dst, dataDir: data});
    else if (normalized(dst) === normalized(pluginDir) && normalized(data) === normalized(root)) await ensureRuntime();
    else {
      const child = spawnSync(process.execPath, [join(dst,'manage.mjs'),'install'], {
        env: {...process.env,AGY_MODEL_BRIDGE_TEST_ROOT:data}, stdio:'inherit', windowsHide:true,
      });
      if (child.error || child.status !== 0) throw new Error('文件已安装，但本地服务启动失败，请检查环境后重试');
    }
  }
  return {installed: true, targetDir: dst, inPlace};
}

function validatePurgeDirectory(data) {
  if (!lstatSync(data).isDirectory()) throw new Error('数据目录不是普通目录，拒绝清理');
  const entries = readdirSync(data, {withFileTypes: true});
  if (!entries.length && basename(data).toLowerCase() !== PLUGIN_NAME) throw new Error('空数据目录身份未确认，拒绝清理');
  const temporary = /^(?:connections|runtime|native-settings|native-sessions|native-executor-sessions|native-slots|native-signatures|usage-ledger)\.json\.[0-9a-f-]+\.tmp$/i;
  if (entries.some(entry => !entry.isFile() || entry.isSymbolicLink() ||
      (!KNOWN_DATA_FILES.has(entry.name) && !temporary.test(entry.name)))) {
    throw new Error('数据目录包含未知文件或子目录，拒绝清理');
  }
}

export async function uninstallPlugin({targetDir, dataDir = root, purgeData = false, stopFn = stopBridgeRuntime}) {
  const dst = assertSafePath(targetDir, '安装目录'), data = assertSafePath(dataDir, '数据目录');
  assertNonOverlapping(dst,data,'安装目录与数据目录不能重叠');
  if (existsSync(dst) && (!lstatSync(dst).isDirectory() || !readPluginIdentity(dst))) {
    throw new Error('目标目录不是 agy-model-bridge 插件，拒绝删除');
  }
  if (purgeData && existsSync(data)) validatePurgeDirectory(data);
  await stopFn({dataDir: data});
  if (existsSync(dst)) {
    if (isWithin(dst,process.cwd())) process.chdir(dirname(dst));
    try { rmSync(dst, {recursive: true,force: false,maxRetries: 2,retryDelay: 100}); }
    catch (error) {
      if (['EBUSY','EPERM','EACCES'].includes(error.code)) {
        throw new Error('插件目录仍被 Antigravity 托管进程占用。请先在 Antigravity 的 Customizations -> Plugins 中关闭“第三方模型”（或先退出 Antigravity），再重新执行卸载。');
      }
      throw error;
    }
  }
  if (purgeData && existsSync(data)) {
    if (isWithin(data,process.cwd())) process.chdir(dirname(data));
    rmSync(data, {recursive: true,force: false});
  }
  return {uninstalled: true, targetDir: dst, dataPurged: Boolean(purgeData)};
}
