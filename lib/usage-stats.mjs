import {join} from 'node:path';
import {root, readJson, atomicJson} from './store.mjs';
import {readAuxiliaryJson} from './process-lock.mjs';
const present = n => n !== null && n !== undefined && n !== '' && Number.isFinite(Number(n)) && Number(n) >= 0;
const num = n => present(n) ? Number(n) : 0;
const dayKey = date => `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`;
const hourKey = date => dayKey(date) + 'T' + String(date.getHours()).padStart(2,'0');
const zero = () => ({requests:0, successRequests:0, errorRequests:0, inputTokens:0, cachedTokens:0, cacheWriteTokens:0, outputTokens:0, reasoningTokens:0, usageRequests:0, pricedRequests:0, costSum:0, ttftSum:0, ttftSamples:0, speedTokens:0, speedMs:0, speedSamples:0});
const sumKeys = Object.keys(zero());

export function estimateCallCost(rec) {
  const unknown = {costUsd:null, costSource:'unpriced', costAssumptions:false};
  // A failed request may still have reported billable usage. Do not guess otherwise.
  if (rec.ok === false && !rec.usageReported) return unknown;
  let input, output, cacheRatio, source;
  if (present(rec.customInputPrice) || present(rec.customOutputPrice)) {
    if ((num(rec.inputTokens) && !present(rec.customInputPrice)) || (num(rec.outputTokens) && !present(rec.customOutputPrice))) return unknown;
    input = num(rec.customInputPrice); output = num(rec.customOutputPrice); source = 'custom';
    cacheRatio = present(rec.cacheRatio) ? Number(rec.cacheRatio) : 0.25;
  } else if (rec.quotaType === 1 && present(rec.modelPrice)) {
    return {costUsd:Number(rec.modelPrice), costSource:'upstream-call', costAssumptions:false};
  } else if (present(rec.modelRatio) && !rec.billingMode?.includes('tier')) {
    input = Number(rec.modelRatio) * 2;
    output = input * (present(rec.completionRatio) ? Number(rec.completionRatio) : 1);
    cacheRatio = present(rec.cacheRatio) ? Number(rec.cacheRatio) : /^claude/i.test(rec.model) ? 0.1 : 0.25;
    source = 'upstream-ratio';
  } else return unknown;
  if (!rec.usageReported) return unknown;
  const cached = Math.min(num(rec.cachedTokens), num(rec.inputTokens));
  const write = Math.min(num(rec.cacheWriteTokens), Math.max(0, num(rec.inputTokens)-cached));
  const uncached = Math.max(0, num(rec.inputTokens)-cached-write);
  return {costUsd:(uncached*input + cached*input*cacheRatio + write*input*1.25 + num(rec.outputTokens)*output)/1e6,
    costSource:source, costAssumptions:(cached>0 && !present(rec.cacheRatio)) || write>0 || source==='upstream-ratio'};
}

function add(target, value) { for (const k of sumKeys) target[k] += num(value[k]); }
function metrics(value) {
  const v = {...value};
  v.totalTokens = v.inputTokens + v.outputTokens;
  v.uncachedInputTokens = Math.max(0, v.inputTokens-v.cachedTokens-v.cacheWriteTokens);
  v.unpricedRequests = v.requests-v.pricedRequests;
  v.totalCostUsd = v.pricedRequests ? v.costSum : null;
  v.costUsd = v.totalCostUsd; v.hasPricing = v.pricedRequests > 0;
  v.successRate = v.requests ? v.successRequests/v.requests*100 : null;
  v.cacheHitRate = v.inputTokens ? v.cachedTokens/v.inputTokens*100 : null;
  v.avgTtftMs = v.ttftSamples ? v.ttftSum/v.ttftSamples : null;
  v.avgTokPerSec = v.speedMs > 0 ? v.speedTokens/(v.speedMs/1000) : null;
  v.avgTokensPerReq = v.usageRequests ? v.totalTokens/v.usageRequests : null;
  return v;
}

export class UsageLedger {
  constructor({file=join(root,'usage-ledger.json'), now=()=>Date.now()}={}) {
    this.file=file; this.now=now; this.timer=null;
    const recovered=readAuxiliaryJson(file,{version:1,buckets:{},recent:[]},x=>x?.version===1&&x.buckets&&typeof x.buckets==='object'&&!Array.isArray(x.buckets)&&Object.values(x.buckets).every(b=>b&&typeof b==='object'&&typeof b.hour==='string'&&Number.isFinite(b.ts))&&Array.isArray(x.recent)&&x.recent.every(r=>r&&typeof r==='object'&&Number.isFinite(r.ts)));
    const stored=recovered.value;this.warning=recovered.warning;this.persistenceError='';
    this.data = stored?.version === 1 && stored.buckets && Array.isArray(stored.recent) ? stored : {version:1,buckets:{},recent:[]};
    this.prune();
  }
  prune() {
    const since=this.now()-90*864e5;
    for(const [k,b] of Object.entries(this.data.buckets)) if(!Number.isFinite(b.ts)||b.ts<since) delete this.data.buckets[k];
    this.data.recent=this.data.recent.filter(r=>r.ts>=since).slice(-120);
  }
  record(rec) {
    if(rec.destination!=='third-party') return;
    const ts=Number(rec.ts ?? Date.parse(rec.time)) || this.now();
    const durationMs=num(rec.durationMs), ttftMs=present(rec.ttftMs)?Number(rec.ttftMs):null;
    const genWindowMs=present(rec.genWindowMs)?Number(rec.genWindowMs):null;
    const usageReported=rec.usageReported===true;
    const inputTokens=usageReported?num(rec.inputTokens):0, outputTokens=usageReported?num(rec.outputTokens):0;
    const cachedTokens=Math.min(inputTokens,num(rec.cachedTokens)), cacheWriteTokens=Math.min(inputTokens-cachedTokens,num(rec.cacheWriteTokens));
    const reasoningTokens=Math.min(outputTokens,num(rec.reasoningTokens));
    const ok=rec.ok===true;
    const cost=estimateCallCost({...rec,inputTokens,outputTokens,cachedTokens,cacheWriteTokens,usageReported});
    const effectiveGenMs=genWindowMs!==null && genWindowMs>=20 ? genWindowMs : durationMs>0 ? durationMs : 0;
    const tokPerSec=ok && usageReported && effectiveGenMs>0 && outputTokens>0 ? outputTokens/(effectiveGenMs/1000):null;
    // Explicit allowlist: never persist headers, keys, request bodies, replies or free-form upstream errors.
    const r={ts, providerId:String(rec.providerId||''), providerName:String(rec.provider||'').slice(0,80), alias:String(rec.alias||''), model:String(rec.model||'').slice(0,240), displayName:String(rec.displayName||rec.model||'').slice(0,240), protocol:String(rec.protocol||'chat-completions'), status:num(rec.status), ok,
      inputTokens,outputTokens,cachedTokens,cacheWriteTokens,reasoningTokens,usageReported,ttftMs,durationMs,genWindowMs,tokPerSec,...cost,
      error:ok?'':rec.error==='cancelled'?'cancelled':'request-failed'};
    const date=new Date(ts), hour=hourKey(date), key=JSON.stringify([hour,r.alias,r.protocol]);
    const bucket=this.data.buckets[key] ||= {...zero(),ts:new Date(date.getFullYear(),date.getMonth(),date.getDate(),date.getHours()).getTime(),hour,providerId:r.providerId,providerName:r.providerName,alias:r.alias,model:r.model,displayName:r.displayName,protocol:r.protocol,costSource:r.costSource,costAssumptions:r.costAssumptions};
    Object.assign(bucket,{providerName:r.providerName,displayName:r.displayName});
    const agg={...zero(),requests:1,successRequests:ok?1:0,errorRequests:ok?0:1,inputTokens,cachedTokens,cacheWriteTokens,outputTokens,reasoningTokens,usageRequests:usageReported?1:0,pricedRequests:r.costUsd===null?0:1,costSum:r.costUsd||0,
      ttftSum:ok&&ttftMs!==null?ttftMs:0,ttftSamples:ok&&ttftMs!==null?1:0,speedTokens:tokPerSec===null?0:outputTokens,speedMs:tokPerSec===null?0:effectiveGenMs,speedSamples:tokPerSec===null?0:1};
    add(bucket,agg); bucket.costAssumptions ||= r.costAssumptions;
    if(bucket.costSource!==r.costSource) bucket.costSource='mixed';
    this.data.recent.push(r); this.prune();
    if(!this.timer) this.timer=setTimeout(()=>{this.timer=null;this.flushSync();},300).unref();
  }
  flushSync() {
    if(this.timer) {clearTimeout(this.timer);this.timer=null;}
    this.prune();try{atomicJson(this.file,this.data);this.persistenceError='';}catch{this.persistenceError='用量账本暂未写入磁盘；统计仍保留在内存';}
  }
  query({range='today',providerId=''}={}) {
    if(!['today','7d','30d','all'].includes(range)) range='today';
    const today=new Date(this.now()), start=new Date(today.getFullYear(),today.getMonth(),today.getDate());
    if(range==='7d') start.setDate(start.getDate()-6);
    if(range==='30d') start.setDate(start.getDate()-29);
    if(range==='all') start.setTime(this.now()-90*864e5);
    const end=new Date(today.getFullYear(),today.getMonth(),today.getDate()+1).getTime();
    const buckets=Object.values(this.data.buckets).filter(b=>b.ts>=start.getTime()&&b.ts<end&&(!providerId||b.providerId===providerId));
    if(range==='all'&&buckets.length) start.setTime(Math.min(...buckets.map(b=>b.ts)));
    const series=[];
    if(range==='today') {
      for(let h=0;h<24;h++) series.push({...zero(),label:String(h).padStart(2,'0')+'时',key:dayKey(today)+'T'+String(h).padStart(2,'0')});
    } else {
      const cursor=new Date(start.getFullYear(),start.getMonth(),start.getDate());
      while(cursor.getTime()<end) {series.push({...zero(),label:dayKey(cursor).slice(5),key:dayKey(cursor)});cursor.setDate(cursor.getDate()+1);}
    }
    const totals=zero(), byModel=new Map();
    for(const b of buckets) {
      add(totals,b);
      const key=JSON.stringify([b.providerId,b.alias,b.protocol]);
      const m=byModel.get(key)||{...zero(),alias:b.alias,model:b.model,displayName:b.displayName,providerId:b.providerId,providerName:b.providerName,protocol:b.protocol,costSource:b.costSource,costAssumptions:b.costAssumptions};
      add(m,b); m.costAssumptions ||= b.costAssumptions; byModel.set(key,m);
      const slot=series.find(s=>s.key===(range==='today'?b.hour:b.hour.slice(0,10)));
      if(slot) add(slot,b);
    }
    const total=metrics(totals), models=[...byModel.values()].map(metrics).sort((a,b)=>b.totalTokens-a.totalTokens);
    for(const m of models) {m.tokenSharePct=total.totalTokens?m.totalTokens/total.totalTokens*100:0;m.costSharePct=total.totalCostUsd?num(m.costUsd)/total.totalCostUsd*100:0;}
    return {range,retentionDays:90,totals:total,series:series.map(metrics),models,
      recent:this.data.recent.filter(r=>r.ts>=start.getTime()&&r.ts<end&&(!providerId||r.providerId===providerId)).slice(-80).reverse()};
  }
  clear({providerId=''}={}) {
    if(providerId) {
      for(const [k,b] of Object.entries(this.data.buckets)) if(b.providerId===providerId) delete this.data.buckets[k];
      this.data.recent=this.data.recent.filter(r=>r.providerId!==providerId);
    } else this.data={version:1,buckets:{},recent:[]};
    this.flushSync(); return {ok:true};
  }
}
