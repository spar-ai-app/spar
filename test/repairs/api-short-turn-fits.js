'use strict';
// An API turn was refused unless its full output allowance fit in the budget (for Fable $5.12), although
// real turns cost far less. It now gets the longest answer that what is left pays for.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-short-turn-'));
process.env.HOME = process.env.USERPROFILE = home;
delete process.env.SPAR_TEST_DISABLE_API_KEYCHAIN;
for (const name of ['OPENROUTER_BASE_URL', 'SPAR_CONNECTOR_OPENROUTER_API_KEY']) delete process.env[name];
process.env.OPENROUTER_API_KEY = 'fixture-key';
// Keys of this test live in memory: the real Keychain is never asked.
const child = require('node:child_process');
const realSpawn = child.spawnSync, keychain = new Map();
child.spawnSync = (file, args, options) => {
  if (file !== '/usr/bin/security') return realSpawn(file, args, options);
  const added = args[0] === '-i' && /^add-generic-password -s (\S+) -a spar -w (\S+)\n$/.exec(options.input);
  if (added) keychain.set(added[1], added[2]);
  const value = keychain.get(args[args.indexOf('-s') + 1]);
  return added ? { status: 0 } : value === undefined ? { status: 44, stdout: '' } : { status: 0, stdout: value + '\n' };
};

const budget = require('../../lib/anthropic-budget');
const providers = {
  anthropic: require('../../lib/anthropic'), openai: require('../../lib/openai-api'), gemini: require('../../lib/gemini-api'),
};
const { scale } = budget;
const until = new Date(Date.now() + 3 * 3600000).toISOString();
const refusedText = /exceed the remaining budget/;
const nano = usd => Math.round(usd * scale);
const stream = events => new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
const claudeReply = (text = 'Alder.', { stop = 'end_turn', output = 20 } = {}) => stream([
  { type: 'message_start', message: { usage: { input_tokens: 50 } } },
  { type: 'content_block_delta', delta: { type: 'text_delta', text } },
  { type: 'message_delta', delta: { stop_reason: stop }, usage: { output_tokens: output } },
  { type: 'message_stop' },
]);
const replies = {
  anthropic: () => claudeReply(),
  openai: () => stream([
    { type: 'response.output_text.delta', delta: 'Alder.' },
    { type: 'response.completed', response: { status: 'completed', service_tier: 'default', usage: { input_tokens: 50, output_tokens: 20,
      total_tokens: 70, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } },
  ]),
  gemini: () => stream([{ candidates: [{ content: { parts: [{ text: 'Alder.' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 20, totalTokenCount: 70 } }]),
};
const limitOf = {
  anthropic: body => body.max_tokens, openai: body => body.max_output_tokens, gemini: body => body.generationConfig.maxOutputTokens,
};

let ledgers = 0;
// A player with `left` nanodollars in its own budget. `sent` holds each request with what was reserved then.
function setup(provider, model, left, { reply = replies[provider], wait } = {}) {
  const dir = path.join(home, 'ledger-' + ++ledgers);
  const paths = { ...budget.legacyPaths(), dir, windows: process.platform === 'win32', file: path.join(dir, 'budget.json'),
    lock: path.join(dir, 'budget.lock'), log: path.join(dir, 'spend.log') };
  budget.configure(['--amount', '100', '--expires', until], () => {}, paths);
  const read = () => JSON.parse(fs.readFileSync(paths.file, 'utf8'));
  // Something was spent before, so what is left is a difference.
  const spent = 1234567;
  fs.writeFileSync(paths.file, JSON.stringify({ ...read(), spent_usd: spent / scale, cap_usd: (spent + left) / scale }));
  const sent = [];
  const player = providers[provider].makePlayer(model, { paths, keyReader: () => 'fixture-key', fetch: async (_url, options) => {
    sent.push({ limit: limitOf[provider](JSON.parse(options.body)), total: nano(read().spent_usd) - spent });
    await wait?.();
    return reply(sent.length);
  } });
  return { player, sent, read, spent: () => nano(read().spent_usd) - spent };
}

const prompt = 'Which tree is this?';
const claudeInput = text => Buffer.byteLength(require('../../lib/openrouter').SYSTEM + text) + 16 + 64;
const reserve = (provider, model, tokens, { web = false, text = prompt } = {}) =>
  providers[provider].reservationFor(model, claudeInput(text), web, tokens);
const notice = tokens => new RegExp(`limited to ${tokens.toLocaleString('en-US')} tokens by what is left of the .* budget`);

async function everyPlayer() {
  const cases = [
    ['anthropic', 'claude-fable-5-2', 128000, 40000], ['anthropic', 'claude-fable-5-2', 128000, 40000, { web: true }],
    ['anthropic', 'claude-opus-5-5', 128000, 20000], ['anthropic', 'claude-sonnet-5-5', 128000, 10000, { web: true }],
    ['anthropic', 'claude-haiku-5-5', 128000, 500], ['anthropic', 'claude-haiku-5-5', 128000, 2500, { web: true }],
    // A prompt over 100,000 estimated tokens is in Haiku's higher price tier.
    ['anthropic', 'claude-haiku-5-5', 128000, 2500, { text: 'x'.repeat(100000) }],
    ['openai', 'gpt-6-luna', 128000, 750], ['gemini', 'gemini-2.5-flash-lite', 65536, 400],
  ];
  for (const [provider, model, full, rate, options = {}] of cases) {
    const name = model + JSON.stringify(options).slice(0, 30);
    const text = options.text ?? prompt;
    const cost = tokens => reserve(provider, model, tokens, options);
    assert.equal(cost(full) - cost(full - 1), rate, name);
    for (const [left, tokens] of [
      [cost(full) + 1, full], [cost(full), full], // Exact fit: nothing changes.
      [cost(full) - 1, full - 1], [cost(full) - rate, full - 1], [cost(full) - rate - 1, full - 2],
      [cost(50000) + rate - 1, 50000], [cost(4000), 4000], [cost(4000) - 1, null],
    ]) {
      const { player, sent, read, spent } = setup(provider, model, left);
      const turn = player.play({ prompt: text, web: options.web });
      if (tokens === null) {
        await assert.rejects(turn, error => error.budgetUnavailable === true && refusedText.test(error.message), name);
        assert.deepEqual([sent, spent(), read().calls], [[], 0, 0], name);
        continue;
      }
      const result = await turn;
      // What was reserved while the request was out is exactly the price of what it asked for.
      assert.deepEqual(sent, [{ limit: tokens, total: cost(tokens) }], name);
      assert.ok(cost(tokens) <= left, name);
      assert.equal(result.text, 'Alder.');
      assert.deepEqual((result.warnings ?? []).map(line => notice(tokens).test(line)), tokens === full ? [] : [true], name);
      assert.equal(spent(), nano(result.cost), name);
    }
  }
}

async function twoAtOnce() {
  const model = 'claude-fable-5-2';
  // Enough for one full turn and a short one: together they reserve no more than what is left.
  const left = reserve('anthropic', model, 128000) + reserve('anthropic', model, 9000);
  let arrived = 0, open;
  const both = new Promise(resolve => { open = resolve; });
  const pair = setup('anthropic', model, left, { wait: () => { if (++arrived === 2) open(); return both; } });
  await Promise.all([pair.player.play({ prompt }), pair.player.play({ prompt })]);
  assert.deepEqual(pair.sent.map(item => item.limit).sort((a, b) => a - b), [9000, 128000]);
  assert.equal(Math.max(...pair.sent.map(item => item.total)), left);
  // What is left pays for one shortened turn only: the other is refused before it is sent.
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const single = setup('anthropic', model, reserve('anthropic', model, 100000), { wait: () => held });
  const turns = [single.player.play({ prompt }), single.player.play({ prompt })].map(turn => turn.then(() => 'played', error => {
    release();
    return refusedText.test(error.message) ? 'refused' : error.message;
  }));
  assert.deepEqual((await Promise.all(turns)).sort(), ['played', 'refused']);
  assert.deepEqual(single.sent.map(item => item.limit), [100000]);
}

async function longAnswer() {
  const model = 'claude-fable-5-2';
  // The shortened request uses its whole allowance. No other request fits, and the text is kept.
  const { player, sent } = setup('anthropic', model, reserve('anthropic', model, 6000),
    { reply: () => claudeReply('Alder.', { stop: 'max_tokens', output: 6000 }) });
  const result = await player.play({ prompt });
  assert.deepEqual([sent.length, result.text, result.incomplete], [1, 'Alder.', true]);
  assert.match(result.warnings.join('\n'), notice(6000));
  assert.match(result.warnings.join('\n'), /could not finish its reply/);
  // A continuation gets what the first request did not use, and says so for its own part.
  const next = setup('anthropic', model, reserve('anthropic', model, 20000), { reply: count => count === 1
    ? claudeReply('Alder', { stop: 'max_tokens', output: 10000 }) : claudeReply(' grows.') });
  const joined = await next.player.play({ prompt });
  assert.equal(joined.text, 'Alder grows.');
  assert.match(joined.warnings[0], /^This answer was limited to 20,000 tokens/);
  assert.match(joined.warnings[1], /^The rest of this answer was limited to [\d,]+ tokens/);
  assert.ok(next.sent[1].limit >= 4000 && next.sent[1].limit < 20000);
  // Only thinking and no text: the error says why the answer was short.
  const silent = setup('anthropic', model, reserve('anthropic', model, 5000),
    { reply: () => claudeReply('', { stop: 'max_tokens', output: 5000 }) });
  await assert.rejects(silent.player.play({ prompt }), notice(5000));
}

async function deafCaller() {
  // A notice that the caller cannot take neither stops the turn nor keeps its reservation.
  const paths = { ...budget.legacyPaths(), dir: path.join(home, 'deaf'), windows: process.platform === 'win32' };
  Object.assign(paths, { file: path.join(paths.dir, 'b.json'), lock: path.join(paths.dir, 'b.lock'), log: path.join(paths.dir, 's.log') });
  budget.configure(['--amount', '5.04', '--expires', until], () => {}, paths);
  let sends = 0;
  const runner = require('../../lib/api-player').createRunner(providers.anthropic.adapter, { paths, keyReader: () => 'fixture-key',
    fetch: async () => { sends++; return claudeReply(); } });
  const reply = await runner.run({ model: 'claude-fable-5-2', messages: [{ role: 'user', content: prompt }], options: { effort: 'medium' },
    onWarning: () => { throw new Error('deaf'); } });
  assert.deepEqual([sends, reply.text], [1, 'Alder.']);
  assert.equal(nano(JSON.parse(fs.readFileSync(paths.file, 'utf8')).spent_usd), 50 * 8000 + 20 * 40000);
}

async function plainAdapter() {
  // An adapter without `output` and `limit` is refused exactly as before.
  const { output, limit, ...adapter } = providers.anthropic.adapter;
  assert.ok(output && limit);
  const paths = { ...budget.legacyPaths(), dir: path.join(home, 'plain'), windows: process.platform === 'win32' };
  Object.assign(paths, { file: path.join(paths.dir, 'b.json'), lock: path.join(paths.dir, 'b.lock'), log: path.join(paths.dir, 's.log') });
  budget.configure(['--amount', '5.04', '--expires', until], () => {}, paths);
  const runner = require('../../lib/api-player').createRunner(adapter, { paths, keyReader: () => 'fixture-key',
    fetch: async () => assert.fail('must not be sent') });
  await assert.rejects(runner.run({ model: 'claude-fable-5-2', messages: [{ role: 'user', content: prompt }],
    options: { effort: 'medium' } }), refusedText);
}

function plans() {
  // Lists, plans and connector checks use the same floor.
  require('../fakes/windows-dpapi');
  const keys = require('../../lib/api-keys');
  const run = require('../../lib/hub/run-players');
  const fable = 'anthropic:claude-fable-5-2@grove';
  keys.add('anthropic', 'grove', 'fixture-credential-grove');
  const set = left => budget.configure(['--amount', left, '--expires', until], () => {}, keys.budgetPaths('anthropic', 'grove'));
  set('5.04');
  assert.equal(run.budgetStatus(fable).ok, true);
  assert.equal(run.budgetStatus(fable, true).ok, true);
  assert.equal(run.budgetListing(fable, null).available, true);
  assert.equal(run.budgetPlayer(fable).agent.precheck(true).ok, true);
  assert.equal(run.turnCost(fable), '5.04'); // Never more than what is left.
  set('0.16');
  assert.equal(run.budgetStatus(fable).ok, true);
  assert.match(run.budgetStatus(fable, true).reason, /\$0\.16 left, less than the \$1\.39 one turn/);
  set('0.159999999');
  assert.match(run.budgetStatus(fable).reason, /less than the \$0\.16 one turn/);
  set('20');
  assert.equal(run.turnCost(fable), '5.12');
  assert.equal(run.turnCost(fable, true), '6.35');
}

async function openrouter() {
  const { makePlayer, preflight } = require('../../lib/openrouter');
  const model = 'fixture/spruce';
  let left, request = '0.001', search = '0.005', sent = [];
  global.fetch = async (url, options) => {
    if (url.endsWith('/models')) {
      return new Response(JSON.stringify({ data: [{ id: model, context_length: 64000, top_provider: { max_completion_tokens: 32000 },
        pricing: { prompt: '0.000002', completion: '0.00001', request, web_search: search } }] }));
    }
    if (url.endsWith('/key')) return new Response(JSON.stringify({ data: { limit: 5, limit_remaining: left } }));
    sent.push(JSON.parse(options.body));
    return new Response('data: {"choices":[{"delta":{"content":"Alder."},"finish_reason":"stop"}],"usage":{"cost":0.01}}\n');
  };
  for (const web of [false, true]) {
    sent = [];
    left = 5;
    const plain = await makePlayer(model).play({ prompt, web });
    assert.equal(sent[0].max_tokens, 32000);
    assert.equal(plain.warnings, undefined);
    // Input, the request fee and three searches stay counted in full, to the last token.
    // Whole microdollars: input 2, output 10, request 1,000 and each search 5,000.
    const input = web ? 64000 : Buffer.byteLength(JSON.stringify(sent[0].messages));
    const fixed = input * 2 + 1000 + (web ? 15000 : 0);
    if (web) assert.equal(fixed, 144000);
    for (const [micro, tokens] of [[320000, 32000], [319999, 31999], [100000, 10000], [40009, 4000], [40000, 4000], [39999, null]]) {
      sent = [];
      left = (fixed + micro) / 1e6;
      const turn = makePlayer(model).play({ prompt, web });
      if (tokens === null) {
        await assert.rejects(turn, error => error.usageLimit && /even with a short answer/.test(error.message));
        assert.equal(sent.length, 0);
        continue;
      }
      const short = await turn;
      assert.equal(sent[0].max_tokens, tokens);
      assert.deepEqual(short.warnings, tokens === 32000 ? undefined
        : [`This answer was limited to ${tokens.toLocaleString('en-US')} tokens by what is left of your OpenRouter key limit.`]);
    }
  }
  // One digit far behind the point still counts: a turn that costs a hair more than what is left is refused.
  process.env.OPENROUTER_BASE_URL = 'https://router.example/v1'; // Prices are read once for each address.
  request = '0.101000000000000001';
  left = 0.284;
  await assert.rejects(makePlayer(model).play({ prompt, web: true }), /even with a short answer/);
  left = 0.28401;
  assert.equal((await makePlayer(model).play({ prompt, web: true })).text, 'Alder.');
  assert.equal(sent.at(-1).max_tokens, 4000);
  // A price far below the smallest unit is rounded up, never to nothing. One spar cannot read is refused.
  for (const [address, price, message] of [['second', '1e-100', /even with a short answer/], ['third', '0x10', /cannot read/],
    ['fifth', '0'.repeat(400) + '1', /cannot read/]]) {
    process.env.OPENROUTER_BASE_URL = `https://${address}.example/v1`;
    request = price;
    left = 0.183; // 128,000 + 15,000 + 40,000 microdollars. The request price is one unit more.
    await assert.rejects(makePlayer(model).play({ prompt, web: true }), message);
  }
  request = '1e-100';
  process.env.OPENROUTER_BASE_URL = 'https://second.example/v1';
  left = 0.18301;
  assert.equal((await makePlayer(model).play({ prompt, web: true })).text, 'Alder.');
  // A search price that cannot be read matters only to a turn that can search.
  search = '0x10';
  process.env.OPENROUTER_BASE_URL = 'https://fourth.example/v1';
  assert.equal((await makePlayer(model).play({ prompt, web: false })).text, 'Alder.');
  await assert.rejects(makePlayer(model).play({ prompt, web: true }), /cannot read/);
  delete process.env.OPENROUTER_BASE_URL;
  // The check before a terminal match accepts what the turn itself accepts.
  left = 0.1;
  const estimate = await preflight(model);
  assert.ok(estimate.maximum <= left && estimate.maxOutput < 32000 && estimate.maxOutput >= 4000);
}

(async () => {
  try {
    await everyPlayer();
    await twoAtOnce();
    await longAnswer();
    await deafCaller();
    await plainAdapter();
    plans();
    await openrouter();
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
