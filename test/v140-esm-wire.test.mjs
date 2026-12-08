import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, readdirSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {schemaForOpenAI, toolsFor, messagesFor} from '../lib/schema-adapter.mjs';
import {sseData, postStream, extractProviderError, httpError, responseChunk} from '../lib/sse-transport.mjs';
import {SignatureStore, PLACEHOLDER_SIGNATURE} from '../lib/signature-vault.mjs';

const temp = mkdtempSync(join(tmpdir(), 'agy-esm-wire-'));
const pluginDir = fileURLToPath(new URL('../', import.meta.url));
test.after(() => rmSync(temp, {recursive: true, force: true}));
const collect = async stream => { const result = []; for await (const value of sseData(stream)) result.push(value); return result; };
function byteStream(text, size = 1) {
  const bytes = new TextEncoder().encode(text);
  let offset = 0;
  return new ReadableStream({pull(controller) {
    if (offset >= bytes.length) controller.close();
    else {controller.enqueue(bytes.slice(offset, offset + size)); offset += size;}
  }});
}
const transient = () => new TypeError('fetch failed', {cause: {code: 'ECONNREFUSED', message: 'synthetic refused connection'}});

test('ESM SSE preserves UTF-8 bytes, split CRLF boundaries, multiline data and comments', async () => {
  const input = '\uFEFF: heartbeat\r\n\r\ndata: {"text":"汉字🚀"}\r\n\r\n' +
    'id: 4\r\nevent: message\r\ndata: {"n":1,\r\ndata: "ok":true}\r\n\r\n' +
    ': ignored\r\rdata: {"end":2}\n\r\ndata: [DONE]';
  for (const size of [1, 2, 3, 7, 128]) {
    const body = byteStream(input, size);
    assert.deepEqual(await collect(body), ['{"text":"汉字🚀"}', '{"n":1,\n"ok":true}', '{"end":2}', '[DONE]']);
    assert.equal(body.locked, false);
  }
});

test('ESM SSE wraps plain error events and accepts complete JSON tails only', async () => {
  const error = await collect(byteStream('event: error\ndata: temporarily unavailable\n\n'));
  assert.deepEqual(JSON.parse(error[0]), {error: {message: 'temporarily unavailable'}});
  const structured = '{"error":{"message":"rate limited"}}';
  assert.deepEqual(await collect(byteStream('event: error\ndata: ' + structured)), [structured]);
  assert.deepEqual(await collect(byteStream('data: {"complete":true}\n')), ['{"complete":true}']);
  assert.deepEqual(await collect(byteStream(': comment only')), []);
  for (const input of ['data: {"broken":', 'unframed response', 'event: message', 'data: {"text":"unfinished']) {
    const body = byteStream(input);
    await assert.rejects(collect(body), /incomplete event/);
    assert.equal(body.locked, false);
  }
});

test('ESM SSE cancels on consumer break or throw and releases the reader lock', async () => {
  for (const fail of [false, true]) {
    let cancelled = 0;
    const body = new ReadableStream({start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"first":1}\n\ndata: {"second":2}\n\n'));
    }, cancel() {cancelled++;}});
    const consume = async () => {
      for await (const value of sseData(body)) {
        assert.equal(JSON.parse(value).first, 1);
        if (fail) throw new Error('consumer stopped');
        break;
      }
    };
    if (fail) await assert.rejects(consume(), /consumer stopped/);
    else await consume();
    assert.equal(cancelled, 1); assert.equal(body.locked, false);
  }
  const broken = new ReadableStream({start(controller) {controller.error(new Error('transport disconnected'));}});
  await assert.rejects(collect(broken), /disconnected/);
  assert.equal(broken.locked, false);
});

test('ESM transport retries only connection failures before a response', async () => {
  let calls = 0;
  const response = new Response('success');
  const result = await postStream('https://synthetic.example', {}, {delay: 0, fetch: async () => {
    if (++calls < 4) throw transient();
    return response;
  }});
  assert.equal(result, response); assert.equal(calls, 4);
  calls = 0;
  await assert.rejects(postStream('https://synthetic.example', {}, {delay: 0, fetch: async () => {calls++; throw transient();}}), error => {
    assert.match(error.message, /ECONNREFUSED/); assert.equal(error.cause.cause.code, 'ECONNREFUSED'); return true;
  });
  assert.equal(calls, 4);
  for (const status of [429, 500]) {
    let seen = 0;
    const returned = await postStream('https://synthetic.example', {}, {delay: 0, fetch: async () => {seen++; return new Response('failure', {status});}});
    assert.equal(returned.status, status); assert.equal(seen, 1);
  }
  let invalidCalls = 0;
  await assert.rejects(postStream('https://synthetic.example', {}, {fetch: async () => {invalidCalls++; throw new TypeError('redirect rejected');}}), /redirect rejected/);
  assert.equal(invalidCalls, 1);
});

test('ESM transport cancellation prevents sends and interrupts retry backoff', async () => {
  const initial = new AbortController(); initial.abort();
  let sends = 0;
  await assert.rejects(postStream('https://synthetic.example', {signal: initial.signal}, {fetch: async () => {sends++;}}), error => error.name === 'AbortError');
  assert.equal(sends, 0);
  const retry = new AbortController();
  const pending = postStream('https://synthetic.example', {signal: retry.signal}, {delay: 60000, fetch: async () => {sends++; throw transient();}});
  await Promise.resolve();
  retry.abort();
  await assert.rejects(pending, error => error.name === 'AbortError');
  assert.equal(sends, 1);
});

test('ESM errors retain actionable provider details without HTML error pages', async () => {
  assert.equal(extractProviderError({error: {message: 'Provider returned error', code: 'rate', metadata: {raw: 'channel overloaded'}}}), 'channel overloaded (rate)');
  assert.equal(extractProviderError({response: {error: {message: 'nested failure'}}}), 'nested failure');
  assert.equal(extractProviderError(null, '<html>private proxy page</html>'), '');
  assert.equal((await httpError(new Response(' upstream timeout\n ', {status: 502}))).message, 'Model provider returned HTTP 502: upstream timeout');
  assert.equal((await httpError(new Response('<html>error</html>', {status: 500}))).message, 'Model provider returned HTTP 500');
  assert.deepEqual(responseChunk([{text: 'OK'}], 'STOP'), {candidates: [{index: 0, content: {role: 'model', parts: [{text: 'OK'}]}, finishReason: 'STOP'}]});
});

test('ESM schema conversion separates literal data from schema keywords', () => {
  const literal = {type: 'STRING', nullable: true, minItems: '3', properties: {type: 'literal'}};
  const source = {type: 'OBJECT', nullable: true, propertyOrdering: ['type', 'nullable'],
    properties: {
      type: {type: 'STRING', nullable: true}, nullable: {type: 'BOOLEAN'},
      minLength: {type: 'INTEGER', format: 'int64'},
      value: {const: literal, enum: [literal, 'TYPE_UNSPECIFIED'], default: literal},
      list: {type: 'ARRAY', minItems: '2', items: {type: ['STRING', 'NULL', 'TYPE_UNSPECIFIED'], format: 'date-time'}},
    },
    $defs: {nullable: {type: 'TYPE_UNSPECIFIED', description: 'any JSON'}}};
  const original = structuredClone(source), normalized = schemaForOpenAI(source);
  assert.deepEqual(source, original);
  assert.deepEqual(normalized.properties.type, {type: 'string'});
  assert.deepEqual(normalized.properties.nullable, {type: 'boolean'});
  assert.deepEqual(normalized.properties.minLength, {type: 'integer'});
  assert.deepEqual(normalized.properties.value, {const: literal, enum: [literal, 'TYPE_UNSPECIFIED'], default: literal});
  assert.deepEqual(normalized.properties.list, {type: 'array', minItems: 2, items: {type: ['string', 'null'], format: 'date-time'}});
  assert.deepEqual(normalized.$defs.nullable, {description: 'any JSON'});
  normalized.properties.value.const.type = 'mutated'; assert.equal(literal.type, 'STRING');
  assert.equal(schemaForOpenAI(false), false);
});

test('ESM tools normalize empty roots and reject unsupported-only declarations', () => {
  const group = {functionDeclarations: [{name: 'read', description: 'read source', parameters: {type: 'TYPE_UNSPECIFIED'}}]};
  assert.deepEqual(toolsFor({tools: [{}, {googleSearch: {}}, group]}), [{type: 'function', function: {name: 'read', description: 'read source', parameters: {type: 'object', properties: {}}}}]);
  assert.throws(() => toolsFor({tools: [{googleSearch: {}}]}), /非函数/);
  assert.throws(() => toolsFor({tools: [{functionDeclarations: [{parameters: {}}]}]}), /名称/);
});

test('ESM history pairs results before calls within a shared host item', () => {
  const input = {contents: [{role: 'user', parts: [{text: 'start'}]}, {role: 'model', parts: [
    {functionResponse: {id: 'same', name: 'read', response: {ok: true}}},
    {thought: true, text: 'plan'}, {functionCall: {id: 'same', name: 'read', args: {file: 'a'}}},
  ]}, {role: 'user', parts: [{text: 'done'}]}]};
  const result = messagesFor(input);
  assert.deepEqual(result.map(m => m.role), ['user', 'assistant', 'tool', 'user']);
  assert.equal(result[1].reasoning_content, 'plan'); assert.equal(result[1].content, null);
  assert.equal(result[2].tool_call_id, 'same'); assert.deepEqual(JSON.parse(result[2].content), {ok: true});
  const hidden = messagesFor(input, {omitReasoningHistory: true}); assert.equal(hidden[1].reasoning_content, undefined);
  assert.throws(() => messagesFor({contents: [{role: 'system', parts: []}]}), /角色/);
});

test('ESM history repairs cancellation, preserves multimodal parts and does not fabricate signatures', () => {
  const request = {systemInstruction: {parts: [{text: 'system'}]}, contents: [
    {role: 'user', parts: [{inlineData: {mimeType: 'text/plain; charset=utf-8', displayName: 'a.txt', data: Buffer.from('汉字').toString('base64')}},
      {inlineData: {mimeType: 'audio/x-wav', data: 'V0FW'}}, {fileData: {mimeType: 'application/pdf', fileUri: 'https://files.example/a.pdf'}}]},
    {role: 'model', parts: [{functionCall: {id: 'a', name: 'read', args: {}}, thoughtSignature: 'provider-sig'}]},
    {role: 'user', parts: [{text: 'cancel and continue'}]},
    {role: 'model', parts: [{text: 'continued'}]},
  ]};
  const result = messagesFor(request, {includeThoughtSignatures: false, requireToolReasoningContent: true});
  assert.match(result[1].content[0].text, /汉字/); assert.equal(result[1].content[1].input_audio.format, 'wav');
  assert.equal(result[1].content[2].file.file_data, 'https://files.example/a.pdf');
  assert.equal(result[2].tool_calls[0].extra_content, undefined); assert.equal(result[2].reasoning_content, '');
  assert.equal(JSON.parse(result[3].content).cancelled, true); assert.equal(result[4].content, 'cancel and continue');
  assert.equal(messagesFor(request)[2].tool_calls[0].extra_content.google.thought_signature, 'provider-sig');
  assert.throws(() => messagesFor({contents: [{role: 'user', parts: [{fileData: {mimeType: 'image/png', fileUri: 'ftp://invalid/image'}}]}]}), /附件/);
});

test('ESM signature vault loads historical keys and enforces strict call IDs', async () => {
  const file = join(temp, 'historical.json');
  writeFileSync(file, JSON.stringify([['id:old', 'old-signature'], ['bad'], ['id:non-string', 42]]));
  const vault = new SignatureStore(file);
  const history = [{parts: [{functionCall: {id: 'old', name: 'read'}, thoughtSignature: PLACEHOLDER_SIGNATURE},
    {functionCall: {id: 'unknown', name: 'read'}, thoughtSignature: PLACEHOLDER_SIGNATURE},
    {functionCall: {id: 'old', name: 'read'}, thoughtSignature: 'foreign'}]}];
  vault.reveal(history, {stripUnknown: true});
  assert.equal(history[0].parts[0].thoughtSignature, 'old-signature');
  assert.equal(history[0].parts[1].thoughtSignature, undefined);
  assert.equal(history[0].parts[2].thoughtSignature, undefined);
  const parts = [{functionCall: {id: 'new', name: 'read', args: {file: 'a'}}, thoughtSignature: 'new-signature'}];
  vault.conceal(parts); assert.equal(parts[0].thoughtSignature, PLACEHOLDER_SIGNATURE);
  await vault.flush();
  const reloaded = new SignatureStore(file);
  const second = [{parts: [parts[0], {functionCall: {id: 'other', name: 'read', args: {file: 'a'}}, thoughtSignature: PLACEHOLDER_SIGNATURE},
    {functionCall: {name: 'read', args: {file: 'a'}}, thoughtSignature: PLACEHOLDER_SIGNATURE}]}];
  reloaded.reveal(second);
  assert.equal(second[0].parts[0].thoughtSignature, 'new-signature');
  assert.equal(second[0].parts[1].thoughtSignature, undefined);
  assert.equal(second[0].parts[2].thoughtSignature, 'new-signature');
});

test('ESM signature vault heals corrupt caches, bounds entries and writes atomically', async () => {
  const bad = join(temp, 'bad.json'); writeFileSync(bad, '{corrupt');
  const healed = new SignatureStore(bad);
  healed.conceal([{functionCall: {id: 'heal', name: 'read'}, thoughtSignature: 'healed'}]);
  await healed.flush();
  assert.ok(JSON.parse(readFileSync(bad, 'utf8')).some(([key, value]) => key === 'id:heal' && value === 'healed'));
  const path = join(temp, 'nested', 'signatures.json'), vault = new SignatureStore(path);
  for (let i = 0; i < 5010; i++) vault.entries.set('id:' + i, 'signature-' + i);
  await vault.save();
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(saved.length, 5000); assert.equal(vault.entries.has('id:0'), false);
  assert.deepEqual(readdirSync(join(temp, 'nested')), ['signatures.json']);
  const memory = new SignatureStore(); memory.conceal([{functionCall: {name: 'read'}, thoughtSignature: 'memory-only'}]);
  assert.equal(memory.entries.size, 1);
});

test('runtime tree uses pure ESM modules throughout lib and sidecars', () => {
  assert.equal(existsSync(join(pluginDir, 'vendor')), false);
  const walk = path => readdirSync(path, {withFileTypes: true}).flatMap(entry => entry.isDirectory() ? walk(join(path, entry.name)) : [join(path, entry.name)]);
  assert.equal(walk(pluginDir).some(path => path.endsWith('.cjs')), false);
  for (const directory of ['lib', 'sidecars']) {
    for (const file of walk(join(pluginDir, directory)).filter(path => path.endsWith('.mjs'))) assert.doesNotMatch(readFileSync(file, 'utf8'), /(?:from\s+|import\s*\()['"][^'"]*vendor[\/\\]/);
  }
});
