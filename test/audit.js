'use strict';
// Regression checks from the review in docs/reviews/api-audit.md. Each one failed against the code
// as it stood before its fix. They report together, so one run shows every broken check.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { signalWhenReady } = require('./fakes/signal-runner');

const node = process.execPath;
const root = path.join(__dirname, '..');
const BIN = path.join(root, 'bin', 'spar.js');
const fakeRuntime = require.resolve('./fakes/remote-runtime');
const flags = process.execArgv.filter(flag => flag === '--experimental-sqlite');
const posix = process.platform !== 'win32';
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const numberIn = file => { try { return Number(fs.readFileSync(file, 'utf8')) || 0; } catch { return 0; } };
const alive = pid => {
  if (pid <= 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
};
function gone(pid, ms = 3000) {
  for (const end = Date.now() + ms; Date.now() < end; sleep(25)) if (!alive(pid)) return true;
  return !alive(pid);
}
const reap = pid => { if (pid > 1) try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } };
// A refusal that names the lock and says how to clear it by hand.
const byHand = /Another remote operation is in progress\..*private-setup\.lock.*delete that folder and retry/s;

const funnelHost = 'spar.test-tailnet.ts.net';
const funnelStatus = JSON.stringify({
  BackendState: 'Running', CertDomains: [funnelHost],
  Self: { DNSName: funnelHost + '.', CapMap: { https: [], funnel: [], 'https://tailscale.com/cap/funnel-ports?ports=443': [] } },
});

const tailscaleStandIn = `#!/bin/sh
# Stand-in for a Tailscale CLI installed as a launcher script: the client runs as its child.
case "$*" in
  "funnel --help") echo "Run in the foreground with --bg=false and --https=443." ;;
  "status --json") cat "$FAKE_TS/status.json" ;;
  "serve status --json") echo "{}" ;;
  "funnel --bg=false --https=443 http://127.0.0.1:8787")
    echo $$ > "$FAKE_TS/launcher.pid"
    case "$FAKE_CLIENT" in
      "") sleep 60 &
        echo $! > "$FAKE_TS/client.pid" ;;
      ended) echo $$ > "$FAKE_TS/client.pid"
        exit 0 ;;
      *) "$FAKE_NODE" "$FAKE_TS/client.js" & ;;
    esac
    wait ;;
  *) exit 2 ;;
esac
`;

// The real client behind the launcher. Asked to stop, it takes a moment to shut down ("slow") or
// ignores the request ("stubborn").
const funnelClient = `
  const fs = require('node:fs');
  const path = require('node:path');
  process.on('SIGTERM', () => {
    if (process.env.FAKE_CLIENT === 'slow') setTimeout(() => {
      fs.writeFileSync(path.join(process.env.FAKE_TS, 'client.clean'), 'clean');
      process.exit(0);
    }, 300);
  });
  fs.writeFileSync(path.join(process.env.FAKE_TS, 'client.pid'), String(process.pid));
  setInterval(() => {}, 1000);
`;

const launchFunnel = `
  const fs = require('node:fs');
  const path = require('node:path');
  const { launchTunnel } = require('./lib/remote/tunnel');
  const started = path.join(process.env.FAKE_TS, 'client.pid');
  const setup = { provider: 'tailscale', hostname: '${funnelHost}', port: 8787 };
  (async () => {
    let ended = false;
    const close = await launchTunnel({}, setup, () => { ended = true; }, new AbortController().signal);
    for (let i = 0; i < 250; i++) {
      try { if (fs.readFileSync(started, 'utf8').trim()) break; } catch { /* not started yet */ }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    if (process.env.AUDIT_MODE === 'exit') process.exit(3);
    const signals = [];
    if (process.env.AUDIT_MODE === 'ended') {
      // The tunnel ended on its own. From here on, record every signal spar sends.
      for (let i = 0; i < 250 && !ended; i++) await new Promise(resolve => setTimeout(resolve, 20));
      const kill = process.kill;
      process.kill = (pid, name) => { signals.push([pid, name]); return kill.call(process, pid, name); };
    }
    const began = Date.now();
    await close();
    console.log('closed in ' + (Date.now() - began) + ' signals:' + JSON.stringify(signals));
  })().catch(error => { console.error(error); process.exit(1); });
`;

// What the Windows path of killTree does, with the platform and taskkill replaced by stand-ins.
const windowsKill = `
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const cp = require('node:child_process');
  const calls = [];
  const spawn = cp.spawn;
  // A taskkill that cannot be started, as when it is missing from PATH.
  cp.spawn = (file, args, options) => { calls.push('spawn ' + file); return spawn(file + '-is-missing', args, options); };
  cp.spawnSync = (file, args) => { calls.push('spawnSync ' + [file, ...args].join(' ')); return { status: 0 }; };
  const { killTree } = require('./lib/run');
  const child = name => ({ pid: 4242, exitCode: null, kill: signal => calls.push(name + ' kill ' + signal) });
  killTree(child('first'));
  setTimeout(() => { killTree(child('second'), true); console.log(JSON.stringify(calls)); }, 300);
`;

const cutOffReplies = `
  const { makePlayer } = require('./lib/openrouter');
  (async () => {
    const out = {};
    for (const kind of ['finish', 'text', 'tail']) {
      try { out[kind] = 'answered: ' + (await makePlayer('google/gemini-cutoff-' + kind).play({ prompt: 'x' })).text; }
      catch (error) { out[kind] = error.message; }
    }
    console.log(JSON.stringify(out));
  })();
`;

const addProject = `
  const { openHub, addProject } = require('./lib/hub/store');
  const db = openHub();
  addProject(db, 'Chosen', 'chosen instructions', undefined, undefined, 'chosen');
  db.close();
`;

const holdLock = (marker, prelude = '') => `
  const fs = require('node:fs');
  ${prelude}
  const store = require('./lib/remote/state').storage();
  store.init();
  store.lockAsync(() => {
    fs.writeFileSync(${JSON.stringify(marker)}, String(process.pid));
    return new Promise(resolve => setTimeout(resolve, 60000));
  }, 'private-setup');
`;

// Tries the lock once and reports what happened, with the lock's record afterwards. The prelude
// stages what other processes do at one exact moment of the attempt.
const tryLock = (prelude = '', inside = '') => `
  const fs = require('node:fs');
  const path = require('node:path');
  const { spawn, spawnSync } = require('node:child_process');
  const store = require('./lib/remote/state').storage();
  const home = process.env.HOME;
  const lock = path.join(home, '.spar', 'remote', 'private-setup.lock');
  const readFile = fs.readFileSync;
  const record = () => { try { return readFile(path.join(lock, 'owner'), 'utf8'); } catch { return null; } };
  const report = {};
  // The lock changes hands: it goes away, and a process that stays alive takes it.
  const liveHolder = () => {
    fs.rmSync(lock, { recursive: true, force: true });
    spawn(process.execPath, ['-e', process.env.HOLD_LOCK], { stdio: 'ignore', detached: true }).unref();
    const wait = new Int32Array(new SharedArrayBuffer(4));
    for (let i = 0; i < 400 && !fs.existsSync(path.join(home, 'live-held')); i++) Atomics.wait(wait, 0, 0, 25);
    report.live = record();
  };
  // Runs the action once, right after this process has made the lock folder and before it signs it.
  const beforeSigning = action => {
    const mkdir = fs.mkdirSync;
    fs.mkdirSync = (...args) => {
      const made = mkdir(...args);
      if (args[0] === lock && !report.staged) { report.staged = true; action(); }
      return made;
    };
  };
  const failing = (name, target) => {
    const real = fs[name];
    fs[name] = (file, ...rest) => {
      if (file === target) throw Object.assign(new Error(process.env.FS_ERROR), { code: process.env.FS_ERROR });
      return real(file, ...rest);
    };
  };
  store.init();
  ${prelude}
  try { store.lock(() => { report.outcome = 'acquired'; ${inside} }, 'private-setup'); }
  catch (error) { report.outcome = error.code || error.message; report.message = error.message; }
  report.after = record();
  console.log(JSON.stringify(report));
`;

const takeLock = `
  const store = require('./lib/remote/state').storage();
  store.lock(() => {
    let nested;
    try { store.lock(() => {}, 'private-setup'); } catch (error) { nested = error.code; }
    console.log('acquired, nested: ' + nested);
  }, 'private-setup');
`;

const staleBridge = `
  const { randomUUID } = require('node:crypto');
  const { storage } = require('./lib/remote/state');
  const { runRemote } = require('./lib/remote/cli');
  const store = storage();
  store.init();
  store.saveState({ mode: 'SYNTHETIC', pid: 4242424, run: randomUUID(), port: 8787, dir: 'gone', issuer: null });
  // What the OS answers when the recorded PID now belongs to another account's process.
  process.kill = () => { throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' }); };
  (async () => {
    await runRemote(['status']);
    await runRemote(['stop']);
    console.log('state:' + store.state().mode + ':' + store.state().run);
  })().catch(error => { console.error(error.message); process.exit(1); });
`;

const connectorPaths = `
  const fs = require('node:fs');
  const path = require('node:path');
  const { openHub, grant } = require('./lib/hub/store');
  const { importCanonical } = require('./lib/hub/import');
  const { createTools } = require('./lib/hub/mcp-tools');
  const { callTool } = require('./lib/hub/mcp');
  const folder = path.join(process.env.HOME, 'private-folder');
  fs.mkdirSync(folder);
  const file = path.join(folder, 'garden.jsonl');
  fs.writeFileSync(file, [
    { type: 'account', id: 'a1', provider: 'claude', label: 'Reader' },
    { type: 'project', id: 'p1', name: 'Garden' },
    { type: 'conversation', id: 'c1', project_id: 'p1', title: 'Notes' },
    { type: 'segment', id: 's1', conversation_id: 'c1', provider_account_id: 'a1', native_id: 'n1' },
    { type: 'message', id: 'm1', segment_id: 's1', position: 0, role: 'user', content: 'Check the lunar orchard.' },
    // A source recorded as a folder, with the separator at the end.
    { type: 'conversation', id: 'c2', project_id: 'p1', title: 'Older notes' },
    { type: 'segment', id: 's2', conversation_id: 'c2', provider_account_id: 'a1', native_id: 'n2', imported_from: path.join(folder, 'older-export') + path.sep },
    { type: 'message', id: 'm2', segment_id: 's2', position: 0, role: 'user', content: 'Check the lunar orchard again.' },
  ].map(record => JSON.stringify(record)).join('\\n') + '\\n');
  const db = openHub(path.join(process.env.HOME, 'audit-hub'));
  const imported = importCanonical(db, file, null, true);
  if (imported.status !== 'completed') throw new Error(JSON.stringify(imported));
  grant(db, 'a1', 'p1');
  for (const id of ['c1', 'c2']) require('./lib/hub/quarantine').release(db, id);
  const account = db.prepare("SELECT * FROM provider_accounts WHERE id = 'a1'").get();
  const read = remote => {
    const tools = createTools(db, account, { remote });
    return [
      ['spar_search_history', { query: 'orchard' }], ['spar_get_conversation', { conversation: 'c1' }],
      ['spar_get_messages', { conversation: 'c1' }], ['spar_resume_context', { project: 'p1' }],
    ].map(([name, args]) => {
      const result = callTool(tools, { name, arguments: args });
      if (result.isError) throw new Error(name + ': ' + result.content[0].text);
      return result.content[0].text;
    }).join('\\n');
  };
  console.log(JSON.stringify({ local: read(false), remote: read(true) }));
  db.close();
`;

module.exports = function testAudit(ok, { sqlite }) {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-audit-'));
  // Each check gets its own home folder. Nothing here touches the real one, and what one check
  // leaves behind cannot decide another's result.
  const user = name => {
    const home = path.join(top, name);
    fs.mkdirSync(home);
    const env = { ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: '1' };
    for (const key of ['SPAR_HUB_DIR', 'SPAR_REMOTE_SYNTHETIC_DIR', 'SPAR_REMOTE_PUBLIC_URL']) delete env[key];
    return { home, env };
  };
  const script = (body, env) => spawnSync(node, [...flags, '-e', body], { cwd: root, env, encoding: 'utf8', timeout: 30_000 });
  // For a match played by the stand-in CLIs.
  const matchEnv = name => {
    const { home, env } = user(name);
    const state = path.join(home, 'state');
    const config = path.join(home, 'claude-config');
    for (const dir of [state, config]) fs.mkdirSync(dir);
    return { state, env: { ...env, PATH: path.join(__dirname, 'fakes', 'bin') + path.delimiter + process.env.PATH,
      FAKE_STATE: state, FAKE_PASS_AT: '99', FAKE_FAIL: '', SPAR_MANAGED_PATHS: '', CLAUDE_CONFIG_DIR: config } };
  };
  const failures = [];
  const check = (name, work) => {
    try { work(); ok(name); }
    catch (error) { failures.push(`${name}\n      ${String(error.message).trim().split('\n').slice(0, 6).join('\n      ')}`); }
  };

  try {
    if (posix) check('stopping a quick tunnel also stops the client a launcher script started', () => {
      const { home, env } = user('quick-launcher');
      const pidFile = path.join(home, 'quick.pid');
      const launcher = path.join(home, 'cloudflared');
      fs.writeFileSync(launcher, [
        '#!/bin/sh',
        '(trap "" TERM; exec sleep 20) >/dev/null 2>&1 &',
        'echo $! > "$HOME/quick.pid"',
        'echo "https://spar-test.trycloudflare.com " >&2',
        'wait',
      ].join('\n') + '\n', { mode: 0o700 });
      try {
        const result = script(`
          const { launchQuick } = require('./lib/remote/tunnel');
          (async () => {
            const quick = await launchQuick('http://127.0.0.1:1', () => {}, new AbortController().signal);
            await quick.close();
          })().catch(error => { console.error(error); process.exitCode = 1; });
        `, { ...env, PATH: home + path.delimiter + process.env.PATH });
        assert.equal(result.status, 0, result.stderr);
        assert.ok(numberIn(pidFile) > 1, 'the launcher did not start the client');
        assert.ok(gone(numberIn(pidFile)), 'the client kept running after spar closed the quick tunnel');
      } finally { reap(numberIn(pidFile)); }
    });

    check('a prompt that reaches the end of input answers like Ctrl-C instead of ending spar without a report', () => {
      const asked = script(`
        const { ask } = require('./lib/ui');
        ask('q ').then(async first => console.log('answers:' + JSON.stringify([first, await ask('r ')])));
      `, user('prompt').env);
      assert.equal(asked.status, 0, asked.stderr);
      assert.match(asked.stdout, /answers:\[null,null\]/, 'the prompt never answered');
    });

    if (posix) for (const [key, signal, code] of [['Ctrl-C', 'SIGINT', 130], ['Ctrl-\\', 'SIGQUIT', 131]]) {
      check(key + ' with --no-history still stops the agent CLI it started', () => {
        const { state, env } = matchEnv('interrupt-' + code);
        const started = path.join(state, 'agent.pid');
        try {
          const ended = signalWhenReady([node, BIN, '--no-history', '--auto', 'x'],
            { cwd: state, readyFile: started, signal, env: { ...env, FAKE_HANG: 'claude' } });
          assert.ok(ended.signalled, 'the agent never started: ' + ended.output);
          assert.ok(gone(numberIn(started)), 'the agent CLI kept running after spar was interrupted');
          assert.equal(ended.code, code);
        } finally { reap(numberIn(started)); }
      });
    }

    check('an OpenRouter reply cut off by a provider error is reported, not passed on as the answer', () => {
      const { state, env } = matchEnv('openrouter');
      const port = path.join(state, 'port');
      const out = fs.openSync(port, 'w');
      const server = spawn(node, [path.join(__dirname, 'fakes', 'openrouter-server.js'), state], { stdio: ['ignore', out, 'ignore'] });
      try {
        for (let i = 0; i < 200 && !numberIn(port); i++) sleep(25);
        const result = spawnSync(node, [BIN, '--no-history', '--auto', '--right', 'openrouter:google/gemini-cutoff', 'x'], {
          cwd: state, encoding: 'utf8', timeout: 30_000,
          env: { ...env, OPENROUTER_API_KEY: 'sk-or-test', OPENROUTER_BASE_URL: `http://127.0.0.1:${numberIn(port)}/api/v1` },
        });
        assert.match(result.stderr, /OpenRouter \(google\/gemini-cutoff\) stopped with an error partway through its reply: Provider disconnected/);
        // Like any turn that fails once an answer stands: the match stops early with that answer.
        assert.match(result.stderr, /Stopped early/);
        assert.equal(result.stdout.trim(), 'Version 1 by claude');
      } finally { server.kill(); fs.closeSync(out); }
    });

    check('an OpenRouter reply cut off without an error object, with a plain text error or on an unfinished last line is reported too', () => {
      const { state, env } = matchEnv('openrouter-shapes');
      const port = path.join(state, 'port');
      const out = fs.openSync(port, 'w');
      const server = spawn(node, [path.join(__dirname, 'fakes', 'openrouter-server.js'), state], { stdio: ['ignore', out, 'ignore'] });
      try {
        for (let i = 0; i < 200 && !numberIn(port); i++) sleep(25);
        const result = script(cutOffReplies, { ...env, OPENROUTER_API_KEY: 'sk-or-test', OPENROUTER_BASE_URL: `http://127.0.0.1:${numberIn(port)}/api/v1` });
        assert.equal(result.status, 0, result.stderr);
        const replies = JSON.parse(result.stdout);
        const cut = /stopped with an error partway through its reply/;
        assert.match(replies.finish, cut, 'a reply that ended with finish_reason "error" was used as the answer');
        assert.match(replies.text, /partway through its reply: upstream timeout/);
        assert.match(replies.tail, /partway through its reply: Provider disconnected/, 'an error on a last line with no line break was missed');
      } finally { server.kill(); fs.closeSync(out); }
    });

    check('on Windows a taskkill that cannot start does not end spar, and an exit waits for taskkill (stand-ins)', () => {
      const result = script(windowsKill, user('taskkill').env);
      assert.equal(result.status, 0, 'a taskkill that could not start ended spar: ' + result.stderr.trim().split('\n')[0]);
      const calls = JSON.parse(result.stdout);
      assert.ok(calls.includes('first kill SIGKILL'), 'nothing stopped the child when taskkill could not start');
      assert.ok(calls.some(call => call.startsWith('spawnSync ') && call.endsWith('taskkill.exe /T /F /PID 4242')), 'the exit path did not wait for taskkill: ' + result.stdout);
    });

    if (posix) {
      const { home, env } = user('launcher');
      const bin = path.join(home, 'bin');
      fs.mkdirSync(bin);
      fs.writeFileSync(path.join(home, 'status.json'), funnelStatus);
      fs.writeFileSync(path.join(home, 'client.js'), funnelClient);
      fs.writeFileSync(path.join(bin, 'tailscale'), tailscaleStandIn, { mode: 0o755 });
      const files = ['client.pid', 'launcher.pid'].map(name => path.join(home, name));
      const clean = path.join(home, 'client.clean');
      const launch = (mode, status, message, client = '') => {
        for (const file of [...files, clean]) fs.rmSync(file, { force: true });
        try {
          const result = script(launchFunnel, { ...env, FAKE_TS: home, FAKE_NODE: node, FAKE_CLIENT: client, AUDIT_MODE: mode,
            PATH: bin + path.delimiter + process.env.PATH });
          assert.equal(result.status, status, result.stderr);
          const pids = files.map(numberIn);
          assert.ok(pids.every(pid => pid > 1), 'the stand-in Funnel never started: ' + result.stderr);
          assert.ok(pids.every(pid => gone(pid)), message);
          return result.stdout;
        } finally { files.map(numberIn).forEach(reap); }
      };
      check('stopping a tunnel also stops the client a launcher script started', () =>
        launch('close', 0, 'the Funnel client kept running after spar closed the tunnel'));
      check('a tunnel never outlives a spar process that exits without closing it', () =>
        launch('exit', 3, 'the Funnel kept running after spar exited'));
      check('a graceful stop gives the client behind a launcher its grace period, and ends a client that ignores it when the period is over', () => {
        launch('close', 0, 'the Funnel client kept running after spar closed the tunnel', 'slow');
        assert.ok(fs.existsSync(clean), 'the client was killed as soon as its launcher ended, without its grace period');
        const took = Number(/closed in (\d+)/.exec(launch('close', 0, 'a client that ignores the request kept running', 'stubborn'))?.[1]);
        // The child watchdog bounds a hang. A loaded host can delay delivery of the kill signal.
        assert.ok(took >= 1400, 'the stubborn client was ended before its grace period: ' + took + ' ms');
      });
      check('closing a tunnel that already ended on its own sends no signal to its old process group', () => {
        const output = launch('ended', 0, 'the tunnel that ended on its own is still running', 'ended');
        assert.match(output, /signals:\[\]/, 'the closer signalled a process group whose ID was free again: ' + output);
      });
    }

    if (posix && sqlite) {
      const { home, env } = user('private');
      const remoteEnv = { ...env, SPAR_HUB_DIR: path.join(home, '.spar', 'hub'),
        SPAR_REMOTE_SYNTHETIC_DIR: path.join(home, 'synthetic'), SPAR_REMOTE_PUBLIC_URL: 'https://ignored.invalid' };
      const spar = [node, ...flags, '--require', fakeRuntime, BIN, 'remote'];
      const remote = (input, ...args) => {
        const result = spawnSync(spar[0], [...spar.slice(1), ...args], { cwd: root, env: remoteEnv, input, encoding: 'utf8', timeout: 12_000 });
        assert.equal(result.status, 0, result.error?.message ?? result.stderr + result.stdout);
      };
      // SIGHUP is what a closing terminal sends.
      const hangUp = (readyPattern, ...args) => {
        const ended = signalWhenReady([...spar, ...args], { cwd: root, env: remoteEnv, readyPattern, signal: 'SIGHUP', stdin: 'pipe' });
        assert.ok(ended.signalled, 'never got as far as ' + readyPattern + ': ' + ended.output);
        return ended;
      };
      check('closing the terminal ends a private session and stops its tunnel', () => {
        fs.writeFileSync(path.join(home, 'tailscale-status'), funnelStatus);
        fs.writeFileSync(path.join(home, 'serve-config'), '{}');
        const project = script(addProject, remoteEnv);
        assert.equal(project.status, 0, project.stderr);
        remote('1\n\n', 'setup', '--tailscale');
        const ended = hangUp('Private MCP listening at', 'start', '--private');
        assert.equal(ended.signal, null, 'the session was killed where it stood instead of shutting down');
        assert.deepEqual(fs.readFileSync(path.join(home, 'tailscale-log'), 'utf8').trim().split('\n').slice(-2),
          ['stopped', 'serve status --json']);
      });
      check('closing the terminal during private setup frees the setup lock', () => {
        remote('reset\n', 'reset');
        hangUp('Choose one project by number', 'setup', '--tailscale');
        assert.ok(!fs.existsSync(path.join(home, '.spar', 'remote', 'private-setup.lock')), 'the setup lock outlived the closed terminal');
      });
    }

    check('a remote lock left by a process that died is cleared, and a live holder keeps it', () => {
      const { home, env } = user('lock');
      const marker = path.join(home, 'lock-held');
      const lock = path.join(home, '.spar', 'remote', 'private-setup.lock');
      const killed = signalWhenReady([node, '-e', holdLock(marker)], { cwd: root, env, readyFile: marker, signal: 'SIGKILL' });
      assert.ok(killed.signalled, killed.output);
      const next = script(takeLock, env);
      assert.equal(next.status, 0, next.stderr);
      assert.equal(next.stdout.trim(), 'acquired, nested: REMOTE_BUSY');
      assert.ok(!fs.existsSync(lock));
      // A lock with no owner recorded may belong to a holder that has not signed it yet, or to a
      // command from before owners were recorded. Its age proves nothing, so it stays, however old,
      // and the message says how to clear it by hand. (This used to assert that such a lock was
      // taken once it was 10 seconds old. That takeover is review finding 3.)
      fs.mkdirSync(lock);
      assert.match(script(takeLock, env).stderr, /Another remote operation is in progress/);
      const longAgo = new Date(Date.now() - 60_000);
      fs.utimesSync(lock, longAgo, longAgo);
      const refused = script(takeLock, env);
      assert.equal(refused.stdout.trim(), '', 'a lock with no owner recorded was taken because it was old');
      assert.match(refused.stderr, byHand);
      assert.ok(fs.existsSync(lock));
    });

    // The remaining lock checks stage one exact moment: see tryLock.
    let cases = 0;
    const lockCase = (name, work) => check(name, () => {
      const { home, env } = user('lock-' + ++cases);
      const live = path.join(home, 'live-held');
      const lock = path.join(home, '.spar', 'remote', 'private-setup.lock');
      // A holder that was killed: its lock stays behind with its record.
      const deadHolder = (prelude = '') => {
        const first = path.join(home, 'first-held');
        const killed = signalWhenReady([node, '-e', holdLock(first, prelude)], { cwd: root, env, readyFile: first, signal: 'SIGKILL' });
        assert.ok(killed.signalled && fs.existsSync(lock), killed.output);
      };
      const attempt = (prelude, inside, extra) => {
        const result = script(tryLock(prelude, inside), { ...env, HOLD_LOCK: holdLock(live), TRY_LOCK: tryLock(), ...extra });
        assert.equal(result.status, 0, result.stderr);
        return JSON.parse(result.stdout);
      };
      try { work({ deadHolder, attempt, lock }); }
      finally { reap(numberIn(live)); }
    });
    lockCase('a lock that changes hands while its old holder is being checked stays with its new holder', ({ deadHolder, attempt }) => {
      deadHolder();
      const tried = attempt(`
        const kill = process.kill;
        process.kill = (pid, signal) => { if (signal === 0 && !report.live) liveHolder(); return kill.call(process, pid, signal); };`);
      assert.ok(tried.live, 'the lock never changed hands: ' + JSON.stringify(tried));
      assert.equal(tried.outcome, 'REMOTE_BUSY', 'a lock held by a live process was cleared and taken');
      assert.equal(tried.after, tried.live, 'the live holder lost its record');
    });
    lockCase('a holder releases only its own lock, not one that another process has taken since', ({ attempt }) => {
      const tried = attempt('', 'liveHolder();');
      assert.equal(tried.outcome, 'acquired');
      assert.ok(tried.live && tried.after === tried.live, 'the release removed a lock that belonged to another live process');
    });
    lockCase('a lock taken on another computer is never cleared from here', ({ deadHolder, attempt, lock }) => {
      deadHolder("require('node:os').hostname = () => 'elsewhere.invalid';");
      const tried = attempt();
      assert.equal(tried.outcome, 'REMOTE_BUSY', 'a PID from another computer was checked here, and the lock was cleared');
      assert.match(tried.message, byHand);
      assert.match(tried.message, /another computer/);
      assert.ok(fs.existsSync(lock));
    });
    lockCase('a lock is never taken from a holder that has not signed it yet, and a holder never signs over another record', ({ attempt }) => {
      // The holder stalls for a minute between making the folder and signing it. Another command wants the lock.
      const stalled = attempt(`beforeSigning(() => {
        const old = new Date(Date.now() - 60_000);
        fs.utimesSync(lock, old, old);
        report.other = JSON.parse(spawnSync(process.execPath, ['-e', process.env.TRY_LOCK], { encoding: 'utf8' }).stdout);
      });`);
      assert.equal(stalled.other.outcome, 'REMOTE_BUSY', 'the lock of a holder that was still starting was taken');
      assert.match(stalled.other.message, byHand);
      assert.equal(stalled.outcome, 'acquired');
      // The folder was cleared by hand during the stall, and a live process took the lock.
      const late = attempt('beforeSigning(liveHolder);');
      assert.equal(late.outcome, 'REMOTE_BUSY', 'a late holder signed a lock that belonged to another process');
      assert.ok(late.live && late.after === late.live, 'the live holder lost its record');
    });
    lockCase('a lock whose record cannot be read, or whose folder cannot be removed, counts as in use', ({ deadHolder, attempt }) => {
      deadHolder();
      for (const code of ['EBUSY', 'EPERM', 'EACCES']) {
        const tried = attempt("failing('readFileSync', path.join(lock, 'owner'));", '', { FS_ERROR: code });
        assert.equal(tried.outcome, 'REMOTE_BUSY', 'reading the record failed with ' + code + ' and the command stopped with that error');
      }
      const stuck = attempt("failing('renameSync', lock);", '', { FS_ERROR: 'EBUSY' });
      assert.equal(stuck.outcome, 'REMOTE_BUSY', 'removing the folder failed with EBUSY and the command stopped with that error');
      assert.match(stuck.message, byHand);
      // The failed removal left the record in place, so the next command clears the lock and runs.
      assert.equal(attempt().outcome, 'acquired', 'a removal that failed once left a lock that nothing could clear');
    });

    if (sqlite) check('a recorded bridge PID that now belongs to another account counts as stopped', () => {
      const result = script(staleBridge, user('bridge').env);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /"running":\s*false/);
      assert.match(result.stdout, /state:LOCAL:undefined/);
    });

    if (sqlite) check('the remote connector names a source file without the folder it sits in', () => {
      const { home, env } = user('connector');
      const result = script(connectorPaths, env);
      assert.equal(result.status, 0, result.stderr);
      const { local, remote } = JSON.parse(result.stdout);
      assert.ok(local.includes('private-folder'), 'the local owner still sees the full source path');
      assert.ok(remote.includes('garden.jsonl'), 'the connector still gets the source file name');
      assert.ok(!remote.includes('private-folder') && !remote.includes(path.basename(home)), 'the connector received a local folder path');
    });

    if (sqlite) check('the remote connector names a source recorded with a separator at its end', () => {
      const result = script(connectorPaths, user('connector-folder').env);
      assert.equal(result.status, 0, result.stderr);
      const { remote } = JSON.parse(result.stdout);
      assert.match(remote, /\\"imported_from\\":\s*\\"older-export\\"|"imported_from":\s*"older-export"/, 'the source name came out empty');
    });
  } finally { fs.rmSync(top, { recursive: true, force: true }); }

  if (failures.length) throw new Error(`${failures.length} review regression check(s) failed:\n  ✗ ${failures.join('\n  ✗ ')}`);
};
