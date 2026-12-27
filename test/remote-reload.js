'use strict';

// spar remote start picks up code updates from disk without dropping the listener, tunnel/Funnel,
// or OAuth sessions. Runs a stand-in install copied to a temp folder (with a space in its name)
// behind a fake loopback HTTP and Tailscale Funnel harness while spawning real worker processes.

const assert = require('node:assert/strict');
const handoffUrl = require('./oauth-handoff');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');

const { workerCommand } = require('../lib/remote/front');

// A file of the stand-in install that nothing reads before the fixture tool below does.
const lateFile = text => `module.exports = '${text}'; if (require.main === module) console.log(module.exports);\n`;

const fixtureTools = extra => `'use strict';
${extra.broken ? "throw new Error('broken remote fixture');" : ''}
const fs = require('node:fs');
const { version } = require('../../package.json');
const schema = { type: 'object', properties: {}, required: [], additionalProperties: false };
module.exports = (tools, stops, db, account) => {
  tools.set('spar_fixture_leak', { description: 'Leave an idle timer.', inputSchema: schema, run: () => {
    setInterval(() => {}, 1000);
    return { pid: process.pid };
  } });
  tools.set('spar_fixture_hang', { description: 'Never reply to a request.', inputSchema: schema, run: () => {
    fs.writeFileSync(process.env.FIXTURE_GATE + '.hung', '');
    return new Promise(() => {});
  } });
  tools.set('spar_fixture_run', { description: 'Hold a run with a hub record.', inputSchema: schema, run: () => {
    const { startMatch, saveMatch } = require('../hub/matches');
    const record = startMatch({ players: ['claude'], files: [], models: {}, efforts: {} }, 'Held run', false);
    const project = 'silver-pine';
    Object.assign(record, { connector_project: project, connector_account: account.id });
    const time = new Date().toISOString();
    db.prepare('INSERT INTO connector_runs (id, account_id, project_id, plan, created, started) VALUES (?, ?, ?, ?, ?, ?)')
      .run(record.id, account.id, project, '{}', time, time);
    record.turns = [{ turn: 1, sequence: 1, side: record.players[0].side, round: 1,
      attempts: [{ prompt: 'Held run', started_at: time, ended_at: time, reply: 'Opening reply' }] }];
    saveMatch(db, record);
    db.prepare("INSERT INTO connector_run_leases VALUES (?, 'run', ?, ?, NULL)")
      .run(record.id, JSON.stringify({ ...record, label: 'Fixture' }), Date.now());
    const finish = reason => {
      clearInterval(timer);
      stops.delete(stop);
      const ended = new Date().toISOString();
      if (reason === 'limit') {
        record.turns.push({ turn: 2, sequence: 2, side: record.players[0].side, round: 2,
          attempts: [{ prompt: 'Held run', started_at: time, ended_at: ended, reply: 'Held run finished successfully' }] });
      }
      Object.assign(record, { status: 'finished', ended_at: ended,
        outcome: { ended_reason: reason, completed_turns: record.turns.length } });
      saveMatch(db, record);
      db.prepare('DELETE FROM connector_run_leases WHERE run_id = ?').run(record.id);
    };
    const stop = () => finish('cancelled');
    const timer = setInterval(() => {
      if (db.prepare('SELECT cancel FROM connector_runs WHERE id = ?').get(record.id).cancel) stop();
      else if (fs.existsSync(process.env.FIXTURE_GATE + '.release')) finish('limit');
    }, 20);
    stops.add(stop);
    return { pid: process.pid, run_id: record.id };
  } });
  tools.set('spar_fixture_sleep', { description: 'Answer after a delay.',
    inputSchema: { type: 'object', properties: { ms: { type: 'integer', minimum: 0, maximum: 5000 } }, required: [], additionalProperties: false },
    run: args => new Promise(resolve => setTimeout(() => resolve({ pid: process.pid, slept: args.ms ?? 0 }), args.ms ?? 0)) });
  tools.set('spar_fixture_pid', { description: 'Worker pid.', inputSchema: schema,
    run: () => ({ pid: process.pid, version, marker: ${JSON.stringify(extra.marker ?? 'initial')} }) });
  // A file loaded only now, and a process started only now by its path.
  tools.set('spar_fixture_late', { description: 'Load late.', inputSchema: schema, run: () => ({
    loaded: require('./fixture-late'),
    child: require('node:child_process').spawnSync(process.execPath, [require('node:path').join(__dirname, 'fixture-late.js')],
      { encoding: 'utf8', windowsHide: true }).stdout.trim()
  }) });
  tools.set('spar_fixture_env', { description: 'Worker env flag.', inputSchema: schema,
    run: () => ({ worker: process.env.SPAR_REMOTE_WORKER ?? null }) });
  tools.set('spar_fixture_hold', { description: 'Hold an active run.', inputSchema: schema, run: () => {
    const stop = () => { clearInterval(timer); stops.delete(stop); };
    const timer = setInterval(() => { if (fs.existsSync(process.env.FIXTURE_GATE + '.release')) stop(); }, 20);
    stops.add(stop);
    return { pid: process.pid };
  } });
  ${extra.newTool ? "tools.set('spar_fixture_new', { description: 'Added by an update.', inputSchema: schema, run: () => ({ version }) });" : ''}
};
`;

const preloadSource = () => `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const net = require('node:net');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');

const home = os.homedir();
const tailscaleHost = 'meadow.example-tailnet.ts.net';
const quickHost = 'meadow.trycloudflare.com';
const tailscaleStatus = JSON.stringify({
  BackendState: 'Running',
  Self: {
    DNSName: tailscaleHost + '.',
    CapMap: { https: [], funnel: [], 'https://tailscale.com/cap/funnel-ports?ports=443': [] }
  },
  CertDomains: [tailscaleHost]
});
const servers = new Map();
const counters = { listens: 0, funnels: 0, funnelStops: 0 };
let funnelPort;

net.Socket.prototype.connect = () => { throw new Error('Unexpected network connection'); };
http.Server.prototype.listen = function (port, host) {
  if (host !== '127.0.0.1') throw new Error('Expected loopback');
  counters.listens++;
  queueMicrotask(() => {
    servers.set(port, this);
    this.emit('listening');
  });
  this.address = () => ({ port });
  this.close = callback => {
    if (servers.get(port) === this) servers.delete(port);
    queueMicrotask(() => { this.emit('close'); callback?.(); });
  };
  this.closeAllConnections = () => {};
  return this;
};

childProcess.execFile = (file, args, options, callback) => {
  if (file === 'tailscale' || file === '/Applications/Tailscale.app/Contents/MacOS/Tailscale') {
    const cmd = args.join(' ');
    queueMicrotask(() => {
      if (cmd === 'funnel --help') return callback(null, 'Run in the foreground with --bg=false and --https=443.', '');
      if (cmd === 'status --json') return callback(null, tailscaleStatus, '');
      if (cmd === 'serve status --json') return callback(null, '{}', '');
      throw new Error('Unexpected Tailscale command: ' + cmd);
    });
    return;
  }
  throw new Error('Unexpected execFile: ' + file);
};
childProcess.execFile[require('node:util').promisify.custom] = (file, args, options) =>
  new Promise((resolve, reject) => childProcess.execFile(file, args, options, (err, stdout, stderr) =>
    err ? reject(err) : resolve({ stdout, stderr })));

const realSpawn = childProcess.spawn;
const retirement = { now: 0, survivedFirstCheck: false, stoppedAt: undefined };
childProcess.spawn = (file, args, options) => {
  if (args.some(arg => typeof arg === 'string' && arg.endsWith(path.join('lib', 'remote', 'worker.js')))) {
    const child = realSpawn(file, args, options);
    if (process.env.TEST_SCENARIO === 'wedged') {
      retirement.firstWorkerClosed ??= new Promise(resolve => child.once('close', resolve));
    }
    const send = child.send.bind(child);
    let retiring = false;
    let probes = 0;
    let firstProbeAnswered = false;
    child.send = (message, callback) => {
      if (process.env.TEST_SCENARIO === 'legacy-hang') {
        if (message.type === 'retire') retiring = true;
        if (retiring && message.type === 'runs') {
          const legacyMaximum = Number(process.env.SPAR_REMOTE_RETIRE_MS) * 2;
          if (++probes === 1) {
            retirement.now = legacyMaximum - 1;
            const observeReply = reply => {
              if (reply.type !== 'runs') return;
              firstProbeAnswered = reply.count === 0;
              child.off('message', observeReply);
            };
            child.on('message', observeReply);
          } else if (probes === 2) {
            // The front schedules this probe only after the first check returns.
            retirement.survivedFirstCheck = firstProbeAnswered && child.connected &&
              child.exitCode === null && retirement.stoppedAt === undefined;
            retirement.now = legacyMaximum;
          }
        }
        if (retiring && message.type === 'stop') retirement.stoppedAt ??= retirement.now;
      }
      // Replays a request that reaches a worker after its retire message, which IPC order prevents in normal use.
      if (process.env.TEST_SCENARIO === 'sites' && message.type === 'request' &&
          fs.existsSync(process.env.FIXTURE_GATE + '.retire-first')) send({ type: 'retire' });
      if (message.type === 'retire' && process.env.TEST_RETIRE_SEND_ERROR === '1') {
        queueMicrotask(() => callback(Object.assign(new Error('Fixture send error'), { code: 'EPIPE' })));
        return false;
      }
      return send(message, callback);
    };
    return child;
  }
  const quick = file === 'cloudflared' && args[0] === 'tunnel' && args[1] === '--url';
  if (file !== 'tailscale' && !quick) throw new Error('Unexpected spawn: ' + file + ' ' + args.join(' '));
  counters.funnels++;
  funnelPort = quick ? Number(new URL(args[2]).port) : 8787;
  const child = new EventEmitter();
  child.exitCode = null;
  if (quick) child.stderr = Readable.from(['Quick tunnel https://' + quickHost + ' |']);
  child.kill = () => {
    if (funnelPort === undefined) return false;
    funnelPort = undefined;
    counters.funnelStops++;
    queueMicrotask(() => child.emit('close', 0));
    return true;
  };
  queueMicrotask(() => child.emit('spawn'));
  return child;
};

global.fetch = async (url, options = {}) => {
  const target = new URL(url);
  const port = [tailscaleHost, quickHost].includes(target.hostname) ? funnelPort : Number(target.port);
  const server = servers.get(port);
  if (!server?.listenerCount('request')) throw new Error('Fake bridge unavailable');
  const headers = Object.fromEntries(new Headers(options.headers));
  headers.host = target.protocol === 'https:' ? target.host : '127.0.0.1:' + port;
  const req = Readable.from(options.body === undefined ? [] : [Buffer.from(String(options.body))]);
  Object.assign(req, { url: target.pathname + target.search, method: options.method ?? 'GET', headers, complete: true });
  return new Promise(resolve => {
    const res = new EventEmitter();
    let status = 200;
    let resHeaders = {};
    const chunks = [];
    res.writeHead = (code, values = {}) => { status = code; resHeaders = values; };
    res.write = chunk => { chunks.push(Buffer.from(chunk)); return true; };
    res.end = body => {
      if (body) chunks.push(Buffer.from(body));
      res.writableEnded = true;
      resolve(new Response(chunks.length ? Buffer.concat(chunks) : null, { status, headers: resHeaders }));
      res.emit('finish');
    };
    res.destroy = () => { res.destroyed = true; res.emit('close'); };
    server.emit('request', req, res);
  });
};

global.__remoteReloadFake = { servers, counters, tailscaleHost, quickHost, retirement, getFunnelPort: () => funnelPort };
`;

async function runScenario() {
  const { servers, counters, tailscaleHost, quickHost, retirement } = global.__remoteReloadFake;
  const install = process.env.TEST_INSTALL;
  const gate = process.env.FIXTURE_GATE;
  const schemaUpgrade = ['private-schema', 'runs-schema'].includes(process.env.TEST_SCENARIO);
  const mode = process.env.TEST_SCENARIO.replace('-schema', '');
  const wallClock = Date.now;
  let clockOffset = 0;
  Date.now = () => wallClock() + clockOffset;
  if (mode === 'stamp-error') {
    const stampModule = require(path.join(install, 'lib', 'hub', 'mcp-front'));
    const { installStamp } = stampModule;
    stampModule.installStamp = root => {
      if (fs.existsSync(gate + '.stamp-error')) {
        fs.unlinkSync(gate + '.stamp-error');
        throw Object.assign(new Error('Fixture stamp failure'), { code: 'EIO' });
      }
      return installStamp(root);
    };
  }
  const stateFile = path.join(install, 'lib', 'remote', 'state.js');
  const stateSource = fs.readFileSync(stateFile, 'utf8');
  if (mode === 'main') {
    const oldState = stateSource.replace('const maxRedirectUris = 10;', 'const maxRedirectUris = 5;');
    assert.notEqual(oldState, stateSource);
    fs.writeFileSync(stateFile, oldState);
  }
  const cli = require(path.join(install, 'lib', 'remote', 'cli'));
  const { openHub, addProject } = require(path.join(install, 'lib', 'hub', 'store'));
  const pkgFile = path.join(install, 'package.json');
  const fixtureFile = path.join(install, 'lib', 'remote', 'fixture-tools.js');
  const late = path.join(install, 'lib', 'remote', 'fixture-late.js');
  const oauthFile = path.join(install, 'lib', 'remote', 'oauth.js');
  const oauthSource = fs.readFileSync(oauthFile, 'utf8');
  if (schemaUpgrade) {
    fs.writeFileSync(oauthFile, oauthSource.replace('previousSession) {', `previousSession) {
      global.__oldWrite ??= db.prepare("UPDATE provider_accounts SET label = 'Stale' WHERE provider = 'remote'");`));
  }
  const metadata = async () => (await fetch(issuer + '/.well-known/oauth-authorization-server')).json();
  const basicRegistration = () => fetch(issuer + '/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      redirect_uris: ['https://app.example.invalid/callback'],
      token_endpoint_auth_method: 'client_secret_basic'
    })
  });
  const updatedOAuth = oauthSource.replace('token_endpoint_auth_methods_supported: clientAuthMethods',
    "token_endpoint_auth_methods_supported: ['none'], fixture_oauth: 'updated'")
    .replace('!clientAuthMethods.includes(authMethod)', "authMethod !== 'none'");
  const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));

  let bump = 0;
  const update = (extra, version) => {
    fs.writeFileSync(fixtureFile, fixtureTools(extra));
    fs.writeFileSync(pkgFile, JSON.stringify({ ...pkg, version }));
    const future = new Date(Date.now() + 60_000 * ++bump);
    fs.utimesSync(fixtureFile, future, future);
  };

  const captureLogs = [];
  const origStderr = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, ...rest) => {
    captureLogs.push(String(chunk));
    return origStderr(chunk, ...rest);
  };
  const stderrText = () => captureLogs.join('');

  const captureStatus = async () => {
    const lines = [];
    const origLog = console.log;
    console.log = (...args) => lines.push(args.join(' '));
    try { await cli.runRemote(['status']); }
    finally { console.log = origLog; }
    return JSON.parse(lines.at(-1));
  };

  const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const waitGone = async (pid, timeout = 4000) => {
    const deadline = performance.now() + timeout;
    while (alive(pid) && performance.now() < deadline) await delay(20);
    assert.equal(alive(pid), false, `old worker ${pid} did not exit`);
  };

  // Setup local hub and Tailscale Funnel private config.
  const hubDb = openHub();
  addProject(hubDb, 'Silver Pine', 'Fictional project instructions.', undefined, undefined, 'silver-pine');
  hubDb.close();
  await cli.runRemote(['init']);
  // Write setup directly via state storage to avoid TTY prompts, then verify with start --private.
  const { storage } = require(path.join(install, 'lib', 'remote', 'state'));
  const store = storage();
  const smoke = mode === 'runs' || mode === 'synthetic';
  if (!smoke) {
    const hubDir = store.realLocation();
    store.saveSetup({
      provider: 'tailscale', hostname: tailscaleHost, port: 8787,
      hub: hubDir, hubIdentity: store.realIdentity(hubDir), project: 'silver-pine', checkpointWrite: false, verified: true
    });
  }

  const issuer = mode === 'synthetic' ? 'http://127.0.0.1:8787' :
    'https://' + (mode === 'runs' ? quickHost : tailscaleHost);
  const startPromise = cli.runRemote(smoke ? ['start', '--' + mode, '--port', '8787'] : ['start', '--private']);
  startPromise.catch(() => {});

  const waitReady = async () => {
    for (let i = 0; i < 200; i++) {
      try {
        const res = await fetch(issuer + '/.well-known/oauth-authorization-server');
        if (res.status === 200) return;
      } catch { /* starting */ }
      await delay(20);
    }
    throw new Error('Remote bridge did not become ready. stderr: ' + stderrText());
  };

  const openSse = token => new Promise((resolve, reject) => {
    const server = servers.get(8787);
    if (!server) return reject(new Error('No server'));
    const req = Readable.from([]);
    Object.assign(req, {
      url: '/mcp', method: 'GET', complete: true,
      headers: { host: tailscaleHost, accept: 'text/event-stream', authorization: 'Bearer ' + token }
    });
    const res = new EventEmitter();
    const events = [];
    let status = 0;
    let headers = {};
    let buffer = '';
    let resolved = false;
    res.writeHead = (code, values = {}) => {
      status = code;
      headers = values;
      if (!resolved) {
        resolved = true;
        resolve({
          status, headers, events,
          isClosed: () => Boolean(res.writableEnded || res.destroyed),
          close: () => { res.destroyed = true; res.emit('close'); }
        });
      }
    };
    res.write = chunk => {
      buffer += String(chunk);
      let idx;
      while ((idx = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const dataLine = frame.split('\n').find(line => line.startsWith('data: '));
        if (dataLine) events.push(JSON.parse(dataLine.slice(6)));
      }
      return true;
    };
    res.end = body => {
      if (body) res.write(body);
      res.writableEnded = true;
      if (!resolved) { resolved = true; resolve({ status, headers, events, isClosed: () => true, close: () => {} }); }
      res.emit('close');
    };
    res.destroy = () => { res.destroyed = true; res.emit('close'); };
    server.emit('request', req, res);
  });

  const tokenRequest = form => fetch(issuer + '/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form)
  });
  const refresh = (client, token = client.refresh_token) => tokenRequest({
    grant_type: 'refresh_token', client_id: client.client_id, refresh_token: token
  });
  const authorize = async (name, leavePending = false) => {
    const redirect = 'https://app.example.invalid/callback';
    const verifier = 'v'.repeat(48);
    const reg = await fetch(issuer + '/register', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: name, redirect_uris: [redirect] })
    });
    assert.equal(reg.status, 201);
    const { client_id } = await reg.json();
    const authPage = await (await fetch(issuer + '/authorize?' + new URLSearchParams({
      client_id, redirect_uri: redirect, response_type: 'code', code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url')
    }))).text();
    const request_id = authPage.match(/name="request_id" value="([^"]+)"/)[1];
    const csrf = authPage.match(/name="csrf" value="([^"]+)"/)[1];
    await cli.runRemote(['approve', request_id]);
    const complete = async () => {
      const consent = await fetch(issuer + '/authorize', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ request_id, csrf })
      });
      assert.equal(consent.status, 200);
      const code = handoffUrl(await consent.text()).searchParams.get('code');
      return () => tokenRequest({
        grant_type: 'authorization_code', client_id, redirect_uri: redirect, code, code_verifier: verifier
      });
    };
    return { client_id, redeem: leavePending ? null : await complete(), complete };
  };
  const signIn = async name => {
    const { client_id, redeem } = await authorize(name);
    const tok = await redeem();
    assert.equal(tok.status, 200);
    return { client_id, ...(await tok.json()) };
  };

  let seq = 0;
  const rpcRaw = async (token, method, params = {}, accept = 'application/json') => {
    const res = await fetch(issuer + '/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: accept, Authorization: 'Bearer ' + token },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params })
    });
    const contentType = res.headers.get('content-type') || '';
    const text = await res.text();
    if (contentType.includes('text/event-stream')) {
      const messages = text.split('\n\n').filter(Boolean)
        .map(frame => frame.split('\n').find(line => line.startsWith('data: ')))
        .filter(Boolean).map(line => JSON.parse(line.slice(6)));
      return { status: res.status, contentType, messages, body: messages.at(-1) };
    }
    return { status: res.status, contentType, messages: null, body: text ? JSON.parse(text) : null };
  };

  const callTool = async (token, name, accept = 'application/json', args = {}) => {
    const res = await rpcRaw(token, 'tools/call', { name, arguments: args }, accept);
    assert.equal(res.status, 200, JSON.stringify(res));
    return { ...res, data: JSON.parse(res.body.result.content[0].text) };
  };

  const listTools = async (token, accept = 'application/json') => {
    const res = await rpcRaw(token, 'tools/list', {}, accept);
    assert.equal(res.status, 200, JSON.stringify(res));
    return { ...res, names: res.body.result.tools.map(t => t.name) };
  };

  try {
    await waitReady();
    // Wait until Private MCP is verified too.
    for (let i = 0; i < 100; i++) {
      const probe = await fetch(issuer + '/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      if (probe.status !== 503) break;
      await delay(20);
    }

    const alpha = await signIn('Alpha Phone');
    if (mode === 'no-reload') {
      fs.writeFileSync(oauthFile, updatedOAuth);
      update({ marker: 'on disk' }, '9.9.1');
      const response = await rpcRaw(alpha.access_token, 'initialize', {
        protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Fixture', version: '1' }
      });
      assert.equal(response.body.result.serverInfo.version, pkg.version);
      assert.equal((await callTool(alpha.access_token, 'spar_fixture_pid')).data.pid, process.pid);
      assert.equal((await metadata()).fixture_oauth, undefined);
      assert.equal((await basicRegistration()).status, 201);
      return;
    }
    if (schemaUpgrade) {
      const before = (await callTool(alpha.access_token, 'spar_fixture_pid')).data;
      assert.notEqual(before.pid, process.pid);
      assert.equal(before.version, pkg.version);
      const migration = openHub();
      const nextVersion = migration.prepare('SELECT max(version) + 1 AS version FROM migrations').get().version;
      migration.prepare("INSERT INTO migrations VALUES (?, 'fixture')").run(nextVersion);
      migration.close();
      const retry = await rpcRaw(alpha.access_token, 'tools/list');
      assert.equal(retry.body.error?.message, 'spar was updated. This connector is restarting; try again in a moment.');
      const file = path.join(install, 'lib', 'hub', 'store.js');
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/schemaVersion = \d+/, 'schemaVersion = ' + nextVersion));
      await waitGone(before.pid, 8000);
      const after = (await callTool(alpha.access_token, 'spar_fixture_pid')).data;
      assert.notEqual(after.pid, before.pid);
      assert.ok(global.__oldWrite);
      assert.throws(() => global.__oldWrite.run(), /spar was updated|closed|finalized/i);
      assert.equal(counters.listens, 1);
      assert.equal(counters.funnelStops, 0);
      assert.equal((await basicRegistration()).status, 201);
      return;
    }
    if (smoke) {
      const reply = await callTool(alpha.access_token, 'spar_fixture_pid');
      assert.notEqual(reply.data.pid, process.pid);
      assert.equal(reply.data.version, pkg.version);
      return;
    }

    if (mode === 'stamp-error') {
      const initial = (await callTool(alpha.access_token, 'spar_fixture_pid')).data;
      fs.writeFileSync(gate + '.stamp-error', '');
      assert.equal((await callTool(alpha.access_token, 'spar_fixture_pid')).data.pid, initial.pid);
      assert.match(stderrText(), /remote worker update check failed \(EIO\)/);
      fs.writeFileSync(gate + '.crash-on-probe', '');
      update({ marker: 'failed recovery', broken: true }, '9.9.1');
      await waitGone(initial.pid);
      for (let i = 0; i < 100 && !stderrText().includes('remote worker recovery failed'); i++) await delay(20);
      assert.match(stderrText(), /remote worker recovery failed \(EIO\)/);
      update({ marker: 'revived' }, '9.9.2');
      for (let i = 0; i < 200; i++) {
        if (stderrText().includes('the updated server started (version 9.9.2)')) break;
        await delay(20);
      }
      assert.match(stderrText(), /the updated server started \(version 9\.9\.2\)/);
      assert.equal((await callTool(alpha.access_token, 'spar_fixture_pid')).data.marker, 'revived');
      return;
    }

    if (mode === 'probe-crash') {
      const initial = (await callTool(alpha.access_token, 'spar_fixture_pid')).data;
      fs.writeFileSync(gate + '.crash-on-probe', '');
      update({ marker: 'recovered' }, '9.9.1');
      await waitGone(initial.pid);
      for (let i = 0; i < 100 && !stderrText().includes('starting it again'); i++) await delay(20);
      const recovered = (await callTool(alpha.access_token, 'spar_fixture_pid')).data;
      assert.equal(stderrText().match(/starting it again/g)?.length, 1, stderrText());
      assert.ok(!stderrText().includes('could not restart'), stderrText());
      assert.notEqual(recovered.pid, initial.pid);
      assert.equal(recovered.marker, 'recovered');
      return;
    }
    const bravo = await signIn('Bravo Web');
    const charlie = await signIn('Charlie Script');

    const hello = await rpcRaw(alpha.access_token, 'initialize', {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Alpha Phone', version: '1' }
    });
    assert.equal(hello.status, 200);
    assert.equal(hello.body.result.serverInfo.version, pkg.version);
    assert.equal(hello.body.result.capabilities.tools.listChanged, true);

    const initialStatus = await captureStatus();
    assert.equal(initialStatus.running, true);
    assert.equal(initialStatus.version, pkg.version);
    assert.equal(initialStatus.update_waiting, false);

    assert.equal((await callTool(alpha.access_token, 'spar_fixture_env')).data.worker, null);
    const { data: first } = await callTool(alpha.access_token, 'spar_fixture_pid');
    assert.equal((await listTools(bravo.access_token, 'application/json, text/event-stream')).names.includes('spar_fixture_new'), false);
    assert.equal((await listTools(charlie.access_token, 'application/json')).names.includes('spar_fixture_new'), false);

    const sse = await openSse(alpha.access_token);
    assert.equal(sse.status, 200);
    assert.equal(sse.events.length, 0);

    const auditFile = path.join(os.homedir(), '.spar', 'remote', 'audit.jsonl');
    const unavailableAudit = () => (fs.existsSync(auditFile) ? fs.readFileSync(auditFile, 'utf8') : '')
      .split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(entry => entry.event === 'unavailable');
    const siteCodes = new Set(['bridge_inactive', 'bridge_stream_error', 'bridge_exception', 'bridge_not_ready', 'bridge_limit',
      'bridge_stream_limit', 'front_no_worker', 'front_aborted', 'front_send_failed', 'front_worker_closed',
      'worker_refused_retiring', 'worker_refused_stopping', 'worker_refused_not_ready', 'worker_inactive',
      'worker_exception', 'worker_no_reply', 'worker_unreported']);
    const statusAfter = async count => {
      let current;
      for (let i = 0; i < 100; i++) {
        current = await captureStatus();
        if (current.unavailable_count === count) break;
        await delay(50);
      }
      return current;
    };

    if (mode === 'sites') {
      // Each worker side 503 reaches the audit with its own site code. The worker hooks are gate files.
      const raw503 = async () => {
        const res = await fetch(issuer + '/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: 'Bearer ' + alpha.access_token },
          body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method: 'tools/call', params: { name: 'spar_fixture_pid', arguments: {} } })
        });
        return { status: res.status, text: await res.text() };
      };
      // The bridge may have answered 503 while it was still verifying. Those are counted too.
      const prior = unavailableAudit().length;
      assert.ok(prior < 40, 'too many 503 answers during start up: ' + prior);
      const force = async (flag, site, errorClass) => {
        const before = unavailableAudit().length;
        fs.writeFileSync(gate + '.' + flag, '');
        const res = await raw503();
        fs.rmSync(gate + '.' + flag, { force: true });
        assert.deepEqual(res, { status: 503, text: 'Remote service unavailable.' }, flag);
        const entries = unavailableAudit();
        assert.equal(entries.length, before + 1, flag);
        const entry = entries.at(-1);
        assert.deepEqual(Object.keys(entry), ['time', 'client_id', 'event', 'site', 'generation', 'switched_ms_ago', 'method',
          ...(errorClass ? ['error_class'] : [])]);
        assert.deepEqual([entry.client_id, entry.site, entry.generation, entry.switched_ms_ago, entry.method, entry.error_class],
          [alpha.client_id, site, 1, null, 'tools/call', errorClass]);
      };
      await force('inactive', 'worker_inactive');
      await force('exception', 'worker_exception', 'TypeError');
      await force('silent', 'worker_no_reply');
      // A worker that is already retiring and still owns a held call refuses a request that arrives late.
      await callTool(alpha.access_token, 'spar_fixture_hold');
      await force('retire-first', 'worker_refused_retiring');
      const counted = await statusAfter(prior + 4);
      assert.equal(counted.unavailable_count, prior + 4);
      assert.equal(counted.unavailable_last_site, 'worker_refused_retiring');
      assert.doesNotMatch(JSON.stringify({ ...counted, clients: [] }), /spar_client_/);
      const audit = fs.readFileSync(auditFile, 'utf8');
      for (const secret of [alpha.access_token, gate, install, 'fixture secret']) assert.equal(audit.includes(secret), false, secret);
      // Once the held call ends the retiring worker exits and the front starts a new one.
      fs.writeFileSync(gate + '.release', '');
      await waitGone(first.pid, 12_000);
      for (let i = 0; i < 100 && !stderrText().includes('starting it again'); i++) await delay(20);
      assert.equal((await callTool(alpha.access_token, 'spar_fixture_pid')).data.pid !== first.pid, true);
      return;
    }

    if (mode === 'soak') {
      // About 20 seconds of claude.ai style traffic while the install is updated five times.
      const seed = Number(process.env.TEST_SOAK_SEED) || Math.floor(Math.random() * 2 ** 31);
      let state = seed;
      const random = () => {
        state = (state + 0x6D2B79F5) | 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
      const between = (low, high) => low + Math.floor(random() * (high - low));
      const delta = await signIn('Delta Soak');
      const echo = await signIn('Echo Soak');
      const people = [['alpha', alpha], ['bravo', bravo], ['charlie', charlie], ['delta', delta]];
      const bravoStream = await openSse(bravo.access_token);
      assert.equal(bravoStream.status, 200);
      // The bridge may have answered 503 while it was still verifying. Those are counted too.
      const baseline = unavailableAudit().length;
      assert.ok(baseline < 40, 'too many 503 answers during start up: ' + baseline);
      const started = performance.now();
      const since = () => Math.round(performance.now() - started);
      const both = 'application/json, text/event-stream';
      const observed = [];
      const problems = [];
      let requests = 0;
      const post = async (who, token, method, params, { accept = both, expect = 200 } = {}) => {
        requests++;
        const body = method.startsWith('notifications/') ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', id: ++seq, method, params };
        const at = since();
        const res = await fetch(issuer + '/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: accept, Authorization: 'Bearer ' + token },
          body: JSON.stringify(body)
        });
        const text = await res.text();
        const entry = { who, method, status: res.status, at, ms: since() - at };
        let last = null;
        if (res.status === 200 && text) {
          const type = res.headers.get('content-type') || '';
          last = type.includes('text/event-stream')
            ? text.split('\n\n').filter(Boolean).map(frame => frame.split('\n').find(line => line.startsWith('data: '))).filter(Boolean)
              .map(line => JSON.parse(line.slice(6))).at(-1)
            : JSON.parse(text);
        }
        if (res.status === 200 && last?.error?.message === 'Remote service unavailable.') {
          observed.push({ ...entry, inStream: true });
        } else if (res.status === 503) {
          assert.equal(text, 'Remote service unavailable.');
          observed.push(entry);
        } else if (res.status !== expect || last?.error || last?.result?.isError) {
          problems.push({ ...entry, text: text.slice(0, 200) });
        }
        return last;
      };
      let installing = true;
      const person = async ([who, client]) => {
        while (since() < 20_000 || installing) {
          if (since() >= 20_000) {
            await post(who, client.access_token, 'tools/call', { name: 'spar_fixture_pid', arguments: {} });
            await delay(4000);
            continue;
          }
          await post(who, client.access_token, 'initialize', {
            protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Soak ' + who, version: '1' }
          });
          await post(who, client.access_token, 'notifications/initialized', undefined, { expect: 202 });
          await Promise.all([
            post(who, client.access_token, 'tools/list', {}),
            post(who, client.access_token, 'tools/call', { name: 'spar_fixture_pid', arguments: {} }),
            post(who, client.access_token, 'tools/call', { name: 'spar_fixture_sleep', arguments: { ms: between(100, 600) } })
          ]);
          // Each client stays under the 60 requests a minute limit.
          await delay(between(2200, 3200));
        }
      };
      const longCalls = async () => {
        while (since() < 20_000 || installing) {
          await post('echo', echo.access_token, 'tools/call', { name: 'spar_fixture_sleep', arguments: { ms: 2500 } });
          if (since() >= 20_000) await delay(4000);
        }
      };
      const tookOver = async index => {
        const version = '9.9.' + (20 + index);
        const marker = 'switched to updated server (version ' + version + ')';
        const deadline = since() + 45_000;
        while (!stderrText().includes(marker)) {
          if (since() >= deadline) assert.fail(`update ${index} (${version}) did not take over: ` + stderrText());
          await delay(50);
        }
      };
      const installs = [];
      const installer = async () => {
        try {
          const times = [between(2000, 5000), between(5500, 6800), between(7200, 8200), between(12_000, 15_000), between(16_000, 19_000)];
          const wait = async at => { while (since() < at) await delay(10); };
          for (const [index, at] of times.entries()) {
            if (index >= 3) await tookOver(index - 1);
            if (index === 2) {
              // A held call is in progress, so this update waits for it.
              fs.rmSync(gate + '.release', { force: true });
              await post('alpha', alpha.access_token, 'tools/call', { name: 'spar_fixture_hold', arguments: {} });
              setTimeout(() => fs.writeFileSync(gate + '.release', ''), 3500).unref();
            }
            await wait(at);
            update({ marker: 'soak-' + index, newTool: index % 2 === 0 }, '9.9.' + (20 + index));
            installs.push(since());
          }
          await tookOver(4);
        } finally {
          installing = false;
        }
      };
      await Promise.all([...people.map(person), longCalls(), installer()]);
      await delay(300);

      const entries = unavailableAudit().slice(baseline);
      const sites = {};
      for (const entry of entries) sites[entry.site] = (sites[entry.site] ?? 0) + 1;
      const switches = stderrText().match(/switched to updated server/g)?.length ?? 0;
      const waited = /waited the maximum time for active runs/.test(stderrText());
      const bySite = Object.entries(sites).map(([site, count]) => site + '=' + count).join(', ') || 'none';
      console.log(`soak: seed=${seed} requests=${requests} installs=${installs.length} switches=${switches} waited_on_active_call=${waited} ` +
        `answered_503=${observed.length} (in_stream=${observed.filter(item => item.inStream).length}) sites: ${bySite}${soakDetails(entries, observed.length)}`);
      for (const item of observed) console.log(`soak: 503 at ${item.at}ms ${item.who} ${item.method} after ${item.ms}ms`);
      assert.deepEqual(problems, [], 'unexpected non-200 answers or errors');
      assert.equal(installs.length, 5);
      assert.ok(switches >= 3, `only ${switches} of 5 updates switched workers: ` + stderrText());
      // The logging works: every 503 seen has an audit entry with a fixed site code, up to 60 a minute.
      assert.ok(entries.length >= Math.min(observed.length, 60 - baseline) && entries.length <= observed.length,
        JSON.stringify({ observed, entries }));
      for (const entry of entries) {
        assert.ok(siteCodes.has(entry.site), 'unknown site code ' + entry.site);
        assertSoakClient(entry);
      }
      if (observed.length) {
        const counted = await statusAfter(baseline + observed.length);
        assert.equal(counted.unavailable_count, baseline + observed.length);
        assert.ok(siteCodes.has(counted.unavailable_last_site));
      }
      return;
    }

    if (mode === 'idle' || mode === 'wedged') {
      await callTool(alpha.access_token, 'spar_fixture_leak');
      if (mode === 'wedged') fs.writeFileSync(gate + '.wedged', '');
      update({ marker: 'after-idle' }, '9.9.5');
      let switched = first;
      if (mode === 'wedged') {
        let currentStatus = await captureStatus();
        for (let i = 0; i < 120 && currentStatus.version !== '9.9.5'; i++) {
          await delay(50);
          currentStatus = await captureStatus();
        }
        assert.equal(currentStatus.version, '9.9.5');
        switched = (await callTool(alpha.access_token, 'spar_fixture_pid')).data;
      } else {
        for (let i = 0; i < 60 && switched.pid === first.pid; i++) {
          await delay(50);
          switched = (await callTool(alpha.access_token, 'spar_fixture_pid')).data;
        }
      }
      assert.notEqual(switched.pid, first.pid);
      await waitGone(first.pid, 12_000);
      if (mode === 'wedged') {
        await retirement.firstWorkerClosed;
        await new Promise(resolve => setImmediate(resolve));
      }
      assert.match(stderrText(), /stopping a retired remote worker that did not exit/);
      if (mode === 'wedged' && process.env.TEST_LEGACY_WORKER !== '1') {
        assert.doesNotMatch(stderrText(), /IPC disconnected while retiring a remote worker/);
      }
      return;
    }

    if (mode === 'legacy-hang') {
      const hungReq = fetch(issuer + '/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: 'Bearer ' + alpha.access_token
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method: 'tools/call', params: { name: 'spar_fixture_hang', arguments: {} } })
      });
      for (let i = 0; i < 100 && !fs.existsSync(gate + '.hung'); i++) await delay(20);
      assert.equal(fs.existsSync(gate + '.hung'), true, 'hang fixture did not start');
      update({ marker: 'after-hang' }, '9.9.5');
      let currentStatus = await captureStatus();
      for (let i = 0; i < 120 && currentStatus.version !== '9.9.5'; i++) {
        await delay(50);
        currentStatus = await captureStatus();
      }
      assert.equal(currentStatus.version, '9.9.5');
      const switched = (await callTool(alpha.access_token, 'spar_fixture_pid')).data;
      assert.notEqual(switched.pid, first.pid);
      await waitGone(first.pid, 12_000);
      assert.equal(retirement.survivedFirstCheck, true, 'legacy worker must survive the first retirement check');
      assert.equal(retirement.stoppedAt, Number(process.env.SPAR_REMOTE_RETIRE_MS) * 2,
        'retirement must wait for the legacy maximum');
      assert.match(stderrText(), /stopping a retired legacy remote worker after the maximum wait/);
      const hungReply = await hungReq;
      assert.equal(hungReply.status, 503);
      return;
    }

    if (mode === 'maxwait') {
      const db = openHub();
      const { runScope } = require(path.join(install, 'lib', 'hub', 'runs'));
      db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(alpha.client_id, 'silver-pine', runScope);
      db.close();
      const tool = async (name, args) => (await callTool(alpha.access_token, name, 'application/json', args)).data;
      const legacy = process.env.TEST_LEGACY_WORKER === '1';
      const missedBeforeCount = process.env.TEST_MISS_FIRST_COUNT === '1';
      const sendError = process.env.TEST_RETIRE_SEND_ERROR === '1';
      if (!sendError) await tool('spar_fixture_leak');
      const held = await tool('spar_fixture_run');
      const cancelled = await tool('spar_fixture_run');
      assert.equal(held.pid, first.pid);
      assert.equal(cancelled.pid, first.pid);
      if (missedBeforeCount) fs.writeFileSync(gate + '.wedged', '');
      update({ newTool: true, marker: 'forced-switch' }, '9.9.5');
      if (!missedBeforeCount) {
        // First check sees the update, second settles it; active work keeps it waiting.
        assert.equal((await callTool(alpha.access_token, 'spar_fixture_pid')).data.pid, first.pid);
        assert.equal((await callTool(alpha.access_token, 'spar_fixture_pid')).data.pid, first.pid);
        const waitingStatus = await captureStatus();
        assert.equal(waitingStatus.version, pkg.version);
        assert.equal(waitingStatus.update_waiting, true);
      }
      let switched = first;
      for (let i = 0; i < 60 && switched.pid === first.pid; i++) {
        await delay(50);
        switched = (await callTool(alpha.access_token, 'spar_fixture_pid')).data;
      }
      assert.notEqual(switched.pid, first.pid);
      assert.equal(switched.version, '9.9.5');
      assert.equal(switched.marker, 'forced-switch');
      assert.match(stderrText(), /waited the maximum time for active runs/);
      const afterStatus = await captureStatus();
      assert.equal(afterStatus.version, '9.9.5');
      assert.equal(afterStatus.update_waiting, false);
      assert.equal(counters.listens, 1);
      assert.equal(counters.funnels, 1);
      // The old worker must still own the run past its former retirement deadline.
      await delay(2 * Number(process.env.SPAR_REMOTE_RETIRE_MS) + 250);
      assert.doesNotMatch(stderrText(), /stopping a retired/);
      if (legacy) {
        fs.writeFileSync(gate + '.wedged', '');
        // Let two retirement probes time out while the background runs are still active.
        await delay(5_000);
        assert.doesNotMatch(stderrText(), /stopping a retired/);
        assert.equal(alive(first.pid), true);
      }
      if (sendError) {
        assert.match(stderrText(), /could not send remote worker retire message \(EPIPE\)/);
        assert.match(stderrText(), /IPC disconnected while retiring a remote worker/);
      }
      const heldArgs = { run_id: held.run_id };
      const cancelledArgs = { run_id: cancelled.run_id };
      assert.equal((await tool('spar_get_run', heldArgs)).status, 'running');
      assert.equal((await tool('spar_get_run_events', { ...heldArgs, sequence: 1 })).items[0].reply, 'Opening reply');
      assert.equal((await tool('spar_cancel_run', cancelledArgs)).cancellation_requested, true);
      let status;
      for (let i = 0; i < 100; i++) {
        status = (await tool('spar_get_run', cancelledArgs)).status;
        if (status !== 'running') break;
        await delay(20);
      }
      assert.equal(status, 'cancelled');
      fs.writeFileSync(gate + '.release', '');
      await waitGone(first.pid, 12_000);
      if (!sendError) {
        assert.match(stderrText(), /stopping a retired remote worker that did not exit/);
        if (legacy) {
          assert.match(stderrText(), /IPC disconnected while retiring a remote worker\.[\s\S]*stopping a retired remote worker/);
          assert.doesNotMatch(stderrText(), /could not send remote worker retire message/);
        } else {
          assert.doesNotMatch(stderrText(), /IPC disconnected while retiring a remote worker/);
        }
      }
      const result = await tool('spar_get_run_result', heldArgs);
      assert.equal(result.status, 'completed');
      assert.equal(result.reply, 'Held run finished successfully');
      await cli.runRemote(['stop']);
      await startPromise;
      return;
    }

    // 1. Code change swaps the worker, keeps listener/Funnel and OAuth sessions, delivers list_changed.
    assert.ok((await metadata()).token_endpoint_auth_methods_supported.includes('client_secret_basic'));
    assert.equal((await basicRegistration()).status, 201);
    const pending = await authorize('Pending approval', true);
    const issued = await authorize('Unused authorization code');
    const used = await authorize('Used authorization code');
    const usedResponse = await used.redeem();
    assert.equal(usedResponse.status, 200);
    const usedTokens = { client_id: used.client_id, ...await usedResponse.json() };
    const spent = await signIn('Rotated sign-in');
    const rotated = await refresh(spent);
    assert.equal(rotated.status, 200);
    const rotatedTokens = await rotated.json();
    const kept = await signIn('Kept sign-in');
    clockOffset += 16_000;
    fs.writeFileSync(oauthFile, updatedOAuth);
    fs.writeFileSync(stateFile, stateSource);
    update({ newTool: true, marker: 'v2' }, '9.9.1');
    // First check notes the new stamp; second check settles and swaps.
    const checkOne = await callTool(alpha.access_token, 'spar_fixture_pid');
    assert.equal(checkOne.data.pid, first.pid);
    const checkTwo = await callTool(alpha.access_token, 'spar_fixture_pid');
    assert.notEqual(checkTwo.data.pid, first.pid);
    assert.equal(checkTwo.data.version, '9.9.1');
    assert.equal(checkTwo.data.marker, 'v2');
    assert.equal((await metadata()).fixture_oauth, 'updated');
    assert.equal((await basicRegistration()).status, 400);
    const pendingCode = await pending.complete();
    assert.equal((await pendingCode()).status, 200);
    assert.equal((await issued.redeem()).status, 200);
    assert.equal((await issued.redeem()).status, 400);
    assert.equal((await used.redeem()).status, 400);
    assert.equal((await refresh(usedTokens)).status, 400);
    assert.equal((await refresh(spent)).status, 400);
    assert.equal((await refresh(spent, rotatedTokens.refresh_token)).status, 400);
    assert.equal((await rpcRaw(rotatedTokens.access_token, 'ping')).status, 401);
    // A sign-in made before the swap refreshes after it and its new token reaches the tools.
    const keptRefresh = await refresh(kept);
    assert.equal(keptRefresh.status, 200);
    const keptTokens = await keptRefresh.json();
    assert.equal((await callTool(keptTokens.access_token, 'spar_fixture_pid')).data.pid, checkTwo.data.pid);
    const secondPid = checkTwo.data.pid;
    await waitGone(first.pid);

    // Listener and Tailscale Funnel were never dropped or restarted.
    assert.equal(counters.listens, 1);
    assert.equal(counters.funnels, 1);
    assert.equal(counters.funnelStops, 0);

    // Client 1's open GET /mcp SSE stream received notifications/tools/list_changed.
    assert.equal(sse.events.length, 1);
    assert.equal(sse.events[0].method, 'notifications/tools/list_changed');

    // Client 2 (no GET stream) gets notifications/tools/list_changed on its next SSE-capable POST.
    const bravoList = await listTools(bravo.access_token, 'application/json, text/event-stream');
    assert.match(bravoList.contentType, /text\/event-stream/);
    assert.equal(bravoList.messages.length, 2);
    assert.equal(bravoList.messages[0].method, 'notifications/tools/list_changed');
    assert.ok(bravoList.names.includes('spar_fixture_new'));
    // Subsequent POST from Client 2 returns plain JSON without repeating list_changed.
    const bravoAgain = await listTools(bravo.access_token, 'application/json, text/event-stream');
    assert.match(bravoAgain.contentType, /application\/json/);

    // Client 3 (Accept: application/json only) still receives plain JSON with new tools.
    const charlieList = await listTools(charlie.access_token, 'application/json');
    assert.match(charlieList.contentType, /application\/json/);
    assert.ok(charlieList.names.includes('spar_fixture_new'));

    // Refresh token also survived the swap intact.
    const refreshed = await fetch(issuer + '/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token', client_id: bravo.client_id, refresh_token: bravo.refresh_token
      })
    });
    assert.equal(refreshed.status, 200);
    const bravoNext = await refreshed.json();
    assert.equal((await callTool(bravoNext.access_token, 'spar_fixture_pid')).data.pid, secondPid);

    const statusV2 = await captureStatus();
    assert.equal(statusV2.version, '9.9.1');
    assert.equal(statusV2.update_waiting, false);

    // 2. Active run delays the swap, status shows update_waiting: true, then swap completes when run ends.
    assert.equal((await callTool(alpha.access_token, 'spar_fixture_hold')).data.pid, secondPid);
    update({ newTool: true, marker: 'after-run' }, '9.9.2');
    for (let i = 0; i < 4; i++) {
      assert.equal((await callTool(alpha.access_token, 'spar_fixture_pid')).data.pid, secondPid);
      await delay(30);
    }
    const waiting = await captureStatus();
    assert.equal(waiting.version, '9.9.1');
    assert.equal(waiting.update_waiting, true);
    assert.equal(sse.events.length, 1);

    fs.writeFileSync(gate + '.release', '');
    let afterRun = { pid: secondPid };
    for (let i = 0; i < 80 && afterRun.pid === secondPid; i++) {
      await delay(50);
      afterRun = (await callTool(alpha.access_token, 'spar_fixture_pid')).data;
    }
    assert.notEqual(afterRun.pid, secondPid);
    assert.equal(afterRun.version, '9.9.2');
    assert.equal(afterRun.marker, 'after-run');
    const thirdPid = afterRun.pid;
    await waitGone(secondPid);
    assert.equal(sse.events.length, 2);
    assert.equal(sse.events[1].method, 'notifications/tools/list_changed');
    const statusV3 = await captureStatus();
    assert.equal(statusV3.version, '9.9.2');
    assert.equal(statusV3.update_waiting, false);

    // 3. Both candidate failure paths keep serving the same sign-in and tool versions.
    const brokenOAuth = updatedOAuth.replace(
      'const session = previousSession ?? createSession();', "throw new Error('broken OAuth fixture');");
    const failures = [
      { brokenTools: true, oauth: oauthSource, log: /Error: broken remote fixture/g, version: '9.9.3' },
      { brokenTools: false, oauth: brokenOAuth, log: /Could not load the remote sign-in handler/g, version: '9.9.4' }
    ];
    for (const [index, failure] of failures.entries()) {
      fs.writeFileSync(oauthFile, failure.oauth);
      fs.writeFileSync(late, lateFile('second'));
      update({ newTool: true, broken: failure.brokenTools }, failure.version);
      for (let i = 0; i < 4; i++) {
        assert.equal((await callTool(alpha.access_token, 'spar_fixture_pid')).data.pid, thirdPid);
        await delay(30);
      }
      // Loaded and started for the first time after the install: still the files the worker began with.
      assert.deepEqual((await callTool(alpha.access_token, 'spar_fixture_late')).data, { loaded: 'first', child: 'first' });
      assert.equal(sse.events.length, 2);
      assert.equal(stderrText().match(/updated server did not start, so the running one stays in use/g)?.length, index + 1);
      assert.equal(stderrText().match(failure.log)?.length, 1);
      assert.equal((await metadata()).fixture_oauth, 'updated');
      assert.equal((await basicRegistration()).status, 400);
      const statusBroken = await captureStatus();
      assert.equal(statusBroken.version, '9.9.2');
      assert.equal(statusBroken.update_waiting, false);
      assert.equal(store.state().failed_stamp.split(':')[0], failure.version);
    }

    // Fixing the broken code lets the next update load and swap cleanly.
    fs.writeFileSync(oauthFile, oauthSource);
    fs.writeFileSync(late, lateFile('first'));
    update({ newTool: true, marker: 'fixed' }, '9.9.5');
    let fixed = { pid: thirdPid };
    for (let i = 0; i < 80 && fixed.pid === thirdPid; i++) {
      await delay(50);
      fixed = (await callTool(alpha.access_token, 'spar_fixture_pid')).data;
    }
    assert.notEqual(fixed.pid, thirdPid);
    assert.equal(fixed.version, '9.9.5');
    assert.equal(fixed.marker, 'fixed');
    await waitGone(thirdPid);
    assert.equal(sse.events.length, 3);
    assert.equal(counters.listens, 1);
    assert.equal(counters.funnels, 1);
    const statusFixed = await captureStatus();
    assert.equal(statusFixed.version, '9.9.5');
    assert.equal(statusFixed.update_waiting, false);

    const redirects = Array.from({ length: 10 }, (_, i) => `https://app.example.invalid/callback/${i}`);
    const registration = await fetch(issuer + '/register', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ redirect_uris: redirects })
    });
    assert.equal(registration.status, 201);
    const { client_id } = await registration.json();
    const lastRedirect = await fetch(issuer + '/authorize?' + new URLSearchParams({
      client_id, redirect_uri: redirects.at(-1), response_type: 'code', code_challenge_method: 'S256',
      code_challenge: 'A'.repeat(43)
    }));
    assert.equal(lastRedirect.status, 200, 'the running front reads registrations above its original five-URI limit');

    await cli.runRemote(['stop']);
    await startPromise;
    await waitGone(fixed.pid);
    assert.equal(sse.isClosed(), true);
    assert.equal(counters.funnelStops, 1);
  } finally {
    fs.writeFileSync(gate + '.release', '');
    try { await cli.runRemote(['stop']); } catch { /* already stopped */ }
    await startPromise;
  }
}

// Drives the real front with fake workers to replay the Windows ordering where the IPC
// disconnect event reaches the parent before the retire acknowledgement is handled.
async function retireWithFakeWorkers(ackFirst) {
  const childProcess = require('node:child_process');
  const frontPath = require.resolve('../lib/remote/front');
  const realSpawn = childProcess.spawn;
  const children = [];
  const logs = [];
  let retireDone = Promise.resolve();
  const fakeSpawn = () => {
    const child = new EventEmitter();
    children.push(child);
    child.pid = 4000 + children.length;
    child.connected = true;
    child.stderr = { setEncoding() { return this; }, on() {} };
    child.kill = () => {};
    const close = () => { child.connected = false; child.emit('close', 0); };
    child.send = (message, callback) => {
      queueMicrotask(() => callback?.());
      if (message.type === 'init') {
        queueMicrotask(() => child.emit('message', { type: 'ready', version: '1.0.0', pid: child.pid, tracksWork: true }));
      } else if (message.type === 'runs') {
        queueMicrotask(() => child.emit('message', { type: 'runs', count: 0 }));
      } else if (message.type === 'retire') {
        retireDone = new Promise(resolve => queueMicrotask(() => {
          child.connected = false;
          child.emit('disconnect');
          if (ackFirst) child.emit('message', { type: 'drained' });
          setImmediate(() => { close(); setImmediate(resolve); });
        }));
      } else if (message.type === 'stop') {
        queueMicrotask(close);
      }
      return true;
    };
    return child;
  };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-retire-'));
  const saved = process.env.SPAR_REMOTE_CHECK_MS;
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
    front = createRemoteFront({ root, initPayload: {}, onLog: text => logs.push(text), onDetail: () => {} });
    await front.start();
    fs.writeFileSync(path.join(root, 'lib', 'a.js'), '// two, a longer update\n');
    await front.checkNow();
    await front.checkNow();
    assert.equal(children.length, 2, 'the update should start a second worker');
    await retireDone;
    return logs;
  } finally {
    childProcess.spawn = realSpawn;
    delete require.cache[frontPath];
    if (saved === undefined) delete process.env.SPAR_REMOTE_CHECK_MS;
    else process.env.SPAR_REMOTE_CHECK_MS = saved;
    await front?.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function assertSoakClient(entry) {
  if (entry.site !== 'bridge_exception') return;
  if (['before_sign_in', 'sign_in', 'public'].includes(entry.stage)) {
    assert.equal(entry.client_id, null);
    return;
  }
  assert.ok(['body', 'lock', 'sync', 'prepare', 'dispatch', 'reply'].includes(entry.stage),
    'unknown bridge stage ' + entry.stage);
  if (entry.method !== 'unknown') assert.match(entry.client_id, /^spar_client_/);
}

function soakDetails(entries, observedCount) {
  return entries.map(entry =>
    ` stage=${entry.stage ?? 'unknown'} error_class=${entry.error_class ?? 'unknown'} error_code=${entry.error_code ?? 'unknown'}` +
    (Number.isSafeInteger(entry.sqlite_code) ? ` sqlite_code=${entry.sqlite_code}` : '')
  ).join('') + ' no audit entry'.repeat(Math.max(0, observedCount - entries.length));
}

async function testRemoteReload(ok = console.log) {
  const signedIn = { site: 'bridge_exception', stage: 'body', method: 'tools/list', client_id: null };
  assertSoakClient({ ...signedIn, method: 'unknown' });
  assertSoakClient({ ...signedIn, stage: 'public', method: 'GET' });
  assertSoakClient({ site: 'bridge_limit', method: 'GET', client_id: null });
  assert.throws(() => assertSoakClient(signedIn), assert.AssertionError);
  assert.equal(soakDetails([], 2), ' no audit entry no audit entry');
  assert.equal(soakDetails([{ stage: 'sign_in', error_class: 'Error', error_code: 'EPIPE' }], 1),
    ' stage=sign_in error_class=Error error_code=EPIPE');
  const clean = await retireWithFakeWorkers(true);
  assert.ok(!clean.some(line => line.includes('IPC disconnected while retiring')), clean.join('\n'));
  ok('a retired worker whose IPC disconnect arrives with its acknowledgement retires cleanly');
  const early = await retireWithFakeWorkers(false);
  assert.ok(early.some(line => line.includes('IPC disconnected while retiring a remote worker')), early.join('\n'));
  ok('a retired worker that disconnects before acknowledging is still reported');
  require('./remote-update').withoutSqlite(ok);
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 5)) return;
  const { sqlite } = require('../lib/hub/store');
  if (!sqlite()) return;
  await require('./remote-update')(ok);

  // Worker command runs without a shell and strips inspector flags on POSIX and Windows.
  const posix = workerCommand('/opt/spar install', {
    execPath: '/usr/bin/node', execArgv: ['--experimental-sqlite', '--inspect=9229'], pathApi: path.posix
  });
  assert.deepEqual(posix, {
    file: '/usr/bin/node',
    args: ['--experimental-sqlite', '/opt/spar install/lib/remote/worker.js']
  });
  const win = workerCommand('C:\\Program Files\\spar', {
    execPath: 'C:\\Program Files\\nodejs\\node.exe', execArgv: [], pathApi: path.win32
  });
  assert.deepEqual(win, {
    file: 'C:\\Program Files\\nodejs\\node.exe',
    args: ['C:\\Program Files\\spar\\lib\\remote\\worker.js']
  });

  const runSub = (scenario, extraEnv = {}) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-remote-reload-'));
    const install = path.join(root, 'spar install');
    const home = path.join(root, 'home');
    const gate = path.join(root, 'gate');
    const preload = path.join(root, 'preload.js');
    fs.mkdirSync(install, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    const source = path.join(__dirname, '..');
    for (const name of ['package.json', 'bin', 'lib']) {
      fs.cpSync(path.join(source, name), path.join(install, name), { recursive: true });
    }
    const workerFile = path.join(install, 'lib', 'remote', 'worker.js');
    if (scenario === 'legacy-hang') {
      // Keep real timers and IPC, but advance the front's elapsed time at its probes.
      const frontFile = path.join(install, 'lib', 'remote', 'front.js');
      const frontSrc = fs.readFileSync(frontFile, 'utf8');
      fs.writeFileSync(frontFile, frontSrc.replace("'use strict';",
        "'use strict';\nconst performance = { now: () => global.__remoteReloadFake.retirement.now };"));
    }
    let workerSrc = fs.readFileSync(workerFile, 'utf8');
    const replaceWorker = (before, after) => {
      assert.ok(workerSrc.includes(before), 'worker fixture hook missing: ' + before);
      workerSrc = workerSrc.replaceAll(before, after);
    };
    if (extraEnv.TEST_LEGACY_WORKER === '1') {
      replaceWorker(', tracksWork: true', '');
      replaceWorker("sendIpc({ type: 'settled', reqId, count: inflight.size + stops.size });", '');
      replaceWorker("type: 'runs', count: inflight.size + stops.size", "type: 'runs', count: stops.size");
      replaceWorker("process.send({ type: 'drained' }, done);", 'process.disconnect();');
    }
    const checkRuns = "if (message.type === 'runs') {";
    if (scenario === 'probe-crash' || scenario === 'stamp-error') {
      replaceWorker(checkRuns, checkRuns + " if (require('node:fs').existsSync(process.env.FIXTURE_GATE + '.crash-on-probe')) {" +
        " require('node:fs').unlinkSync(process.env.FIXTURE_GATE + '.crash-on-probe');" +
        (scenario === 'stamp-error' ? " require('node:fs').writeFileSync(process.env.FIXTURE_GATE + '.stamp-error', '');" : '') +
        " process.exit(1); }");
    }
    if (scenario === 'maxwait' && extraEnv.TEST_LEGACY_WORKER === '1') {
      replaceWorker(checkRuns, checkRuns + " if (require('node:fs').existsSync(process.env.FIXTURE_GATE + '.wedged')) return;");
    }
    if (scenario === 'wedged') {
      replaceWorker("if (message.type === 'retire') {", "if (message.type === 'retire') {" +
        " if (require('node:fs').existsSync(process.env.FIXTURE_GATE + '.wedged')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);");
    }
    if (scenario === 'sites') {
      // Gate files turn on each worker side 503 for one request.
      const gated = flag => "require('node:fs').existsSync(process.env.FIXTURE_GATE + '." + flag + "')";
      replaceWorker('try { active = handler.active(); } catch (error) {', 'try { active = handler.active() && !' + gated('inactive') + '; } catch (error) {');
      replaceWorker('const config = handler.activeConfig();',
        'if (' + gated('exception') + ") throw new TypeError('fixture secret ' + process.env.FIXTURE_GATE);\n      const config = handler.activeConfig();");
      replaceWorker('return handler.handle(client, raw, config, send,',
        'if (' + gated('silent') + ') return;\n      return handler.handle(client, raw, config, send,');
    }
    fs.writeFileSync(workerFile, workerSrc);
    // Wire fixture tools into the temp copy of bridge.js inside createMcpHandler.
    const bridgeFile = path.join(install, 'lib', 'remote', 'bridge.js');
    const bridgeSrc = fs.readFileSync(bridgeFile, 'utf8');
    const hook = "if (!runsOnly && !readTools.has(name) && name !== checkpointWrite && !runTools.has(name) && name !== runAccessName) tools.delete(name);";
    assert.ok(bridgeSrc.includes(hook), 'bridge hook missing');
    fs.writeFileSync(bridgeFile,
      "const fixtureTools = require('./fixture-tools');\n" +
      bridgeSrc.replace(hook, hook + '\n    }\n    fixtureTools(tools, stops, db, account);\n    if (false) {'));
    fs.writeFileSync(path.join(install, 'lib', 'remote', 'fixture-tools.js'), fixtureTools({}));
    fs.writeFileSync(path.join(install, 'lib', 'remote', 'fixture-late.js'), lateFile('first'));
    fs.writeFileSync(preload, preloadSource());
    const flags = process.execArgv.filter(flag => flag === '--experimental-sqlite');
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      SPAR_HUB_DIR: path.join(home, '.spar', 'hub'),
      SPAR_REMOTE_SYNTHETIC_DIR: path.join(home, 'synthetic'),
      TEST_INSTALL: install,
      FIXTURE_GATE: gate,
      TEST_SCENARIO: scenario,
      SPAR_REMOTE_CHECK_MS: '0',
      SPAR_REMOTE_START_MS: 'soon',
      ...extraEnv
    };
    delete env.SPAR_REMOTE_PUBLIC_URL;
    if (scenario === 'no-reload') env.SPAR_REMOTE_NO_RELOAD = '1';
    else delete env.SPAR_REMOTE_NO_RELOAD;
    delete env.SPAR_REMOTE_WORKER;
    try {
      const result = spawnSync(process.execPath, [...flags, '--require', preload, __filename, '--run-scenario'],
        { env, encoding: 'utf8', timeout: scenario === 'soak' ? 300_000 : 120_000 }); // timeout is only an upper limit
      assert.equal(result.status, 0, result.error?.message ?? (result.stderr + '\n' + result.stdout));
      return result;
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };

  runSub('runs-schema');
  ok('RUNS keeps the listener, tunnel and token across a hub upgrade');
  runSub('private-schema');
  ok('PRIVATE keeps the listener, tunnel and token across a hub upgrade');
  runSub('probe-crash');
  ok('remote reload recovers once when the worker crashes during a work probe');
  runSub('stamp-error');
  ok('remote reload logs stamp failures in polling and recovery and revives on the next update');
  for (const mode of ['runs', 'synthetic']) {
    runSub(mode);
    ok('remote --' + mode + ' signs in and calls a tool with reload enabled');
  }
  runSub('no-reload');
  ok('remote reload opt-out keeps OAuth and tools in the front process');
  runSub('main');
  ok('remote reload swaps workers on code change, delays for active runs, keeps old worker on broken code, delivers list_changed, preserves OAuth sessions and updates status');
  runSub('idle', { SPAR_REMOTE_RETIRE_MS: '500' });
  ok('remote reload reaps an idle retired worker with a leaked timer');
  const timing = { SPAR_REMOTE_MAX_WAIT_MS: '300', SPAR_REMOTE_RETIRE_MS: '500' };
  runSub('wedged', timing);
  ok('remote reload reaps a known idle worker after repeated unanswered IPC probes without an unexpected disconnect warning');
  runSub('wedged', { ...timing, TEST_LEGACY_WORKER: '1' });
  ok('remote reload reaps a previously used idle legacy worker after repeated unanswered IPC probes');
  runSub('legacy-hang', { ...timing, TEST_LEGACY_WORKER: '1' });
  ok('remote reload keeps a legacy worker with an unanswered request alive up to the hard maximum');
  runSub('maxwait', timing);
  ok('remote reload preserves held results and serves run status, events and cancellation after a swap');
  runSub('maxwait', { ...timing, TEST_LEGACY_WORKER: '1' });
  ok('remote reload preserves active runs in a legacy worker past the retirement deadline');
  runSub('maxwait', { ...timing, TEST_LEGACY_WORKER: '1', TEST_MISS_FIRST_COUNT: '1' });
  ok('remote reload preserves legacy background runs when probes miss before reporting active work');
  runSub('maxwait', { ...timing, TEST_RETIRE_SEND_ERROR: '1' });
  ok('remote reload logs retire send and disconnect errors and preserves active work');
  runSub('sites');
  ok('remote worker 503 answers record worker_inactive, worker_exception, worker_no_reply and worker_refused_retiring in the audit and in spar remote status');
  // Real front, real workers and about 20 seconds of claude.ai style traffic while the install is updated five times.
  const soak = runSub('soak', { SPAR_REMOTE_MAX_WAIT_MS: '1200' });
  for (const line of soak.stdout.split('\n').filter(text => text.startsWith('soak: '))) console.log('  ' + line);
  ok('remote soak: any 503 during five updates under overlapping traffic is recorded with a site code');
}

if (require.main === module && process.argv.includes('--run-scenario')) {
  runScenario().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
} else if (require.main === module) {
  testRemoteReload().catch(error => { console.error(error); process.exitCode = 1; });
}

module.exports = testRemoteReload;
