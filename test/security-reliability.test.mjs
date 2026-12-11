import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,mkdirSync,readdirSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer,request} from 'node:http';
import {spawnSync,spawn} from 'node:child_process';
import {gzipSync} from 'node:zlib';
import {runInNewContext} from 'node:vm';
const temp=mkdtempSync(join(tmpdir(),'agy-security-regression-'));
process.env.AGY_MODEL_BRIDGE_TEST_ROOT=temp;
const {postStream}=await import('../lib/sse-transport.mjs');
const {providerFetch}=await import('../lib/provider-fetch.mjs');
const {readResponseText,isLoopbackAuthority}=await import('../lib/local-http.mjs');
const {SignatureStore}=await import('../lib/signature-vault.mjs');
const {endpoint,saveProvider,validateCustomHeaders,load}=await import('../lib/store.mjs');
const {generateNative}=await import('../lib/native-protocol.mjs');
const {createSidecarProxyServer}=await import('../sidecars/manager/main.mjs');
const {acquireProcessLock,isProcessAlive}=await import('../lib/process-lock.mjs');
const {NativeSessions}=await import('../lib/native-sessions.mjs');
const {UsageLedger}=await import('../lib/usage-stats.mjs');
const {buildAnthropicPayload}=await import('../lib/protocol-anthropic.mjs');
const {ProtocolTurnStateStore}=await import('../lib/protocol-state.mjs');
const {installNativeRequestHooks}=await import('../lib/native-request-hooks.mjs');
const listen=server=>new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const close=server=>{server.closeAllConnections();return new Promise(resolve=>server.close(resolve));};
test.after(()=>rmSync(temp,{recursive:true,force:true}));

test('potentially accepted paid POSTs, timeouts, TLS and DNS failures are never replayed',async()=>{
 for(const code of ['ECONNRESET','UND_ERR_SOCKET','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT','CERT_HAS_EXPIRED','ENOTFOUND','EAI_AGAIN']){
  let sent=0;
  await assert.rejects(postStream('https://synthetic.example',{method:'POST',body:'{}'},{delay:0,fetch:async()=>{sent++;throw new TypeError('fetch failed',{cause:{code}})}}));
  assert.equal(sent,1,code);
 }
});

test('stream transport waits for caller deadline, rejects redirects and aborts body consumption',async()=>{
 let deliveries=0;
 const server=createServer((req,res)=>{
  deliveries++;
  if(req.url==='/gzip'){const body=gzipSync(Buffer.from('decoded once'));res.writeHead(200,{'Content-Encoding':'gzip','Content-Length':body.length});res.end(body);return;}
  if(req.url==='/redirect'){res.writeHead(302,{Location:'/destination'});res.end();return;}
  if(req.url==='/slow'){setTimeout(()=>{res.writeHead(200,{'Content-Type':'text/plain'});res.end('ready');},80);return;}
  res.writeHead(200,{'Content-Type':'text/event-stream'});res.flushHeaders();res.write('data: partial\n\n');
 });
 await listen(server);const base=`http://127.0.0.1:${server.address().port}`;
 try{
  assert.equal(await (await providerFetch(base+'/slow',{method:'POST',body:'{}',signal:AbortSignal.timeout(2000)})).text(),'ready');
  assert.equal(await(await providerFetch(base+'/gzip',{signal:AbortSignal.timeout(2000)})).text(),'decoded once');
  const before=deliveries;await assert.rejects(providerFetch(base+'/redirect',{method:'POST',body:'{}'}),/fetch failed/);assert.equal(deliveries-before,1);
  const controller=new AbortController();const response=await providerFetch(base+'/stream',{signal:controller.signal});
  const body=response.text();controller.abort();await assert.rejects(body);
 }finally{await close(server);}
});

test('bounded decoded response reader cancels an oversized stream before collecting it',async()=>{
 let cancelled=false;
 const body=new ReadableStream({pull(c){c.enqueue(new Uint8Array(1024));},cancel(){cancelled=true;}});
 await assert.rejects(readResponseText(new Response(body),2048),/响应过大/);assert.equal(cancelled,true);
});

test('Chat clean EOF without finish or DONE is a failed incomplete response and never a success',async()=>{
 const records=[];
 const server=createServer(async(_req,res)=>generateNative({model:'x',request:{contents:[{role:'user',parts:[{text:'synthetic'}]}]}},res,{
  resolve:()=>({alias:'p/m',providerId:'p',model:'m',maxOutputTokens:1000}),
  credentials:()=>({baseUrl:'https://provider.example/v1',apiKey:'synthetic'}),
  fetchImpl:async()=>new Response('data: {"choices":[{"index":0,"delta":{"content":"partial"}}]}\n\n',{headers:{'Content-Type':'text/event-stream'}}),
  onRecord:r=>records.push(r),
 }));
 await listen(server);
 try{await assert.rejects(async()=>{const response=await fetch(`http://127.0.0.1:${server.address().port}`);await response.text();});assert.equal(records.length,1);assert.equal(records[0].ok,false);}
 finally{await close(server);}
});

test('signature persistence failure retains memory and does not throw or leak temp files',async()=>{
 const blocked=join(temp,'blocked-signature');mkdirSync(blocked);
 const store=new SignatureStore(blocked),parts=[{functionCall:{id:'call_one',name:'probe'},thoughtSignature:'opaque'}];
 assert.doesNotThrow(()=>store.conceal(parts));await store.flush();assert.match(store.persistenceError,/暂未写入/);
 const history=[{parts:[parts[0]]}];store.reveal(history);assert.equal(history[0].parts[0].thoughtSignature,'opaque');
 assert.equal(readdirSync(temp).some(n=>n.startsWith('blocked-signature.')&&n.endsWith('.tmp')),false);
});

test('provider origin changes require a new key and ambiguous URL delimiters or protocol headers are rejected',()=>{
 for(const url of ['https://provider.example/?','https://provider.example/#','https://provider.example/v1?'])assert.throws(()=>endpoint(url));
 assert.throws(()=>validateCustomHeaders({'anthropic-version':'override'}),/保护|保留/);
 const p=saveProvider({baseUrl:'https://old.example/v1',apiKey:'synthetic'},{encrypt:x=>'enc:'+x}).providers[0];
 assert.throws(()=>saveProvider({id:p.id,baseUrl:'https://new.example/v1'}),/重新输入/);
 assert.equal(load().providers[0].baseUrl,'https://old.example/v1');
 saveProvider({id:p.id,baseUrl:'https://new.example/v1',apiKey:'new'},{encrypt:x=>'enc:'+x});
 assert.equal(load().providers[0].baseUrl,'https://new.example/v1');
});

test('Sidecar denies evil Host, tokenless API calls and empty configured authentication',async()=>{
 let forwarded=0;
 const daemon=createServer((_req,res)=>{forwarded++;res.end('{}');});await listen(daemon);
 for(const token of ['synthetic','']){
  const sidecar=createSidecarProxyServer({token,getRuntime:async()=>({port:daemon.address().port,token:'private'})});await listen(sidecar);
  try{
   const url=`http://127.0.0.1:${sidecar.address().port}/api/state`;
   const bad=await new Promise((resolve,reject)=>{const r=request(url,{method:'POST',headers:{Host:'evil.example','X-Sidecar-Token':token}},response=>{response.resume();response.on('end',()=>resolve(response.statusCode));});r.on('error',reject);r.end('{}');});assert.equal(bad,403);
   assert.equal((await fetch(url,{method:'POST',body:'{}'})).status,401);
   assert.equal((await fetch(url,{method:'POST',headers:{'X-Sidecar-Token':'synthetic'},body:'{}'})).status,token?200:401);
  }finally{await close(sidecar);}
 }
 assert.equal(forwarded,1);await close(daemon);
});

test('Sidecar accepts the authenticated loopback gateway Host when its port differs from the listener',async()=>{
 const daemon=createServer((_req,res)=>res.end('{"ok":true}'));await listen(daemon);
 const sidecar=createSidecarProxyServer({token:'gateway-secret',getRuntime:async()=>({port:daemon.address().port,token:'daemon-secret'})});await listen(sidecar);
 const port=sidecar.address().port,gatewayPort=port===65535?port-1:port+1;
 const send=(host,path='/',token)=>new Promise((resolve,reject)=>{
  const req=request(`http://127.0.0.1:${port}${path}`,{method:path==='/'?'GET':'POST',headers:{Host:host,...(token?{'X-Sidecar-Token':token}:{})}},res=>{res.resume();res.on('end',()=>resolve(res.statusCode))});req.on('error',reject);req.end(path==='/'?undefined:'{}');
 });
 try{
  for(const host of [`localhost:${gatewayPort}`,`127.0.0.1:${gatewayPort}`,`[::1]:${gatewayPort}`]){
   assert.equal(isLoopbackAuthority(host,port),false);
   assert.equal(await send(host),200,host);
   assert.equal(await send(host,'/api/state'),401,host);
   assert.equal(await send(host,'/api/state','incorrect'),401,host);
   assert.equal(await send(host,'/api/state','gateway-secret'),200,host);
  }
  for(const host of ['evil.example','localhost.evil.example:1234','localhost:0','localhost:65536','localhost:0123','localhost:1234@evil.example','127.0.0.2:1234','localhost','[::1]'])assert.equal(await send(host),403,host);
 }finally{await close(sidecar);await close(daemon);}
});

test('damaged auxiliary files are quarantined, and ledger write failure stays observable without crashing',()=>{
 writeFileSync(join(temp,'native-sessions.json'),'{broken');writeFileSync(join(temp,'native-executor-sessions.json'),'{}');
 const sessions=new NativeSessions();assert.equal(sessions.routes.size,0);assert.equal(sessions.warnings.length,2);
 const file=join(temp,'corrupt-ledger.json');writeFileSync(file,'{broken');const ledger=new UsageLedger({file});assert.match(ledger.warning,/隔离/);
 const blocked=join(temp,'blocked-ledger');mkdirSync(blocked);ledger.file=blocked;assert.doesNotThrow(()=>ledger.flushSync());assert.match(ledger.persistenceError,/暂未写入/);
 assert.ok(readdirSync(temp).some(n=>n.startsWith('native-sessions.json.corrupt-')));
});

test('PID-owned lock prevents concurrent owners and releases only the matching nonce',()=>{
 const file=join(temp,'process.lock');const release=acquireProcessLock(file);assert.equal(typeof release,'function');assert.equal(acquireProcessLock(file),null);
 release();const next=acquireProcessLock(file);assert.equal(typeof next,'function');release();assert.equal(acquireProcessLock(file),null);next();
});

test('Windows EPERM stale PID is checked against the OS process list without reclaiming a live or unconfirmed owner',()=>{
 const denied=()=>{throw Object.assign(new Error('denied'),{code:'EPERM'})};
 const check=result=>isProcessAlive(4321,{platform:'win32',probe:denied,enumerate:(_exe,args)=>{assert.deepEqual(args,['/FO','CSV','/NH']);return result}});
 assert.equal(check({status:0,stdout:'"System","4","Services","0","12,000 K"\r\n"node.exe","43210","Console","1","12,000 K"\r\n'}),false);
 assert.equal(check({status:0,stdout:'"node.exe","4321","Console","1","12,000 K"\r\n'}),true);
 assert.equal(check({status:0,stdout:''}),true);
 assert.equal(check({status:0,stdout:'unrecognized output'}),true);
 assert.equal(check({status:1,stdout:''}),true);
 assert.equal(check({status:null,error:new Error('timeout')}),true);
 assert.equal(isProcessAlive(4321,{platform:'linux',probe:denied,enumerate:()=>{throw Error('unexpected')}}),true);
});

test('missing active Messages thinking state fails before send while a new user turn can recover',()=>{
 const request={sessionId:'test',contents:[{role:'user',parts:[{text:'synthetic'}]},{role:'model',parts:[{functionCall:{id:'call_a',name:'probe',args:{}}}]},{role:'model',parts:[{functionResponse:{id:'call_a',name:'probe',response:{ok:true}}}]}]};
 const model={alias:'p/m',model:'claude-sonnet-4-6',reasoningEffort:'medium',maxOutputTokens:8192};
 assert.throws(()=>buildAnthropicPayload({request},model,{turnState:new ProtocolTurnStateStore()}),/思考签名/);
 request.contents.push({role:'user',parts:[{text:'new turn'}]});assert.doesNotThrow(()=>buildAnthropicPayload({request},model,{turnState:new ProtocolTurnStateStore()}));
});

function hookFixture(){
 const official='https://official.example',native='http://127.0.0.1:1/native/mock',events=[],timers=[];let alive=true,redux={};
 const client={setCloudCodeURL:async v=>events.push('url:'+v.url),startCascade:async()=>({cascadeId:'external-session-123'}),sendUserCascadeMessage:async()=>events.push('send'),cancelCascadeInvocation:async()=>{events.push('cancel');redux={};}};
 const host={setInterval:fn=>{timers.push(fn);return fn;},clearInterval:fn=>{timers.splice(timers.indexOf(fn),1);},fetch:async url=>{
  if(!alive)throw Error('unavailable');
  if(url.endsWith('native-transport-begin'))return new Response('{"lease":"local"}');
  if(url.endsWith('native-pin'))return new Response('{"external":true,"modelId":"agy-native-x"}');
  return new Response('{}');
 }};
 installNativeRequestHooks(host,client,{nativeUrl:native,officialUrl:official,parked:false,managerUrl:'http://127.0.0.1:2',managerToken:'local',config:{clientModelConfigs:[{modelId:'official',modelOrAlias:{choice:{value:1400}}},{modelId:'agy-native-x',modelOrAlias:{choice:{value:2200}}}]},externalIds:['agy-native-x'],store:{getState:()=>redux}});
 return{client,host,events,timers,official,native,lose:()=>{alive=false;},setRedux:x=>{redux=x;}};
}

test('renderer watchdog restores an idle failed proxy without daemon assistance and external sends stay blocked',async()=>{
 const f=hookFixture();f.host.__agyNativeModelHooks.lastExternalSendAt=0;f.lose();await f.timers[0]();
 assert.equal(f.host.__agyNativeModelHooks.activeEndpoint,f.official);
 await assert.rejects(f.client.sendUserCascadeMessage({cascadeId:'external-session-123',cascadeConfig:{plannerConfig:{planModel:2200,modelName:'agy-native-x'}}}),/unavailable/);
 assert.equal(f.events.includes('send'),false);
 await f.client.sendUserCascadeMessage({cascadeId:'official-session-123',cascadeConfig:{plannerConfig:{planModel:1400}}});assert.equal(f.events.at(-1),'send');
 f.host.__agyNativeModelHooks.dispose();assert.equal(f.timers.length,0);
});

test('watchdog cancels active external work before recovery and refuses to park if cancellation is unconfirmed',async()=>{
 const f=hookFixture(),h=f.host.__agyNativeModelHooks;h.externalSessions.add('external-session-123');
 f.setRedux({trajectorySummaries:{summaries:{'external-session-123':{status:2}}}});f.lose();await f.timers[0]();
 assert.equal(f.events[0],'cancel');assert.equal(h.activeEndpoint,f.official);h.dispose();
 const blocked=hookFixture(),state=blocked.host.__agyNativeModelHooks;state.externalSessions.add('external-session-123');
 blocked.setRedux({trajectorySummaries:{summaries:{'external-session-123':{status:2}}}});blocked.client.cancelCascadeInvocation=async()=>{};blocked.lose();await blocked.timers[0]();assert.equal(state.activeEndpoint,blocked.native);state.dispose();
});

test('concurrent processes cannot both own a stale startup lock',async()=>{
 const file=join(temp,'concurrent.lock');writeFileSync(file,JSON.stringify({pid:2147483646,nonce:'dead'}));
 const module=new URL('../lib/process-lock.mjs',import.meta.url).href;
 const children=Array.from({length:6},()=>spawn(process.execPath,['--input-type=module','-e',`import{acquireProcessLock}from ${JSON.stringify(module)};const release=acquireProcessLock(${JSON.stringify(file)});console.log(release?'owner':'blocked');if(release)setTimeout(()=>{release()},500);`],{stdio:['ignore','pipe','pipe'],windowsHide:true}));
 const output=await Promise.all(children.map(child=>new Promise((resolve,reject)=>{let text='';child.stdout.on('data',chunk=>text+=chunk);child.once('error',reject);child.once('exit',code=>code===0?resolve(text):reject(Error('Lock child failed')));})));assert.equal(output.filter(text=>text.includes('owner')).length,1);
});

test('two renderer peers defer lost-daemon recovery until other active work is cancelled',async()=>{
 const channels=new Set();
 class Channel{constructor(){channels.add(this)}postMessage(data){for(const c of channels)if(c!==this)queueMicrotask(()=>c.onmessage?.({data}));}close(){channels.delete(this)}}
 const make=active=>{
  const timers=[],events=[];let running=active;
  const client={setCloudCodeURL:async v=>events.push(v.url),startCascade:async()=>({}),sendUserCascadeMessage:async()=>{},cancelCascadeInvocation:async()=>{running=false;events.push('cancel')}};
  const host={BroadcastChannel:Channel,setTimeout,setInterval:fn=>{timers.push(fn);return fn},clearInterval:()=>{},fetch:async()=>{throw Error('unavailable')}};
  const state=()=>({trajectorySummaries:{summaries:{'external-session-123':{status:running?2:1}}}});
  installNativeRequestHooks(host,client,{nativeUrl:'http://127.0.0.1:1/native/mock',officialUrl:'https://official.example',parked:false,managerUrl:'http://127.0.0.1:2',managerToken:'local',config:{clientModelConfigs:[{modelId:'agy-native-x',modelOrAlias:{choice:{value:2200}}}]},externalIds:['agy-native-x'],store:{getState:state}});
  host.__agyNativeModelHooks.externalSessions.add('external-session-123');return{host,events,timers};
 };
 const idle=make(false),active=make(true);await new Promise(resolve=>setImmediate(resolve));await idle.timers[0]();assert.equal(idle.events.length,0);
 await active.timers[0]();assert.equal(active.events[0],'cancel');await idle.timers[0]();assert.equal(idle.events.at(-1),'https://official.example');idle.host.__agyNativeModelHooks.dispose();active.host.__agyNativeModelHooks.dispose();assert.equal(channels.size,0);
});

test('directory transport transaction and request dispatch cannot overlap',async()=>{
 const f=hookFixture();let finish;const gate=new Promise(resolve=>{finish=resolve});
 const held=f.host.__agyNativeModelHooks.withTransport(()=>gate);const sent=f.client.sendUserCascadeMessage({cascadeConfig:{plannerConfig:{planModel:1400}}});
 await new Promise(resolve=>setImmediate(resolve));assert.equal(f.events.includes('send'),false);finish();await held;await sent;assert.equal(f.events.includes('send'),true);f.host.__agyNativeModelHooks.dispose();
});

test('live scripts exit harmlessly under default Node test discovery even with opt-in argv',()=>{
 for(const [script,flag] of [['live-native-smoke.mjs','--live-paid'],['live-official-audit.mjs','--live-readonly']]){
  const result=spawnSync(process.execPath,[new URL('./'+script,import.meta.url).pathname.replace(/^\/(\w:)/,'$1'),flag],{env:{...process.env,NODE_TEST_CONTEXT:'child-v8'},encoding:'utf8',timeout:5000});assert.equal(result.status,0,result.stderr);assert.match(result.stdout,/skipped/);
 }
});

test('frontend discovery ignores a response belonging to a provider that changed mid-request',async()=>{
 const source=readFileSync(new URL('../ui/app.js',import.meta.url),'utf8');const block=source.slice(source.indexOf("$('discover').onclick ="),source.indexOf('let manualDialogClosedAt'));
 let resolve,rendered=0;const nodes=new Map();
 const context={current:'a',models:[],metadata:{},checked:new Set(),activeTab:'all',$:id=>{if(!nodes.has(id))nodes.set(id,{});return nodes.get(id);},busy:fn=>fn(),api:()=>new Promise(r=>{resolve=r}),record:()=>false,renderModels:()=>{rendered++;},message:()=>{},saveDraft:()=>{},document:{querySelectorAll:()=>[]}};
 runInNewContext(block,context);const pending=nodes.get('discover').onclick();context.current='b';resolve({models:['from-a'],metadata:{}});await pending;assert.equal(rendered,0);assert.deepEqual(context.models,[]);
});
