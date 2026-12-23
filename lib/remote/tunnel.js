'use strict';
const { clean } = require('../clean');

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
const { IS_WIN, killTree } = require('../run');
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
      running.child?.stdout?.setEncoding('utf8').on('data', text => process.stdout.write(clean(text)));
      running.child?.stderr?.setEncoding('utf8').on('data', text => process.stderr.write(clean(text)));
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

// The tunnel runs in its own process group, so a signal from the terminal no longer reaches it.
// Each of these ends a foreground command, and spar stops the tunnel for every one of them.
const stopSignals = ['SIGINT', 'SIGTERM', 'SIGHUP', ...(IS_WIN ? [] : ['SIGQUIT'])];

// Signals the tunnel together with anything it started. A launcher script or shim would otherwise
// end alone and leave the real client, and the public route, running.
function signalTunnel(child, name, wait) {
  if (!child.pid) return child.kill(name);
  if (IS_WIN) return killTree(child, wait);
  try { process.kill(-child.pid, name); }
  catch { child.kill(name); }
}

// Whether anything is left in the tunnel's process group. Signal 0 only asks.
function groupAlive(child) {
  if (IS_WIN || !child.pid) return false;
  try { process.kill(-child.pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

// Resolves when the child is gone. A child that never started (a missing binary, say) reports
// 'error', and Node does not promise a 'close' after it, so waiting for 'close' alone could hang.
function ended(child) {
  return new Promise(resolve => {
    child.once('close', resolve);
    child.on('error', () => { if (child.pid === undefined) resolve(); });
  });
}

function tunnelLifecycle(child, onExit) {
  // Set once the tunnel and everything it started are gone. Nothing is signalled after that: the
  // child has been reaped by then, so its group ID may belong to other processes.
  let gone = false;
  let closing;
  let failedToStart = false;
  const sweep = wait => {
    if (!gone && (!child.pid || IS_WIN || groupAlive(child))) signalTunnel(child, 'SIGKILL', wait);
  };
  const atExit = () => sweep(true);
  const finish = () => { gone = true; process.off('exit', atExit); };
  // For an exit that skips the closer below, such as an uncaught error.
  process.once('exit', atExit);
  const closed = ended(child);
  child.on('error', () => {
    if (child.pid !== undefined) return;
    failedToStart = true;
    finish();
  });
  child.once('close', () => {
    // A tunnel that ends on its own takes what it started with it. During a stop, what it
    // started keeps the rest of its grace period, and the closer below waits for it.
    if (!closing) { sweep(); finish(); }
    if (!failedToStart) onExit?.();
  });
  const close = () => closing ??= (async () => {
    if (gone) return;
    signalTunnel(child, 'SIGTERM');
    const deadline = Date.now() + 1500;
    const timer = setTimeout(sweep, 1500);
    try { await closed; } finally { clearTimeout(timer); }
    // A launcher ends at once. The client it started may still be shutting down.
    while (groupAlive(child)) {
      if (Date.now() >= deadline) { sweep(); break; }
      await delay(25);
    }
    finish();
  })();
  return { closed, close };
}

async function launchQuick(local, onExit, signal) {
  // Already stopped: no cloudflared is started just to be torn down.
  if (signal.aborted) throw new Error('Quick tunnel stopped.');
  const child = spawn('cloudflared', ['tunnel', '--url', local, '--config', process.platform === 'win32' ? 'NUL' : '/dev/null'],
    { env: cloudflaredEnv(), stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, detached: !IS_WIN });
  const { close } = tunnelLifecycle(child);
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
    if (child.exitCode !== null || child.signalCode) throw new Error('Cloudflare quick tunnel exited.');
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
  const child = spawn(file, args, { env: cloudflaredEnv(), stdio: 'ignore', windowsHide: true, detached: !IS_WIN });
  const { closed, close } = tunnelLifecycle(child, onExit);
  try { await once(child, 'spawn'); }
  catch {
    await closed;
    throw new Error('Could not start the tunnel. Check the installation and run spar remote doctor.');
  }
  if (setup.provider !== 'tailscale') return close;
  let verifiedClose;
  return () => verifiedClose ??= (async () => {
    await close();
    for (let attempt = 0; ; attempt++) {
      try { await funnel.checkFree(file, setup.port); break; }
      catch (error) {
        if (attempt === 4) throw new Error('Could not verify Funnel teardown. Check tailscale serve status --json.', { cause: error });
        await delay(200);
      }
    }
  })();
}

// Waits before each restart: 1 s, 2 s, 5 s, 15 s, 30 s, then every 60 s, without limit.
const restartSchedule = [1000, 2000, 5000, 15_000, 30_000, 60_000];
// A tunnel that stays up this long starts the schedule over.
const stableAfter = 5 * 60_000;

// Restarts a tunnel that ends on its own while spar remote runs. The caller reports each exit with
// exited(). launch(signal) does the checks and starts the tunnel, and throws if it cannot. An attempt
// that fails is retried on the same schedule. Nothing runs after signal aborts (a deliberate stop).
function superviseTunnel({ label, launch, log, update, signal, schedule = restartSchedule, stable = stableAfter,
  sleep = (ms, abort) => delay(ms, undefined, { signal: abort }), now = Date.now }) {
  let attempt = 0;
  let restarts = 0;
  let upSince = now();
  let downSince = null;
  let nextRetry = null;
  let failed = false;
  let lostDuring = false;
  let attemptAbort;
  let running;
  const publish = tunnel => update({
    tunnel, tunnel_down_since: downSince === null ? null : new Date(downSince).toISOString(),
    tunnel_restarts: restarts, next_tunnel_retry_at: nextRetry === null ? null : new Date(nextRetry).toISOString()
  });
  async function recover() {
    downSince = now();
    failed = false;
    if (downSince - upSince >= stable) attempt = 0;
    let reason = '';
    try {
      while (!signal.aborted) {
        const wait = schedule[Math.min(attempt, schedule.length - 1)];
        attempt++;
        nextRetry = now() + wait;
        publish(failed ? 'down' : 'restarting');
        log('spar remote: ' + label + ' stopped; restarting (attempt ' + attempt + ', next try in ' +
          Math.round(wait / 1000) + ' s).' + reason);
        try { await sleep(wait, signal); } catch { return; }
        if (signal.aborted) return;
        attemptAbort = new AbortController();
        lostDuring = false;
        nextRetry = null;
        publish('restarting');
        try {
          await launch(AbortSignal.any([signal, attemptAbort.signal]));
          if (lostDuring) throw new Error('It ended again at once.');
          restarts++;
          upSince = now();
          downSince = null;
          log('spar remote: ' + label + ' is back.');
          publish('up');
          return;
        } catch (error) {
          if (signal.aborted) return;
          failed = true;
          reason = ' Last problem: ' + (error?.message ?? 'unknown');
        }
      }
    } finally { running = undefined; }
  }
  return {
    started: () => publish('up'),
    exited() {
      if (signal.aborted) return;
      if (running) {
        lostDuring = true;
        attemptAbort?.abort();
        return;
      }
      running = recover();
    },
    idle: () => running ?? Promise.resolve()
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
  const { closeTerminal } = require('../hangup');
  for (const name of stopSignals) process.on(name, cancel);
  if (process.platform !== 'win32') process.on('SIGHUP', closeTerminal);
  try { return await work(ask, signal); }
  finally {
    for (const name of stopSignals) process.off(name, cancel);
    if (process.platform !== 'win32') process.off('SIGHUP', closeTerminal);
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

module.exports = { launchQuick, setupPrivate, validateSetup, checkFiles, checkTunnel, launchTunnel, superviseTunnel, stopSignals, verifyPublic, probe, version, findTunnel, reset };
