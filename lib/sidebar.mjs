import {readFileSync} from 'node:fs';
import {join} from 'node:path';

async function evaluateCdp(target, expression, discoverBindings) {
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.close(); reject(new Error('界面调试连接超时')); }, 8000);
    ws.addEventListener('open', () => {clearTimeout(timer); resolve();}, {once: true});
    ws.addEventListener('error', () => {clearTimeout(timer); reject(new Error('界面调试连接失败'));}, {once: true});
  });
  let sequence = 0;
  const command = (method, params) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const cleanup = () => {clearTimeout(timer);ws.removeEventListener('message',receive);ws.removeEventListener('close',closed);};
    const timer = setTimeout(() => {cleanup();reject(new Error('界面接口超时'));}, 8000);
    const closed = () => {cleanup();reject(new Error('原生窗口已关闭或刷新'));};
    const receive = event => {
      const d = JSON.parse(event.data);
      if (d.id !== id) return;
      cleanup();
      if (d.error) {
        const detail = typeof d.error.message === 'string' ? d.error.message.split(/\r?\n/)[0].trim() : '';
        const prefix = d.error.code === -32601 ? '原生调试接口不支持 ' + method : '原生调试接口调用失败 (' + method + ')';
        reject(new Error(detail ? `${prefix}: ${detail}` : prefix));
      } else resolve(d.result);
    };
    ws.addEventListener('message',receive);ws.addEventListener('close',closed,{once:true});
    ws.send(JSON.stringify({id,method,params}));
  });
  try {
    if (discoverBindings) {
      const scope = await command('Runtime.globalLexicalScopeNames', {});
      if (!Array.isArray(scope.names)) throw new Error('原生运行时不支持语义绑定枚举');
      expression = `((__AGY_RENDERER_BINDINGS__) => (${expression}))(${JSON.stringify(scope.names)})`;
    }
    const result = await command('Runtime.evaluate', {expression,returnByValue:true,awaitPromise:true});
    if (result?.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description?.split('\n')[0]||'界面脚本执行失败');
    return result?.result?.value;
  } finally { ws.close(); }
}

export const cdpEval = (target,expression) => evaluateCdp(target,expression,false);
export const cdpEvalWithBindings = (target,expression) => evaluateCdp(target,expression,true);

export async function targets() {
  const port = Number(readFileSync(join(process.env.APPDATA, 'Antigravity', 'DevToolsActivePort'), 'utf8').split(/\r?\n/)[0]);
  if (!port) throw new Error('未开启本地界面调试端口');
  return (await (await fetch(`http://127.0.0.1:${port}/json/list`, {signal: AbortSignal.timeout(1500)})).json()).filter(
    t => t.type === 'page' && /^https:\/\/127\.0\.0\.1/.test(t.url),
  );
}

export function sidebarScript(url) {
  return `(()=>{
 const key='__agyModelBridgeSidebar';
 if(window[key]?.url===${JSON.stringify(url)}&&window[key]?.version===6)return {installed:!!document.querySelector('[data-model-bridge-manage-nav]')};
 window[key]?.dispose?.();
 const state={
  version:6,
  url:${JSON.stringify(url)},
  observer:null,
  themeObserver:null,
  keyHandler:null,
  msgHandler:null,
  timer:null,
  expanded:false,
  offsetX:0,
  offsetY:0
 };
 window[key]=state;
 const LINK_SVG='<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 17H7A5 5 0 0 1 7 7h2"/><path d="M15 7h2a5 5 0 1 1 0 10h-2"/><line x1="8" y1="12" x2="16" y2="12"/></svg>';
 const EXPAND_SVG='<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>';
 const SHRINK_SVG='<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/><line x1="14" y1="10" x2="21" y2="3"/><line x1="3" y1="21" x2="10" y2="14"/></svg>';
 const CLOSE_SVG='<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
 function detectTheme(){
  const root=document.documentElement;
  if(root.classList.contains('dark')||root.dataset.theme==='dark')return 'dark';
  if(root.classList.contains('light')||root.dataset.theme==='light')return 'light';
  const sample=getComputedStyle(document.body).backgroundColor||getComputedStyle(root).backgroundColor||'';
  const m=sample.match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)(?:,\\s*([\\d.]+))?\\)/i);
  if(m&&Number(m[4]??1)>0.05){
   const lum=(0.2126*Number(m[1])+0.7152*Number(m[2])+0.0722*Number(m[3]))/255;
   return lum<0.55?'dark':'light';
  }
  return window.matchMedia?.('(prefers-color-scheme: light)').matches?'light':'dark';
 }
 function applyWindowGeometry(shell){
  if(!shell)return;
  const w=state.expanded?'min(960px, calc(100vw - 40px))':'min(740px, calc(100vw - 48px))';
  const h=state.expanded?'min(740px, calc(100vh - 48px))':'min(620px, calc(100vh - 64px))';
  shell.style.width=w;
  shell.style.height=h;
  shell.style.transform='translate('+state.offsetX+'px,'+state.offsetY+'px)';
  const sizeBtn=shell.querySelector('[data-bridge-size]');
  if(sizeBtn){
   sizeBtn.innerHTML=state.expanded?SHRINK_SVG:EXPAND_SVG;
   sizeBtn.title=state.expanded?'切换小窗':'切换宽屏';
  }
 }
 function syncOverlayTheme(){
  const backdrop=document.querySelector('[data-model-bridge-backdrop]');
  const shell=document.querySelector('[data-model-bridge-overlay]');
  if(!shell||!backdrop)return;
  const theme=detectTheme(),dark=theme==='dark';
  const bg=dark?'#0a0a0b':'#fafafa';
  backdrop.style.background=dark?'rgba(0, 0, 0, 0.52)':'rgba(0, 0, 0, 0.22)';
  shell.style.background=bg;
  shell.style.border=dark?'1px solid #26262a':'1px solid #e4e4e7';
  shell.style.boxShadow=dark
   ?'0 24px 64px rgba(0, 0, 0, 0.72)'
   :'0 20px 56px rgba(0, 0, 0, 0.16)';
  const header=shell.querySelector('header');
  if(header){
   header.style.background=dark?'#0f0f11':'#ffffff';
   header.style.color=dark?'#e4e4e7':'#18181b';
   header.style.borderBottom=dark?'1px solid #1f1f23':'1px solid #ececef';
  }
  shell.querySelectorAll('[data-bridge-ctrl]').forEach(btn=>{
   btn.style.background='transparent';
   btn.style.border='0';
   btn.style.color=dark?'#a1a1aa':'#71717a';
  });
  const frame=shell.querySelector('iframe');
  if(frame){
   frame.style.background=bg;
   try{frame.contentWindow?.postMessage({type:'bridge-host-theme',theme},'*')}catch{}
  }
 }
 function setNavActive(active){
  const navItem=document.querySelector('[data-model-bridge-manage-nav]');
  if(!navItem)return;
  navItem.dataset.open=active?'true':'false';
  navItem.classList.toggle('bg-sidebar-secondary',active);
  navItem.classList.toggle('text-foreground',active);
  navItem.classList.toggle('bg-transparent',!active);
  navItem.classList.toggle('text-secondary-foreground',!active);
 }
 function hide(){
  const backdrop=document.querySelector('[data-model-bridge-backdrop]');
  if(!backdrop)return;
  backdrop.dataset.open='false';
  backdrop.style.opacity='0';
  backdrop.style.pointerEvents='none';
  backdrop.style.visibility='hidden';
  setNavActive(false);
 }
 function destroyOverlay(){
  document.querySelector('[data-model-bridge-backdrop]')?.remove();
  document.querySelector('[data-model-bridge-overlay]')?.remove();
  setNavActive(false);
 }
 function ensureOverlay(){
  let backdrop=document.querySelector('[data-model-bridge-backdrop]');
  if(backdrop)return backdrop;
  const theme=detectTheme();
  backdrop=document.createElement('div');
  backdrop.dataset.modelBridgeBackdrop='';
  backdrop.dataset.open='false';
  backdrop.style.cssText='position:fixed;inset:0;z-index:9000;display:flex;align-items:center;justify-content:center;padding:24px;backdrop-filter:blur(2px);-webkit-backdrop-filter:blur(2px);opacity:0;pointer-events:none;visibility:hidden;transition:opacity .14s ease,visibility .14s';
  backdrop.addEventListener('mousedown',e=>{
   if(e.target===backdrop)hide();
  });
  const shell=document.createElement('section');
  shell.dataset.modelBridgeOverlay='';
  shell.setAttribute('role','dialog');
  shell.setAttribute('aria-label','模型连接');
  shell.style.cssText='position:relative;display:flex;flex-direction:column;border-radius:14px;overflow:hidden;min-width:340px;min-height:360px;transition:width .18s ease,height .18s ease';
  const header=document.createElement('header');
  header.style.cssText='display:flex;align-items:center;justify-content:space-between;gap:10px;height:38px;padding:0 10px 0 14px;user-select:none;cursor:grab;flex:none';
  const brand=document.createElement('div');
  brand.style.cssText='display:flex;align-items:center;gap:7px;min-width:0';
  const badge=document.createElement('span');
  badge.innerHTML=LINK_SVG;
  badge.style.cssText='display:inline-flex;align-items:center;justify-content:center;opacity:.75;flex:none';
  const title=document.createElement('span');
  title.textContent='模型连接';
  title.style.cssText='font:600 12.5px/1 "Segoe UI","PingFang SC",system-ui,sans-serif;white-space:nowrap';
  brand.append(badge,title);
  const ctrls=document.createElement('div');
  ctrls.style.cssText='display:flex;align-items:center;gap:2px;flex:none';
  const mkBtn=(attr,label)=>{
   const b=document.createElement('button');
   b.type='button';
   b.dataset.bridgeCtrl='';
   b.dataset[attr]='';
   b.setAttribute('aria-label',label);
   b.style.cssText='width:26px;height:26px;padding:0;border-radius:6px;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;transition:background .12s,color .12s';
   b.onmouseenter=()=>{
    const dark=detectTheme()==='dark';
    b.style.background=dark?'#1f1f23':'#f1f1f4';
    b.style.color=dark?'#fafafa':'#18181b';
   };
   b.onmouseleave=()=>{
    const dark=detectTheme()==='dark';
    b.style.background='transparent';
    b.style.color=dark?'#a1a1aa':'#71717a';
   };
   return b;
  };
  const sizeBtn=mkBtn('bridgeSize','切换窗口尺寸');
  sizeBtn.onclick=e=>{
   e.stopPropagation();
   state.expanded=!state.expanded;
   if(state.expanded){state.offsetX=0;state.offsetY=0;}
   applyWindowGeometry(shell);
  };
  const closeBtn=mkBtn('bridgeClose','关闭');
  closeBtn.innerHTML=CLOSE_SVG;
  closeBtn.title='收起 (Esc)';
  closeBtn.onclick=e=>{
   e.stopPropagation();
   hide();
  };
  ctrls.append(sizeBtn,closeBtn);
  header.append(brand,ctrls);
  header.addEventListener('dblclick',e=>{
   if(e.target.closest('button'))return;
   state.expanded=!state.expanded;
   state.offsetX=0;state.offsetY=0;
   applyWindowGeometry(shell);
  });
  header.addEventListener('pointerdown',e=>{
   if(e.button!==0||e.target.closest('button'))return;
   header.style.cursor='grabbing';
   const startX=e.clientX-state.offsetX,startY=e.clientY-state.offsetY;
   header.setPointerCapture(e.pointerId);
   const onMove=ev=>{
    const limX=Math.max(120,Math.round(window.innerWidth*0.36));
    const limY=Math.max(80,Math.round(window.innerHeight*0.32));
    state.offsetX=Math.max(-limX,Math.min(limX,ev.clientX-startX));
    state.offsetY=Math.max(-limY,Math.min(limY,ev.clientY-startY));
    shell.style.transform='translate('+state.offsetX+'px,'+state.offsetY+'px)';
   };
   const onUp=ev=>{
    header.style.cursor='grab';
    try{header.releasePointerCapture(ev.pointerId)}catch{}
    header.removeEventListener('pointermove',onMove);
    header.removeEventListener('pointerup',onUp);
    header.removeEventListener('pointercancel',onUp);
   };
   header.addEventListener('pointermove',onMove);
   header.addEventListener('pointerup',onUp);
   header.addEventListener('pointercancel',onUp);
  });
  const frame=document.createElement('iframe');
  frame.title='第三方模型连接管理';
  const target=new URL(state.url);
  target.pathname='/';
  target.searchParams.set('embed','1');
  target.searchParams.set('theme',theme);
  frame.src=target.href;
  frame.style.cssText='border:0;flex:1;width:100%;display:block';
  frame.referrerPolicy='no-referrer';
  frame.onload=()=>syncOverlayTheme();
  shell.append(header,frame);
  backdrop.append(shell);
  document.body.append(backdrop);
  applyWindowGeometry(shell);
  syncOverlayTheme();
  return backdrop;
 }
 function toggleOpen(){
  const existing=document.querySelector('[data-model-bridge-backdrop]');
  if(existing?.dataset.open==='true'){
   hide();
   return;
  }
  const backdrop=ensureOverlay();
  syncOverlayTheme();
  backdrop.dataset.open='true';
  backdrop.style.visibility='visible';
  backdrop.style.pointerEvents='auto';
  backdrop.style.opacity='1';
  setNavActive(true);
 }
 function item(nav,kind,label){
  if(nav.querySelector('[data-model-bridge-'+kind+'-nav]'))return;
  const a=document.createElement('button');
  a.type='button';
  a.dataset['modelBridge'+(kind==='chat'?'Chat':'Manage')+'Nav']='';
  a.className='agy-button agy-button-custom inline-flex items-center font-medium transition-colors select-none outline-none cursor-pointer disabled:opacity-50 flex-grow w-full justify-start font-normal min-w-0 gap-1.5 px-2 rounded-lg py-1.5 bg-transparent text-secondary-foreground hover:bg-sidebar-muted hover:text-foreground';
  const icon=document.createElement('span');
  icon.className='shrink-0 flex items-center';
  icon.innerHTML=LINK_SVG;
  const span=document.createElement('span');
  span.textContent=label;
  span.className='truncate';
  a.append(icon,span);
  a.onclick=e=>{e.preventDefault();toggleOpen()};
  nav.append(a);
 }
 function sync(){const nav=document.querySelector('[data-testid="sidebar-navigation-items"]');if(!nav)return;item(nav,'manage','模型连接')}
 state.keyHandler=e=>{
  if(e.key==='Escape'&&document.querySelector('[data-model-bridge-backdrop]')?.dataset.open==='true'){
   hide();
  }
 };
 state.msgHandler=e=>{
  if(e.data?.type==='bridge-request-close')hide();
 };
 window.addEventListener('keydown',state.keyHandler);
 window.addEventListener('message',state.msgHandler);
 state.observer=new MutationObserver(()=>{clearTimeout(state.timer);state.timer=setTimeout(sync,250)});
 state.observer.observe(document.body,{childList:true,subtree:true});
 state.themeObserver=new MutationObserver(()=>syncOverlayTheme());
 state.themeObserver.observe(document.documentElement,{attributes:true,attributeFilter:['class','style','data-theme']});
 state.dispose=()=>{
  state.observer.disconnect();
  state.themeObserver.disconnect();
  window.removeEventListener('keydown',state.keyHandler);
  window.removeEventListener('message',state.msgHandler);
  clearTimeout(state.timer);
  destroyOverlay();
  document.querySelector('[data-model-bridge-chat-nav]')?.remove();
  document.querySelector('[data-model-bridge-manage-nav]')?.remove();
 };
 sync();
 syncOverlayTheme();
 return {installed:!!document.querySelector('[data-model-bridge-manage-nav]')};
})()`;
}

export async function mountSidebar(url) {
  let mounted = 0;
  for (const target of await targets()) {
    const d = await cdpEval(target, sidebarScript(url));
    if (d?.installed) mounted++;
  }
  return {mounted};
}
