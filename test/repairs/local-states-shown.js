'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('node:assert/strict');

// Isolate spar storage before any module reads HOME.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'local-states-shown-'));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;
process.on('exit', () => {
  try {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  } catch (_) {}
});

const apiKeys = require('../../lib/api-keys');
let agents = {};
apiKeys.inventory = provider => provider === 'local' ? Object.keys(agents).map(alias => ({ alias })) : [];
apiKeys.selectorProvider = id => id.startsWith('local:') ? { label: 'Local', player: { makePlayer: model => agents[model] } } : null;
apiKeys.parseSelector = id => ({ model: id.slice('local:'.length) });

const { verdict, reasons, inputLimit } = require('../../lib/roster');
const { listLocal, limitedUntil, limitText } = require('../../lib/players');

async function caseInputLimit() {
  assert.equal(inputLimit(262144), 245760);
  assert.equal(inputLimit({ context_tokens: 262144 }), 245760);
  assert.equal(inputLimit({}), null);
  assert.equal(inputLimit(null), null);
  assert.equal(inputLimit(0), null);
  assert.equal(inputLimit(-10), null);
}

async function caseVerdictResting() {
  const resting = {
    auto: true,
    reachable: () => ({ ok: true, done: Promise.resolve(true) }),
    standing: () => ({
      stuck: true,
      resting: true,
      failures: 2,
      failed_at: Date.now() - 60_000,
      answered_at: null,
      playing: null,
      waiting: 0,
    }),
  };
  const ready = {
    auto: true,
    reachable: () => ({ ok: true, done: Promise.resolve(true) }),
    standing: () => ({
      stuck: true,
      resting: false,
      failures: 2,
      failed_at: Date.now() - 600_000,
      answered_at: null,
      playing: null,
      waiting: 0,
    }),
  };
  assert.equal(await verdict(resting), reasons.stuck);
  assert.equal(await verdict(ready), null);
}

async function caseListLocalStates() {
  const now = Date.now();
  agents = {
    ready: {
      id: 'local:ready',
      name: 'Ready',
      runs_on: 'your PC (tailnet-only)',
      context_tokens: 262144,
      probe: async () => ({ slow: false }),
      standing: () => ({ stuck: false, resting: false, failures: 0, failed_at: null, answered_at: now, playing: null, waiting: 0 }),
    },
    busy: {
      id: 'local:busy',
      name: 'Busy',
      runs_on: 'your PC (tailnet-only)',
      context_tokens: 262144,
      probe: async () => ({ slow: false }),
      standing: () => ({ stuck: false, resting: false, failures: 0, failed_at: null, answered_at: now, playing: 'writing', waiting: 2 }),
    },
    slow: {
      id: 'local:slow',
      name: 'Slow',
      runs_on: 'your PC (tailnet-only)',
      context_tokens: 262144,
      probe: async () => ({ slow: true }),
      standing: () => ({ stuck: false, resting: false, failures: 0, failed_at: null, answered_at: now, playing: null, waiting: 0 }),
    },
    stuck: {
      id: 'local:stuck',
      name: 'Stuck',
      runs_on: 'your PC (tailnet-only)',
      context_tokens: 262144,
      probe: async () => ({ slow: false }),
      standing: () => ({ stuck: true, resting: true, failures: 3, failed_at: now - 5 * 60_000 - 10_000, answered_at: null, playing: null, waiting: 0 }),
    },
    off: {
      id: 'local:off',
      name: 'Off',
      runs_on: 'your PC (tailnet-only)',
      probe: async () => { throw new Error('server is down'); },
      standing: () => ({ stuck: false, resting: false, failures: 0, failed_at: null, answered_at: null, playing: null, waiting: 0 }),
    },
  };

  const lines = [];
  const rows = [];
  await listLocal(line => lines.push(line), rows);

  assert.equal(lines.length, 5);
  assert.equal(rows.length, 5);

  assert.equal(lines[0], 'local:ready | Ready | your PC (tailnet-only) | $0 | ready | input up to 245,760 tokens');
  assert.equal(rows[0].id, 'local:ready');
  assert.equal(rows[0].state, 'ready');
  assert.equal(rows[0].reason, null);
  assert.equal(rows[0].reachable, true);
  assert.equal(rows[0].input_limit_tokens, 245760);
  assert.equal(rows[0].waiting, 0);

  assert.equal(lines[1], 'local:busy | Busy | your PC (tailnet-only) | $0 | busy, writing, 2 waiting in line | input up to 245,760 tokens');
  assert.equal(rows[1].id, 'local:busy');
  assert.equal(rows[1].state, 'busy');
  assert.equal(rows[1].reason, 'busy, writing, 2 waiting in line');
  assert.equal(rows[1].reachable, true);
  assert.equal(rows[1].input_limit_tokens, 245760);
  assert.equal(rows[1].waiting, 2);

  assert.equal(lines[2], 'local:slow | Slow | your PC (tailnet-only) | $0 | answers slowly | input up to 245,760 tokens');
  assert.equal(rows[2].id, 'local:slow');
  assert.equal(rows[2].state, 'slow');
  assert.equal(rows[2].reason, 'answers slowly');
  assert.equal(rows[2].reachable, true);
  assert.equal(rows[2].input_limit_tokens, 245760);
  assert.equal(rows[2].waiting, 0);

  assert.equal(rows[3].id, 'local:stuck');
  assert.equal(rows[3].state, 'stuck');
  assert.match(rows[3].reason, /^may be stuck: its last 3 turns got no answer at all, the last one \d+ min ago\. Check or restart the model on its computer\.$/);
  assert.equal(lines[3], `local:stuck | Stuck | your PC (tailnet-only) | $0 | ${rows[3].reason} | input up to 245,760 tokens`);
  assert.equal(rows[3].reachable, true);
  assert.equal(rows[3].input_limit_tokens, 245760);
  assert.equal(rows[3].waiting, 0);

  assert.equal(lines[4], 'local:off | Off | your PC (tailnet-only) | $0 | server is down');
  assert.equal(rows[4].id, 'local:off');
  assert.equal(rows[4].state, 'unavailable');
  assert.equal(rows[4].reason, 'This local player cannot be reached now. Run spar players list for details.');
  assert.equal(rows[4].reachable, false);
  assert.equal(rows[4].input_limit_tokens, null);
  assert.equal(rows[4].waiting, 0);
}

async function caseLimitedUntil() {
  const future = new Date(Date.now() + 3600_000).toISOString();
  const past = new Date(Date.now() - 3600_000).toISOString();
  // Model- or overage-only windows do not limit the whole account.
  assert.deepStrictEqual(
    limitedUntil({ limits: [{ window: 'seven_day_overage_included', used: 100, resets: future }], stale: false }),
    { limited: false, until: null }
  );
  // Refused accounts use the seven_day reset at any used percentage, even when stale.
  assert.deepStrictEqual(
    limitedUntil({ limits: [{ window: 'seven_day', used: 88, resets: future }], stale: false }, true),
    { limited: true, until: future }
  );
  assert.deepStrictEqual(
    limitedUntil({ limits: [{ window: 'seven_day', used: 88, resets: future }], stale: true }, true),
    { limited: true, until: future }
  );
  assert.deepStrictEqual(
    limitedUntil({ limits: [{ window: 'seven_day', used: 88, resets: future }], stale: false }, false),
    { limited: false, until: null }
  );
  assert.deepStrictEqual(
    limitedUntil({ limits: [{ window: 'five_hour', used: 100, resets: future }], stale: false }),
    { limited: true, until: future }
  );
  assert.deepStrictEqual(
    limitedUntil({ limits: [{ window: 'five_hour', used: 100, resets: past }], stale: false }),
    { limited: false, until: null }
  );
  assert.deepStrictEqual(
    limitedUntil({}, true),
    { limited: true, until: null }
  );
  assert.deepStrictEqual(
    limitedUntil({ limits: [{ window: 'five_hour', used: 100, resets: future }], stale: true }, false),
    { limited: false, until: null }
  );
  const inTwoHours = new Date(Date.now() + 2 * 3600_000).toISOString();
  const inFiveDays = new Date(Date.now() + 5 * 24 * 3600_000).toISOString();
  // Refused: seven_day below 100 yields to a whole-account window at 100 with a future reset.
  assert.deepStrictEqual(
    limitedUntil({ limits: [{ window: 'five_hour', used: 100, resets: inTwoHours }, { window: 'seven_day', used: 40, resets: inFiveDays }], stale: false }, true),
    { limited: true, until: inTwoHours }
  );
  // Both at 100: the later reset.
  assert.deepStrictEqual(
    limitedUntil({ limits: [{ window: 'five_hour', used: 100, resets: inTwoHours }, { window: 'seven_day', used: 100, resets: inFiveDays }], stale: false }, true),
    { limited: true, until: inFiveDays }
  );
}

function caseLimitText() {
  assert.strictEqual(limitText({}), '');
  assert.strictEqual(limitText({ limited: false }), '');
  assert.strictEqual(limitText({ limited: true }), ' | limit reached');
  assert.strictEqual(limitText({ limited: true, until: 'not-a-date' }), ' | limit reached');
  const { clockText } = require('../../lib/reset-time');
  const at = new Date(2027, 0, 5, 7, 3).getTime();
  const until = new Date(at).toISOString();
  const now = at - 3600_000;
  const system = { platform: 'darwin', now, env: {}, run: () => ({ status: 0, stdout: '2027 01 05 08 03\n' }) };
  assert.strictEqual(limitText({ limited: true, until }, system), ' | limit reached, until 5 Jan 08:03');
  assert.strictEqual(limitText({ limited: true, until }, system), ' | limit reached, until ' + clockText(at, system));
  const windows = { platform: 'win32', now, env: {} };
  assert.match(limitText({ limited: true, until }, windows), /^ \| limit reached, until 5 Jan 07:03 \(UTC[+-]\d\d:\d\d\)$/);
  assert.strictEqual(limitText({ limited: true, until }), ' | limit reached, until ' + clockText(at));
}

(async () => {
  await caseInputLimit();
  await caseVerdictResting();
  await caseListLocalStates();
  await caseLimitedUntil();
  caseLimitText();
})().catch(err => {
  throw err;
});
