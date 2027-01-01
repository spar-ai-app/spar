'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');

const token = 'spar_access_' + 'ab'.repeat(24);
const clientId = 'spar_client_' + 'cd'.repeat(24);
const okReply = () => ({
  status: 200, body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }),
  headers: { 'Content-Type': 'application/json' }, validated: true
});
const rpc = (method, params = {}, id = 1) => ({ jsonrpc: '2.0', id, method, params });

function fakeResponse() {
  const res = new EventEmitter();
  const out = { status: 0, headers: {}, chunks: [] };
  out.done = new Promise(resolve => { out.finish = resolve; });
  res.destroyed = false;
  res.writableEnded = false;
  res.writeHead = (status, headers = {}) => { out.status = status; out.headers = headers; };
  res.write = chunk => { out.chunks.push(String(chunk)); return true; };
  res.end = body => {
    if (body) out.chunks.push(String(body));
    res.writableEnded = true;
    out.finish();
    res.emit('close');
  };
  res.destroy = () => { res.destroyed = true; res.emit('close'); };
  return { res, out };
}

function makeRig() {
  const { attachBridge } = require('../../lib/remote/bridge');
  const activation = { mode: 'RUNS', run: 'run-one', pid: 4242, dir: '/tmp/limits-rig', port: 8787 };
  const rig = {
    audits: [], notes: [], lock: work => work(), clock: 1_000_000, state: { ...activation },
    front: {
      generation: 3, lastSwitchMsAgo: 1500, onSwap() {}, async prepare() {},
      oauth: {
        challenge: 'Bearer resource_metadata="https://spar.example.test/meta"',
        authenticate: authorization => authorization === 'Bearer ' + token ? { id: clientId } : null,
        sync() {}, handle() {}
      },
      dispatch: async () => okReply()
    }
  };
  rig.server = new EventEmitter();
  attachBridge(rig.server, {
    activation, db: null, identity: null, issuer: 'https://spar.example.test', local: 'http://127.0.0.1:8787',
    print: () => {}, clock: () => rig.clock, checkRuns: () => {}, ready: () => true, remoteFront: rig.front,
    onUnavailable: summary => rig.notes.push(summary),
    store: {
      state: () => ({ ...rig.state }), lock: work => rig.lock(work), config: () => ({ clients: [] }),
      audit: entry => rig.audits.push(entry)
    }
  });
  rig.start = ({ method = 'POST', url = '/mcp', headers = {}, body, auth = true } = {}) => {
    const text = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
    const req = Readable.from(text === undefined ? [] : [Buffer.from(text)]);
    Object.assign(req, {
      url, method, complete: true,
      headers: {
        host: 'spar.example.test',
        ...(text !== undefined && { 'content-type': 'application/json' }),
        ...(auth && { authorization: 'Bearer ' + token }),
        ...headers
      }
    });
    const { res, out } = fakeResponse();
    rig.server.emit('request', req, res);
    return out;
  };
  rig.send = async options => {
    const out = rig.start(options);
    await out.done;
    return out;
  };
  rig.close = () => rig.server.emit('close');
  return rig;
}

async function main() {
  const timers = [];
  const schedule = global.setTimeout;
  const probe = makeRig();
  const { settings } = require('../../lib/hub/search-process');
  const readMs = settings.readMs;
  try {
    global.setTimeout = (fn, ms, ...args) => {
      if (ms === 55000) timers.push(ms);
      return schedule(fn, ms, ...args);
    };
    await probe.send({ body: rpc('tools/call', { name: 'spar_run' }) });
    settings.readMs = 30;
    probe.front.dispatch = () => new Promise(resolve => schedule(() => resolve(okReply()), 80));
    const late = await probe.send({ body: rpc('tools/call', { name: 'spar_get_conversation' }) });
    assert.equal(late.headers['Retry-After'], undefined);
    assert.match(late.chunks.join(''), /read timed out/i);
    assert.equal(timers.length, 2);
  } finally {
    settings.readMs = readMs;
    global.setTimeout = schedule;
    probe.close();
  }
  // (a) 40 rounds of handshake plus tools/call: no 429.
  let rig = makeRig();
  for (let i = 0; i < 40; i++) {
    for (const method of ['server/discover', 'initialize', 'notifications/initialized', 'tools/call']) {
      const out = await rig.send({ body: rpc(method, {}, i) });
      assert.equal(out.status, 200, method + ' round ' + i);
    }
  }
  rig.close();

  // (b) 61st tools/call: JSON 429 with Retry-After, one tools audit for three refusals.
  rig = makeRig();
  for (let i = 0; i < 60; i++) assert.equal((await rig.send({ body: rpc('tools/call', {}, i) })).status, 200);
  for (const id of [0, 'abc', 61]) {
    const out = await rig.send({ body: rpc('tools/call', {}, id) });
    assert.equal(out.status, 429);
    const retry = Number(out.headers['Retry-After']);
    assert.ok(retry >= 1 && retry <= 60, 'Retry-After ' + retry);
    assert.equal(out.headers['Content-Type'], 'application/json');
    assert.deepEqual(JSON.parse(out.chunks.join('')), {
      jsonrpc: '2.0', id, error: { code: -32029, message: `Too many requests in one minute. Try again in ${retry} seconds.` }
    });
  }
  assert.deepEqual(rig.audits.filter(entry => entry.event === 'rate_limited').map(entry => [entry.bucket, entry.client_id, entry.method]),
    [['tools', clientId, 'tools/call']]);
  rig.close();

  // (c) 301st handshake refused, tools/call still works.
  rig = makeRig();
  for (let i = 0; i < 300; i++) assert.equal((await rig.send({ body: rpc('server/discover', {}, i) })).status, 200);
  assert.equal((await rig.send({ body: rpc('server/discover', {}, 300) })).status, 429);
  assert.equal((await rig.send({ body: rpc('tools/call', {}, 1) })).status, 200);
  rig.close();

  // (d) Window expiry.
  rig = makeRig();
  for (let i = 0; i < 61; i++) await rig.send({ body: rpc('tools/call', {}, i) });
  rig.clock += 60000;
  assert.equal((await rig.send({ body: rpc('tools/call', {}, 99) })).status, 200);
  rig.close();

  // (e) Notification over limit: text body.
  rig = makeRig();
  for (let i = 0; i < 300; i++) await rig.send({ body: rpc('server/discover', {}, i) });
  const notification = await rig.send({ body: { jsonrpc: '2.0', method: 'notifications/initialized' } });
  assert.equal(notification.status, 429);
  assert.equal(notification.chunks.join(''), 'Too many requests.');
  rig.close();

  // (e2) Image poll bucket: 601st image poll is 429, normal calls still work.
  rig = makeRig();
  let imagePoll;
  for (let i = 0; i < 601; i++) imagePoll = await rig.send({ body: rpc('tools/call', { name: 'spar_get_image' }, i) });
  assert.equal(imagePoll.status, 429);
  assert.deepEqual(rig.audits.filter(entry => entry.event === 'rate_limited').map(entry => entry.bucket), ['image_poll']);
  const normalAfterPoll = await rig.send({ body: rpc('tools/call', { name: 'spar_list_conversations' }, 10000) });
  assert.equal(normalAfterPoll.status, 200);
  rig.close();

  // (e3) Batches and malformed bodies share the handshake limit.
  rig = makeRig();
  for (let i = 0; i < 300; i++) await rig.send({ body: rpc('server/discover', {}, i) });
  const batch = await rig.send({ body: [rpc('ping', {}, 7)] });
  assert.equal(batch.status, 429);
  assert.equal(batch.chunks.join(''), 'Too many requests.');
  const broken = await rig.send({ body: '{broken' });
  assert.equal(broken.status, 429);
  assert.equal(broken.chunks.join(''), 'Too many requests.');
  rig.close();

  // (e4) Callers that are not signed in keep their own shared limit of 120, without an audit line.
  rig = makeRig();
  const unsigned = [];
  for (let i = 0; i < 121; i++) unsigned.push((await rig.send({ auth: false, body: rpc('ping', {}, i) })).status);
  assert.deepEqual([unsigned[0], unsigned[119], unsigned[120]], [401, 401, 429]);
  assert.equal(rig.audits.filter(entry => entry.event === 'rate_limited').length, 0);
  rig.close();

  // (f) Busy lock: JSON 503, one bridge_exception unavailable entry.
  rig = makeRig();
  let bodyTimer;
  let bodyTimerCleared = false;
  let lockSeen = false;
  let clearedAtLock = false;
  const realSetTimeout = global.setTimeout;
  const realClearTimeout = global.clearTimeout;
  global.setTimeout = (fn, ms, ...rest) => {
    const handle = ms === 10 ? setImmediate(fn) : realSetTimeout(fn, ms, ...rest);
    if (ms === 10000) bodyTimer = handle;
    return handle;
  };
  global.clearTimeout = (handle) => {
    if (handle === bodyTimer) bodyTimerCleared = true;
    return realClearTimeout(handle);
  };
  rig.lock = () => {
    if (!lockSeen) {
      lockSeen = true;
      clearedAtLock = bodyTimerCleared;
    }
    throw Object.assign(new Error('busy'), { code: 'REMOTE_BUSY' });
  };
  try {
    const out = await rig.send({ body: rpc('tools/call', {}, 'busy-id') });
    assert.equal(out.status, 503);
    assert.equal(out.headers['Retry-After'], '5');
    assert.equal(out.headers['Content-Type'], 'application/json');
    assert.deepEqual(JSON.parse(out.chunks.join('')), {
      jsonrpc: '2.0', id: 'busy-id', error: { code: -32001, message: 'spar is busy. Try again in a few seconds.' }
    });
    assert.equal(clearedAtLock, true, 'the body timer still runs while the lock is busy');
  } finally {
    global.setTimeout = realSetTimeout;
    global.clearTimeout = realClearTimeout;
  }
  assert.deepEqual(rig.audits.filter(entry => entry.event === 'unavailable').map(entry => [entry.site, entry.client_id, entry.method]),
    [['bridge_exception', clientId, 'tools/call']]);
  rig.close();

  // (g) Other lock error: bare text as today.
  rig = makeRig();
  rig.lock = () => { throw new Error('other'); };
  const other = await rig.send({ body: rpc('tools/call', {}, 1) });
  assert.equal(other.status, 503);
  assert.equal(other.chunks.join(''), 'Remote service unavailable.');
  rig.close();
}

main().catch(error => { console.error(error); process.exitCode = 1; });
