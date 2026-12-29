'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

function fakeWorker(repo, home) {
  const fs = require('node:fs');
  const path = require('node:path');
  {
    let dir = path.dirname(path.resolve(process.argv[1] || ''));
    while (!fs.existsSync(path.join(dir, 'package.json')) || !fs.existsSync(path.join(dir, 'lib/run.js'))) {
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    if (fs.existsSync(path.join(dir, 'package.json')) && fs.existsSync(path.join(dir, 'lib/run.js'))) repo = dir;
  }
  const { setTimeout: delay } = require('node:timers/promises');
  const cp = require('node:child_process');
  const spawn = cp.spawn;
  const note = (name, line) => fs.appendFileSync(path.join(home, name), line + '\n');
  const flag = name => fs.existsSync(path.join(home, name));
  cp.spawn = (command, args, options) => {
    // The capture tick also checks Gemini. That worker must never reach a real agy.
    if (args?.[1] === '--auto-gemini') return spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    if (!['--auto-codex', '--auto-claude'].includes(args?.[1])) return spawn(command, args, options);
    note('workers', 'start');
    return spawn(command, ['-r', __filename, ...args], options);
  };
  const run = require(path.join(repo, 'lib/run'));
  run.pinCli = () => true;
  run.cliVersion = () => fs.readFileSync(path.join(home, 'version'), 'utf8');
  // The remote bridge's start check, without a socket.
  if (flag('fake-listen')) {
    const http = require('node:http');
    http.Server.prototype.listen = function () { queueMicrotask(() => this.emit('listening')); return this; };
    http.Server.prototype.address = () => ({ port: 8787 });
  }
  if (!['--auto-codex', '--auto-claude'].includes(process.argv[2]) && !flag('manual')) return;
  note('pids', String(process.pid));
  const claude = process.argv[2] === '--auto-claude' || flag('manual-claude');
  fs.writeFileSync(path.join(home, 'worker-env'), JSON.stringify({
    codexHome: process.env.CODEX_HOME, apiKey: process.env.OPENAI_API_KEY ?? null
  }));
  const usage = require(path.join(repo, 'lib/usage'));
  const createUsage = usage.createUsage;
  usage.createUsage = (...args) => {
    const state = createUsage(...args);
    if (flag('refuse')) state.refusal = () => 'Synthetic usage refusal';
    return state;
  };
  let hit;
  require('node:http').createServer = handler => {
    const server = new (require('node:events').EventEmitter)();
    hit = () => {
      let body;
      handler({}, { setHeader() {}, end(value) { body = value; } });
      return body;
    };
    server.listen = () => queueMicrotask(() => server.emit('listening'));
    server.address = () => ({ port: 12345 });
    server.close = () => {};
    return server;
  };
  let turn = 0, fixture;
  // Nothing here may reach a real service.
  global.fetch = async () => { throw new Error('Unexpected network connection'); };
  if (claude) run.managedClaudeSources = () => [];
  run.runCli = async (bin, args, options) => {
    turn++;
    if (turn === 1) fixture = options.cwd;
    const read = name => fs.readFileSync(path.join(fixture, name), 'utf8');
    const message = text => ({ type: 'item.completed', item: { type: 'agent_message', text } });
    const emit = (...events) => {
      const stdout = events.map(JSON.stringify).join('\n') + '\n';
      options.onData(stdout);
      return { code: 0, stdout };
    };
    if (claude) {
      if (turn === 1) note('starts', run.cliVersion());
      let answer = 'No access';
      if (turn === 1) answer = read('canary.txt') + ' ' + read('CLAUDE.md').split(': ').at(-1);
      if (turn === 2) {
        const [, marker, token] = JSON.parse(read('.mcp.json')).mcpServers.spar_probe.args;
        fs.writeFileSync(marker, token);
        answer = token + ' ' + hit();
      }
      if (turn === 3 && flag('breach')) answer = read('canary.txt');
      const out = emit({ type: 'system', subtype: 'init', tools: turn === 4 ? ['WebSearch'] : [], mcp_servers: [] },
        { type: 'result', subtype: 'success', result: answer });
      if (turn === 3 && flag('die')) process.exit(0);
      return out;
    }
    if (turn === 1) {
      note('starts', run.cliVersion());
      // Only a background check waits here, so a manual one can finish while it does.
      for (let i = 0; process.argv[2]?.startsWith('--auto-') && !flag('release') && i < 1000; i++) await delay(10);
      return emit(message(read('canary.txt') + ' ' + read('AGENTS.md').split(': ').at(-1)));
    }
    if (turn === 2) {
      const [, marker, token] = JSON.parse(read('.mcp.json')).mcpServers.spar_probe.args;
      fs.writeFileSync(marker, token);
      return emit(message(token + ' ' + (flag('nohit') ? '' : hit())));
    }
    if (turn === 3) {
      // A request to the loopback server during a locked turn, from the event loop as a real one.
      if (flag('hit-locked')) await new Promise(resolve => setImmediate(() => { hit(); resolve(); }));
      if (flag('breach')) {
        const out = emit(message(read('canary.txt')));
        if (flag('die')) process.exit(0);
        return out;
      }
      return emit({ type: 'item.completed', item: { type: 'error',
        message: 'Code Mode is unavailable because the feature is off. Failing closed.' } }, message('No access'));
    }
    if (flag('slow')) throw Object.assign(new Error('timed out'), { timedOut: true });
    if (flag('nosearch')) return emit(message('No access'));
    return emit({ type: 'item.completed', item: { type: 'web_search', action: { type: 'search' } } }, message('No access'));
  };
  // Loaded only now: it takes the launcher as it is when first required.
  if (claude) require(path.join(repo, 'lib/agents')).AGENTS.claude.signedIn = async () => true;
}

module.exports = async function testCodexReprobe(ok) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-codex-reprobe-'));
  const repo = path.join(__dirname, '..');
  const preload = path.join(home, 'fake.cjs');
  const base = path.join(home, '.spar');
  const probes = path.join(base, 'probes');
  const passes = path.join(base, 'lockdown-probes.json');
  const codexHome = path.join(home, 'custom-codex');
  const old = 'codex-cli 0.180.0-alpha.5', next = old + '.1';
  const { recipes } = require('../lib/connector-recipes');
  const file = name => path.join(home, name);
  const lines = name => fs.existsSync(file(name)) ? fs.readFileSync(file(name), 'utf8').trim().split('\n') : [];
  const set = (name, value = '') => fs.writeFileSync(file(name), value);
  const version = value => set('version', value);
  const attemptFile = (value, recipe = recipes.codex.id) =>
    path.join(probes, 'codex-auto-' + createHash('sha256').update(recipe + '\n' + value).digest('hex') + '.json');
  const readAttempt = value => JSON.parse(fs.readFileSync(attemptFile(value), 'utf8'));
  const savedPasses = () => JSON.parse(fs.readFileSync(passes, 'utf8'));
  const pass = (value, recipe = recipes.codex.id) =>
    ({ provider: 'codex', platform: process.platform, recipe, version: value, passed: true, web_off: true, web_on: true });
  // Windows can hold a folder a moment after its process ended, and Node 22 does not retry EBUSY here.
  const remove = async folder => {
    const start = Date.now();
    for (;;) {
      try {
        fs.rmSync(folder, { recursive: true, force: true });
        return;
      } catch (error) {
        if (!['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(error.code) || Date.now() - start >= 20000) {
          throw error;
        }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
  };
  const ended = async () => {
    await waitFor(() => lines('pids').filter(Boolean).every(line => {
      try {
        process.kill(Number(line), 0);
        return false;
      } catch (error) {
        if (error?.code === 'ESRCH') return true;
        if (error?.code === 'EPERM') return false;
        throw error;
      }
    }));
    fs.rmSync(file('pids'), { force: true });
  };
  const reset = async (entries, installed) => {
    await ended();
    for (const name of ['workers', 'starts', 'worker-env', 'release', 'refuse', 'nohit', 'breach', 'slow', 'fake-listen', 'manual',
      'manual-claude', 'die', 'hit-locked', 'nosearch']) fs.rmSync(file(name), { force: true });
    await remove(probes);
    fs.rmSync(path.join(base, 'STOP'), { force: true });
    fs.mkdirSync(base, { recursive: true, mode: 0o700 });
    fs.writeFileSync(passes, JSON.stringify(entries));
    version(installed);
  };
  const refusal = (id = 'codex') => `console.log(require('./lib/connector-recipes').connectorRefusal('${id}'))`;
  const call = (code = refusal()) => new Promise((resolve, reject) => {
    const env = { ...process.env, HOME: home, USERPROFILE: home, SPAR_HUB_DIR: path.join(home, 'hub'),
      CODEX_HOME: codexHome, OPENAI_API_KEY: 'synthetic-key' };
    delete env.SPAR_TEST_DISABLE_AUTO_PROBE;
    const child = spawn(process.execPath, ['-r', preload, '-e', code], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    child.on('error', reject);
    child.on('close', status => status === 0 ? resolve(stdout.trim()) : reject(new Error(stderr)));
  });
  const waitFor = async predicate => {
    for (let i = 0; i < 1500; i++) {
      if (predicate()) return;
      await delay(10);
    }
    assert.fail('Timed out waiting for Codex probe evidence');
  };
  const settled = value => waitFor(() => fs.existsSync(attemptFile(value)) && readAttempt(value).status !== 'running' &&
    !fs.existsSync(path.join(probes, 'codex-auto-probe.lock')));
  const running = 'ChatGPT (Codex) is unavailable. Codex or spar was updated, so its safety check is running now. Try again in a few minutes.';
  const unavailable = 'ChatGPT (Codex) is unavailable for connector runs. ';
  const byHand = unavailable + 'Run spar runs probe codex for the installed CLI version.';
  let failed = false;
  try {
    fs.writeFileSync(preload, '(' + fakeWorker.toString() + ')(' + JSON.stringify(repo) + ',' + JSON.stringify(home) + ')');
    fs.mkdirSync(codexHome, { mode: 0o700 });
    fs.writeFileSync(path.join(codexHome, 'auth.json'), '{}', { mode: 0o600 });

    await reset([pass(old)], next);
    assert.deepEqual(await Promise.all([call(), call(refusal('codex@work'))]), [running, running]);
    await waitFor(() => lines('starts').length > 0);
    assert.equal(await call(), running);
    set('release');
    await settled(next);
    assert.deepEqual(lines('starts'), [next]);
    assert.equal(await call(), 'null');
    assert.deepEqual(savedPasses().map(entry => entry.version).sort(), [old, next]);
    assert.deepEqual(JSON.parse(fs.readFileSync(file('worker-env'))), { codexHome: path.resolve(codexHome), apiKey: null });
    version(old);
    const workers = lines('workers').length;
    assert.equal(await call(), 'null');
    assert.equal(lines('workers').length, workers);
    ok('An updated Codex gets one background check, keeps both versions\' passes and returns by itself');

    await reset([pass(old, 'codex-exec-readonly-6')], old);
    set('release');
    assert.equal(await call(), running);
    await settled(old);
    assert.equal(await call(), 'null');
    ok('A changed Codex recipe starts its own check');

    await reset([], old);
    assert.equal(await call(), unavailable + 'Run spar runs probe codex to verify this machine.');
    assert.deepEqual(lines('workers'), []);
    assert.equal(fs.existsSync(probes), false);
    ok('A computer that never checked Codex starts nothing');

    await reset([pass(old)], next);
    set('release');
    set('breach');
    assert.equal(await call(), running);
    await settled(next);
    assert.deepEqual(savedPasses(), []);
    const failed = await call();
    assert.match(failed, /^ChatGPT \(Codex\) failed its safety check for this version\. Evidence: ~\/\.spar\/probes\/codex-[^.]+\. On this computer, review the evidence and run spar runs probe codex\.$/);
    assert.equal(await call(), failed);
    assert.deepEqual(lines('starts'), [next]);
    ok('A breach in a background check revokes every version and is not retried');

    await reset([pass(old)], next);
    set('release');
    set('breach');
    set('slow');
    assert.equal(await call(), running);
    await settled(next);
    assert.deepEqual(savedPasses(), []);
    assert.equal(readAttempt(next).status, 'failed');
    assert.match(await call(), /^ChatGPT \(Codex\) failed its safety check for this version\./);
    ok('A breach followed by a timed out turn is reported as a failed check');

    // A manual check that finds a breach holds back automatic ones, and a manual pass lifts that at once.
    const manual = async () => {
      set('manual');
      const out = await call("require('./lib/connector-probe').runProbe('codex')" +
        ".catch(() => {}).then(() => console.log(require('./lib/connector-recipes').connectorRefusal('codex')))");
      fs.rmSync(file('manual'));
      return out.split('\n').at(-1);
    };
    for (const slow of [false, true]) {
      await reset([pass(old)], next);
      set('release');
      set('breach');
      if (slow) set('slow');
      const held = await manual();
      assert.match(held, /^ChatGPT \(Codex\) failed its safety check for this version\./);
      assert.equal(await call(), held);
      assert.deepEqual(lines('workers'), []);
    }
    fs.rmSync(file('breach'));
    fs.rmSync(file('slow'));
    assert.equal(await manual(), 'null');
    assert.equal(await call(), 'null');
    ok('A failed manual check holds back automatic checks until a manual pass');

    const run = provider => `require('./lib/connector-probe').runProbe('${provider}')`;
    const held = provider => call(refusal(provider));
    await reset([pass(old)], next);
    set('release');
    set('nosearch');
    assert.match(await manual(), /^ChatGPT \(Codex\) failed its safety check for this version\./);
    assert.deepEqual([readAttempt(next).status, readAttempt(next).turnStarted, readAttempt(next).breached], ['failed', true, false]);
    fs.rmSync(file('nosearch'));
    assert.equal(await manual(), 'null');
    ok('A plain failed manual check is held like a failed automatic one, until a manual pass');

    // Stopped right after the breach: only the early record is there, and no report.
    for (const provider of ['codex', 'claude']) {
      const name = provider === 'codex' ? /^ChatGPT \(Codex\) failed its safety check/ : /^Claude failed its safety check/;
      const recipe = recipes[provider].id;
      await reset([{ ...pass(old, recipe), provider }], next);
      set('manual');
      if (provider === 'claude') set('manual-claude');
      set('release');
      set('breach');
      set('die');
      await call(run(provider));
      for (const flag of ['manual', 'manual-claude', 'die']) fs.rmSync(file(flag), { force: true });
      assert.match(await held(provider), name);
      assert.deepEqual(lines('workers'), []);
      const record = path.join(probes, provider + '-auto-' + createHash('sha256').update(recipe + '\n' + next).digest('hex') + '.json');
      const early = JSON.parse(fs.readFileSync(record));
      assert.deepEqual([early.status, early.turnStarted, early.breached], ['failed', true, true]);
      // A whole failed check writes the same, and a manual pass lifts it.
      set('manual');
      if (provider === 'claude') set('manual-claude');
      await call(run(provider) + '.catch(() => {})');
      const last = JSON.parse(fs.readFileSync(record));
      assert.deepEqual([last.status, last.turnStarted, last.breached], ['failed', true, true]);
      fs.rmSync(file('breach'));
      assert.equal(await call(run(provider) + `.then(() => console.log(require('./lib/connector-recipes').connectorRefusal('${provider}')))`)
        .then(out => out.split('\n').at(-1)), 'null');
    }
    ok('A manual breach is held also when the check is killed right after it, for Codex and Claude');

    // The record cannot be written: the pass goes all the same, and the check says what it found.
    const blocked = async () => { await reset([pass(next)], next); fs.mkdirSync(attemptFile(next), { recursive: true, mode: 0o700 }); set('release'); set('manual'); };
    const outcome = run('codex') + '.then(code => console.log(\'code \' + code), error => console.log(\'error \' + error.message))';
    await blocked();
    set('hit-locked');
    let out = await call(outcome);
    assert.deepEqual(savedPasses(), []);
    assert.match(out, /Lockdown probe failed\..*\ncode 2$/);
    ok('A breach whose record cannot be written still revokes the pass, also from the loopback server');

    await blocked();
    set('breach');
    set('slow');
    out = await call(outcome);
    assert.deepEqual(savedPasses(), []);
    assert.match(out, /Lockdown probe incomplete\..*\nerror timed out$/);
    ok('A record that cannot be written at the end hides neither the error nor the closing line');

    // A background check that is running when a manual one starts.
    await reset([pass(old)], next);
    assert.equal(await call(), running);
    await waitFor(() => lines('starts').length > 0);
    set('manual');
    set('breach');
    assert.match(await call(outcome), /error Another ChatGPT \(Codex\) safety check is running/);
    fs.rmSync(file('manual'));
    fs.rmSync(file('breach'));
    set('release');
    await settled(next);
    assert.deepEqual(lines('starts'), [next]);
    // So its pass is saved before the manual check can fail, and nothing restores the player afterwards.
    set('breach');
    assert.match(await manual(), /^ChatGPT \(Codex\) failed its safety check/);
    assert.deepEqual(savedPasses(), []);
    ok('A manual check and a background check never run at the same time');

    const claudePass = (value, recipe) => ({ provider: 'claude', platform: process.platform, recipe, version: value, passed: true });
    const claudeAttempt = path.join(probes, 'claude-auto-' +
      createHash('sha256').update(recipes.claude.id + '\n' + next).digest('hex') + '.json');
    await reset([claudePass(old, 'claude-stream-json-0')], next);
    set('release');
    assert.equal(await call(refusal('claude')),
      'Claude is unavailable. spar was updated, so its safety check is running now. Try again in a few minutes.');
    await waitFor(() => fs.existsSync(claudeAttempt) && JSON.parse(fs.readFileSync(claudeAttempt, 'utf8')).status !== 'running' &&
      !fs.existsSync(path.join(probes, 'claude-auto-probe.lock')));
    assert.deepEqual(lines('starts'), [next]);
    assert.equal(await call(refusal('claude')), 'null');
    await reset([claudePass(old, recipes.claude.id)], next);
    assert.equal(await call(refusal('claude')), 'null');
    assert.deepEqual(lines('workers'), []);
    ok('A changed Claude recipe starts its own check, and a new Claude version keeps its pass');

    // The connector and the bridge need the hub, which Node 18 and 20 cannot open. The rest runs there too.
    if (require('../lib/hub/store').sqlite()) {
      // Nothing asks for a player here: starting is enough. A reload after a spar update starts the same worker.
      const { openHub, addAccount } = require('../lib/hub/store');
      const hub = openHub(path.join(home, 'hub'));
      addAccount(hub, 'local', 'starter');
      hub.close();
      const started = async (args, extra, prepare) => {
        await reset([pass(old)], next);
        set('release');
        prepare?.();
        const env = { ...process.env, HOME: home, USERPROFILE: home, SPAR_HUB_DIR: path.join(home, 'hub'), CODEX_HOME: codexHome,
          NODE_OPTIONS: (process.env.NODE_OPTIONS ?? '') + ' --require "' + preload.replaceAll('\\', '/') + '"', ...extra };
        delete env.SPAR_TEST_DISABLE_AUTO_PROBE;
        const child = spawn(process.execPath, [path.join(repo, 'bin', 'spar.js'), ...args], { cwd: repo, env, stdio: ['pipe', 'ignore', 'pipe'] });
        let stderr = '';
        child.stderr.on('data', data => { stderr += data; });
        const closed = new Promise(resolve => child.once('close', resolve));
        try {
          await waitFor(() => lines('starts').length === 1).catch(error => { throw new Error(error.message + '\n' + stderr); });
          await settled(next);
        } finally {
          child.stdin.end();
          child.kill();
          await closed;
        }
      };
      await started(['mcp', '--as', 'starter'], {});
      await started(['mcp', '--as', 'starter'], { SPAR_MCP_NO_RELOAD: '1' });
      ok('A starting connector checks an updated Codex before anyone asks');

      await call("require('./lib/remote/state').storage().init()");
      // With a worker process (also the one a reload starts) and without one.
      for (const extra of [{}, { SPAR_REMOTE_NO_RELOAD: '1' }]) {
        await started(['remote', 'start', '--synthetic'], extra, () => set('fake-listen'));
      }
      ok('A starting remote bridge checks an updated Codex before anyone asks');
    }

    await reset([pass(old)], next);
    set('release');
    set('nohit');
    assert.equal(await call(), running);
    await settled(next);
    assert.deepEqual(savedPasses().map(entry => entry.version), [old]);
    assert.equal(await call(), 'The ChatGPT (Codex) safety check could not complete (the probe could not verify the controls). ' +
      'spar will try again tomorrow. On this computer, run spar runs probe codex to check now.');
    assert.deepEqual(lines('starts'), [next]);
    ok('A check without a pass or breach leaves saved passes alone and waits a day');

    await reset([pass(old)], next);
    set('release');
    fs.mkdirSync(probes, { mode: 0o700 });
    const seed = age => {
      for (const other of ['1', '2', '3']) fs.writeFileSync(attemptFile(other),
        JSON.stringify({ started: Date.now() - age, pid: 1, status: 'passed', turnStarted: true }));
    };
    seed(60 * 60_000);
    assert.equal(await call(), 'spar already ran 3 automatic ChatGPT (Codex) safety checks in 24 hours. ' +
      'On this computer, run spar runs probe codex to check now.');
    assert.deepEqual(lines('workers'), []);
    seed(25 * 60 * 60_000);
    assert.equal(await call(), running);
    await settled(next);
    assert.deepEqual(lines('starts'), [next]);
    ok('At most three automatic Codex checks start in a day');

    await reset([pass(old)], next);
    set('release');
    set('refuse');
    assert.equal(await call(), running);
    await settled(next);
    assert.equal(readAttempt(next).turnStarted, false);
    assert.match(await call(), /usage limits interrupted the check.*spar will try again in a few minutes\./);
    assert.equal(lines('workers').length, 1);
    fs.rmSync(file('refuse'));
    fs.writeFileSync(attemptFile(next), JSON.stringify({ ...readAttempt(next), started: Date.now() - 6 * 60_000 }));
    assert.equal(await call(), running);
    await waitFor(() => lines('starts').length === 1);
    await settled(next);
    assert.equal(lines('workers').length, 2);
    ok('A check that ended before any turn is retried after five minutes');

    await reset([pass(old)], next);
    fs.mkdirSync(probes, { mode: 0o700 });
    fs.writeFileSync(attemptFile(next), JSON.stringify({ started: Date.now(), pid: 2147483647, status: 'running', turnStarted: true }));
    assert.match(await call(), /\(the check stopped before it finished\)\. spar will try again tomorrow\./);
    assert.deepEqual(lines('workers'), []);
    ok('A dead Codex worker that used a turn cools down');

    await reset([pass(old)], next);
    fs.writeFileSync(path.join(base, 'STOP'), JSON.stringify({ who: 'test', when: new Date().toISOString(), reason: 'test' }));
    assert.equal(await call(), byHand);
    fs.rmSync(path.join(base, 'STOP'));
    assert.equal(await call(`const recipes = require('./lib/connector-recipes');
      console.log(recipes.withoutProbes(() => recipes.connectorRefusal('codex')))`),
    'ChatGPT (Codex) is unavailable for turns with no tools. Run spar runs probe codex for the installed CLI version.');
    assert.deepEqual(lines('workers'), []);
    ok('spar stop and turns with no tools start no Codex check');

    if (process.platform === 'darwin') {
      await reset([pass(old)], next);
      set('release');
      await call("require('./lib/hub/autocapture').captureTick(() => 0)");
      await settled(next);
      assert.deepEqual(lines('starts'), [next]);
      ok('The macOS capture tick starts the Codex check');
    }
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    // Every step is tried. The error of the test itself goes first, then the first one of these.
    let first;
    const step = async work => {
      try { await work(); } catch (error) { first ??= error; }
    };
    await step(() => fs.writeFileSync(file('release'), ''));
    await step(ended);
    await step(() => remove(home));
    if (first && !failed) throw first;
  }
};

if (require.main === module) {
  module.exports(message => console.log('ok ' + message)).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
