'use strict';
// lib/output-watch.js: how spar notices that nobody reads stdout any more. The first part runs on every
// system with made-up programs. The second needs real pipes and runs on Linux only.
const assert = require('assert');
const { EventEmitter } = require('events');
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const { watchOutput } = require('../lib/output-watch');

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const pipe = { isFIFO: () => true, isSocket: () => false };

function madeUp(options = {}) {
  const started = [], seen = { closed: 0, warned: [] };
  const spawn = (file, args, how) => {
    const child = Object.assign(new EventEmitter(), { file, args, how, killed: false, unref() {}, kill() { this.killed = true; } });
    child.stdio = [null, null, null, how.stdio[3] ? new EventEmitter() : null];
    started.push(child);
    return child;
  };
  const stop = watchOutput(() => { seen.closed++; }, { platform: 'linux', stat: pipe, pythons: ['/made/python'],
    exists: () => true, spawn, warn: line => seen.warned.push(line), ...options });
  return { started, seen, stop };
}
const said = (child, text) => child.stdio[3].emit('data', Buffer.from(text));
const ended = (child, code, signal = null) => { child.emit('exit', code, signal); child.emit('close', code, signal); };

function unit(ok) {
  // Only the word means closed. It counts once, and the helper is ended.
  let watch = madeUp();
  const [python] = watch.started;
  assert.deepEqual([python.file, python.args.slice(0, 3), python.args.length], ['/made/python', ['-I', '-S', '-c'], 5]);
  // The real arguments: the script that polls, and the pid it must see as its parent.
  assert.match(python.args[3], /p\.register\(1, 0\)[^]*os\.getppid\(\) == spar[^]*select\.POLLERR[^]*os\.write\(3, b'closed'\)/);
  assert.equal(python.args[4], String(process.pid));
  assert.deepEqual(python.how.stdio, ['ignore', 1, 'ignore', 'pipe']);
  said(python, 'clo');
  assert.equal(watch.seen.closed, 0);
  said(python, 'sed');
  said(python, 'closed');
  ended(python, 0);
  assert.deepEqual([watch.seen.closed, watch.started.length, python.killed, watch.seen.warned.length], [1, 1, true, 0]);

  // Without the word, however the helper ends, nothing is stopped and one line says so.
  for (const end of [child => ended(child, 0), child => ended(child, 1), child => ended(child, null, 'SIGPIPE'),
    child => ended(child, null, 'SIGKILL'), child => { child.emit('error', new Error('not started')); child.emit('close', -2, null); }]) {
    watch = madeUp();
    end(watch.started[0]);
    assert.deepEqual([watch.seen.closed, watch.started.length, watch.seen.warned.length], [0, 1, 1]);
    assert.match(watch.seen.warned[0], /silent player is stopped only at its next write/);
    watch.stop();
  }
  // No Python, or one that cannot be spawned at all.
  for (const options of [{ exists: () => false }, { spawn: () => { throw new Error('not started'); } }]) {
    watch = madeUp(options);
    assert.deepEqual([watch.started.length, watch.seen.warned.length], [0, 1]);
    watch.stop();
  }
  // Nothing is reported after the watch has ended.
  watch = madeUp();
  watch.stop();
  said(watch.started[0], 'closed');
  ended(watch.started[0], 1);
  assert.deepEqual([watch.seen.closed, watch.started.length, watch.seen.warned.length, watch.started[0].killed], [0, 1, 0, true]);
  // Sockets, other systems and Windows start nothing and say nothing.
  for (const options of [{ stat: { isFIFO: () => false, isSocket: () => true } }, { platform: 'darwin' }, { platform: 'win32' },
    { stat: { isFIFO: () => false, isSocket: () => false } }]) {
    watch = madeUp(options);
    assert.deepEqual([watch.started.length, watch.seen.warned.length], [0, 0]);
    watch.stop();
  }
  // A real child gets no variable at all, also when Node would pass its coverage folder on.
  if (process.platform !== 'win32') {
    const before = process.env.NODE_V8_COVERAGE;
    process.env.NODE_V8_COVERAGE = path.join(__dirname, 'no-coverage');
    try {
      const printed = env => cp.spawnSync('/usr/bin/env', [], { env, encoding: 'utf8' }).stdout;
      assert.match(printed({}), /^NODE_V8_COVERAGE=/m, 'Node adds it to an empty environment');
      watch = madeUp();
      assert.equal(printed(watch.started[0].how.env), '');
      watch.stop();
    } finally {
      if (before === undefined) delete process.env.NODE_V8_COVERAGE;
      else process.env.NODE_V8_COVERAGE = before;
    }
  }
  ok('the output watch counts only a sure sign, says once that it cannot watch and reports nothing after its end');
}

// Runs in its own process, with a real pipe as stdout.
const probe = `'use strict';
const fs = require('fs'), cp = require('child_process');
const { watchOutput } = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'output-watch'))});
const options = JSON.parse(process.env.PROBE), pids = [], lines = [];
let closed = 0, released, done = false;
// released: the last of two readers had said that it ends, when spar saw the pipe closed.
const stop = watchOutput(() => { closed++; released = fs.existsSync('released'); finish(); }, { ...options,
  warn: line => lines.push(line), spawn: (...args) => { const child = cp.spawn(...args); pids.push(child.pid); return child; } });
const timer = setTimeout(finish, options.ms);
function finish() {
  if (done) return;
  done = true;
  clearTimeout(timer);
  setTimeout(() => {
    stop();
    fs.writeFileSync('result', JSON.stringify({ closed, released, lines, pids }));
  }, 300);
}
`;

// Watches and stops many times in one process that lives on.
const repeat = `'use strict';
const fs = require('fs'), cp = require('child_process');
const { watchOutput } = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'output-watch'))});
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const running = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const pids = [], ends = [], lines = [];
let ended;
const once = async () => {
  const stop = watchOutput(() => {}, { warn: line => lines.push(line), spawn: (...args) => {
    const child = cp.spawn(...args);
    pids.push(child.pid);
    ended = new Promise(resolve => child.on('close', (code, signal) => resolve(signal || code)));
    return child;
  } });
  await pause(100);
  stop();
  ends.push(await ended);
};
(async () => {
  const hold = setInterval(() => {}, 1000);
  const open = () => fs.readdirSync('/proc/self/fd').length;
  await once();
  const before = open();
  for (let i = 0; i < 20; i++) await once();
  await pause(300);
  fs.writeFileSync('result', JSON.stringify({ before, after: open(), ends, lines, left: pids.filter(running) }));
  clearInterval(hold);
})();
`;

// Watches and waits to be killed.
const orphan = `'use strict';
const fs = require('fs'), cp = require('child_process');
const { watchOutput } = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'output-watch'))});
watchOutput(() => {}, { spawn: (...args) => {
  const child = cp.spawn(...args);
  fs.writeFileSync('pids.new', JSON.stringify({ spar: process.pid, helper: child.pid }));
  fs.renameSync('pids.new', 'pids');
  return child;
} });
setTimeout(() => {}, 20_000);
`;

async function lifetime(work) {
  const start = (name, script, reader) => {
    const folder = path.join(work, 'watch-' + name), file = path.join(work, name + '.js');
    fs.mkdirSync(folder);
    fs.writeFileSync(file, script);
    const shell = cp.spawn('/bin/sh', ['-c', `"$NODE" "$PROBE_FILE" | ${reader}`], { cwd: folder, stdio: 'ignore', timeout: 30_000,
      env: { ...process.env, NODE: process.execPath, PROBE_FILE: file } });
    return { folder, shell, exit: new Promise(resolve => shell.on('exit', resolve)) };
  };
  const read = file => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };
  const many = start('repeat', repeat, 'cat > out');
  await many.exit;
  const out = JSON.parse(read(path.join(many.folder, 'result')) || 'null');
  assert.ok(out, 'the repeating process did not finish');
  // Every helper was still polling when it was stopped, and none is left, not even as a zombie.
  assert.deepEqual([out.ends, out.lines, out.left, out.after], [Array(21).fill('SIGKILL'), [], [], out.before]);

  const lone = start('orphan', orphan, 'sleep 8');
  const until = async (check, what) => {
    for (let tries = 0; tries < 100 && !check(); tries++) await pause(50);
    assert.ok(check(), what);
  };
  await until(() => read(path.join(lone.folder, 'pids')), 'the helper was started');
  const { spar, helper } = JSON.parse(read(path.join(lone.folder, 'pids')));
  const argv = () => read(`/proc/${helper}/cmdline`).split('\0').slice(0, -1);
  await until(() => argv().includes('-c'), 'the helper runs');
  assert.ok(argv().at(-2).includes('select.POLLERR'), 'the helper runs the script');
  assert.equal(argv().at(-1), String(spar));
  await pause(300);
  // Gone, or ended and not yet collected by the process that inherited it.
  const gone = () => { const state = read(`/proc/${helper}/stat`); return !state || /\) Z /.test(state); };
  assert.ok(!gone(), 'the helper polls while spar lives');
  process.kill(spar, 'SIGKILL');
  await until(gone, 'no helper is left after spar is killed');
  assert.equal(lone.shell.exitCode, null, 'the reader still lived, so the helper ended because spar was gone');
  await lone.exit;
}

async function real(ok, work) {
  const file = path.join(work, 'probe.js');
  fs.writeFileSync(file, probe);
  const program = (name, text) => {
    const made = path.join(work, name);
    fs.writeFileSync(made, '#!/bin/sh\n' + text + '\n', { mode: 0o755 });
    return made;
  };
  // Stand-ins for a Python that ends without the word.
  const crash = program('crash', 'exit 1'), quits = program('quits', 'exit 0');
  const run = async (name, reader, options) => {
    const folder = path.join(work, 'watch-' + name);
    fs.mkdirSync(folder);
    const child = cp.spawn('/bin/sh', ['-c', `"$NODE" "$PROBE_FILE" | ${reader}`], { cwd: folder, stdio: 'ignore', timeout: 30_000,
      env: { ...process.env, NODE: process.execPath, PROBE_FILE: file, PROBE: JSON.stringify(options) } });
    await new Promise(resolve => child.on('exit', resolve));
    const result = path.join(folder, 'result');
    for (let tries = 0; tries < 200 && !fs.existsSync(result); tries++) await pause(50);
    assert.ok(fs.existsSync(result), name + ': the watching process did not finish');
    const out = JSON.parse(fs.readFileSync(result, 'utf8'));
    for (const pid of out.pids) {
      const running = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
      for (let tries = 0; tries < 100 && running(); tries++) await pause(50);
      assert.ok(!running(), name + ': no helper is left');
    }
    return { ...out, folder };
  };
  for (const [name, reader] of [['at once', 'true'], ['after two seconds', 'sleep 2']]) {
    const out = await run(name.replaceAll(' ', '-'), reader, { ms: 15_000 });
    assert.deepEqual([out.closed, out.lines], [1, []], 'a reader gone ' + name);
  }
  const idle = await run('idle', 'sleep 8', { ms: 2500 });
  assert.deepEqual([idle.closed, idle.lines], [0, []], 'a reader that lives and never reads');
  // Two holders of the read end. The second says that it ends and then ends, so a stop before that word is early.
  const two = await run('two', "sh -c 'exec 3<&0; (sleep 1; : > first) 0<&3 3<&- & wait; sleep 2; : > released'", { ms: 15_000 });
  assert.ok(fs.existsSync(path.join(two.folder, 'first')), 'the first reader ended on its own');
  assert.deepEqual([two.closed, two.released, two.lines], [1, true, []], 'only the last reader counts');
  const silent = await run('no-byte', 'cat > out', { ms: 1500 });
  assert.equal(fs.readFileSync(path.join(silent.folder, 'out'), 'utf8'), '', 'nothing is written to stdout');
  for (const [name, options] of [['missing', { pythons: [path.join(work, 'none')] }], ['crashes', { pythons: [crash] }],
    ['quits', { pythons: [quits] }]]) {
    const out = await run(name, 'sleep 3', { ...options, ms: 1500 });
    assert.deepEqual([out.closed, out.lines.length], [0, 1], name);
  }
  await lifetime(work);
  ok('on Linux, a real pipe is closed only when its last reader is gone, a failed helper stops nothing, and no helper is left behind');
}

module.exports = async (ok, work) => {
  unit(ok);
  if (process.platform === 'linux') await real(ok, work);
};
