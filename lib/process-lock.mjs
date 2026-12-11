import {openSync,closeSync,readFileSync,writeFileSync,unlinkSync,mkdirSync,renameSync,rmdirSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';

export function isProcessAlive(pid,{platform=process.platform,probe=process.kill,enumerate=spawnSync}={}){
  if(!Number.isInteger(pid)||pid<=0)return false;
  try{probe(pid,0);return true;}catch(e){
    if(e.code!=='EPERM')return false;
    if(platform==='win32'){
      // Windows can report EPERM for a stale PID. An exact OS process listing
      // distinguishes it from an inaccessible live process; failure stays safe.
      const exe=join(process.env.SystemRoot||'C:/Windows','System32','tasklist.exe');
      try{
        const result=enumerate(exe,['/FO','CSV','/NH'],{encoding:'utf8',windowsHide:true,timeout:3000});
        if(!result.error&&result.status===0&&typeof result.stdout==='string'){
          const pids=result.stdout.split(/\r?\n/).map(line=>/^"(?:[^"\r\n]|"")*","(\d+)"(?:,|$)/.exec(line)?.[1]).filter(Boolean);
          // Require a valid listing; empty or unrecognized output is uncertain.
          if(pids.length)return pids.includes(String(pid));
        }
      }catch{}
    }
    return true;
  }
}
export function acquireProcessLock(file){
  mkdirSync(dirname(file),{recursive:true});
  const nonce=randomUUID();
  for(let attempt=0;attempt<2;attempt++){
    try{
      const fd=openSync(file,'wx',0o600);
      try{writeFileSync(fd,JSON.stringify({pid:process.pid,nonce}));}finally{closeSync(fd);}
      return ()=>{try{const value=JSON.parse(readFileSync(file,'utf8'));if(value.nonce===nonce)unlinkSync(file);}catch{}};
    }catch(error){
      if(error.code!=='EEXIST')throw error;
      let raw,value;
      try{raw=readFileSync(file,'utf8');value=JSON.parse(raw);}catch{return null;}
      if(isProcessAlive(value.pid))return null;
      // Serialize stale-lock reclamation across starting processes. A creator
      // can publish between checks; never unlink that new owner's record.
      const recovery=file+'.recovery';
      try{mkdirSync(recovery);}catch{return null;}
      try{if(readFileSync(file,'utf8')!==raw)return null;unlinkSync(file);}catch{return null;}
      finally{try{rmdirSync(recovery);}catch{}}
    }
  }
  return null;
}
// Auxiliary state can be quarantined and rebuilt; credential configuration is
// deliberately excluded. Report recovery to the manager instead of restart loops.
export function readAuxiliaryJson(file,fallback,validate=()=>true){
  try{const value=JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));if(!validate(value))throw Error('shape');return{value,warning:''};}
  catch(error){
    if(error.code==='ENOENT')return{value:fallback,warning:''};
    try{renameSync(file,file+'.corrupt-'+Date.now()+'-'+randomUUID().slice(0,6));}
    catch{ return{value:fallback,warning:'辅助状态文件无法读取，未覆盖原文件：'+file.split(/[/\\]/).at(-1)}; }
    return{value:fallback,warning:'已隔离损坏的辅助状态文件：'+file.split(/[/\\]/).at(-1)};
  }
}
