'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createUsage } = require('../../lib/usage.js');

const now = () => 1700000000000;
const event = { type: 'agy_usage', text: 'Gemini Models\tDaily\t50%\tWed, 15 Nov 2023 00:00:00 GMT' };
const help = 'Move ~/.spar/usage.json aside to start fresh. Saved plan limits and paid extra usage permission are then forgotten.';

function home() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
  fs.mkdirSync(path.join(dir, '.spar'), { recursive: true });
  return dir;
}

function writeDamaged(dir, contents) {
  const file = path.join(dir, '.spar', 'usage.json');
  fs.writeFileSync(file, contents, { mode: 0o600 });
  return file;
}

function latest(dir) {
  const usage = createUsage({ home: dir, now });
  return usage.entry('gemini').latest;
}

// Ordinary valid input goes all the way through and saves.
{
  const dir = home();
  createUsage({ home: dir, now }).observe('gemini', event);
  const found = latest(dir);
  assert.equal(found.observedAt, 1700000000000);
  assert.equal(found.windows[0].used, 50);
}

// Damaged JSON now throws without the help; after the repair it throws
// with the help and leaves the file unchanged.
{
  const dir = home();
  const file = writeDamaged(dir, '{');
  assert.throws(
    () => createUsage({ home: dir, now }).observe('gemini', event),
    error => error instanceof Error &&
      error.message.includes('Invalid spar usage file.') &&
      error.message.includes(help),
  );
  assert.equal(fs.readFileSync(file, 'utf8'), '{');
}

// Moving the damaged file aside lets the same call save normally.
{
  const dir = home();
  const file = writeDamaged(dir, '{');
  fs.renameSync(file, file + '.aside');
  createUsage({ home: dir, now }).observe('gemini', event);
  const found = latest(dir);
  assert.equal(found.observedAt, 1700000000000);
  assert.equal(found.windows[0].used, 50);
}
