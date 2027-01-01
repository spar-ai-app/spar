'use strict';

const assert = require('node:assert/strict');
const handoffUrl = require('./oauth-handoff');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { createHash } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

const bin = path.join(__dirname, '..', 'bin', 'spar.js');

async function testRemote(ok = console.log, { http = true } = {}) {
  const { openHub, sqlite, nodeRequired } = require('../lib/hub/store');
  if (!sqlite()) {
    console.log(`  Remote tests skipped: ${nodeRequired}`);
    return;
  }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-remote-test-'));
  const real = path.join(home, '.spar', 'hub');
  const env = { ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: '1', SPAR_HUB_DIR: real };
  delete env.SPAR_REMOTE_SYNTHETIC_DIR;
  delete env.SPAR_REMOTE_PUBLIC_URL;
  const flags = process.execArgv.filter(flag => flag === '--experimental-sqlite');
  let cliPreload = [];
  const remote = (...args) => spawnSync(process.execPath, [...flags, ...cliPreload, bin, 'remote', ...args], { env, encoding: 'utf8', timeout: 10_000 });
  const cli = (...args) => {
    const result = remote(...args);
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    return result.stdout;
  };
  const status = () => JSON.parse(cli('status'));
  const assertRefused = (result, reason) => {
    assert.equal(result.status, 2, result.stderr || result.error?.message);
    assert.match(result.stderr, reason);
  };
  const realFile = path.join(real, 'spar.db');
  const root = path.join(home, '.spar', 'remote');
  let running;

  try {
    const realDb = openHub(real);
    realDb.exec("CREATE TABLE real_marker (value TEXT); INSERT INTO real_marker VALUES ('unchanged');");
    // Pin the actual bridge response without depending on permission to bind loopback.
    const { createMcpHandler } = require('../lib/remote/bridge');
    const { initialize } = require('../lib/hub/runs');
    const { addAccount } = require('../lib/hub/store');
    const wireDb = openHub(path.join(home, 'wire-fixture'));
    initialize(wireDb);
    const client = { id: addAccount(wireDb, 'remote', 'Machine routing fixture'), last_used: new Date().toISOString() };
    const { handle } = createMcpHandler({ activation: { mode: 'RUNS' }, db: wireDb, store: { audit() {} } });
    const wireRequest = (method, params) => handle(client, JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      {}, undefined, (status, body) => {
        assert.equal(status, 200);
        return body.result;
      });
    const previousMachine = process.env.SPAR_MACHINE;
    try {
      process.env.SPAR_MACHINE = 'Office PC';
      const greeting = wireRequest('initialize', { protocolVersion: '2025-06-18' });
      const listing = wireRequest('tools/list');
      assert.equal(createHash('sha256').update(JSON.stringify([greeting.instructions, listing])).digest('hex'),
        '4632384b75b6aa662bb951f4369b100dcfeb68203080fe5a8046ad260fc543ac');
      assert.match(listing.tools.find(tool => tool.name === 'spar_plan_run').inputSchema.properties.web.description,
        /Gemini may still search the web/);
      ok('remote MCP keeps its original instructions, tool names and descriptions with SPAR_MACHINE set');
      // Phone and web clients start runs over this same remote MCP bridge.
      const project = require('../lib/hub/store').addProject(wireDb, 'Phone');
      wireDb.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(client.id, project, require('../lib/hub/runs').runScope);
      const phoneActivation = { mode: 'RUNS' };
      const phone = createMcpHandler({ activation: phoneActivation, db: wireDb, store: {
        state: () => phoneActivation, config: () => ({ clients: [{ ...client, approved: true }] }), audit() {}
      } });
      // No Grok is set up here, so every call names the first thing missing. Runs that work are in grok-connector.js.
      const grokRefusal = require('../lib/grok').connectorRefusal();
      assert.match(grokRefusal, process.platform === 'darwin' ? /cursor-agent|signin grok/ : /runs only on a Mac/);
      const refused = async (name, args) => {
        const raw = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
        const call = phone.handle(client, raw, {}, (status, body) => {
          assert.equal(status, 200);
          return JSON.parse(body).result;
        }, undefined, undefined, undefined, undefined, () => ({}));
        const result = await (call.afterLock ? call.afterLock() : call);
        assert.equal(result.isError, true);
        assert.ok(result.content[0].text.startsWith(grokRefusal), result.content[0].text);
      };
      for (const player of ['grok', 'grok:model']) {
        const plan = { project, task: 'Question', players: [player], turns: 1 };
        await refused('spar_plan_run', plan);
        await refused('spar_run', plan);
        await refused('spar_consult', { project, player, question: plan.task });
        const id = require('node:crypto').randomUUID();
        wireDb.prepare('INSERT INTO connector_runs (id, account_id, project_id, plan, created) VALUES (?, ?, ?, ?, ?)')
          .run(id, client.id, project, JSON.stringify(plan), new Date().toISOString());
        await refused('spar_start_run', { plan_id: id });
        assert.equal(wireDb.prepare('SELECT started FROM connector_runs WHERE id = ?').get(id).started, null);
      }
      ok('remote and phone MCP refuse Grok where it is not set up, in plans, direct calls and stored starts');
      const auditEntries = [];
      const activation = { mode: 'SYNTHETIC' };
      // The answer of a search is checked against the connection again, which reads this table.
      wireDb.exec('CREATE TABLE IF NOT EXISTS remote_checkpoint_grants (account_id TEXT, project_id TEXT)');
      const bridge = createMcpHandler({
        activation, db: wireDb, store: { lock: work => work(), audit: entry => auditEntries.push(entry), state: () => activation,
          checkSynthetic() {}, config: () => ({ clients: [{ ...client, approved: true, revoked: false }] }) }
      });
      const query = 'private remote search fixture';
      for (const name of ['spar_search_history', 'spar_search_memory', 'spar_search_project_files']) {
        const raw = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name, arguments: { query: '  ' + query + '  ' } } });
        const pending = bridge.handle(client, raw, {}, (status, body) => {
          assert.equal(status, 200);
          assert.notEqual(JSON.parse(body).result.isError, true);
        }, undefined, undefined, undefined, undefined, () => ({}));
        await pending?.afterLock?.();
        assert.equal(auditEntries.at(-1).tool, name);
        assert.equal(auditEntries.at(-1).query_length, query.length);
      }
      assert.doesNotMatch(JSON.stringify(auditEntries), /private remote search fixture/);
      ok('remote search audits carry a query length without the query text');
    } finally {
      if (previousMachine === undefined) delete process.env.SPAR_MACHINE;
      else process.env.SPAR_MACHINE = previousMachine;
      wireDb.close();
    }
    realDb.close();
    const original = fs.readFileSync(realFile);
    assertRefused(remote('start', '--private'), /Private setup is incomplete or changed/);
    assertRefused(remote('start'), /mode is LOCAL/);
    assert.equal(status().mode, 'LOCAL');
    assert.match(cli('init'), /Start synthetic mode explicitly/);
    assert.deepEqual(status(), { mode: 'LOCAL', running: false, port: 8787, clients: [] });
    assert.equal(fs.existsSync(path.join(root, 'state.json')), false);
    const overlaps = [real, path.join(real, 'nested'), path.dirname(real)];
    if (process.platform !== 'win32') {
      const alias = path.join(home, 'alias');
      fs.symlinkSync(real, alias, 'dir');
      overlaps.push(alias, path.join(alias, 'nested'));
      assert.equal(fs.statSync(root).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(root, 'config.json')).mode & 0o777, 0o600);
    }
    for (const dir of overlaps) {
      env.SPAR_REMOTE_SYNTHETIC_DIR = dir;
      assertRefused(remote('start', '--synthetic', '--port', '0'), /synthetic hub must be separate/);
    }
    const unmarked = path.join(home, 'unmarked');
    const unmarkedDb = openHub(unmarked);
    unmarkedDb.close();
    env.SPAR_REMOTE_SYNTHETIC_DIR = unmarked;
    assertRefused(remote('start', '--synthetic', '--port', '0'), /empty synthetic hub directory/);
    delete env.SPAR_REMOTE_SYNTHETIC_DIR;
    assert.deepEqual(fs.readFileSync(realFile), original);
    ok('remote defaults to LOCAL, refuses incomplete PRIVATE setup and keeps overlapping or unmarked hubs untouched');
    const synthetic = path.join(home, '.spar', 'remote-synthetic');
    const setup = spawnSync(process.execPath, [...flags, '-e', `
      const store = require('./lib/remote/state').storage();
      store.openSynthetic(store.syntheticLocation(), true).db.close();
    `], { cwd: path.dirname(path.dirname(bin)), env, encoding: 'utf8' });
    assert.equal(setup.status, 0, setup.stderr);
    const legacyDb = openHub(synthetic, { synthetic: true });
    legacyDb.exec(`
      ALTER TABLE remote_checkpoint_grants RENAME TO remote_write_grants;
      INSERT INTO remote_write_grants
        SELECT id, 'fake-harbor' FROM provider_accounts WHERE provider = 'synthetic';
      INSERT INTO memory_entries (id, scope, project_id, kind, status, content, created_at, updated_at)
        VALUES ('unapproved-memory', 'project', 'fake-harbor', 'fact', 'pending', 'Unapprovedfiction',
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    `);
    const large = legacyDb.prepare(`
      INSERT INTO conversation_segments (id, conversation_id, provider_account_id, native_id, created_at, native_title)
        SELECT ?, 'fake-harbor-chat', id, ?, '2099-01-01T00:00:00.000Z', ?
        FROM provider_accounts WHERE provider = 'synthetic'
    `);
    for (const id of ['large-one', 'large-two', 'large-three']) large.run(id, id, '"'.repeat(8100));
    const { addFolder, scanFiles } = require('../lib/hub/files');
    for (const [project, word] of [['fake-orchard', 'orchardsample'], ['fake-harbor', 'harborsample']]) {
      const folder = path.join(home, project);
      fs.mkdirSync(folder);
      fs.writeFileSync(path.join(folder, 'notes.txt'), 'Fictional ' + word + '\n' + '"'.repeat(10000));
      addFolder(legacyDb, project, folder);
      scanFiles(legacyDb, project);
    }
    require('../lib/hub/quarantine').release(legacyDb, 'fake-harbor-chat');
    legacyDb.close();
    const migrated = spawnSync(process.execPath, [...flags, '-e', `
      const assert = require('node:assert/strict');
      const store = require('./lib/remote/state').storage();
      const { db } = store.openSynthetic(store.syntheticLocation());
      assert.equal(db.prepare('SELECT project_id FROM remote_checkpoint_grants').get().project_id, 'fake-harbor');
      assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'remote_write_grants'").get(), undefined);
      db.close();
    `], { cwd: path.dirname(path.dirname(bin)), env, encoding: 'utf8' });
    assert.equal(migrated.status, 0, migrated.stderr);
    ok('remote migration preserves existing checkpoint write grants');
    const aliases = [synthetic, path.relative(process.cwd(), synthetic)];
    if (process.platform !== 'win32') {
      const alias = path.join(home, 'synthetic-alias');
      fs.symlinkSync(synthetic, alias, 'dir');
      aliases.push(alias);
    }
    for (const dir of aliases) {
      assertRefused(spawnSync(process.execPath, [...flags, bin, 'hub', 'compact'], {
        env: { ...env, SPAR_HUB_DIR: dir }, encoding: 'utf8'
      }), /synthetic remote hub/i);
    }
    ok('local hub commands refuse direct, relative and symlink aliases of the synthetic hub');
    await testStaleToolList(home, flags, ok);
    testTypedProjects(home, flags, ok);
    if (!http) return;

    const clockFile = path.join(home, 'clock');
    const preload = path.join(home, 'bridge.cjs');
    const failSave = path.join(home, 'fail-save');
    const pauseWrite = path.join(home, 'pause-write');
    const writePaused = path.join(home, 'write-paused');
    const stopWaiting = path.join(home, 'stop-waiting');
    const stateModule = require.resolve('../lib/remote/state');
    const continuityModule = require.resolve('../lib/hub/continuity');
    fs.writeFileSync(clockFile, '0');
    fs.writeFileSync(preload, `
      require(${JSON.stringify(require.resolve('./fakes/in-copy'))});
      const fs = require('node:fs');
      const state = require(${JSON.stringify(stateModule)});
      const storage = state.storage;
      state.storage = () => {
        const store = storage();
        if (process.argv.at(-1) === 'stop') {
          const lock = store.lock;
          store.lock = (work, name) => {
            try { return lock(work, name); }
            catch (error) {
              if (error.code === 'REMOTE_BUSY' && (name === undefined || name === 'operation')) {
                fs.writeFileSync(${JSON.stringify(stopWaiting)}, '');
              }
              throw error;
            }
          };
        }
        const saveConfig = store.saveConfig;
        store.saveConfig = config => {
          if (fs.existsSync(${JSON.stringify(failSave)})) throw new Error('Injected saveConfig failure.');
          return saveConfig(config);
        };
        return store;
      };
      const continuity = require(${JSON.stringify(continuityModule)});
      const createCheckpoint = continuity.createCheckpoint;
      continuity.createCheckpoint = (...args) => {
        const gate = ${JSON.stringify(pauseWrite)};
        if (fs.existsSync(gate)) {
          fs.writeFileSync(${JSON.stringify(writePaused)}, '');
          const wait = new Int32Array(new SharedArrayBuffer(4));
          const until = Date.now() + 4000;
          while (fs.existsSync(gate) && Date.now() < until) Atomics.wait(wait, 0, 0, 10);
          if (fs.existsSync(gate)) throw new Error('Timed out waiting to write.');
        }
        return createCheckpoint(...args);
      };
      const net = require('node:net');
      const listen = net.Server.prototype.listen;
      net.Server.prototype.listen = function (port, host, ...args) {
        if (host !== '127.0.0.1') throw new Error('Expected a loopback listener.');
        return listen.call(this, port, host, ...args);
      };
      net.Socket.prototype.connect = () => { throw new Error('Unexpected outbound connection.'); };
      const realNow = Date.now;
      Date.now = () => realNow() + Number(require('node:fs').readFileSync(${JSON.stringify(clockFile)}, 'utf8'));
    `);
    cliPreload = ['--require', preload];
    const start = async () => {
      const child = spawn(process.execPath, [...flags, '--require', preload, bin, 'remote', 'start', '--synthetic', '--port', '0'],
        { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      let errors = '';
      child.stdout.on('data', chunk => { output += chunk; });
      child.stderr.on('data', chunk => { errors += chunk; });
      running = child;
      const ready = /Synthetic MCP listening at (http:\/\/127\.0\.0\.1:\d+)\/mcp/;
      const complete = () => output.includes('See docs/REMOTE.md.');
      for (let attempt = 0; !complete() && child.exitCode === null && attempt < 200; attempt++) await delay(10);
      assert.ok(complete(), errors || 'The bridge did not start.');
      const origin = output.match(ready)[1];
      assert.ok(output.includes('cloudflared tunnel --url ' + origin));
      return { child, origin, output: () => output + errors };
    };
    let server = await start();
    assert.equal(status().mode, 'SYNTHETIC');
    assertRefused(remote('start', '--synthetic', '--port', '0'), /already running/);
    let origin = server.origin;
    const resource = origin + '/mcp';
    let seq = 0;
    const request = (route, { query, json, form, token, ...init } = {}) => {
      const headers = { ...init.headers };
      if (json !== undefined) headers['Content-Type'] = 'application/json';
      if (form) headers['Content-Type'] = 'application/x-www-form-urlencoded';
      if (token) headers.Authorization = 'Bearer ' + token;
      return fetch(origin + route + (query ? '?' + new URLSearchParams(query) : ''), {
        redirect: 'manual', signal: AbortSignal.timeout(5_000), ...init, headers,
        method: json !== undefined || form ? 'POST' : init.method,
        body: json !== undefined ? JSON.stringify(json) : form ? new URLSearchParams(form) : init.body
      });
    };
    const rpc = (token, method, params = {}, headers) => request('/mcp', {
      token, headers, json: { jsonrpc: '2.0', id: ++seq, method, params }
    });
    const tool = async (token, name, args, headers) => {
      const res = await rpc(token, 'tools/call', { name: 'spar_' + name, arguments: args }, headers);
      assert.equal(res.status, 200);
      return (await res.json()).result;
    };
    const parse = result => {
      assert.ok(!result.isError, result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
    const denied = async (token, name, args) => assert.equal((await tool(token, name, args)).isError, true, name);

    for (const [route, method] of [
      ['/mcp', 'POST'], ['/register', 'POST'], ['/authorize', 'GET'], ['/authorize', 'POST'],
      ['/token', 'POST'], ['/revoke', 'POST'], ['/.well-known/oauth-protected-resource', 'GET'],
      ['/.well-known/oauth-protected-resource/mcp', 'GET'], ['/.well-known/oauth-authorization-server', 'GET'],
      ['/unknown', 'GET']
    ]) {
      for (const headers of [{ Origin: '' }, { Origin: 'null' }, { Origin: 'https://foreign.invalid' }]) {
        assert.equal((await request(route, { method, headers })).status, 403, JSON.stringify({ route, method, headers }));
      }
      // fetch drops a custom Host header, so send this one with node:http, which keeps it.
      const hostStatus = await new Promise((resolve, reject) => {
        const target = new URL(origin + route);
        const req = require('node:http').request({ hostname: target.hostname, port: target.port, path: target.pathname,
          method, headers: { Host: 'foreign.invalid' } }, res => { res.resume(); resolve(res.statusCode); });
        req.on('error', reject); req.end();
      });
      assert.equal(hostStatus, 403, JSON.stringify({ route, method, host: 'foreign.invalid' }));
    }
    const unauthorized = await rpc(null, 'tools/list');
    assert.equal(unauthorized.status, 401);
    assert.match(unauthorized.headers.get('www-authenticate'), /oauth-protected-resource\/mcp/);
    const discovery = await (await request('/.well-known/oauth-protected-resource/mcp')).json();
    assert.equal(discovery.resource, resource);
    const metadata = await (await request('/.well-known/oauth-authorization-server')).json();
    assert.equal(metadata.issuer, origin);
    assert.deepEqual(metadata.code_challenge_methods_supported, ['S256']);
    const verifier = 'v'.repeat(48);
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const redirect = 'https://example.invalid/callback';
    const register = async (name, uri = redirect) => {
      const response = await request('/register', { json: { client_name: name, redirect_uris: [uri] } });
      assert.equal(response.status, 201);
      return (await response.json()).client_id;
    };
    const authorize = (id, overrides) => request('/authorize', { query: {
      client_id: id, redirect_uri: redirect, response_type: 'code', code_challenge_method: 'S256',
      code_challenge: challenge, resource, scope: 'spar', state: 'client-state', ...overrides
    } });
    const pending = async (id, overrides) => {
      const page = await authorize(id, overrides);
      assert.equal(page.status, 200);
      // Browsers send Origin: null on form posts from no-referrer pages, which the origin check refuses.
      assert.equal(page.headers.get('referrer-policy'), 'same-origin');
      const html = await page.text();
      const request_id = html.match(/name="request_id" value="([^"]+)"/)[1];
      const line = () => server.output().split('\n').find(line => line.startsWith('Approval request ' + request_id + ' from '));
      for (let retry = 0; !line() && retry < 100; retry++) await delay(10);
      assert.ok(line(), 'The bridge did not print the pending request.');
      const csrf = html.match(/name="csrf" value="([^"]+)"/)[1];
      return { request_id, csrf, html, line: line() };
    };
    const proceed = ({ request_id, csrf }, headers) => request('/authorize', { form: { request_id, csrf }, headers });
    const approve = ({ request_id }) => cli('approve', request_id);
    const notApproved = async pendingRequest => {
      const response = await proceed(pendingRequest);
      assert.equal(response.status, 403);
      assert.equal(await response.text(), 'Not approved yet');
      assert.equal(response.headers.get('location'), null);
    };
    const exchange = (id, code, overrides) => request('/token', { form: {
      client_id: id, grant_type: 'authorization_code', code, code_verifier: verifier,
      resource, redirect_uri: redirect, ...overrides
    } });
    const authCode = async pendingRequest => {
      approve(pendingRequest);
      const response = await proceed(pendingRequest, { Origin: origin });
      assert.equal(response.status, 200);
      const url = handoffUrl(await response.text());
      assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(url.searchParams.get('state'), 'client-state');
      return url.searchParams.get('code');
    };

    const unsafeName = '\x1b[31mSynthetic\n client A <tag>\x1b[0m ' + 'x'.repeat(60);
    const a = await register(unsafeName);
    const redirectB = 'https://example.invalid/other-callback?x=1&y=2';
    const b = await register('Synthetic client B', redirectB);
    const pendingB = () => pending(b, { redirect_uri: redirectB });
    assert.equal((await authorize(a, { redirect_uri: redirect + '/bad' })).status, 400);
    assert.equal((await authorize(a, { resource: origin + '/wrong' })).status, 400);
    const approvalA = await pending(a);
    const approvalB = await pendingB();
    assert.notEqual(approvalA.request_id, approvalB.request_id);
    assert.notEqual(approvalA.csrf, approvalB.csrf);
    assert.match(approvalA.html, /\\u\{1b\}\[31mSynthetic\\u\{a\} client A &lt;tag&gt;/);
    assert.match(approvalA.html, new RegExp('<dd>' + approvalA.request_id + '</dd>'));
    assert.ok(approvalA.html.includes(redirect));
    assert.ok(approvalB.html.includes('other-callback?x=1&amp;y=2'));
    assert.equal(approvalB.line, 'Approval request ' + approvalB.request_id + ' from Synthetic client B (callback ' +
      new URL(redirectB).origin + '). Approve with: spar remote approve ' + approvalB.request_id);
    assert.match(approvalB.html, /Approve this request by running: <code>spar remote approve /);
    assert.match(approvalB.html, />Continue<\/button>/);
    assert.match(approvalA.line, / from \\u\{1b\}\[31mSynthetic\\u\{a\} client A <tag>/);
    assert.ok(!/[\x1b\r\n]/.test(approvalA.line));
    const displayed = JSON.parse(cli('clients')).find(client => client.id === a);
    assert.equal(displayed.name, ('\\u{1b}[31mSynthetic\\u{a} client A <tag>\\u{1b}[0m ' + 'x'.repeat(60)).slice(0, 80) + '...(cut)');
    // Invisible characters are shown escaped, so look-alike names and redirect URIs stay distinguishable.
    assert.notEqual(require('../lib/remote/state').displayClientString('https://a.example/cb\u200b', 16384), require('../lib/remote/state').displayClientString('https://a.example/cb', 16384));
    assert.equal(displayed.name_source, 'client');
    assert.equal(displayed.token_endpoint_auth_method, 'none');
    const waiting = JSON.parse(cli('pending'));
    assert.deepEqual(waiting.map(({ id, name, redirect_uri, created }) =>
      [id, name, redirect_uri, Number.isFinite(Date.parse(created))]), [
      [approvalA.request_id, displayed.name, new URL(redirect).origin, true],
      [approvalB.request_id, 'Synthetic client B', new URL(redirectB).origin, true]
    ]);
    assertRefused(remote('approve', approvalA.request_id, '--runs', 'chosen'), /running private connector/);
    assertRefused(remote('approve', approvalA.request_id, '--global'), /running private connector/);
    await notApproved(approvalA);
    approve(approvalA);
    await notApproved(approvalB);
    const otherChallenge = createHash('sha256').update('x'.repeat(48)).digest('base64url');
    const sameClient = await pending(a, { code_challenge: otherChallenge });
    await notApproved(sameClient);
    await notApproved({ ...approvalA, csrf: approvalB.csrf });
    await notApproved({ ...approvalA, csrf: sameClient.csrf });
    const deniedApproval = await pending(a);
    approve(deniedApproval);
    assert.match(cli('deny', deniedApproval.request_id), /Request denied/);
    await notApproved(deniedApproval);
    assertRefused(remote('approve', deniedApproval.request_id), /Unknown or expired/);
    // An approved code that is redeemed after its 60-second life fails and issues no tokens.
    const lateApproval = await pending(a);
    approve(lateApproval);
    const lateCode = await authCode(lateApproval);
    fs.writeFileSync(clockFile, String(Number(fs.readFileSync(clockFile, 'utf8')) + 61_000));
    const late = await exchange(a, lateCode);
    assert.equal(late.status, 400);
    assert.equal((await late.json()).error, 'invalid_grant');
    fs.writeFileSync(clockFile, String(Number(fs.readFileSync(clockFile, 'utf8')) - 61_000));
    const code = await authCode(approvalA);
    await notApproved(approvalA);
    const unapproved = await register('Save failure client');
    const failed = await pending(unapproved);
    approve(failed);
    fs.writeFileSync(failSave, '');
    const failure = await proceed(failed);
    fs.unlinkSync(failSave);
    assert.equal(failure.status, 503);
    assert.equal(failure.headers.get('location'), null);
    assert.equal(status().clients.find(client => client.id === unapproved).approved, false);
    await notApproved(failed);
    const expiredApproval = await pending(a);
    approve(expiredApproval);
    assert.equal((await exchange(a, code, { code_verifier: 'x'.repeat(48) })).status, 400);
    assert.equal((await exchange(a, code, { redirect_uri: redirect + '/bad' })).status, 400);
    assert.equal((await exchange(a, code, { resource: origin + '/wrong' })).status, 400);
    assert.equal((await exchange(a, code, { scope: 'admin' })).status, 400);
    assert.equal((await exchange(a, 'spar_code_' + '0'.repeat(48))).status, 400);
    const issued = await exchange(a, code);
    assert.equal(issued.status, 200);
    const tokensA = await issued.json();
    const secondCode = await authCode(approvalB);
    const exchangeB = code => exchange(b, code, { redirect_uri: redirectB });
    const tokensB = await (await exchangeB(secondCode)).json();
    assert.ok(tokensB.access_token);
    const aToken = tokensA.access_token;
    assert.equal((await rpc('spar_access_' + '0'.repeat(48), 'ping')).status, 401);
    let bToken = tokensB.access_token;
    ok('remote OAuth verifies consent, single-use codes, PKCE, redirects, resource and scope');

    for (const id of ['x'.repeat(129), { invalid: true }]) {
      const response = await request('/mcp', { token: aToken, json: { jsonrpc: '2.0', id, method: 'ping' } });
      assert.equal(response.status, 400);
      assert.equal((await response.json()).id, null);
    }
    const init = await rpc(aToken, 'initialize', { protocolVersion: '2025-11-25', clientInfo: { name: b } });
    assert.equal((await init.json()).result.protocolVersion, '2025-11-25');
    assert.deepEqual(parse(await tool(aToken, 'list_projects', {})), { items: [], total: 0, has_more: false });
    assert.deepEqual(parse(await tool(aToken, 'list_conversations', {})).items, []);
    cli('grant', a, 'Fake Moon Orchard');
    assertRefused(remote('grant', b, 'fake-harbor', '--write'), /checkpoint-write/);
    cli('grant', b, 'fake-harbor', '--checkpoint-write');
    assert.deepEqual(parse(await tool(aToken, 'list_projects', {}, {
      'X-Forwarded-User': b, 'CF-Access-Authenticated-User-Email': b, 'User-Agent': b
    })).items.map(p => p.id), ['fake-orchard']);
    const listed = (await (await rpc(aToken, 'tools/list')).json()).result.tools.map(item => item.name);
    assert.ok(listed.includes('spar_get_project'));
    assert.ok(!listed.includes('spar_create_checkpoint'));
    assert.ok(!listed.includes('spar_grant'));
    for (const name of ['list_project_files', 'search_project_files', 'read_project_file']) {
      assert.ok(listed.includes('spar_' + name));
    }
    assert.ok(!listed.some(name => name.includes('folder')));
    const sharedFile = { project: 'fake-orchard', relative_path: 'notes.txt' };
    const files = parse(await tool(aToken, 'list_project_files', { project: sharedFile.project })).items;
    assert.equal(files[0].relative_path, 'notes.txt');
    const matches = parse(await tool(aToken, 'search_project_files', { query: 'orchardsample' })).items;
    assert.equal(matches[0].sha256, files[0].sha256);
    assert.equal(matches[0].excerpt, 'Fictional orchardsample');
    assert.deepEqual(parse(await tool(aToken, 'search_project_files', { query: 'harborsample' })).items, []);
    const filePage = parse(await tool(aToken, 'read_project_file', sharedFile));
    assert.equal(filePage.sha256, files[0].sha256);
    assert.equal(filePage.status, 'ok');
    const rest = parse(await tool(aToken, 'read_project_file', { ...sharedFile, offset: filePage.next_offset }));
    assert.equal(rest.next_offset, null);
    assert.equal(filePage.text + rest.text, 'Fictional orchardsample\n' + '"'.repeat(10000));
    const fileDenials = [
      ['list_project_files', { project: 'fake-harbor' }],
      ['search_project_files', { project: 'fake-harbor', query: 'harborsample' }],
      ['read_project_file', { ...sharedFile, project: 'fake-harbor' }],
      ['read_project_file', { ...sharedFile, relative_path: '../fake-harbor/notes.txt' }]
    ];
    for (const [name, args] of fileDenials) {
      const result = await tool(aToken, name, args);
      assert.equal(result.isError, true);
      assert.equal(result.content[0].text, 'Tool request invalid, unavailable or access denied.');
    }
    ok('remote project files use read grants, paginate and deny traversal with the generic error');
    const deniedTools = [
      ['get_project', { project: 'fake-harbor' }],
      ['list_conversations', { project: 'fake-harbor' }],
      ['get_conversation', { conversation: 'fake-harbor-chat' }],
      ['get_messages', { conversation: 'fake-harbor-chat' }],
      ['get_messages', { segment: 'fake-harbor-segment' }],
      ['search_history', { query: 'Cloud', project: 'fake-harbor' }],
      ['search_memory', { query: 'Cloud', project: 'fake-harbor' }],
      ['get_memory', { memory_id: 'fake-harbor-memory' }],
      ['get_checkpoint', { conversation: 'fake-harbor-chat' }],
      ['get_checkpoint', { project: 'fake-harbor' }],
      ['resume_context', { project: 'fake-harbor' }],
      ['get_working_state', { project: 'fake-harbor' }],
      ['create_checkpoint', { project: 'fake-harbor', objective: 'denied' }],
      ['propose_memory', { project: 'fake-harbor', content: 'denied' }],
      ['append_segment', { conversation: 'fake-harbor-chat', provider: 'remote', native_id: 'denied' }]
    ];
    for (const [name, args] of deniedTools) await denied(aToken, name, args);
    for (const name of ['search_history', 'search_memory']) {
      assert.deepEqual(parse(await tool(aToken, name, { query: 'Cloud' })).items, []);
    }
    await denied(aToken, 'create_checkpoint', { project: 'fake-orchard', objective: 'denied' });
    await denied(aToken, 'propose_memory', { project: 'fake-orchard', content: 'denied' });
    await denied(aToken, 'append_segment', { conversation: 'fake-orchard-chat', provider: 'remote', native_id: 'denied' });
    await denied(bToken, 'create_checkpoint', { project: 'fake-orchard', objective: 'denied' });
    const marker = 'fictional draft content that audit must omit';
    const project = 'fake-harbor';
    const conversation = 'fake-harbor-chat';
    const checkpoint = async objective => parse(await tool(bToken, 'create_checkpoint', { project, conversation, objective })).id;
    const first = await checkpoint(marker);
    const second = await checkpoint('Second fictional checkpoint');
    const namedResume = { chat: 'Cloud Harbor' };
    const remoteResume = parse(await tool(bToken, 'resume_context', namedResume));
    assert.equal(remoteResume.conversation_id, conversation);
    assert.equal(remoteResume.checkpoint.id, second);
    assert.match(remoteResume.reference_material.messages[0].content, /Fictional message about Cloud Harbor/);
    await denied(aToken, 'resume_context', namedResume);
    ok('remote MCP resumes a granted chat without local opt-in and refuses an ungranted chat');
    const available = (await (await rpc(bToken, 'tools/list')).json()).result.tools.map(item => item.name);
    assert.ok(available.includes('spar_create_checkpoint'));
    const unavailable = [
      ['propose_memory', { project, content: marker }],
      ['append_segment', { conversation, provider: 'remote', native_id: 'fake-new' }],
      ...['update_checkpoint', 'delete_checkpoint'].map(name => [name, { id: first }]),
      ...['approve', 'deny', 'pending'].map(name => [name, {}])
    ];
    for (const [name, args] of unavailable) {
      assert.ok(!available.includes('spar_' + name));
      assert.deepEqual(await tool(bToken, name, args), {
        isError: true, content: [{ type: 'text', text: 'Tool request invalid, unavailable or access denied.' }]
      });
    }
    await denied(bToken, 'create_checkpoint', { project, conversation: 'fake-orchard-chat', objective: 'wrong conversation' });
    await denied(bToken, 'create_checkpoint', { project, objective: 'overwrite', id: first });
    const latest = parse(await tool(bToken, 'get_checkpoint', { project }));
    assert.equal(latest.id, second);
    assert.equal(latest.created_by_account_id, b);
    assert.equal(latest.conversation_id, conversation);
    const versions = parse(await tool(bToken, 'get_checkpoint', { conversation, history: true }));
    assert.deepEqual(versions.items.map(row => row.id), [second, first]);
    assert.equal(versions.items[1].objective, marker);
    assert.deepEqual(parse(await tool(bToken, 'get_checkpoint', { conversation, history: true, limit: 1, offset: 1 })), { items: [versions.items[1]], total: 2, has_more: false });
    assert.deepEqual(parse(await tool(bToken, 'search_memory', { project, query: 'Unapprovedfiction' })).items, []);
    await denied(bToken, 'get_memory', { memory_id: 'unapproved-memory' });
    assert.equal(parse(await tool(bToken, 'search_memory', { project, query: 'Cloud' })).items.length, 1);
    assert.equal(parse(await tool(bToken, 'get_messages', { conversation: 'fake-harbor-chat', limit: 1 })).items[0].content,
      'Fictional message about Cloud Harbor');
    assert.deepEqual(parse(await tool(bToken, 'get_messages', { conversation: 'fake-harbor-chat', limit: 1, offset: 1 })).items, []);
    // Add the large segments' messages after checking the original single-message page.
    const harbor = openHub(synthetic, { synthetic: true });
    try {
      const message = harbor.prepare(`INSERT INTO messages (id, segment_id, position, role, content, created_at)
        VALUES (?, ?, 0, 'user', 'Harbor', '2099-01-01T00:00:00.000Z')`);
      for (const id of ['large-one', 'large-two', 'large-three']) message.run('harbor-' + id, id);
      require('../lib/hub/quarantine').release(harbor, 'fake-harbor-chat');
    } finally { harbor.close(); }
    const capped = await tool(bToken, 'get_conversation', { conversation: 'fake-harbor-chat' });
    assert.equal(capped.isError, true);
    assert.match(capped.content[0].text, /smaller limit/);
    assert.equal(parse(await tool(bToken, 'get_conversation', {
      conversation: 'fake-harbor-chat', limit: 1, offset: 2
    })).segments.length, 1);
    const permissions = (clients, id) => clients.find(client => client.id === id).projects[0].permissions;
    assert.deepEqual(permissions(JSON.parse(cli('clients')), b), ['continuity:read', 'continuity:checkpoint:write']);
    assert.deepEqual(permissions(status().clients, a), ['continuity:read']);
    cli('ungrant', b, project);
    assert.deepEqual(parse(await tool(bToken, 'list_projects', {})), { items: [], total: 0, has_more: false });
    await denied(bToken, 'create_checkpoint', { project, objective: 'denied after ungrant' });
    cli('grant', b, project);
    await denied(bToken, 'create_checkpoint', { project, objective: 'read only after regrant' });
    cli('grant', b, project, '--checkpoint-write');
    assert.ok(status().clients.find(client => client.id === a).last_used);
    cli('ungrant', a, 'fake-orchard');
    assert.deepEqual(parse(await tool(aToken, 'list_projects', {})), { items: [], total: 0, has_more: false });
    ok('remote tools use token identity and enforce current read and write grants across hub tools');

    const refreshB = refresh_token => request('/token', { form: {
      client_id: b, grant_type: 'refresh_token', resource, refresh_token
    } });
    fs.writeFileSync(clockFile, String(16 * 60_000));
    await notApproved(expiredApproval);
    assert.deepEqual(JSON.parse(cli('pending')), []);
    assertRefused(remote('approve', expiredApproval.request_id), /Unknown or expired/);
    assert.equal((await refreshB('spar_refresh_' + '0'.repeat(48))).status, 400);
    assert.equal((await rpc(aToken, 'ping')).status, 401);
    const rotated = await refreshB(tokensB.refresh_token);
    assert.equal(rotated.status, 200);
    const rotatedB = await rotated.json();
    bToken = rotatedB.access_token;
    assert.equal((await rpc(bToken, 'ping')).status, 200);
    // Within 15 seconds a reused just-rotated token gets the same answer; after that it revokes the sign-in.
    assert.equal((await (await refreshB(tokensB.refresh_token)).json()).access_token, bToken);
    fs.writeFileSync(clockFile, String(16 * 60_000 + 61_000));
    assert.equal((await refreshB(tokensB.refresh_token)).status, 400);
    assert.equal((await rpc(bToken, 'ping')).status, 401);
    const tokensB2 = await (await exchangeB(await authCode(await pendingB()))).json();
    const tokensA2 = await (await request('/token', { form: {
      client_id: a, grant_type: 'refresh_token', resource, refresh_token: tokensA.refresh_token
    } })).json();
    assert.equal((await rpc(tokensA2.access_token, 'ping')).status, 200);
    cli('revoke', a);
    assert.equal((await rpc(tokensA2.access_token, 'ping')).status, 401);
    assert.equal((await request('/token', { form: {
      client_id: a, grant_type: 'refresh_token', resource, refresh_token: tokensA2.refresh_token
    } })).status, 400);
    bToken = tokensB2.access_token;
    const revoked = await request('/revoke', { form: { client_id: b, token: tokensB2.refresh_token } });
    assert.equal(revoked.status, 200);
    assert.equal((await rpc(bToken, 'ping')).status, 401);
    bToken = (await (await exchangeB(await authCode(await pendingB()))).json()).access_token;
    assert.equal((await rpc(bToken, 'ping')).status, 200);
    assert.equal((await request('/mcp', { token: bToken, json: { oversized: 'x'.repeat(70_000) } })).status, 413);
    assert.equal((await request('/mcp', { token: bToken, json: {}, headers: { Origin: 'https://example.invalid' } })).status, 403);

    const auditPath = path.join(root, 'audit.jsonl');
    const audit = fs.readFileSync(auditPath, 'utf8');
    const entries = audit.trim().split('\n').map(JSON.parse);
    assert.ok(entries.some(entry => entry.client_id === a && entry.event === 'initialize' &&
      entry.client_name === b && entry.client_version === null && entry.capabilities_declared === false));
    assert.ok(entries.some(entry => entry.client_id === b && entry.tool === 'spar_create_checkpoint' &&
      entry.project === 'fake-harbor' && entry.result === 'ok' && entry.bytes > 0));
    // The failed save ran on the public /authorize route and threw an Error without a code.
    const unavailableEntries = entries.filter(entry => entry.event === 'unavailable');
    assert.deepEqual(unavailableEntries.map(entry => [
      entry.site, entry.error_class, entry.generation, entry.switched_ms_ago, entry.method, entry.stage, entry.error_code
    ]), [['bridge_exception', 'Error', 1, null, 'unknown', 'public', 'other']]);
    for (const entry of entries) {
      assert.deepEqual(Object.keys(entry), entry.event === 'initialize'
        ? ['time', 'client_id', 'event', 'client_name', 'client_version', 'capabilities_declared', 'capabilities']
        : entry.event === 'tools_list'
          ? ['time', 'client_id', 'event', 'tools_hash']
          : entry.event === 'unavailable'
            ? ['time', 'client_id', 'event', 'site', 'generation', 'switched_ms_ago', 'method',
              ...(entry.site === 'bridge_exception' ? ['stage', 'error_code'] : []), 'error_class']
          : ['time', 'client_id', 'tool', 'project', 'result', 'bytes', 'progress_token', 'accept', 'protocol_version', 'response', 'progress_sent', ...(['spar_search_history', 'spar_search_memory', 'spar_search_project_files'].includes(entry.tool) ? ['query_length'] : [])]);
    }
    if (process.platform !== 'win32') assert.equal(fs.statSync(auditPath).mode & 0o777, 0o600);
    const configPath = path.join(root, 'config.json');
    const config = fs.readFileSync(configPath, 'utf8');
    for (const secret of [marker, 'Fictional message', code, aToken, bToken, tokensB.refresh_token, verifier]) {
      for (const output of [audit, config, server.output()]) assert.equal(output.includes(secret), false);
    }
    for (const secret of [approvalA.csrf, approvalB.csrf, challenge]) {
      for (const output of [audit, server.output()]) assert.ok(!output.includes(secret));
    }
    assert.doesNotMatch(server.output() + audit, /spar_consent_|owner code/i);
    fs.writeFileSync(configPath, '{invalid');
    assert.equal((await rpc(bToken, 'ping')).status, 503);
    fs.writeFileSync(configPath, config);
    // spar remote status counts the 503 answers since start and names the last reason, with no client ids.
    let counted = status();
    for (let retry = 0; counted.unavailable_count !== 2 && retry < 100; retry++) {
      await delay(20);
      counted = status();
    }
    assert.equal(counted.unavailable_count, 2);
    assert.equal(counted.unavailable_last_site, 'bridge_exception');
    assert.doesNotMatch(JSON.stringify({ ...counted, clients: [] }), /spar_client_/);
    const responses = [];
    for (let i = 0; i < 300; i++) responses.push((await rpc(bToken, 'ping')).status);
    assert.ok(responses.includes(200));
    assert.equal(responses.at(-1), 429);
    // Past the rate window that opened after the refresh grace check above.
    fs.writeFileSync(clockFile, String(19 * 60_000));
    assert.equal((await rpc(bToken, 'ping')).status, 200);
    let savedConfig;
    const exited = once(server.child, 'exit');
    fs.writeFileSync(pauseWrite, '');
    const write = tool(bToken, 'create_checkpoint', { project: 'fake-harbor', objective: 'Paused write' });
    // Attach rejection handling immediately while the stop process runs.
    const finished = Promise.allSettled([write]);
    try {
      for (let retry = 0; !fs.existsSync(writePaused) && retry < 100; retry++) await delay(10);
      assert.ok(fs.existsSync(writePaused), 'The tool did not reach the paused write.');
      const stopper = spawn(process.execPath, [...flags, '--require', preload, bin, 'remote', 'stop'],
        { env, stdio: ['ignore', 'ignore', 'pipe'] });
      let stopError = '';
      stopper.stderr.on('data', chunk => { stopError += chunk; });
      const stopped = once(stopper, 'close');
      for (let retry = 0; !fs.existsSync(stopWaiting) && stopper.exitCode === null && retry < 100; retry++) await delay(10);
      assert.ok(fs.existsSync(stopWaiting), 'Stop did not wait for the operation lock.');
      assert.equal(stopper.exitCode, null);
      // A synchronous status child here spends the stopper's lock retry window on process startup.
      const state = JSON.parse(fs.readFileSync(path.join(root, 'state.json'), 'utf8'));
      assert.equal(state.mode, 'SYNTHETIC');
      fs.unlinkSync(pauseWrite);
      const [result] = await finished;
      assert.equal(result.status, 'fulfilled', result.reason);
      assert.ok(parse(result.value).id);
      savedConfig = fs.readFileSync(configPath, 'utf8');
      assert.deepEqual(await stopped, [0, null], stopError);
    } finally {
      fs.rmSync(pauseWrite, { force: true });
    }
    assert.deepEqual(await exited, [0, null]);
    await assert.rejects(() => rpc(bToken, 'ping'), TypeError);
    assert.equal(status().mode, 'LOCAL');
    assert.equal(status().running, false);
    assert.equal(fs.readFileSync(configPath, 'utf8'), savedConfig);
    cli('init');
    assert.equal(status().running, false);
    server = await start();
    origin = server.origin;
    assert.equal((await rpc(bToken, 'ping')).status, 401);
    const restartedExit = once(server.child, 'exit');
    cli('stop');
    assert.deepEqual(await restartedExit, [0, null]);
    assert.deepEqual(fs.readFileSync(realFile), original);
    ok('remote expiry, refresh replay, client revocation, limits, content-free audit and stop');
  } finally {
    if (running && running.exitCode === null && running.signalCode === null) {
      const exited = once(running, 'exit');
      running.kill('SIGKILL');
      await exited;
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
}

async function testStaleToolList(parentHome, flags, ok) {
  const { createMcpHandler, toolListFingerprint, visibleRemoteTools } = require('../lib/remote/bridge');
  const { openHub, addAccount, grant } = require('../lib/hub/store');
  const { initialize } = require('../lib/hub/runs');
  const { storage } = require('../lib/remote/state');

  const expectedNote = "Note for the user: spar's tools changed since this chat app loaded them, so some options are missing. To fix it, open this app's connector settings for spar and choose Refresh tool list (or disconnect and reconnect spar).";
  const sixHours = 6 * 60 * 60 * 1000;

  assert.equal(typeof toolListFingerprint, 'function', 'toolListFingerprint must be exported');
  assert.equal(typeof visibleRemoteTools, 'function', 'visibleRemoteTools must be exported');

  // 1. Fingerprint canonicalization: sorted by name, canonical schema keys, ignores descriptions and annotations.
  const fpA = toolListFingerprint([
    { name: 'b_tool', description: 'desc 1', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: { z: { type: 'string' }, a: { type: 'number' } }, required: ['z'] } },
    { name: 'a_tool', description: 'desc 2', annotations: { readOnlyHint: false }, inputSchema: { required: [], type: 'object', properties: {} } }
  ]);
  const fpB = toolListFingerprint([
    { name: 'a_tool', description: 'changed desc', annotations: { readOnlyHint: true }, inputSchema: { properties: {}, required: [], type: 'object' } },
    { name: 'b_tool', description: 'different desc', annotations: { readOnlyHint: false }, inputSchema: { required: ['z'], properties: { a: { type: 'number' }, z: { type: 'string' } }, type: 'object' } }
  ]);
  assert.match(fpA, /^[a-f0-9]{16}$/);
  assert.equal(fpA, fpB);
  const fpChanged = toolListFingerprint([
    { name: 'a_tool', description: 'changed desc', annotations: { readOnlyHint: true }, inputSchema: { properties: { chat: { type: 'string' } }, required: [], type: 'object' } },
    { name: 'b_tool', description: 'different desc', annotations: { readOnlyHint: false }, inputSchema: { required: ['z'], properties: { a: { type: 'number' }, z: { type: 'string' } }, type: 'object' } }
  ]);
  assert.notEqual(fpA, fpChanged);

  const staleHome = path.join(parentHome, 'stale-tools');
  fs.mkdirSync(staleHome, { recursive: true, mode: 0o700 });
  const env = { ...process.env, HOME: staleHome, USERPROFILE: staleHome, NO_COLOR: '1', SPAR_HUB_DIR: path.join(staleHome, '.spar', 'hub') };
  delete env.SPAR_REMOTE_SYNTHETIC_DIR;
  delete env.SPAR_REMOTE_PUBLIC_URL;
  const runCli = (...args) => {
    const res = spawnSync(process.execPath, [...flags, bin, 'remote', ...args], { env, encoding: 'utf8', timeout: 10_000 });
    assert.equal(res.status, 0, res.stderr || res.error?.message);
    return res.stdout;
  };
  runCli('init');
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevHub = process.env.SPAR_HUB_DIR;
  const prevSynth = process.env.SPAR_REMOTE_SYNTHETIC_DIR;
  process.env.HOME = staleHome;
  process.env.USERPROFILE = staleHome;
  process.env.SPAR_HUB_DIR = env.SPAR_HUB_DIR;
  delete process.env.SPAR_REMOTE_SYNTHETIC_DIR;
  let db;
  try {
    const realStore = storage();
    ({ db } = realStore.openSynthetic(realStore.syntheticLocation(), true));
    initialize(db);

    const makeClientId = hex => 'spar_client_' + hex.repeat(24);
    const registerInDb = (id, label) => {
      db.prepare("INSERT INTO provider_accounts (id, provider, label, created_at) VALUES (?, 'remote', ?, ?)")
        .run(id, label, new Date().toISOString());
    };
    const cidA = makeClientId('aa');
    const cidB = makeClientId('bb');
    const cidC = makeClientId('cc');
    const cidD = makeClientId('dd');
    const cidE = makeClientId('ee');
    registerInDb(cidA, 'Client A');
    registerInDb(cidB, 'Client B');
    registerInDb(cidC, 'Client C');
    registerInDb(cidD, 'Client D');
    registerInDb(cidE, 'Client E');

    let nowMs = Date.parse('2026-12-16T10:00:00.000Z');
    const clock = () => nowMs;
    const audits = [];
    let saves = 0;
    let failSaveConfig = false;
    const fakeStore = {
      lock: work => work(), checkSynthetic() {}, state: () => ({ mode: 'SYNTHETIC' }),
      config: () => ({ clients: [cidA, cidB, cidC, cidD, cidE].map(id => ({ id, approved: true })) }),
      audit: entry => audits.push(entry),
      saveConfig: () => {
        if (failSaveConfig) throw new Error('EACCES: config read-only');
        saves++;
      }
    };
    const handler = createMcpHandler({ activation: { mode: 'SYNTHETIC' }, db, store: fakeStore, clock });
    const rpc = async (client, method, params = {}) => {
      let captured;
      const pending = handler.handle(client, JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), { clients: [client] },
        (status, body) => {
          assert.equal(status, 200);
          captured = { raw: body, parsed: JSON.parse(body) };
        },
        (status, body) => {
          assert.equal(status, 200);
          captured = { raw: JSON.stringify(body), parsed: body };
        },
        undefined, undefined, undefined, () => ({}));
      await pending?.afterLock?.();
      return captured;
    };

    // 2. tools/list stores tools_seen equal to fingerprint; second identical call does not save again; audit written.
    const clientA = { id: cidA, name: 'Anthropic/ClaudeAI', last_used: new Date(nowMs).toISOString() };
    const list1 = await rpc(clientA, 'tools/list');
    const expectedFp = toolListFingerprint(list1.parsed.result.tools);
    assert.equal(clientA.tools_seen, expectedFp);
    assert.equal(clientA.tools_seen_at, new Date(nowMs).toISOString());
    assert.equal(saves, 1);
    assert.deepEqual(audits.at(-1), { client_id: cidA, event: 'tools_list', tools_hash: expectedFp });

    nowMs += 30_000;
    await rpc(clientA, 'tools/list');
    assert.equal(saves, 1, 'identical tools/list must not save config again');
    assert.equal(clientA.tools_seen_at, '2026-12-16T10:00:00.000Z');
    assert.deepEqual(audits.at(-1), { client_id: cidA, event: 'tools_list', tools_hash: expectedFp });

    // 3. tools/call with matching tools_seen: no note (including on error).
    const okCall = await rpc(clientA, 'tools/call', { name: 'spar_list_projects', arguments: {} });
    assert.equal(okCall.parsed.result.content.length, 1);
    const errCall = await rpc(clientA, 'tools/call', { name: 'spar_not_a_tool', arguments: {} });
    assert.equal(errCall.parsed.result.isError, true);
    assert.equal(errCall.parsed.result.content.length, 1);

    // 4. Visible tool set changes (checkpoint-write grant makes spar_create_checkpoint visible):
    //    note appears as last item, suppressed within 6h, returns after 6h.
    grant(db, cidA, 'fake-orchard');
    db.prepare('INSERT INTO remote_checkpoint_grants VALUES (?, ?)').run(cidA, 'fake-orchard');
    const staleCall1 = await rpc(clientA, 'tools/call', { name: 'spar_list_projects', arguments: {} });
    assert.notEqual(staleCall1.parsed.result.isError, true);
    assert.equal(JSON.parse(staleCall1.parsed.result.content[0].text).items[0].id, 'fake-orchard');
    assert.equal(staleCall1.parsed.result.content.length, 2);
    assert.deepEqual(staleCall1.parsed.result.content[1], { type: 'text', text: expectedNote });

    nowMs += 60_000;
    clientA.last_used = new Date(nowMs).toISOString();
    const staleCall2 = await rpc(clientA, 'tools/call', { name: 'spar_list_projects', arguments: {} });
    assert.equal(staleCall2.parsed.result.content.length, 1, 'second call within 6h must have no note');

    nowMs += sixHours - 60_000 - 1;
    clientA.last_used = new Date(nowMs).toISOString();
    const staleCallBefore = await rpc(clientA, 'tools/call', { name: 'spar_list_projects', arguments: {} });
    assert.equal(staleCallBefore.parsed.result.content.length, 1, 'call 1ms before 6h must have no note');

    nowMs += 1;
    clientA.last_used = new Date(nowMs).toISOString();
    const staleCallAfter = await rpc(clientA, 'tools/call', { name: 'spar_list_projects', arguments: {} });
    assert.equal(staleCallAfter.parsed.result.content.length, 2, 'after 6h note must come back');
    assert.deepEqual(staleCallAfter.parsed.result.content[1], { type: 'text', text: expectedNote });

    // Error results stay isError: true with note appended at the end.
    nowMs += sixHours;
    clientA.last_used = new Date(nowMs).toISOString();
    const staleErr = await rpc(clientA, 'tools/call', { name: 'spar_not_a_tool', arguments: {} });
    assert.equal(staleErr.parsed.result.isError, true);
    assert.equal(staleErr.parsed.result.content.length, 2);
    assert.equal(staleErr.parsed.result.content[0].text, 'Tool request invalid, unavailable or access denied.');
    assert.deepEqual(staleErr.parsed.result.content[1], { type: 'text', text: expectedNote });

    // Refreshing via tools/list clears staleness and saves config once.
    const list2 = await rpc(clientA, 'tools/list');
    assert.equal(saves, 2);
    assert.equal(clientA.tools_seen, toolListFingerprint(list2.parsed.result.tools));
    assert.notEqual(clientA.tools_seen, expectedFp);
    nowMs += sixHours;
    clientA.last_used = new Date(nowMs).toISOString();
    const refreshedCall = await rpc(clientA, 'tools/call', { name: 'spar_list_projects', arguments: {} });
    assert.equal(refreshedCall.parsed.result.content.length, 1);

    // 5. Client with no tools_seen gets the note across SYNTHETIC, PRIVATE and RUNS modes.
    const clientB = { id: cidB, name: 'ChatGPT', last_used: new Date(nowMs).toISOString() };
    const noSeenSynth = await rpc(clientB, 'tools/call', { name: 'spar_list_projects', arguments: {} });
    assert.equal(noSeenSynth.parsed.result.content.length, 2);
    assert.deepEqual(noSeenSynth.parsed.result.content[1], { type: 'text', text: expectedNote });

    for (const mode of ['PRIVATE', 'RUNS']) {
      const modeHandler = createMcpHandler({ activation: { mode }, db, clock, checkPrivate() {}, checkRuns() {},
        store: { ...fakeStore, state: () => ({ mode }) } });
      const modeClient = { id: cidB, name: 'Gemini', images: false, last_used: new Date(nowMs).toISOString() };
      const callMode = async (method, params = {}) => {
        let out;
        const pending = modeHandler.handle(modeClient, JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), { clients: [modeClient] },
          (s, b) => { assert.equal(s, 200); out = JSON.parse(b); },
          (s, b) => { assert.equal(s, 200); out = b; },
          undefined, undefined, undefined, () => ({}));
        await pending?.afterLock?.();
        return out.result;
      };
      const first = await callMode('tools/call', { name: 'spar_list_projects', arguments: {} });
      assert.equal(first.content.length, 2, `${mode}: missing tools_seen must get note`);
      assert.deepEqual(first.content[1], { type: 'text', text: expectedNote });
      // After tools/list with images: false, tools/call must not falsely see image tools as a mismatch.
      await callMode('tools/list');
      nowMs += sixHours;
      modeClient.last_used = new Date(nowMs).toISOString();
      const matched = await callMode('tools/call', { name: 'spar_list_projects', arguments: {} });
      assert.equal(matched.content.length, 1, `${mode}: matching tools_seen with images=false must have no note`);
      // Enabling images changes the visible tool list and triggers the note.
      modeClient.images = true;
      const imageChanged = await callMode('tools/call', { name: 'spar_list_projects', arguments: {} });
      assert.equal(imageChanged.content.length, 2, `${mode}: enabling images must trigger note`);
      assert.deepEqual(imageChanged.content[1], { type: 'text', text: expectedNote });
    }

    // 6. Note skipped when it would push body past maxResponse; never added to response-size-cap error.
    grant(db, cidC, 'fake-orchard');
    grant(db, cidD, 'fake-orchard');
    const insertSeg = db.prepare(`INSERT INTO conversation_segments (id, conversation_id, provider_account_id, native_id, created_at, native_title)
      VALUES (?, 'fake-orchard-chat', ?, ?, '2099-01-01T00:00:00.000Z', ?)`);
    for (let i = 1; i <= 4; i++) insertSeg.run(`cap-seg-${i}`, cidC, `cap-seg-${i}`, 'a'.repeat(7800));
    insertSeg.run('cap-seg-5', cidC, 'cap-seg-5', 'b'.repeat(100));
    const capMessage = db.prepare(`INSERT INTO messages (id, segment_id, position, role, content, created_at)
      VALUES (?, ?, 0, 'user', 'Orchard', '2099-01-01T00:00:00.000Z')`);
    for (let i = 1; i <= 5; i++) capMessage.run(`cap-message-${i}`, `cap-seg-${i}`);
    require('../lib/hub/quarantine').release(db, 'fake-orchard-chat');
    const measureClient = { id: cidC, name: 'Measure', last_used: new Date(nowMs).toISOString() };
    await rpc(measureClient, 'tools/list');
    const lookup = async conversation => (await rpc(measureClient, 'tools/call', { name: 'spar_get_conversation', arguments: { conversation } })).parsed.result;
    db.prepare("UPDATE conversations SET title='Marble' WHERE id='fake-orchard-chat'").run();
    const heldChat = await lookup('fake-orchard-chat');
    assert.deepEqual(heldChat, await lookup('absent'));
    assert.match(heldChat.content[0].text, /1 held conversation/);
    require('../lib/hub/quarantine').release(db, 'fake-orchard-chat');
    assert.match((await lookup('fake-orchard-chat')).content[0].text, /Marble/);
    ok('Marble phone bridge hides held identity and keeps the released title');
    const baseline = await rpc(measureClient, 'tools/call', { name: 'spar_get_conversation', arguments: { conversation: 'fake-orchard-chat' } });
    const pad = (40_000 - 80) - baseline.raw.length + 100;
    assert.ok(pad > 0 && pad <= 8000, `unexpected pad ${pad}`);
    db.prepare('UPDATE conversation_segments SET native_title = ? WHERE id = ?').run('b'.repeat(pad), 'cap-seg-5');
    require('../lib/hub/quarantine').release(db, 'fake-orchard-chat');
    const nearCapClient = { id: cidD, name: 'Near Cap', last_used: new Date(nowMs).toISOString() };
    const nearCap = await rpc(nearCapClient, 'tools/call', { name: 'spar_get_conversation', arguments: { conversation: 'fake-orchard-chat' } });
    assert.notEqual(nearCap.parsed.result.isError, true);
    assert.ok(nearCap.raw.length <= 40_000 && nearCap.raw.length + expectedNote.length > 40_000);
    assert.equal(nearCap.parsed.result.content.length, 1, 'note must be skipped when it would pass maxResponse');
    // Skipping the note must not consume the 6h cooldown.
    const smallAfterSkip = await rpc(nearCapClient, 'tools/call', { name: 'spar_list_projects', arguments: {} });
    assert.equal(smallAfterSkip.parsed.result.content.length, 2, 'skipped note must not burn cooldown');
    assert.deepEqual(smallAfterSkip.parsed.result.content[1], { type: 'text', text: expectedNote });
    // Same JS length as nearCap, but the encoded response now exceeds the bridge limit.
    db.prepare('UPDATE conversation_segments SET native_title = ? WHERE id = ?').run('界'.repeat(pad), 'cap-seg-5');
    require('../lib/hub/quarantine').release(db, 'fake-orchard-chat');
    const wide = await rpc(measureClient, 'tools/call', { name: 'spar_get_conversation', arguments: { conversation: 'fake-orchard-chat' } });
    assert.ok(Buffer.byteLength(wide.raw) <= 40_000);
    assert.match(wide.parsed.result.content[0].text, /Response too large/);
    // Response-size-cap error never gets the note.
    db.prepare('UPDATE conversation_segments SET native_title = ? WHERE id = ?').run('b'.repeat(pad + 500), 'cap-seg-5');
    require('../lib/hub/quarantine').release(db, 'fake-orchard-chat');
    const overCapClient = { id: cidE, name: 'Over Cap', last_used: new Date(nowMs).toISOString() };
    grant(db, cidE, 'fake-orchard');
    const overCap = await rpc(overCapClient, 'tools/call', { name: 'spar_get_conversation', arguments: { conversation: 'fake-orchard-chat' } });
    assert.equal(overCap.parsed.result.isError, true);
    assert.match(overCap.parsed.result.content[0].text, /Response too large/);
    assert.equal(overCap.parsed.result.content.length, 1, 'size-cap error must never get the note');

    // 7. Config save failure during tools/list still returns the tool list.
    const clientFail = { id: cidE, name: 'Fail Save', last_used: new Date(nowMs).toISOString() };
    failSaveConfig = true;
    try {
      const failList = await rpc(clientFail, 'tools/list');
      assert.ok(Array.isArray(failList.parsed.result.tools) && failList.parsed.result.tools.length > 0);
      assert.equal(clientFail.tools_seen, undefined);
      assert.ok(audits.some(entry => entry.client_id === cidE && entry.event === 'tools_list' && /^[a-f0-9]{16}$/.test(entry.tools_hash)));
    } finally {
      failSaveConfig = false;
    }

    // 8. spar remote status and spar remote clients show tool_list current / old / unknown and tools_seen_at.
    const seenAt = '2026-12-16T10:00:00.000Z';
    const currentHashB = toolListFingerprint(visibleRemoteTools({ db, mode: 'SYNTHETIC', client: { id: cidB } }));
    const cfg = realStore.config();
    const baseClient = (id, name, extra = {}) => ({
      id, name, created: seenAt, last_used: seenAt, approved: true, revoked: false,
      redirects: ['https://example.invalid/callback'], ...extra
    });
    cfg.clients = [
      baseClient(cidB, 'Current App', { tools_seen: currentHashB, tools_seen_at: seenAt }),
      baseClient(cidC, 'Old App', { tools_seen: '0000000000000000', tools_seen_at: seenAt }),
      baseClient(cidD, 'Unknown App')
    ];
    realStore.saveConfig(cfg);
    db.close();
    db = null;

    for (const cmd of ['status', 'clients']) {
      const parsed = JSON.parse(runCli(cmd));
      const rows = cmd === 'clients' ? parsed : parsed.clients;
      const byId = id => rows.find(c => c.id === id);
      assert.equal(byId(cidB).tool_list, 'current', `${cmd}: current`);
      assert.equal(byId(cidB).tools_seen_at, seenAt);
      assert.equal(byId(cidC).tool_list, 'old', `${cmd}: old`);
      assert.equal(byId(cidC).tools_seen_at, seenAt);
      assert.equal(byId(cidD).tool_list, 'unknown', `${cmd}: unknown`);
      assert.equal(byId(cidD).tools_seen_at, null);
    }

    // Granting checkpoint-write changes cidB's visible tools -> tool_list flips from current to old.
    runCli('grant', cidB, 'fake-orchard', '--checkpoint-write');
    for (const cmd of ['status', 'clients']) {
      const parsed = JSON.parse(runCli(cmd));
      const rows = cmd === 'clients' ? parsed : parsed.clients;
      assert.equal(rows.find(c => c.id === cidB).tool_list, 'old', `${cmd}: flipped to old after grant`);
    }

    // When the hub cannot be opened, status and clients still succeed and report tool_list: 'unknown'.
    const unopenable = path.join(staleHome, 'missing-synth');
    const missingEnv = { ...env, SPAR_REMOTE_SYNTHETIC_DIR: unopenable };
    for (const cmd of ['status', 'clients']) {
      const res = spawnSync(process.execPath, [...flags, bin, 'remote', cmd], { env: missingEnv, encoding: 'utf8', timeout: 10_000 });
      assert.equal(res.status, 0, res.stderr || res.error?.message);
      const parsed = JSON.parse(res.stdout);
      const rows = cmd === 'clients' ? parsed : parsed.clients;
      for (const id of [cidB, cidC, cidD]) {
        assert.equal(rows.find(c => c.id === id).tool_list, 'unknown', `${cmd}: hub unavailable must report unknown`);
      }
    }
    ok('remote detects stale tool lists, throttles chat notes, respects maxResponse, audits tools/list and reports status');
  } finally {
    db?.close();
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
    if (prevHub === undefined) delete process.env.SPAR_HUB_DIR; else process.env.SPAR_HUB_DIR = prevHub;
    if (prevSynth === undefined) delete process.env.SPAR_REMOTE_SYNTHETIC_DIR; else process.env.SPAR_REMOTE_SYNTHETIC_DIR = prevSynth;
    fs.rmSync(staleHome, { recursive: true, force: true });
  }
}

if (require.main === module) testRemote().catch(error => { console.error(error); process.exitCode = 1; });
// A plain value that is the name of one project and the ID of another is refused by every remote command
// that takes a project. No bridge runs here: the files say what a bridge would have saved.
function testTypedProjects(parentHome, flags, ok) {
  const { openHub, addAccount, addProject } = require('../lib/hub/store');
  const { initialize, runScope, historyScope } = require('../lib/hub/runs');
  const { storage } = require('../lib/remote/state');
  const home = path.join(parentHome, 'typed-projects');
  fs.mkdirSync(home, { mode: 0o700 });
  const changed = { HOME: home, USERPROFILE: home, SPAR_HUB_DIR: path.join(home, '.spar', 'hub'),
    SPAR_REMOTE_SYNTHETIC_DIR: undefined, SPAR_REMOTE_PUBLIC_URL: undefined };
  const saved = Object.fromEntries(Object.keys(changed).map(key => [key, process.env[key]]));
  const setEnv = values => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  };
  const remote = (...args) => spawnSync(process.execPath, [...flags, bin, 'remote', ...args], { env: process.env, encoding: 'utf8', timeout: 10_000 });
  const passes = (...args) => {
    const result = remote(...args);
    assert.equal(result.status, 0, args.join(' ') + ': ' + (result.stderr || result.error?.message));
  };
  const refused = (name, id, twin, ...args) => {
    const result = remote(...args);
    assert.equal(result.status, 2, args.join(' ') + ': ' + (result.stderr || result.error?.message));
    for (const line of [`"${id}" (--project-id "${twin}")`, `"${name}" (--project-id "${id}")`]) {
      assert.ok(result.stderr.includes(line), args.join(' ') + ': ' + result.stderr);
    }
  };
  const client = 'spar_client_' + 'ab'.repeat(24);
  const created = new Date().toISOString();
  const record = { id: client, name: 'Garden app', created, last_used: null, approved: true, revoked: false,
    redirects: ['https://example.invalid/callback'] };
  let db;
  setEnv(changed);
  try {
    passes('init');
    const store = storage();
    const rows = table => db.prepare(`SELECT project_id FROM ${table} WHERE ${table === 'access_grants' ? 'provider_account_id' : 'account_id'} = ? ORDER BY project_id`)
      .all(client).map(row => row.project_id);

    ({ db } = store.openSynthetic(store.syntheticLocation(), true));
    addAccount(db, 'remote', 'Garden app', created, client);
    addProject(db, 'fake-orchard', '', created, created, 'orchard-twin');
    store.saveConfig({ ...store.config(), clients: [record] });
    const orchard = ['Fake Moon Orchard', 'fake-orchard', 'orchard-twin'];
    refused(...orchard, 'grant', client, 'fake-orchard');
    refused(...orchard, 'grant', client, 'fake-orchard', '--checkpoint-write');
    assert.deepEqual([rows('access_grants'), rows('remote_checkpoint_grants')], [[], []]);
    for (const id of ['fake-orchard', 'orchard-twin']) passes('grant', client, '--project-id', id, '--checkpoint-write');
    refused(...orchard, 'ungrant', client, 'fake-orchard');
    const both = ['fake-orchard', 'orchard-twin'];
    assert.deepEqual([rows('access_grants'), rows('remote_checkpoint_grants')], [both, both]);
    passes('ungrant', client, '--project-id', 'orchard-twin');
    assert.deepEqual([rows('access_grants'), rows('remote_checkpoint_grants')], [['fake-orchard'], ['fake-orchard']]);
    passes('ungrant', client, 'Fake Moon Orchard');
    assert.deepEqual(rows('access_grants'), []);
    for (const args of [['--project-id', 'Fake Moon Orchard'], ['--project-id', ''], ['fake-harbor', '--project-id', 'fake-harbor']]) {
      for (const command of ['grant', 'ungrant']) assert.equal(remote(command, client, ...args).status, 2);
    }
    assert.deepEqual(rows('access_grants'), []);
    db.close();
    ok('spar remote grant and ungrant take --project-id and refuse a value that names two projects');

    db = openHub(process.env.SPAR_HUB_DIR);
    initialize(db);
    addAccount(db, 'remote', 'Garden app', created, client);
    addProject(db, 'Alpha', '', created, created, 'alpha-id');
    addProject(db, 'alpha-id', '', created, created, 'alpha-twin');
    const { port } = store.config();
    const dir = store.realLocation();
    store.saveSetup({ provider: 'tailscale', port, hostname: 'garden.example.ts.net', verified: true, allProjects: true,
      checkpointWrite: true, hub: dir, hubIdentity: store.realIdentity(dir) });
    store.saveConfig({ clients: [record] }, 'PRIVATE');
    const permissions = () => db.prepare('SELECT project_id, scope FROM connector_permissions WHERE account_id = ?')
      .all(client).map(row => row.project_id + ' ' + row.scope);
    const clear = () => db.prepare('DELETE FROM connector_permissions WHERE account_id = ?').run(client);
    const alpha = ['Alpha', 'alpha-id', 'alpha-twin'];
    for (const [flag, scope] of [['--run', runScope], ['--save', historyScope]]) {
      refused(...alpha, 'grant', client, 'alpha-id', flag);
      assert.deepEqual(permissions(), []);
      for (const [selector, id] of [[['--project-id', 'alpha-id'], 'alpha-id'], [['--project-id', 'alpha-twin'], 'alpha-twin'], [['alpha'], 'alpha-id']]) {
        passes('grant', client, ...selector, flag);
        assert.deepEqual(permissions(), [id + ' ' + scope]);
        clear();
      }
    }
    ok('spar remote grant --run and --save take --project-id and refuse a value that names two projects');

    // This process stands in for the running bridge.
    store.saveState({ mode: 'PRIVATE', pid: process.pid, run: 'fixture', port, dir });
    const request = { id: 'request-1', clientId: client, name: 'Garden app', redirect_uri: record.redirects[0], created,
      expires: Date.now() + 600_000 };
    store.savePending('fixture', [request]);
    refused(...alpha, 'approve', request.id, '--runs', 'Alpha', '--runs', 'alpha-id');
    assert.deepEqual(permissions(), []);
    assert.ok(!store.pending('fixture', Date.now())[0].approved);
    passes('approve', request.id, '--runs', 'Alpha', '--project-id', 'alpha-twin');
    assert.deepEqual(permissions().sort(), ['alpha-id ' + runScope, 'alpha-twin ' + runScope]);
    assert.equal(store.pending('fixture', Date.now())[0].approved, true);
    ok('spar remote approve takes --project-id and refuses a --runs value that names two projects');
  } finally {
    try { db?.close(); } catch { /* closed above */ }
    setEnv(saved);
    fs.rmSync(home, { recursive: true, force: true });
  }
}

module.exports = testRemote;

module.exports.checkSecretClients = async function checkSecretClients(request, root, runRemote, logs) {
  const run = async (...args) => {
    const offset = logs.length;
    await runRemote(args);
    return logs.slice(offset).join('\n');
  };
  const post = (route, data, { form = false, authorization, redirect } = {}) => request(route, {
    method: 'POST', redirect,
    headers: {
      'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json',
      ...(authorization && { Authorization: authorization })
    },
    body: form ? new URLSearchParams(data) : JSON.stringify(data)
  });
  const redirect = 'https://oauth-redirect.googleusercontent.com/r/fixture';
  const verifier = 'v'.repeat(48);
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const methods = ['none', 'client_secret_basic', 'client_secret_post'];
  const secrets = [];
  const file = path.join(root, 'private-clients.json');
  const googleId = 'user_bound_custom-mcp-000000000000000000000000';
  const googleRedirects = ['r', 'a'].flatMap(prefix => ['-sandbox', '-test', ''].map(environment =>
    `https://oauth-redirect${environment}.googleusercontent.com/${prefix}/${googleId}`));
  const registerGoogle = redirect_uris => request('/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'OpenAuth' },
    body: JSON.stringify({
      client_name: 'Google', redirect_uris, response_types: ['code'],
      grant_types: ['authorization_code', 'refresh_token'], token_endpoint_auth_method: 'client_secret_post'
    })
  });
  const tenRedirects = [...googleRedirects, ...Array.from({ length: 4 }, (_, i) => `${redirect}-${i}`)];
  for (const redirects of [googleRedirects, tenRedirects]) {
    const response = await registerGoogle(redirects);
    assert.equal(response.status, 201, `registration with ${redirects.length} redirect URIs`);
    const { client_id, client_secret, client_secret_expires_at, redirect_uris, token_endpoint_auth_method } = await response.json();
    assert.deepEqual(redirect_uris, redirects);
    assert.equal(token_endpoint_auth_method, 'client_secret_post');
    assert.equal(client_secret_expires_at, 0);
    assert.ok(Buffer.from(client_secret, 'base64url').length >= 32);
    const saved = fs.readFileSync(file, 'utf8');
    assert.deepEqual(JSON.parse(saved).find(client => client.id === client_id).redirects, redirects);
    assert.equal(saved.includes(client_secret), false);
    const authorize = redirect_uri => request('/authorize?' + new URLSearchParams({
      client_id, redirect_uri, response_type: 'code', code_challenge_method: 'S256', code_challenge: challenge
    }));
    for (const uri of redirects) {
      const page = await authorize(uri);
      assert.equal(page.status, 200);
      const html = await page.text();
      const request_id = html.match(/name="request_id" value="([^"]+)"/)[1];
      const csrf = html.match(/name="csrf" value="([^"]+)"/)[1];
      const pending = JSON.parse(await run('pending')).find(entry => entry.id === request_id);
      assert.equal(pending?.redirect_uri, new URL(uri).origin);
      await run('approve', request_id, '--runs', 'chosen', '--global');
      const approved = await post('/authorize', { request_id, csrf }, { form: true, redirect: 'manual' });
      assert.equal(approved.status, 200);
      const location = handoffUrl(await approved.text());
      assert.ok(location.searchParams.has('code'));
      location.searchParams.delete('code');
      assert.equal(location.href, uri);
    }
    const unregistered = await authorize(redirects[0] + '?extra=1');
    assert.equal(unregistered.status, 400);
    assert.deepEqual(await unregistered.json(), { error: 'invalid_request' });
    const clients = await run('clients');
    assert.equal(JSON.parse(clients).find(client => client.id === client_id)?.approved, true);
    assert.equal(clients.includes(client_secret), false);
    secrets.push(client_secret);
  }
  for (const [redirects, reason] of [
    [[...tenRedirects, redirect], 'too many (11, max 10)'],
    [[...googleRedirects.slice(0, 2), 'http://invalid.example/private-fixture', ...googleRedirects.slice(3)],
      'invalid URI at position 3']
  ]) {
    const offset = logs.length;
    const refused = await registerGoogle(redirects);
    assert.equal(refused.status, 400);
    assert.deepEqual(await refused.json(), { error: 'invalid_redirect_uri' });
    assert.deepEqual(logs.slice(offset), [`spar remote /register refused: invalid_redirect_uri (redirect_uris: ${reason})`]);
  }
  for (const method of methods.slice(1)) {
    const response = await post('/register', { redirect_uris: [redirect], token_endpoint_auth_method: method });
    assert.equal(response.status, 201, method);
    const { client_id: id, client_secret: secret, client_secret_expires_at: expires,
      token_endpoint_auth_method: registeredMethod } = await response.json();
    assert.equal(registeredMethod, method);
    assert.equal(expires, 0);
    assert.ok(Buffer.from(secret, 'base64url').length >= 32);
    secrets.push(secret);
    const saved = fs.readFileSync(file, 'utf8');
    assert.equal(saved.includes(secret), false);
    assert.equal(JSON.parse(saved).find(client => client.id === id).client_secret_hash,
      createHash('sha256').update(secret).digest('hex'));
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const basic = method === 'client_secret_basic';
    const fromBasic = value => ({ authorization: 'Basic ' + Buffer.from(id + ':' + value).toString('base64') });
    const proof = (useBasic, value) => useBasic ? fromBasic(value) : { client_id: id, client_secret: value };
    const send = (route, form, credentials) => {
      const { authorization, ...fields } = credentials;
      return post(route, { ...form, ...fields }, { form: true, authorization });
    };
    const valid = proof(basic, secret);
    const invalid = async (route, form, credentials) => {
      const failed = await send(route, form, credentials);
      assert.equal(failed.status, 401);
      assert.deepEqual(await failed.json(), { error: 'invalid_client' });
      if (basic) assert.match(failed.headers.get('www-authenticate'), /^Basic\b/);
    };
    const params = {
      client_id: id, redirect_uri: redirect, response_type: 'code',
      code_challenge_method: 'S256', code_challenge: challenge
    };
    assert.equal((await request('/authorize?' + new URLSearchParams({ ...params, code_challenge_method: 'plain' }))).status, 400);
    const page = await request('/authorize?' + new URLSearchParams(params));
    assert.equal(page.status, 200);
    const html = await page.text();
    const request_id = html.match(/name="request_id" value="([^"]+)"/)[1];
    const csrf = html.match(/name="csrf" value="([^"]+)"/)[1];
    const proceed = () => post('/authorize', { request_id, csrf }, { form: true });
    assert.equal((await proceed()).status, 403);
    await run('approve', request_id, '--runs', 'chosen', '--global');
    const approved = await proceed();
    assert.equal(approved.status, 200);
    const code = handoffUrl(await approved.text()).searchParams.get('code');
    const exchange = { grant_type: 'authorization_code', redirect_uri: redirect, code, code_verifier: verifier };
    const refused = async (route, form, credentials, status, error, reason, auth) => {
      const offset = logs.length;
      const response = await send(route, form, credentials);
      assert.equal(response.status, status);
      assert.deepEqual(await response.json(), { error });
      if (status === 401 && basic) assert.match(response.headers.get('www-authenticate'), /^Basic\b/);
      const fields = Object.keys({ ...form, ...credentials }).filter(name => name !== 'authorization' && name !== code).sort();
      const lines = logs.slice(offset);
      for (const value of [wrongSecret, secret, code, verifier, id, redirect]) {
        assert.equal(lines.some(line => line.includes(value)), false, 'OAuth refusal leaked a request value');
      }
      assert.deepEqual(lines, [
        `spar remote ${route} refused: ${error} (${reason}) auth=${auth} fields=${fields.join(',')}${code in form ? ' +1 other' : ''}`
      ]);
    };
    // A sign-in body in the wrong format is logged by type name only.
    const beforeType = logs.length;
    const wrongType = await request('/token', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(exchange)
    });
    assert.equal(wrongType.status, 415);
    assert.deepEqual(logs.slice(beforeType), ['spar remote /token refused: unsupported_content_type (application/json)']);
    const beforeOdd = logs.length;
    assert.equal((await request('/token', {
      method: 'POST', headers: { 'Content-Type': `text/${code}` }, body: 'x'
    })).status, 415);
    assert.deepEqual(logs.slice(beforeOdd), ['spar remote /token refused: unsupported_content_type (other)']);
    const wrongSecret = 'fixture-secret-sent-in-token-request';
    const auth = basic ? 'basic' : 'post';
    await refused('/token', { ...exchange, [code]: '' }, proof(basic, wrongSecret),
      401, 'invalid_client', 'client_secret', auth);
    await invalid('/token', exchange, { client_id: id });
    await refused('/token', exchange, {}, 401, 'invalid_client', 'client_auth_method', 'none');
    await invalid('/token', exchange, proof(!basic, secret));
    await invalid('/token', exchange, { ...fromBasic(secret), client_id: id, client_secret: secret });
    for (const [override, error, reason] of [
      [{ redirect_uri: redirect + '/other' }, 'invalid_grant', 'redirect_uri'],
      [{ code_verifier: 'x'.repeat(48) }, 'invalid_grant', 'code_verifier'],
      [{ grant_type: 'fixture-unknown-grant' }, 'unsupported_grant_type', 'grant_type'],
      [{ resource: 'https://resource.invalid/mcp' }, 'invalid_target', 'resource']
    ]) {
      await refused('/token', { ...exchange, ...override }, valid, 400, error, reason, auth);
    }
    const beforeIssue = logs.length;
    const issued = await send('/token', exchange, valid);
    assert.equal(issued.status, 200);
    const tokens = await issued.json();
    assert.deepEqual(logs.slice(beforeIssue), []);
    const refresh = { grant_type: 'refresh_token', refresh_token: tokens.refresh_token };
    await invalid('/token', refresh, { client_id: id });
    await invalid('/token', refresh, {});
    await invalid('/token', refresh, proof(basic, 'wrong'));
    await invalid('/token', refresh, proof(!basic, secret));
    const beforeRefresh = logs.length;
    const refreshed = await send('/token', refresh, valid);
    assert.equal(refreshed.status, 200);
    const current = await refreshed.json();
    assert.ok(current.refresh_token === tokens.refresh_token, method + ' must keep the original refresh token');
    assert.deepEqual(logs.slice(beforeRefresh), []);
    const revoke = { token: current.refresh_token };
    await invalid('/revoke', revoke, {});
    await refused('/revoke', revoke, proof(basic, wrongSecret), 401, 'invalid_client', 'client_secret', auth);
    await invalid('/revoke', revoke, proof(!basic, secret));
    assert.equal((await request('/mcp', {
      method: 'POST', headers: { Authorization: 'Bearer ' + current.access_token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } })
    })).status, 200);
    const clients = JSON.parse(await run('clients'));
    assert.equal(clients.find(client => client.id === id).token_endpoint_auth_method, method);
    if (basic) {
      await run('revoke', id);
      await refused('/token', refresh, valid, 400, 'invalid_grant', 'client_revoked', auth);
      await invalid('/token', refresh, proof(basic, 'wrong'));
    } else {
      const beforeRevoke = logs.length;
      assert.equal((await send('/revoke', revoke, valid)).status, 200);
      assert.deepEqual(logs.slice(beforeRevoke), []);
      await refused('/token', refresh, valid, 400, 'invalid_grant', 'refresh_unknown', auth);
    }
  }
  const metadata = await (await request('/.well-known/oauth-authorization-server')).json();
  assert.deepEqual(metadata.token_endpoint_auth_methods_supported, methods);
  assert.deepEqual(metadata.revocation_endpoint_auth_methods_supported, methods);
  const refused = await post('/register', { redirect_uris: [redirect], token_endpoint_auth_method: 'private_key_jwt',
    client_secret: 'fixture-secret-sent-in-registration' });
  assert.deepEqual(await refused.json(), { error: 'invalid_client_metadata' });
  assert.equal(logs.filter(line => line.includes('invalid_client_metadata') && line.includes('token_endpoint_auth_method')).length, 1);
  const audit = fs.readFileSync(path.join(root, 'audit.jsonl'), 'utf8');
  assert.ok(audit.includes('"event":"initialize"'));
  for (const secret of [...secrets, 'fixture-secret-sent-in-registration']) {
    for (const output of [audit, logs.join('\n'), fs.readFileSync(file, 'utf8')]) {
      assert.equal(output.includes(secret), false);
    }
  }
  assert.doesNotMatch(logs.join('\n'), /oauth-redirect\.googleusercontent\.com\/r\/fixture/);
};
