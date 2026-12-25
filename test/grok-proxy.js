'use strict';
const assert = require('node:assert/strict');
const { Duplex } = require('node:stream');
const { once } = require('node:events');
const proxy = require('../lib/grok-proxy');

function socket() {
  let output = '';
  const stream = new Duplex({
    read() {},
    write(chunk, encoding, done) { output += chunk; done(); },
  });
  stream.output = () => output;
  stream.setTimeout = (ms, expire) => {
    assert.ok(ms > 0 && ms <= 180000);
    stream.expire = expire;
  };
  return stream;
}

const tick = () => new Promise(resolve => setImmediate(resolve));
const target = 'CONNECT api2.cursor.sh:443';
async function request(line, address, header = '') {
  const client = socket(), upstream = socket(), lookups = [], connections = [];
  const status = proxy.runStatus();
  proxy.tunnel(client, status.record, {
    async lookup(host) { lookups.push(host); return { address }; },
    connect(to) {
      connections.push(to);
      process.nextTick(() => upstream.emit('connect'));
      return upstream;
    },
  });
  client.push(Buffer.from(line.slice(0, 3)));
  client.push(Buffer.from(line.slice(3) + ' HTTP/1.1\r\n' + header + 'Authorization: made-up\r\n\r'));
  client.push(Buffer.from('\nhello'));
  await tick();
  return { client, upstream, lookups, connections, status };
}

const reset = () => Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });

async function resets() {
  for (const phase of ['empty', 'partial', 'lookup', 'refused', 'limit', 'connecting', 'connected', 'upstream', 'clean']) {
    const client = socket(), upstream = socket();
    let resolve, failed = false, connected = false;
    proxy.tunnel(client, event => { if (event !== 'opened') failed = true; }, {
      lookup: () => new Promise(done => { resolve = done; }),
      connect() { connected = true; return upstream; },
    });
    const header = target + ' HTTP/1.1\r\n';
    if (phase === 'partial') client.push(Buffer.from('CON'));
    else if (phase === 'refused') client.push(Buffer.from('CONNECT localhost:443 HTTP/1.1\r\n\r\n'));
    else if (phase === 'limit') client.push(Buffer.from(header + 'x'.repeat(16384)));
    else if (phase !== 'empty') client.push(Buffer.from(header + '\r\n'));
    await tick();
    if (resolve && phase !== 'lookup') {
      resolve({ address: '8.8.8.8' });
      await tick();
      if (phase !== 'connecting') upstream.emit('connect');
    }
    if (phase === 'refused' || phase === 'limit') assert.match(client.output(), /^HTTP\/1.1 403/);
    if (phase === 'connected' || phase === 'clean') assert.match(client.output(), /^HTTP\/1.1 200/);
    if (phase === 'clean') client.destroy();
    else if (phase === 'upstream') upstream.emit('error', reset());
    else client.emit('error', reset());
    if (phase === 'lookup') resolve({ address: '8.8.8.8' });
    await tick();
    assert.equal(failed, false, phase);
    assert.equal(connected, ['connecting', 'connected', 'upstream', 'clean'].includes(phase), phase);
    assert.ok(client.destroyed && (!connected || upstream.destroyed), phase);
  }
}

function reasons() {
  const { turnReason } = require('../lib/grok');
  const cases = {
    breach: { breach: 'tool' },
    stop: { aborted: true },
    result: { result: { is_error: true } },
    timeout: { error: { timedOut: true } },
    limit: { proxyError: { connectionLimit: true } },
    network: { code: 1, stderr: 'ECONNRESET' },
    other: { code: 1 },
  };
  const entries = Object.entries(cases);
  for (const [index, [reason, first]] of entries.entries()) {
    for (const [, second] of entries.slice(index)) assert.equal(turnReason({ ...first, ...second }), reason);
  }
  for (const [reason, facts] of entries.slice(0, 4)) {
    assert.equal(turnReason({ ...facts, proxyError: proxy.networkError() }), reason === 'result' ? 'network' : reason);
  }
  // A quota error stays a quota error when the connection also failed.
  const quota = { is_error: true, result: 'Quota used up' };
  for (const facts of [{ result: quota }, { result: quota, error: proxy.networkError() }]) {
    assert.equal(turnReason({ ...facts, proxyError: proxy.networkError() }), 'result');
  }
  for (const proxyError of [null, proxy.networkError()]) {
    assert.equal(turnReason({ code: 1, stderr: 'ECONNRESET\nquota exceeded', proxyError }), 'other');
  }
  assert.equal(turnReason({ error: { name: 'AbortError' }, proxyError: proxy.networkError() }), 'stop');
  assert.equal(turnReason({ proxyError: proxy.networkError() }), 'network');
  assert.equal(turnReason({ code: 0, stderr: 'ECONNRESET' }), 'other');
  assert.equal(turnReason({ code: 1, stderr: 'ECONNRESET', result: { is_error: false } }), 'other');
}

async function recovery() {
  const status = proxy.runStatus();
  for (const [index, success] of [false, true, false].entries()) {
    const client = socket(), upstream = socket();
    proxy.tunnel(client, status.record, { lookup: async () => ({ address: '8.8.8.8' }), connect: () => upstream });
    client.push(Buffer.from(target + ' HTTP/1.1\r\n\r\n'));
    await tick();
    if (success) upstream.emit('connect');
    upstream.emit('error', reset());
    await tick();
    assert.ok(client.destroyed && upstream.destroyed);
    if (index > 0) assert.equal(status.error(), null);
    else assert.equal(status.error().network, true);
  }
  assert.equal(status.error(), null);
  status.record('drop');
  assert.match(status.error().message, /limit.*1024/);
  assert.ok(!status.error().network);
}

async function capacity() {
  const net = require('node:net');
  const create = net.createServer;
  const server = new (require('node:events').EventEmitter)();
  server.listen = () => process.nextTick(() => server.emit('listening'));
  server.address = () => ({ port: 1234 });
  let closed = false;
  server.close = done => setImmediate(() => { closed = true; done?.(); });
  net.createServer = accept => server.on('connection', accept);
  const clients = Array.from({ length: 200 }, socket);
  try {
    await proxy.withProxy(async (port, problem) => {
      assert.equal(server.maxConnections, 1024);
      for (const client of clients) server.emit('connection', client);
      assert.ok(clients.every(client => !client.destroyed));
      assert.equal(problem(), null);
      server.emit('error', reset());
      assert.equal(problem().network, true);
      server.emit('drop');
      assert.match(problem().message, /limit.*1024/);
    });
    assert.equal(closed, true, 'proxy returned before listener close');
    assert.ok(clients.every(client => client.destroyed && client.closed));
    const control = new (require('node:events').EventEmitter)();
    let controlClosed = false, socketClosed = false;
    control.close = done => setImmediate(() => { controlClosed = true; done(); });
    const peer = socket();
    peer._destroy = (error, done) => setImmediate(() => setImmediate(done));
    peer.once('close', () => { socketClosed = true; });
    const listeners = [server, control, server];
    net.createServer = accept => listeners.shift().on('connection', accept);
    await assert.rejects(proxy.withProxy((port, status, createServer) => {
      const listener = createServer(require('../lib/grok-probe').closeControl);
      listener.emit('listening');
      listener.emit('connection', peer);
      throw new Error('aborted task');
    }), /aborted task/);
    assert.ok(controlClosed && socketClosed);
    server.close = () => {};
    await assert.rejects(proxy.withProxy(() => 'success'), { shutdown: true });
  } finally { net.createServer = create; }
}

async function test() {
  await capacity();
  await resets();
  reasons();
  await recovery();
  const control = socket();
  require('../lib/grok-probe').closeControl(control);
  control.emit('error', reset());
  assert.ok(control.destroyed);
  for (const line of ['GET http://localhost/getRepositoryInfo', 'GET /', 'POST https://api2.cursor.sh/', 'CONNECT api2.cursor.sh.example:443', 'CONNECT localhost:443',
    'CONNECT 8.8.8.8:443', 'CONNECT [::1]:443', 'CONNECT api2.cursor.sh:80', 'CONNECT example.org:443', target + '@other:443', target]) {
    const result = await request(line, '8.8.8.8', line === target ? 'X: ' + 'a'.repeat(16384) : '');
    assert.match(result.client.output(), /^HTTP\/1.1 403/);
    assert.equal(result.status.error(), null);
    assert.deepEqual(result.lookups, []);
    assert.deepEqual(result.connections, []);
  }
  for (const address of ['0.0.0.0', '127.1.2.3', '10.0.0.1', '100.64.0.0', '100.127.255.255', '169.254.1.1', '172.31.1.2',
    '192.168.0.1', '224.1.2.3', '255.255.255.255', '::', '::1', 'fe80::2', 'fc00::1', 'fd00::2', 'ff02::1',
    '::ffff:100.64.1.1', '::ffff:7f00:1', '::ffff:192.168.0.1', 'example.org']) {
    const result = await request(target, address);
    assert.equal(result.status.error().network, true);
    assert.deepEqual(result.lookups, ['api2.cursor.sh']);
    assert.match(result.client.output(), /^HTTP\/1.1 403/, address);
    assert.deepEqual(result.connections, []);
  }
  for (const address of ['8.8.8.8', '2606:4700:4700::1111']) {
    const { client, upstream, lookups, connections, status } = await request(target, address);
    assert.equal(status.error(), null);
    assert.deepEqual(lookups, ['api2.cursor.sh']);
    assert.deepEqual(connections, [{ host: address, port: 443 }]);
    assert.equal(upstream.output(), 'hello');
    client.push(Buffer.from(' world'));
    upstream.push(Buffer.from('reply'));
    await tick();
    assert.equal(upstream.output(), 'hello world');
    assert.equal(client.output(), 'HTTP/1.1 200 Connection Established\r\n\r\nreply');
    client.expire();
    assert.equal(status.error(), null);
    assert.ok(client.destroyed && upstream.destroyed);
  }
  const broken = socket();
  let failed = false;
  proxy.tunnel(broken, () => { failed = true; }, {
    async lookup() { throw new Error('made-up resolver failure'); },
    connect() { assert.fail('unresolved address'); },
  });
  broken.push(Buffer.from(target + ' HTTP/1.1\r\n\r\n'));
  await tick();
  assert.equal(failed, true);
  assert.match(broken.output(), /^HTTP\/1.1 403/);
  assert.doesNotMatch(broken.output(), /made-up/);

  const client = socket();
  let resolve, connected = false;
  proxy.tunnel(client, () => {}, {
    lookup: () => new Promise(done => { resolve = done; }),
    connect() { connected = true; },
  });
  client.push(Buffer.from(target + ' HTTP/1.1\r\n\r\n'));
  await tick();
  client.destroy();
  resolve({ address: '8.8.8.8' });
  await tick();
  assert.equal(connected, false);
  await ownerProxy();
}

// The owner's own proxy settings are for other programs. Grok's text must never pass through them,
// also when Node is told to use them. A process of its own, because Node reads them at the start.
async function ownerProxy() {
  const net = require('node:net'), { spawn } = require('node:child_process');
  const seen = [];
  const trap = net.createServer(client => client.on('error', () => {}).once('data', chunk => {
    seen.push(String(chunk).split('\r\n')[0]);
    client.end('HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
  }));
  trap.listen(0, '127.0.0.1');
  await once(trap, 'listening');
  const url = 'http://127.0.0.1:' + trap.address().port;
  const env = { ...process.env, NODE_USE_ENV_PROXY: '1', NO_PROXY: '', no_proxy: '' };
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) env[name] = env[name.toLowerCase()] = url;
  // Newer Node versions follow these settings for web requests. There the control request must reach the trap.
  const follows = process.allowedNodeEnvironmentFlags.has('--use-env-proxy');
  const child = spawn(process.execPath, [__filename, 'owner-proxy', follows ? 'control' : 'none'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', errors = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { errors += chunk; });
  try {
    const [code] = await once(child, 'close');
    assert.equal(code, 0, errors);
    assert.deepEqual(JSON.parse(output), { to: [{ host: '8.8.8.8', port: 443 }], received: 'made-up prompt', reply: 'made-up reply' });
    assert.deepEqual(seen, follows ? ['GET http://made-up.example/control HTTP/1.1'] : []);
  } finally { trap.close(); }
}

// The real spar proxy with its own connect. Only the last step goes to a made-up Cursor on this computer.
async function ownerProxyChild(control) {
  const net = require('node:net'), dns = require('node:dns').promises;
  if (control) {
    const [response] = await once(require('node:http').get('http://made-up.example/control'), 'response');
    response.resume();
    await once(response, 'end');
  }
  let received = '';
  const cursor = net.createServer(client => client.on('data', chunk => {
    received += chunk;
    if (received === 'made-up prompt') client.end('made-up reply');
  }));
  cursor.listen(0, '127.0.0.1');
  await once(cursor, 'listening');
  const connect = net.connect, to = [];
  dns.lookup = async () => ({ address: '8.8.8.8' });
  net.connect = target => {
    to.push(target);
    return connect({ host: '127.0.0.1', port: cursor.address().port });
  };
  let reply = '';
  await proxy.withProxy(async port => {
    const client = connect({ host: '127.0.0.1', port });
    client.write(target + ' HTTP/1.1\r\n\r\n');
    const [head] = await once(client, 'data');
    assert.equal(String(head), 'HTTP/1.1 200 Connection Established\r\n\r\n');
    client.on('data', chunk => { reply += chunk; });
    client.write('made-up prompt');
    await once(client, 'close');
  });
  cursor.close();
  console.log(JSON.stringify({ to, received, reply }));
}

async function open(port) {
  const client = require('node:net').connect(port, '127.0.0.1');
  client.on('error', error => assert.equal(error.code, 'ECONNRESET'));
  const closed = new Promise(resolve => client.once('close', resolve));
  await once(client, 'connect');
  return { client, closed };
}

async function listener() {
  const clients = [];
  await proxy.withProxy(async (port, problem) => {
    for (let i = 0; i < 200; i++) clients.push(await open(port));
    await tick();
    assert.equal(problem(), null);
    assert.ok(clients.every(({ client }) => !client.destroyed));
  });
  await Promise.all(clients.map(item => item.closed));
  assert.ok(clients.every(({ client }) => client.destroyed));
  await proxy.withProxy(async (port, problem) => {
    const { client, closed } = await open(port);
    client.resetAndDestroy();
    await closed;
    assert.equal(problem(), null);
  });
  for (const error of [null, new Error('abort')]) {
    let closed;
    await proxy.withProxy(async port => {
      closed = (await open(port)).closed;
      if (error) throw error;
    }).catch(reason => { if (reason !== error) throw reason; });
    await closed;
  }
}

module.exports = { test, listener };
if (require.main === module && process.argv[2] === 'owner-proxy') ownerProxyChild(process.argv[3] === 'control');
else if (require.main === module) test().then(() => console.log('Grok proxy socket tests passed'));
