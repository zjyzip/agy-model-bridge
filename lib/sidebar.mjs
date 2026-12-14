import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {evaluateCdp as evaluateNativeCdp} from './native-cdp.mjs';

export const cdpEval = (target,expression) => evaluateNativeCdp(target,expression,false);
export const cdpEvalWithBindings = (target,expression) => evaluateNativeCdp(target,expression,true);

const knownRenderers = new Set();
export async function targets({strict = false} = {}) {
  const port = Number(readFileSync(join(process.env.APPDATA, 'Antigravity', 'DevToolsActivePort'), 'utf8').split(/\r?\n/)[0]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('未开启本地界面调试端口');
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, {signal: AbortSignal.timeout(1500)});
  if (!response.ok) throw new Error(`窗口列表读取失败 (HTTP ${response.status})`);
  const list = await response.json();
  if (!Array.isArray(list)) throw new Error('窗口列表格式异常');
  const candidates = list.filter(t => {
    try {
      const u = new URL(t.url);
      return t.type === 'page' && ['http:', 'https:'].includes(u.protocol) && u.hostname === '127.0.0.1' && !u.username && !u.password;
    } catch { return false; }
  });
  const key = t => `${port}:${t.id || t.webSocketDebuggerUrl}`;
  const liveIds = new Set(candidates.map(key));
  for (const id of knownRenderers) if (!liveIds.has(id)) knownRenderers.delete(id);
  const unresolved = [];
  // Recent Antigravity uses local HTTP for its main renderer. Identify the
  // actual host app by its runtime marker and native sidebar, not scheme alone,
  // so localhost pages from other tools are never treated as renderer windows.
  const verified=await Promise.all(candidates.map(async target=>{
    try {
      if (!target.webSocketDebuggerUrl) throw new Error('窗口调试地址不可用');
      const host = await cdpEval(target, `(()=>Boolean(typeof window.__APP_CONFIG__?.appVersion==='string'&&window.__APP_CONFIG__.appVersion.trim()&&(document.querySelector('[data-testid="sidebar-navigation-items"]')||document.querySelector('[data-testid="model-selector-trigger"]')||window.__agyModelBridgeSidebar||window.__agyNativeModelHooks||window.__agyNativeModelKeeper||window.__agyNativeOrchestratorKeeper)))()`);
      if (host === true) { knownRenderers.add(key(target)); return target; }
      if (host !== false || knownRenderers.has(key(target))) unresolved.push(target);
    } catch { unresolved.push(target); }
    return null;
  }));
  const pages = verified.filter(Boolean);
  if (strict && unresolved.length && (!pages.length || unresolved.some(t => knownRenderers.has(key(t))))) {
    throw new Error('部分宿主窗口未能确认，无法安全恢复连接');
  }
  return pages;
}

export function sidebarScript(url) {
  return `(()=>{
 const key='__agyModelBridgeSidebar';
 if(window[key]?.url===${JSON.stringify(url)}&&window[key]?.version===6&&window[key]?.motion===2)return {installed:!!document.querySelector('[data-model-bridge-manage-nav]')};
 window[key]?.dispose?.();
 const state={
  version:6,
  motion:2,
  closing:false,
  innerModalOpen:false,
  closeToken:null,
  shellAnim:null,
  backdropAnim:null,
  frameAnim:null,
  url:${JSON.stringify(url)},
  observer:null,
  themeObserver:null,
  keyHandler:null,
  msgHandler:null,
  timer:null,
  prewarmTimer:null,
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
 function cancelShellMotion(){
  for(const k of ['shellAnim','backdropAnim','frameAnim']){
   try{state[k]?.cancel?.()}catch{}
   state[k]=null;
  }
 }
 const SPRING='cubic-bezier(0.32, 0.72, 0, 1)';
 const reduced=()=>Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
 const opacityOf=el=>el&&typeof getComputedStyle==='function'?Number(getComputedStyle(el).opacity||1):1;
 function baseTransform(){return 'translate3d('+state.offsetX+'px,'+state.offsetY+'px,0)';}
 function applyWindowGeometry(shell){
  if(!shell)return;
  const w=state.expanded?'min(960px, calc(100vw - 40px))':'min(740px, calc(100vw - 48px))';
  const h=state.expanded?'min(740px, calc(100vh - 48px))':'min(620px, calc(100vh - 64px))';
  shell.style.width=w;
  shell.style.height=h;
  shell.style.transform=state.offsetX||state.offsetY?baseTransform():'none';
  const sizeBtn=shell.querySelector('[data-bridge-size]');
  if(sizeBtn){
   sizeBtn.innerHTML=state.expanded?SHRINK_SVG:EXPAND_SVG;
   sizeBtn.title=state.expanded?'切换小窗':'切换宽屏';
  }
 }
 function anchoredShellTf(restRect,fromRect,scale){
  if(!fromRect||fromRect.width<=0||!restRect||restRect.width<=0)return 'translate3d('+state.offsetX+'px,'+(state.offsetY+8)+'px,0) scale('+scale+','+scale+')';
  const rawDx=fromRect.left+fromRect.width/2-(restRect.left+restRect.width/2);
  const rawDy=fromRect.top+fromRect.height/2-(restRect.top+restRect.height/2);
  const dx=Math.max(-42,Math.min(42,Math.round(rawDx*.12*10)/10));
  const dy=Math.max(-34,Math.min(34,Math.round(rawDy*.12*10)/10));
  return 'translate3d('+(state.offsetX+dx)+'px,'+(state.offsetY+dy)+'px,0) scale('+scale+','+scale+')';
 }
 function morphShellSize(shell){
  const prevRect=typeof shell?.getBoundingClientRect==='function'?shell.getBoundingClientRect():null;
  cancelShellMotion();
  applyWindowGeometry(shell);
  if(reduced()||!prevRect||prevRect.width<=0||typeof shell.animate!=='function')return;
  const nextRect=shell.getBoundingClientRect();
  if(nextRect.width<=0)return;
  const dx=prevRect.left+prevRect.width/2-(nextRect.left+nextRect.width/2);
  const dy=prevRect.top+prevRect.height/2-(nextRect.top+nextRect.height/2);
  const uniformScale=Math.max(.955,Math.min(1.045,Math.round(((prevRect.width/nextRect.width+prevRect.height/nextRect.height)/2)*1000)/1000));
  if(Math.abs(dx)>.5||Math.abs(dy)>.5||Math.abs(uniformScale-1)>.005){
   state.shellAnim=shell.animate([
    {transform:'translate3d('+(state.offsetX+dx)+'px,'+(state.offsetY+dy)+'px,0) scale('+uniformScale+','+uniformScale+')'},
    {transform:baseTransform()+' scale(1,1)'}
   ],{duration:155,easing:SPRING});
   const anim=state.shellAnim;
   anim.onfinish=()=>{if(state.shellAnim===anim)state.shellAnim=null;};
  }
 }
 function syncOverlayTheme(){
  const backdrop=document.querySelector('[data-model-bridge-backdrop]');
  const shell=document.querySelector('[data-model-bridge-overlay]');
  if(!shell||!backdrop)return;
  const theme=detectTheme(),dark=theme==='dark';
  const bg=dark?'#09090b':'#f3f4f6';
  backdrop.style.background=dark?'rgba(4, 4, 6, 0.64)':'rgba(15, 15, 20, 0.24)';
  shell.style.background=bg;
  shell.style.border=dark?'1px solid #26262a':'1px solid #e4e4e7';
  shell.style.boxShadow=dark
   ?'0 18px 44px rgba(0, 0, 0, 0.62)'
   :'0 16px 40px rgba(15, 15, 20, 0.14)';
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
 function hide(immediate=false,restoreFocus=true){
  const backdrop=document.querySelector('[data-model-bridge-backdrop]');
  if(!backdrop||(backdrop.dataset.open==='false'&&!state.closing))return;
  backdrop.dataset.open='false';
  state.innerModalOpen=false;
  backdrop.style.pointerEvents='none';
  setNavActive(false);
  const shell=backdrop.querySelector('[data-model-bridge-overlay]');
  const frame=shell?.querySelector('iframe'),navBtn=document.querySelector('[data-model-bridge-manage-nav]');
  try{frame?.contentWindow?.postMessage({type:'bridge-host-visibility',visible:false},new URL(state.url).origin)}catch{}
  const finish=tok=>{
   if(tok&&state.closeToken!==tok)return;
   state.closing=false;state.closeToken=null;
   backdrop.style.opacity='0';backdrop.style.visibility='hidden';
   if(restoreFocus&&navBtn?.isConnected)navBtn.focus?.({preventScroll:true});
  };
  if(immediate||!shell||typeof shell.animate!=='function'||typeof shell.getBoundingClientRect!=='function'){
   cancelShellMotion();finish(null);return;
  }
  const hadActiveAnim=Boolean(state.shellAnim);
  const visualRect=shell.getBoundingClientRect(),visualShellOp=opacityOf(shell),visualBackdropOp=opacityOf(backdrop);
  cancelShellMotion();
  const restRect=shell.getBoundingClientRect();
  const navRect=navBtn?.isConnected&&typeof navBtn.getBoundingClientRect==='function'?navBtn.getBoundingClientRect():null;
  const interrupted=hadActiveAnim||(restRect.width>0&&Math.abs(visualRect.width-restRect.width)>.5)||visualShellOp<.99;
  const span=navRect?Math.max(1,restRect.width-navRect.width):1;
  const sizeRatio=navRect&&visualRect.width>0?(visualRect.width-navRect.width)/span:1;
  const progress=interrupted?Math.max(.35,Math.min(1,Math.min(visualShellOp,sizeRatio>0?sizeRatio:visualShellOp))):1;
  const duration=reduced()?115:Math.round(140*progress);
  const token={};state.closing=true;state.closeToken=token;
  if(reduced()){
   state.backdropAnim=backdrop.animate([{opacity:visualBackdropOp},{opacity:0}],{duration,easing:'ease-out'});
   state.backdropAnim.onfinish=()=>finish(token);return;
  }
  const sdx=visualRect.left+visualRect.width/2-(restRect.left+restRect.width/2);
  const sdy=visualRect.top+visualRect.height/2-(restRect.top+restRect.height/2);
  const ssx=restRect.width>0?visualRect.width/restRect.width:1,ssy=restRect.height>0?visualRect.height/restRect.height:1;
  const startTf=interrupted?'translate3d('+(state.offsetX+sdx)+'px,'+(state.offsetY+sdy)+'px,0) scale('+ssx+','+ssy+')':baseTransform()+' scale(1,1)';
  const endTf=anchoredShellTf(restRect,navRect,.955);
  state.backdropAnim=backdrop.animate([{opacity:visualBackdropOp},{opacity:0}],{duration,easing:SPRING});
  state.shellAnim=shell.animate([{transform:startTf,opacity:visualShellOp},{transform:endTf,opacity:0}],{duration,easing:SPRING});
  state.shellAnim.onfinish=()=>finish(token);
 }
 function destroyOverlay(){
  cancelShellMotion();state.closing=false;state.closeToken=null;state.innerModalOpen=false;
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
  backdrop.style.cssText='position:fixed;inset:0;z-index:9000;display:flex;align-items:center;justify-content:center;padding:24px;opacity:0;pointer-events:none;visibility:hidden';
  backdrop.addEventListener('mousedown',e=>{
   if(e.target===backdrop)hide();
  });
  const shell=document.createElement('section');
  shell.dataset.modelBridgeOverlay='';
  shell.setAttribute('role','dialog');
  shell.setAttribute('aria-label','模型连接');
  shell.style.cssText='position:relative;display:flex;flex-direction:column;border-radius:14px;overflow:clip;min-width:340px;min-height:360px';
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
  ctrls.style.cssText='display:flex;align-items:center;gap:2px;flex:none;padding:4px;margin:-4px';
  ctrls.addEventListener('pointerdown',e=>e.stopPropagation());
  ctrls.addEventListener('dblclick',e=>e.stopPropagation());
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
   morphShellSize(shell);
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
   morphShellSize(shell);
  });
  header.addEventListener('pointerdown',e=>{
   if(e.button!==0||e.target.closest('button'))return;
   cancelShellMotion();
   header.style.cursor='grabbing';
   const startX=e.clientX-state.offsetX,startY=e.clientY-state.offsetY;
   header.setPointerCapture(e.pointerId);
   const onMove=ev=>{
    const limX=Math.max(120,Math.round(window.innerWidth*0.36));
    const limY=Math.max(80,Math.round(window.innerHeight*0.32));
    state.offsetX=Math.max(-limX,Math.min(limX,ev.clientX-startX));
    state.offsetY=Math.max(-limY,Math.min(limY,ev.clientY-startY));
    shell.style.transform=baseTransform();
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
  frame.onload=()=>{syncOverlayTheme();try{frame.contentWindow?.postMessage({type:'bridge-host-visibility',visible:backdrop.dataset.open==='true'},target.origin)}catch{}};
  shell.append(header,frame);
  backdrop.append(shell);
  document.body.append(backdrop);
  applyWindowGeometry(shell);
  syncOverlayTheme();
  return backdrop;
 }
 function toggleOpen(){
  const existing=document.querySelector('[data-model-bridge-backdrop]');
  if(existing?.dataset.open==='true'){hide();return;}
  const wasClosing=Boolean(state.closing&&existing);
  const oldShell=wasClosing?existing.querySelector('[data-model-bridge-overlay]'):null;
  const resumeRect=oldShell?.getBoundingClientRect?.()||null;
  const resumeBackdropOp=wasClosing?opacityOf(existing):0,resumeShellOp=wasClosing?opacityOf(oldShell):0;
  const backdrop=ensureOverlay(),shell=backdrop.querySelector('[data-model-bridge-overlay]'),frame=shell?.querySelector('iframe');
  state.closing=false;state.closeToken=null;
  cancelShellMotion();syncOverlayTheme();applyWindowGeometry(shell);
  backdrop.dataset.open='true';
  try{frame?.contentWindow?.postMessage({type:'bridge-host-visibility',visible:true},new URL(state.url).origin)}catch{}
  backdrop.style.visibility='visible';backdrop.style.pointerEvents='auto';backdrop.style.opacity='1';
  setNavActive(true);
  frame?.focus?.();
  if(!shell||typeof shell.animate!=='function')return;
  if(reduced()){
   state.backdropAnim=backdrop.animate([{opacity:wasClosing?resumeBackdropOp:0},{opacity:1}],{duration:120,easing:'ease-out'});
   return;
  }
  const navBtn=document.querySelector('[data-model-bridge-manage-nav]');
  const navRect=!resumeRect&&navBtn&&typeof navBtn.getBoundingClientRect==='function'?navBtn.getBoundingClientRect():null;
  const restRect=typeof shell.getBoundingClientRect==='function'?shell.getBoundingClientRect():null;
  state.backdropAnim=backdrop.animate([{opacity:wasClosing?resumeBackdropOp:0},{opacity:1}],{duration:175,easing:SPRING});
  if(restRect&&restRect.width>0){
   let startTf=anchoredShellTf(restRect,navRect,.955);
   if(resumeRect&&resumeRect.width>0){
    const dx=resumeRect.left+resumeRect.width/2-(restRect.left+restRect.width/2);
    const dy=resumeRect.top+resumeRect.height/2-(restRect.top+restRect.height/2);
    const sx=Math.max(.08,Math.min(1.05,resumeRect.width/restRect.width)),sy=Math.max(.04,Math.min(1.05,resumeRect.height/restRect.height));
    startTf='translate3d('+(state.offsetX+dx)+'px,'+(state.offsetY+dy)+'px,0) scale('+sx+','+sy+')';
   }
   const openAnim=shell.animate([
    {transform:startTf,opacity:wasClosing?resumeShellOp:0},
    {transform:baseTransform()+' scale(1,1)',opacity:1}
   ],{duration:175,easing:SPRING});
   state.shellAnim=openAnim;
   openAnim.onfinish=()=>{if(state.shellAnim===openAnim)state.shellAnim=null;};
  }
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
   if(state.innerModalOpen){
    document.querySelector('[data-model-bridge-overlay]')?.querySelector('iframe')?.contentWindow?.postMessage({type:'bridge-host-escape'},'*');
    return;
   }
   hide();
  }
 };
 state.msgHandler=e=>{
  const frame=document.querySelector('[data-model-bridge-overlay]')?.querySelector('iframe');
  if(!frame||e.source!==frame.contentWindow||e.origin!==new URL(state.url).origin)return;
  if(e.data?.type==='bridge-modal-state')state.innerModalOpen=Boolean(e.data.open);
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
  clearTimeout(state.prewarmTimer);
  destroyOverlay();
  document.querySelector('[data-model-bridge-chat-nav]')?.remove();
  document.querySelector('[data-model-bridge-manage-nav]')?.remove();
 };
 sync();
 syncOverlayTheme();
 if(typeof setTimeout==='function'){
  state.prewarmTimer=setTimeout(()=>{
   state.prewarmTimer=null;
   if(window[key]===state&&document.querySelector('[data-model-bridge-manage-nav]'))ensureOverlay();
  },700);
  state.prewarmTimer?.unref?.();
 }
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
