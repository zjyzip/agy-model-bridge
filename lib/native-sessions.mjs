import {join} from 'node:path';
import {atomicJson,readJson,root} from './store.mjs';
import {resolveNative,PREFIX} from './native-protocol.mjs';
import {readAuxiliaryJson} from './process-lock.mjs';

const file = join(root, 'native-sessions.json');
const executorFile = join(root, 'native-executor-sessions.json');

export function sessionHash(id) {
  let hash = 0xcbf29ce484222325n;
  for (const byte of Buffer.from(id, 'utf8')) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  }
  return BigInt.asIntN(64, hash).toString();
}

function enumKeys(value) {
  const match = /^MODEL_PLACEHOLDER_M(\d+)$/.exec(String(value));
  return match ? [value, Number(match[1]) + 1000] : [value];
}

export class NativeSessions {
  constructor({persist = true} = {}) {
    this.persist = persist;
    const valid=x=>Array.isArray(x)&&x.every(p=>Array.isArray(p)&&p.length===2&&p.every(v=>typeof v==='string'));
    const primary=persist?readAuxiliaryJson(file,[],valid):{value:[],warning:''};
    const executors=persist?readAuxiliaryJson(executorFile,[],valid):{value:[],warning:''};
    this.warnings=[primary.warning,executors.warning].filter(Boolean);
    this.persistenceError='';
    this.routes = new Map(primary.value);
    this.hybridExecutors = new Map(executors.value);
    this.enums = new Map();
    this.officialEnums = new Set();
    this.officialModelIds = new Set();
  }

  setCatalogue(catalogue, {externalIds} = {}) {
    const knownIds = externalIds ? new Set(externalIds) : null;
    this.enums.clear();
    this.officialEnums.clear();
    this.officialModelIds.clear();
    for (const [id, m] of Object.entries(catalogue.models || {})) {
      const owned = knownIds ? knownIds.has(id) : id.startsWith(PREFIX) && !!resolveNative(id);
      if (owned && resolveNative(id)) {
        for (const key of enumKeys(m.model)) this.enums.set(key, id);
      } else {
        this.officialModelIds.add(id);
        for (const key of enumKeys(m.model)) this.officialEnums.add(key);
      }
    }
  }

  resolveExternalSelection(modelId, modelEnum) {
    const explicit = modelEnum !== undefined && modelEnum !== null && modelEnum !== 0;
    const byEnum = this.enums.get(modelEnum);
    const byId = resolveNative(modelId) && !this.officialModelIds.has(modelId) ? modelId : undefined;
    if (explicit && this.officialEnums.has(modelEnum)) {
      return {explicitOfficial: true, externalId: undefined};
    }
    if (explicit && byId && byEnum !== byId) {
      throw new Error('第三方模型编号已过期或与模型不匹配，消息未发送');
    }
    if (explicit && !byEnum && typeof modelId === 'string' && modelId.startsWith(PREFIX)) {
      throw new Error('第三方模型编号已过期或与模型不匹配，消息未发送');
    }
    return {explicitOfficial: false, externalId: explicit ? byEnum : byId};
  }

  pin({cascadeId, baseCascadeId, modelId, modelEnum, executionModelId, executionModelEnum}) {
    if (typeof cascadeId !== 'string' || !/^[a-zA-Z0-9_-]{8,128}$/.test(cascadeId)) {
      throw new Error('原生会话标识无效');
    }
    const hash = sessionHash(cascadeId);
    const primary = this.resolveExternalSelection(modelId, modelEnum);
    const hasExecArg =
      (executionModelEnum !== undefined && executionModelEnum !== null && executionModelEnum !== 0) ||
      (typeof executionModelId === 'string' && executionModelId.length > 0);
    const exec = hasExecArg ? this.resolveExternalSelection(executionModelId, executionModelEnum) : {explicitOfficial: false, externalId: undefined};

    let primaryExternal = primary.externalId;
    let executorExternal = exec.externalId;

    if (
      !primaryExternal &&
      !primary.explicitOfficial &&
      !modelId &&
      !executorExternal &&
      !hasExecArg &&
      typeof baseCascadeId === 'string' &&
      /^[a-zA-Z0-9_-]{8,128}$/.test(baseCascadeId)
    ) {
      const parentHash = sessionHash(baseCascadeId);
      const parentPrimary = this.routes.get(parentHash);
      const parentExecutor = this.hybridExecutors.get(parentHash);
      if (parentPrimary && resolveNative(parentPrimary) && !this.officialModelIds.has(parentPrimary)) {
        primaryExternal = parentPrimary;
      }
      if (parentExecutor && resolveNative(parentExecutor) && !this.officialModelIds.has(parentExecutor)) {
        executorExternal = parentExecutor;
      }
    }

    if (primary.explicitOfficial) {
      this.routes.delete(hash);
      if (executorExternal) {
        this.hybridExecutors.set(hash, executorExternal);
      } else {
        this.hybridExecutors.delete(hash);
      }
      this.save();
      return {
        external: Boolean(executorExternal),
        modelId: null,
        ...(executorExternal ? {executionModelId: executorExternal} : {}),
      };
    }

    if (primaryExternal) {
      this.routes.set(hash, primaryExternal);
      if (executorExternal) this.hybridExecutors.set(hash, executorExternal);
      else if (exec.explicitOfficial) this.hybridExecutors.delete(hash);
    } else {
      this.routes.delete(hash);
      if (executorExternal) this.hybridExecutors.set(hash, executorExternal);
      else this.hybridExecutors.delete(hash);
    }
    this.save();
    return {
      external: Boolean(primaryExternal || executorExternal),
      modelId: primaryExternal || null,
      ...(executorExternal ? {executionModelId: executorExternal} : {}),
    };
  }

  isExternalChoice(modelId, modelEnum) {
    if (modelEnum !== undefined && modelEnum !== null && modelEnum !== 0) return this.enums.get(modelEnum);
    return !this.officialModelIds.has(modelId) && resolveNative(modelId) ? modelId : undefined;
  }

  externalHashes(allowedIds = null) {
    const allowed = allowedIds ? new Set(allowedIds) : null;
    const out = new Set();
    const collect = map => {
      for (const [hash, modelId] of map.entries()) {
        if (!modelId || this.officialModelIds.has(modelId)) continue;
        if (allowed ? !allowed.has(modelId) : !(String(modelId).startsWith(PREFIX) || resolveNative(modelId))) continue;
        out.add(hash);
      }
    };
    collect(this.routes);
    collect(this.hybridExecutors);
    return [...out];
  }

  resolve(envelope) {
    const model = envelope?.model;
    if (this.officialModelIds.has(model)) {
      // An explicit official main-generation choice clears any stale primary pin,
      // while preserving hybridExecutors if this is a mixed Official-Planner + External-Executor session.
      if (envelope.requestType === 'agent') {
        const hash = String(envelope.request?.sessionId || '');
        if (this.routes.delete(hash)) this.save();
        return undefined;
      }
    } else if (resolveNative(model)) {
      return model;
    }
    // Session pins are exclusively for known background operations on pure external sessions.
    if (envelope?.requestType !== 'checkpoint') return undefined;
    return this.routes.get(String(envelope.request?.sessionId || ''));
  }

  save() {
    if (!this.persist) return;
    while (this.routes.size > 3000) this.routes.delete(this.routes.keys().next().value);
    while (this.hybridExecutors.size > 3000) this.hybridExecutors.delete(this.hybridExecutors.keys().next().value);
    try{atomicJson(file, [...this.routes]);atomicJson(executorFile, [...this.hybridExecutors]);this.persistenceError='';}
    catch{this.persistenceError='会话路由暂未写入磁盘；当前进程路由仍保留';}
  }
}
