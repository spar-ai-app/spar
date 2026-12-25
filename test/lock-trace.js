'use strict';

const assert = require('node:assert/strict');
const { execFile, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const windows = process.platform === 'win32';
const directoryLink = windows ? 'junction' : 'dir';
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-test-'));
Object.assign(process.env, { HOME: home, USERPROFILE: home, SPAR_HUB_DIR: path.join(home, '.spar', 'hub') });
const live = process.env.SPAR_HUB_DIR;
const marker = 'PRIVATE-MARKER-931';
const warning = 'spar sync: one write took 77 ms (limit 50 ms). ' +
  'It could not be split further, so it was committed to let sync advance.';
// Keep both home lookups inside the fixture, including the OS account lookup.
const preload = path.join(home, 'home.cjs');
fs.writeFileSync(preload, `
  const os = require('node:os'), userInfo = os.userInfo;
  os.userInfo = (...args) => ({ ...userInfo(...args), homedir: process.env.HOME });
  if (process.argv.includes('--matches') && process.argv.includes('--saves')) {
    const warn = () => console.error(${JSON.stringify(warning)});
    warn();
    process.once('beforeExit', warn);
  }
  // A thread of the run itself keeps its limit, so a blocked parent cannot delay it.
  const { Worker, isMainThread } = require('node:worker_threads');
  if (isMainThread && process.env.TEST_LIMIT_MS) {
    new Worker(\`setTimeout(() => {
      process.kill(process.pid, 'SIGTERM');
      setTimeout(() => process.kill(process.pid, 'SIGKILL'), 5000);
    }, \${Number(process.env.TEST_LIMIT_MS)});\`, { eval: true }).unref();
  }
`);
function readReport(stderr) {
  const reports = stderr.split(/\r?\n/).filter(line => line.startsWith('{"sites"'));
  assert.equal(reports.length, 1, stderr);
  return JSON.parse(reports[0]);
}

// Everything that can explain a failed run: a limit that was reached leaves earlier output in stderr.
const why = ({ status, signal, error, stderr }) =>
  `status ${status}, signal ${signal}, error ${error?.message ?? 'none'}\n${stderr}`;

const command = args => [...process.execArgv, '-r', preload, require.resolve('../scripts/lock-trace'), ...args];
const options = { encoding: 'utf8', timeout: 60000 };
const began = Date.now();
const timings = [];

// Every child is timed, so a run that reaches its limit shows how far it got.
function record(label, since) {
  const ms = Date.now() - since;
  timings.push({ label, ms });
  // console.error may not flush while the next spawnSync blocks.
  fs.writeSync(2, `timing ${label} ${ms} ms\n`);
}

function child(label, args, extra) {
  const start = Date.now();
  const result = spawnSync(process.execPath, args, { ...options, ...extra });
  record(label, start);
  return result;
}

function run(...args) {
  return child(args.filter(arg => !path.isAbsolute(arg)).join(' '), command(args));
}

// Same as run, but other checks go on while it runs, so the run keeps the limit.
function start(limit, ...args) {
  let child;
  const done = new Promise(resolve => {
    child = execFile(process.execPath, command(args),
      { encoding: 'utf8', env: { ...process.env, TEST_LIMIT_MS: String(limit) } },
      (error, stdout, stderr) => resolve({ status: child.exitCode, signal: child.signalCode, error, stdout, stderr }));
  });
  return { child, done };
}

(async () => {
try {
  assert.equal(why({ status: null, signal: 'SIGTERM', error: new Error('ETIMEDOUT'), stderr: 'Scratch directory' }),
    'status null, signal SIGTERM, error ETIMEDOUT\nScratch directory');
  const sampleReport = '{"sites":{"match":{"count":1}}}';
  assert.throws(() => readReport(warning), assert.AssertionError);
  assert.throws(() => readReport([sampleReport, sampleReport].join('\n')), assert.AssertionError);
  assert.deepEqual(readReport([warning, sampleReport, warning].join('\n')), { sites: { match: { count: 1 } } });
  // A failed check must give exit 1 even when Node only warns about rejections.
  const broken = path.join(home, 'broken.cjs');
  fs.writeFileSync(broken, `require('node:assert/strict').throws = () => { throw Error('forced failed check'); };`);
  const failed = child('failed check', [...process.execArgv, '-r', broken, __filename],
    { env: { ...process.env, NODE_OPTIONS: '--unhandled-rejections=warn' } });
  assert.equal(failed.status, 1, why(failed));
  assert.match(failed.stderr, /forced failed check/);

  const { inside, sparCodes } = require('../scripts/lock-trace');
  const hub = path.resolve(__dirname, '../lib/hub');
  const codes = new Set();
  const settings = new Set(['SPAR_HUB_DIR', 'SPAR_MCP_CHECK_MS', 'SPAR_MCP_START_MS', 'SPAR_MCP_UPGRADE_MS', 'SPAR_MCP_RETIRE_MS', 'SPAR_MCP_ANSWER_MS']);
  for (const file of fs.readdirSync(hub).filter(name => name.endsWith('.js'))) {
    const source = fs.readFileSync(path.join(hub, file), 'utf8');
    for (const [, code] of source.matchAll(/['"`](SPAR_[A-Z0-9_]+)['"`]/g)) {
      if (!settings.has(code)) codes.add(code);
    }
  }
  assert.deepEqual([...sparCodes].sort(), [...codes].sort());
  const roots = [[path.posix, '/'], [path.win32, 'C:\\']];
  assert.deepEqual(roots.map(([paths, root]) => inside(root, paths.join(root, 'hub'), paths)), [true, true]);
  assert.equal(inside('C:\\', 'D:\\hub', path.win32), false);
  const store = require('../lib/hub/store');
  const db = store.openHub(live);
  const sync = require('../lib/hub/sync');
  const peer = path.join(home, 'old-peer');
  fs.mkdirSync(peer);
  const keys = new Map();
  sync.configure(db, peer, { keystore: { put: ({ device }, key) => keys.set(device, key) } });
  const journal = path.join(peer, 'spar-sync', 'v2');
  const before = fs.readdirSync(journal);
  store.addProject(db, marker);
  db.close();
  const file = path.join(live, 'spar.db');
  const original = fs.readFileSync(file);
  const copy = path.join(home, marker);
  fs.mkdirSync(copy);
  const target = path.join(copy, 'spar.db');
  const alias = path.join(home, 'alias');
  fs.symlinkSync(live, alias, directoryLink);
  function refuses(dir) {
    const result = run('--hub', dir);
    assert.equal(result.status, 1, why(result));
    assert.match(result.stderr, /refused/);
    assert.equal(result.stdout, '');
  }
  for (const dir of [path.dirname(live), live, alias]) refuses(dir);
  for (const link of [fs.symlinkSync, fs.linkSync]) {
    link(file, target);
    refuses(copy);
    fs.unlinkSync(target);
  }
  fs.copyFileSync(file, target);
  fs.linkSync(file, target + '-wal');
  refuses(copy);
  fs.unlinkSync(target + '-wal');
  const moved = path.join(home, 'moved');
  fs.renameSync(path.dirname(live), moved);
  fs.symlinkSync(moved, path.dirname(live), directoryLink);
  refuses(path.join(moved, 'hub'));
  const nested = path.join(moved, 'other');
  fs.mkdirSync(nested);
  fs.copyFileSync(file, path.join(nested, 'spar.db'));
  refuses(nested);
  for (const suffix of ['', '-wal', '-shm']) {
    const source = file + suffix;
    if (!suffix) fs.renameSync(file, file + '.saved');
    fs.symlinkSync(target, source);
    refuses(copy);
    fs.unlinkSync(source);
    if (!suffix) fs.renameSync(file + '.saved', file);
  }
  const plain = path.join(home, 'plain');
  store.openHub(plain).close();
  const plainFile = path.join(plain, 'spar.db');
  const bytes = fs.readFileSync(plainFile);
  const help = run('--help');
  assert.equal(help.status, 0, why(help));
  assert.match(help.stdout, /Writer detection is best effort\.\nOn Windows, a copy that any program still has open is refused\./);
  assert.match(help.stdout, /SIGKILL.*private copy/);
  assert.match(help.stdout, /Windows.*taskkill.*kill\(\).*private copy/);
  const custom = path.join(home, 'custom');
  fs.symlinkSync(plain, custom, directoryLink);
  for (const dir of [plain, custom]) {
    process.env.SPAR_HUB_DIR = dir;
    refuses(plain);
  }
  fs.unlinkSync(custom);
  fs.mkdirSync(custom);
  fs.symlinkSync(plainFile, path.join(custom, 'spar.db'));
  refuses(plain);
  process.env.SPAR_HUB_DIR = live;
  const fault = path.join(home, 'fault.cjs');
  fs.writeFileSync(fault, `
    const cp = require('node:child_process'), fork = cp.fork;
    const mode = process.env.TEST_FAULT;
    function defer(method, ...states) {
      const sync = require(${JSON.stringify(require.resolve('../lib/hub/sync'))});
      const original = sync[method];
      sync[method] = (...args) => states.shift() ?? original(...args);
    }
    if (!process.send) {
      if (mode === 'mixed') defer('syncIfEnabled', {
        peers: [{ waiting: 'file unavailable', last_error: { code: 'EACCES' } }]
      });
      cp.fork = (file, args, options) => fork(file, args, {
        ...options, execArgv: [...options.execArgv, '-r', __filename],
        env: { ...process.env, TEST_FAULT: mode }
      });
    } else process.once('message', ({ site }) => {
      if (mode === 'mixed') {
        if (site === 'publish') defer('workerTick', { peers: [], waiting: 'publish unavailable', last_error: { code: '${marker}' } });
        if (site === 'receive') defer('workerTick', { peers: [] }, { peers: [], waiting: 'hub busy' },
          { peers: [], waiting: 'shared folder unavailable', last_error: { code: 'ERR_ACCESS_DENIED' } });
        return;
      }
      if (site !== 'receive') return;
      if (['acl', 'aclText', 'killed'].includes(mode)) {
        const sync = require(${JSON.stringify(require.resolve('../lib/hub/sync'))});
        sync.workerTick = () => {
          if (mode === 'killed') process.kill(process.pid, 'SIGKILL');
          throw Object.assign(Error('${marker}'), { code: 'SPAR_PRIVATE_ACL',
            aclReason: mode === 'acl' ? 'icacls.exe exit 5' : '${marker}' });
        };
        return;
      }
      if (mode.endsWith('_PRIVATE_CUSTOMER_TOKEN')) {
        const sync = require(${JSON.stringify(require.resolve('../lib/hub/sync'))});
        sync.workerTick = () => ({ peers: [], waiting: 'hub busy', last_error: { code: mode } });
        return;
      }
      if (mode === 'private') return defer('workerTick', {
        peers: [], waiting: '${marker}', last_error: { code: '${marker}' }
      });
      if (mode === 'exit') process.exit(17);
      if (mode === 'sql') {
        const sync = require(${JSON.stringify(require.resolve('../lib/hub/sync'))});
        const { DatabaseSync } = require('node:sqlite');
        // A real SQLite error, whose message holds text that must not be shown.
        sync.workerTick = () => new DatabaseSync(':memory:').exec('SELECT * FROM "${marker}"');
        return;
      }
      if (mode === 'codeless') {
        const sync = require(${JSON.stringify(require.resolve('../lib/hub/sync'))});
        sync.workerTick = () => sync.missing['${marker}'];
        return;
      }
      const fs = require('node:fs'), stat = fs.lstatSync;
      let left = mode === 'persistent' ? Infinity : 2;
      let held = mode !== 'held';
      fs.lstatSync = (file, ...args) => {
        const name = require('node:path').basename(file);
        if (mode === 'open' && name === 'spar.db') throw Object.assign(Error('${marker}'), { code: 'EPERM' });
        if (name === 'group' && left-- > 0) {
          if (!held) {
            // Another writer keeps the hub past the 250 ms in which a tick releases its lease.
            held = true;
            const { DatabaseSync } = require('node:sqlite');
            const other = new DatabaseSync(require('node:path').join(process.env.SPAR_HUB_DIR, 'spar.db'));
            other.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
            setTimeout(() => { other.exec('ROLLBACK'); other.close(); }, 600);
          }
          throw Object.assign(Error('${marker}'), { code: mode === 'persistent' ? 'EBUSY' : mode === 'held' ? 'EPERM' : mode });
        }
        return stat(file, ...args);
      };
    });
  `);
  // The limit must stop a run while this process is blocked past it.
  const since = Date.now();
  const limited = start(3000, '--size', '0', '--hold-ms', '6000');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 12000);
  const stopped = await limited.done;
  record('limit', since);
  assert.equal(stopped.status, windows ? 1 : 143, why(stopped));
  assert.ok(timings.some(t => t.label === 'limit' && t.ms >= 12000), 'the limit step is not timed');
  const privateCodes = ['SPAR_PRIVATE_CUSTOMER_TOKEN', 'ERR_PRIVATE_CUSTOMER_TOKEN', 'SQLITE_PRIVATE_CUSTOMER_TOKEN'];
  for (const mode of [...privateCodes, 'sql', 'EPERM', 'held', 'codeless', 'ERR_SQLITE_ERROR', 'exit', 'open', 'persistent', 'private', 'mixed', 'acl', 'aclText', 'killed']) {
    const result = child(mode, [...process.execArgv, '-r', preload, '-r', fault,
      require.resolve('../scripts/lock-trace'), '--size', '0'], { env: { ...process.env, TEST_FAULT: mode } });
    assert.doesNotMatch(result.stdout + result.stderr, new RegExp(marker));
    if (privateCodes.includes(mode)) {
      assert.equal(result.status, 1, why(result));
      assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE_CUSTOMER_TOKEN/);
      assert.deepEqual(readReport(result.stderr).retries, { receive: { 'hub busy other': 4 } });
      assert.match(result.stderr, /^retries receive\s+4 hub busy other$/m);
      assert.match(result.stderr, /failed \(worker receive, hub busy other\)/);
    } else if (mode === 'mixed') {
      assert.equal(result.status, 0, why(result));
      assert.deepEqual(readReport(result.stderr).retries, {
        publish: { 'publish unavailable other': 1 }, peer: { 'file unavailable EACCES': 1 },
        receive: { 'nothing applied yet': 1, 'hub busy': 1, 'shared folder unavailable ERR_ACCESS_DENIED': 1 }
      });
      assert.match(result.stderr, /^retries receive\s+1 shared folder unavailable ERR_ACCESS_DENIED$/m);
      assert.match(result.stderr, /^retries peer\s+1 file unavailable EACCES$/m);
      assert.match(result.stderr, /^retries publish\s+1 publish unavailable other$/m);
    } else if (mode === 'EPERM' || mode === 'held') {
      assert.equal(result.status, 0, why(result));
      const { sites, retries } = readReport(result.stderr);
      assert.deepEqual(retries, { receive: { 'shared folder unavailable EPERM': 2 } });
      assert.match(result.stderr, /receive\s+2 shared folder unavailable EPERM/);
      const receive = result.stdout.trim().split('\n').map(line => JSON.parse(line)).filter(row => row.site === 'receive');
      const durations = (start, ends) => {
        const starts = receive.filter(row => row.event === start);
        return receive.filter(row => ends.includes(row.event)).reduce((sum, row, i) => sum + (row.time - starts[i].time), 0);
      };
      assert.ok(sites.receive.count);
      assert.equal(sites.receive.totalWait, durations('attempt', ['acquired', 'busy']));
      assert.equal(sites.receive.retryPause, durations('waiting', ['resumed']));
      assert.ok(sites.receive.retryPause >= 70);
      assert.ok(result.stderr.includes('retry pause ms receive ' + sites.receive.retryPause.toFixed(1)));
      assert.equal(result.stdout.match(/"event":"waiting"/g)?.length, 2);
    } else {
      assert.equal(result.status, 1, why(result));
      const expected = { exit: /\(worker receive 17\)/, open: /\(worker receive EPERM\)/,
        persistent: /\(worker receive, shared folder unavailable EBUSY\)/, private: /\(worker receive, other other\)/,
        ERR_SQLITE_ERROR: /\(worker receive ERR_SQLITE_ERROR\)/,
        sql: /\(worker receive ERR_SQLITE_ERROR, SQLite 1 SQL logic error\)/,
        codeless: /\(worker receive TypeError at scripts\/lock-trace\.js:\d+\)/,
        acl: /\(worker receive SPAR_PRIVATE_ACL, icacls\.exe exit 5\)/,
        aclText: /\(worker receive SPAR_PRIVATE_ACL\)/,
        killed: windows ? /\(worker receive 1\)/ : /\(worker receive SIGKILL\)/ };
      if (mode === 'persistent') {
        assert.deepEqual(readReport(result.stderr).retries, { receive: { 'shared folder unavailable EBUSY': 4 } });
      }
      assert.match(result.stderr, expected[mode]);
      assert.equal(result.stdout.match(/"event":"waiting"/g)?.length ?? 0, mode === 'persistent' ? 4 : 0);
    }
  }
  const writer = fs.openSync(plainFile, 'r+');
  // Windows itself refuses the exclusive open while this process has the copy open.
  if (windows) refuses(plain);
  // Supply descriptor reports independently of the host's tools and permissions.
  const detector = path.join(home, 'detector.cjs');
  fs.writeFileSync(detector, `
    const fs = require('node:fs');
    // Windows ACL checks still need the real account name.
    require('node:assert/strict').ok(require('node:os').userInfo().username);
    const mode = process.env.TEST_DETECTOR;
    // 'held' and 'free' stand in for Windows, where an open with share mode 0 fails on any open file.
    const windows = mode === 'held' || mode === 'free';
    require('node:os').platform = () => windows ? 'win32' : 'linux';
    const open = fs.openSync;
    fs.openSync = (name, flags, ...args) => {
      if (!windows || typeof flags !== 'number' || !(flags & 0x10000000)) return open(name, flags, ...args);
      if (mode === 'held') throw Object.assign(Error('busy'), { code: 'EBUSY' });
      return open(name, 'r');
    };
    const exists = fs.existsSync;
    fs.existsSync = name => name === '/proc' ? mode === 'proc' :
      name.endsWith('/lsof') ? mode !== 'none' : exists(name);
    const cp = require('node:child_process'), spawn = cp.spawnSync;
    cp.spawnSync = (file, ...args) => file.endsWith('/lsof') ? ({
      status: 0, stderr: '', stdout: mode === 'lsof' ? 'au' : 'a '
    }) : spawn(file, ...args);
    const list = fs.readdirSync, stat = fs.statSync, read = fs.readFileSync;
    fs.readdirSync = (dir, ...args) => dir === '/proc' ? ['123'] :
      dir === '/proc/123/fd' ? ['4'] : list(dir, ...args);
    fs.statSync = (name, ...args) => stat(name === '/proc/123/fd/4' ? process.env.TEST_DB : name, ...args);
    fs.readFileSync = (name, ...args) => name === '/proc/123/fdinfo/4' ? 'flags: 0100002' : read(name, ...args);
  `);
  try {
    for (const mode of ['proc', 'lsof', 'none', 'held', 'free']) {
      const result = child(mode, [...process.execArgv, '-r', preload, '-r', detector,
        require.resolve('../scripts/lock-trace'), '--hub', plain],
      { env: { ...process.env, TEST_DETECTOR: mode, TEST_DB: plainFile } });
      if (mode === 'none' || mode === 'free') assert.equal(result.status, 0, why(result));
      else {
        assert.equal(result.status, 1, why(result));
        assert.match(result.stderr, /refused/);
        assert.equal(result.stdout, '');
      }
    }
  }
  finally { fs.closeSync(writer); }

  // Interrupt a live transaction. Windows kill() cannot deliver console events.
  const hook = path.join(home, 'interrupt.cjs');
  fs.writeFileSync(hook, `
    const cp = require('node:child_process');
    const fork = cp.fork;
    const workers = new Set();
    cp.fork = (...args) => {
      const child = fork(...args);
      workers.add(child);
      child.once('close', () => workers.delete(child));
      child.on('message', value => {
        if (value !== 'holding') return;
        console.error(JSON.stringify({ root: process.env.HOME, workers: [...workers].map(c => c.pid) }));
        if (signal === 'error') {
          // Fail the next start inside wave, with the holder still running.
          for (const worker of workers) worker.send = () => { throw Error('start failed'); };
        } else if (process.platform === 'win32') {
          const [interrupt] = process.listeners('SIGBREAK');
          require('node:assert/strict').ok(process.listeners('SIGINT').includes(interrupt));
          interrupt(signal);
        } else process.kill(process.pid, signal);
      });
      return child;
    };
    const signal = process.env.TEST_SIGNAL;
    const fs = require('node:fs');
    const remove = fs.rmSync;
    fs.rmSync = (dir, options) => {
      if (dir === process.env.HOME) console.error('Workers at removal: ' + workers.size);
      return remove(dir, options);
    };
  `);
  const signals = windows ? [['SIGBREAK', 128 + os.constants.signals.SIGBREAK]] : [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]];
  for (const [signal, code] of [...signals, ['error', 1]]) {
    const result = child(signal, [...process.execArgv, '-r', preload, '-r', hook,
      require.resolve('../scripts/lock-trace'), '--hub', plain, '--hold-ms', '1000'],
    { env: { ...process.env, TEST_SIGNAL: signal, TMPDIR: home, TEMP: home, TMP: home } });
    assert.equal(result.status, code, why(result));
    const lines = result.stderr.split(/\r?\n/);
    const rootIndex = lines.findIndex(line => line.startsWith('{"root"'));
    const { root, workers } = JSON.parse(lines[rootIndex]);
    if (signal === 'error') assert.match(result.stderr, /Replay refused or failed/);
    assert.deepEqual(lines.filter(line => line.startsWith('Scratch directory:')), ['Scratch directory: ' + root]);
    assert.ok(lines.indexOf('Scratch directory: ' + root) < rootIndex);
    assert.equal(workers.length, 4);
    assert.ok(lines.includes('Workers at removal: 0'));
    for (const pid of workers) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    assert.equal(fs.existsSync(root), false);
  }
  const replay = run('--hub', plain, '--matches', '2', '--saves', '4');
  assert.equal(replay.status, 0, why(replay));
  const [, scratch] = /^Scratch directory: (.+)$/m.exec(replay.stderr);
  assert.equal(fs.existsSync(scratch), false);
  assert.deepEqual(fs.readFileSync(plainFile), bytes);
  const lines = replay.stderr.trimEnd().split(/\r?\n/);
  assert.ok(lines.indexOf(warning) >= 0 && lines.indexOf(warning) < lines.indexOf('Scratch directory: ' + scratch));
  assert.ok(lines.lastIndexOf(warning) > lines.findIndex(line => /^deleted\s/.test(line)));
  const metrics = readReport(replay.stderr);
  assert.deepEqual(metrics.missing, {});
  assert.ok(metrics.sites.receive.count && metrics.sites.publish.count);
  assert.ok(metrics.publish.first && metrics.publish.steady);
  assert.equal(metrics.saves.count, 4);
  assert.equal(metrics.saves.gaveUp, 0);
  assert.ok(metrics.saves.longest >= metrics.saves.p95 && metrics.saves.p95 >= metrics.saves.p50);
  assert.equal(new Set(metrics.imports.map(i => i.pid)).size, 2);
  assert.equal(metrics.imports.length, 14);
  assert.equal(metrics.imports.filter(i => i.finished && i.kind === 'new' && i.rewritten === 2).length, 4);
  assert.equal(metrics.imports.filter(i => !i.finished && i.kind === 'unchanged' && i.rewritten === 0).length, 2);
  for (const sample of metrics.imports) {
    const { steps, rewritten, rowWrites } = sample;
    assert.ok(steps.commit > 0 && steps.header > 0 && steps.other > 0);
    assert.ok(steps['rows with search index'].ms >= 0);
    assert.deepEqual(steps['rows with search index'], { ms: rowWrites.new.ms, rows: rewritten });
    assert.equal(rowWrites.new.rows, rewritten);
    assert.deepEqual(rowWrites.changed, { rows: 0, ms: 0 });
    assert.deepEqual(rowWrites.deleted, { rows: 0, ms: 0 });
    if (sample.kind === 'new') assert.ok(rowWrites.new.ms > 0 && rewritten > 0);
    if (sample.kind === 'unchanged') assert.equal(rowWrites.new.ms, 0);
  }
  const header = lines.findIndex(line => /^match writes\s/.test(line));
  assert.ok(header >= 0);
  const table = lines.slice(header).filter(line => !line.startsWith('spar sync: one write took '))
    .map(line => line.trim().split(/\s{2,}/));
  assert.equal(table.length, 5);
  assert.deepEqual(table[0], ['match writes', 'ms', 'rows']);
  for (const [index, name] of ['rows with search index', 'new', 'changed', 'deleted'].entries()) {
    const entries = metrics.imports.map(i => i.rowWrites[name] ?? i.steps[name]);
    assert.deepEqual(table[index + 1], [name, entries.reduce((sum, w) => sum + w.ms, 0).toFixed(3),
      String(entries.reduce((sum, w) => sum + w.rows, 0))]);
  }
  const repeats = metrics.imports.filter(i => i.finished && i.kind === 'unchanged');
  assert.equal(repeats.length, 2);
  assert.ok(repeats.every(i => i.changed === 0 && i.rewritten === 0));
  const comparison = metrics.searchIndex;
  assert.ok(comparison.rows > 0 && comparison.withMs > 0 && comparison.withoutMs > 0);
  assert.equal(comparison.extraMs, comparison.withMs - comparison.withoutMs);
  assert.doesNotMatch(replay.stderr + replay.stdout, /INSERT INTO|UPDATE messages|DELETE FROM|Replay|Recorded/i);
  assert.ok(metrics.imports.some(i => i.kind === 'unchanged' && !i.changed && !i.rewritten));
  assert.ok(metrics.imports.some(i => i.kind === 'longer' && i.changed === 2 && i.rewritten === 2));
  assert.match(replay.stderr, /writer.*holds/);
  for (const args of [['--matches', '13'], ['--matches', '0'], ['--saves', '0'], ['--saves', '1.5']]) {
    const bad = run(...args);
    assert.equal(bad.status, 1, why(bad));
    assert.match(bad.stderr, /\(copy Error at scripts\/lock-trace\.js:\d+\)/);
  }
  const result = run('--hub', copy, '--hold-ms', '2000');
  assert.equal(result.status, 0, why(result));
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(marker));
  assert.deepEqual(fs.readdirSync(journal), before);
  assert.deepEqual(fs.readFileSync(target), original);
  assert.deepEqual(fs.readFileSync(file), original);
  const rows = result.stdout.trim().split('\n').map(line => JSON.parse(line));
  const report = readReport(result.stderr);
  assert.ok(report.saves.steps.backoff > 0 && report.saves.steps.prepare >= 0);
  for (const [i, row] of rows.entries()) {
    assert.deepEqual(Object.keys(row).sort(), ['event', 'pid', 'site', 'time']);
    if (i) assert.ok(row.time >= rows[i - 1].time);
  }
  const sites = ['save', 'capture', 'match', 'publish', 'receive'];
  assert.equal(new Set(sites.map(site => rows.find(r => r.site === site && r.event === 'acquired').pid)).size, 5);
  for (const event of ['busy', 'retry', 'attempt', 'commit start', 'commit end', 'released']) {
    assert.ok(rows.some(r => r.site === 'save' && r.event === event));
  }
  assert.equal(report.sites.match.count, 7);
  assert.ok(report.sites.match.longest >= 2000 && report.sites.match.longest < 3000);
  assert.ok(report.sites.save.totalWait > 250);
  assert.ok(report.sites.save.longest < 1000);
  const intervals = rows.filter(r => r.site === 'match' && r.event === 'acquired').map(({ pid, time }) => {
    const release = rows.find(r => r.pid === pid && r.event === 'released' && r.time >= time);
    return { pid, start: time, end: release.time };
  });
  const holder = intervals.find(h => h.end - h.start >= 2000);
  assert.equal(holder.end - holder.start, report.sites.match.longest);
  const sample = report.imports.find(i => i.steps.pause >= 2000);
  assert.equal(sample.pid, holder.pid);
  const measured = Object.values(sample.steps).reduce((sum, value) => sum + (value.ms ?? value), 0);
  assert.ok(Math.abs(measured - report.sites.match.longest) < 10);
  const slow = report.slow.find(s => s.start >= holder.start && s.start < holder.end);
  assert.notEqual(slow.pid, holder.pid);
  const overlap = h => Math.max(0, Math.min(h.end, slow.start + slow.elapsed) - Math.max(h.start, slow.start));
  assert.ok(overlap(holder) > 1500);
  assert.equal(slow.holders.match, intervals.reduce((sum, h) => sum + overlap(h), 0));
  assert.ok(slow.wait > 250 && slow['not explained'] >= 0);
  const explained = Object.values(slow.holders).reduce((total, ms) => total + ms, 0);
  assert.ok(Math.abs(slow.elapsed - explained - slow['not explained']) < 10);
  const small = run('--size', '25');
  assert.equal(small.status, 0, why(small));
  // The save starts 3 s late, as on a slow computer. The holder keeps the lock until it gave up.
  const late = path.join(home, 'late-save.cjs'), gaveUp = path.join(home, 'save-gave-up');
  const limit = path.join(home, 'hold-limit');
  fs.writeFileSync(late, `
    const cp = require('node:child_process'), fs = require('node:fs'), wait = Atomics.wait;
    if (!process.argv.includes('--worker')) {
      const fork = cp.fork;
      cp.fork = (file, args, options) => fork(file, args, { ...options, execArgv: [...options.execArgv, '-r', __filename] });
    } else process.once('message', ({ site, hold }) => {
      // The holder is blocked and reads no messages, so a file tells it. It keeps the lock 60 s at most.
      if (hold) Atomics.wait = (array, index, value, ms) => {
        const end = Date.now() + 60000, result = wait(array, index, value, ms);
        while (ms === hold && !fs.existsSync(${JSON.stringify(gaveUp)})) {
          if (Date.now() >= end) { fs.writeFileSync(${JSON.stringify(limit)}, ''); break; }
          wait(array, index, value, 10);
        }
        return result;
      };
      if (site !== 'save') return;
      process.once('message', () => wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000)); // The next one is 'start'.
      const { push } = Array.prototype;
      Array.prototype.push = function (...items) { // The saver's 'gave up' mark is a row it pushes.
        if (items[0]?.event === 'gave up') fs.writeFileSync(${JSON.stringify(gaveUp)}, '');
        return push.apply(this, items);
      };
    });
  `);
  const timeout = child('late save', [...process.execArgv, '-r', preload, '-r', late,
    require.resolve('../scripts/lock-trace'), '--size', '0', '--hold-ms', '16500', '--saves', '2'], { timeout: 90000 });
  assert.ok(!fs.existsSync(limit), 'the save did not give up while the lock was held for up to 60 s: ' + why(timeout));
  assert.equal(timeout.status, 0, why(timeout));
  const timed = readReport(timeout.stderr);
  assert.equal(timed.saves.gaveUp, 1);
  assert.equal(timed.sites.save.count, 1);
  assert.equal(timed.missing.capture, 'not_acquired');
  assert.equal(timed.slow[0].gaveUp, true);
  assert.ok(timed.slow[0].elapsed >= 15000);
  assert.ok(timed.slow[0].steps.backoff > 0);
  const { instrument, summary } = require('../scripts/lock-trace');
  assert.equal(summary([]).missing.publish, 'no_attempt');
  assert.equal(summary([{ site: 'receive', event: 'attempt' }]).missing.receive, 'not_acquired');
  const events = [];
  const probe = store.openHub(path.join(home, 'probe'));
  const imports = [];
  instrument(0, (event, site) => events.push({ event, site, pid: process.pid, time: events.length }), imports);
  try {
    probe.exec('PRAGMA synchronous = FULL');
    probe.exec('CREATE TEMP TABLE messages (id INTEGER PRIMARY KEY)');
    const insert = probe.prepare('INSERT INTO messages VALUES (?)');
    store.transaction(probe, () => {
      insert.run(1);
      insert.run(2);
      probe.prepare('UPDATE messages SET id = 3 WHERE id = 1').run();
      probe.prepare('DELETE FROM messages').run();
    }, false, 'match');
    const [sample] = imports;
    assert.equal(sample.rewritten, 5);
    for (const [kind, count] of Object.entries({ new: 2, changed: 1, deleted: 2 })) {
      assert.equal(sample.rowWrites[kind].rows, count);
      assert.ok(sample.rowWrites[kind].ms > 0);
    }
    const { new: added, changed, deleted } = sample.rowWrites;
    assert.deepEqual(sample.steps['rows with search index'], { ms: added.ms + changed.ms + deleted.ms, rows: 5 });
    assert.equal(sample.steps.header, 0);
    assert.equal(sample.steps.artifacts, 0);
    store.transaction(probe, () => {}, false, 'receive');
    store.transaction(probe, () => {});
    probe.exec('BEGIN IMMEDIATE');
    probe.exec('ROLLBACK');
  } finally { probe.close(); }
  assert.deepEqual(events.filter(r => r.event === 'acquired').map(r => r.site), ['match', 'receive', 'unlabelled', 'unlabelled']);
  assert.equal(summary(events).sites.unlabelled.count, 2);
  const slowest = [...timings].sort((a, b) => b.ms - a.ms).slice(0, 5).map(t => `${t.label} ${t.ms} ms`);
  fs.writeSync(2, `slowest: ${slowest.join(', ')}; total ${Date.now() - began} ms\n`);
  console.log('PASS isolation, real writers, shared clock, two second attribution, privacy and synthetic replay');
} finally {
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
