import {setTimeout as wait} from 'node:timers/promises';
import {readResponseText} from './local-http.mjs';
import {providerFetch} from './provider-fetch.mjs';

// Read lines without assuming transport chunks align with UTF-8 or CRLF boundaries.
async function* streamLines(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = '', finished = false;
  try {
    for (;;) {
      const chunk = await reader.read();
      finished = chunk.done;
      text += finished ? decoder.decode() : decoder.decode(chunk.value, {stream: true});
      if(text.length>16*1024*1024)throw new Error('流式事件超过大小上限');
      for (;;) {
        const newline = text.search(/[\r\n]/);
        if (newline < 0 || (!finished && newline === text.length - 1 && text[newline] === '\r')) break;
        const line = text.slice(0, newline);
        const size = text[newline] === '\r' && text[newline + 1] === '\n' ? 2 : 1;
        text = text.slice(newline + size);
        yield line;
      }
      if (finished) {
        if (text) yield text;
        return;
      }
    }
  } finally {
    try { if (!finished) await reader.cancel(); }
    finally { reader.releaseLock(); }
  }
}

class EventBuffer {
  constructor() { this.lines = []; }
  take(atEof = false) {
    const lines = this.lines;
    this.lines = [];
    const fields = lines.filter(line => line && !line.startsWith(':'));
    const data = fields.filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n');
    const value = data.trim();
    if (atEof && fields.length && (fields.some(line => !/^(?:data|event|id|retry):/.test(line)) || !fields.some(line => line.startsWith('data:')))) {
      throw new Error('Stream ended with an incomplete event');
    }
    if (!value) return null;
    const errorEvent = fields.some(line => /^event:\s*error\s*$/i.test(line));
    if (errorEvent && value !== '[DONE]') {
      try { JSON.parse(value); }
      catch { return JSON.stringify({error: {message: value}}); }
    }
    if (atEof && value !== '[DONE]') {
      try { JSON.parse(value); }
      catch { throw new Error('Stream ended with an incomplete event'); }
    }
    return data;
  }
}

export async function* sseData(body) {
  if (!body?.getReader) throw new Error('响应未提供可读的流式正文');
  const frame = new EventBuffer();
  for await (const line of streamLines(body)) {
    if (line.length) {frame.bytes=(frame.bytes||0)+Buffer.byteLength(line);if(frame.bytes>16*1024*1024)throw new Error('流式事件超过大小上限');frame.lines.push(line);}
    else {
      const value = frame.take();frame.bytes=0;
      if (value !== null) yield value;
    }
  }
  const tail = frame.take(true);
  if (tail !== null) yield tail;
}

function firstText(values) {
  return values.find(value => typeof value === 'string' && value.trim())?.trim() || '';
}

export function extractProviderError(parsed, rawText = '') {
  if (parsed && typeof parsed === 'object') {
    const error = parsed.error;
    const nested = error && typeof error === 'object' ? error : {};
    let message = firstText([nested.message, typeof error === 'string' ? error : '', parsed.message,
      parsed.msg, parsed.err, parsed.error_msg, parsed.detail, parsed.response?.error?.message, parsed.header?.message]);
    const upstream = firstText([nested.metadata?.raw]);
    if (upstream && (!message || message === 'Provider returned error')) message = upstream;
    const code = nested.code ?? nested.type;
    if (message && ['number', 'string', 'boolean'].includes(typeof code) && String(code) && !message.includes(String(code))) message += ` (${code})`;
    return message;
  }
  const text = String(rawText).trim();
  return text && !text.startsWith('<') ? text.replace(/\s+/g, ' ').slice(0, 240) : '';
}

export async function httpError(response) {
  let detail = '';
  try {
    const text = await readResponseText(response,256*1024);
    let parsed;
    try { parsed = JSON.parse(text); } catch {}
    detail = extractProviderError(parsed, text);
  } catch { /* A closed error stream cannot provide further detail. */ }
  const error=new Error(`Model provider returned HTTP ${response.status}${detail ? ': ' + detail.slice(0, 500) : ''}`);
  error.status=response.status;return error;
}

export async function postStream(url, init, {fetch: send = providerFetch, delay = 1000} = {}) {
  for (let retries = 0; ; retries++) {
    init.signal?.throwIfAborted();
    try { return await send(url, init); }
    catch (error) {
      // Only a refused connection is known not to have reached a listening
      // server. Resets, header/body timeouts and TLS failures can be post-send;
      // automatically replaying a paid POST would risk duplicate generation.
      if (init.signal?.aborted || !(error instanceof TypeError) || error.cause?.code !== 'ECONNREFUSED') throw error;
      if (retries === 3) {
        const cause = [error.cause.code, error.cause.message].filter(Boolean).join(': ');
        throw new Error(`${error.message}${cause ? ` (${cause})` : ''}，已自动重试 3 次`, {cause: error});
      }
      await wait(delay * 2 ** retries, undefined, {signal: init.signal});
    }
  }
}

export function responseChunk(parts, finishReason) {
  const result = {index: 0, content: {role: 'model', parts}};
  if (finishReason) result.finishReason = finishReason;
  return {candidates: [result]};
}
