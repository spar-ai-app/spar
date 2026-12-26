'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { websyncNotices } = require('../../lib/websync-status.js');

function fixture(accounts) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
  const dir = path.join(home, '.spar');
  fs.mkdirSync(dir, { mode: 0o700 });
  const file = path.join(dir, 'websync-state.json');
  fs.writeFileSync(file, JSON.stringify({ accounts }), { mode: 0o600 });
  return home;
}
const now = new Date('2026-01-02T12:00:00.000Z');
const pausedAt = '2026-01-01T12:00:00.000Z';
const lastRunAt = '2026-01-02T07:00:00.000Z';

let home = fixture([
  { provider: 'chatgpt', enabled: true, paused: true, paused_at: pausedAt, paused_code: 401 },
  { provider: 'chatgpt', enabled: true, paused: true, paused_at: pausedAt, paused_code: 401 },
]);
let notices = websyncNotices({ home, now, limit: 10 });
assert.equal(notices.length, 2, JSON.stringify(notices));
assert.equal(notices[0], notices[1]);

home = fixture([
  { provider: 'chatgpt', enabled: true, paused: false, last_run_at: lastRunAt },
  { provider: 'chatgpt', enabled: true, paused: false, last_run_at: lastRunAt },
]);
notices = websyncNotices({ home, now, limit: 10 });
assert.equal(notices.length, 2, JSON.stringify(notices));
assert.equal(notices[0], notices[1]);

home = fixture([
  { provider: 'chatgpt', enabled: true, paused: true, label: 'work', paused_at: pausedAt, paused_code: 401 },
]);
notices = websyncNotices({ home, now, limit: 10 });
assert.equal(notices.length, 1, JSON.stringify(notices));
assert.ok(notices[0].includes('"work"'), notices[0]);
assert.ok(notices[0].includes('Run spar sync signin chatgpt "work" to resume.'), notices[0]);

home = fixture([
  { provider: 'chatgpt', enabled: true, paused: true, label: 'a"b', paused_at: pausedAt, paused_code: 401 },
  { provider: 'chatgpt', enabled: true, paused: true, label: 'c"d', paused_at: pausedAt, paused_code: 401 },
]);
notices = websyncNotices({ home, now, limit: 10 });
assert.equal(notices.length, 2, JSON.stringify(notices));
assert.equal(notices[0], notices[1]);

home = fixture([
  { provider: 'chatgpt', enabled: true, paused: true, label: 'work', paused_at: pausedAt, paused_code: 401 },
  { provider: 'chatgpt', enabled: true, paused: true, label: 'work', paused_at: pausedAt, paused_code: 401 },
]);
notices = websyncNotices({ home, now, limit: 10 });
assert.equal(notices.length, 1, JSON.stringify(notices));
