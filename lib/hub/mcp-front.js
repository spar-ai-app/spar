'use strict';
const { clean, json } = require('../clean');

// spar mcp runs as a small front process that forwards stdio to a worker running the real server
// (lib/hub/mcp.js). Before it forwards a request, the front checks whether the installed code
// changed since the worker started. Ordinary updates wait for two matching checks and an idle
// worker. A worker reporting a newer hub can drain its runs after the swap. The front replays
// initialize on the replacement and tells the client to read the tool list again.
// A replacement that upgrades its data first may take long. The old worker serves meanwhile, and the
// new one takes over between two requests, when the old one owes no answer and owns no run. With no old
// worker the front answers initialize and tools/list itself and says that spar is upgrading.
// The front itself stays the same for the whole session, so keep it small: its own bugs and the
// IPC message shapes (ready, stale, retire, retiring, stop, runs, requestCancelled) and the upgrade pipe
// last until the app restarts.

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { splitLines } = require('./lines');
// Loaded now, not when first needed: a file read after an install would be the new one among old ones.
const {
  envMs, defaultStartTimeout, defaultUpgradeTimeout, healthyAfter, retryRecord, startDeadline, readUpgrades,
  safeText, diagnosis, afterCutLine, keepOutput
} = require('./front-common');
const { openHub, addAccount, restarting: hubRestarting } = require('./store');

const installRoot = path.resolve(__dirname, '..', '..');

// Only code and data files count, so a .DS_Store or an editor swap file does not start a reload.
const codeFile = name => /\.(?:js|json)$/i.test(name);

// Fingerprint the paths, contents and file metadata so a changed file with an older timestamp still counts.
function installStamp(root = installRoot) {
  let version = '';
  try { version = String(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version); }
  catch { /* an unreadable package.json still has an mtime below */ }
  const files = createHash('sha256');
  const note = file => {
    try {
      const { size, mtimeMs, ctimeMs } = fs.statSync(file);
      files.update(JSON.stringify([file, size, mtimeMs, ctimeMs]));
      files.update(fs.readFileSync(file));
    } catch { /* removed meanwhile */ }
  };
  const walk = dir => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile() && codeFile(entry.name)) note(file);
    }
  };
  note(path.join(root, 'package.json'));
  walk(path.join(root, 'bin'));
  walk(path.join(root, 'lib'));
  return `${version}:${files.digest('hex')}`;
}

// The worker is the installed bin/spar.js run by the same Node with the same flags (for example
// --experimental-sqlite). No shell is involved, so spaces and backslashes in paths are safe.
function workerCommand(root, argv, { execPath = process.execPath, execArgv = process.execArgv, pathApi = path } = {}) {
  return { file: execPath, args: [...execArgv.filter(arg => !/^--inspect/.test(arg)), pathApi.join(root, 'bin', 'spar.js'), 'mcp', ...argv] };
}

const serverStopped = 'The spar server stopped before it answered. Try again.';
const serverGone = 'The spar server stopped. Restart the app to reconnect.';
const stopAfter = 5000; // after the client leaves, a worker gets this long before it is told to stop
const killAfter = 3000; // and this long after a stop before it is killed
const retiredFor = 60 * 1000; // grace period before checking a retired worker
const runsWait = 2000; // how long the front waits for a worker to report its runs
const takeOverAfter = 2000; // a first worker still upgrading after this long is answered for
const upgradingText = 'spar is upgrading your history, try again in a minute.';

async function runFront(argv, { root = installRoot } = {}) {
  const direct = () => require('./mcp').runMcp(argv);
  // A recall server lives for one match, and a worker is already the real server.
  if (process.env.SPAR_MCP_WORKER === '1') {
    try { return await direct(); }
    catch (error) {
      if (error.code !== 'SPAR_HUB_NEWER' || !process.connected) throw error;
      process.send({ type: 'stale' });
      return 2;
    }
  }
  if (process.env.SPAR_MCP_NO_RELOAD === '1' ||
      argv.some(arg => ['--help', '-h'].includes(arg) || /^--(?:recall|project-id)(?:=|$)/.test(arg))) return direct();
  const updateError = { code: -32001, message: hubRestarting };
  const checkEvery = envMs('SPAR_MCP_CHECK_MS', 3000);
  const startTimeout = envMs('SPAR_MCP_START_MS', defaultStartTimeout, 100);
  const upgradeTimeout = Math.min(envMs('SPAR_MCP_UPGRADE_MS', defaultUpgradeTimeout, 100), 2 ** 31 - 1);
  const retry = retryRecord(() => Date.now());
  const workers = new Set();
  let current;
  let restarts = 0;
  let lastRestart = 0;
  let broken = false;
  let brokenStamp; // the install that was running when the front gave up
  let shuttingDown = false;
  let exitCode = 0;
  let initLine; // the client's initialize request, replayed to each new worker
  let initializedLine; // the client's notifications/initialized
  let pendingInit; // { worker, key, line } while the client's own initialize is in flight
  let lastCheck = 0;
  let seenStamp; // a changed stamp seen once; it must read the same again before a reload
  let reloading = false;
  // A new worker that is starting, or has started and waits for a moment to take over.
  let launching; // { kind: 'reload' | 'recover' | 'revive' | 'first', stamp, worker, done, finished }
  let listed; // what the front says for a first worker that is not ready: initialize and the tools
  let restarting;
  let stopInput;
  let inputEnded = false;

  const say = text => process.stderr.write(`spar: ${clean(text)}\n`);

  // A slow client pauses the workers' output, and a slow worker pauses the client's input, so the
  // front never buffers without limit.
  let clientBlocked = false;
  const toClient = line => {
    if (process.stdout.write(line + '\n') || clientBlocked) return;
    clientBlocked = true;
    for (const worker of workers) worker.child.stdout.pause();
    process.stdout.once('drain', () => {
      clientBlocked = false;
      for (const worker of workers) worker.child.stdout.resume();
    });
  };
  let inputBlocked = false;
  const toWorker = (worker, line) => {
    if (worker.child.stdin.write(line + '\n') || inputBlocked || worker.exited) return;
    inputBlocked = true;
    process.stdin.pause();
    let resumed = false;
    const resume = () => {
      if (resumed) return;
      resumed = true;
      inputBlocked = false;
      if (!shuttingDown && !inputEnded) process.stdin.resume();
    };
    worker.child.stdin.once('drain', resume);
    worker.closed.then(resume);
  };

  function startWorker(stamp = installStamp(root), candidate = false, extra = {}) {
    const { file, args } = workerCommand(root, argv);
    // Another try of an install that did not start keeps no further backup of the data if it fails again.
    const since = retry.since(stamp);
    const child = spawn(file, args, { stdio: ['pipe', 'pipe', candidate ? 'pipe' : 'inherit', 'ipc', 'pipe'], windowsHide: true,
      env: { ...process.env, SPAR_MCP_WORKER: '1', SPAR_MCP_UPGRADE_PIPE: '1',
        ...(since !== undefined && { SPAR_MCP_RETRY_SINCE: String(since) }), ...extra } });
    child.on('error', () => { /* close follows */ });
    // Out of file handles, for example: no pipes, so no worker.
    if (!child.stdin || !child.stdout) {
      try { child.kill('SIGKILL'); } catch { /* it never ran */ }
      throw new Error('The spar server could not be started.');
    }
    const worker = { child, stamp, startedAt: Date.now(), ready: false, version: undefined, pending: new Set(),
      exited: false, discarded: false, stderrTail: '', upgrading: false };
    child.stderr?.setEncoding('utf8').on('data', chunk => {
      chunk = afterCutLine(worker, clean(chunk));
      if (!chunk) return;
      if (worker === current && !worker.discarded) process.stderr.write(chunk);
      else keepOutput(worker, chunk);
    });
    child.stdin.on('error', () => { /* the worker ended; its close is handled */ });
    // The time it has to start. It is longer only while a reported piece of upgrade work runs.
    worker.expired = new Promise(resolve => {
      worker.deadline = startDeadline(startTimeout, upgradeTimeout, overran => { worker.overran = overran; resolve(null); });
    });
    worker.released = new Promise(resolve => { worker.release = resolve; });
    worker.expired.then(() => { if (shuttingDown) forceStop(worker); });
    readUpgrades(child.stdio[4], busy => {
      worker.upgrading = busy;
      worker.deadline.report(busy);
      if (!busy) return;
      worker.release();
    });
    child.on('message', message => {
      if (message?.type === 'ready') {
        worker.ready = true;
        worker.free?.();
        worker.version = message.version;
        // A candidate has until it answered initialize, any other worker until here.
        if (!candidate) worker.deadline.stop();
      } else if (message?.type === 'stale') worker.stale = true;
      else if (message?.type === 'requestCancelled') worker.pending.delete(JSON.stringify(message.id));
      else if (message?.type === 'retiring') worker.onRetiring?.();
      else if (message?.type === 'runs') worker.onRuns?.(Number.isSafeInteger(message.count) ? message.count : Infinity);
    });
    splitLines(child.stdout, line => fromWorker(worker, line));
    worker.closed = new Promise(resolve => child.once('close', code => {
      worker.exited = true;
      worker.deadline.stop();
      workers.delete(worker);
      resolve(code ?? 1);
    }));
    worker.closed.then(code => workerClosed(worker, code));
    if (clientBlocked) child.stdout.pause();
    workers.add(worker);
    return worker;
  }

  // What a worker that did not start wrote to stderr, as one line, so the message has a cause.
  function cause(worker) {
    const line = worker?.stderrTail ? diagnosis(worker.stderrTail) : '';
    return line ? `  ${line}\n` : '';
  }

  function fromWorker(worker, line) {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (worker.internal && message?.id === worker.internal.id && !message.method) return worker.internal.resolve(message);
    if (worker !== current || worker.discarded) return;
    if (message && typeof message === 'object' && Object.hasOwn(message, 'id') && !Object.hasOwn(message, 'method')) {
      const key = JSON.stringify(message.id);
      // Parse and invalid-request errors carry a null ID even when a valid null ID is in flight.
      if (message.id === null && [-32700, -32600].includes(message.error?.code)) {
        toClient(line);
        return;
      }
      if (message.error?.code === updateError.code) worker.stale = true;
      worker.pending.delete(key);
      if (pendingInit?.worker === worker && pendingInit.key === key) {
        if (message.result && typeof message.result === 'object') {
          initLine = pendingInit.line;
          // The front announces tool list changes and reports the version of the code that answers.
          const { capabilities = {}, serverInfo = {} } = message.result;
          message.result.capabilities = { ...capabilities, tools: { ...capabilities.tools, listChanged: true } };
          message.result.serverInfo = { ...serverInfo, version: worker.version ?? serverInfo.version };
          line = JSON.stringify(message);
        }
        pendingInit = undefined;
      }
    }
    toClient(line);
  }

  function workerClosed(worker, code) {
    if (worker.initial && worker === current && !worker.ready && !worker.stale) {
      // The first worker refused to start (a wrong --as, for example). It already said why on
      // stderr, and spar mcp ends with its exit code and nothing on stdout, as it did before.
      exitCode = code || 1;
      broken = true;
      shutdown();
      return;
    }
    // Every request this worker still owed gets an answer, so the client never waits forever.
    const failure = worker.stale ? updateError : { code: -32603, message: serverStopped };
    for (const key of worker.pending) {
      toClient(json({ jsonrpc: '2.0', id: JSON.parse(key), error: failure }));
    }
    worker.pending.clear();
    if (pendingInit?.worker === worker) pendingInit = undefined;
    if (worker !== current || shuttingDown || reloading || launching || broken || worker.stale) return;
    recover();
  }

  function giveUp(stamp, worker) {
    broken = true;
    brokenStamp = stamp;
    say(serverGone);
    process.stderr.write(cause(worker));
  }

  function recover() {
    // Two crashes far apart are not a pattern, so the restart allowance comes back after a while.
    if (Date.now() - lastRestart > healthyAfter) restarts = 0;
    if (restarts >= 1) return giveUp(current.stamp);
    restarts++;
    lastRestart = Date.now();
    say('the spar server stopped; starting it again.');
    restarting = (async () => {
      const stamp = installStamp(root);
      if (retry.never(stamp)) giveUp(stamp);
      else if (initLine) await start('recover', stamp);
      else {
        const fresh = tryStart(stamp);
        if (fresh) current = fresh;
        else giveUp(stamp);
      }
      restarting = undefined;
    })();
  }

  function tryStart(stamp, candidate, extra) {
    try { return startWorker(stamp, candidate, extra); } catch { return null; }
  }

  // Writes one request to a worker the client does not see yet. Its answer, or null when the worker
  // ended or its time was up.
  function ask(worker, line) {
    return new Promise(resolve => {
      const done = value => { worker.internal = undefined; resolve(value); };
      worker.internal = { id: JSON.parse(line).id, resolve: done };
      worker.closed.then(() => done(null));
      worker.expired.then(done);
      worker.child.stdin.write(line + '\n');
    });
  }

  function drop(worker) {
    worker.discarded = true;
    worker.deadline.stop();
    worker.child.stdin.end();
    worker.child.kill('SIGKILL');
  }

  // Follows a new worker until it has answered initialize (written here unless it already was).
  function follow(kind, stamp, worker, answered) {
    const launch = launching = { kind, stamp, worker, done: false };
    reloading = false;
    launch.finished = (worker ? answered : Promise.resolve(null)).then(reply => {
      worker?.deadline.stop();
      launch.done = true;
      if (reply?.result && !worker.exited && !shuttingDown) return;
      if (worker) drop(worker);
      if (launching === launch && !shuttingDown) failed(launch);
    });
    return launch;
  }

  // Starts a worker, replaying the client's initialize, and returns as soon as it is ready or says it is
  // upgrading. A ready one takes over at once if the old one is free.
  async function start(kind, stamp) {
    const worker = tryStart(stamp, true);
    const launch = follow(kind, stamp, worker, worker && ask(worker, initLine));
    if (worker) await Promise.race([launch.finished, worker.released]);
    else await launch.finished;
    if (launch.done) await settle();
  }

  // A new worker did not start.
  function failed(launch) {
    const { kind, stamp, worker } = launch;
    launching = undefined;
    const overran = `the spar server was still updating its data after ${Math.round(upgradeTimeout / 1000)} seconds, so it was ` +
      `stopped${kind === 'reload' && !current.exited ? ' and the running one stays in use' : ''}. ` +
      'It is not tried again until spar is installed again or the app restarts.';
    // The old worker ended meanwhile: that is a crash, and recover() takes it from here.
    if (kind === 'reload' && current.exited) {
      if (worker?.overran) {
        retry.note(stamp, worker);
        say(overran);
      }
      return recover();
    }
    // Newer files landed while it started. They are read next; nothing failed.
    if (kind !== 'first' && installStamp(root) !== stamp) {
      // After a crash that leaves no worker at all, so the newer files are read like after giving up.
      if (kind === 'recover') {
        broken = true;
        brokenStamp = stamp;
      }
      return;
    }
    const first = retry.note(stamp, worker);
    if (kind === 'recover') return giveUp(stamp, worker);
    if (kind === 'first') {
      broken = true;
      brokenStamp = stamp;
    }
    if (worker?.overran) return say(overran);
    if (!first) return;
    if (kind === 'reload' && current.stale) return say(updateError.message);
    say(kind === 'reload' ? 'the updated spar server did not start, so the running one stays in use. It is tried again by itself.'
      : kind === 'first' ? 'the spar server did not start. It is tried again by itself.'
        : 'the updated spar server did not start either. It is tried again by itself.');
    process.stderr.write(cause(worker));
  }

  // Puts a new worker that is ready in place of the old one, unless that one still has work: a run lives
  // in the worker that started it, with its cancel and its players, and an answer it owes would be lost.
  async function settle() {
    const launch = launching;
    if (!launch?.done) return;
    const { kind, worker: fresh } = launch;
    if (!current.exited) {
      if (current.pending.size || pendingInit) return;
      if (!current.stale && await activeRuns(current) > 0) return;
    }
    if (shuttingDown || launching !== launch) return;
    launching = undefined;
    if (fresh.exited) return failed(launch);
    if (initializedLine) fresh.child.stdin.write(initializedLine + '\n');
    const old = current;
    current = fresh;
    if (kind === 'reload') retry.clear();
    else retry.healed(fresh.stamp);
    if (kind === 'reload' || kind === 'revive') restarts = 0;
    broken = false;
    if (!old.exited) retire(old);
    if (kind === 'revive') say('the updated spar server started.');
    if (kind !== 'recover' || fresh.stamp !== old.stamp) notifyToolsChanged();
  }

  // The first worker is still upgrading, or did not start in time, and there is no old one: the front
  // answers the client's initialize, and the worker takes over when it is ready.
  function takeOver(worker) {
    if (shuttingDown || current !== worker || worker.ready || worker.exited || !pendingInit) return;
    const { line } = pendingInit;
    pendingInit = undefined;
    initLine = line;
    worker.pending.delete(JSON.stringify(JSON.parse(line).id));
    // The worker has the request already. Its answer goes to the front, not to the client again. A later
    // request with the same id is the client's own.
    const answered = new Promise(resolve => {
      const done = reply => { worker.internal = undefined; resolve(reply); };
      worker.internal = { id: JSON.parse(line).id, resolve: done };
      worker.closed.then(() => done(null));
      worker.expired.then(done);
    });
    current = { exited: true, absent: true, stamp: worker.stamp, pending: new Set() };
    follow('first', worker.stamp, worker, answered);
    listing().then(found => toClient(json({ jsonrpc: '2.0', id: JSON.parse(line).id, result: found.initialize })));
  }

  function watchFirst(worker) {
    // Resolves when the worker is ready, has ended, or is so slow that the front answers for it.
    worker.answerable = new Promise(resolve => { worker.free = resolve; });
    worker.closed.then(worker.free);
    const slow = () => {
      worker.slow = true;
      takeOver(worker);
      worker.free();
    };
    worker.released.then(() => setTimeout(slow, takeOverAfter).unref());
    worker.expired.then(slow);
  }

  // What the front says for a first worker that is not ready. It is asked of the installed server itself,
  // on an empty hub made for this, so the tools and instructions are the real ones.
  function listing() {
    return listed ??= describe();
  }

  async function describe() {
    let dir, worker;
    try {
      const at = argv.indexOf('--as');
      const label = at >= 0 ? argv[at + 1] : argv.find(arg => arg.startsWith('--as='))?.slice(5) ?? process.env.SPAR_ACCOUNT;
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-mcp-list-'));
      const db = openHub(dir);
      try { addAccount(db, 'local', label); }
      finally { db.close(); }
      worker = startWorker(installStamp(root), true, { SPAR_HUB_DIR: dir, SPAR_MCP_RETRY_SINCE: '' });
      const hello = await ask(worker, initLine);
      const list = await ask(worker, json({ jsonrpc: '2.0', id: 'spar-front-tools', method: 'tools/list' }));
      if (!hello?.result || !list?.result) throw new Error('The tools could not be listed.');
      const { capabilities = {}, serverInfo = {} } = hello.result;
      return {
        initialize: { ...hello.result, capabilities: { ...capabilities, tools: { ...capabilities.tools, listChanged: true } },
          serverInfo: { ...serverInfo, version: worker.version ?? serverInfo.version } },
        tools: list.result.tools
      };
    } catch {
      // The connector still connects. The tools follow with list_changed.
      return { initialize: { protocolVersion: JSON.parse(initLine).params?.protocolVersion,
        capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'spar', version: require('../../package.json').version } }, tools: [] };
    } finally {
      if (worker) {
        drop(worker);
        await worker.closed;
      }
      try { if (dir) fs.rmSync(dir, { recursive: true, force: true }); }
      catch { /* left in the temporary folder */ }
    }
  }

  // A request while no worker can take it: the first one is not ready yet, or the old one ended while the
  // new one upgrades.
  async function answerHere(message, line) {
    const request = typeof message?.method === 'string' && Object.hasOwn(message, 'id');
    const reply = payload => toClient(json({ jsonrpc: '2.0', id: request ? message.id : null, ...payload }));
    if (typeof message?.method !== 'string') {
      return reply({ error: message === undefined ? { code: -32700, message: 'Parse error.' } : { code: -32600, message: 'Invalid request.' } });
    }
    if (!request) {
      if (message.method === 'notifications/initialized') initializedLine = line;
      return;
    }
    if (message.method === 'initialize') return reply({ result: (await listing()).initialize });
    if (message.method === 'tools/list') return reply({ result: { tools: (await listing()).tools } });
    if (message.method === 'ping') return reply({ result: {} });
    if (message.method !== 'tools/call') return reply({ error: { code: -32601, message: 'Method not found.' } });
    if (!launching) return reply({ error: { code: -32603, message: serverGone } });
    reply({ result: { isError: true, content: [{ type: 'text', text: upgradingText }] } });
  }

  // Tells a worker to stop (it cancels its runs), and kills it if it is still there after grace.
  function forceStop(worker, grace = killAfter) {
    if (worker.exited) return;
    if (worker.child.connected) worker.child.send({ type: 'stop' }, () => {});
    worker.child.stdin.end();
    const kill = setTimeout(() => { if (!worker.exited) worker.child.kill('SIGKILL'); }, grace);
    kill.unref();
    worker.closed.then(() => clearTimeout(kill));
  }

  // A stale worker may still own a run. Reap it only once it is idle.
  function retire(worker) {
    worker.discarded = true;
    const reap = async () => {
      if (worker.stale && await activeRuns(worker) > 0 && !worker.exited) {
        limit = setTimeout(reap, retiredFor).unref();
      } else forceStop(worker);
    };
    let limit = setTimeout(reap, retiredFor).unref();
    worker.closed.then(() => clearTimeout(limit));
    let ended = false;
    const end = () => { if (!ended) { ended = true; worker.child.stdin.end(); } };
    if (!worker.child.connected) return end();
    worker.onRetiring = end;
    worker.child.send({ type: 'retire' }, error => { if (error) end(); });
    setTimeout(end, 5000).unref();
  }

  // How many runs a worker owns. No answer in time counts as busy, so the worker is kept.
  function activeRuns(worker) {
    if (worker.exited) return Promise.resolve(0);
    if (!worker.child.connected) return Promise.resolve(Infinity);
    return new Promise(resolve => {
      let settled = false;
      const finish = count => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        worker.onRuns = undefined;
        resolve(count);
      };
      const timer = setTimeout(() => finish(Infinity), runsWait);
      worker.onRuns = finish;
      worker.closed.then(() => finish(0));
      worker.child.send({ type: 'runs' }, error => { if (error) finish(Infinity); });
    });
  }

  function notifyToolsChanged() {
    toClient(json({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }));
  }

  // A stamp that differs from since and read the same on the previous check, or undefined. A
  // half-written update (a git pull in progress, say) changes between checks, so it waits.
  function settledStamp(since) {
    if (Date.now() - lastCheck < checkEvery) return;
    lastCheck = Date.now();
    const stamp = installStamp(root);
    if (stamp === since || retry.held(stamp)) {
      seenStamp = undefined;
      return;
    }
    // A later try of files that did not start needs no second reading.
    if (stamp === retry.stamp()) return stamp;
    if (stamp !== seenStamp) {
      seenStamp = stamp;
      return;
    }
    return stamp;
  }

  async function maybeReload() {
    if (launching) return settle();
    if ((!initLine && !current.stale) || current.pending.size || pendingInit) return;
    // A migration can precede the install or race the initial stamp. Try even an unchanged
    // install once, then at growing pauses until the files differ.
    const stamp = current.stale ? installStamp(root) : settledStamp(current.stamp);
    if (!stamp || retry.held(stamp)) return;
    if (!initLine) {
      // The hub was already ahead during startup. The client owns initialize until it succeeds.
      if (stamp === current.stamp) return;
      const fresh = tryStart(stamp);
      if (!fresh) return;
      if (!current.exited) retire(current);
      current = fresh;
      current.initial = true;
      watchFirst(current);
      return;
    }
    // A run lives in the worker that started it, with its cancel and its players. That worker
    // stays until its runs end unless the hub is too new for it to serve any more calls.
    // Mark the reload before asking, so a worker that dies meanwhile is handled by recover() alone.
    reloading = true;
    const busy = !current.stale && await activeRuns(current) > 0;
    if (busy || shuttingDown || current.exited) {
      reloading = false;
      // workerClosed skipped recovery while the reload was marked, so do it here.
      if (current.exited && !shuttingDown) recover();
      return;
    }
    await start('reload', stamp);
  }

  // After the front gave up, an install that changed since then gets a try, and one that did not start is
  // tried again after the pauses.
  async function maybeRevive() {
    if (!initLine) return;
    const stamp = settledStamp(retry.stamp() === brokenStamp ? undefined : brokenStamp);
    if (!stamp) return;
    brokenStamp = stamp;
    await start('revive', stamp);
  }

  async function handle(line) {
    if (restarting) await restarting;
    let message;
    try { message = JSON.parse(line); } catch { /* the worker answers with a parse error */ }
    const valid = message !== null && typeof message === 'object' && !Array.isArray(message) && typeof message.method === 'string';
    const request = valid && Object.hasOwn(message, 'id');
    if (request) await (broken && !launching ? maybeRevive() : maybeReload());
    if (restarting) await restarting;
    // A first worker may be busy upgrading for long. Until it is ready only initialize goes to it, so no
    // other request is left with a worker that the front takes over from.
    const holding = () => current.initial && !current.ready && !current.exited &&
      (message?.method !== 'initialize' || pendingInit);
    if (holding()) await current.answerable;
    if (shuttingDown) return;
    if (holding() && !pendingInit) {
      // It is slow, and initialize has not come yet.
      if (request) {
        toClient(json({ jsonrpc: '2.0', id: message.id, ...(message.method === 'ping' ? { result: {} }
          : { error: { code: -32002, message: 'Initialize the server first.' } }) }));
      }
      return;
    }
    if (current.exited && (launching || current.absent)) return answerHere(message, line);
    if (broken) {
      if (request) toClient(json({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: serverGone } }));
      return;
    }
    if (current.stale && current.exited) {
      if (request) toClient(json({ jsonrpc: '2.0', id: message.id, error: updateError }));
      return;
    }
    let target = current;
    if (valid && !request) {
      if (message.method === 'notifications/initialized') initializedLine = line;
      // A cancellation goes to the worker that owns the request.
      if (message.method === 'notifications/cancelled') {
        const key = JSON.stringify(message.params?.requestId);
        target = [...workers].find(worker => worker.pending.has(key)) ?? current;
      }
    }
    // Only ids the worker accepts are tracked; anything else is answered with a null id.
    const id = message?.id;
    if (request && message.jsonrpc === '2.0' && (id === null || typeof id === 'string' || Number.isInteger(id))) {
      const key = JSON.stringify(id);
      target.pending.add(key);
      if (message.method === 'initialize' && !initLine) pendingInit = { worker: target, key, line };
    }
    // Nothing is written to a worker that has ended: it would never be answered.
    if (target.exited) {
      if (request) toClient(json({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: serverStopped } }));
      return;
    }
    toWorker(target, line);
    if (pendingInit && current.slow) takeOver(current);
  }

  let resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });
  async function shutdown(signal) {
    if (shuttingDown) {
      // A second signal does not wait: stop every worker now and kill what is left soon after.
      if (signal) for (const worker of workers) forceStop(worker, 1000);
      return;
    }
    shuttingDown = true;
    stopInput?.();
    process.stdin.pause();
    for (const worker of workers) {
      // The current worker ends like a closed connection; retired ones and a signal cancel their runs.
      if ((signal || worker !== current) && worker.child.connected) worker.child.send({ type: 'stop' }, () => {});
      worker.child.stdin.end();
    }
    // A worker stuck in a tool call is told to stop after a few seconds, then killed.
    // One that is upgrading its data is let finish that piece, unless a signal ends spar.
    const deadline = setTimeout(() => {
      for (const worker of workers) if (signal || !worker.upgrading) forceStop(worker);
    }, stopAfter);
    await Promise.all([...workers].map(worker => worker.closed));
    clearTimeout(deadline);
    resolveDone();
  }

  try { current = startWorker(); }
  catch {
    // This machine does not let spar start a child process: serve directly, without reloading.
    return direct();
  }
  current.initial = true;
  watchFirst(current);

  const onSignal = () => shutdown(true);
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    const queue = [];
    let pumping = false;
    const pump = async () => {
      if (pumping) return;
      pumping = true;
      while (queue.length && !shuttingDown) await handle(queue.shift());
      pumping = false;
      if (inputEnded) shutdown();
    };
    stopInput = splitLines(process.stdin, line => { queue.push(line); void pump(); },
      () => { inputEnded = true; void pump(); });
    await done;
    return exitCode;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

module.exports = { runFront, installStamp, workerCommand };
