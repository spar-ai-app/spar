'use strict';

// What a turn started ends with it on macOS and Linux, also in a session of its own (docs/DECISIONS.md, 47).
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { spawn } = cp;
const { setTimeout: delay } = require('node:timers/promises');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-turn-processes-'));
Object.assign(process.env, { HOME: home, USERPROFILE: home });
const { runCli } = require('../lib/run');

const LOOP = 'setInterval(() => {}, 1000);';
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; } };
const files = [];
const pidFile = name => { const file = path.join(home, name); files.push(file); return file; };
const read = file => { try { return Number(fs.readFileSync(file, 'utf8')); } catch { return 0; } };
const started = async file => {
  for (let i = 0; i < 200 && !read(file); i++) await delay(50);
  assert.ok(read(file), path.basename(file) + ' was never written');
  return read(file);
};
const gone = async (...pids) => {
  const until = Date.now() + 5000;
  while (Date.now() < until && pids.some(alive)) await delay(40);
  for (const pid of pids) assert.equal(alive(pid), false, `process ${pid} survived`);
};
// Source of a program that starts another one in its own session and writes down its PID.
const leaves = (file, command = 'process.execPath', args = ['-e', LOOP]) =>
  `{ const child = require('child_process').spawn(${command}, ${JSON.stringify(args)}, { detached: true, stdio: 'ignore' });
  child.unref(); require('fs').writeFileSync(${JSON.stringify(file)}, String(child.pid)); }`;
const through = script => `require('child_process').spawnSync(process.execPath, ['-e', ${JSON.stringify(script)}]);`;
const launch = script => ({ command: process.execPath, prefix: ['-e', script] });
const play = (script, options) => runCli('claude', [], { cwd: home, launch: launch(script), timeoutMs: 3000, ...options });

const outsiders = [undefined, '0000000000000000'].map(id => {
  const env = { ...process.env, SPAR_TURN_ID: id };
  if (!id) delete env.SPAR_TURN_ID;
  return spawn(process.execPath, ['-e', LOOP], { detached: true, stdio: 'ignore', env });
});
after(() => {
  for (const child of outsiders) child.kill('SIGKILL');
  for (const pid of files.map(read)) if (pid) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
  fs.rmSync(home, { recursive: true, force: true });
});

test('a deadline ends a helper in its own session', async () => {
  const file = pidFile('deadline');
  await assert.rejects(play(leaves(file) + LOOP), error => error.timedOut === true);
  await gone(await started(file));
});

test('a deadline ends a helper whose parent exited at once', async () => {
  const file = pidFile('orphan');
  await assert.rejects(play(through(leaves(file)) + LOOP), { timedOut: true });
  await gone(await started(file));
});

test('a normal end ends the helper too', async () => {
  const file = pidFile('normal');
  assert.equal((await play(leaves(file), { timeoutMs: 20000 })).code, 0);
  await gone(await started(file));
});

test('a cancel ends the helper', async () => {
  const file = pidFile('cancel'), stop = new AbortController();
  const turn = play(leaves(file) + LOOP, { timeoutMs: 60000, signal: stop.signal }).catch(() => {});
  try { await started(file); } finally { stop.abort(); }
  await turn;
  await gone(read(file));
});

test('programs the turn did not start live on', () => {
  for (const child of outsiders) assert.ok(alive(child.pid) && child.exitCode === null && child.signalCode === null);
});

test('a system program is found while its parent lives', async () => {
  const file = pidFile('system');
  const parent = leaves(file, "'/bin/sleep'", ['300']) + 'setTimeout(() => {}, 2500);';
  await assert.rejects(play(through(parent) + LOOP, { timeoutMs: 5000 }), { timedOut: true });
  await gone(await started(file));
});

test('a killed server takes the player and its helper with it', async () => {
  const file = pidFile('server-helper'), player = pidFile('server-player');
  const script = leaves(file) + `require('fs').writeFileSync(${JSON.stringify(player)}, String(process.pid));` + LOOP;
  const server = spawn(process.execPath, ['-e', `require(${JSON.stringify(require.resolve('../lib/run'))}).runCli('claude', [], {
    guarded: true, timeoutMs: 60000, cwd: ${JSON.stringify(home)}, launch: ${JSON.stringify(launch(script))} });`], { stdio: 'ignore' });
  try { await started(player); } finally { server.kill('SIGKILL'); }
  await gone(read(player), read(file));
});

test('absorb follows parents and groups, and drops a PID that was used again', () => {
  const { absorb } = require('../lib/turn-processes');
  const row = (parent, group, start) => ({ parent, group, start });
  const known = new Map([[50, 'A']]), groups = new Set([50]);
  absorb(new Map([[50, row(9, 50, 'A')], [60, row(50, 60, 'B')], [61, row(1, 60, 'C')], [70, row(1, 70, 'D')]]), known, groups);
  assert.deepEqual([...known.keys()], [50, 60, 61]);
  absorb(new Map([[60, row(1, 99, 'Z')]]), known, groups);
  assert.deepEqual([[...known], [...groups]], [[], []]);
});

test('absorb adds the group a known program moved to', () => {
  const { absorb } = require('../lib/turn-processes');
  const row = (parent, group, start) => ({ parent, group, start });
  const known = new Map([[60, 'B']]), groups = new Set([50]);
  absorb(new Map([[60, row(50, 60, 'B')]]), known, groups);
  absorb(new Map([[61, row(1, 60, 'C')], [70, row(1, 70, 'D')]]), known, groups);
  assert.deepEqual([...known.keys()], [61]);
});

test('a normal end freezes the group before it lists programs', async t => {
  const events = [], file = pidFile('background'), { spawnSync } = cp, { readdirSync } = fs, { kill } = process;
  let group;
  t.mock.method(cp, 'spawnSync', (command, args, options) => {
    if (command !== '/bin/ps' || args[0] !== '-axo') return spawnSync(command, args, options);
    events.push('list');
    return { pid: 0, status: 0, stdout: `${process.pid} 1 ${process.pid} S now\n` };
  });
  t.mock.method(fs, 'readdirSync', (...args) => { if (args[0] === '/proc') events.push('list'); return readdirSync(...args); });
  t.mock.method(process, 'kill', (pid, signal) => { if (pid === -group) events.push(signal); return kill.call(process, pid, signal); });
  const script = leaves(file).replace('detached: true', 'detached: false');
  assert.equal((await play(script, { timeoutMs: 20000, onChild(child) { group = child.pid; } })).code, 0);
  const first = events.findIndex(event => event !== 'list');
  assert.deepEqual(events.slice(first, first + 2), ['SIGSTOP', 'list']);
  assert.equal(events.at(-1), 'SIGKILL');
  await gone(await started(file));
});

// A fresh copy of the module on a Mac that exists only here: its programs, their environments and its clock.
// PIDs lie above every real one, and no signal leaves the test.
// The process list, which fails while broken() says so. On a Mac it holds only this process until then.
function breakList(t, broken) {
  const { spawnSync } = cp, { readdirSync } = fs;
  t.mock.method(cp, 'spawnSync', (command, args, options) => command !== '/bin/ps' || args[0] !== '-axo'
    ? spawnSync(command, args, options)
    : { pid: 0, status: broken() ? 1 : 0, stdout: `${process.pid} 1 ${process.pid} S now\n` });
  t.mock.method(fs, 'readdirSync', (...args) => { if (args[0] === '/proc' && broken()) throw new Error('no list'); return readdirSync(...args); });
  t.mock.method(process.stderr, 'write', () => true);
}

test('a turn that needs the proof is not started when programs cannot be listed', async t => {
  breakList(t, () => true);
  const { scopedTurn } = require('../lib/run'), turn = {};
  let child;
  await assert.rejects(scopedTurn.run(turn, () => play('0', { timeoutMs: 20000, onChild: started => { child = started; } })),
    error => error.unlisted === true && /could not list running programs.*was not started and nothing was sent/.test(error.message));
  assert.equal(child, undefined);
  assert.equal(turn.cleanupError, undefined);
  // Without the need for the proof, it runs as before.
  assert.equal((await play('0', { timeoutMs: 20000 })).code, 0);
});

test('a list that fails only later is a cleanup error at the end', async t => {
  let broken = false;
  breakList(t, () => broken);
  const { scopedTurn } = require('../lib/run'), turn = { cleanupUntil: Date.now() + 500 };
  await assert.rejects(scopedTurn.run(turn, () => play('0', { timeoutMs: 20000, onChild: () => { broken = true; } })));
  assert.ok(turn.cleanupError);
});

test('a match offers no retry and tries no other player after such a refusal', async t => {
  breakList(t, () => true);
  t.mock.method(process.stdout, 'write', () => true);
  const { scopedTurn } = require('../lib/run'), ui = require('../lib/ui');
  const asked = t.mock.method(ui, 'ask', async () => 'd');
  const calls = [];
  const player = name => ({ id: name, name, color: 'blue', api: true,
    play: async () => { calls.push(name); return scopedTurn.run({}, () => play('0', { timeoutMs: 20000 })); } });
  await require('../lib/match').play({ task: 'Question', leftAgent: player('one'), rightAgent: player('two'), turns: 2,
    interactive: true, quiet: true, user: 'Ana', models: {}, efforts: {}, materials: [], usage: require('../lib/usage').createUsage() });
  assert.deepEqual(calls, ['one']);
  assert.equal(asked.mock.callCount(), 0);
});

const BASE = 10000000;
function fakeMac(t, cost) {
  const table = new Map([[process.pid, [1, process.pid]]]), environments = new Map(), signals = [], notices = [];
  let clock = 0;
  const platform = Object.getOwnPropertyDescriptor(process, 'platform'), file = require.resolve('../lib/turn-processes');
  const loaded = require.cache[file];
  delete require.cache[file];
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
  t.after(() => { Object.defineProperty(process, 'platform', platform); require.cache[file] = loaded; });
  t.mock.method(Date, 'now', () => clock);
  t.mock.method(process.stderr, 'write', text => { notices.push(text); return true; });
  t.mock.method(process, 'kill', (pid, signal) => { signals.push([pid, signal]); table.delete(pid); return true; });
  t.mock.method(cp, 'spawnSync', (command, args) => {
    assert.equal(command, '/bin/ps');
    if (args[0] === '-axo') return { pid: 0, status: 0, stdout: [...table].map(([pid, [parent, group]]) => `${pid} ${parent} ${group} S now`).join('\n') };
    clock += cost;
    return { pid: 0, status: 0, stdout: 'program ' + (environments.get(Number(args.at(-1))) ?? '') };
  });
  return { table, environments, signals, notices, turnProcesses: require(file).turnProcesses };
}

test('a supervisor without samples checks the highest PIDs first', t => {
  const mac = fakeMac(t, 1000), root = BASE + 50, orphan = BASE + 200;
  const tracker = mac.turnProcesses('feedbeef');
  tracker.start({ pid: root }, { sample: false });
  mac.table.set(root, [process.pid, root]);
  for (let pid = BASE + 100; pid < BASE + 120; pid++) mac.table.set(pid, [1, pid]);
  mac.table.set(orphan, [1, orphan]);
  mac.environments.set(orphan, 'SPAR_TURN_ID=feedbeef');
  tracker.end(3000);
  assert.deepEqual(mac.signals.map(([pid]) => pid).filter(pid => pid > 0).sort(), [root, orphan]);
});

const LATE = 'spar ran out of time while ending a turn, so a program that a turn moved out of its process group may keep running.\n';
test('players that share too little time are all ended, with one notice', t => {
  const mac = fakeMac(t, 3000), roots = [BASE + 50, BASE + 60, BASE + 70];
  const trackers = roots.map((pid, i) => {
    const tracker = mac.turnProcesses('feedbee' + i);
    tracker.start({ pid }, { sample: false });
    return tracker;
  });
  for (const pid of roots) mac.table.set(pid, [process.pid, pid]);
  mac.table.set(BASE + 100, [1, BASE + 100]);
  assert.deepEqual(trackers.map(tracker => tracker.end(3000)), [false, false, false]);
  for (const pid of roots) assert.ok(mac.signals.some(([to, signal]) => to === -pid && signal === 'SIGKILL'));
  assert.deepEqual(mac.notices, [LATE]);
});

test('a turn with nothing known left says so when its checks ran out of time', t => {
  const mac = fakeMac(t, 3000), tracker = mac.turnProcesses('feedbeef');
  tracker.start({ pid: BASE + 50 }, { sample: false });
  for (const pid of [BASE + 100, BASE + 101]) mac.table.set(pid, [1, pid]);
  assert.equal(tracker.end(3000), false);
  assert.deepEqual([mac.signals, mac.notices], [[], [LATE]]);
});

test('the supervisor of a CT-6c player does not track', async () => {
  const hook = path.join(home, 'hook.js'), log = path.join(home, 'listed');
  fs.writeFileSync(hook, `const cp = require('child_process'), fs = require('fs'), { spawnSync } = cp, { readdirSync } = fs;
    const note = () => fs.writeFileSync(${JSON.stringify(log)}, 'yes');
    cp.spawnSync = (...args) => { if (args[0] === '/bin/ps') note(); return spawnSync(...args); };
    fs.readdirSync = (...args) => { if (args[0] === '/proc') note(); return readdirSync(...args); };`);
  const env = { PATH: process.env.PATH, HOME: home, NODE_OPTIONS: '--require ' + JSON.stringify(hook) };
  const listed = async lifeline => {
    fs.rmSync(log, { force: true });
    assert.equal((await play('0', { guarded: true, lifeline, env, timeoutMs: 20000 })).code, 0);
    return fs.existsSync(log);
  };
  assert.equal(await listed(false), true, 'an ordinary guarded turn is tracked');
  assert.equal(await listed(true), false, 'a CT-6c turn is not');
});
