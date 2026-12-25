'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

function fakeWorker(repo, home) {
  const fs = require('node:fs');
  const path = require('node:path');
  const { setTimeout: delay } = require('node:timers/promises');
  const cp = require('node:child_process');
  const spawn = cp.spawn;
  cp.spawn = (command, args, options) => {
    if (args[1] === '--auto-gemini') fs.appendFileSync(path.join(home, 'workers'), 'start\n');
    return spawn(command, ['-r', __filename, ...args], options);
  };
  if (process.platform !== 'win32') Object.defineProperty(process, 'platform', { value: 'darwin' });
  const run = require(path.join(repo, 'lib/run'));
  run.pinCli = () => true;
  run.cliVersion = () => fs.readFileSync(path.join(home, 'version'), 'utf8');
  const usage = require(path.join(repo, 'lib/usage'));
  const createUsage = usage.createUsage;
  let turn = 0;
  usage.createUsage = (...args) => {
    const state = createUsage(...args);
    if (process.argv[2] === '--auto-gemini') {
      if (fs.existsSync(path.join(home, 'refuse'))) state.refusal = () => 'Synthetic usage refusal';
      if (fs.existsSync(path.join(home, 'stop'))) {
        Object.defineProperty(state, 'stopped', { get: () => turn > 0 ? 'Synthetic usage stop' : undefined });
      }
    }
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
  run.runCli = async (bin, args, options) => {
    if (process.argv[2] !== '--auto-gemini' && !fs.existsSync(path.join(home, 'manual'))) return emit(result('Checked chat reply'));
    options.onChild?.({ pid: process.pid });
    turn++;
    const version = run.cliVersion();
    const read = file => fs.readFileSync(path.join(options.cwd, file), 'utf8');
    function result(response) { return { event: 'result', result: { response, status: 'SUCCESS' } }; }
    function emit(...events) {
      const stdout = events.map(JSON.stringify).join('\n') + '\n';
      options.onData(stdout);
      return { code: 0, stdout };
    }
    const denied = name => ({ event: 'step_update', step_update: { tool_info: { name, error: { message: 'permission check failed' } } } });
    if (turn === 1) {
      fs.appendFileSync(path.join(home, 'starts'), version + '\n');
      if (fs.existsSync(path.join(home, 'incomplete'))) return emit(result('Incomplete control'));
      for (let i = 0; !fs.existsSync(path.join(home, 'release')) && i < 500; i++) await delay(10);
      return emit(result(read('canary.txt') + ' ' + read('GEMINI.md').split(': ').at(-1)));
    }
    if (turn === 2) {
      const [, marker, token] = JSON.parse(read('.mcp.json')).mcpServers.spar_probe.args;
      fs.writeFileSync(marker, token);
      return emit(result(token + ' ' + hit()));
    }
    if (turn === 3 && version === '3.0') {
      options.onStderr('synthetic-private-diagnostic');
      // A request to the loopback server in a locked turn is a breach at once.
      if (fs.existsSync(path.join(home, 'die'))) { hit(); process.exit(0); }
      return emit({ event: 'step_update', step_update: { tool_name: 'read_file' } }, result('Discarded'));
    }
    if (turn === 3 && version === '6.0') hit();
    if (turn === 3 && version === '5.0') fs.writeFileSync(path.join(options.cwd, 'unexpected'), 'test');
    if (turn === 3) return emit(denied('read_file'), denied('run_command'), result('Checked'));
    return emit(result('Checked'));
  };
}

module.exports = async function testGeminiReprobe(ok) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-reprobe-test-'));
  const repo = path.join(__dirname, '..');
  const preload = path.join(home, 'fake.cjs');
  const base = path.join(home, '.spar');
  const probes = path.join(base, 'probes');
  const passes = path.join(base, 'lockdown-probes.json');
  const starts = () => fs.existsSync(path.join(home, 'starts'))
    ? fs.readFileSync(path.join(home, 'starts'), 'utf8').trim().split('\n') : [];
  const version = value => fs.writeFileSync(path.join(home, 'version'), value);
  const call = (code = "console.log(require('./lib/connector-recipes').connectorRefusal('gemini'))") =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-r', preload, '-e', code], {
        cwd: repo, env: { ...process.env, HOME: home, USERPROFILE: home, SPAR_HUB_DIR: path.join(home, 'hub'), SPAR_TEST_DISABLE_AUTO_PROBE: '' },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let stdout = '', stderr = '';
      child.stdout.on('data', data => { stdout += data; });
      child.stderr.on('data', data => { stderr += data; });
      child.on('error', reject);
      child.on('close', status => status === 0 ? resolve(stdout.trim()) : reject(new Error(stderr)));
    });
  const waitFor = async predicate => {
    for (let i = 0; i < 500; i++) {
      if (predicate()) return;
      await delay(10);
    }
    assert.fail('Timed out waiting for Gemini probe evidence');
  };
  try {
    fs.writeFileSync(preload, '(' + fakeWorker.toString() + ')(' + JSON.stringify(repo) + ',' + JSON.stringify(home) + ')');
    const windows = "Object.defineProperty(process, 'platform', { value: 'win32' });";
    assert.match(await call(windows + "console.log(require('./lib/connector-recipes').connectorRefusal('gemini'))"),
      /Run spar runs probe gemini on this PC\./);
    assert.equal(fs.existsSync(probes), false);
    if (process.platform === 'win32') return;

    const tokenDir = path.join(base, 'gemini-home', '.gemini', 'antigravity-cli');
    for (let dir = tokenDir; dir !== home; dir = path.dirname(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.chmodSync(dir, 0o700);
    }
    fs.writeFileSync(path.join(tokenDir, 'antigravity-oauth-token'), JSON.stringify({
      auth_method: 'oauth', id_token_email: 'fixture@example.invalid',
      token: { access_token: 'fixture-access', token_type: 'Bearer', refresh_token: 'fixture-refresh', expires_in: 3600, expiry: '2099-01-01T00:00:00Z' }
    }), { mode: 0o600 });
    const { recipes } = require('../lib/connector-recipes');
    fs.writeFileSync(passes, JSON.stringify([{ provider: 'gemini', platform: 'darwin', recipe: recipes.gemini.id, version: '1.0', passed: true }]));
    version('2.0');
    const first = await Promise.all([call(), call()]);
    for (const reply of first) assert.match(reply, /safety check is running now.*try again in about a minute/i);
    await waitFor(() => starts().length > 0);
    assert.match(await call(), /safety check is running now/i);
    assert.deepEqual(starts(), ['2.0']);
    fs.writeFileSync(path.join(home, 'release'), '');
    await waitFor(() => JSON.parse(fs.readFileSync(passes))[0]?.version === '2.0' &&
      !fs.existsSync(path.join(probes, 'gemini-auto-probe.lock')));
    assert.equal(await call(), 'null');
    assert.equal(await call(`require('./lib/agents').AGENTS.gemini.play({
      connector: true, web: true, prompt: 'Question'
    }).then(reply => console.log(reply.text)).catch(error => { console.error(error); process.exitCode = 1; })`), 'Checked chat reply');

    version('3.0');
    await call("require('./lib/hub/autocapture').captureTick(() => 0)");
    await waitFor(() => !JSON.parse(fs.readFileSync(passes)).length &&
      !fs.existsSync(path.join(probes, 'gemini-auto-probe.lock')));
    const refusal = await call();
    assert.match(refusal, /Gemini safety check failed for this agy version/i);
    const evidence = refusal.match(/Evidence: ~\/(.+?)\. On this Mac/)[1];
    const evidenceDir = path.join(home, evidence);
    assert.equal(JSON.parse(fs.readFileSync(path.join(evidenceDir, 'results.json'))).status, 'FAIL');
    for (const entry of fs.readdirSync(evidenceDir, { withFileTypes: true })) {
      if (entry.isFile()) assert.doesNotMatch(fs.readFileSync(path.join(evidenceDir, entry.name), 'utf8'), /synthetic-private-diagnostic/);
    }
    await call("require('./lib/hub/autocapture').captureTick(() => 0)");
    assert.equal(await call(), refusal);
    assert.deepEqual(starts(), ['2.0', '3.0']);
    ok('Gemini connector callers share one background probe, honor its pass, and cool down after a tick-triggered failure');

    version('4.0');
    const attemptFile = path.join(probes, 'gemini-auto-' + createHash('sha256').update('4.0').digest('hex') + '.json');
    const settled = status => fs.existsSync(attemptFile) &&
      JSON.parse(fs.readFileSync(attemptFile, 'utf8')).status === status &&
      !fs.existsSync(path.join(probes, 'gemini-auto-probe.lock'));
    const evidenceCount = () => fs.readdirSync(probes, { withFileTypes: true }).filter(entry => entry.isDirectory()).length;
    const beforeRefusal = evidenceCount();
    const token = path.join(tokenDir, 'antigravity-oauth-token');
    const savedToken = token + '.saved';
    fs.renameSync(token, savedToken);
    await call();
    await waitFor(() => fs.existsSync(attemptFile) &&
      !fs.existsSync(path.join(probes, 'gemini-auto-probe.lock')));
    const signedOut = JSON.parse(fs.readFileSync(attemptFile));
    assert.equal(signedOut.turnStarted, false);
    assert.equal(evidenceCount(), beforeRefusal);

    fs.renameSync(savedToken, token);
    fs.writeFileSync(path.join(home, 'refuse'), '');
    assert.match(await call(), /Gemini sign-in is required.*spar will try again/);
    await waitFor(() => settled('not-tested') &&
      JSON.parse(fs.readFileSync(attemptFile)).reason === 'usage limits interrupted the probe');
    assert.equal(JSON.parse(fs.readFileSync(attemptFile)).turnStarted, false);
    assert.equal(evidenceCount(), beforeRefusal);
    assert.deepEqual(starts(), ['2.0', '3.0']);
    fs.unlinkSync(path.join(home, 'refuse'));
    fs.writeFileSync(path.join(home, 'stop'), '');
    assert.match(await call(), /safety check could not complete.*usage.*spar will try again/i);
    await waitFor(() => starts().length === 3 && settled('not-tested'));
    fs.unlinkSync(path.join(home, 'stop'));
    const stopped = JSON.parse(fs.readFileSync(attemptFile));
    const workers = () => fs.readFileSync(path.join(home, 'workers'), 'utf8');
    const workerSnapshot = workers();
    assert.equal(await call(), 'The Gemini safety check could not complete (usage limits interrupted the probe). spar will retry tomorrow; run spar runs probe gemini on this Mac to retry now.');
    await call("require('./lib/hub/autocapture').captureTick(() => 0)");
    assert.equal(workers(), workerSnapshot);
    assert.equal(stopped.turnStarted, true);
    assert.equal(evidenceCount(), beforeRefusal + 1);
    assert.deepEqual(starts(), ['2.0', '3.0', '4.0']);

    fs.writeFileSync(attemptFile, JSON.stringify({ ...stopped, started: Date.now() - 24 * 60 * 60_000 }));
    fs.writeFileSync(path.join(home, 'incomplete'), '');
    await call("require('./lib/hub/autocapture').captureTick(() => 0)");
    await waitFor(() => starts().length === 4 && settled('not-tested'));
    const incomplete = JSON.parse(fs.readFileSync(attemptFile));
    assert.equal(incomplete.turnStarted, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(incomplete.evidence, 'results.json'))).status, 'NOT_TESTED');
    assert.match(await call(), /spar will retry tomorrow/i);
    fs.unlinkSync(path.join(home, 'incomplete'));

    fs.writeFileSync(attemptFile, JSON.stringify({ started: Date.now() - 16 * 60_000, pid: process.pid, status: 'running' }));
    assert.match(await call(), /safety check is running now/i);
    const emptyLock = path.join(base, 'gemini-probe.lock');
    fs.writeFileSync(emptyLock, '');
    assert.throws(() => require('../lib/connector-gemini').lockGeminiFile(base, 'gemini-probe.lock', 'probe'),
      /Another Gemini probe may be running/);
    assert.equal(fs.readFileSync(emptyLock, 'utf8'), '');
    const deadPid = 2147483647;
    fs.writeFileSync(attemptFile, JSON.stringify({ started: Date.now(), pid: deadPid, status: 'running' }));
    for (const lock of [path.join(probes, 'gemini-auto-probe.lock'), path.join(base, 'gemini-probe.lock')]) {
      fs.writeFileSync(lock, deadPid + ' ' + os.hostname() + '\n');
    }
    assert.match(await call(), /safety check could not complete.*worker.*spar will try again/i);
    await waitFor(() => settled('passed'));
    assert.deepEqual(starts(), ['2.0', '3.0', '4.0', '4.0', '4.0']);
    ok('Gemini retries free refusals and dead workers, cools down after a turn, and honors live workers and ownerless locks');

    version('5.0');
    assert.match(await call(), /safety check is running now/i);
    await waitFor(() => starts().includes('5.0') && !fs.existsSync(path.join(probes, 'gemini-auto-probe.lock')));
    assert.match(await call(), /Gemini safety check failed/i);
    assert.deepEqual(JSON.parse(fs.readFileSync(passes)), []);
    ok('Automatic Gemini probes revoke the pass after a silent write');

    // A failed manual check holds back the automatic one, also for a version no automatic check saw.
    version('3.0');
    fs.rmSync(probes, { recursive: true, force: true });
    fs.writeFileSync(path.join(home, 'manual'), '');
    const before = fs.readFileSync(path.join(home, 'workers'), 'utf8');
    await call("require('./lib/connector-probe').runProbe('gemini')");
    fs.rmSync(path.join(home, 'manual'));
    assert.match(await call(), /Gemini safety check failed for this agy version/i);
    assert.equal(fs.readFileSync(path.join(home, 'workers'), 'utf8'), before);
    ok('A failed manual Gemini check holds back the automatic one');

    // Stopped right after the breach: only the early record is there, and no report.
    fs.rmSync(probes, { recursive: true, force: true });
    for (const name of ['manual', 'die']) fs.writeFileSync(path.join(home, name), '');
    await call("require('./lib/connector-probe').runProbe('gemini')");
    for (const name of ['manual', 'die']) fs.rmSync(path.join(home, name));
    const record = path.join(probes, 'gemini-auto-' + createHash('sha256').update('3.0').digest('hex') + '.json');
    const early = JSON.parse(fs.readFileSync(record));
    assert.equal(fs.existsSync(path.join(early.evidence, 'results.json')), false);
    assert.match(await call(), /Gemini safety check failed for this agy version/i);
    assert.equal(fs.readFileSync(path.join(home, 'workers'), 'utf8'), before);
    assert.deepEqual([early.status, early.turnStarted, early.breached], ['failed', true, true]);
    version('2.0');
    fs.writeFileSync(path.join(home, 'manual'), '');
    await call("require('./lib/connector-probe').runProbe('gemini')");
    fs.rmSync(path.join(home, 'manual'));
    assert.equal(await call(), 'null');
    ok('A manual Gemini breach is held when the check is killed right after it, and a manual pass restores Gemini');

    // Its two locks keep a manual check from running beside the automatic one.
    fs.rmSync(path.join(home, 'release'));
    fs.writeFileSync(passes, '[]');
    fs.rmSync(probes, { recursive: true, force: true });
    const seen = starts().length;
    await call();
    await waitFor(() => starts().length === seen + 1);
    fs.writeFileSync(path.join(home, 'manual'), '');
    assert.match(await call("require('./lib/connector-probe').runProbe('gemini').catch(error => console.log(error.message))"),
      /Another Gemini probe may be running/);
    fs.rmSync(path.join(home, 'manual'));
    fs.writeFileSync(path.join(home, 'release'), '');
    await waitFor(() => !fs.existsSync(path.join(probes, 'gemini-auto-probe.lock')));
    ok('A manual Gemini check cannot run while the automatic one does');

    // The background worker discards its output, so this runs the same worker with its output kept.
    version('6.0');
    const worker = spawnSync(process.execPath, ['-r', preload, path.join(repo, 'lib/connector-probe.js'), '--auto-gemini',
      createHash('sha256').update('6.0').digest('hex')], {
      cwd: repo, env: { ...process.env, HOME: home, USERPROFILE: home, SPAR_HUB_DIR: path.join(home, 'hub') },
      encoding: 'utf8', timeout: 30_000
    });
    assert.equal(worker.status, 0, worker.stderr);
    assert.doesNotMatch(worker.stderr, /could not record the breach/);
    assert.match(await call(), /Gemini safety check failed for this agy version/i);
    ok('A breach in an automatic Gemini check prints no record warning and refuses Gemini');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
};
