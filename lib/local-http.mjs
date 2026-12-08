import {timingSafeEqual} from 'node:crypto';

export function tokenMatches(supplied,expected) {
  if(typeof supplied!=='string'||typeof expected!=='string'||!expected)return false;
  const a=Buffer.from(supplied),b=Buffer.from(expected);
  return a.length===b.length&&timingSafeEqual(a,b);
}
export function isLoopbackAuthority(authority,port,{pluginHost=false}={}) {
  if(pluginHost&&typeof authority==='string'&&/^agy-model-bridge--manager-\d+$/.test(authority))return true;
  return authority===`127.0.0.1:${port}`||authority===`localhost:${port}`||authority===`[::1]:${port}`;
}
export function sendJson(res,status,value) {
  if(res.destroyed||res.writableEnded)return false;
  if(res.headersSent){res.destroy();return false;}
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
  res.end(JSON.stringify(value));return true;
}
export async function readResponseText(response,maxBytes=16*1024*1024) {
  const reader=response.body?.getReader();
  if(!reader){const text=await response.text();if(Buffer.byteLength(text)>maxBytes)throw new Error('供应商响应过大');return text;}
  const chunks=[];let size=0,done=false;
  try{
    for(;;){const chunk=await reader.read();if(chunk.done){done=true;break;}size+=chunk.value.byteLength;if(size>maxBytes)throw new Error('供应商响应过大');chunks.push(Buffer.from(chunk.value));}
    return Buffer.concat(chunks,size).toString('utf8');
  }finally{try{if(!done)await reader.cancel();}finally{reader.releaseLock();}}
}
