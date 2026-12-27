'use strict';
const assert = require('node:assert/strict');
const { attachBridge } = require('../../lib/remote/bridge.js');

function make(flags) {
  const audits = [];
  const activation = { mode: 'RUNS', run: 'r', pid: 1, dir: '/lq', port: 1 };
  let handle;
  const front = {
    stale: false, generation: 0, lastSwitchMsAgo: null, onSwap() {}, async prepare() {},
    oauth: {
      challenge: '', sync() {},
      authenticate: (h) => h === 'Bearer t' ? { id: 'c' } : null,
      handle() { if (flags.oauth) throw new Error('oauth'); }
    },
    async dispatch(call) {
      front.raw = call.raw;
      if (flags.dispatch) throw new Error('dispatch');
      return { status: 200, body: '{"ok":1}', headers: {}, validated: true };
    }
  };
  attachBridge({ once() {}, on(e, f) { if (e === 'request') handle = f; } }, {
    activation, db: {}, identity: 0, issuer: 'http://h:1', local: 'http://h:1', checkRuns() {},
    remoteFront: front,
    store: { state: () => activation, config: () => ({}), lock: (w) => w(), audit: (a) => audits.push(a) }
  });
  return { handle, audits, front };
}

async function post(handle, url, raw, auth) {
  const L = {};
  const req = {
    url, method: 'POST', complete: false,
    headers: { host: 'h:1', 'content-type': 'application/json', ...(auth && { authorization: 'Bearer t' }) },
    on(e, f) { (L[e] ||= []).push(f); return req; }, pause() {}, destroy() {}
  };
  const res = {
    destroyed: false, writableEnded: false, status: 0, body: '',
    writeHead(s) { this.status = s; },
    end(b) { this.body = String(b ?? ''); this.writableEnded = true; },
    write() {}, once() {}, off() {}
  };
  const done = handle(req, res);
  for (const f of L.data || []) f(Buffer.from(raw));
  req.complete = true;
  for (const f of L.end || []) f();
  await done;
  return res;
}

const methodOf = (audits) => (audits.find((a) => a.event === 'unavailable') || {}).method;
const single = '{"jsonrpc":"2.0","id":1,"method":"tools/call"}';
const batch = '[{"jsonrpc":"2.0","id":1,"method":"tools/call"}]';

(async () => {
  let r = make({ dispatch: true });
  assert.equal((await post(r.handle, '/mcp', single, true)).status, 503);
  assert.equal(methodOf(r.audits), 'tools/call');

  r = make({ dispatch: true });
  assert.equal((await post(r.handle, '/mcp', batch, true)).status, 503);
  assert.equal(methodOf(r.audits), 'tools/call');

  r = make({ oauth: true });
  assert.equal((await post(r.handle, '/register', '{"method":"evil/method"}')).status, 503);
  assert.equal(methodOf(r.audits), 'unknown');

  r = make({});
  const res = await post(r.handle, '/mcp', single, true);
  assert.equal(res.status, 200);
  assert.equal(res.body, '{"ok":1}');
  assert.equal(r.front.raw, single);
})().catch((e) => { throw e; });
