'use strict';
// A closing terminal can fail a write before SIGHUP is handled. macOS and Linux only, because these
// tests need a pty. test/hangup.js covers Windows and piped output.
process.env.NO_COLOR = '1';
const assert = require('assert/strict');
const fs = require('fs'), path = require('path'), os = require('os');
const { execFileSync, spawn, spawnSync } = require('child_process');
const { test } = require('node:test');
const { groupHasWriter } = require('../lib/run');
const { sqlite } = require('../lib/hub/store');

const BIN = path.resolve(__dirname, '../bin/spar.js');
const lib = name => JSON.stringify(require.resolve('../lib/' + name));
const HANGUP = lib('hangup');
// A code match refuses a HOME inside the temp folders.
const home = fs.mkdtempSync(path.join(__dirname, '.home-terminal-'));
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));
process.env.HOME = home;
delete process.env.SPAR_HUB_DIR;
for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key];

// signal: a real session, so closing the terminal also sends SIGHUP.
// silent: not a controlling terminal, so only reads and writes fail and SIGHUP never comes.
// late: like silent, but once the program has handled the failed write and recorded it in 'hangups',
// SIGHUP is sent again and again until the program ends.
// hold: the terminal stays open.
// split: like silent, but stdin is on a second terminal that stays open.
const DRIVER = `
import json, os, pty, select, signal, subprocess, sys, time
mode, root, ready, errors, command = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5:]
if mode == 'signal':
    pid, master = pty.fork()
    if not pid:
        os.execv(command[0], command)
else:
    master, slave = pty.openpty()
    typed, stdin = pty.openpty() if mode == 'split' else (None, slave)
    child = subprocess.Popen(command, stdin=stdin, stdout=slave, stderr=open(errors, 'wb') if errors else slave)
    pid = child.pid
    os.close(slave)
deadline = time.monotonic() + 25
status = None

def running():
    global status
    if time.monotonic() > deadline:
        raise TimeoutError('the program did not get ready or did not end')
    done, value = os.waitpid(pid, os.WNOHANG)
    if done:
        status = value
    return not done

def drain():
    if select.select([master], [], [], .02)[0]:
        try:
            data = os.read(master, 8192)
        except OSError:
            data = b''
        if not data:
            time.sleep(.02)
        sys.stderr.buffer.write(data)
        sys.stderr.flush()

try:
    while running() and (mode == 'hold' or not os.path.exists(ready)):
        drain()
    if status is None:
        os.close(master)
        open(os.path.join(root, 'closed'), 'w').close()
        time.sleep(.03)
        while running():
            if mode == 'late' and os.path.exists(os.path.join(root, 'hangups')):
                os.kill(pid, signal.SIGHUP)
            time.sleep(.01)
    else:
        for _ in range(5):
            drain()
finally:
    if status is None:
        os.kill(pid, signal.SIGKILL)
        os.waitpid(pid, 0)
print(json.dumps(-os.WTERMSIG(status) if os.WIFSIGNALED(status) else os.WEXITSTATUS(status)))
`;

function temp(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spar-terminal-')));
  // Fake players are detached and never end by themselves. End them even after a failure or timeout.
  t.after(async () => {
    try { await endPlayers(root); }
    finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  return root;
}

function playerGroups(root) {
  const file = path.join(root, 'groups');
  if (!fs.existsSync(file)) return [];
  // A timeout can interrupt the append. Only signal complete, positive group IDs.
  return fs.readFileSync(file, 'utf8').split('\n').slice(0, -1).map(Number)
    .filter(group => Number.isSafeInteger(group) && group > 1);
}

async function endPlayers(root) {
  for (const group of playerGroups(root)) {
    for (let i = 0; i < 100 && hasPlayer(group); i++) {
      try { process.kill(-group, 'SIGKILL'); }
      catch (error) { if (!['ESRCH', 'EPERM'].includes(error.code)) throw error; }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
}

function drive(mode, root, args, { cwd = root, env = {}, ready = path.join(root, 'ready'), errors = '' } = {}) {
  const result = spawnSync('python3', ['-c', DRIVER, mode, root, ready, errors, process.execPath, ...args],
    { cwd, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 40000 });
  if (result.error?.code === 'ENOENT') assert.fail('Terminal tests require python3 with the pty module.');
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return { status: JSON.parse(result.stdout), output: result.stderr };
}

// Writes to both terminal streams every 2 ms, counts SIGHUP and records each player's process group.
const NOISE = `
  const cp = require('child_process'), fs = require('fs'), spawn = cp.spawn;
  cp.spawn = function (file, args, options) {
    const child = spawn(file, args, options);
    if (options?.detached && child.pid) fs.appendFileSync(__dirname + '/groups', child.pid + '\\n');
    return child;
  };
  process.on('SIGHUP', () => fs.appendFileSync(__dirname + '/hangups', 'x'));
  setInterval(() => { process.stderr.write('.'); process.stdout.write('.'); }, 2).unref();
`;

function savedMatch(task) {
  const DatabaseSync = sqlite();
  if (!DatabaseSync) {
    // Without SQLite the finished record waits in the import queue.
    const queue = path.join(home, '.spar', 'history-pending');
    const records = fs.readdirSync(queue).filter(name => name.endsWith('.jsonl'))
      .map(name => fs.readFileSync(path.join(queue, name), 'utf8')).filter(text => text.includes(JSON.stringify(task)));
    return records.length === 1 && records[0].includes('"ended_reason":"interrupted"');
  }
  const db = new DatabaseSync(path.join(home, '.spar', 'hub', 'spar.db'), { readOnly: true });
  try {
    const rows = db.prepare('SELECT raw_json FROM matches').all().map(row => JSON.parse(row.raw_json)).filter(row => row.task === task);
    return rows.length === 1 && rows[0].status === 'interrupted' && Boolean(rows[0].ended_at) &&
      rows[0].outcome.ended_reason === 'interrupted';
  } finally { db.close(); }
}

function hasPlayer(group) {
  try { process.kill(-group, 0); }
  catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code !== 'EPERM') throw error;
  }
  return groupHasWriter(group);
}

async function play(t, mode, kind, round) {
  const root = temp(t), main = path.join(root, 'main');
  const git = (...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.org', ...args], { cwd: main });
  fs.mkdirSync(main);
  git('init', '-q');
  fs.writeFileSync(path.join(main, 'edit'), 'edit');
  git('add', '.');
  git('commit', '-qm', 'base');
  const noise = path.join(root, 'noise.cjs');
  // Code matches are open on macOS only. The fixture players may run one on Linux too.
  fs.writeFileSync(noise, NOISE + (process.platform === 'darwin' ? '' :
    `require(${JSON.stringify(require.resolve('../lib/run'))}).CODE_PLATFORMS.push(process.platform);`));
  const task = `edit ${kind} ${mode} ${round}`;
  const { status, output } = drive(mode, root, ['--require', noise, BIN, ...(kind === 'chat' ? [] : ['--code']),
    ...(kind === 'scoped' ? ['--write-scope', 'notes.txt'] : []), '--auto', '--turns', '2', task], {
    cwd: main,
    // The second player has started, and in code it has also written its files.
    ready: kind === 'chat' ? path.join(root, 'prompt-2.md') : path.join(main, 'data.bin'),
    env: { PATH: path.join(__dirname, 'fakes/bin') + path.delimiter + process.env.PATH,
      FAKE_STATE: root, FAKE_STREAM_THEN_HANG: 'codex', FAKE_BIN_BY: 'codex' },
  });
  const where = `round ${round}: ${output.slice(-2000)}`;
  assert.equal(status, -os.constants.signals.SIGHUP, where);
  assert.ok(savedMatch(task), 'the match was not saved, ' + where);
  if (mode !== 'late') assert.equal(fs.readFileSync(path.join(root, 'hangups'), 'utf8'), 'x', where);
  const groups = playerGroups(root);
  assert.ok(groups.length, 'no player was recorded, ' + where);
  for (const group of groups) {
    for (let i = 0; i < 100 && hasPlayer(group); i++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(hasPlayer(group), false, `player group ${group} is still running, ${where}`);
  }
  if (kind !== 'scoped') return;
  assert.equal(fs.existsSync(path.join(main, 'data.bin')), false, where);
  assert.equal(fs.readFileSync(path.join(main, 'notes.txt'), 'utf8'), 'claude 1\n', where);
}

for (const kind of ['chat', 'code']) {
  test(`terminal closes while ${kind} writes every few milliseconds, twenty times in a row`, async t => {
    for (let round = 1; round <= 20; round++) await play(t, 'signal', kind, round);
  });
}
test('terminal closes during a scoped turn and SIGHUP comes at once', t => play(t, 'signal', 'scoped', 1));
for (const kind of ['chat', 'code', 'scoped']) {
  test(`terminal closes during ${kind} and SIGHUP never comes`, t => play(t, 'silent', kind, 1));
}
test('terminal closes during a scoped turn and SIGHUP comes later', t => play(t, 'late', 'scoped', 1));

test('an empty player log never targets the test process group', t => {
  const root = temp(t);
  const file = path.join(root, 'groups');
  fs.writeFileSync(file, '');
  try { assert.deepEqual(playerGroups(root), []); }
  finally { fs.unlinkSync(file); }
});

test('cleanup ends a player that outlives its match', async () => {
  const hooks = [];
  const root = temp({ after: hook => hooks.push(hook) });
  const player = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  try {
    fs.writeFileSync(path.join(root, 'groups'), player.pid + '\n');
    assert.equal(hasPlayer(player.pid), true);
    for (const hook of hooks) await hook();
    assert.equal(hasPlayer(player.pid), false);
    assert.equal(fs.existsSync(root), false);
  } finally { player.kill('SIGKILL'); }
});

// before runs ahead of loading lib/hangup.js.
function program(t, mode, source, options = () => ({}), before = '') {
  const root = temp(t), file = path.join(root, 'program.cjs');
  fs.writeFileSync(file, `
    const fs = require('fs'), root = ${JSON.stringify(root)};
    ${before}
    const hangup = require(${HANGUP});
    const ready = () => fs.writeFileSync(root + '/ready', '');
    const afterClose = work => setInterval(() => { if (fs.existsSync(root + '/closed')) work(); }, 5);
    ${source}
  `);
  return { root, ...drive(mode, root, [file], options(root)) };
}

test('a command without a SIGHUP handler ends by SIGHUP and runs its exit hooks', t => {
  const { root, status, output } = program(t, 'silent', `
    process.on('exit', () => fs.writeFileSync(root + '/cleaned', ''));
    setInterval(() => console.log('working'), 2);
    ready();
  `);
  assert.equal(status, -1, output);
  assert.ok(fs.existsSync(path.join(root, 'cleaned')));
});

test('the real signal does not cut cleanup short after a failed write', t => {
  const { root, status, output } = program(t, 'late', `
    const stop = () => {
      process.off('SIGHUP', stop);
      fs.appendFileSync(root + '/stops', 'x');
      setTimeout(() => process.exit(7), 300);
    };
    process.on('SIGHUP', stop);
    process.on('SIGHUP', () => fs.appendFileSync(root + '/hangups', 'x'));
    setInterval(() => process.stderr.write('.'), 1);
    ready();
  `);
  assert.equal(status, 7, output);
  assert.equal(fs.readFileSync(path.join(root, 'stops'), 'utf8'), 'x');
  assert.equal(fs.readFileSync(path.join(root, 'hangups'), 'utf8'), 'x');
});

test('diagnostics to a file keep working after the terminal is gone', t => {
  const { root, status } = program(t, 'silent', `
    process.on('exit', () => hangup.report('saved'));
    setInterval(() => process.stdout.write('.'), 2);
    ready();
  `, folder => ({ errors: path.join(folder, 'errors') }));
  assert.equal(status, -1);
  assert.equal(fs.readFileSync(path.join(root, 'errors'), 'utf8'), 'saved\n');
});

test('a direct diagnostic to a closed terminal does not throw', t => {
  const { status, output } = program(t, 'silent', `
    afterClose(() => { hangup.report('late'); process.exit(3); });
    ready();
  `);
  assert.equal(status, 3, output);
});

test('only the closed terminal codes count, on every terminal stream', t => {
  const fail = (stream, code) => program(t, 'hold',
    `process.${stream}.emit('error', Object.assign(new Error('fixture failure'), { code: '${code}' })); setTimeout(() => {}, 5000);`);
  for (const code of ['EIO', 'ENXIO', 'EPIPE', 'ERR_STREAM_DESTROYED']) assert.equal(fail('stderr', code).status, -1, code);
  for (const stream of ['stdin', 'stdout']) assert.equal(fail(stream, 'EIO').status, -1, stream);
  const other = fail('stderr', 'EFIXTURE');
  assert.equal(other.status, 1, other.output);
  assert.match(other.output, /fixture failure/);
});

test('an unrelated terminal error is left to another listener, as Node does', t => {
  const { root, status, output } = program(t, 'hold', `
    process.stderr.on('error', error => fs.writeFileSync(root + '/handled', error.message));
    process.stderr.emit('error', new Error('unrelated failure'));
    process.exit(4);
  `);
  assert.equal(status, 4, output);
  assert.equal(fs.readFileSync(path.join(root, 'handled'), 'utf8'), 'unrelated failure');
});

test('an unrelated terminal error is left to a one-shot listener that was there first', t => {
  for (const stream of ['stdin', 'stdout', 'stderr']) {
    const { root, status, output } = program(t, 'hold', `
      process.${stream}.emit('error', new Error('unrelated failure'));
      process.exit(4);
    `, undefined, `process.${stream}.once('error', error => fs.writeFileSync(root + '/handled', error.message));`);
    assert.equal(status, 4, stream + ': ' + output);
    assert.equal(fs.readFileSync(path.join(root, 'handled'), 'utf8'), 'unrelated failure');
  }
});

test('an exit after the terminal is gone lets go of its descriptors and leaves a file alone', t => {
  for (const toFile of [false, true]) {
    const { root, status, output } = program(t, 'silent', `
      afterClose(() => {
        hangup.closeTerminal();
        process.on('exit', () => {
          fs.writeFileSync(root + '/unchanged', JSON.stringify(files().map((file, fd) => file === start[fd])));
          fs.writeSync(2, 'last words');
        });
        process.exit(5);
      });
      ready();
    `, folder => (toFile ? { errors: path.join(folder, 'errors') } : {}), `
      const files = () => [0, 1, 2].map(fd => { const { dev, ino } = fs.fstatSync(fd); return dev + ':' + ino; });
      const start = files();
    `);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'unchanged'), 'utf8')), [false, false, toFile], output);
    assert.equal(status, 5, output);
    if (toFile) assert.equal(fs.readFileSync(path.join(root, 'errors'), 'utf8'), 'last words');
  }
});

// files() tells which file each standard descriptor belongs to, or the error code when it is closed.
// nextFree() gives the lowest free descriptor number, so a descriptor left open changes it.
const FILES = `
  const files = () => [0, 1, 2].map(fd => {
    try { const { dev, ino } = fs.fstatSync(fd); return dev + ':' + ino; } catch (error) { return error.code; }
  });
  const nextFree = () => { const fd = fs.openSync(root + '/next', 'w'); fs.closeSync(fd); return fd; };
  const start = files();
  const save = value => fs.writeFileSync(root + '/result', JSON.stringify(value));
  const unchanged = () => files().map((file, fd) => file === start[fd]);
`;
const result = root => JSON.parse(fs.readFileSync(path.join(root, 'result'), 'utf8'));

test('a terminal that still lives keeps its descriptor when another terminal is gone', t => {
  const { root, status, output } = program(t, 'split', `
    afterClose(() => {
      hangup.closeTerminal();
      const free = nextFree();
      process.on('exit', () => save({ kept: unchanged(), sameFree: nextFree() === free }));
      process.exit(5);
    });
    ready();
  `, undefined, FILES);
  assert.equal(status, 5, output);
  const { kept, sameFree } = result(root);
  assert.deepEqual(kept.slice(1), [false, false], output);
  if (process.platform === 'linux') assert.equal(kept[0], true, output);
  assert.equal(sameFree, true, 'a descriptor stayed open');
});

test('a living terminal keeps its descriptors at a normal exit', t => {
  const { root, status, output } = program(t, 'hold', `
    process.on('exit', () => save(unchanged()));
    process.exit(5);
  `, undefined, FILES);
  assert.equal(status, 5, output);
  assert.deepEqual(result(root), [true, true, true]);
});

test('nothing is closed when the null device cannot be opened', t => {
  // The exit code is not checked: Node 18 and 20 abort on Linux when a dead terminal stays in place.
  const { root, output } = program(t, 'silent', `
    afterClose(() => {
      hangup.closeTerminal();
      const open = fs.openSync;
      fs.openSync = (file, ...rest) => {
        if (file === require('os').devNull) throw Object.assign(new Error('fixture failure'), { code: 'EMFILE' });
        return open(file, ...rest);
      };
      process.on('exit', () => save(unchanged()));
      process.exit(5);
    });
    ready();
  `, undefined, FILES);
  assert.deepEqual(result(root), [true, true, true], output);
});

test('the end of a worker thread leaves the descriptors alone', t => {
  const { root, status, output } = program(t, 'silent', `
    const { Worker } = require('worker_threads');
    // Load while the terminal is still live so the worker sees it on Linux too.
    new Worker(${JSON.stringify(`
      const { parentPort } = require('worker_threads');
      const hangup = require(${HANGUP});
      parentPort.once('message', () => hangup.closeTerminal());
      parentPort.postMessage('ready');
    `)}, { eval: true })
      .once('message', function () {
        const timer = afterClose(() => { clearInterval(timer); this.postMessage('closed'); });
        ready();
      })
      .on('exit', () => { save(unchanged()); process.exit(5); });
  `, undefined, FILES);
  assert.equal(status, 5, output);
  assert.deepEqual(result(root), [true, true, true]);
});

test('the exit code stays when only an exit hook finds the terminal gone', t => {
  const { status, output } = program(t, 'silent', `
    process.on('exit', () => hangup.report('late'));
    afterClose(() => process.exit(3));
    ready();
  `);
  assert.equal(status, 3, output);
});

// The launcher guard reports a problem only on its way out, so report() need not start another one.
test('the launcher guard still ends spar when its report meets a closed terminal', t => {
  const { status, output } = program(t, 'silent', `
    const { beginAgentapiGuard, GEMINI_AGENTAPI } = require(${lib('agents')});
    beginAgentapiGuard(root, '/made-up/agy');
    // A folder at the launcher path cannot be put back, so the guard has something to report.
    fs.mkdirSync(require('path').join(root, GEMINI_AGENTAPI), { recursive: true });
    afterClose(() => process.kill(process.pid, 'SIGTERM'));
    ready();
  `);
  assert.equal(status, 143, output);
});

// This listener comes after spar's own handlers, and a write fails while they are still cleaning up.
const HANG_UP = `
  function hangUp() {
    let first = true;
    process.on('SIGHUP', () => {
      fs.appendFileSync(root + '/hangups', 'x');
      if (!first) return;
      first = false;
      process.stderr.emit('error', Object.assign(new Error('terminal gone'), { code: 'EIO' }));
      process.stderr.write('written after the hangup');
    });
    process.kill(process.pid, 'SIGHUP');
  }
`;

test('remote setup handles one hangup when a write fails during its cleanup', t => {
  const { root, status, output } = program(t, 'hold', `${HANG_UP}
    const { setupPrivate } = require(${lib('remote/tunnel')});
    setupPrivate({ init() {}, lockAsync: async () => {
      hangUp();
      while (!fs.existsSync(root + '/hangups')) await new Promise(resolve => setTimeout(resolve, 5));
    } }).then(() => process.exit(6));
  `);
  assert.equal(status, 6, output);
  assert.equal(fs.readFileSync(path.join(root, 'hangups'), 'utf8'), 'x');
  assert.doesNotMatch(output, /written after the hangup/);
});

test('remote start handles one hangup when a write fails during its cleanup', t => {
  const { root, status, output } = program(t, 'hold', `${HANG_UP}
    const { runRemote } = require(${lib('remote/cli')});
    const log = console.log;
    console.log = (...args) => {
      log(...args);
      if (String(args[0]).startsWith('Synthetic MCP listening')) setTimeout(hangUp, 50);
    };
    (async () => {
      await runRemote(['init']);
      await runRemote(['start', '--synthetic', '--port', '0']);
      fs.writeFileSync(root + '/state-left', String(fs.existsSync(root + '/.spar/remote/state.json')));
      process.exit(6);
    })().catch(error => { console.error(error.message); process.exit(9); });
  `, folder => ({ env: { HOME: folder, SPAR_REMOTE_NO_RELOAD: '1', SPAR_REMOTE_PUBLIC_URL: '', SPAR_REMOTE_SYNTHETIC_DIR: '' } }));
  if (!sqlite()) {
    // Remote needs SQLite, so without it there is no session to hang up on.
    assert.equal(status, 9, output);
    assert.match(output, /Remote requires Node 22\.5 or later/);
    return;
  }
  assert.equal(status, 6, output);
  assert.equal(fs.readFileSync(path.join(root, 'hangups'), 'utf8'), 'x');
  assert.equal(fs.readFileSync(path.join(root, 'state-left'), 'utf8'), 'false');
  assert.doesNotMatch(output, /written after the hangup/);
});

// Runs a child that shares the terminal as stdin and has pipes for output.
function pipedChild(t, source, timeout) {
  const { root, status, output } = program(t, 'hold', `
    const child = require('child_process').spawnSync(process.execPath, ['-e', ${JSON.stringify(source)}],
      { stdio: ['inherit', 'pipe', 'pipe'], encoding: 'utf8', timeout: ${timeout} });
    const { stdout, stderr, signal, status } = child;
    fs.writeFileSync(root + '/child', JSON.stringify({ stdout, stderr, signal, status }));
    process.exit(8);
  `);
  assert.equal(status, 8, output);
  return JSON.parse(fs.readFileSync(path.join(root, 'child'), 'utf8'));
}

test('piped output keeps working after a hangup when only stdin is a terminal', t => {
  assert.deepEqual(pipedChild(t, `
    const hangup = require(${HANGUP});
    hangup.closeTerminal();
    process.stdout.write('kept');
    hangup.report('also kept');
  `, 10000), { stdout: 'kept', stderr: 'also kept\n', signal: null, status: 0 });
});

test('a child that shares the terminal can still wait for input', t => {
  // Nothing is typed, so the read must wait until the timeout. A non-blocking terminal would end it with EAGAIN.
  const child = pipedChild(t, "const fs = require('fs'); fs.writeSync(1, 'reading'); fs.readSync(0, Buffer.alloc(1));", 3000);
  assert.deepEqual(child, { stdout: 'reading', stderr: '', signal: 'SIGTERM', status: null });
});

test('a late write still works when stdin was closed first', t => {
  const { status, output, root } = program(t, 'silent', `
    afterClose(() => {
      fs.closeSync(0);
      hangup.closeTerminal();
      process.on('exit', () => {
        fs.writeSync(2, 'last words');
        save(files()[0]);
        fs.writeFileSync(root + '/done', 'yes');
      });
      process.exit(5);
    });
    ready();
  `, undefined, FILES);
  assert.equal(status, 5, output);
  assert.equal(fs.existsSync(path.join(root, 'done')), true);
  assert.equal(result(root), 'EBADF', 'descriptor 0 must still be closed');
});

test('no other code can take or close the number of a terminal at the end', () => {
  const root = path.join(__dirname, '..');
  const sources = [path.join('bin', 'spar.js')];
  const walk = dir => {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/\.[cm]?js$/.test(entry.name)) sources.push(file);
    }
  };
  walk('lib');
  const withText = pattern => sources.filter(file => pattern.test(fs.readFileSync(path.join(root, file), 'utf8')));
  // search-process.js: its timer thread runs only the timer below, and that child loads no lib/hangup, so
  // nothing there frees 0, 1 or 2 for the thread's own descriptors.
  assert.deepEqual(withText(/\bnew (?:\w+\.)*Worker\(/),
    [path.join('lib', 'hub', 'search-process.js'), path.join('lib', 'hub', 'sync.js')]);
  assert.deepEqual(fs.readFileSync(path.join(root, 'lib', 'hub', 'search-process.js'), 'utf8').match(/\bnew Worker\(.*$/gm),
    ["new Worker(`setTimeout(() => process.kill(process.pid, 'SIGKILL'), ${Number(spec.ms) + 2000})`, { eval: true }).unref();"]);
  assert.deepEqual(withText(/\bclose(?:Sync)?\([012]\b/), []);
});
