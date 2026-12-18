// CDP transport and read-only closure discovery for module-wrapped renderers.
// No debugger pauses, bundle rewriting or speculative Redux dispatches.
export async function evaluateCdp(target, expression, discoverBindings = false) {
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve,reject) => {
    const timer=setTimeout(()=>{ws.close();reject(new Error('界面调试连接超时'));},8000);
    ws.addEventListener('open',()=>{clearTimeout(timer);resolve();},{once:true});
    ws.addEventListener('error',()=>{clearTimeout(timer);reject(new Error('界面调试连接失败'));},{once:true});
  });
  let sequence=0;
  const command=(method,params={})=>new Promise((resolve,reject)=>{
    const id=++sequence;
    const cleanup=()=>{clearTimeout(timer);ws.removeEventListener('message',receive);ws.removeEventListener('close',closed);};
    const timer=setTimeout(()=>{cleanup();reject(new Error('界面接口超时'));},25000);
    const closed=()=>{cleanup();reject(new Error('原生窗口已关闭或刷新'));};
    const receive=event=>{
      const data=JSON.parse(event.data);if(data.id!==id)return;cleanup();
      if(data.error){
        const detail=String(data.error.message||'').split(/\r?\n/)[0];
        reject(new Error((data.error.code===-32601?'原生调试接口不支持 '+method:'原生调试接口调用失败 ('+method+')')+(detail?': '+detail:'')));
      }else resolve(data.result);
    };
    ws.addEventListener('message',receive);ws.addEventListener('close',closed,{once:true});
    ws.send(JSON.stringify({id,method,params}));
  });
  const checked=result=>{
    if(result?.exceptionDetails){const text=result.exceptionDetails.exception?.description||'';const line=text.split('\n').find(x=>/^(?:[A-Za-z]*Error|DOMException):/.test(x));throw new Error(line||text.split('\n')[0]||'界面脚本执行失败');}
    return result?.result;
  };
  const properties=async objectId=>(await command('Runtime.getProperties',{objectId,ownProperties:true}));
  const scopes=async objectId=>{
    const props=await properties(objectId),scope=props.internalProperties?.find(p=>p.name==='[[Scopes]]')?.value;
    if(!scope?.objectId)return [];
    return (await properties(scope.objectId)).result.filter(p=>p.value?.objectId&&p.value.description!=='Global');
  };
  const group='agy-discovery-'+Date.now()+'-'+Math.random().toString(16).slice(2);
  try {
    if(discoverBindings){
      const scope=await command('Runtime.globalLexicalScopeNames',{});
      if(!Array.isArray(scope.names))throw new Error('原生运行时不支持语义绑定枚举');
      if(scope.names.length){expression=`((__AGY_RENDERER_BINDINGS__)=>(${expression}))(${JSON.stringify(scope.names)})`;}
      else {
        const anchor=`(()=>{for(const e of document.querySelectorAll('[data-testid="model-selector-trigger"],a[href="/customizations"],#root > *')){let f=e[Object.keys(e).find(k=>k.startsWith('__reactFiber$'))];for(;f;f=f.return){const v=f.tag===10?f.memoizedProps?.value:null;if(v?.store?.getState)return v.store.getState}}throw Error('原生 Redux store 尚未就绪')})()`;
        const getter=checked(await command('Runtime.evaluate',{expression:anchor,objectGroup:group}));
        if(!getter?.objectId)throw new Error('原生 store 作用域不可读');
        const existing=checked(await command('Runtime.evaluate',{expression:`window.__agyNativeRuntimeBindings?.version===2&&window.__agyNativeRuntimeBindings.anchor===(${anchor})?window.__agyNativeRuntimeBindings.values:null`,objectGroup:group}));
        let values=existing;
        if(!values?.objectId||values.subtype==='null'){
          const getterScopes=await scopes(getter.objectId);
          const entries=new Map(),localFunctions=[];
          for(const scope of getterScopes){
            const props=(await properties(scope.value.objectId)).result;
            for(const p of props){
              if(!p.value?.objectId)continue;
              const v=p.value,src=v.description||'';
              if(v.type==='object'||v.type==='function'&&src.length<8000&&(/getAvailableModels|fetchedAtMs|prepareAction did not return an object|\.get\(|\.set\(/.test(src)))entries.set(p.name,p);
              if(props.length<100&&v.type==='function')localFunctions.push(v);
            }
          }
          // Some host builds wrap combineReducers in a two-argument forwarding function.
          // Follow only transparent calls, resolve the captured target, and still
          // require Redux's reducer contract before accepting any reducer table.
          const forwardedTarget=source=>{
            const match=/^(?:function(?:\s+[A-Za-z_$][\w$]*)?\s*\(\s*([A-Za-z_$][\w$]*)\s*,\s*([A-Za-z_$][\w$]*)\s*\)\s*\{\s*return\s+([A-Za-z_$][\w$]*)\s*\(\s*\1\s*,\s*\2\s*\)\s*;?\s*\}|\(\s*([A-Za-z_$][\w$]*)\s*,\s*([A-Za-z_$][\w$]*)\s*\)\s*=>\s*(?:\{\s*return\s+([A-Za-z_$][\w$]*)\s*\(\s*\4\s*,\s*\5\s*\)\s*;?\s*\}|([A-Za-z_$][\w$]*)\s*\(\s*\4\s*,\s*\5\s*\)))$/.exec(source);
            return match?.[3]||match?.[6]||match?.[7]||null;
          };
          const reducers=[];
          const inspectReducer=async(fn,depth=0)=>{
            const source=fn.description||'',forward=forwardedTarget(source);
            if(!source.includes('returned undefined')&&!forward)return;
            const localScopes=[];
            for(const scope of await scopes(fn.objectId)){
              const props=(await properties(scope.value.objectId)).result;
              localScopes.push(props);
            }
            if(forward){
              if(depth>=3)return;
              // Include large scopes when resolving shadowing, but never scan
              // their arbitrary objects as potential Redux reducer tables.
              const target=localScopes.map(props=>props.find(p=>p.name===forward)).find(Boolean)?.value;
              if(target?.type==='function'&&target.objectId)await inspectReducer(target,depth+1);
              return;
            }
            for(const props of localScopes){
              if(props.length>100)continue;
              for(const p of props){
                if(p.value?.type!=='object'||!p.value.objectId)continue;
                const fields=(await properties(p.value.objectId)).result;
                const reducer=fields.find(p=>p.name==='userStatus'&&p.value?.type==='function');
                if(reducer)reducers.push(reducer.value);
              }
            }
          };
          for(const fn of localFunctions)await inspectReducer(fn);
          // CDP may issue different objectIds for the very same function. Check
          // identity inside the renderer; source text is not an identity check.
          let reducer;
          if(reducers.length){
            const candidates=checked(await command('Runtime.evaluate',{expression:'new Set()',objectGroup:group}));
            for(let i=0;i<reducers.length;i+=180){
              checked(await command('Runtime.callFunctionOn',{objectId:candidates.objectId,functionDeclaration:'function(...values){for(const value of values)this.add(value);}',arguments:reducers.slice(i,i+180).map(r=>({objectId:r.objectId})),objectGroup:group}));
            }
            reducer=checked(await command('Runtime.callFunctionOn',{objectId:candidates.objectId,functionDeclaration:"function(){if(this.size!==1)throw Error('未定位到唯一的原生 userStatus reducer 表，未修改账号状态');return this.values().next().value;}",objectGroup:group}));
          }
          if(!reducer?.objectId)throw new Error('未定位到唯一的原生 userStatus reducer 表，未修改账号状态');
          values=checked(await command('Runtime.evaluate',{expression:'new Map()',objectGroup:group}));
          const list=[...entries.values()];
          for(let i=0;i<list.length;i+=180){
            const batch=list.slice(i,i+180);
            checked(await command('Runtime.callFunctionOn',{objectId:values.objectId,functionDeclaration:'function(names,...values){for(let i=0;i<names.length;i++)this.set(names[i],values[i]);}',arguments:[{value:batch.map(p=>p.name)},...batch.map(p=>({objectId:p.value.objectId}))],objectGroup:group}));
          }
          checked(await command('Runtime.callFunctionOn',{objectId:values.objectId,functionDeclaration:`function(reducer,anchor){const actions=[...new Set([...this.values()].filter(v=>typeof v==='function'&&v.type==='userStatus/setUserStatus'))];if(actions.length!==1)throw Error('未定位到唯一的 userStatus action，未修改账号状态');for(const[name,value]of this){const source=typeof value==='function'?Function.prototype.toString.call(value):'';const provider=value&&typeof value==='object'?Object.getOwnPropertyDescriptor(value,'stateProvider')?.value:null;const keep=value instanceof WeakMap||provider?.getState&&provider?.setState||typeof value==='function'&&source.length<8000&&/getAvailableModels|fetchedAtMs|\\.get\\(|\\.set\\(/.test(source);if(!keep)this.delete(name);}this.set('@userStatusSlice',{name:'userStatus',reducer,actions:{setUserStatus:actions[0]}});Object.defineProperty(window,'__agyNativeRuntimeBindings',{value:{version:2,anchor,values:this},writable:true,configurable:true});}`,arguments:[{objectId:reducer.objectId},{objectId:getter.objectId}],objectGroup:group}));
        }
        const result=await command('Runtime.callFunctionOn',{objectId:values.objectId,functionDeclaration:`function(){const __AGY_RENDERER_BINDINGS__={values:this,names:[...this.keys()],source:'closure'};return (${expression});}`,returnByValue:true,awaitPromise:true,objectGroup:group});
        return checked(result)?.value;
      }
    }
    return checked(await command('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true,objectGroup:group}))?.value;
  } finally {
    await command('Runtime.releaseObjectGroup',{objectGroup:group}).catch(()=>{});ws.close();
  }
}
