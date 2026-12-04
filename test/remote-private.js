'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

async function privateSession(write) {
  const { log, tailscaleLog } = require('./fakes/remote-runtime');
  const { runRemote } = require('../lib/remote/cli');
  const { watch } = require('../lib/remote/monitor');
  const { probe } = require('../lib/remote/tunnel');
  const { storage } = require('../lib/remote/state');
  const { openHub, grant } = require('../lib/hub/store');
  const store = storage();
  const { hostname, provider, allProjects } = store.setup();
  const issuer = 'https://' + hostname;
  const request = (route, options) => fetch(issuer + route, options);
  const post = (route, data, form = false, token) => request(route, {
    method: 'POST',
    headers: {
      'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json',
      ...(token && { Authorization: 'Bearer ' + token })
    },
    body: form ? new URLSearchParams(data) : JSON.stringify(data)
  });
  const start = runRemote(['start', '--private']);
  start.catch(() => {});
  const monitor = new AbortController();
  const output = [];
  const watching = watch(store, { interval: 5, signal: monitor.signal, print: line => output.push(line) });
  try {
    let registration;
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        registration = await post('/register', { client_name: 'Test connector', redirect_uris: ['https://client.invalid/callback'] });
        if (registration.status === 201) break;
      } catch { /* activation starting */ }
      await delay(10);
    }
    assert.equal(registration?.status, 201);
    assert.equal(store.state().mode, 'PRIVATE');
    assert.equal(await runRemote(['doctor']), 0);
    const signal = new AbortController().signal;
    assert.equal(await probe(issuer, issuer, 'different-activation', signal), false);
    assert.equal(await probe(issuer, issuer, store.state().run, signal, {
      fetcher: (url, options) => options.headers?.Origin ? new Response(null, { status: 200 }) : fetch(url, options)
    }), false);
    const { client_id: client } = await registration.json();
    assert.equal(store.config().clients.length, 0);
    const redirect = 'https://client.invalid/callback';
    const verifier = 'z'.repeat(48);
    const consent = await request('/authorize?' + new URLSearchParams({
      client_id: client, redirect_uri: redirect, response_type: 'code', code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url')
    }));
    const html = await consent.text();
    const approval = html.match(/name="request_id" value="([^"]+)"/)[1];
    const csrf = html.match(/name="csrf" value="([^"]+)"/)[1];
    await delay(25);
    assert.equal(output.filter(line => line.includes('approval needed: spar remote approve ' + approval)).length, 1);
    assert.equal((await post('/authorize', { request_id: approval, csrf }, true)).status, 403);
    await runRemote(['approve', approval]);
    const approved = await post('/authorize', { request_id: approval, csrf }, true);
    const code = new URL(approved.headers.get('location')).searchParams.get('code');
    const tokenResponse = await post('/token', {
      grant_type: 'authorization_code', client_id: client, redirect_uri: redirect, code, code_verifier: verifier
    }, true);
    const { access_token: token } = await tokenResponse.json();
    assert.ok(token);
    const tool = async (name, args) => {
      const response = await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'spar_' + name, arguments: args } }, false, token);
      assert.equal(response.status, 200);
      return (await response.json()).result;
    };
    const list = async () => JSON.parse((await tool('list_projects', {})).content[0].text);
    assert.deepEqual(await list(), []);
    if (allProjects) {
      assert.equal((await tool('get_conversation', { conversation: 'global-chat' })).isError, true);
      await assert.rejects(runRemote(['grant', client, 'global', '--checkpoint-write']), /read access only/);
      await runRemote(['grant', client, 'global']);
      assert.match((await tool('get_conversation', { conversation: 'global-chat' })).content[0].text, /global title/);
      assert.deepEqual(await list(), []);
      await runRemote(['ungrant', client, 'global']);
      assert.equal((await tool('get_conversation', { conversation: 'global-chat' })).isError, true);
      await runRemote(['grant', client, 'other']);
      assert.deepEqual((await list()).map(project => project.id), ['other']);
      await runRemote(['ungrant', client, 'other']);
    } else {
      await assert.rejects(runRemote(['grant', client, 'other']), /unselected project/);
      await assert.rejects(runRemote(['grant', client, 'global']), /requires --all-projects/);
    }
    if (!write) await assert.rejects(runRemote(['grant', client, 'chosen', '--checkpoint-write']), /does not allow/);
    await runRemote(['grant', client, 'chosen']);
    assert.equal((await tool('create_checkpoint', { project: 'chosen', objective: 'checkpoint marker' })).isError, true);
    if (write) await runRemote(['grant', client, 'chosen', '--checkpoint-write']);

    // Simulate stale or locally inserted grants, including the checkpoint grant.
    const db = openHub(store.realLocation());
    if (!allProjects) grant(db, client, 'other');
    if (!write) db.prepare('INSERT INTO remote_checkpoint_grants VALUES (?, ?)').run(client, 'chosen');
    db.close();

    assert.deepEqual((await list()).map(project => project.id), ['chosen']);
    assert.equal((await tool('get_conversation', { conversation: 'other-chat' })).isError, true);
    assert.equal((await tool('get_project', { project: 'other' })).isError, true);
    const saved = await tool('create_checkpoint', { project: 'chosen', objective: 'checkpoint marker' });
    if (write) assert.ok(JSON.parse(saved.content[0].text).id);
    else assert.equal(saved.isError, true);
    assert.match((await tool('get_project', { project: 'chosen' })).content[0].text, /chosen instructions/);
    store.audit({ client_id: client, tool: 'spar_get_project', project: 'spar_access_' + 'a'.repeat(48), result: 'error', bytes: 0 });
    await delay(25);
    assert.ok(output.some(line => line.includes('project [redacted]')));
    assert.ok(output.some(line => /client [0-9a-f]{8} \| spar_get_project \| project chosen \| ok \| \d+ bytes/.test(line)));
    assert.doesNotMatch(output.join('\n'), /chosen instructions|checkpoint marker|spar_access_|spar_code_|https:\/\/client/);
    await runRemote(['stop']);
    await start;
    assert.equal(store.state().mode, 'LOCAL');
    assert.equal(fs.readFileSync(provider === 'tailscale' ? tailscaleLog : log, 'utf8').trim().split('\n').at(-1), 'stopped');
    assert.equal(await runRemote(['doctor']), 2);
    const closingWatch = watch(store, { print: () => {} });
    process.emit('SIGINT');
    await closingWatch;
  } finally {
    monitor.abort();
    await watching;
    if (store.state().mode !== 'LOCAL') await runRemote(['stop']);
    await start;
  }
}

function testPrivate(ok = console.log) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-private-test-'));
  const root = path.join(home, '.spar', 'remote');
  const flags = process.execArgv.filter(flag => flag === '--experimental-sqlite');
  const fake = require.resolve('./fakes/remote-runtime');
  const bin = path.join(__dirname, '..', 'bin', 'spar.js');
  const hub = path.join(home, '.spar', 'hub');
  const env = { ...process.env, HOME: home, USERPROFILE: home, SPAR_HUB_DIR: hub,
    SPAR_REMOTE_SYNTHETIC_DIR: path.join(home, 'synthetic'), SPAR_REMOTE_PUBLIC_URL: 'https://ignored.invalid',
    TUNNEL_TOKEN: 'unused-fake' };
  const command = (input, ...args) => spawnSync(process.execPath, [...flags, '--require', fake, ...args],
    { env, input, encoding: 'utf8', timeout: 12_000 });
  const run = (input, ...args) => command(input, bin, 'remote', ...args);
  const pass = result => {
    assert.equal(result.status, 0, result.error?.message ?? result.stderr + result.stdout);
    return result.stdout;
  };
  const fail = (result, reason) => {
    assert.equal(result.status, 2, result.error?.message ?? result.stderr + result.stdout);
    assert.match(result.stderr, reason);
  };
  const log = path.join(home, 'cloudflared-log');
  const setup = path.join(root, 'private-setup.json');
  const config = path.join(root, 'cloudflared.yml');
  const dns = path.join(home, 'dns-record');
  const record = path.join(home, 'tunnel-record');
  try {
    pass(command('', '-e', `
      const { openHub, addProject } = require('./lib/hub/store');
      const db = openHub();
      addProject(db, 'Chosen', 'chosen instructions', undefined, undefined, 'chosen');
      addProject(db, 'Other', 'other instructions', undefined, undefined, 'other');
      db.prepare("INSERT INTO conversations VALUES ('other-chat', 'other', 'other title', '2026-01-01', '2026-01-01')").run();
      db.prepare("INSERT INTO conversations VALUES ('global-chat', NULL, 'global title', '2026-01-01', '2026-01-01')").run();
      db.close();
    `));
    const noCloudflared = path.join(home, 'no-cloudflared');
    fs.writeFileSync(noCloudflared, '');
    fail(run('', 'setup'), /Install cloudflared/);
    fs.unlinkSync(noCloudflared);
    const busy = path.join(home, 'port-busy');
    fs.writeFileSync(busy, '');
    fail(run('', 'setup'), /Free the local port/);
    fs.unlinkSync(busy);
    const login = run('https://bad.example/path\n', 'setup');
    fail(login, /valid hostname/);
    fail(run('spar.trycloudflare.com\n', 'setup'), /stable hostname/);
    assert.match(login.stderr, /Fake login URL/);
    fs.writeFileSync(dns, 'unrelated.example.com');
    fail(run('spar.example.com\n', 'setup'), /conflicting DNS record/);
    assert.equal(fs.readFileSync(dns, 'utf8'), 'unrelated.example.com');
    fs.unlinkSync(dns);
    const differentName = path.join(home, 'different-dns-name');
    fs.writeFileSync(differentName, '');
    fail(run('\n', 'setup'), /Cloudflared routed a different hostname/);
    assert.equal(JSON.parse(fs.readFileSync(setup)).routed, undefined);
    assert.ok(!fs.existsSync(config));
    fs.unlinkSync(differentName);
    assert.equal(fs.readFileSync(dns, 'utf8'), 'spar.example.com.example.net');
    fs.unlinkSync(dns);
    assert.match(pass(run('\n', 'setup')), /No project selected/);
    fail(run('', 'start', '--private'), /setup is incomplete/);
    const guided = pass(run('1\n\n', 'setup'));
    assert.match(guided, /Synthetic HTTPS verification passed/);
    assert.match(guided, /Connector URL: https:\/\/spar.example.com\/mcp/);
    assert.match(guided, /Claude: Settings, Connectors, Add custom connector/);
    assert.match(guided, /ChatGPT: Plugins, \+, Add custom MCP server/);
    assert.match(guided, /spar remote approve <id>/);
    assert.equal(JSON.parse(fs.readFileSync(setup)).project, 'chosen');
    assert.equal(JSON.parse(fs.readFileSync(setup)).checkpointWrite, false);
    assert.doesNotMatch(fs.readFileSync(setup, 'utf8'), /synthetic-(?:cert|credential)-material/);
    assert.deepEqual(JSON.parse(fs.readFileSync(config)).ingress, [
      { hostname: 'spar.example.com', service: 'http://127.0.0.1:8787' }, { service: 'http_status:404' }
    ]);
    if (process.platform !== 'win32') assert.equal(fs.statSync(config).mode & 0o777, 0o600);
    pass(run('', 'setup'));
    const calls = fs.readFileSync(log, 'utf8');
    assert.equal(calls.match(/tunnel login/g).length, 1);
    assert.equal(calls.match(/ create /g).length, 1);
    assert.equal(calls.match(/ run$/gm).length, 1);
    assert.equal(calls.match(/ route dns /g).length, 3);
    assert.match(calls, /stopped/);
    ok('private setup checks prerequisites, refuses conflicting DNS, verifies HTTPS and resumes without repeating steps');

    const originalConfig = fs.readFileSync(config);
    fs.appendFileSync(config, '\n');
    fail(run('', 'start', '--private'), /config or tunnel credentials path changed/);
    fs.writeFileSync(config, originalConfig);
    const originalTunnel = fs.readFileSync(record);
    fs.writeFileSync(record, '[]');
    fail(run('', 'start', '--private'), /tunnel is missing or changed/);
    fs.writeFileSync(record, originalTunnel);
    fs.writeFileSync(noCloudflared, '');
    fail(run('', 'start', '--private'), /Install cloudflared/);
    fs.unlinkSync(noCloudflared);
    const session = pass(command('', __filename, '--session'));
    assert.match(session, /Private MCP listening at https:\/\/spar.example.com\/mcp/);
    assert.match(session, /DNS route to this tunnel is ready/);
    assert.match(session, /Local bridge needs attention/);
    ok('private start and stop supervise the tunnel, enforce owner approval and project scope, and produce content-free watch and doctor output');

    const unrelated = path.join(root, 'owner-file');
    fs.writeFileSync(unrelated, 'keep');
    assert.match(pass(run('no\n', 'reset')), /Reset cancelled/);
    assert.ok(fs.existsSync(setup));
    assert.match(pass(run('reset\n', 'reset', '--delete-tunnel')), /DNS records remain/);
    assert.ok(!fs.existsSync(setup) && !fs.existsSync(config) && !fs.existsSync(record));
    assert.equal(fs.readFileSync(dns, 'utf8'), 'spar.example.com');
    assert.equal(fs.readFileSync(unrelated, 'utf8'), 'keep');
    pass(run('', 'reset'));
    const withWrite = pass(run('spar.example.com\n1\nyes\n', 'setup'));
    assert.match(withWrite, /Checkpoint writing is allowed/);
    pass(command('', __filename, '--session', '--write'));
    // Reset deletes the cloudflared config only if it still holds exactly what SPAR wrote.
    fs.writeFileSync(config, 'tunnel: someone-else\n', { mode: 0o600 });
    assert.match(pass(run('reset\n', 'reset')), /did not write its current contents/);
    assert.equal(fs.readFileSync(config, 'utf8'), 'tunnel: someone-else\n');
    fs.rmSync(config);
    assert.ok(fs.existsSync(record), 'default reset preserves the Cloudflare tunnel');
    assert.equal(fs.readFileSync(dns, 'utf8'), 'spar.example.com');
    ok('private reset requires confirmation and preserves DNS and unrelated files');

    const tailscaleStatus = path.join(home, 'tailscale-status');
    const serve = path.join(home, 'serve-config');
    const hostname = 'spar.test-tailnet.ts.net';
    const caps = { https: [], funnel: [], 'https://tailscale.com/cap/funnel-ports?ports=443,8443,10000': [] };
    const status = { BackendState: 'Running', Self: { DNSName: hostname + '.', CapMap: caps }, CertDomains: [hostname] };
    const writeStatus = value => fs.writeFileSync(tailscaleStatus, JSON.stringify(value));
    const noTailscale = path.join(home, 'no-tailscale');
    fs.writeFileSync(noTailscale, '');
    fail(run('', 'setup', '--tailscale'), /Install the official Tailscale CLI/);
    fs.unlinkSync(noTailscale);
    writeStatus({ BackendState: 'NeedsLogin' });
    fail(run('', 'setup', '--tailscale'), /sign in to your tailnet/);
    writeStatus({ ...status, CertDomains: [] });
    fail(run('', 'setup', '--tailscale'), /HTTPS certificates are unavailable/);
    writeStatus({ ...status, Self: { ...status.Self, CapMap: { https: [] } } });
    fail(run('', 'setup', '--tailscale'), /grant the funnel node attribute/);
    writeStatus(status);
    const unrelatedRoutes = { TCP: { 8443: { TCPForward: '127.0.0.1:8080' } } };
    fs.writeFileSync(serve, JSON.stringify(unrelatedRoutes));
    const funnelSetup = pass(run('1\n\n', 'setup', '--tailscale'));
    assert.match(funnelSetup, /Synthetic HTTPS verification passed/);
    assert.match(funnelSetup, /One project selected/);
    assert.ok(!fs.existsSync(config));
    fail(run('', 'setup', '--tailscale', '--all-projects'), /reset first/);
    const conflict = { Foreground: { other: { Web: {
      [hostname + ':8443']: { Handlers: { '/': { Proxy: 'http://127.0.0.1:8787' } } }
    } } } };
    fs.writeFileSync(serve, JSON.stringify(conflict));
    fail(run('', 'start', '--private'), /already uses HTTPS port 443 or local port 8787/);
    fs.writeFileSync(serve, JSON.stringify({ TCP: { 443: { HTTPS: true } } }));
    fail(run('', 'start', '--private'), /already uses HTTPS port 443/);
    fs.writeFileSync(serve, JSON.stringify(unrelatedRoutes));
    writeStatus({ ...status, Self: { DNSName: 'renamed.test-tailnet.ts.net.' } });
    fail(run('', 'start', '--private'), /DNS name changed/);
    writeStatus(status);
    const single = pass(command('', __filename, '--session'));
    assert.match(single, /Tailscale Funnel is ready/);
    assert.match(single, /Private MCP listening at https:\/\/spar.test-tailnet.ts.net\/mcp/);
    fail(run('reset\n', 'reset', '--delete-tunnel'), /foreground session/);
    pass(run('reset\n', 'reset'));
    assert.deepEqual(JSON.parse(fs.readFileSync(serve)), unrelatedRoutes);
    assert.ok(fs.existsSync(record), 'Funnel reset preserves the unrelated Cloudflare tunnel');
    const all = pass(run('\n', 'setup', '--tailscale', '--all-projects'));
    assert.match(all, /All projects and global history selected/);
    const allSession = pass(command('', __filename, '--session'));
    assert.match(allSession, /Global history access granted/);
    const funnelCalls = fs.readFileSync(path.join(home, 'tailscale-log'), 'utf8');
    assert.equal(funnelCalls.match(/^funnel --bg=false/gm).length, 4);
    assert.equal(funnelCalls.match(/^stopped$/gm).length, 4);
    assert.doesNotMatch(funnelCalls, /(?:reset| off| login)/);
    ok('Funnel preflight, conflict checks, foreground cleanup, private OAuth, project and global grants');

  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}

if (require.main === module) {
  if (process.argv[2] === '--session') privateSession(process.argv.includes('--write')).catch(error => { console.error(error); process.exitCode = 1; });
  else testPrivate();
}
module.exports = testPrivate;
