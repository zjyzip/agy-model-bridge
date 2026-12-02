import {join} from 'node:path';
import {homedir} from 'node:os';
import {ensureRuntime,pluginDir} from './lib/runtime.mjs';
import {root} from './lib/store.mjs';
import {installPluginFiles,uninstallPlugin,stopBridgeRuntime} from './lib/installer.mjs';

const action = process.argv[2] || 'status';
function fileOptions(command) {
  const options = {sourceDir:pluginDir,targetDir:join(homedir(),'.gemini','config','plugins','agy-model-bridge'),dataDir:root};
  const values = {'--source':'sourceDir','--target':'targetDir','--data-dir':'dataDir'};
  const switches = command === 'setup' ? {'--no-start':'noStart'} : {'--purge-data':'purgeData'};
  for (let i = 3; i < process.argv.length; i++) {
    const flag = process.argv[i];
    if (switches[flag]) options[switches[flag]] = true;
    else if (values[flag] && !(command === 'uninstall' && flag === '--source')) {
      const value = process.argv[++i];
      if (!value || value.startsWith('--')) throw new Error('缺少参数值：' + flag);
      options[values[flag]] = value;
    } else throw new Error('不支持的参数：' + flag);
  }
  return options;
}

try {
  if (action === 'setup') {
    const result = await installPluginFiles(fileOptions(action));
    console.log('插件文件已安装至：' + result.targetDir);
    console.log('请在 Antigravity 的 Customizations -> Plugins 中确认“第三方模型”已启用。');
  } else if (action === 'uninstall') {
    const result = await uninstallPlugin(fileOptions(action));
    console.log(result.dataPurged ? '插件和指定本地数据已删除。' : '插件已卸载，本地连接与统计数据已保留。');
  } else if (action === 'install') {
    await ensureRuntime();
    console.log('本地原生模型适配器已启动，侧栏“模型连接”会自动挂载。');
  } else if (action === 'stop') {
    const result = await stopBridgeRuntime();
    console.log(result.wasRunning ? '官方模型端点已恢复，本插件服务已停止。' : '本地服务未运行。');
  } else if (['status','apply','detach'].includes(action)) {
    const runtime = await ensureRuntime();
    const response = await fetch(`http://127.0.0.1:${runtime.port}/api/${action}`, {
      method:'POST',headers:{'X-Bridge-Token':runtime.token,'Content-Type':'application/json'},
      body:'{}',signal:AbortSignal.timeout(40000),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '操作失败');
    console.log(JSON.stringify(data,null,2));
  } else throw new Error('使用 node manage.mjs setup | install | status | apply | detach | stop | uninstall');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
