'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { withAccounts, claudeAccount, createUsage } = require('../../lib/usage.js');

const T = 1735689600000;
const signIn = { loggedIn: true, authMethod: 'oauth', accountId: 'acct-1', subscriptionType: 'Pro' };
const undated = { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'seven_day', unifiedWindows: { seven_day: { utilization: 1 } } } };
const dated = { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'seven_day', unifiedWindows: { seven_day: { utilization: 0.5, resetsAt: 1735776000 } } } };

withAccounts(() => {
  claudeAccount('claude', signIn);
  let nowT = T;
  const u = createUsage({
    memoryOnly: true,
    home: fs.mkdtempSync(path.join(os.tmpdir(), 'lq-')),
    now: () => nowT,
  });
  u.observe('claude', undated, T);

  nowT = T + 8 * 86400000;
  assert.equal(u.applicable('claude'), undefined);

  nowT = T + 3600000;
  assert.deepEqual(u.applicable('claude')?.windows, [{ name: 'seven_day', used: 100, reset: null, at: T }]);
});

withAccounts(() => {
  claudeAccount('claude', signIn);
  let nowT = T;
  const u = createUsage({
    memoryOnly: true,
    home: fs.mkdtempSync(path.join(os.tmpdir(), 'lq-')),
    now: () => nowT,
  });
  u.observe('claude', dated, T);
  nowT = T + 3600000;
  assert.deepEqual(u.applicable('claude')?.windows, [{ name: 'seven_day', used: 50, reset: 1735776000, at: T }]);
});

// A saved reading of an older version has no time of its own on the window.
{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
  fs.mkdirSync(path.join(home, '.spar'), { mode: 0o700 });
  fs.writeFileSync(path.join(home, '.spar', 'usage.json'), JSON.stringify({ claude: { verified: { observedAt: T, windows: [{ name: 'seven_day', used: 99 }] } } }), { mode: 0o600 });
  assert.match(createUsage({ home, now: () => T + 6 * 86400000 }).weekly('claude'), /Reset time unknown\.$/);
  assert.doesNotMatch(String(createUsage({ home, now: () => T + 8 * 86400000 }).weekly('claude')), /Reset time unknown/);
}
