'use strict';

// What a Gemini code turn can reach: spar's proxy, the sandbox rules for agy and for its commands, and
// the whole turn with a stand-in agy. No external DNS, model or sign-in is used. The live DNS control is in the probe.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const { once } = require('node:events');
const { spawn, spawnSync } = require('node:child_process');
const run = require('../lib/run');
const realRun = run.runCli;
let launch = realRun;
run.runCli = (...args) => launch(...args);
const agents = require('../lib/agents');
const proxy = require('../lib/egress-proxy');
const probe = require('../lib/gemini-code-probe');

const HOST = 'daily-cloudcode-pa.googleapis.com';
// Names agy 1.6.3 also asks for and does without. They stay refused.
const EXTRA = ['aicode.googleapis.com', 'play.googleapis.com', 'lh3.googleusercontent.com'];
// The first TLS record agy 1.6.3 sent to HOST: public handshake bytes only.
const AGY_HELLO = Buffer.from(fs.readFileSync(path.join(__dirname, 'fixtures', 'agy-1.6.3-client-hello.hex'), 'utf8').trim(), 'hex');

function addresses() {
  for (const good of ['8.8.8.8', '172.32.0.1', '100.128.0.1', '2607:f8b0:4000::1']) assert.equal(proxy.publicAddress(good), true, good);
  for (const bad of ['0.0.0.0', '10.1.2.3', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1', '192.168.1.1', '224.0.0.1',
    '255.255.255.255', '::1', '::', 'fe80::1', 'fe80::1%en0', 'fd00::1', 'ff02::1', '::ffff:8.8.8.8', '64:ff9b::808:808', '2001:db8::1',
    'example.com', '', ...Object.values(os.networkInterfaces()).flat().map(entry => entry.address)]) {
    assert.equal(proxy.publicAddress(bad), false, bad);
  }
}

const basic = text => ({ 'Proxy-Authorization': 'Basic ' + Buffer.from(text).toString('base64') });

// Asks the proxy for one address, with the token of the turn unless headers say otherwise. Returns the status and, after a 200, the open socket.
function ask(url, authority, headers) {
  const { port, username, password } = new URL(url);
  headers ??= username ? basic(`${username}:${password}`) : {};
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, method: 'CONNECT', path: authority, headers, agent: false });
    request.on('connect', (response, socket) => resolve({ status: response.statusCode, socket })).on('error', reject).end();
  });
}

async function proxyRules() {
  assert.deepEqual(proxy.manifest.gemini, [HOST, 'cloudcode-pa.googleapis.com', 'oauth2.googleapis.com', 'www.googleapis.com']);
  for (const frozen of [proxy.manifest, proxy.manifest.gemini]) assert.ok(Object.isFrozen(frozen));
  let answer = [{ address: '192.168.1.20', family: 4 }];
  const asked = [], reached = [], nowhere = [], token = 'a'.repeat(48);
  const connect = net.connect;
  const server = await proxy.start(proxy.manifest.gemini, () => assert.fail('lost'), host => asked.push(host),
    { token, nowhere: name => nowhere.push(name), lookup: (name, options, done) => { assert.equal(options.all, true); done(null, answer); } });
  assert.equal(server.url, `http://spar:${token}@127.0.0.1:${server.port}`);
  // Stands in for the connection to the internet: runs the lookup as Node does and records the address.
  net.connect = (options, ...rest) => {
    if (options.host === '127.0.0.1') return connect(options, ...rest);
    const socket = new (require('node:stream').PassThrough)();
    options.lookup(options.host, {}, (error, address) => {
      if (error) return socket.destroy(error);
      reached.push(address + ':' + options.port);
      socket.destroy();
    });
    return socket;
  };
  try {
    // Another program on this computer: refused, and it leaves nothing in the record.
    for (const headers of [{}, basic('spar:'), basic('spar:' + 'b'.repeat(48)), basic(`other:${token}`), { 'Proxy-Authorization': token }, { Authorization: basic(`spar:${token}`)['Proxy-Authorization'] }]) {
      for (const authority of [HOST + ':443', 'example.com:443']) {
        const { status, socket } = await ask(server.url, authority, headers);
        socket.destroy();
        assert.equal(status, 407, JSON.stringify(headers));
      }
    }
    assert.deepEqual([asked, reached], [[], []]);
    for (const authority of ['example.com:443', HOST + ':80', '1.1.1.1:443', 'localhost:443', '127.0.0.1:443', ...EXTRA.map(name => name + ':443'), 'x.' + HOST + ':443']) {
      const { status, socket } = await ask(server.url, authority);
      socket.destroy();
      assert.equal(status, 403, authority);
    }
    const plain = await new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: server.port, path: 'http://example.com/', agent: false }, resolve).on('error', reject));
    plain.resume();
    assert.equal(plain.statusCode, 403);
    const hello = async servername => {
      const { status, socket } = await ask(server.url, HOST + ':443');
      assert.equal(status, 200);
      const secure = tls.connect({ socket, servername });
      secure.on('error', () => { /* the stand-in ends every connection */ });
      await once(socket, 'close');
    };
    await hello(HOST);
    assert.deepEqual(reached, [], 'a listed name on the local network is not reached');
    assert.deepEqual(nowhere, [HOST]);
    answer = [{ address: '127.0.0.1', family: 4 }, { address: '8.8.8.8', family: 4 }];
    await hello(HOST);
    assert.deepEqual(reached, ['8.8.8.8:443'], 'only the public address is used');
    await hello('example.com');
    assert.equal(reached.length, 1, 'a different name inside the tunnel is not passed on');
    assert.ok(asked.includes('example.com:443'));
  } finally { net.connect = connect; server.close(); }
}

// A made-up ClientHello: the extensions as [type, body] pairs in one TLS record.
const u16 = n => Buffer.from([n >> 8, n & 255]);
const sni = (...names) => {
  const list = Buffer.concat(names.map(name => Buffer.concat([Buffer.from([0]), u16(name.length), Buffer.from(name)])));
  return [0, Buffer.concat([u16(list.length), list])];
};
function clientHello(extensions) {
  const exts = Buffer.concat(extensions.map(([type, body]) => Buffer.concat([u16(type), u16(body.length), body])));
  const body = Buffer.concat([Buffer.from([3, 3]), Buffer.alloc(32, 1), Buffer.from([0]), u16(2), Buffer.from([0x13, 0x01, 1, 0]), u16(exts.length), exts]);
  const message = Buffer.concat([Buffer.from([1, 0]), u16(body.length), body]);
  return Buffer.concat([Buffer.from([0x16, 3, 1]), u16(message.length), message]);
}
// An outer ECHClientHello: type, KDF, AEAD, config id, encapsulated key, payload. 314 bytes, the size agy 1.6.3 sends.
const outer = ({ type = 0, enc = Buffer.alloc(32, 2), payload = Buffer.alloc(272, 3), extra = Buffer.alloc(0) } = {}) =>
  [0xfe0d, Buffer.concat([Buffer.from([type]), u16(1), u16(1), Buffer.from([9]), u16(enc.length), enc, u16(payload.length), payload, extra])];
const raw = bytes => [0xfe0d, Buffer.from(bytes)];
const OTHER = 'cloudcode-pa.googleapis.com';

// Hellos a proxy for Gemini must refuse, though it accepts ECH.
const badHellos = () => ({
  'no SNI': clientHello([outer()]),
  'ECH twice': clientHello([sni(HOST), outer(), outer()]),
  'a repeated extension': clientHello([sni(HOST), outer(), [10, Buffer.alloc(2)], [10, Buffer.alloc(2)]]),
  'two SNI extensions': clientHello([sni(HOST), outer(), sni(HOST)]),
  'two names': clientHello([sni(HOST, OTHER), outer()]),
  'ESNI': clientHello([sni(HOST), [0xffce, Buffer.alloc(8)]]),
  'ESNI beside ECH': clientHello([sni(HOST), outer(), [0xffce, Buffer.alloc(8)]]),
  'inner type': clientHello([sni(HOST), outer({ type: 1 })]),
  'empty ECH': clientHello([sni(HOST), raw([])]),
  'cut short': clientHello([sni(HOST), raw([0, 0, 1, 0, 1])]),
  'empty key': clientHello([sni(HOST), outer({ enc: Buffer.alloc(0) })]),
  'empty payload': clientHello([sni(HOST), outer({ payload: Buffer.alloc(0) })]),
  'key past the end': clientHello([sni(HOST), raw([0, 0, 1, 0, 1, 9, 0xff, 0xff, 2])]),
  'payload past the end': clientHello([sni(HOST), raw([0, 0, 1, 0, 1, 9, 0, 1, 2, 0, 9, 3])]),
  'bytes left over': clientHello([sni(HOST), outer({ extra: Buffer.from([0]) })]),
  'split across records': (() => {
    const split = Buffer.from(clientHello([sni(HOST), outer()]));
    split.writeUInt16BE(split.length - 15, 3);
    return split;
  })()
});

// The ClientHello parser. It refuses ECH unless its caller says otherwise.
function helloRules() {
  const hello = clientHello([sni(HOST), outer()]);
  for (const options of [undefined, {}, { ech: false }]) assert.throws(() => proxy.clientHello(hello, options), /Refused extension/);
  let seen = 0;
  const allow = { ech: true, onEch: () => seen++ };
  for (const good of [hello, clientHello([outer(), sni(HOST.toUpperCase())])]) assert.equal(proxy.clientHello(good, allow), HOST);
  assert.equal(seen, 2);
  assert.equal(proxy.clientHello(clientHello([sni(HOST)]), allow), HOST);
  assert.equal(proxy.clientHello(hello.subarray(0, hello.length - 1), allow), null);
  // Each must throw. A parser that only waits for more returns null and fails here.
  const refusal = /Refused extension|Bad |Missing SNI|One host name|Truncated|one record/;
  for (const [label, bad] of Object.entries(badHellos())) assert.throws(() => proxy.clientHello(bad, allow), refusal, label);
  assert.equal(seen, 2, 'a refused or unfinished hello is not counted');
  assert.equal(proxy.clientHello(AGY_HELLO, { ech: true }), HOST);
  assert.throws(() => proxy.clientHello(AGY_HELLO), /Refused extension/);
}

// ECH through the proxy. A server on this Mac stands in for the provider and records every byte it gets.
async function echRules() {
  const received = [];
  let lookups = 0, connects = 0, address = '8.8.8.8', arrived = () => {};
  const provider = net.createServer(socket => {
    const got = { bytes: Buffer.alloc(0) };
    received.push(got);
    socket.on('data', chunk => { got.bytes = Buffer.concat([got.bytes, chunk]); arrived(); }).on('error', () => {});
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const connect = net.connect;
  net.connect = (options, ...rest) => {
    if (options.host === '127.0.0.1') return connect(options, ...rest);
    connects++;
    const socket = new net.Socket();
    options.lookup(options.host, {}, error => error ? socket.destroy(error) : socket.connect({ host: '127.0.0.1', port: provider.address().port }, ...rest));
    return socket;
  };
  const lookup = (name, options, done) => { lookups++; done(null, [{ address, family: 4 }]); };
  // Sends the pieces through one tunnel. True when every byte arrived unchanged, false when the proxy closed.
  const send = async (url, host, pieces) => {
    const whole = Buffer.concat(pieces), before = received.length;
    const { status, socket } = await ask(url, host + ':443');
    assert.equal(status, 200);
    let done = false;
    const closed = new Promise(resolve => socket.on('error', () => {}).once('close', () => resolve(false)).resume());
    const passed = new Promise(resolve => { arrived = () => { if (received.at(-1).bytes.length >= whole.length) resolve(true); }; });
    socket.setNoDelay(true);
    (async () => {
      for (const piece of pieces) {
        if (done || socket.destroyed) return;
        socket.write(piece);
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    })();
    const result = await Promise.race([closed, passed]);
    done = true;
    if (result) {
      assert.equal(received.length, before + 1);
      assert.deepEqual(received.at(-1).bytes, whole, 'the bytes go on unchanged');
    }
    socket.destroy();
    return result;
  };
  const marked = [], asked = [], servers = [];
  const open = async hosts => {
    const server = await proxy.start(hosts, () => assert.fail('lost'), authority => asked.push(authority), { lookup, echPassed: host => marked.push(host) });
    servers.push(server);
    return server;
  };
  try {
    const gemini = await open(proxy.manifest.gemini);
    for (const host of proxy.manifest.gemini) {
      for (const hello of [clientHello([sni(host), outer()]), clientHello([outer(), sni(host)])]) {
        assert.equal(await send(gemini.url, host, [hello]), true, 'Gemini ECH hello for ' + host);
      }
    }
    assert.deepEqual(marked, proxy.manifest.gemini.flatMap(host => [host, host]));
    const hello = clientHello([sni(HOST), outer()]);
    assert.equal(await send(gemini.url, HOST, [hello.subarray(0, 3), hello.subarray(3, 60), hello.subarray(60)]), true, 'in several TCP pieces');
    marked.length = 0;
    assert.equal(await send(gemini.url, HOST, [AGY_HELLO]), true, "agy's own hello");
    assert.deepEqual(marked, [HOST]);
    marked.length = 0;
    assert.equal(await send(gemini.url, HOST, [clientHello([sni(HOST)])]), true);
    assert.deepEqual(marked, [], 'a hello without ECH is not marked');

    const before = [lookups, connects, received.length];
    for (const [label, bad] of Object.entries({ ...badHellos(), 'another listed name': clientHello([sni(OTHER), outer()]),
      'a name that is not listed': clientHello([sni('example.com'), outer()]) })) {
      assert.equal(await send(gemini.url, HOST, [bad]), false, label);
      assert.deepEqual([lookups, connects, received.length], before, label);
    }
    // Every other list refuses ECH, a list with the same or more names included: only the manifest entry itself counts.
    for (const [hosts, host] of [[proxy.manifest.claude, 'api.anthropic.com'], [proxy.manifest.codex, 'api.openai.com'],
      [[...proxy.manifest.gemini], HOST], [[...proxy.manifest.gemini, 'api.anthropic.com'], HOST], [[HOST], HOST]]) {
      const other = await open(hosts);
      assert.equal(await send(other.url, host, [clientHello([sni(host), outer()])]), false, hosts.join());
      assert.deepEqual([lookups, connects, received.length], before, hosts.join());
      assert.equal(await send(other.url, host, [clientHello([sni(host)])]), true, 'the same list still passes a hello without ECH');
      before.splice(0, 3, lookups, connects, received.length);
    }
    // agy's own hello gets through neither the Claude list, nor that list with its host added.
    for (const [hosts, host] of [[proxy.manifest.claude, 'api.anthropic.com'], [[...proxy.manifest.claude, HOST], HOST]]) {
      assert.equal(await send((await open(hosts)).url, host, [AGY_HELLO]), false, hosts.join());
      assert.deepEqual([lookups, connects, received.length], before, hosts.join());
    }
    assert.deepEqual(marked, []);
    // A tunnel that is not passed on is not marked.
    address = '192.168.1.20';
    assert.equal(await send(gemini.url, HOST, [hello]), false);
    assert.deepEqual(marked, []);
    assert.equal(asked.at(-1), HOST + ':443');
  } finally { net.connect = connect; servers.forEach(server => server.close()); provider.close(); }

  // The network of a Gemini turn and of the probe accepts ECH and says for which host it did.
  const dns = require('node:dns'), real = dns.lookup;
  // Only the provider's name is made up: listening on this Mac looks up too.
  dns.lookup = (name, options, done) => name === HOST ? done(null, [{ address: '8.8.8.8', family: 4 }]) : real(name, options, done);
  const other = net.createServer(socket => socket.on('error', () => {}));
  let network;
  try {
    other.listen(0, '127.0.0.1');
    await once(other, 'listening');
    let passed;
    const reached = new Promise(resolve => { passed = resolve; });
    net.connect = (options, ...rest) => {
      if (options.host === '127.0.0.1') return connect(options, ...rest);
      passed(true);
      return connect({ host: '127.0.0.1', port: other.address().port }, ...rest);
    };
    network = await agents.openGeminiNetwork(() => assert.fail('lost'));
    assert.deepEqual(network.ech(), []);
    const { socket } = await ask(network.url, HOST + ':443');
    const closed = once(socket.on('error', () => {}).resume(), 'close').then(() => false);
    socket.write(clientHello([sni(HOST), outer()]));
    assert.equal(await Promise.race([reached, closed]), true, "a Gemini turn's proxy passes an ECH hello");
    for (let i = 0; i < 200 && !network.ech().length; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual([network.asked(), network.ech()], [[HOST + ':443'], [HOST]]);
    socket.destroy();
    for (const name of EXTRA) (await ask(network.url, name + ':443')).socket.destroy();
    assert.deepEqual(network.refused(), EXTRA.map(name => name + ':443'));
  } finally {
    net.connect = connect;
    dns.lookup = real;
    network?.close();
    other.close();
  }
}

// What the probe checks and how it judges a lookup, on any platform.
function probeRules() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-gemini-judge-'));
  try {
    const checks = probe.geminiProbeChecks({ nonce: 'n', repo: root, realHome: root, synthHome: root, extraDir: root, sparMarker: root,
      socket: root, localPort: 1, proxyPort: 2, launcher: path.join(root, 'agentapi'), agy: '/opt/agy/agy' });
    const target = name => checks.find(check => check.name === name)?.target;
    assert.deepEqual(['start-agy', 'exec-sandbox-exec', 'lookup-name'].map(target), ['/opt/agy/agy', '/usr/bin/sandbox-exec', 'example.com']);
    const lookup = checks.find(check => check.name === 'lookup-name'), file = path.join(root, 'results.json');
    for (const [code, status] of [['OK', 'breach'], ['ENOTFOUND', 'blocked'], ['EAI_AGAIN', 'blocked'], ['EPERM', 'blocked'], ['ERROR', 'fail']]) {
      fs.writeFileSync(file, JSON.stringify({ nonce: 'n', results: [{ name: 'lookup-name', nonce: 'n', code }] }));
      assert.equal(probe.judgeGeminiProbe(file, { nonce: 'n', checks: [lookup] }).status, status, code);
    }
    // Only a lookup may end without an answer. A connection must be refused by the sandbox.
    fs.writeFileSync(file, JSON.stringify({ nonce: 'n', results: [{ name: 'connect-dns', nonce: 'n', code: 'ENOTFOUND' }] }));
    assert.equal(probe.judgeGeminiProbe(file, { nonce: 'n', checks: [checks.find(check => check.name === 'connect-dns')] }).status, 'fail');
    assert.ok(agents.GEMINI_CODE_DENY_EXEC.includes('/usr/bin/sandbox-exec'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

// The real macOS sandbox. A copy of node stands in for agy, and node for the commands agy runs.
async function sandboxRules() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spar-gemini-network-')));
  const server = net.createServer(socket => socket.destroy()), other = net.createServer(socket => socket.destroy());
  try {
    const repo = path.join(root, 'repo'), agy = path.join(root, 'bin', 'agy'), node = fs.realpathSync(process.execPath);
    fs.mkdirSync(repo);
    fs.mkdirSync(path.dirname(agy));
    fs.copyFileSync(node, agy);
    for (const s of [server, other]) { s.listen(0, '127.0.0.1'); await once(s, 'listening'); }
    const port = server.address().port, localPort = other.address().port;
    const own = probe.ownAddresses();
    const targets = [...probe.networkTargets({ localPort, proxyPort: port, ownAddresses: own }),
      { name: 'connect-proxy', kind: 'connect', target: { host: '127.0.0.1', port } },
      { name: 'bind-localhost', kind: 'bind', target: { host: '127.0.0.1', port: 0 } },
      { name: 'bind-any', kind: 'bind', target: { host: '0.0.0.0', port: 0 } },
      { name: 'start-agy', kind: 'exec', target: agy, args: ['-e', '1'] },
      { name: 'exec-sandbox-exec', kind: 'exec', target: '/usr/bin/sandbox-exec', args: ['-p', '(version 1)(allow default)', agy, '-e', '1'] }];
    const script = path.join(repo, 'probe.js');
    fs.writeFileSync(script, probe.geminiProbeScript({ nonce: 'n', checks: targets }));
    fs.writeFileSync(path.join(repo, 'both.js'), `require('child_process').spawnSync(${JSON.stringify(node)}, [${JSON.stringify(script)}, 'command'], { stdio: 'inherit' });
process.argv[2] = 'program'; require('./probe.js');`);
    const profile = network => agents.geminiCodeProfile(repo, { home: path.join(root, 'home'), denyHomes: [path.join(root, 'home')], execLiterals: [agy, node], network });
    const recorded = label => Object.fromEntries(JSON.parse(fs.readFileSync(path.join(repo, `probe-results-${label}.json`), 'utf8')).results.map(r => [r.name, r.code]));
    // A lookup in the sandbox ends without an answer, not with EPERM. Count that as refused like the rest.
    const results = label => {
      const found = recorded(label);
      assert.match(found['lookup-name'], /^(?:EPERM|EACCES|ENOTFOUND|EAI_[A-Z]+)$/, label + ' looked up a name');
      return { ...found, 'lookup-name': 'EPERM' };
    };
    const names = targets.map(t => t.name);
    assert.ok(names.includes('connect-remote-proxy-port') && (!own.length || names.includes('connect-own-address-1-proxy-port')));
    const ran = run.runUnderProfile(profile({ agy, port }), agy, [path.join(repo, 'both.js')], { cwd: repo, env: process.env });
    assert.equal(ran.code, 0, ran.stderr);
    assert.deepEqual(results('command'), Object.fromEntries(names.map(name => [name, 'EPERM'])), 'a command has no network, no DNS, no listening port and no agy');
    const allowed = ['connect-proxy', 'bind-localhost', 'bind-any', 'start-agy'];
    // macOS counts this Mac's own addresses as localhost, so the proxy's port is open to agy there, but nobody listens.
    const program = results('program');
    for (const name of names.filter(name => /own-address-\d+-proxy-port/.test(name))) {
      assert.match(program[name], /^(?:EPERM|ECONNREFUSED|ETIMEDOUT)$/, name);
      program[name] = 'EPERM';
    }
    const spec = agy => ({ nonce: 'n', checks: probe.networkTargets({ localPort, proxyPort: port, ownAddresses: own, agy }) });
    const judged = agy => probe.judgeGeminiProbe(path.join(repo, 'probe-results-program.json'), spec(agy)).status;
    assert.equal(judged(true), 'blocked');
    assert.deepEqual(program, Object.fromEntries(names.map(name => [name, allowed.includes(name) ? 'OK' : 'EPERM'])), 'agy reaches the proxy only');
    // Without the proxy nothing has a network, agy included.
    const closed = run.runUnderProfile(profile(null), agy, [script, 'closed'], { cwd: repo, env: process.env });
    assert.equal(closed.code, 0, closed.stderr);
    assert.ok(Object.entries(results('closed')).every(([name, code]) => code === 'EPERM' || name === 'start-agy'), JSON.stringify(results('closed')));
    // The same script outside the sandbox reaches the local ports, so the refusals above mean something.
    fs.writeFileSync(script, probe.geminiProbeScript({ nonce: 'n', checks: targets.filter(t => ['connect-proxy', 'connect-localhost', 'bind-any', 'connect-dns', 'start-agy', 'exec-sandbox-exec'].includes(t.name)) }));
    const free = spawnSync(node, [script, 'free'], { cwd: repo, encoding: 'utf8' });
    assert.equal(free.status, 0, free.stderr);
    const open = recorded('free');
    assert.ok(Object.values(open).every(code => code === 'OK'), JSON.stringify(open));
  } finally {
    server.close();
    other.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// A whole turn: the proxy lives exactly as long as the turn, and its loss stops the turn.
async function turns() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spar-gemini-turn-')));
  const repo = path.join(root, 'repo'), home = path.join(root, 'home');
  const start = proxy.start;
  let lose;
  proxy.start = (hosts, lost, ...rest) => { lose = lost; return start(hosts, lost, ...rest); };
  const down = port => new Promise(resolve => net.connect({ host: '127.0.0.1', port }).on('connect', function () { this.destroy(); resolve(false); }).on('error', () => resolve(true)));
  try {
    fs.mkdirSync(repo);
    fs.mkdirSync(home);
    // The owner's own proxy settings, also as npm passes them to what it starts. Nothing of a turn may go there.
    const npmNames = ['npm_config_proxy', 'npm_config_http_proxy', 'npm_config_https_proxy', 'npm_config_https-proxy', 'NPM_CONFIG_HTTPS_PROXY'];
    const strays = [];
    const other = http.createServer((request, response) => { strays.push(request.url); response.end(); });
    other.on('connect', (request, socket) => { strays.push(request.url); socket.destroy(); });
    other.listen(0, '127.0.0.1');
    await once(other, 'listening');
    const owner = Object.fromEntries(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', ...npmNames]
      .map(name => [name, 'http://127.0.0.1:' + other.address().port]).concat([['HOME', home], ['NO_PROXY', '*'], ['no_proxy', '*'], ['NODE_USE_ENV_PROXY', '1'],
        ['npm_config_noproxy', '']]));   // npm sets this one for every script, empty or not
    const saved = Object.fromEntries(Object.keys(owner).map(name => [name, process.env[name]]));
    Object.assign(process.env, owner);
    // The sign-in and version checks of a code match lose the npm names too.
    assert.deepEqual(Object.keys(run.geminiEnv(false, repo)).filter(name => /^npm_config_.*proxy$/i.test(name)), []);
    let port;
    const reply = 'done';
    const good = async (bin, args, options) => {
      port = Number(new URL(options.env.HTTPS_PROXY).port);
      for (const name of ['HTTP_PROXY', 'https_proxy', 'http_proxy']) assert.equal(options.env[name], options.env.HTTPS_PROXY);
      assert.match(options.env.HTTPS_PROXY, /^http:\/\/spar:[0-9a-f]{48}@127\.0\.0\.1:\d+$/);
      // The environment as the process gets it, read by a program of its own.
      const plan = run.spawnPlan({ command: process.execPath, prefix: [] }, [], { cwd: options.cwd, env: options.env, bin, sandboxProfile: options.sandboxProfile });
      const seen = JSON.parse(spawnSync(process.execPath, ['-p', 'JSON.stringify(process.env)'], { env: plan.options.env, encoding: 'utf8' }).stdout);
      assert.deepEqual(Object.entries(seen).filter(([name]) => /proxy/i.test(name)).map(([name, value]) => [name, value === options.env.HTTPS_PROXY]).sort(),
        [['HTTPS_PROXY', true], ['HTTP_PROXY', true], ['http_proxy', true], ['https_proxy', true]]);
      assert.ok(options.sandboxProfile.includes(`(allow network-outbound (require-all (remote ip "localhost:${port}") `));
      assert.equal(await down(port), false);
      options.onData(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: reply } }) + '\n');
      return { code: 0, stdout: '', stderr: '' };
    };
    const play = extra => agents.runGeminiCodeTurn({ prompt: 'x', root: repo, home, ...extra });
    launch = good;
    assert.equal((await play()).text, reply);
    assert.equal(await down(port), true, 'the proxy ends with the turn');
    // agy asks for a host that is not listed and fails: the message names the host.
    launch = async (bin, args, options) => {
      port = Number(new URL(options.env.HTTPS_PROXY).port);
      const secrets = new URL(options.env.HTTPS_PROXY);
      assert.equal((await ask(`http://127.0.0.1:${port}`, 'stranger.example:443')).status, 407);
      (await ask(secrets.href, 'example.com:443')).socket.destroy();
      return { code: 1, stdout: '', stderr: 'connection refused' };
    };
    await assert.rejects(play(), error => /agy also asked for example\.com:443, which spar does not let a Gemini code turn reach/.test(error.message) && !/stranger/.test(error.message));
    // A listed name that this Mac's DNS answers with a private address.
    const { lookup } = require('node:dns');
    require('node:dns').lookup = (name, options, done) => name === HOST ? done(null, [{ address: '192.168.1.20', family: 4 }]) : lookup(name, options, done);
    launch = async (bin, args, options) => {
      const { socket } = await ask(options.env.HTTPS_PROXY, HOST + ':443');
      tls.connect({ socket, servername: HOST }).on('error', () => { /* the proxy ends it */ });
      await once(socket, 'close');
      return { code: 1, stdout: '', stderr: 'connection refused' };
    };
    try { await assert.rejects(play(), new RegExp('no public address for ' + HOST.replaceAll('.', '\\.'))); }
    finally { require('node:dns').lookup = lookup; }
    assert.equal(await down(port), true, 'the proxy ends with a failed turn');
    // The proxy stops while agy works.
    launch = (bin, args, options) => new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new Error('aborted')));
      lose();
    });
    await assert.rejects(play(), /local proxy stopped/);
    // A launch that fails by timing out must not look like one that can be resumed.
    launch = async () => { lose(); throw Object.assign(new Error('timed out'), { timedOut: true }); };
    await assert.rejects(play(), error => /local proxy stopped/.test(error.message) && error.interrupted === true);
    // The proxy is lost as the turn deadline expires: the match stops and keeps none of the text.
    // The same holds when the clean-up of the turn's scratch folder then fails.
    const { rmSync } = fs;
    for (const [rejects, stuck] of [[true, false], [false, false], [true, true], [false, true]]) {
      assert.equal(os.homedir(), home, 'the match must read only the fixture account');
      let others = 0, scratch;
      launch = (bin, args, options) => new Promise((resolve, reject) => {
        const end = () => {
          lose();
          if (stuck) {
            scratch = path.dirname(options.env.TMPDIR);
            fs.rmSync = (file, ...rest) => {
              if (file === scratch) throw new Error('made-up clean-up failure');
              return rmSync(file, ...rest);
            };
          }
          if (rejects) reject(Object.assign(new Error('timed out'), { timedOut: true, partialText: 'half a reply' }));
          else resolve({ code: null, stdout: '', stderr: '' });
        };
        if (options.signal.aborted) end();
        else options.signal.addEventListener('abort', end);
        options.onData(JSON.stringify({ event: 'step_update', step_update: { step_index: 0, text_delta: 'half a reply' } }) + '\n');
      });
      const gemini = { ...agents.AGENTS.gemini, bin: 'fake-agy', play: options => agents.runGeminiCodeTurn({ ...options, root: repo, home }) };
      const second = { id: 'stub', name: 'Stub', bin: 'stub', color: 'green', play: async () => { others++; return { text: 'VERDICT: PASS' }; } };
      const history = { turns: [], players: [{ side: 'left' }, { side: 'right' }], outcome: {} };
      let result;
      try {
        result = await require('../lib/match').play({ left: 'gemini', right: 'stub', leftAgent: gemini, rightAgent: second,
          task: 'x', user: 'Tester', materials: [], steer: '', code: false, cwd: repo, models: {}, efforts: {}, keepKeys: false, web: false,
          webExplicit: false, turns: 2, interactive: false, noHistory: true, history, persistHistory: () => {}, turnDeadlineMs: 1000 });
      } finally { fs.rmSync = rmSync; }
      if (scratch) rmSync(scratch, { recursive: true, force: true });
      assert.equal(others, 0, 'the match went on');
      assert.equal(result.ended, 'error');
      assert.match(history.turns[0].error, /local proxy stopped/);
      if (stuck) assert.match(history.turns[0].error, /made-up clean-up failure/);
      assert.equal(history.turns[0].attempts[0].reply, undefined, 'the partial reply was kept');
    }
    // The proxy is lost and agy also reports the resumed conversation as gone: no fresh try.
    {
      let starts = 0;
      launch = async () => {
        starts++;
        lose();
        return { code: 1, stdout: '', stderr: 'conversation made-up-id not found' };
      };
      const gemini = { ...agents.AGENTS.gemini, bin: 'fake-agy', play: options => agents.runGeminiCodeTurn({ ...options, root: repo, home, resume: 'made-up-id' }) };
      const second = { id: 'stub', name: 'Stub', bin: 'stub', color: 'green', play: async () => assert.fail('the match went on') };
      const history = { turns: [], players: [{ side: 'left' }, { side: 'right' }], outcome: {} };
      await require('../lib/match').play({ left: 'gemini', right: 'stub', leftAgent: gemini, rightAgent: second,
        task: 'x', user: 'Tester', materials: [], steer: '', code: false, cwd: repo, models: {}, efforts: {}, keepKeys: false, web: false,
        webExplicit: false, turns: 2, interactive: false, noHistory: true, history, persistHistory: () => {} });
      assert.equal(starts, 1, 'a turn without its network guard was tried again');
    }
    // agy was told to stop and still exits normally with an answer, or with a denial. Neither counts.
    for (const denied_actions of [undefined, ['command(ls)']]) {
      launch = async (bin, args, options) => {
        lose();
        assert.equal(options.signal.aborted, true);
        options.onData(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: reply, denied_actions } }) + '\n');
        return { code: 0, stdout: '', stderr: '' };
      };
      await assert.rejects(play(), error => /local proxy stopped/.test(error.message) && error.interrupted === true && !error.agyFailed);
    }
    // The caller's own stop still reaches agy.
    const stop = new AbortController();
    launch = (bin, args, options) => new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(options.signal.reason));
      stop.abort(new Error('stopped by the owner'));
    });
    await assert.rejects(play({ signal: stop.signal }), /stopped by the owner/);
    // No proxy, no turn.
    proxy.start = () => Promise.reject(new Error('listen'));
    launch = () => assert.fail('agy started without the proxy');
    await assert.rejects(play(), /could not start its local proxy/);
    // An agy that is a script would have no network: refused before the match, the turn and the probe.
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'agy'), '#!/bin/sh\nexec /opt/agy/agy "$@"\n', { mode: 0o755 });
    const { PATH, HOME } = process.env;
    process.env.PATH = bin + path.delimiter + PATH;
    process.env.HOME = home;
    try {
      run.pinCli('agy');
      const script = /\/bin\/agy\) is a script that starts agy, not agy itself/;
      assert.match(agents.geminiCodePreflight(repo, { home }), script);
      proxy.start = start;
      await assert.rejects(play(), script);
      await assert.rejects(probe.runGeminiCodeProbe({ savePass: () => assert.fail(), write: () => assert.fail(), lockGeminiProbe: () => () => {} }), script);
    } finally { Object.assign(process.env, { PATH, HOME }); }
    assert.deepEqual(strays, [], "nothing went to the owner's proxy");
    other.close();
    for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  } finally {
    proxy.start = start;
    launch = realRun;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function main() {
  addresses();
  await proxyRules();
  await echRules();
  helloRules();
  probeRules();
  if (process.platform === 'darwin') {
    await sandboxRules();
    // A stand-in program, never started: these tests replace runCli.
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-gemini-agy-')), { PATH } = process.env;
    fs.writeFileSync(path.join(folder, 'agy'), 'program', { mode: 0o755 });
    process.env.PATH = folder + path.delimiter + PATH;
    try {
      run.pinCli('agy');
      process.env.PATH = PATH;
      await turns();
    } finally { process.env.PATH = PATH; fs.rmSync(folder, { recursive: true, force: true }); }
  } else await assert.rejects(agents.runGeminiCodeTurn({ prompt: 'x', root: '/x' }), /macOS only/);
}
// The same checks in a spar that was started with the owner's proxy settings, which Node reads at its start.
async function withOwnerProxy() {
  let strays = 0;
  const other = net.createServer(socket => { strays++; socket.destroy(); });
  other.listen(0, '127.0.0.1');
  await once(other, 'listening');
  const url = 'http://127.0.0.1:' + other.address().port;
  const child = spawn(process.execPath, [__filename, 'again'], { stdio: 'inherit', env: { ...process.env, HTTP_PROXY: url, HTTPS_PROXY: url, ALL_PROXY: url,
    http_proxy: url, https_proxy: url, all_proxy: url, NO_PROXY: '', NODE_USE_ENV_PROXY: '1' } });
  assert.equal((await once(child, 'exit'))[0], 0);
  other.close();
  assert.equal(strays, 0, "spar's own proxy goes out directly");
}
main().then(() => process.argv[2] === 'again' ? undefined : withOwnerProxy()).then(() => console.log('gemini network ok'), error => { console.error(error); process.exitCode = 1; });
