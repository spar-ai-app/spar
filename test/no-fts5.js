'use strict';
// A Node whose SQLite lacks FTS5 must stop every hub surface before it writes anything.
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');

const BIN = path.join(__dirname, '..', 'bin', 'spar.js');
const message = /needs SQLite with full-text search \(FTS5\), which Node \S+ here does not have\. Install Node 22\.24 or later in the 22 line, or Node 24 or later, from /;

module.exports = (ok, run) => {
  const store = require('../lib/hub/store');
  // CI proves the version the message names, and no hub test is skipped there unnoticed.
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major >= 24 || (major === 22 && minor >= 24)) assert.notEqual(store.sqlite(), null);
  ok('no-fts5: the Node version the message names has FTS5');

  // Asked directly, not through the store, so these fail for the right reason without the probe.
  let DatabaseSync;
  try { ({ DatabaseSync } = require('node:sqlite')); } catch (error) {
    if (error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE') throw error;
  }
  if (typeof DatabaseSync?.prototype?.function !== 'function') return;

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-no-fts5-'));
  const hub = path.join(root, 'hub');
  const env = { HOME: root, USERPROFILE: root, SPAR_HUB_DIR: hub, SPAR_LEDGER_DIR: path.join(root, 'ledger'),
    NODE_OPTIONS: '--require ' + JSON.stringify(require.resolve('./fakes/no-fts5')) };
  const spar = (args, input = '') => spawnSync(process.execPath, [BIN, ...args],
    { cwd: root, input, encoding: 'utf8', timeout: 60000, env: { ...process.env, NO_COLOR: '1', ...env } });
  const refused = result => {
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, message);
    assert.doesNotMatch(result.stderr, /no such module/);
  };
  const failures = [];
  const scenario = (name, work) => {
    try {
      fs.rmSync(hub, { recursive: true, force: true });
      work();
      ok(`no-fts5: ${name}`);
    } catch (error) {
      failures.push(`${name}: ${error.message.split('\n').filter(Boolean).slice(0, 4).join(' ')}`);
    }
  };
  try {
    scenario('B hub init is refused and makes no folder', () => {
      refused(spar(['hub', 'init']));
      assert.equal(fs.existsSync(hub), false, 'the hub folder was left behind');
    });
    scenario('C hub status reports the problem', () => {
      const result = spar(['hub', 'status']);
      assert.equal(result.status, 0, result.stderr);
      const status = JSON.parse(result.stdout);
      assert.equal(status.sqlite_available, false);
      assert.equal(status.node_version, process.version);
      assert.match(status.problem, message);
    });
    scenario('D the chat connector is refused', () => {
      const result = spar(['mcp', '--as', 'Maple'], JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } }) + '\n');
      refused(result);
      assert.equal(result.stdout, '');
      assert.equal(fs.existsSync(hub), false, 'the hub folder was left behind');
    });
    scenario('E remote init is refused', () => {
      refused(spar(['remote', 'init']));
      assert.equal(fs.existsSync(path.join(root, '.spar', 'remote')), false, 'the remote folder was made');
    });
    scenario('F a terminal match plays and queues its history', () => {
      const result = run(['--auto', '--turns', '2', 'Name a boat'], { history: true, env });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stderr, /Match history queued for import at/);
      assert.equal(fs.existsSync(hub), false, 'the hub folder was left behind');
    });
    scenario('G doctor says what is missing', () => {
      assert.match(run(['doctor'], { env }).stderr, message);
    });
    scenario('H the budget ledger keeps working', () => {
      const result = spar(['budget', 'list']);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /No budget scopes yet/);
    });
    if (store.sqlite()) scenario('I a hub from a good Node is refused and left as it was', () => {
      store.openHub(hub).close();
      const file = path.join(hub, 'spar.db');
      const before = fs.readFileSync(file);
      refused(spar(['account', 'list']));
      assert.deepEqual(fs.readFileSync(file), before);
    });
    if (store.sqlite()) scenario('J a Windows capture task from a good Node is not turned on again', () => {
      // Task Scheduler is faked, so this runs on every system.
      const script = `
        const fs = require('node:fs');
        const { autocapture } = require(${JSON.stringify(require.resolve('../lib/hub/autocapture'))});
        const task = process.env.FAKE_TASK, calls = [];
        const run = (file, args) => {
          if (file.endsWith('whoami.exe')) return { status: 0, stdout: '"pc","S-1-5-21-1"' };
          if (file.endsWith('icacls.exe')) return { status: 0 };
          calls.push(args[0]);
          if (args[0] === '/Create') fs.copyFileSync(args[args.indexOf('/XML') + 1], task);
          if (args[0] === '/Delete') fs.rmSync(task);
          if (args[0] !== '/Query') return { status: 0 };
          return fs.existsSync(task) ? { status: 0, stdout: fs.readFileSync(task) } : { status: 0x80070002 };
        };
        let result, error;
        try { result = autocapture(process.argv[1], { platform: 'win32', run, firstTick: () => 1 }); }
        catch (caught) { error = caught.message; }
        console.log(JSON.stringify({ result, error, calls }));`;
      const task = path.join(root, 'task.xml');
      const capture = (action, extra) => {
        const child = spawnSync(process.execPath, ['-e', script, action], { cwd: root, encoding: 'utf8', timeout: 60000,
          env: { ...process.env, ...env, CLAUDE_CONFIG_DIR: '', CODEX_HOME: '', SystemRoot: 'C:\\Windows',
            FAKE_TASK: task, ...extra } });
        assert.equal(child.status, 0, child.stderr);
        return JSON.parse(child.stdout);
      };
      const first = capture('on', { NODE_OPTIONS: '' });
      assert.equal(first.result?.enabled, true, JSON.stringify(first));
      fs.writeFileSync(task, fs.readFileSync(task, 'utf16le').replace('<Enabled>true<', '<Enabled>false<'), 'utf16le');
      const on = capture('on');
      assert.match(String(on.error), message, JSON.stringify(on));
      assert.deepEqual(on.calls, []);
      assert.equal(capture('status').result?.installed, true);
      assert.equal(capture('off').result?.enabled, false);
      assert.equal(fs.existsSync(task), false);
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  assert.deepEqual(failures, []);
};
