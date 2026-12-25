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
  const stop = watchOutput(() => { seen.closed++; }, { platform: 'linux', stat: pipe, pythons: ['/made/python'], tails: ['/made/tail'],
    exists: () => true, spawn, warn: line => seen.warned.push(line), ...options });
  return { started, seen, stop };
}
const said = (child, text) => child.stdio[3].emit('data', Buffer.from(text));
const ended = (child, code, signal = null) => { child.emit('exit', code, signal); child.emit('close', code, signal); };

function unit(ok) {
  // Only the word means closed. It counts once, and the helper is ended.
  let watch = madeUp();
  const [python] = watch.started;
  assert.deepEqual([python.file, python.args.slice(0, 3), python.how.env], ['/made/python', ['-I', '-S', '-c'], {}]);
  assert.deepEqual(python.how.stdio, ['ignore', 1, 'ignore', 'pipe']);
  said(python, 'clo');
  assert.equal(watch.seen.closed, 0);
  said(python, 'sed');
  said(python, 'closed');
  ended(python, 0);
  assert.deepEqual([watch.seen.closed, watch.started.length, python.killed, watch.seen.warned.length], [1, 1, true, 0]);

  // Without the word, however it ends, tail takes over. Only SIGPIPE of tail means closed.
  for (const [code, signal] of [[0, null], [1, null], [null, 'SIGPIPE'], [null, 'SIGKILL']]) {
    watch = madeUp();
    ended(watch.started[0], code, signal);
    assert.deepEqual([watch.seen.closed, watch.started[1].file], [0, '/made/tail']);
    ended(watch.started[1], null, 'SIGPIPE');
    assert.deepEqual([watch.seen.closed, watch.seen.warned.length], [1, 0]);
    watch.stop();
  }
  for (const end of [child => ended(child, 0), child => ended(child, 1), child => ended(child, null, 'SIGKILL'),
    child => { child.emit('error', new Error('not started')); child.emit('close', -2, null); }]) {
    watch = madeUp();
    end(watch.started[0]);
    end(watch.started[1]);
    assert.deepEqual([watch.seen.closed, watch.started.length, watch.seen.warned.length], [0, 2, 1]);
    assert.match(watch.seen.warned[0], /silent player is stopped only at its next write/);
    watch.stop();
  }
  // Neither program is there.
  watch = madeUp({ exists: () => false });
  assert.deepEqual([watch.started.length, watch.seen.warned.length], [0, 1]);
  watch.stop();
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
  ok('the output watch counts only a sure sign, falls back, says once that it cannot watch and reports nothing after its end');
}

// Runs in its own process, with a real pipe as stdout.
const probe = `'use strict';
const fs = require('fs'), cp = require('child_process');
const { watchOutput } = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'output-watch'))});
const options = JSON.parse(process.env.PROBE), pids = [], lines = [], begun = Date.now();
let closed = 0, at, done = false;
const stop = watchOutput(() => { closed++; at = Date.now() - begun; finish(); }, { ...options,
  warn: line => lines.push(line), spawn: (...args) => { const child = cp.spawn(...args); pids.push(child.pid); return child; } });
const timer = setTimeout(finish, options.ms);
function finish() {
  if (done) return;
  done = true;
  clearTimeout(timer);
  setTimeout(() => {
    stop();
    fs.writeFileSync('result', JSON.stringify({ closed, at, lines, pids }));
  }, 300);
}
`;

async function real(ok, work) {
  const file = path.join(work, 'probe.js');
  fs.writeFileSync(file, probe);
  const program = (name, text) => {
    const made = path.join(work, name);
    fs.writeFileSync(made, '#!/bin/sh\n' + text + '\n', { mode: 0o755 });
    return made;
  };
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
  const two = await run('two', "sh -c 'exec 3<&0; sleep 1 0<&3 & sleep 6 0<&3'", { ms: 15_000 });
  assert.ok(two.closed === 1 && two.at > 3000, 'only the last reader counts: ' + JSON.stringify(two));
  const silent = await run('no-byte', 'cat > out', { ms: 1500 });
  assert.equal(fs.readFileSync(path.join(silent.folder, 'out'), 'utf8'), '', 'nothing is written to stdout');
  for (const [name, options] of [['missing', { pythons: [path.join(work, 'none')], tails: [] }], ['crashes', { pythons: [crash], tails: [] }],
    ['tail-quits', { pythons: [], tails: [quits] }]]) {
    const out = await run(name, 'sleep 3', { ...options, ms: 1500 });
    assert.deepEqual([out.closed, out.lines.length], [0, 1], name);
  }
  ok('on Linux, a real pipe is closed only when its last reader is gone, and a helper that fails stops nothing');
}

module.exports = async (ok, work) => {
  unit(ok);
  if (process.platform === 'linux') await real(ok, work);
};
