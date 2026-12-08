import {ensureRuntime} from './lib/runtime.mjs';
import {spawn} from 'node:child_process';
try{const r=await ensureRuntime();const url=`http://127.0.0.1:${r.port}/#token=${r.token}`;spawn('rundll32.exe',['url.dll,FileProtocolHandler',url],{detached:true,stdio:'ignore',windowsHide:true}).unref()}catch(e){console.error(e.message);process.exitCode=1}
