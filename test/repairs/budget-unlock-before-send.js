'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { charge, configure } = require('../../lib/anthropic-budget.js');

function makePaths() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
  return { dir, file: path.join(dir, 'anthropic-budget.json'), lock: path.join(dir, 'anthropic-budget.lock'),
    log: path.join(dir, 'anthropic-spend.log'), label: 'Test', command: 'x', windows: true };
}
function readBudget(paths) { return JSON.parse(fs.readFileSync(paths.file, 'utf8')); }

(async () => {
  {
    const paths = makePaths();
    configure(['--amount', '10', '--expires', '2099-01-01'], () => {}, paths);
    let sent = 0;
    const prepare = () => async (until, setUsage) => {
      sent++;
      setUsage({ cost: 5e8, input: 1, output: 2 });
      return 'ok';
    };
    assert.equal(await charge('m', 1e9, prepare, paths), 'ok');
    assert.equal(sent, 1);
    const budget = readBudget(paths);
    assert.equal(budget.spent_usd, 0.5);
    assert.equal(budget.calls, 1);
  }
  {
    const paths = makePaths();
    configure(['--amount', '10', '--expires', '2099-01-01'], () => {}, paths);
    let prepared = 0;
    const prepare = () => { prepared++; return async () => {}; };
    await assert.rejects(() => charge('m', 1e9, prepare, paths, reserve => {
      reserve();
      throw new Error('registry unlock failed');
    }), { message: 'registry unlock failed' });
    assert.equal(prepared, 0);
    const budget = readBudget(paths);
    assert.equal(budget.spent_usd, 0);
    assert.equal(budget.calls, 0);
  }
  {
    const paths = makePaths();
    configure(['--amount', '10', '--expires', '2099-01-01'], () => {}, paths);
    let sent = 0;
    const prepare = () => async (until, setUsage) => {
      sent++;
      setUsage({ cost: 1, input: 0, output: 0 });
      return 'ok';
    };
    const orig = fs.renameSync;
    fs.renameSync = function (from, to) {
      if (from === paths.lock) {
        throw Object.assign(new Error('EIO'), { code: 'EIO' });
      }
      return orig.call(this, from, to);
    };
    try {
      await assert.rejects(() => charge('m', 1e9, prepare, paths), { code: 'EIO' });
    } finally { fs.renameSync = orig; }
    assert.equal(sent, 0);
    const budget = readBudget(paths);
    assert.equal(budget.spent_usd, 0);
    assert.equal(budget.calls, 0);
  }
})().catch(err => { console.error(err); process.exitCode = 1; });
