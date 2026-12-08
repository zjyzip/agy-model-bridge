import http from 'node:http';
import https from 'node:https';
import {Readable,pipeline} from 'node:stream';
import {createGunzip,createInflate,createBrotliDecompress} from 'node:zlib';

// A paid streaming POST uses its caller's abort deadline for both headers and
// body. Node's built-in fetch otherwise imposes an independent 300s deadline.
// No redirects or automatic request replays are performed here.
export function providerFetch(raw,init={}) {
  const url=new URL(raw);
  if(!['http:','https:'].includes(url.protocol))return Promise.reject(new Error('Unsupported upstream protocol'));
  return new Promise((resolve,reject)=>{
    init.signal?.throwIfAborted();
    let settled=false,body;
    const fail=error=>{
      if(settled){body?.destroy(error);return;}
      settled=true;const wrapped=new TypeError('fetch failed',{cause:error});reject(wrapped);
    };
    const req=(url.protocol==='https:'?https:http).request(url,{
      method:init.method||'GET',headers:init.headers,agent:false,
    },incoming=>{
      const status=incoming.statusCode||502;
      if(status>=300&&status<400){incoming.resume();fail(new Error('供应商重定向已拒绝'));return;}
      const encoding=String(incoming.headers['content-encoding']||'').toLowerCase();
      body=encoding==='gzip'?createGunzip():encoding==='deflate'?createInflate():encoding==='br'?createBrotliDecompress():incoming;
      if(body!==incoming)pipeline(incoming,body,()=>{});
      const headers=new Headers();
      for(let i=0;i<incoming.rawHeaders.length;i+=2){const name=incoming.rawHeaders[i];if(body!==incoming&&/^(content-encoding|content-length)$/i.test(name))continue;headers.append(name,incoming.rawHeaders[i+1]);}
      incoming.once('aborted',()=>body.destroy(new Error('供应商响应连接中断')));
      body.once('close',()=>{init.signal?.removeEventListener('abort',abort);if(!incoming.complete)req.destroy();});
      body.once('error',()=>{});
      try{const response=new Response([204,205,304].includes(status)?null:Readable.toWeb(body),{status,headers});settled=true;resolve(response);}
      catch(error){incoming.destroy();fail(error);}
    });
    const abort=()=>{const error=init.signal.reason||new DOMException('Aborted','AbortError');req.destroy(error);body?.destroy(error);};
    init.signal?.addEventListener('abort',abort,{once:true});
    req.once('error',error=>{init.signal?.removeEventListener('abort',abort);fail(error);});
    req.end(init.body);
  });
}
