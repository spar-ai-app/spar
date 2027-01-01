'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function writeUsage(home, geminiUsed, geminiResetOffset, { accountId, ageMs = 0 } = {}) {
  const now = Date.now();
  const dir = path.join(home, '.spar');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const data = {
    gemini: { latest: { ...(accountId !== undefined ? { accountId } : {}), observedAt: now - ageMs, read_at: new Date(now - ageMs).toISOString(), windows: [{ name: 'weekly', used: geminiUsed, reset: Math.floor(now / 1000) + geminiResetOffset }], account: 'account unknown' } },
    codex: { latest: { observedAt: now, read_at: new Date(now).toISOString(), windows: [{ name: 'primary', used: 1, reset: Math.floor(now / 1000) + 86400 }], account: 'account unknown' } },
  };
  const file = path.join(dir, 'usage.json');
  fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

const previousHome = process.env.HOME;
const previousUserProfile = process.env.USERPROFILE;
let home;

async function main() {
  try {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-repairs-'));
  process.env.HOME = home;
  process.env.USERPROFILE = home;

  const { usageRank } = require('../../lib/usage');

  writeUsage(home, 100, 86400);
  assert.deepStrictEqual(usageRank(['gemini', 'codex']), ['codex']);

  writeUsage(home, 99, 86400);
  assert.deepStrictEqual([...usageRank(['gemini', 'codex'])].sort(), ['codex', 'gemini']);

  writeUsage(home, 100, -3600);
  assert.deepStrictEqual([...usageRank(['gemini', 'codex'])].sort(), ['codex', 'gemini']);

  writeUsage(home, 100, 86400, { accountId: 'someone-else' });
  assert.deepStrictEqual([...usageRank(['gemini', 'codex'])].sort(), ['codex', 'gemini']);

  writeUsage(home, 100, 86400, { ageMs: 3 * 3600000 });
  assert.deepStrictEqual([...usageRank(['gemini', 'codex'])].sort(), ['codex', 'gemini']);

  let sqlite;
  try { sqlite = require('node:sqlite'); } catch { sqlite = null; }
  if (sqlite) {
    const engine = require('../../lib/hub/run-engine');
    assert.strictEqual(typeof engine.sizedSeconds, 'function');
    const { sizedSeconds } = engine;
    assert.strictEqual(sizedSeconds(100, 'x'), 100);
    assert.strictEqual(sizedSeconds(100, 'x'.repeat(16384)), 120);
    assert.strictEqual(sizedSeconds(100, 'x'.repeat(70000)), 180);
    assert.strictEqual(sizedSeconds(70, 'x'.repeat(16384 * 20)), 180);
    assert.strictEqual(sizedSeconds(180, 'x'.repeat(70000)), 180);
    assert.strictEqual(sizedSeconds(100, '€'.repeat(5461)), 100);
    assert.strictEqual(sizedSeconds(100, '€'.repeat(5462)), 120);

    const { startMatch } = require('../../lib/hub/matches');
    const { runFast } = require('../../lib/hub/run-engine');
    const longTask = 'x'.repeat(70000);
    const realSetTimeout = global.setTimeout;
    const scheduled = [];
    global.setTimeout = (fn, ms, ...rest) => {
      scheduled.push(ms);
      return realSetTimeout(fn, ms, ...rest);
    };
    try {
      scheduled.length = 0;
      const record = startMatch({ players: ['claude', 'codex'], files: [], models: {}, efforts: {}, web: false }, 'Long prompt check', false);
      record.run_mode = 'fast';
      record.task = longTask;
      record.prompt = longTask;
      record.question = longTask;
      const agents = ['claude', 'codex'].map(id => ({ id, bin: id, play: async () => ({ text: 'ok' }) }));
      await runFast({
        record, agents, signal: new AbortController().signal, usage: {}, save: () => {},
        prepare: async () => true, web: () => false,
        promptFor: (_a, t) => t, recordedPrompt: (_a, p) => p, systemPrompt: () => undefined,
        lostLocal: async () => false
      });
      assert.ok(scheduled.includes(180000), `missing long-prompt deadline 180000: ${scheduled}`);
      assert.ok(!scheduled.includes(100000), `unexpected short deadline 100000: ${scheduled}`);

      let seen;
      const localAgents = [
        { id: 'codex', bin: 'codex', play: async () => ({ text: 'ok' }) },
        { id: 'local:sample', kind: 'local', name: 'Sample', bin: 'local', max_minutes: 10, play: async options => { seen = options; return { text: 'ok' }; } }
      ];
      const localRecord = startMatch({ players: ['codex', 'local:sample'], files: [], models: {}, efforts: {}, web: false }, 'Local long prompt check', false);
      localRecord.run_mode = 'fast';
      localRecord.task = longTask;
      localRecord.prompt = longTask;
      localRecord.question = longTask;
      await runFast({
        record: localRecord, agents: localAgents, signal: new AbortController().signal, usage: {}, save: () => {},
        prepare: async () => true, web: () => false,
        promptFor: (_a, t) => t, recordedPrompt: (_a, p) => p, systemPrompt: () => undefined,
        lostLocal: async () => false
      });
      assert.ok(seen, 'local play was not called');
      assert.strictEqual(seen.localLimits.total, 600000);
    } finally {
      global.setTimeout = realSetTimeout;
    }
  }
} finally {
  if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = previousUserProfile;
  if (home) fs.rmSync(home, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
