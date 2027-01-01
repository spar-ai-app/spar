'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-websync-large-state-'));
process.env.HOME = home;
process.env.USERPROFILE = home;

const { readPrivateJson, websyncNotices } = require('../../lib/websync-status');

try {
  const dir = path.join(home, '.spar');
  if (process.platform === 'win32') {
    require('../../lib/players').privateWindowsStorage(dir);
  } else {
    fs.mkdirSync(dir, { mode: 0o700 });
  }
  const hourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const handled = Array.from({ length: 3000 }, (_, i) => `${i}-${'x'.repeat(149 - String(i).length)}`);
  const state = {
    version: 1,
    accounts: [{
      provider: 'chatgpt',
      label: 'Sample A',
      enabled: true,
      paused: true,
      paused_reason: 'x',
      paused_code: 'HTTP_429',
      paused_at: hourAgo,
      last_run_at: hourAgo,
      handled_attachments: handled,
    }],
  };
  const file = path.join(dir, 'websync-state.json');
  fs.writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
  assert.ok(fs.statSync(file).size > 400 * 1024);

  const data = readPrivateJson(file, home);
  assert.equal(data?.accounts?.[0]?.label, 'Sample A');

  const notices = websyncNotices({ home });
  assert.ok(notices.some(notice => notice.includes('Sample A')), `expected Sample A notice, got: ${notices.join(' | ')}`);

  // The same valid state, only larger than the limit.
  state.accounts[0].handled_attachments = Array.from({ length: 60000 }, () => 'x'.repeat(149));
  fs.writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
  assert.ok(fs.statSync(file).size > 8 * 1024 * 1024);
  assert.equal(readPrivateJson(file, home), null);
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
