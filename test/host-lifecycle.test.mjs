import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,existsSync,symlinkSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {tmpdir,homedir} from 'node:os';
import {join,parse} from 'node:path';
import {createContext,runInContext} from 'node:vm';

const temp = mkdtempSync(join(tmpdir(),'agy-host-lifecycle-'));
process.env.AGY_MODEL_BRIDGE_TEST_ROOT = join(temp,'data');
const {applyNativeEndpoint,removeNativeEndpoint,inspectNative,installNativeHooks} = await import('../lib/native-host.mjs');
const {HOOK_VERSION} = await import('../lib/native-request-hooks.mjs');
const {targets:rendererTargets,cdpEvalWithBindings} = await import('../lib/sidebar.mjs');
const {pluginDir} = await import('../lib/runtime.mjs');
const {installPluginFiles,uninstallPlugin,assertSafePath,stopBridgeRuntime} = await import('../lib/installer.mjs');
const official = 'https://daily-cloudcode-pa.googleapis.com', local = 'http://127.0.0.1:2/native/mock';

function pageFixture({failEnumeration = false, protocolError = null, origin = 'https://127.0.0.1:12345', appVersion = '2.37.0', hasSidebar = true} = {}) {
  const context = createContext({setTimeout,clearTimeout,setInterval,clearInterval,AbortSignal,Response,URL});
  runInContext(`
    var location={origin:${JSON.stringify(origin)}};
    var endpoint=${JSON.stringify(official)}, mutations=[];
    var base={clientModelConfigs:[{modelId:'official',label:'Official',modelOrAlias:{choice:{case:'model',value:1400}}}]};
    var state={userStatus:{email:'test@example.invalid',userTier:{id:'official'},cascadeModelConfigData:base}};
    var subscriptions=new Set;
    var loaded=Symbol('loaded');state.userStatus[loaded]=true;Object.freeze(state.userStatus);
    const nativeSlice={name:'userStatus',reducer(previous,action){
      if(JSON.stringify(previous)===JSON.stringify(action.payload))return previous;
      action.payload[loaded]=true;return Object.freeze(action.payload)
    },actions:{setUserStatus:Object.assign(payload=>({type:'userStatus/setUserStatus',payload}),{type:'userStatus/setUserStatus'})}};
    var store={getState:()=>state,subscribe:f=>{subscriptions.add(f);return()=>subscriptions.delete(f)},dispatch:a=>{mutations.push('dispatch');state={userStatus:nativeSlice.reducer(state.userStatus,a)};for(const f of subscriptions)f()}};
    var client={setCloudCodeURL:async v=>{endpoint=v.url;mutations.push(v.url)},getCascadeModelConfigData:async()=>endpoint.startsWith('http:')?{...base,clientModelConfigs:[...base.clientModelConfigs,{modelId:'agy-native-test',label:'External',modelOrAlias:{choice:{case:'model',value:2201}}}]}:base};
    var core={authService:{_lsClient:client},cloudCodeService:{getAvailableModels:async()=>({models:endpoint.startsWith('http:')?{official:{},'agy-native-test':{}}:{official:{}}})}};
    var anchor={__reactFiber$test:{tag:10,memoizedProps:{value:{core}},return:{tag:10,memoizedProps:{value:{store}},return:null}}};
    var sidebarVisible=${JSON.stringify(hasSidebar)};
    var document={querySelectorAll:()=>[anchor],querySelector:selector=>selector==='[data-testid="sidebar-navigation-items"]'&&sidebarVisible?anchor:null};var window=globalThis;
    var __APP_CONFIG__={appVersion:${JSON.stringify(appVersion)}};
    const modelCache=new WeakMap;
    function cacheEntry(service){var e=modelCache.get(service);e||(e={},modelCache.set(service,e));return e}
    function loadModels(service){var e=cacheEntry(service);if(e.result&&Date.now()-e.result.fetchedAtMs<3e5)return Promise.resolve(e.result.response);e.inFlight||(e.inFlight=service.getAvailableModels().then(response=>{e.result={response,fetchedAtMs:Date.now()};return response}).finally(()=>{e.inFlight=undefined}));return e.inFlight}
  `,context);
  return {context,origin,failEnumeration,protocolError,enumerations:0};
}

async function mockCdp(fixtures,run,extraTargets = []) {
  const savedFetch=globalThis.fetch,savedWebSocket=globalThis.WebSocket,savedAppData=process.env.APPDATA;
  process.env.APPDATA=temp;
  mkdirSync(join(temp,'Antigravity'),{recursive:true});
  writeFileSync(join(temp,'Antigravity','DevToolsActivePort'),'12345\n');
  const targets=[...fixtures.map((f,i)=>({id:String(i),type:'page',url:f.origin,webSocketDebuggerUrl:'ws://test/'+i})),...extraTargets];
  globalThis.fetch=async url=>{assert.match(String(url),/^http:\/\/127\.0\.0\.1:12345\/json\/list$/);return new Response(JSON.stringify(targets))};
  globalThis.WebSocket=class extends EventTarget {
    constructor(url){super();this.fixture=fixtures[Number(url.split('/').at(-1))];queueMicrotask(()=>this.dispatchEvent(new Event('open')))}
    send(text){const request=JSON.parse(text);queueMicrotask(async()=>{
      let result,error;
      if(request.method==='Runtime.globalLexicalScopeNames') {
        this.fixture.enumerations++;
        if(this.fixture.protocolError)error=this.fixture.protocolError;
        else if(this.fixture.failEnumeration)error={message:'enumeration unavailable'};
        else result={names:['nativeSlice','modelCache']};
      } else {
        try {result={result:{value:await runInContext(request.params.expression,this.fixture.context)}}}
        catch(exception){result={exceptionDetails:{exception:{description:exception.stack}}}}
      }
      this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({id:request.id,result,error})}));
    })}
    close(){this.dispatchEvent(new Event('close'))}
  };
  try {await run(targets)} finally {
    globalThis.fetch=savedFetch;globalThis.WebSocket=savedWebSocket;
    if(savedAppData===undefined)delete process.env.APPDATA;else process.env.APPDATA=savedAppData;
  }
}

test.after(()=>rmSync(temp,{recursive:true,force:true}));

test('window discovery accepts HTTP and HTTPS loopback pages while excluding remote, credentialed and non-page targets',async()=>{
  const detachedSidebarAttachedBridge=pageFixture({origin:'http://127.0.0.1:12348',appVersion:'2.40.0',hasSidebar:false});
  runInContext(`window.__agyNativeModelHooks={version:${HOOK_VERSION}}`,detachedSidebarAttachedBridge.context);
  const fixtures=[
    pageFixture(),
    pageFixture({origin:'http://127.0.0.1:12346',appVersion:'2.40.0'}),
    pageFixture({origin:'http://127.0.0.1:12347',appVersion:'',hasSidebar:false}),
    pageFixture({origin:'http://127.0.0.1:12349',appVersion:'   ',hasSidebar:true}),
    detachedSidebarAttachedBridge,
  ];
  const excluded=[
    {type:'page',url:'https://remote.example/'},
    {type:'page',url:'http://127.0.0.1.evil.example/'},
    {type:'page',url:'http://127.0.0.1@remote.example/'},
    {type:'page',url:'http://user:password@127.0.0.1:12346/'},
    {type:'page',url:'file:///C:/app/index.html'},
    {type:'page',url:'data:text/html,loading'},
    {type:'page',url:'plugin://agy-model-bridge--manager-12346/'},
    {type:'page',url:'ws://127.0.0.1:12346/'},
    {type:'page',url:'invalid url'},
    {type:'iframe',url:'http://127.0.0.1:12346/'},
  ].map((t,i)=>({...t,id:'excluded-'+i}));
  await mockCdp(fixtures,async()=>assert.deepEqual((await rendererTargets()).map(t=>t.id),['0','1','4']),excluded);
});

test('collapsed sidebar after attachment still restores official endpoint, disposes hooks/keepers and cleans directory on pause, while non-closed enumeration faults fail closed',async()=>{
  const fixture=pageFixture({origin:'http://127.0.0.1:12350',appVersion:'2.40.0',hasSidebar:true});
  await mockCdp([fixture],async()=>{
    const options={externalIds:['agy-native-test'],executorIds:[],plannerIds:[],officialEndpoint:official,allowPark:false};
    await applyNativeEndpoint(local,options);
    await installNativeHooks({managerUrl:'http://127.0.0.1:1',managerToken:'t',nativeUrl:local,officialEndpoint:official,externalIds:['agy-native-test'],executorIds:[],plannerIds:[],allowPark:false});
    assert.equal(runInContext('endpoint',fixture.context),local);
    assert.equal(runInContext('window.__agyNativeModelHooks?.version',fixture.context),HOOK_VERSION);
    assert.equal(runInContext('!!window.__agyNativeModelKeeper',fixture.context),true);
    // Collapse / unmount native sidebar DOM after attachment:
    runInContext('sidebarVisible=false',fixture.context);
    const paused=await removeNativeEndpoint({officialEndpoint:official});
    assert.equal(paused.pages.length,1);
    assert.equal(paused.pages[0].restored,true);
    assert.equal(runInContext('endpoint',fixture.context),official);
    assert.equal(runInContext('!!window.__agyNativeModelHooks',fixture.context),false);
    assert.equal(runInContext('!!window.__agyNativeModelKeeper',fixture.context),false);
    assert.equal(runInContext('state.userStatus.cascadeModelConfigData.clientModelConfigs.length',fixture.context),1);
  });
  // Distinguish closed client (ECONNREFUSED -> empty pages) vs active enumeration fault (Timeout / HTTP 500 -> fail closed):
  const savedFetch=globalThis.fetch,savedAppData=process.env.APPDATA;
  process.env.APPDATA=temp;
  mkdirSync(join(temp,'Antigravity'),{recursive:true});
  writeFileSync(join(temp,'Antigravity','DevToolsActivePort'),'12345\n');
  try{
    globalThis.fetch=async()=>{throw Object.assign(new TypeError('fetch failed'),{cause:{code:'ECONNREFUSED'}})};
    assert.deepEqual(await removeNativeEndpoint({officialEndpoint:official}),{pages:[],requested:[]});
    globalThis.fetch=async()=>{throw new DOMException('The operation was aborted','TimeoutError')};
    await assert.rejects(removeNativeEndpoint({officialEndpoint:official}),/无法枚举宿主窗口/);
    globalThis.fetch=async()=>Response.json([],{status:500});
    await assert.rejects(removeNativeEndpoint({officialEndpoint:official}),/HTTP 500/);
    globalThis.fetch=async()=>Response.json([{type:'page',id:'lost',url:'http://127.0.0.1:12350/'}]);
    await assert.rejects(removeNativeEndpoint({officialEndpoint:official}),/未能确认/);
    globalThis.fetch=async()=>Response.json([]);
    assert.deepEqual(await removeNativeEndpoint({officialEndpoint:official}),{pages:[],requested:[]});
  }finally{
    globalThis.fetch=savedFetch;
    if(savedAppData===undefined)delete process.env.APPDATA;else process.env.APPDATA=savedAppData;
  }
});

for(const [origin,appVersion] of [['https://127.0.0.1:12345','2.37.0'],['http://127.0.0.1:12346','2.40.0']])test(`actual host CDP scripts attach repeatedly and clear frozen native models on pause (${appVersion}, ${new URL(origin).protocol})`,async()=>{
  const fixture=pageFixture({origin,appVersion});
  await mockCdp([fixture],async()=>{
    const options={externalIds:['agy-native-test'],executorIds:[],plannerIds:[],officialEndpoint:official,allowPark:true};
    const first=await applyNativeEndpoint(local,options);
    assert.equal(first.pages[0].imported.length,1);
    assert.equal(first.pages[0].compatibility.modelCache,'modelCache');
    assert.equal(first.pages[0].compatibility.appVersion,appVersion);
    assert.equal(first.pages[0].origin,origin);
    assert.equal(runInContext('endpoint',fixture.context),official);
    await applyNativeEndpoint(local,options);
    assert.equal(runInContext('state.userStatus.cascadeModelConfigData.clientModelConfigs.length',fixture.context),2);
    const inspected=await inspectNative(['agy-native-test'],{executorIds:[],plannerIds:[]});
    assert.equal(inspected[0].signedIn,true);
    const paused=await removeNativeEndpoint({officialEndpoint:official});
    assert.equal(paused.pages[0].restored,true);
    assert.equal(runInContext('state.userStatus.cascadeModelConfigData.clientModelConfigs.length',fixture.context),1);
    assert.equal(runInContext('!!window.__agyNativeModelKeeper',fixture.context),false);
  });
});

test('restore reaches all windows before a directory or lexical-enumeration failure',async()=>{
  const broken=pageFixture({failEnumeration:true}),healthy=pageFixture();
  for(const f of [broken,healthy])runInContext(`endpoint=${JSON.stringify(local)}`,f.context);
  await mockCdp([broken,healthy],async()=>{
    await assert.rejects(removeNativeEndpoint({officialEndpoint:official}),/部分窗口恢复未完成/);
    assert.equal(runInContext('endpoint',broken.context),official);
    assert.equal(runInContext('endpoint',healthy.context),official);
    assert.equal(runInContext('mutations.includes("dispatch")',healthy.context),true);
  });
});

test('CDP binding injection preserves placeholder text inside user-supplied strings',async()=>{
  const fixture=pageFixture();
  await mockCdp([fixture],async targets=>{
    const result=await cdpEvalWithBindings(targets[0],`({names:__AGY_RENDERER_BINDINGS__,literal:'__AGY_RENDERER_BINDINGS__'})`);
    assert.equal(result.literal,'__AGY_RENDERER_BINDINGS__');
    assert.equal(result.names[0],'nativeSlice');
  });
});


test('untouched preflight failure skips rollback scans and preserves the original error',async()=>{
  const fixture=pageFixture();
  runInContext('loadModels=function(){}',fixture.context);
  await mockCdp([fixture],async()=>{
    await assert.rejects(applyNativeEndpoint(local,{externalIds:['agy-native-test'],executorIds:[],plannerIds:[],officialEndpoint:official}),error=>{
      assert.match(error.message,/缓存调用关系/);
      assert.doesNotMatch(error.message,/未全部确认|__AGY_UNTOUCHED__/);
      return true;
    });
    assert.equal(fixture.enumerations,1);
    assert.equal(runInContext('endpoint',fixture.context),official);
    assert.equal(runInContext('mutations.length',fixture.context),0);
  });
});

test('partial multi-window attachment rolls back earlier windows after untouched preflight failure',async()=>{
  const healthy=pageFixture(),broken=pageFixture();
  runInContext('loadModels=function(){}',broken.context);
  await mockCdp([healthy,broken],async()=>{
    await assert.rejects(applyNativeEndpoint(local,{externalIds:['agy-native-test'],executorIds:[],plannerIds:[],officialEndpoint:official}),/缓存调用关系/);
    assert.equal(runInContext('endpoint',healthy.context),official);
    assert.equal(runInContext('endpoint',broken.context),official);
    assert.equal(runInContext('state.userStatus.cascadeModelConfigData.clientModelConfigs.length',healthy.context),1);
    assert.equal(runInContext('!!window.__agyNativeModelKeeper',healthy.context),false);
    assert.equal(healthy.enumerations,1);
    assert.equal(runInContext('mutations.length',healthy.context),0);
  });
});

test('preflight failure preserves previously attached windows and their transport',async()=>{
  const fixture=pageFixture();
  await mockCdp([fixture],async()=>{
    const options={externalIds:['agy-native-test'],executorIds:[],plannerIds:[],officialEndpoint:official};
    await applyNativeEndpoint(local,options);
    assert.equal(runInContext('!!window.__agyNativeModelKeeper',fixture.context),true);
    runInContext('loadModels=function(){}',fixture.context);
    await assert.rejects(applyNativeEndpoint(local,options),/缓存调用关系/);
    assert.equal(runInContext('endpoint',fixture.context),official);
    assert.equal(runInContext('!!window.__agyNativeModelKeeper',fixture.context),true);
    assert.equal(fixture.enumerations,3);
  });
});

test('CDP distinguishes context resets from unsupported methods and keeps only the first detail line',async()=>{
  for(const [code,pattern] of [[-32000,/原生调试接口调用失败.*Execution context was destroyed/],[-32601,/原生调试接口不支持.*Runtime.globalLexicalScopeNames/]]){
    const fixture=pageFixture({protocolError:{code,message:'Execution context was destroyed\nprivate stack detail'}});
    await mockCdp([fixture],async targets=>{
      await assert.rejects(cdpEvalWithBindings(targets[0],'true'),error=>{
        assert.match(error.message,pattern);
        assert.doesNotMatch(error.message,/private stack detail|\n/);
        return true;
      });
    });
  }
});


test('actual manager mount backs off blocked discovery while keeping sidebar and manual retry available',async()=>{
  const source=readFileSync(new URL('../sidecars/manager/main.mjs',import.meta.url),'utf8');
  const retryState=source.slice(source.indexOf('    let nextAutoRetryAt'),source.indexOf('    const preferences'));
  const mountSource=source.slice(source.indexOf('    let attaching = false;'),source.indexOf('    await mount();'));
  assert.ok(retryState.includes('resetAutoRetry'));
  assert.ok(mountSource.includes('nextAutoRetryAt'));
  let now=0,failSidebar=false;
  let inspection=[{signedIn:true,synced:false,compatibility:{attachError:'blocked cache relation'}}];
  const calls={sidebar:0,inspect:0,apply:0};
  const context=createContext({
    Date:{now:()=>now}, officialEndpoint:official,
    managerUrl:'http://127.0.0.1:1',token:'synthetic',
    preferences:()=>({enabled:true}),load:()=>({selected:[{}]}),
    mountSidebar:async()=>{calls.sidebar++;if(failSidebar)throw Error('sidebar unavailable');return {mounted:1}},
    inspectNative:async()=>{calls.inspect++;return inspection},
    apply:async()=>{calls.apply++},detach:async()=>{},
    resolveRoleModelIds:()=>({externalIds:['agy-native-test'],executorIds:[],plannerIds:[]}),
    proxy:{activeExternalStreams:()=>0,lastExternalAt:()=>-10000},
  });
  runInContext(`let busy=false,sidebar={mounted:0},nativeState={attached:false};${retryState}${mountSource}`,context);
  const mount=()=>runInContext('mount()',context);
  const value=expression=>runInContext(expression,context);
  await mount();
  assert.equal(value('sidebar.mounted'),1);
  assert.equal(value('autoRetryDelayMs'),15000);
  assert.equal(calls.inspect,1);
  assert.equal(calls.apply,0,'blocked inspection must not trigger a second full discovery');
  now=6000;await mount();
  assert.equal(calls.sidebar,2);
  assert.equal(calls.inspect,1,'cooldown skips inspection, not sidebar maintenance');
  for(const [time,delay] of [[15000,30000],[45000,60000],[105000,60000]]){
    now=time;await mount();assert.equal(value('autoRetryDelayMs'),delay);
  }
  inspection=[{signedIn:true,synced:true,activeEndpoint:official,compatibility:{attachError:null}}];
  runInContext('resetAutoRetry();nativeState.attached=true',context);
  await mount();
  assert.equal(value('nativeState.parkedOfficial'),true);
  inspection[0].activeEndpoint=null;
  await mount();
  assert.equal(value('nativeState.parkedOfficial'),false,'an unknown endpoint is not a confirmed recovery');
  assert.equal(value('nextAutoRetryAt'),0);
  assert.equal(value('autoRetryDelayMs'),0);
  inspection=[{signedIn:false}];
  await mount();
  assert.equal(value('autoRetryDelayMs'),0,'signed-out state does not enter backoff');
  failSidebar=true;await mount();
  assert.equal(value('sidebar.mounted'),0,'only an actual sidebar mount failure clears the sidebar count');
});


test('open-source metadata and PowerShell entrypoints are valid without changing execution policy',t=>{
  for(const file of ['LICENSE','.gitignore','install.ps1','uninstall.ps1'])assert.ok(existsSync(join(pluginDir,file)));
  const pkg=JSON.parse(readFileSync(join(pluginDir,'package.json'),'utf8'));
  assert.equal(pkg.license,'MIT');assert.equal(pkg.private,true);
  assert.match(readFileSync(join(pluginDir,'LICENSE'),'utf8'),/Permission is hereby granted/);
  const scripts=['install.ps1','uninstall.ps1'].map(file=>join(pluginDir,file));
  for(const path of scripts){
    const content=readFileSync(path,'utf8');
    assert.equal(content.charCodeAt(0),0xfeff);
    assert.doesNotMatch(content,/Bypass|-Force|Set-ExecutionPolicy/i);
  }
  if(process.platform!=='win32'){
    t.diagnostic('PowerShell AST validation requires Windows; script text and Node lifecycle checks remain active.');
    return;
  }
  for(const path of scripts){
    const quoted=path.replaceAll("'","''");
    const command=`$tokens=$null;$parseErrors=$null;[void][System.Management.Automation.Language.Parser]::ParseFile('${quoted}',[ref]$tokens,[ref]$parseErrors);if($parseErrors.Count){$parseErrors|ForEach-Object{$_.Message};exit 1}`;
    const result=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',command],{encoding:'utf8',windowsHide:true,timeout:15000});
    assert.ifError(result.error);
    assert.equal(result.status,0,result.stdout+result.stderr);
  }
});

test('isolated installation copies source only and CLI self-uninstall preserves or purges data as requested',async()=>{
  const targetDir=join(temp,'installed-plugin'),dataDir=join(temp,'isolated-data');
  mkdirSync(dataDir,{recursive:true});
  writeFileSync(join(dataDir,'connections.json'),'synthetic private settings');
  const result=await installPluginFiles({sourceDir:pluginDir,targetDir,dataDir,noStart:true});
  assert.equal(result.installed,true);
  for(const file of ['plugin.json','manage.mjs','lib/native-renderer.mjs','lib/installer.mjs','uninstall.ps1'])assert.ok(existsSync(join(targetDir,file)));
  for(const name of ['.git','node_modules','plugin_data','connections.json','runtime.json'])assert.equal(existsSync(join(targetDir,name)),false);
  const env={...process.env,AGY_MODEL_BRIDGE_TEST_ROOT:dataDir,APPDATA:join(temp,'isolated-appdata')};
  const cli=(command,args=[])=>{
    const child=spawnSync(process.execPath,[join(targetDir,'manage.mjs'),command,'--target',targetDir,'--data-dir',dataDir,...args],{
      cwd:targetDir,env,encoding:'utf8',windowsHide:true,timeout:20000,
    });
    assert.ifError(child.error);assert.equal(child.status,0,child.stdout+child.stderr);
  };
  cli('setup',['--no-start']);
  cli('uninstall');
  assert.equal(existsSync(targetDir),false);
  assert.equal(readFileSync(join(dataDir,'connections.json'),'utf8'),'synthetic private settings');
  await installPluginFiles({sourceDir:pluginDir,targetDir,dataDir,noStart:true});
  writeFileSync(join(dataDir,'usage-ledger.json'),'{}');
  cli('uninstall',['--purge-data']);
  assert.equal(existsSync(targetDir),false);
  assert.equal(existsSync(dataDir),false);
});

test('installation and removal reject unrelated directories before stopping or writing anything',async()=>{
  for(const identity of [null,'another-plugin']){
    const targetDir=join(temp,identity||'missing-identity'),dataDir=join(temp,'unrelated-data');
    mkdirSync(targetDir,{recursive:true});writeFileSync(join(targetDir,'notes.txt'),'untouched');
    if(identity)writeFileSync(join(targetDir,'plugin.json'),JSON.stringify({name:identity}));
    const stopFn=async()=>assert.fail('An unrelated directory must be rejected before stopping the daemon');
    await assert.rejects(installPluginFiles({sourceDir:pluginDir,targetDir,dataDir,stopFn}),/拒绝覆盖/);
    await assert.rejects(uninstallPlugin({targetDir,dataDir,stopFn}),/拒绝删除/);
    assert.equal(readFileSync(join(targetDir,'notes.txt'),'utf8'),'untouched');
  }
});


test('path guards reject protected roots, nested paths and directory junctions',async()=>{
  for(const path of ['',parse(pluginDir).root,homedir(),tmpdir()])assert.throws(()=>assertSafePath(path),/不能为空|不能为/);
  await assert.rejects(installPluginFiles({sourceDir:pluginDir,targetDir:join(pluginDir,'nested-target'),dataDir:join(temp,'nested-data'),noStart:true}),/互相嵌套/);
  const targetDir=join(temp,'overlap-plugin');
  for(const dataDir of [targetDir,join(targetDir,'data')]){
    await assert.rejects(installPluginFiles({sourceDir:pluginDir,targetDir,dataDir,noStart:true}),/不能重叠/);
    await assert.rejects(uninstallPlugin({targetDir,dataDir,stopFn:async()=>assert.fail('overlap')}),/不能重叠/);
  }
  const real=join(temp,'real-directory'),link=join(temp,'linked-directory');
  mkdirSync(real);symlinkSync(real,link,process.platform==='win32'?'junction':'dir');
  assert.throws(()=>assertSafePath(join(link,'child')),/符号链接或目录联接/);
  assert.equal(existsSync(real),true);
});

test('purge refuses unknown data and preserves both plugin and user files',async()=>{
  const targetDir=join(temp,'purge-refusal-plugin'),dataDir=join(temp,'purge-refusal-data');
  await installPluginFiles({sourceDir:pluginDir,targetDir,dataDir,noStart:true});
  mkdirSync(dataDir);writeFileSync(join(dataDir,'notes.txt'),'must survive');
  await assert.rejects(uninstallPlugin({targetDir,dataDir,purgeData:true,stopFn:async()=>assert.fail('validate before stop')}),/未知文件或子目录/);
  assert.equal(existsSync(join(targetDir,'plugin.json')),true);
  assert.equal(readFileSync(join(dataDir,'notes.txt'),'utf8'),'must survive');
});

test('failed official recovery aborts installation updates and uninstall before file changes',async()=>{
  const targetDir=join(temp,'recovery-refusal-plugin'),dataDir=join(temp,'recovery-refusal-data');
  await installPluginFiles({sourceDir:pluginDir,targetDir,dataDir,noStart:true});
  mkdirSync(dataDir);writeFileSync(join(dataDir,'connections.json'),'preserved');
  writeFileSync(join(targetDir,'README.md'),'previous source sentinel');
  const stopFn=async()=>{throw Error('synthetic official recovery failure')};
  await assert.rejects(installPluginFiles({sourceDir:pluginDir,targetDir,dataDir,stopFn,startFn:async()=>assert.fail('must not start')}),/recovery failure/);
  await assert.rejects(uninstallPlugin({targetDir,dataDir,purgeData:true,stopFn}),/recovery failure/);
  assert.equal(readFileSync(join(targetDir,'README.md'),'utf8'),'previous source sentinel');
  assert.equal(readFileSync(join(dataDir,'connections.json'),'utf8'),'preserved');
});

test('shutdown checks runtime identity and distinguishes stale records from rejected official recovery',async()=>{
  const dataDir=join(temp,'shutdown-data');mkdirSync(dataDir);
  const forbidden=async()=>assert.fail('Missing runtime must not contact any service');
  assert.equal((await stopBridgeRuntime({dataDir,fetchImpl:forbidden})).wasRunning,false);
  writeFileSync(join(dataDir,'runtime.json'),JSON.stringify({port:12345,pid:4242,token:'synthetic-test-token'}));
  const refused=()=>Object.assign(new TypeError('fetch failed'),{cause:{code:'ECONNREFUSED'}});
  const unavailable=async()=>{throw refused()};
  assert.equal((await stopBridgeRuntime({dataDir,fetchImpl:unavailable})).wasRunning,false);
  for(const error of [new DOMException('The operation was aborted','TimeoutError'),Object.assign(new TypeError('fetch failed'),{cause:{code:'ECONNRESET'}})]){
    await assert.rejects(stopBridgeRuntime({dataDir,fetchImpl:async()=>{throw error}}),/无法确认本地服务运行状态/);
  }
  const rejected=async url=>String(url).endsWith('/health')?new Response('{"pid":4242}'):new Response('{}',{status:400});
  await assert.rejects(stopBridgeRuntime({dataDir,fetchImpl:rejected,clearSidebar:async()=>{}}),/无法安全恢复官方端点/);
  const wrongIdentity=async()=>new Response('{"pid":9999}');
  await assert.rejects(stopBridgeRuntime({dataDir,fetchImpl:wrongIdentity}),/身份未确认/);
  let closed=false,cleared=0;
  const graceful=async(url,options)=>{
    assert.equal(options.headers['X-Bridge-Token'],'synthetic-test-token');
    if(closed)throw refused();
    if(String(url).endsWith('/health'))return new Response('{"pid":4242}');
    assert.equal(options.method,'POST');closed=true;return new Response('{}');
  };
  assert.equal((await stopBridgeRuntime({dataDir,fetchImpl:graceful,clearSidebar:async()=>{cleared++}})).wasRunning,true);
  assert.equal(cleared,1);
});
