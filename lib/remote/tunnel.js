'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const { once } = require('node:events');
const readline = require('node:readline/promises');
const funnel = require('./funnel');
const { openHub } = require('../hub/store');
const { displayClientString } = require('./state');

const exec = promisify(execFile);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const tunnelName = /^spar-[a-f0-9]{12}$/;
const hostname = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const metadata = '/.well-known/oauth-authorization-server';
const resource = '/.well-known/oauth-protected-resource/mcp';
const badOrigin = 'https://spar-verification.invalid';

function exists(file) {
  try { return fs.statSync(file).isFile(); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function cloudflaredEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^TUNNEL_/i.test(key)));
}

async function command(args, message, { timeout = 30_000, signal, show = false } = {}) {
  try {
    const running = exec('cloudflared', args, { timeout, signal, env: cloudflaredEnv(), windowsHide: true });
    // Login prints the URL the owner needs if the browser does not open.
    if (show) {
      running.child?.stdout?.pipe(process.stdout);
      running.child?.stderr?.pipe(process.stderr);
    }
    return await running;
  } catch {
    signal?.throwIfAborted();
    throw new Error(message);
  }
}

async function version() {
  const install = { darwin: 'brew install cloudflared', win32: 'winget install --id Cloudflare.cloudflared' };
  const { stdout, stderr } = await command(['--version'], 'Install cloudflared and retry. Run ' +
    (install[process.platform] ?? 'sudo apt-get install cloudflared after adding the official Cloudflare package repository') +
    '. See https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/');
  const number = /\b(\d{4}\.\d+\.\d+)\b/.exec(stdout + stderr)?.[1];
  if (!number) throw new Error('Could not read the cloudflared version. Install the official CLI.');
  return number;
}

function originCert() {
  return ['.cloudflared', '.cloudflare-warp', 'cloudflare-warp'].map(dir => path.join(os.homedir(), dir, 'cert.pem'))
    .concat(['/etc/cloudflared/cert.pem', '/usr/local/etc/cloudflared/cert.pem'])
    .find(exists);
}

function named(args, message, signal) {
  const cert = originCert();
  if (!cert) throw new Error('Cloudflare login is missing. Run spar remote setup.');
  return command(['tunnel', '--origincert', cert, ...args], message, { signal });
}

async function findTunnel(name, signal) {
  const { stdout } = await named(['list', '--name', name, '--output', 'json'],
    'Could not list Cloudflare tunnels. Check your cloudflared login and network.', signal);
  let list;
  // cloudflared can print null for an empty list.
  try { list = JSON.parse(stdout) ?? []; } catch { /* reported below */ }
  if (!Array.isArray(list)) throw new Error('Could not read the named tunnel list.');
  const matches = list.filter(tunnel => tunnel?.name === name);
  if (matches.length > 1 || (matches.length && !uuid.test(matches[0].id))) {
    throw new Error('Could not identify the named tunnel uniquely.');
  }
  return matches[0]?.id;
}

function tunnelConfig(setup) {
  return {
    tunnel: setup.id, 'credentials-file': setup.credentials,
    ingress: [{ hostname: setup.hostname, service: 'http://127.0.0.1:' + setup.port }, { service: 'http_status:404' }]
  };
}

function validateSetup(setup, port, complete = true) {
  const tailscale = setup?.provider === 'tailscale';
  const transportValid = tailscale ? funnel.validHostname(setup.hostname) :
    setup?.provider === undefined && typeof setup?.hostname === 'string' && hostname.test(setup.hostname) &&
    !/(^|\.)trycloudflare\.com$/.test(setup.hostname) &&
    typeof setup.name === 'string' && tunnelName.test(setup.name) &&
    typeof setup.id === 'string' && uuid.test(setup.id) &&
    typeof setup.credentials === 'string' && path.isAbsolute(setup.credentials) &&
    path.basename(setup.credentials).toLowerCase() === setup.id.toLowerCase() + '.json';
  const selectionValid = setup && (setup.allProjects === true ? setup.project === undefined :
    setup.allProjects === undefined && typeof setup.project === 'string' && setup.project.length > 0);
  if (!transportValid || !Number.isInteger(port) || port < 1 || port > 65535 || setup.port !== port ||
      (complete && (!selectionValid || typeof setup.checkpointWrite !== 'boolean' ||
      typeof setup.hub !== 'string' || !path.isAbsolute(setup.hub) ||
      !/^\d+$/.test(setup.hubIdentity?.dev) || !/^\d+$/.test(setup.hubIdentity?.ino) ||
      setup.verified !== true || (!tailscale && setup.routed !== true)))) {
    throw new Error('Private setup is incomplete or changed. Run spar remote setup, or reset it first.');
  }
  return setup;
}

function checkFiles(store, setup) {
  validateSetup(setup, store.config().port, false);
  if (setup.provider === 'tailscale') return;
  if (!exists(setup.credentials) || store.readTunnel() !== JSON.stringify(tunnelConfig(setup), null, 2) + '\n') {
    throw new Error('The cloudflared config or tunnel credentials path changed. Run spar remote setup or reset.');
  }
}

async function checkTunnel(store, setup) {
  checkFiles(store, setup);
  if (await findTunnel(setup.name) !== setup.id) {
    throw new Error('The named Cloudflare tunnel is missing or changed. Reset and run spar remote setup.');
  }
}

// Resolves when the child is gone. A child that never started (a missing binary, say) reports
// 'error', and Node does not promise a 'close' after it, so waiting for 'close' alone could hang.
function ended(child) {
  return new Promise(resolve => {
    child.once('close', resolve);
    child.on('error', () => { if (child.pid === undefined) resolve(); });
  });
}

async function launchQuick(local, onExit, signal) {
  // Already stopped: no cloudflared is started just to be torn down.
  if (signal.aborted) throw new Error('Quick tunnel stopped.');
  const child = spawn('cloudflared', ['tunnel', '--url', local, '--config', process.platform === 'win32' ? 'NUL' : '/dev/null'],
    { env: cloudflaredEnv(), stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  const closed = ended(child);
  const close = async () => {
    child.kill();
    const timer = setTimeout(() => child.kill('SIGKILL'), 1500);
    try { await closed; } finally { clearTimeout(timer); }
  };
  let timer;
  let abort;
  try {
    const origin = await new Promise((resolve, reject) => {
      abort = () => reject(new Error('Quick tunnel stopped.'));
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      timer = setTimeout(() => reject(new Error('Cloudflare did not return a quick tunnel URL.')), 30_000);
      child.once('error', () => reject(new Error('Could not start cloudflared.')));
      child.once('close', () => reject(new Error('Cloudflare quick tunnel exited.')));
      let output = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => {
        output = (output + chunk).slice(-8192);
        const url = output.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com(?=[\s|])/);
        if (url) resolve(url[0]);
      });
    });
    if (child.exitCode !== null) throw new Error('Cloudflare quick tunnel exited.');
    child.once('close', onExit);
    return { origin, close };
  } catch (error) {
    await close();
    throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}

async function launchTunnel(store, setup, onExit, signal) {
  let file = 'cloudflared';
  let args = ['tunnel', '--config', store.tunnelFile, 'run'];
  if (setup.provider === 'tailscale') {
    ({ file } = await funnel.inspect(setup.hostname, signal));
    await funnel.checkFree(file, setup.port, signal);
    args = ['funnel', '--bg=false', '--https=443', 'http://127.0.0.1:' + setup.port];
  }
  signal?.throwIfAborted();
  const tailscale = setup.provider === 'tailscale';
  const grouped = tailscale && process.platform !== 'win32';
  const child = spawn(file, args, { env: cloudflaredEnv(), stdio: 'ignore', windowsHide: true, detached: grouped });
  const closed = ended(child);
  try { await once(child, 'spawn'); }
  catch {
    await closed;
    throw new Error('Could not start the tunnel. Check the installation and run spar remote doctor.');
  }
  // Watched only once it has started, so a tunnel that never started is not reported as one that exited.
  child.once('close', onExit);
  function sendSignal(kind) {
    if (!grouped || !child.pid) return child.kill(kind);
    try { return process.kill(-child.pid, kind); }
    catch (error) {
      if (error.code === 'ESRCH') return false;
      throw error;
    }
  }
  return async () => {
    sendSignal('SIGTERM');
    const timer = setTimeout(() => sendSignal('SIGKILL'), 1500);
    try {
      await closed;
      // The leader can close before a descendant in the same group.
      if (grouped && child.pid) sendSignal('SIGKILL');
    } finally {
      clearTimeout(timer);
    }
    if (tailscale) {
      for (let attempt = 0; ; attempt++) {
        try { await funnel.checkFree(file, setup.port); break; }
        catch (error) {
          if (attempt === 4) throw new Error('Could not verify Funnel teardown. Check tailscale serve status --json.', { cause: error });
          await delay(200);
        }
      }
    }
  };
}

async function probe(base, issuer, run, signal, { fetcher = fetch, mcpChecks = true } = {}) {
  const request = (route, options) => fetcher(base + route, {
    ...options, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(2500)])
  });
  try {
    const discovery = await request(metadata);
    const protectedResource = await request(resource);
    if (discovery.status !== 200 || protectedResource.status !== 200 ||
        discovery.headers.get('spar-activation') !== run || protectedResource.headers.get('spar-activation') !== run) return false;
    const oauth = await discovery.json();
    const target = await protectedResource.json();
    if (oauth.issuer !== issuer || oauth.authorization_endpoint !== issuer + '/authorize' ||
        oauth.token_endpoint !== issuer + '/token' || oauth.registration_endpoint !== issuer + '/register' ||
        !oauth.code_challenge_methods_supported?.includes('S256') || target.resource !== issuer + '/mcp' ||
        target.authorization_servers?.length !== 1 || target.authorization_servers[0] !== issuer) return false;
    if (!mcpChecks) return true;
    const anon = await request('/mcp', { method: 'POST' });
    const wrong = await request('/mcp', { method: 'POST', headers: { Origin: badOrigin } });
    await anon.body?.cancel();
    await wrong.body?.cancel();
    return anon.status === 401 && wrong.status === 403;
  } catch { return false; }
}

async function verifyPublic(issuer, run, signal) {
  const deadline = Date.now() + 45_000;
  while (!signal.aborted && Date.now() < deadline) {
    if (await probe(issuer, issuer, run, signal)) return;
    await delay(500, undefined, { signal });
  }
  throw new Error('Public verification failed. Check the DNS route, tunnel status and HTTPS for the selected hostname.');
}

async function ownerOperation(work) {
  const controller = new AbortController();
  const signal = controller.signal;
  const cancel = () => controller.abort(new Error('Private remote operation cancelled.'));
  let input;
  let lines;
  const ask = async question => {
    signal.throwIfAborted();
    console.log(question);
    if (!input) {
      input = readline.createInterface({ input: process.stdin, terminal: false });
      lines = input[Symbol.asyncIterator]();
      signal.addEventListener('abort', () => input.close(), { once: true });
    }
    const { value } = await lines.next();
    signal.throwIfAborted();
    if (value === undefined) throw new Error('Setup needs an answer from the owner.');
    return value.trim();
  };
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  try { return await work(ask, signal); }
  finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
    input?.close();
  }
}

async function checkPort(port) {
  const server = require('./bridge').loopbackServer();
  try {
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    await new Promise(resolve => server.close(resolve));
  } catch { throw new Error('Free the local port ' + port + ' and retry.'); }
}

async function setupPrivate(store, verify, { tailscale, allProjects } = {}) {
  console.log('Node ' + process.versions.node + ' is ready.');
  store.init();
  await ownerOperation((ask, signal) => store.lockAsync(async () => {
    const { port } = store.config();
    const saved = store.setup();
    if (saved && (Boolean(tailscale) !== (saved.provider === 'tailscale') || saved.port !== port ||
        (allProjects && saved.project))) throw new Error('Setup changed. Run spar remote reset first.');
    if (!port) throw new Error('Private setup requires a fixed local port.');
    let setup;
    if (tailscale) {
      const { file, hostname } = await funnel.inspect(saved?.hostname, signal);
      await funnel.checkFree(file, port, signal);
      console.log('Tailscale Funnel is ready for ' + hostname + '.');
      setup = saved ?? { provider: 'tailscale', port, hostname };
      store.saveSetup(setup);
    } else {
      console.log('cloudflared ' + await version() + ' is ready.');
    }
    console.log('Remote configuration is ready.');
    await checkPort(port);
    signal.throwIfAborted();
    console.log('Local port ' + port + ' is free.');

    if (!tailscale) setup = await setupCloudflare(store, saved, port, ask, signal);
    if (!setup.verified) {
      await verify(setup, signal);
      signal.throwIfAborted();
      setup.verified = true;
      store.saveSetup(setup);
    }
    console.log('Synthetic HTTPS verification passed.');
    if (!setup.project && !setup.allProjects) {
      const dir = store.realLocation();
      const db = openHub(dir);
      try {
        let project;
        if (!allProjects) {
          const projects = db.prepare('SELECT id, name FROM projects ORDER BY name, id').all();
          for (const [index, project] of projects.entries()) {
            console.log((index + 1) + '. ' + displayClientString(project.name, 120));
          }
          const answer = await ask('Choose one project by number, or press Enter for none.');
          if (!answer) { console.log('No project selected. Run spar remote setup again to finish.'); return; }
          if (!/^[1-9]\d*$/.test(answer) || !projects[Number(answer) - 1]) throw new Error('Choose a listed project number.');
          project = projects[Number(answer) - 1].id;
        }
        const scope = allProjects ? 'all projects' : 'this project';
        const write = (await ask('Allow checkpoint writing for ' + scope + '? Type yes to allow, or press Enter for no.')).toLowerCase();
        if (!['', 'no', 'yes'].includes(write)) throw new Error('Answer yes or no for checkpoint writing.');
        if (allProjects) setup.allProjects = true;
        else setup.project = project;
        setup.checkpointWrite = write === 'yes';
        setup.hub = dir;
        setup.hubIdentity = store.realIdentity(dir);
        store.saveSetup(setup);
      } finally { db.close(); }
    }
    console.log((setup.allProjects ? 'All projects and global history selected. ' : 'One project selected. ') +
      'Checkpoint writing is ' + (setup.checkpointWrite ? 'allowed.' : 'off.'));
    console.log('Start with spar remote start --private.');
    console.log('Connector URL: https://' + setup.hostname + '/mcp');
    console.log('Claude: Settings, Connectors, Add custom connector. Paste the connector URL.');
    console.log('ChatGPT: Plugins, +, Add custom MCP server. Paste the connector URL.');
    console.log('Check spar remote pending, then run spar remote approve <id> and select Continue in the browser.');
    console.log('Use spar remote grant <client-id> <project> to grant project access.');
    if (setup.allProjects) console.log('Use spar remote grant <client-id> global to grant global history access.');
  }, 'private-setup'));
}

async function setupCloudflare(store, saved, port, ask, signal) {
  if (!originCert()) {
    console.log('Complete Cloudflare login in your browser.');
    await command(['tunnel', 'login'], 'Cloudflare login failed. Run cloudflared tunnel login and try again.', { timeout: 300_000, signal, show: true });
    if (!originCert()) throw new Error('Cloudflare did not save an origin certificate.');
  }
  console.log('Cloudflare login is ready.');

  const setup = saved ?? { port, name: 'spar-' + randomBytes(6).toString('hex') };
  if (setup.port !== port || !tunnelName.test(setup.name)) throw new Error('Setup changed. Run spar remote reset first.');
  if (!setup.hostname) {
    setup.hostname = (await ask('Enter a hostname on a domain you manage in Cloudflare, such as spar.example.com.')).toLowerCase();
    if (!hostname.test(setup.hostname)) throw new Error('Enter a valid hostname without a scheme, port or path.');
    if (/(^|\.)trycloudflare\.com$/.test(setup.hostname)) {
      throw new Error('Enter a stable hostname you control. Private mode requires a named tunnel.');
    }
    store.saveSetup(setup);
  }
  if (!hostname.test(setup.hostname)) throw new Error('Stored hostname is invalid. Run spar remote reset.');
  console.log('Hostname ' + setup.hostname + ' is ready.');

  const existing = await findTunnel(setup.name, signal);
  if (setup.id && existing !== setup.id) throw new Error('The named tunnel changed. Run spar remote reset.');
  if (!setup.id) {
    if (existing) {
      setup.id = existing;
      // Recover an interrupted creation using cloudflared's standard credential filename.
      setup.credentials = path.join(path.dirname(originCert()), existing + '.json');
    } else {
      const { stdout, stderr } = await named(['create', setup.name], 'Could not create the named tunnel.', signal);
      const output = stdout + '\n' + stderr;
      setup.id = /created tunnel .* with id ([a-f0-9-]+)/i.exec(output)?.[1];
      setup.credentials = /credentials written to (.+?\.json)(?=\s|\.|$)/i.exec(output)?.[1];
      setup.created = true;
    }
    validateSetup(setup, port, false);
    store.saveSetup(setup);
  }
  if (!exists(setup.credentials)) throw new Error('The local credentials file for the named tunnel is missing.');
  console.log('Named tunnel ' + setup.name + ' is ready.');

  // Pin the flag so a user's Cloudflare defaults cannot replace a DNS record.
  if (!setup.routed) {
    const { stdout, stderr } = await named(['route', 'dns', '--overwrite-dns=false', setup.id, setup.hostname],
      'Could not route the hostname. Check that it is in your Cloudflare account and has no conflicting DNS record. ' +
      'SPAR will not replace a record. Resolve it and run setup again, or run spar remote reset to choose another hostname.', signal);
    // Cloudflared can report a zone-qualified name different from the requested host.
    const output = stdout + '\n' + stderr;
    const routed = /Added CNAME ([a-z0-9.-]+) which will route to this tunnel|\b([a-z0-9.-]+) (?:is already configured to route to your tunnel|updated to route to your tunnel)/i.exec(output);
    const reported = (routed?.[1] ?? routed?.[2])?.toLowerCase().replace(/\.$/, '');
    if (reported && reported !== setup.hostname) {
      throw new Error('Cloudflared routed a different hostname than ' + setup.hostname + '. Check ' +
        displayClientString(reported, 253) + ' in Cloudflare and run spar remote reset to choose a hostname for the logged-in zone.');
    }
    setup.routed = true;
    store.saveSetup(setup);
  }
  console.log('DNS route for ' + setup.hostname + ' is recorded.');
  if (store.readTunnel() === undefined) {
    store.writeTunnel(tunnelConfig(setup));
    setup.tunnelSha256 = store.setup().tunnelSha256;
  }
  checkFiles(store, setup);
  console.log('Private cloudflared configuration is ready.');

  return setup;
}

async function reset(store, deleteTunnel, isRunning) {
  const setup = store.setup();
  if (!setup) {
    // With no private setup, the approved runs-only connections are still SPAR's to remove.
    if (deleteTunnel || !store.hasRunsClients()) { console.log('No private setup to reset.'); return; }
    await ownerOperation(async ask => {
      if (await ask('Type reset to remove the approved runs-only connections.') !== 'reset') { console.log('Reset cancelled.'); return; }
      await store.lockAsync(() => store.lockAsync(async () => {
        if (isRunning(store.state())) throw new Error('Run spar remote stop before resetting.');
        // The owner agreed to remove runs-only connections. A private setup made since then stays.
        if (store.setup()) throw new Error('Private setup changed. Run reset again.');
        store.resetSetup();
        console.log('Runs-only connections removed.');
      }, 'activation'), 'private-setup');
    });
    return;
  }
  if (deleteTunnel && setup.provider === 'tailscale') throw new Error('Funnel uses a foreground session. Run spar remote reset.');
  await ownerOperation(async (ask, signal) => {
    const answer = await ask(deleteTunnel
      ? 'Type reset to remove SPAR private setup and delete the SPAR-created tunnel.'
      : 'Type reset to remove SPAR private setup.');
    if (answer !== 'reset') { console.log('Reset cancelled.'); return; }
    await store.lockAsync(() => store.lockAsync(async () => {
      if (isRunning(store.state())) throw new Error('Run spar remote stop before resetting.');
      if (JSON.stringify(store.setup()) !== JSON.stringify(setup)) throw new Error('Private setup changed. Run reset again.');
      if (deleteTunnel) {
        if (!setup.created || !tunnelName.test(setup.name) || !uuid.test(setup.id)) {
          throw new Error('Only a tunnel created by this setup can be deleted.');
        }
        const existing = await findTunnel(setup.name, signal);
        if (existing && existing !== setup.id) throw new Error('The named tunnel changed. Reset without deleting it.');
        if (existing) await named(['delete', setup.id], 'Could not delete the SPAR tunnel. Check for running connectors.', signal);
      }
      store.resetSetup();
      console.log(setup.provider === 'tailscale' ? 'SPAR private setup removed.' :
        'SPAR private setup removed. DNS records remain in Cloudflare.');
    }, 'activation'), 'private-setup');
  });
}

module.exports = { launchQuick, setupPrivate, validateSetup, checkFiles, checkTunnel, launchTunnel, verifyPublic, probe, version, findTunnel, reset };
