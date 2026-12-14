import http from 'node:http';
import https from 'node:https';
import {randomBytes} from 'node:crypto';
import {gunzipSync,inflateSync,brotliDecompressSync} from 'node:zlib';
import {injectCatalogue,generateNative,PREFIX} from './native-protocol.mjs';

const OFFICIAL = new URL('https://daily-cloudcode-pa.googleapis.com');
export const OFFICIAL_ORIGINS = new Set([
  'https://daily-cloudcode-pa.googleapis.com',
  'https://cloudcode-pa.googleapis.com',
  'https://autopush-cloudcode-pa.sandbox.googleapis.com',
  'https://preprod-daily-cloudcode-pa.sandbox.googleapis.com',
]);
const GENERATE = '/v1internal:streamGenerateContent';
const CATALOGUE = '/v1internal:fetchAvailableModels';
const AUTH_CLOBBER_PATHS = new Set(['/v1internal:loadCodeAssist', '/v1internal:getUserStatus', '/v1internal:onboardUser']);
const ALLOWED_PATH = /^\/(?:v1internal|v1main|v1|v1beta|v1alpha)(?:[:/]|$)/;
const HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
]);

export function decodeBody(body, encoding) {
  const options = {maxOutputLength: 64 * 1024 * 1024};
  if (encoding === 'gzip') return gunzipSync(body, options);
  if (encoding === 'deflate') return inflateSync(body, options);
  if (encoding === 'br') return brotliDecompressSync(body, options);
  return body;
}

function forwardedHeaders(raw, drop = []) {
  const values = [];
  const connection = new Set();
  for (let i = 0; i < raw.length; i += 2) {
    if (raw[i].toLowerCase() === 'connection') {
      raw[i + 1].split(',').forEach(x => connection.add(x.trim().toLowerCase()));
    }
  }
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i].toLowerCase();
    if (!HOP.has(name) && !connection.has(name) && !drop.includes(name)) values.push(raw[i], raw[i + 1]);
  }
  return values;
}

export async function readBounded(req, max = 64 * 1024 * 1024) {
  let size = 0;
  const parts = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw new Error('请求超出本地转发上限');
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}

function fail(res, status, message) {
  if(res.destroyed||res.writableEnded)return;
  if (res.headersSent) return res.destroy();
  res.writeHead(status, {'Content-Type': 'application/json'});
  res.end(JSON.stringify({error: {code: status, status: 'FAILED_PRECONDITION', message}}));
}

export async function startNativeProxy({
  onRecord = () => {},
  onCatalogue = () => {},
  onEnvelope = () => {},
  onAuthEndpointClobber = () => {},
  sessions,
  upstream = OFFICIAL,
  inject = injectCatalogue,
  generate = generateNative,
} = {}) {
  upstream = new URL(upstream);
  if (!OFFICIAL_ORIGINS.has(upstream.origin) && !['127.0.0.1', 'localhost'].includes(upstream.hostname)) {
    throw new Error('官方转发仅允许固定官方端点');
  }
  const prefix = '/native/' + randomBytes(24).toString('hex');
  const agent = upstream.protocol === 'https:' ? new https.Agent({keepAlive: true}) : new http.Agent({keepAlive: true});
  let lastCatalogue = null;
  let activeExternalStreams = 0;
  let lastExternalAt = 0;
  let clobberSeq = 0;
  let pendingClobber = false;
  // A setter can produce one loadCodeAssist echo. Only a request that starts
  // and finishes inside that setter can be its echo. Never mute a whole batch.
  let writing = null;
  // Host session hash -> last time that session's generate traffic reached this
  // local endpoint. Reaching us at all proves the host endpoint was local then.
  const sessionSeen = new Map();
  function noteSession(envelope) {
    const id = envelope?.request?.sessionId;
    if ((typeof id !== 'string' && typeof id !== 'number') || id === '') return;
    const key = String(id);
    sessionSeen.delete(key);
    sessionSeen.set(key, Date.now());
    if (sessionSeen.size > 512) sessionSeen.delete(sessionSeen.keys().next().value);
  }
  function invalidate(path, status) {
    pendingClobber = true;
    onAuthEndpointClobber({path, status, seq: ++clobberSeq});
  }
  function expireWrite() {
    if (writing && Date.now() >= writing.deadline) {
      writing = null;
      invalidate('endpoint-write-timeout', 0);
    }
  }

  const server = http.createServer(async (req, res) => {
    try{
    if (!req.url?.startsWith(prefix + '/')) {
      req.resume();
      res.writeHead(404);
      return res.end();
    }
    const relative = req.url.slice(prefix.length);
    let pathname;
    try {
      const parsed = new URL(upstream.origin + relative);
      if (parsed.origin !== upstream.origin || relative.includes('..') || !ALLOWED_PATH.test(parsed.pathname)) throw Error();
      pathname = parsed.pathname;
    } catch {
      req.resume();
      res.writeHead(404);
      return res.end();
    }

    expireWrite();
    const candidate = pathname === '/v1internal:loadCodeAssist' ? writing : null;
    let body = null;
    let value;
    if (pathname === GENERATE) {
      try {
        body = await readBounded(req);
        const decoded = decodeBody(body, req.headers['content-encoding']);
        value = JSON.parse(decoded.toString('utf8'));
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error();
        onEnvelope(value);
        noteSession(value);
      } catch {
        return fail(res, 400, '生成请求格式不兼容，未转发至任何模型服务');
      }
    }

    const model = value?.model || value?.request?.model;
    if (pathname === GENERATE) {
      const knownOfficial = sessions?.officialModelIds?.has(model);
      const route = sessions?.resolve(value) || (!knownOfficial && typeof model === 'string' && model.startsWith(PREFIX) ? model : null);
      if (route) {
        activeExternalStreams++;
        lastExternalAt = Date.now();
        try {
          return await generate({model: route, request: value.request || {}}, res, {onRecord});
        } catch (err) {
          return fail(res, 400, err?.message || '第三方原生模型未注册或参数不兼容，未回退官方服务');
        } finally {
          activeExternalStreams = Math.max(0, activeExternalStreams - 1);
          noteSession(value);
          lastExternalAt = Date.now();
        }
      }
    }

    // Only the model catalogue response may be rewritten (and only when external models exist).
    // Non-generate official requests stream directly without request-body buffering.
    const target = new URL(upstream.origin + relative);
    const client = upstream.protocol === 'https:' ? https : http;
    const catalogue = pathname === CATALOGUE;
    if (!catalogue) {
      onRecord({
        time: new Date().toISOString(),
        destination: 'official',
        path: pathname,
        model: typeof model === 'string' ? model : undefined,
        generation: pathname === GENERATE,
      });
    }

    const requestHeaders =
      body !== null
        ? [
            'Host',
            target.host,
            ...forwardedHeaders(req.rawHeaders, ['content-length']),
            ...(body.length || req.headers['content-length'] !== undefined ? ['Content-Length', String(body.length)] : []),
          ]
        : ['Host', target.host, ...forwardedHeaders(req.rawHeaders)];

    const outgoing = client.request(target, {method: req.method, agent, headers: requestHeaders}, incoming => {
      if (catalogue && incoming.statusCode === 200) {
        const chunks = [];
        let size = 0;
        incoming.on('data', c => {
          size += c.length;
          if (size > 16 * 1024 * 1024) incoming.destroy(new Error('Catalogue too large'));
          else chunks.push(c);
        });
        incoming.on('end', () => {
          const original = Buffer.concat(chunks);
          try {
            const parsed = JSON.parse(decodeBody(original, incoming.headers['content-encoding']).toString('utf8'));
            lastCatalogue = parsed;
            onCatalogue(parsed);
            const augmented = inject(parsed);
            const externalIds = Object.keys(augmented.models || {}).filter(id => !Object.hasOwn(parsed.models || {}, id));
            sessions?.setCatalogue(augmented, {externalIds});
            if (!externalIds.length) {
              res.writeHead(incoming.statusCode, forwardedHeaders(incoming.rawHeaders));
              res.end(original);
              onRecord({time: new Date().toISOString(), destination: 'official-catalogue', status: 200, imported: 0});
              return;
            }
            const rewritten = Buffer.from(JSON.stringify(augmented));
            res.writeHead(200, [
              ...forwardedHeaders(incoming.rawHeaders, ['content-length', 'content-encoding', 'etag', 'content-md5']),
              'Content-Length',
              String(rewritten.length),
            ]);
            res.end(rewritten);
            onRecord({time: new Date().toISOString(), destination: 'official-catalogue', status: 200, imported: externalIds.length});
          } catch {
            if(res.headersSent||res.writableEnded||res.destroyed)return;
            res.writeHead(incoming.statusCode, forwardedHeaders(incoming.rawHeaders));
            res.end(original);
          }
        });
        incoming.on('error', () => res.destroy());
        return;
      }
      res.writeHead(incoming.statusCode, forwardedHeaders(incoming.rawHeaders));
      res.flushHeaders?.();
      if (AUTH_CLOBBER_PATHS.has(pathname)) {
        res.once('close', () => {
          expireWrite();
          if (candidate && candidate === writing && !candidate.echo && res.writableFinished && incoming.statusCode === 200) {
            candidate.echo = true;
            return;
          }
          invalidate(pathname, incoming.statusCode);
        });
      }
      incoming.pipe(res);
      incoming.on('error', () => res.destroy());
    });
    res.on('close', () => {
      if (!res.writableFinished) outgoing.destroy();
      if (pathname === GENERATE) noteSession(value);
    });
    outgoing.on('error', () => fail(res, 502, 'Official endpoint connection failed'));
    if (body !== null) {
      outgoing.end(body);
    } else {
      req.on('error', () => outgoing.destroy());
      req.pipe(outgoing);
    }
    }catch(error){fail(res,Number.isInteger(error.status)?error.status:400,error.message||'本地原生请求处理失败');}
  });

  server.requestTimeout = 0;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}${prefix}`,
    port: server.address().port,
    getCatalogue: () => lastCatalogue,
    activeExternalStreams: () => activeExternalStreams,
    lastExternalAt: () => lastExternalAt,
    sessionSeenAgo(id) {
      const at = sessionSeen.get(String(id));
      return at ? Date.now() - at : null;
    },
    beginEndpointWrite() {
      expireWrite();
      if (writing) throw new Error('模型通道正在更新，请稍后发送');
      writing = {id: randomBytes(16).toString('hex'), deadline: Date.now() + 25000, echo: false};
      return {writeId: writing.id, clobberSeq};
    },
    endEndpointWrite(id, success) {
      expireWrite();
      if (!writing || writing.id !== id) return false;
      writing = null;
      if (!success) invalidate('endpoint-write-unconfirmed', 0);
      return true;
    },
    writeInProgress() { expireWrite(); return Boolean(writing); },
    clobberSeq: () => clobberSeq,
    hasPendingClobber: () => pendingClobber,
    acknowledgeClobber: seq => {
      if (seq !== clobberSeq || writing) return false;
      pendingClobber = false;
      return true;
    },
    externalIds: () =>
      lastCatalogue ? Object.keys(inject(lastCatalogue).models || {}).filter(id => !Object.hasOwn(lastCatalogue.models || {}, id)) : [],
    close: () =>
      new Promise(resolve => {
        server.closeAllConnections();
        agent.destroy();
        server.close(resolve);
      }),
  };
}
