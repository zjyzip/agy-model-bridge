import {existsSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {root,readJson,atomicJson} from './store.mjs';

export const BRIDGE_VERSION = '1.4.4';
export const pluginDir = dirname(dirname(fileURLToPath(import.meta.url)));
export const runtimePath = join(root, 'runtime.json');

export function compareVersions(a, b) {
  const pa = String(a || '0').split('.').map(x => parseInt(x, 10) || 0);
  const pb = String(b || '0').split('.').map(x => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

export function desiredBridgeVersion() {
  return readJson(join(pluginDir, 'plugin.json'), null)?.version || BRIDGE_VERSION;
}

function nodeRuntime() {
  const node = join(process.env.ProgramFiles || 'C:/Program Files', 'nodejs', 'node.exe');
  if (existsSync(node)) return node;
  if (/(?:^|[/\\])node(?:\.exe)?$/i.test(process.execPath)) return process.execPath;
  throw new Error('需要安装 Node.js 22+ 才能运行本地模型适配器');
}

async function inspectRuntime(r) {
  if (!r?.port || !r?.token) return {alive: false, current: false};
  try {
    const response = await fetch(`http://127.0.0.1:${r.port}/health`, {
      headers: {'X-Bridge-Token': r.token},
      signal: AbortSignal.timeout(1000),
    });
    if (!response.ok) return {alive: false, current: false};
    const d = await response.json();
    const alive = d.pid === r.pid;
    const target = desiredBridgeVersion();
    return {alive, current: alive && compareVersions(d.version, target) >= 0};
  } catch {
    return {alive: false, current: false};
  }
}

async function stopStaleRuntime(r) {
  const settingsFile = join(root, 'native-settings.json');
  const wasEnabled = Boolean(readJson(settingsFile, {enabled: false})?.enabled);
  try {
    const shutdown=await fetch(`http://127.0.0.1:${r.port}/api/shutdown`, {
      method: 'POST',
      headers: {'X-Bridge-Token': r.token, 'Content-Type': 'application/json'},
      body: JSON.stringify({reason: 'upgrade', callerVersion: desiredBridgeVersion()}),
      signal: AbortSignal.timeout(15000),
    });
    if(!shutdown.ok)throw new Error('旧服务尚有活动会话或恢复未确认，暂未更新');
  } catch(error) {if((await inspectRuntime(r)).alive)throw error;}
  for (let i = 0; i < 40; i++) {
    await new Promise(resolve => setTimeout(resolve, 100));
    const check = await inspectRuntime(r);
    if (!check.alive) break;
  }
  if((await inspectRuntime(r)).alive)throw new Error('旧服务停止未确认，未启动第二个守护进程');
  if (wasEnabled) {
    atomicJson(settingsFile, {enabled: true});
  }
}

let ensuring=null;
export function ensureRuntime(){
  if(!ensuring)ensuring=startRuntime().finally(()=>{ensuring=null;});
  return ensuring;
}
async function startRuntime() {
  const current = readJson(runtimePath, null);
  const check = await inspectRuntime(current);
  if (check.alive && check.current) return current;
  if (check.alive && !check.current) {
    await stopStaleRuntime(current);
  }

  const env = {...process.env};
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ANTIGRAVITY_SIDECAR_WEB_PORT;
  delete env.ANTIGRAVITY_SIDECAR_UI_TOKEN;

  const child = spawn(nodeRuntime(), [join(pluginDir, 'sidecars', 'manager', 'main.mjs'), '--daemon'], {
    env,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  child.unref();

  for (let i = 0; i < 70; i++) {
    await new Promise(r => setTimeout(r, 150));
    const next = readJson(runtimePath, null);
    const nextCheck = await inspectRuntime(next);
    if (nextCheck.alive && nextCheck.current) return next;
  }
  throw new Error('本地模型管理服务启动超时');
}
