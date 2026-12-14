// Execute the daemon's real lease/write/check cases against an isolated coordinator.
import {readFileSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {runInNewContext} from 'node:vm';
import {setTimeout as wait} from 'node:timers/promises';

const source = readFileSync(new URL('../../sidecars/manager/main.mjs', import.meta.url), 'utf8');
const start = source.indexOf("case 'native-transport-begin':");
const end = source.indexOf("case 'native-can-park':", start);
if (start < 0 || end <= start) throw Error('Missing daemon transport cases');
const cases = source.slice(start, end);

export function testTransport(nativeUrl, officialEndpoint, {proxy, initial = officialEndpoint, context = {}} = {}) {
  let writing;
  const transportLeases = new Map();
  const ctx = Object.assign(context, {
    proxy: proxy || {
      url: nativeUrl,
      beginEndpointWrite() {
        if (writing) throw Error('Concurrent endpoint setter');
        writing = 'write';
        return {writeId: writing, clobberSeq: 0};
      },
      endEndpointWrite(id) { const ok = id === writing; writing = null; return ok; },
      writeInProgress: () => !!writing,
      clobberSeq: () => 0, hasPendingClobber: () => false, acknowledgeClobber: seq => seq === 0,
    },
    activeLeases() {
      for (const [k, exp] of transportLeases) if (exp <= Date.now()) transportLeases.delete(k);
      return transportLeases.size;
    },
    randomBytes, wait, transportLeases, officialEndpoint, sharedEndpoint: initial, busy: false,
    json: (_res, status, body) => Response.json(body, {status}), res: {},
  });
  if (!('reassertTimer' in ctx)) Object.assign(ctx, {reassertTimer: null, clearTimeout});
  if (!('nativeState' in ctx)) ctx.nativeState = {};
  const execute = runInNewContext(`(async(action,data)=>{let out;switch(action){${cases}}return out})`, ctx);
  const fetch = async (path, init) => {
    const result = await execute(path.split('/').at(-1), JSON.parse(init.body));
    if (!result) throw Error('Unexpected transport operation: ' + path);
    return result instanceof Response ? result : Response.json(result);
  };
  return Object.assign(fetch, {ctx});
}
