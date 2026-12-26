'use strict';
const assert = require('node:assert/strict');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { writerAlive } = require('../../lib/hub/matches.js');

const hostnameHash = spawnSync(process.execPath, ['-e',
  "console.log(require('node:crypto').createHash('sha256').update(process.argv[1]).digest('hex'))",
  os.hostname()], { encoding: 'utf8' }).stdout.trim();
assert.match(hostnameHash, /^[a-f0-9]{64}$/);

const base = (writer) => ({
  status: 'running',
  host: { hostname_hash: hostnameHash },
  writer,
});
const live = () => ({
  pid: process.pid,
  boot: Date.now() - os.uptime() * 1000,
  mark: { uptime: os.uptime() },
});

// Ordinary valid live writer.
assert.equal(writerAlive(base(live())), true);

// Wall-clock jump: monotonic mark is unchanged, so the writer is still alive.
{
  const record = base(live());
  const original = Date.now;
  Date.now = () => original() + 10000;
  try { assert.equal(writerAlive(record), true); }
  finally { Date.now = original; }
}

// Mark from a later boot (uptime beyond the current uptime) is not this boot.
assert.equal(writerAlive(base({ ...live(), mark: { uptime: os.uptime() + 1000 } })), false);

// Legacy record without a monotonic mark must not be declared dead from boot alone.
assert.equal(writerAlive(base({ pid: process.pid, boot: 0 })), true);

// Dead PID is not alive.
assert.equal(writerAlive(base({ pid: 2147483647, boot: Date.now() - os.uptime() * 1000, mark: { uptime: os.uptime() } })), false);
