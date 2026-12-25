'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fork, spawnSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');

const SHARD_FLAG = '--spar-shard';

// These run alone, after the pool drains. All network fixtures request ephemeral ports.
const serial = new Map([
  ['runner', 'runs nested worker pools to test the coordinator'],
  ['connector-leases', 'suspends owners and measures heartbeat expiry'],
  ['deadline-partial', 'measures partial output against player deadlines'],
  ['agy-busy', 'measures contention while another launcher holds a lock'],
]);

// Recorded macOS Node 25 measurements in milliseconds. Start long jobs first,
// then take the next pending job whenever any worker finishes.
const durations = {
  'active': 5677,
  'agy': 8972,
  'agy-busy': 45975,
  'anthropic-budget': 10334,
  'anthropic-connector': 14435,
  'api-keys': 8444,
  'chat': 31464,
  'code': 87286,
  'connector-leases': 27163,
  'connector-probe': 17557,
  'gemini': 34945,
  'gemini-api': 5498,
  'gemini-reprobe': 10197,
  'grok': 131000,
  'grok-code': 153000,
  'grok-probe': 139000,
  'grok-probe-faults': 162000,
  'grok-review': 90000,
  'grok-units': 105000,
  'history': 21565,
  'hub': 53234,
  'hub-gemini': 27480,
  'hub-sync': 3649,
  'hub-sync-fixes': 39441,
  'hub-sync-merge': 5064,
  'hub-sync-review': 16414,
  'hub-sync-transfer': 6944,
  'image': 27996,
  'input': 13783,
  'ledger': 6130,
  'lint': 6982,
  'mcp-errors': 6382,
  'mcp-reload': 3803,
  'no-tools': 20000,
  'one-call': 12748,
  'openai-api': 7157,
  'plan': 22799,
  'player-env': 10321,
  'private-material': 11185,
  'profiles': 14469,
  'quarantine': 70000,
  'quarantine-orders-1': 85000,
  'quarantine-orders-2': 85000,
  'quarantine-orders-3': 85000,
  'recall': 9553,
  'recall-hardening': 4895,
  'redaction': 32039,
  'remote-private': 39682,
  'remote-reload': 98458,
  'run-access': 2144,
  'run-engine': 3254,
  'runner': 3421,
  'runs': 133311,
  'stop': 10813,
  'terminal': 3299,
  'usage': 18265,
  'websync-status': 5674,
};

function longestFirst(a, b) {
  const duration = name => Object.hasOwn(durations, name) ? durations[name] : Number.MAX_SAFE_INTEGER;
  // Weekly has 54 to 67 CLI starts. Give it the first unmeasured slot.
  return duration(b) - duration(a) || Number(b === 'weekly') - Number(a === 'weekly');
}

function isWorker() {
  return Boolean(process.send && process.argv[2] === SHARD_FLAG && typeof process.argv[3] === 'string');
}

function workers(value, cpus = os.cpus().length) {
  if (value === undefined || value === '') return Math.max(1, Math.min(4, Math.floor(cpus / 2)));
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) throw Error('SPAR_TEST_WORKERS must be a positive integer');
  return Number(value);
}

function verify(expected, actual) {
  const missing = new Set(expected);
  if (missing.size !== expected.length) throw Error('duplicate registration');
  for (const name of actual) {
    if (!missing.delete(name)) throw Error('duplicate or unexpected check: ' + name);
  }
  if (missing.size) throw Error('missing checks: ' + [...missing].join(', '));
}

function killTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    try { spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true, timeout: 5000 }); } catch { /* exited */ }
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* exited */ }
  }
  try { child.kill('SIGKILL'); } catch { /* exited */ }
}

function cleanupDirs(dirs) {
  for (const dir of dirs) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch { /* best-effort */ }
  }
}

function launch(file, name, timeout, isolateDir, active) {
  return new Promise(resolve => {
    const start = performance.now();
    const dirs = [];
    const env = { ...process.env };
    delete env.SPAR_TEST_NAMES;
    if (isolateDir) {
      const home = fs.mkdtempSync(path.join(isolateDir, '.home-shard-'));
      const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-suite-'));
      const claudeConfig = fs.mkdtempSync(path.join(isolateDir, '.claude-config-shard-'));
      dirs.push(home, temp, claudeConfig);
      env.SPAR_TEST_HOME = home;
      env.SPAR_TEST_TEMP = temp;
      env.SPAR_TEST_CLAUDE_CONFIG = claudeConfig;
    }
    const child = fork(file, [SHARD_FLAG, name], {
      silent: true,
      detached: process.platform !== 'win32',
      windowsHide: true,
      env,
      execArgv: process.execArgv.filter(a => a === '--experimental-sqlite'),
    });
    const entry = { child, dirs };
    active.add(entry);
    const reports = [], received = [];
    let output = '', failure, settled = false, grace;

    function settle(code, signal) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      active.delete(entry);
      cleanupDirs(dirs);
      if (code !== 0) failure ||= signal || 'exit ' + code;
      try {
        verify([name], reports.map(report => report.name));
        const report = reports[0];
        if (report.count !== received.length || report.checks.length !== received.length ||
            received.some((check, index) => check !== report.checks[index])) {
          throw Error('check report mismatch: ' + name);
        }
      } catch (error) { failure ||= error.message; }
      const ms = Math.round(performance.now() - start);
      const header = '[' + name + '] ' + ms + 'ms' + (failure ? ' FAILED ' + failure : '');
      const body = output.trimEnd();
      console.log(body ? header + '\n' + body : header);
      resolve({ name, ms, failure, reports });
    }

    const timer = setTimeout(() => {
      failure = 'timeout';
      killTree(child);
      grace = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        settle(null, 'SIGKILL');
      }, 1500);
      grace.unref();
    }, timeout);

    child.on('error', error => {
      failure ||= error.message;
      if (!child.pid) settle(1, null);
    });
    child.on('message', report => {
      if (typeof report?.check === 'string' && !reports.length) {
        received.push(report.check);
      } else if (typeof report?.name !== 'string' || !Array.isArray(report.checks)) {
        failure ||= 'invalid completion';
      } else {
        reports.push(report);
      }
    });
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8').on('data', chunk => { output += chunk; });
    }
    child.on('close', settle);
  });
}

async function run(file, names, count, timeout, isolateDir, runPart) {
  const start = performance.now();
  const results = [];
  const active = new Set();
  const onSignal = signal => {
    for (const entry of active) {
      killTree(entry.child);
      cleanupDirs(entry.dirs);
    }
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    const pool = names.filter(name => !serial.has(name));
    const alone = count === 1 ? names : names.filter(name => serial.has(name));
    pool.sort(longestFirst);
    async function next() {
      while (pool.length) results.push(await launch(file, pool.shift(), timeout, isolateDir, active));
    }
    if (count > 1) await Promise.all(Array.from({ length: Math.min(pool.length, count) }, next));
    for (const name of alone) {
      if (count !== 1 || name !== 'runner') {
        results.push(await launch(file, name, timeout, isolateDir, active));
        continue;
      }
      // Leave the only worker slot free for fixtures.
      const began = performance.now();
      const reports = [];
      let failure;
      try { reports.push(await runPart(name)); } catch (error) { failure = String(error); }
      const ms = Math.round(performance.now() - began);
      console.log('[runner] ' + ms + 'ms' + (failure ? ' FAILED ' + failure : ''));
      results.push({ name, ms, failure, reports });
    }
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
  const slow = [...results].sort((a, b) => b.ms - a.ms).slice(0, 5);
  console.log('Wall time ' + ((performance.now() - start) / 1000).toFixed(2) + 's. Slowest parts: ' +
    slow.map(r => r.name + ' ' + r.ms + 'ms').join(', '));
  const failed = results.filter(r => r.failure);
  const passed = results.filter(r => !r.failure).flatMap(r => r.reports);
  const runner = passed.find(report => report.name === 'runner');
  if (runner) console.log('runner self tests: ' + runner.count);
  const checks = passed.filter(report => report !== runner).flatMap(report => report.checks);
  console.log(checks.length + ' checks passed in ' + passed.length + '/' + names.length + ' parts');
  verify(names, results.map(r => r.name));
  if (failed.length) {
    throw Error('failed parts (' + failed.length + '): ' + failed.map(r => r.name + ' (' + r.failure + ')').join(', '));
  }
  verify(names, passed.map(report => report.name));
  const all = passed.flatMap(report => report.checks);
  verify([...new Set(all)], all);
  if (process.env.SPAR_TEST_NAMES) fs.writeFileSync(process.env.SPAR_TEST_NAMES, checks.sort().map(name => name + '\n').join(''));
}

function suite(file, options = {}) {
  const timeout = typeof options === 'number' ? options : (options.timeout ?? 15 * 60 * 1000);
  const isolateDir = typeof options === 'object' && options ? (options.isolateDir || null) : null;
  const tests = new Map(), checks = [];
  function check(name, fn, { allowEmpty = false } = {}) {
    if (tests.has(name)) throw Error('duplicate registration: ' + name);
    tests.set(name, { fn, allowEmpty });
  }
  function ok(message, detail = '') {
    checks.push(message);
    if (isWorker()) process.send({ check: message });
    console.log('  ✓ ' + message + detail);
  }
  async function runPart(name) {
    if (!tests.has(name)) throw Error('unknown check: ' + name);
    const { fn, allowEmpty } = tests.get(name);
    await fn();
    if (!checks.length && !allowEmpty) throw Error('no checks: ' + name);
    verify([...new Set(checks)], checks);
    return { name, count: checks.length, checks };
  }
  async function main() {
    if (!isWorker()) return run(file, [...tests.keys()], workers(process.env.SPAR_TEST_WORKERS), timeout, isolateDir, runPart);
    const report = await runPart(process.argv[3]);
    await new Promise((resolve, reject) => {
      process.send(report, error => error ? reject(error) : resolve());
    });
    if (process.connected) process.disconnect();
  }
  function start() {
    main().catch(error => {
      // A failing test may have left a server or timer open.
      process.stderr.write((error.stack || String(error)) + '\n', () => process.exit(1));
    });
  }
  return { check, start, ok };
}

module.exports = { isWorker, longestFirst, suite, verify, workers };
