'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const budget = require('../lib/anthropic-budget');

async function test(ok) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-u1-'));
  if (process.platform === 'win32') require('../lib/players').privateWindowsAcl(dir, true);
  const paths = { ...budget.legacyPaths(), dir, windows: true, file: path.join(dir, 'budget.json'),
    lock: path.join(dir, 'budget.lock'), log: path.join(dir, 'spend.log'), keyId: 'fixture' };
  const lines = [];
  const set = (...args) => budget.configure(args, line => lines.push(line), paths);
  const state = () => JSON.parse(fs.readFileSync(paths.file));
  try {
    set('--amount', '1', '--expires', '2099-01-01', '--source', 'free');
    assert.equal(state().expires, Date.UTC(2099, 0, 1));
    assert.equal(state().source, 'free');
    assert(lines.includes('spar spends this key only while the provider bills free credit; keep the purchased balance at 0.'));
    const start = state().budgetSetAt;
    assert(Number.isSafeInteger(start));
    set('--amount', '0.99');
    assert.equal(state().budgetSetAt, start);
    assert.equal(state().source, 'free');
    let sent = 0, finish;
    const call = () => budget.charge('fixture', budget.scale, () => async (_, settle) => {
      sent++;
      await new Promise(resolve => { finish = resolve; });
      settle({ cost: budget.scale / 4 });
    }, { ...paths, freeOnly: true });
    await assert.rejects(call(), /free credit: not enough for this turn.*1.00 needed/);
    assert.equal(sent, 0);
    set('--amount', '1');
    const first = call();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(sent, 1);
    assert.equal(budget.credit(paths).inFlight, 1);
    set('--expires', '2099-01-02');
    assert.equal(budget.credit(paths).inFlight, 1);
    const worker = require('node:child_process').spawnSync(process.execPath, ['-e', `
      const budget = require(process.argv[1]);
      budget.charge('other', 1, () => async () => { throw new Error('unauthorized dispatch'); },
        JSON.parse(process.argv[2])).catch(error => {
        if (!error.budgetUnavailable || !error.message.includes('not enough')) throw error;
        console.log('refused');
      });
    `, require.resolve('../lib/anthropic-budget'), JSON.stringify(paths)], { encoding: 'utf8', timeout: 30000 });
    assert.equal(worker.status, 0, worker.stderr);
    assert.equal(worker.stdout.trim(), 'refused');
    await assert.rejects(call(), /free credit/);
    assert.equal(sent, 1);
    finish();
    await first;
    assert.equal(budget.credit(paths).spentInPeriod, 0.25);
    assert.equal(budget.credit(paths).inFlight, 0);
    const charged = state();
    for (const flags of [['--expires', '2099-01-02', '--source', 'free'], ['--expires', '2099-01-02'], ['--source', 'free']]) {
      set('--amount', flags.length === 4 ? '1' : '0.95', ...flags);
      assert.equal(state().spent_usd, charged.spent_usd);
      assert.equal(state().budgetSetAt, charged.budgetSetAt);
    }
    set('--amount', '1', '--expires', '2099-02-01');
    assert(lines.includes('source: free (kept)'));
    assert.equal(budget.credit(paths).spentInPeriod, 0);
    await assert.rejects(budget.charge('fixture', budget.scale, () => async () => {
      sent++;
      throw new Error('offline');
    }, paths), /offline/);
    assert.equal(budget.credit(paths).spentInPeriod, 1);
    await assert.rejects(call(), /free credit/);
    set('--source', 'paid');
    assert.equal(state().source, undefined);
    set('--amount', '20');
    await assert.rejects(call(), /free credit/);
    assert.throws(() => set('--source', 'other'));
    const { createRunner, freeCeiling } = require('../lib/api-player');
    for (const provider of ['anthropic', 'gemini-api', 'openai-api']) {
      const { adapter, models } = require('../lib/' + provider);
      const model = models[0], messages = [{ role: 'user', content: 'Check this' }];
      const prepared = adapter.prepare({ model, messages, options: {} });
      const ceiling = freeCeiling(adapter, prepared);
      assert(ceiling >= adapter.bound(prepared));
      const amount = (ceiling / budget.scale).toFixed(9);
      const runner = createRunner(adapter, { paths, keyReader: () => 'fixture-credential', fetch: async (_, request) => {
        const body = JSON.parse(request.body);
        assert((body.max_tokens ?? body.max_output_tokens ?? body.generationConfig?.maxOutputTokens) > 0);
        sent++;
        throw new Error('no usage');
      } });
      const options = { web: true };
      const webBound = adapter.bound(adapter.prepare({ model, messages, options }));
      set('--amount', ((webBound - 1) / budget.scale).toFixed(9), '--source', 'free');
      await assert.rejects(runner.run({ model, messages, options }), /not enough for this turn/);
      set('--amount', amount, '--source', 'free');
      await assert.rejects(runner.run({ model, messages }), /request failed/);
      assert.equal(state().spent_usd, Number(amount));
      set('--expires', new Date(state().expires + 86400000).toISOString());
      await assert.rejects(runner.run({ model, messages, onStep: () => set('--source', 'paid') }), /free credit/);
      assert.equal(state().spent_usd, 0);
    }
    fs.writeFileSync(paths.file, '{');
    await assert.rejects(call(), /free credit: ledger unavailable/);
    fs.unlinkSync(paths.file);
    await assert.rejects(call(), /free credit: no active free budget/);
    assert.equal(sent, 5);
    ok('U1 source, UTC renewal, outside spend, concurrent ceiling and unknown usage');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function ranking(ok) {
  const { rankU1, scoreU1 } = require('../lib/u1');
  const now = Date.UTC(2026, 11, 18), hour = 3600000;
  const base = { id: 'claude' };
  const weekly = (time = 20 * hour, used = 40) => ({ id: 'codex', windows: { observedAt: now,
    five_hour: { utilization: 10, resets_at: now + hour }, seven_day: { utilization: used, resets_at: now + time } } });
  const api = (time = 72 * hour, amount = 24, spentInPeriod = 14) => ({
    id: 'anthropic:claude-fable-5-2@monthly', api: true, keyId: 'monthly', turnCeiling: 1,
    budget: { source: 'free', amount, spentInPeriod, expires: now + time, budgetSetAt: now - 168 * hour } });
  const score = p => scoreU1(p, now);
  const pick = (...players) => rankU1(players, 'draft', now)[0];
  assert.equal(score(weekly(48 * hour)).kind, 'weekly');
  assert.equal(score(weekly(48 * hour + 1)).kind, 'slack');
  assert.equal(score(weekly(0)).kind, 'none');
  assert.equal(score(api(168 * hour, 24, 0)).atRiskUsd, 24);
  assert.equal(score(api(168 * hour + 1, 24, 0)).atRiskUsd, 0);
  assert.deepEqual(pick(base, weekly()), { id: 'codex', role: 'draft',
    reason: { kind: 'weekly', remainingPct: 60, deadlineAt: now + 20 * hour, decidedByU1: true } });
  for (const change of [w => { w.five_hour.utilization = 96; }, w => { w.observedAt -= 16 * 60000; },
    w => { delete w.seven_day.resets_at; }, w => { w.seven_day.resets_at = 'bad'; }]) {
    const player = weekly();
    change(player.windows);
    assert.equal(pick(base, player).id, base.id);
  }
  const cached = { id: 'codex', windows: { observedAt: now - 15 * 60000, windows: [
    { name: 'primary (300 min)', used: 20, reset: (now + hour) / 1000 },
    { name: 'secondary (10080 min)', used: 90, reset: (now + 48 * hour) / 1000 },
  ] } };
  assert.equal(score(cached).kind, 'weekly');
  assert.equal(score(weekly(hour, 91)).kind, 'slack');
  assert.equal(score(weekly(hour, 95)).kind, 'none');
  assert.equal(score({ ...cached, windows: { observedAt: now, windows: {} } }).kind, 'none');
  assert.deepEqual(rankU1([{ id: 'fixture', billing: 'api_budget' }], 'draft', now), []);
  assert.equal(pick({ id: 'local:qwen', kind: 'local', api: true }).id, 'local:qwen');
  const safe = api(72 * hour, 20);
  assert.equal(score(safe).burn, 6);
  assert.equal(score(safe).atRiskUsd, 0);
  assert.equal(score(api()).atRiskUsd, 4);
  const fresh = api(72 * hour, 20, 0);
  fresh.budget.budgetSetAt = now;
  assert.equal(score(fresh).burn, 0);
  const slack = weekly(60 * hour);
  assert.equal(pick(base, slack).id, 'codex');
  assert.equal(pick(slack, safe).id, safe.id);
  assert.equal(pick(safe, weekly()).id, 'codex');
  assert.equal(pick(weekly(), api(21 * hour, 20, 0)).id, api().id);
  assert.equal(pick(base, { ...weekly(), tier: 1 }).id, base.id);
  assert.equal(pick({ ...base, explicit: true }, weekly()).reason.decidedByU1, false);
  assert.deepEqual(pick(base, api()).reason, { kind: 'free-credit', remainingUsd: 10, atRiskUsd: 4,
    deadlineAt: now + 72 * hour, decidedByU1: true });
  assert.equal(pick(weekly(), api(21 * hour + 1, 20, 0)).id, 'codex');
  assert.equal(pick({ ...weekly(), id: 'first' }, weekly()).reason.decidedByU1, false);
  const shared = rankU1([api(), { ...api(), id: 'anthropic:claude-opus-5-5@monthly' }], 'draft', now);
  assert.deepEqual(shared.map(p => p.reason.remainingUsd), [10, 10]);
  for (const role of ['opening', 'draft', 'reviewer', 'closer', 'replacement', 'fallback']) {
    const result = rankU1([base, weekly(), { id: 'local:qwen' }], role, now);
    assert.equal(result[0].id, 'codex');
    assert.equal(result[0].role, role);
    assert.equal(result.length, ['opening', 'draft'].includes(role) ? 3 : 2);
  }
  for (const p of [{ ...api(), budget: undefined }, { ...api(), budget: { ...api().budget, source: undefined } },
    { ...api(), budget: { ...api().budget, spentInPeriod: null } }, { ...api(), disabled: true, explicit: true },
    { ...api(72 * hour, 14), purchasedBalance: 20 }, { id: 'claude', overage: true }]) {
    assert.deepEqual(rankU1([p], 'draft', now), []);
  }
  for (const field of ['explicit', 'always']) assert.equal(pick({ ...base, overage: true, [field]: true }).id, 'claude');
  const { freeCeiling } = require('../lib/api-player');
  for (const provider of ['gemini-api', 'openai-api', 'anthropic']) {
    const { adapter, models } = require('../lib/' + provider);
    const prepared = adapter.prepare({ model: models[0], messages: [{ role: 'user', content: 'Search' }], options: { web: true } });
    assert.equal(freeCeiling(adapter, prepared, true), adapter.bound(prepared));
  }
  const { assign } = require('../lib/plan');
  for (const id of ['anthropic:claude-fable-5-2', 'gemini:gemini-2.5-flash-lite', 'openai:gpt-6-luna']) {
    const descriptor = { id, api: true, billing: 'free-credit' };
    const review = [{ title: 'Review', type: 'review', size: 'small' }];
    assert.equal(assign(review, [descriptor])[0].player, id);
    assert.equal(assign(review, [descriptor], {}, { code: true })[0].player, null);
    assert.equal(assign(review, [{ ...descriptor, billing: 'paid' }])[0].player, null);
  }
  ok('U1 boundaries, headroom, burn, suitability, shared credit, roles and paid exclusions');
}

module.exports = async ok => { ranking(ok); await test(ok); };
if (require.main === module) {
  try { ranking(console.log); } catch (error) { console.error(error); process.exitCode = 1; }
  test(console.log).catch(error => { console.error(error); process.exitCode = 1; });
}
