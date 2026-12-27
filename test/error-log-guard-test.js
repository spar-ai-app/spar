'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { maxLogBytes } = require('../lib/hub/mcp-errors');
const { watchLog } = require('./error-log-guard');

module.exports = function checkGuard(ok) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'spar-log-')));
  const file = path.join(home, '.spar', 'logs', 'mcp-errors.log');
  const checkout = path.join(__dirname, '..');
  const nested = fs.mkdtempSync(path.join(__dirname, '.guard-'));
  const live = path.join(home, 'other install');
  const second = path.join(home, 'spar~second');
  const temp = path.join(home, 'temp');
  const testHome = path.join(home, 'test-home');
  const watch = () => watchLog(file, { temp, testHome });
  function writeError(root, marked = false, count = 1) {
    const env = { HOME: home, USERPROFILE: home };
    if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
    if (marked) env.SPAR_TEST_RUN_ID = process.env.SPAR_TEST_RUN_ID;
    const child = spawnSync(process.execPath, ['-e', `
      const { logDatabaseError, logFile } = require('./lib/hub/mcp-errors');
      let error;
      try { require('./lib/hub/mcp-errors').describeRecent([null]); }
      catch (cause) { error = Object.assign(cause, { code: 'ERR_SQLITE_ERROR' }); }
      if (!error) process.exit(1);
      const label = 'private'.repeat(${count} > 1 ? 1000 : 1);
      const fs = require('node:fs');
      let previous = 0;
      for (let i = 0; i < ${count}; i++) {
        if (!logDatabaseError(error, { tool: 'spar_save_conversation', label })) process.exit(1);
        const size = fs.statSync(logFile()).size;
        if (size < previous) break;
        previous = size;
      }
    `], { env, cwd: root });
    assert.strictEqual(child.status, 0);
    return child.pid;
  }
  try {
    for (const root of [live, second, temp, testHome, nested]) {
      fs.mkdirSync(path.join(root, 'lib/hub'), { recursive: true });
      for (const name of ['anthropic-budget.js', 'reset-time.js']) {
        fs.copyFileSync(path.join(checkout, 'lib', name), path.join(root, 'lib', name));
      }
      for (const name of ['mcp-errors.js', 'redact.js', 'template-header.js']) {
        fs.copyFileSync(path.join(checkout, 'lib/hub', name), path.join(root, 'lib/hub', name));
      }
    }
    const check = watch();
    check();
    const lost = writeError(checkout);
    const unmarked = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.ok(!unmarked.testRun && unmarked.stack.some(frame => frame.includes('mcp-errors.js')));
    assert.throws(check, error => error.message.includes(String(lost)) && !error.message.includes('private'));
    fs.unlinkSync(file);
    writeError(second);
    check();
    fs.unlinkSync(file);
    writeError(live);
    check();
    const entry = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.strictEqual(fs.readFileSync(file, 'utf8'), JSON.stringify({
      time: entry.time, pid: entry.pid, tool: 'spar_save_conversation', account: 'private',
      code: 'ERR_SQLITE_ERROR', sqlite: 'ERR_SQLITE_ERROR', stack: entry.stack,
    }) + '\n');
    const frame = root => `    at fn (${path.join(root, 'lib/hub/mcp-errors.js')}:1:1)`;
    const alias = path.join(home, 'alias');
    fs.symlinkSync(checkout, alias, 'junction');
    for (const stack of [[], ['    at node:internal/foo:1:1'], [frame(temp)], [frame(testHome)], [frame(nested)],
      [frame(alias)], [frame(live), frame(second)], [frame(live), frame(temp)], [frame(live), `    at ${path.join(alias, 'lib/hub/mcp-errors.js')}:1:1`]]) {
      fs.writeFileSync(file, JSON.stringify({ ...entry, stack }) + '\n');
      assert.throws(check, /line 1: cannot identify writer/);
    }
    fs.writeFileSync(file, JSON.stringify(entry) + '\n');
    const pid = writeError(live, true);
    assert.throws(check, error => error.message.includes('line 2') && error.message.includes(String(pid)) &&
      error.message.includes('time=') && error.message.includes('tool=spar_save_conversation code=ERR_SQLITE_ERROR') && !error.message.includes('private'));
    const appended = watch();
    writeError(live);
    appended();
    const original = fs.readFileSync(file);
    fs.appendFileSync(file, '{"account":"private"}\n');
    assert.throws(appended, /line 4: invalid line$/);
    fs.writeFileSync(file, original);
    fs.appendFileSync(file, 'private');
    assert.throws(appended, /line 4: invalid line$/);
    fs.appendFileSync(file, '\n');
    assert.throws(appended, /line 4: invalid line$/);
    fs.writeFileSync(file, Buffer.alloc(original.length));
    assert.throws(appended, /original content changed/);
    fs.truncateSync(file, 0);
    assert.throws(appended, /shortened/);
    const empty = watchLog(file);
    fs.renameSync(file, file + '.old');
    fs.writeFileSync(file, '');
    assert.throws(empty, /replaced/);
    fs.unlinkSync(file);
    assert.throws(empty, /removed/);
    const absent = watch();
    const limit = maxLogBytes / 4;
    fs.writeFileSync(file, '');
    absent();
    fs.writeFileSync(file, Buffer.alloc(limit));
    assert.throws(absent, /log may have been trimmed/);
    const line = JSON.stringify({ ...entry, account: '界😀' }) + '\n';
    fs.writeFileSync(file, line.slice(0, -1) +
      ' '.repeat(limit - Buffer.byteLength(line) - 1) + '\n');
    absent();
    fs.appendFileSync(file, '\n');
    assert.throws(absent, /log may have been trimmed/);
    fs.unlinkSync(file);
    const huge = spawnSync(process.execPath, ['-e', `
      const { logDatabaseError } = require('./lib/hub/mcp-errors');
      const label = ('界😀' + String.fromCharCode(1)).repeat(8000);
      const stack = ['Error', ...Array(8).fill('    at ' + label)].join('\\n');
      if (!logDatabaseError({ code: 'ERR_SQLITE_ERROR', errcode: 5, stack }, { label, tool: 'spar_test' })) process.exit(1);
    `], { cwd: checkout, env: { ...process.env, SPAR_ERROR_LOG: file } });
    assert.strictEqual(huge.status, 0);
    const bytes = fs.readFileSync(file);
    assert.strictEqual(JSON.parse(bytes.toString()).account, ('界😀' + String.fromCharCode(1)).repeat(8000));
    assert.strictEqual(bytes.at(-1), 10);
    const logged = JSON.parse(bytes.toString());
    assert.ok(Date.parse(logged.time) && logged.account);
    assert.strictEqual(logged.stack.length, 8);
    assert.ok(logged.stack.every(row => row.startsWith('    at 界😀')));
    assert.deepStrictEqual([logged.pid, logged.tool, logged.code, logged.errcode, logged.sqlite],
      [huge.pid, 'spar_test', 'ERR_SQLITE_ERROR', 5, 'SQLITE_BUSY']);
    fs.unlinkSync(file);
    writeError(checkout, true);
    writeError(live, false, 150);
    assert.ok(!fs.readFileSync(file, 'utf8').includes(process.env.SPAR_TEST_RUN_ID));
    assert.throws(absent, /trim/);
    fs.truncateSync(file);
    const startedEmpty = watch();
    writeError(live, false, 80);
    startedEmpty();
    writeError(live, false, 80);
    assert.throws(startedEmpty, /trim/);
    fs.unlinkSync(file);
    fs.linkSync(file + '.old', file);
    assert.throws(watch, /regular file/);
    assert.throws(absent, /regular file/);
    fs.unlinkSync(file);
    fs.symlinkSync(live, file, 'junction');
    assert.throws(watch, /regular file/);
    assert.throws(absent, /regular file/);
    fs.unlinkSync(file);
    if (process.platform !== 'win32') {
      assert.throws(() => watchLog('/dev/null'), /regular file/);
      assert.strictEqual(spawnSync('mkfifo', [file]).status, 0);
      const fifo = spawnSync(process.execPath, ['-e',
        "require('node:assert').throws(() => require('./error-log-guard').watchLog(process.argv[1]), /regular file/)", file],
      { cwd: __dirname, timeout: 3000, killSignal: 'SIGKILL' });
      assert.ifError(fifo.error);
      assert.strictEqual(fifo.status, 0);
      fs.unlinkSync(file);
    }
    fs.mkdirSync(file);
    assert.throws(absent, /regular file/);
    assert.throws(() => watchLog(file), /cannot read/);
    ok('real log guard allows live writes and rejects suite writes and uncertain changes');
  } finally {
    fs.rmSync(nested, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
};
