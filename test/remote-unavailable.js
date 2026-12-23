'use strict';

// Every 503 the remote connector answers records a short fixed reason code in the audit, so a failed
// call is never lost again. These checks force each site in an in-process rig (a fake listener, a
// fake sign-in handler and a fake front) and in a front that drives fake worker processes.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');

const token = 'spar_access_' + 'ab'.repeat(24);
const clientId = 'spar_client_' + 'cd'.repeat(24);
const secretPath = '/Users/example/.spar/remote/private-clients.json';
const secretMessage = 'ENOENT ' + secretPath + ' ' + token;
const privateNote = 'Blue Lake Supply private plan';
const unavailableText = 'Remote service unavailable.';
const okReply = () => ({
  status: 200, body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }),
  headers: { 'Content-Type': 'application/json' }, validated: true
});
const rpc = (method, params = {}) => ({ jsonrpc: '2.0', id: 1, method, params });

function fakeResponse(failStatus) {
  const res = new EventEmitter();
  const out = { status: 0, headers: {}, chunks: [] };
  out.done = new Promise(resolve => { out.finish = resolve; });
  res.destroyed = false;
  res.writableEnded = false;
  res.writeHead = (status, headers = {}) => {
    if (status === failStatus) throw Object.assign(new Error(secretMessage), { code: 'EPIPE' });
    out.status = status;
    out.headers = headers;
  };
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

function makeRig({ ready = () => true, switchedMsAgo = 1500 } = {}) {
  const { attachBridge } = require('../lib/remote/bridge');
  const activation = { mode: 'RUNS', run: 'run-one', pid: 4242, dir: '/tmp/unavailable-rig', port: 8787 };
  const rig = {
    audits: [], notes: [], lock: work => work(), clock: 1_000_000, state: { ...activation }, config: () => ({ clients: [] }),
    front: {
      generation: 3, lastSwitchMsAgo: switchedMsAgo, onSwap() {}, async prepare() {},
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
    print: () => {}, clock: () => rig.clock, checkRuns: () => {}, ready, remoteFront: rig.front,
    onUnavailable: summary => rig.notes.push(summary),
    store: {
      state: () => ({ ...rig.state }), lock: work => rig.lock(work), config: () => rig.config(),
      audit: entry => rig.audits.push(entry)
    }
  });
  // Starts one request and returns its response record without waiting for the answer.
  rig.start = ({ method = 'POST', url = '/mcp', headers = {}, body, bodyError, failStatus, auth = true } = {}) => {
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
    const { res, out } = fakeResponse(failStatus);
    rig.server.emit('request', req, res);
    if (bodyError) req.destroy(bodyError);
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

async function until(check, label) {
  for (let i = 0; i < 500 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(check(), 'timed out waiting for ' + label);
}

const unavailableEntries = rig => rig.audits.filter(entry => entry.event === 'unavailable');

async function testBridgeSites() {
  const { errorClassName } = require('../lib/remote/bridge');
  assert.equal(errorClassName(new RangeError(secretMessage)), 'RangeError');
  assert.equal(errorClassName('plain ' + secretMessage), 'String');
  assert.equal(errorClassName(null), 'Error');

  const publicRoutes = makeRig();
  publicRoutes.front.oauth.handle = () => { throw new Error(secretMessage); };
  assert.equal((await publicRoutes.send({ url: '/register', auth: false, body: {} })).status, 503);
  assert.equal((await publicRoutes.send({ url: '/.well-known/oauth-authorization-server', method: 'GET', auth: false })).status, 503);
  assert.deepEqual(unavailableEntries(publicRoutes).map(entry => [entry.stage, entry.client_id]),
    [['public', null], ['public', null]]);
  publicRoutes.close();

  const early = makeRig();
  for (const failStatus of [401, 429]) {
    if (failStatus === 429) {
      for (let i = 1; i < 120; i++) assert.equal((await early.send({ auth: false })).status, 401);
    }
    assert.equal((await early.send({ auth: false, failStatus })).status, 503);
  }
  assert.deepEqual(unavailableEntries(early).map(entry => [entry.stage, entry.client_id, entry.error_code]),
    [['sign_in', null, 'EPIPE'], ['sign_in', null, 'EPIPE']]);

  // Only listed codes and numeric SQLite results can accompany the exception class.
  let rig = makeRig();
  rig.config = () => { throw Object.assign(new RangeError(secretMessage), { code: 'ERR_SQLITE_ERROR', errcode: 517 }); };
  let out = await rig.send({ body: rpc('ping') });
  assert.equal(out.status, 503);
  assert.equal(out.chunks.join(''), unavailableText);
  // The body is not read yet at this point, so the method is not known.
  assert.deepEqual(unavailableEntries(rig), [{
    client_id: null, event: 'unavailable', site: 'bridge_exception', generation: 3, switched_ms_ago: 1500,
    stage: 'before_sign_in', method: 'unknown', error_class: 'RangeError', error_code: 'ERR_SQLITE_ERROR', sqlite_code: 517
  }]);
  rig = makeRig({ switchedMsAgo: null });
  rig.front.prepare = async () => { throw Object.assign(new TypeError(secretMessage), { code: token }); };
  out = await rig.send({ body: rpc('tools/call', { name: 'spar_list_projects', arguments: { note: privateNote } }) });
  assert.equal(out.status, 503);
  assert.deepEqual(unavailableEntries(rig), [{
    client_id: clientId, event: 'unavailable', site: 'bridge_exception', generation: 3, switched_ms_ago: null,
    stage: 'prepare', method: 'tools/call', error_class: 'TypeError', error_code: 'other'
  }]);
  assert.doesNotMatch(JSON.stringify(rig.audits), /Blue Lake|ENOENT|private-clients|spar_access_/);

  const fail = () => { throw new Error(secretMessage); };
  for (const stage of ['sign_in', 'body', 'lock', 'sync', 'dispatch', 'reply']) {
    rig = makeRig();
    if (stage === 'sign_in') rig.front.oauth.authenticate = fail;
    if (stage === 'lock') rig.lock = fail;
    if (stage === 'sync') rig.front.oauth.sync = fail;
    if (stage === 'dispatch') rig.front.dispatch = fail;
    if (stage === 'reply') rig.front.dispatch = async () => ({ get status() { return fail(); } });
    out = await rig.send({
      body: rpc('tools/call'), bodyError: stage === 'body' ? new Error(secretMessage) : undefined
    });
    assert.equal(out.status, 503, stage);
    assert.deepEqual(unavailableEntries(rig), [{
      client_id: stage === 'sign_in' ? null : clientId, event: 'unavailable', site: 'bridge_exception',
      generation: 3, switched_ms_ago: 1500, stage, error_class: 'Error', error_code: 'other',
      method: ['sign_in', 'body'].includes(stage) ? 'unknown' : 'tools/call'
    }]);
  }

  // The bridge is not verified yet.
  let verified = false;
  rig = makeRig({ ready: () => verified });
  out = await rig.send({ url: '/register', auth: false, body: { redirect_uris: ['https://app.example.invalid/cb'] } });
  assert.equal(out.status, 503);
  assert.equal(out.chunks.join(''), 'Remote verification in progress.');
  assert.deepEqual(unavailableEntries(rig).map(entry => [entry.site, entry.client_id, entry.method]),
    [['bridge_not_ready', null, 'unknown']]);
  verified = true;

  // Too many requests at once.
  rig = makeRig();
  const held = Array.from({ length: 16 }, () => rig.start({ body: rpc('tools/list') }));
  out = rig.start({ body: rpc('tools/list') });
  assert.equal(out.status, 503);
  assert.equal(out.headers.Connection, 'close');
  assert.deepEqual(unavailableEntries(rig).map(entry => [entry.site, entry.method]), [['bridge_limit', 'unknown']]);
  await Promise.all(held.map(item => item.done));
  assert.equal(held.every(item => item.status === 200), true);

  // Too many open event streams for one client.
  rig = makeRig();
  for (let i = 0; i < 4; i++) {
    const stream = rig.start({ method: 'GET', headers: { accept: 'text/event-stream' } });
    await until(() => stream.status === 200, 'event stream ' + i);
  }
  const refused = rig.start({ method: 'GET', headers: { accept: 'text/event-stream' } });
  await until(() => refused.status === 503, 'stream limit');
  assert.equal(refused.chunks.join(''), 'Too many requests.');
  assert.deepEqual(unavailableEntries(rig).map(entry => [entry.site, entry.client_id, entry.method]),
    [['bridge_stream_limit', clientId, 'GET']]);
  rig.close();

  // The activation ended while the reply was on its way: plain JSON and inside an event stream.
  rig = makeRig();
  rig.front.dispatch = async () => { rig.state.run = 'run-two'; return { ...okReply(), validated: false }; };
  out = await rig.send({ body: rpc('tools/list') });
  rig.state.run = 'run-one';
  assert.equal(out.status, 503);
  assert.equal(out.headers.Connection, 'close');
  assert.equal(out.chunks.join(''), unavailableText);
  assert.deepEqual(unavailableEntries(rig).map(entry => [entry.site, entry.method]), [['bridge_inactive', 'tools/list']]);

  rig = makeRig();
  const sse = { accept: 'application/json, text/event-stream' };
  await rig.send({ headers: sse, body: rpc('tools/list') });
  rig.front.generation = 4;
  rig.front.dispatch = async () => { rig.state.run = 'run-two'; return { ...okReply(), validated: false }; };
  out = await rig.send({ headers: sse, body: rpc('tools/list') });
  rig.state.run = 'run-one';
  assert.equal(out.status, 200);
  assert.match(out.chunks.join(''), /notifications\/tools\/list_changed/);
  assert.match(out.chunks.at(-1), /"code":-32000.*Remote service unavailable\./);
  rig.front.generation = 5;
  rig.front.dispatch = async () => ({ status: 503, body: unavailableText, headers: {}, validated: false, unavailable: 'front_no_worker' });
  out = await rig.send({ headers: sse, body: rpc('tools/list') });
  assert.match(out.chunks.at(-1), /Remote service unavailable\./);
  assert.deepEqual(unavailableEntries(rig).map(entry => [entry.site, entry.generation]),
    [['bridge_inactive', 4], ['front_no_worker', 5]]);

  // A 503 from the front or the worker carries its own code to the audit. Anything else is not trusted.
  rig = makeRig();
  const codes = ['front_no_worker', 'front_aborted', 'front_send_failed', 'front_worker_closed',
    'worker_refused_retiring', 'worker_inactive', 'worker_exception', 'worker_no_reply'];
  for (const code of codes) {
    rig.front.dispatch = async () => ({
      status: 503, body: unavailableText, headers: {}, validated: false, unavailable: code,
      ...(code === 'worker_exception' && { errorClass: 'TypeError' })
    });
    out = await rig.send({ body: rpc('tools/call', { name: 'spar_get_run' }) });
    assert.equal(out.status, 503);
  }
  for (const reply of [{ unavailable: 'bad\nvalue ' + token }, {}, { unavailable: 'worker_exception', errorClass: 'Error: ' + secretPath }]) {
    rig.front.dispatch = async () => ({ status: 503, body: unavailableText, headers: {}, validated: false, ...reply });
    await rig.send({ body: rpc('tools/list') });
  }
  const recorded = unavailableEntries(rig);
  assert.deepEqual(recorded.slice(0, codes.length).map(entry => entry.site), codes);
  assert.equal(recorded[codes.indexOf('worker_exception')].error_class, 'TypeError');
  assert.deepEqual(recorded.slice(codes.length).map(entry => [entry.site, entry.error_class]),
    [['worker_unreported', undefined], ['worker_unreported', undefined], ['worker_exception', 'Error']]);
  assert.ok(recorded.every(entry => entry.client_id === clientId && entry.generation === 3));
  assert.doesNotMatch(JSON.stringify(rig.audits), /bad|ENOENT|private-clients|spar_access_/);

  // At most 60 entries a minute. The count keeps rising and the status callback sees every answer.
  rig = makeRig();
  rig.config = () => { throw new Error(secretMessage); };
  for (let i = 0; i < 70; i++) await rig.send({ body: rpc('ping') });
  assert.equal(unavailableEntries(rig).length, 60);
  assert.equal(rig.notes.length, 70);
  assert.deepEqual(rig.notes.at(-1), { count: 70, site: 'bridge_exception' });
  rig.clock += 61_000;
  await rig.send({ body: rpc('ping') });
  assert.equal(unavailableEntries(rig).length, 61);
  assert.deepEqual(rig.notes.at(-1), { count: 71, site: 'bridge_exception' });
  assert.doesNotMatch(JSON.stringify(rig.audits), /ENOENT|private-clients|spar_access_/);

  // A broken audit file never changes the answer.
  rig = makeRig();
  rig.config = () => { throw new Error('disk'); };
  const audit = rig.audits.push.bind(rig.audits);
  rig.audits.push = () => { throw new Error('audit is read-only'); };
  out = await rig.send({ body: rpc('ping') });
  rig.audits.push = audit;
  assert.equal(out.status, 503);
  assert.equal(rig.notes.length, 1);
}

// A front that drives fake worker processes, so each front site can be forced.
async function withFront(run) {
  const childProcess = require('node:child_process');
  const frontPath = require.resolve('../lib/remote/front');
  const realSpawn = childProcess.spawn;
  const children = [];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-unavailable-'));
  const saved = process.env.SPAR_REMOTE_CHECK_MS;
  const fakeSpawn = () => {
    const child = new EventEmitter();
    children.push(child);
    child.pid = 5000 + children.length;
    child.connected = true;
    child.stderr = { setEncoding() { return this; }, on() {} };
    child.kill = () => {};
    child.close = () => { child.connected = false; child.emit('close', 0); };
    child.onRequest = (message, callback) => queueMicrotask(() => callback?.());
    child.send = (message, callback) => {
      if (message.type === 'request') {
        child.onRequest(message, callback);
        return true;
      }
      queueMicrotask(() => callback?.());
      if (message.type === 'init') {
        queueMicrotask(() => child.emit('message', { type: 'ready', version: '1.0.0', pid: child.pid, tracksWork: true }));
      } else if (message.type === 'runs') {
        queueMicrotask(() => child.emit('message', { type: 'runs', count: 0 }));
      } else if (message.type === 'stop') {
        queueMicrotask(child.close);
      }
      return true;
    };
    return child;
  };
  process.env.SPAR_REMOTE_CHECK_MS = '0';
  childProcess.spawn = fakeSpawn;
  delete require.cache[frontPath];
  let front;
  try {
    const { createRemoteFront } = require(frontPath);
    childProcess.spawn = realSpawn;
    fs.mkdirSync(path.join(root, 'lib'));
    fs.writeFileSync(path.join(root, 'package.json'), '{"version":"1.0.0"}');
    fs.writeFileSync(path.join(root, 'lib', 'a.js'), '// one\n');
    const time = { now: 1000 };
    front = createRemoteFront({ root, initPayload: {}, clock: () => time.now, onLog: () => {}, onDetail: () => {} });
    await front.start();
    await run({ front, children, time, root });
  } finally {
    childProcess.spawn = realSpawn;
    delete require.cache[frontPath];
    if (saved === undefined) delete process.env.SPAR_REMOTE_CHECK_MS;
    else process.env.SPAR_REMOTE_CHECK_MS = saved;
    await front?.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const frontPayload = { clientId, raw: JSON.stringify(rpc('tools/list')), accept: 'application/json', acceptsSse: false };

async function testFrontSites() {
  await withFront(async ({ front, children, time, root }) => {
    assert.equal(front.lastSwitchMsAgo, null);
    fs.writeFileSync(path.join(root, 'lib', 'a.js'), '// two, a longer update\n');
    await front.checkNow();
    await front.checkNow();
    assert.equal(children.length, 2, 'the update should start a second worker');
    time.now += 250;
    assert.equal(front.lastSwitchMsAgo, 250);
  });

  await withFront(async ({ front }) => {
    const controller = new AbortController();
    controller.abort();
    assert.deepEqual(await front.dispatch(frontPayload, { signal: controller.signal }),
      { status: 503, body: unavailableText, headers: {}, validated: false, unavailable: 'front_aborted' });
  });

  await withFront(async ({ front, children }) => {
    children[0].onRequest = (message, callback) => queueMicrotask(() => callback(Object.assign(new Error('broken pipe'), { code: 'EPIPE' })));
    const reply = await front.dispatch(frontPayload);
    assert.deepEqual([reply.status, reply.body, reply.unavailable], [503, unavailableText, 'front_send_failed']);
  });

  await withFront(async ({ front, children }) => {
    const waiting = front.dispatch(frontPayload);
    await new Promise(resolve => setTimeout(resolve, 10));
    children[0].close();
    const reply = await waiting;
    assert.deepEqual([reply.status, reply.body, reply.unavailable], [503, unavailableText, 'front_worker_closed']);
  });

  await withFront(async ({ front }) => {
    await front.stop();
    const reply = await front.dispatch(frontPayload);
    assert.deepEqual([reply.status, reply.body, reply.unavailable], [503, unavailableText, 'front_no_worker']);
  });
}

// An error page from the public host must not be reported as ready.
async function testDoctorErrorPage() {
  const assert = require('node:assert/strict');
  const tunnel = require('../lib/remote/tunnel');
  const { doctor } = require('../lib/remote/monitor');
  const { validateSetup, version, findTunnel, checkFiles, probe } = tunnel;
  const { fetch } = global;
  const { log } = console;
  const store = { state: () => ({ mode: 'LOCAL' }), setup: () => ({ name: 'spar', id: 'tunnel-id', port: 8787 }),
    config: () => ({ port: 8787 }) };
  try {
    Object.assign(tunnel, { validateSetup: () => ({ hostname: 'spar.example.com' }), version: () => true,
      findTunnel: async () => 'tunnel-id', checkFiles: () => {}, probe: async () => false });
    for (const status of [502, 530, 200]) {
      const lines = [];
      console.log = line => lines.push(line);
      global.fetch = async () => new Response('page', { status });
      await doctor(store, () => false);
      assert.equal(lines.includes('Public HTTPS is ready.'), status === 200, lines.join('\n'));
    }
  } finally {
    Object.assign(tunnel, { validateSetup, version, findTunnel, checkFiles, probe });
    Object.assign(global, { fetch });
    console.log = log;
  }
}

module.exports = async function testRemoteUnavailable(ok = console.log) {
  await testDoctorErrorPage();
  ok('remote doctor does not call an error page from the public host ready');
  await testBridgeSites();
  ok('remote 503 answers from the bridge record a fixed reason code in the audit with the class of an exception and no secrets, at most 60 a minute');
  await testFrontSites();
  ok('remote front 503 answers carry a reason code and the front reports how long ago it switched workers');
};

if (require.main === module) {
  module.exports().catch(error => { console.error(error); process.exitCode = 1; });
}
