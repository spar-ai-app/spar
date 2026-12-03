'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { createHash } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

const bin = path.join(__dirname, '..', 'bin', 'spar.js');
const [major, minor] = process.versions.node.split('.').map(Number);

async function testRemote(ok = console.log, { http = true } = {}) {
  if (major < 22 || (major === 22 && minor < 5)) {
    console.log('  Remote tests skipped: Node 22.5 or later is required.');
    return;
  }
  const { openHub, sqlite } = require('../lib/hub/store');
  if (!sqlite()) {
    console.log('  Remote tests skipped: node:sqlite is unavailable.');
    return;
  }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-remote-test-'));
  const real = path.join(home, '.spar', 'hub');
  const env = { ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: '1', SPAR_HUB_DIR: real };
  delete env.SPAR_REMOTE_SYNTHETIC_DIR;
  delete env.SPAR_REMOTE_PUBLIC_URL;
  const flags = process.execArgv.filter(flag => flag === '--experimental-sqlite');
  const remote = (...args) => spawnSync(process.execPath, [...flags, bin, 'remote', ...args], { env, encoding: 'utf8', timeout: 10_000 });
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
    realDb.close();
    const original = fs.readFileSync(realFile);
    assertRefused(remote('start', '--private'), /private mode is not enabled.*owner authorizes one project/i);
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
    ok('remote defaults to LOCAL, refuses PRIVATE and keeps overlapping or unmarked hubs untouched');
    const synthetic = path.join(home, '.spar', 'remote-synthetic');
    const setup = spawnSync(process.execPath, [...flags, '-e', `
      const store = require('./lib/remote/state').storage();
      store.openSynthetic(store.syntheticLocation(), true).db.close();
    `], { cwd: path.dirname(path.dirname(bin)), env, encoding: 'utf8' });
    assert.equal(setup.status, 0, setup.stderr);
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
      const line = () => server.output().split('\n').find(line => line.startsWith('Approval request ' + request_id + ' |'));
      for (let retry = 0; !line() && retry < 100; retry++) await delay(10);
      assert.ok(line(), 'The bridge did not print the pending request.');
      const consent = line().match(/One-time owner code: (spar_consent_[0-9a-f]+)$/)[1];
      return { request_id, consent, html, line: line().replace(consent, '[redacted]') };
    };
    const approve = ({ request_id }, consent_code) => request('/authorize', { form: { request_id, consent_code } });
    const exchange = (id, code, overrides) => request('/token', { form: {
      client_id: id, grant_type: 'authorization_code', code, code_verifier: verifier,
      resource, redirect_uri: redirect, ...overrides
    } });
    const authCode = async pendingRequest => {
      const response = await approve(pendingRequest, pendingRequest.consent);
      assert.equal(response.status, 303);
      const url = new URL(response.headers.get('location'));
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
    const firstOwnerCode = approvalA.consent;
    assert.notEqual(approvalA.request_id, approvalB.request_id);
    assert.notEqual(firstOwnerCode, approvalB.consent);
    assert.match(approvalA.html, /\\u\{1b\}\[31mSynthetic\\u\{a\} client A &lt;tag&gt;/);
    assert.match(approvalA.html, new RegExp('<dd>' + approvalA.request_id + '</dd>'));
    assert.ok(approvalA.html.includes(redirect));
    assert.ok(approvalB.html.includes('other-callback?x=1&amp;y=2'));
    assert.ok(approvalB.line.includes(redirectB));
    assert.match(approvalA.line, /Client-supplied name: \\u\{1b\}\[31mSynthetic\\u\{a\} client A <tag>/);
    assert.ok(!/[\x1b\r\n]/.test(approvalA.line));
    const displayed = JSON.parse(cli('clients')).find(client => client.id === a);
    assert.equal(displayed.name, ('\\u{1b}[31mSynthetic\\u{a} client A <tag>\\u{1b}[0m ' + 'x'.repeat(60)).slice(0, 80) + '...(cut)');
    // Invisible characters are shown escaped, so look-alike names and redirect URIs stay distinguishable.
    assert.notEqual(require('../lib/remote/state').displayClientString('https://a.example/cb\u200b', 16384), require('../lib/remote/state').displayClientString('https://a.example/cb', 16384));
    assert.equal(displayed.name_source, 'client');
    assert.equal((await approve(approvalB, firstOwnerCode)).status, 403);
    assert.equal((await approve(approvalA, 'wrong')).status, 403);
    const code = await authCode(approvalA);
    assert.equal((await approve(approvalA, firstOwnerCode)).status, 403);
    const unapproved = await register('Save failure client');
    const failed = await pending(unapproved);
    fs.writeFileSync(failSave, '');
    const failure = await approve(failed, failed.consent);
    fs.unlinkSync(failSave);
    assert.equal(failure.status, 503);
    assert.equal(failure.headers.get('location'), null);
    assert.equal(status().clients.find(client => client.id === unapproved).approved, false);
    assert.equal((await approve(failed, failed.consent)).status, 403);
    const expiredApproval = await pending(a);
    assert.equal((await exchange(a, code, { code_verifier: 'x'.repeat(48) })).status, 400);
    assert.equal((await exchange(a, code, { redirect_uri: redirect + '/bad' })).status, 400);
    assert.equal((await exchange(a, code, { resource: origin + '/wrong' })).status, 400);
    assert.equal((await exchange(a, code, { scope: 'admin' })).status, 400);
    const issued = await exchange(a, code);
    assert.equal(issued.status, 200);
    const tokensA = await issued.json();
    const secondCode = await authCode(approvalB);
    const exchangeB = code => exchange(b, code, { redirect_uri: redirectB });
    const tokensB = await (await exchangeB(secondCode)).json();
    assert.ok(tokensB.access_token);
    const aToken = tokensA.access_token;
    let bToken = tokensB.access_token;
    ok('remote OAuth verifies consent, single-use codes, PKCE, redirects, resource and scope');

    for (const id of ['x'.repeat(129), { invalid: true }]) {
      const response = await request('/mcp', { token: aToken, json: { jsonrpc: '2.0', id, method: 'ping' } });
      assert.equal(response.status, 400);
      assert.equal((await response.json()).id, null);
    }
    const init = await rpc(aToken, 'initialize', { protocolVersion: '2025-11-25', clientInfo: { name: b } });
    assert.equal((await init.json()).result.protocolVersion, '2025-11-25');
    assert.deepEqual(parse(await tool(aToken, 'list_projects', {})), []);
    assert.deepEqual(parse(await tool(aToken, 'list_conversations', {})).items, []);
    cli('grant', a, 'Fake Moon Orchard');
    cli('grant', b, 'fake-harbor', '--write');
    assert.deepEqual(parse(await tool(aToken, 'list_projects', {}, {
      'X-Forwarded-User': b, 'CF-Access-Authenticated-User-Email': b, 'User-Agent': b
    })).map(p => p.id), ['fake-orchard']);
    const listed = (await (await rpc(aToken, 'tools/list')).json()).result.tools.map(item => item.name);
    assert.ok(listed.includes('spar_get_project'));
    assert.ok(!listed.includes('spar_create_checkpoint'));
    assert.ok(!listed.includes('spar_grant'));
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
    assert.ok(parse(await tool(bToken, 'create_checkpoint', { project: 'fake-harbor', objective: marker })).id);
    assert.equal(parse(await tool(bToken, 'propose_memory', { project: 'fake-harbor', content: marker })).status, 'pending');
    assert.ok(parse(await tool(bToken, 'append_segment', { conversation: 'fake-harbor-chat', provider: 'remote', native_id: 'fake-new' })).id);
    assert.equal(parse(await tool(bToken, 'get_messages', { conversation: 'fake-harbor-chat', limit: 1 })).items[0].content,
      'Fictional message about Cloud Harbor');
    assert.deepEqual(parse(await tool(bToken, 'get_messages', { conversation: 'fake-harbor-chat', limit: 1, offset: 1 })).items, []);
    for (const native_id of ['large-one', 'large-two']) {
      assert.ok(parse(await tool(bToken, 'append_segment', {
        conversation: 'fake-harbor-chat', provider: 'remote', native_id, title: '"'.repeat(7800)
      })).id);
    }
    const capped = await tool(bToken, 'get_conversation', { conversation: 'fake-harbor-chat' });
    assert.equal(capped.isError, true);
    assert.match(capped.content[0].text, /smaller limit/);
    assert.equal(parse(await tool(bToken, 'get_conversation', {
      conversation: 'fake-harbor-chat', limit: 1, offset: 2
    })).segments.length, 1);
    assert.equal(JSON.parse(cli('clients')).find(client => client.id === b).projects[0].write, true);
    assert.ok(status().clients.find(client => client.id === a).last_used);
    cli('ungrant', a, 'fake-orchard');
    assert.deepEqual(parse(await tool(aToken, 'list_projects', {})), []);
    ok('remote tools use token identity and enforce current read and write grants across hub tools');

    const refreshB = refresh_token => request('/token', { form: {
      client_id: b, grant_type: 'refresh_token', resource, refresh_token
    } });
    fs.writeFileSync(clockFile, String(16 * 60_000));
    assert.equal((await approve(expiredApproval, expiredApproval.consent)).status, 403);
    assert.equal((await rpc(aToken, 'ping')).status, 401);
    const rotated = await refreshB(tokensB.refresh_token);
    assert.equal(rotated.status, 200);
    const rotatedB = await rotated.json();
    bToken = rotatedB.access_token;
    assert.equal((await rpc(bToken, 'ping')).status, 200);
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
    assert.ok(entries.some(entry => entry.client_id === b && entry.tool === 'spar_create_checkpoint' &&
      entry.project === 'fake-harbor' && entry.result === 'ok' && entry.bytes > 0));
    for (const entry of entries) assert.deepEqual(Object.keys(entry), ['time', 'client_id', 'tool', 'project', 'result', 'bytes']);
    if (process.platform !== 'win32') assert.equal(fs.statSync(auditPath).mode & 0o777, 0o600);
    const configPath = path.join(root, 'config.json');
    const config = fs.readFileSync(configPath, 'utf8');
    for (const secret of [marker, 'Fictional message', code, aToken, bToken, tokensB.refresh_token, verifier]) {
      for (const output of [audit, config, server.output()]) assert.equal(output.includes(secret), false);
    }
    assert.equal(audit.includes(firstOwnerCode), false);
    fs.writeFileSync(configPath, '{invalid');
    assert.equal((await rpc(bToken, 'ping')).status, 503);
    fs.writeFileSync(configPath, config);
    const responses = [];
    for (let i = 0; i < 60; i++) responses.push((await rpc(bToken, 'ping')).status);
    assert.ok(responses.includes(200));
    assert.equal(responses.at(-1), 429);
    fs.writeFileSync(clockFile, String(17 * 60_000));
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
        { env, stdio: 'ignore' });
      const stopped = once(stopper, 'exit');
      for (let retry = 0; !fs.existsSync(stopWaiting) && stopper.exitCode === null && retry < 100; retry++) await delay(10);
      assert.ok(fs.existsSync(stopWaiting), 'Stop did not wait for the operation lock.');
      assert.equal(stopper.exitCode, null);
      assert.equal(status().mode, 'SYNTHETIC');
      fs.unlinkSync(pauseWrite);
      const [result] = await finished;
      assert.equal(result.status, 'fulfilled', result.reason);
      assert.ok(parse(result.value).id);
      savedConfig = fs.readFileSync(configPath, 'utf8');
      assert.deepEqual(await stopped, [0, null]);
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
    ok('remote expiry, refresh replay, client revocation, limits, content-free audit and stop pass over HTTP');
  } finally {
    if (running && running.exitCode === null && running.signalCode === null) {
      const exited = once(running, 'exit');
      running.kill('SIGKILL');
      await exited;
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
}

if (require.main === module) testRemote().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = testRemote;
