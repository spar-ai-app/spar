'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { command, state } = require('../../lib/stop.js');

async function main() {
  process.exitCode = 1; // until the last check has run
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
  process.env.HOME = home;
  if (process.platform === 'win32') process.env.USERPROFILE = home;
  process.stdin.isTTY = true;
  const feed = () => process.stdin.push('resume\n');
  const audit = () => path.join(home, '.spar', 'stop-audit.jsonl');
  const auditLines = () => fs.existsSync(audit()) ? fs.readFileSync(audit(), 'utf8').trim().split('\n').filter(Boolean).map(x => JSON.parse(x)) : [];
  const stopFile = () => path.join(home, '.spar', 'STOP');

  // Ordinary clear: all the way through, exactly one resume line.
  await command(['--reason', 'hold']);
  assert.equal(state().reason, 'hold');
  feed(); await command(['--clear']);
  assert.equal(state(), null);
  assert.equal(auditLines().filter(x => x.action === 'resume').length, 1);

  // Failed unlink: must reject, state remains, audit ends with resume then resume_failed.
  await command(['--reason', 'hold2']);
  const origUnlink = fs.unlinkSync;
  fs.unlinkSync = p => {
    if (String(p).endsWith('STOP')) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    return origUnlink(p);
  };
  try { feed(); await assert.rejects(command(['--clear']), e => e.code === 'EPERM'); }
  finally { fs.unlinkSync = origUnlink; }
  assert.notEqual(state(), null);
  assert.deepEqual(auditLines().slice(-2).map(x => x.action), ['resume', 'resume_failed']);

  // Failed unlink and failed resume_failed write: first error gains the explanation.
  {
    const origUnlink = fs.unlinkSync;
    const origOpen = fs.openSync;
    let auditOpens = 0;
    fs.unlinkSync = p => {
      if (String(p).endsWith('STOP')) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      return origUnlink(p);
    };
    fs.openSync = (p, ...rest) => {
      if (String(p).endsWith('stop-audit.jsonl')) {
        auditOpens += 1;
        if (auditOpens === 2) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      }
      return origOpen(p, ...rest);
    };
    try {
      feed();
      await assert.rejects(command(['--clear']), e => e.code === 'EPERM' && e.message.includes('could not be written either'));
    } finally { fs.unlinkSync = origUnlink; fs.openSync = origOpen; }
    assert.notEqual(state(), null);
  }

  // STOP as directory (POSIX): must reject, stop still present, audit ends with resume then resume_failed.
  if (process.platform !== 'win32') {
    fs.rmSync(stopFile(), { force: true });
    fs.mkdirSync(stopFile());
    feed(); await assert.rejects(command(['--clear']));
    assert.notEqual(state(), null);
    assert.deepEqual(auditLines().slice(-2).map(x => x.action), ['resume', 'resume_failed']);
    assert.ok(fs.lstatSync(stopFile()).isDirectory());
  }
  process.exitCode = 0;
}
main().catch(e => { console.error(e); process.exitCode = 1; });
