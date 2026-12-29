'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const dns = require('node:dns').promises;
const { spawn } = require('node:child_process');
const { once, getEventListeners } = require('node:events');
const local = require('../lib/local-player');
const keys = require('../lib/api-keys');
const runs = require('../lib/hub/run-players');
const fixture = require('./fakes/local-openai-server');
const secret = 'fixture-blue-lake-only';
const id = 'local:qwen';
const { version } = require('../package.json');
const sentBy = client => `spar/${version} (${client})`;

// The thinking level: what reaches the server and history, and what a server that refuses it gets.
async function effortTests({ agent, run, options, state }) {
  const sent = () => state.chats.at(-1);
  const field = 'reasoning_effort';
  let provenance = {};
  await agent.play({ prompt: 'Level', effort: 'high', provenance });
  assert.equal(sent().reasoning_effort, 'high');
  assert.equal(provenance.reasoning_effort, 'high');
  for (const extra of [{}, { effort: 'low', connector: true }]) {
    provenance = {};
    await agent.play({ prompt: 'Level', ...extra, provenance });
    assert(!(field in sent()) && !(field in provenance));
  }
  for (const status of [400, 422, 500]) {
    options.refuseEffort = status;
    const player = local.makePlayer('qwen'), warnings = [], onWarning = warning => warnings.push(warning);
    let count = state.chats.length;
    provenance = {};
    const reply = await player.play({ prompt: 'Level', effort: 'medium', provenance, onWarning });
    assert.equal(reply.text, 'Blue Lake Supply');
    assert.deepEqual(state.chats.slice(count).map(chat => chat.reasoning_effort), ['medium', undefined]);
    assert.deepEqual(warnings, ["Qwen's server refused effort medium. It answers at the server's own level."]);
    assert.equal(provenance.reasoning_effort, null);
    count = state.chats.length;
    provenance = {};
    await player.play({ prompt: 'Again', effort: 'high', provenance, onWarning });
    assert.equal(state.chats.length, count + 1);
    assert(!(field in sent()));
    assert.equal(provenance.reasoning_effort, null);
    assert.equal(warnings.length, 1);
    delete options.refuseEffort;
  }
  // The request sent again without the level gets only what is left of the first limits.
  const { prefill } = options;
  Object.assign(options, { refuseEffort: 400, refuseDelay: 350, prefill: 350 });
  for (const [localLimits, code] of [[{ total: 600 }, 'deadline'], [{ total: 5000, prefill: 600 }, 'local_prefill_timeout']]) {
    const seen = state.chats.length;
    await assert.rejects(local.makePlayer('qwen').play({ prompt: 'Level', effort: 'medium', localLimits }), { code });
    assert.equal(state.chats.length, seen + 2);
    await state.closed;
  }
  delete options.refuseEffort;
  delete options.refuseDelay;
  options.prefill = prefill;
  options.refuseAll = 400;
  let count = state.chats.length;
  await assert.rejects(local.makePlayer('qwen').play({ prompt: 'Level', effort: 'medium' }), /HTTP 400/);
  assert.equal(state.chats.length, count + 2);
  delete options.refuseAll;
  const right = options.secret;
  options.secret = 'different';
  count = state.requests;
  await assert.rejects(local.makePlayer('qwen').play({ prompt: 'Level', effort: 'medium' }), /rejected/);
  assert.equal(state.requests, count + 1);
  options.secret = right;
  // --no-history: the replay checks later count this home's matches.
  await run(['--no-history', '--left', id, '--turns', '1', '--left-effort', 'high', 'Answer']);
  assert.equal(sent().reasoning_effort, 'high');
  const posts = state.posts;
  const refused = await run(['--left', id, '--turns', '1', '--left-effort', 'banana', '--no-history', 'Answer'], '', false);
  assert.match(refused.err, /takes effort low, medium, high, xhigh or max, not "banana"/);
  // --solo keeps 2 for a wrong command, and an empty level is as wrong as an unknown one.
  for (const level of ['banana', '']) {
    const solo = await run(['--solo', id, '--left-effort', level, '--no-history', 'Answer'], '', false);
    assert.equal(solo.status, 2, solo.err);
    assert(solo.err.includes(`takes effort low, medium, high, xhigh or max, not "${level}".`), solo.err);
  }
  assert.equal(state.posts, posts);
}

// The limits of a request sent again without its effort level. A stand-in transport, so each answer and its
// time are exact.
async function resendLimits(ok) {
  const http = require('node:http');
  const { setTimeout: later } = require('node:timers');
  const { request } = http, { resolve, read } = keys, { setTimeout: timer } = global;
  const key = { id: 'gap', alias: 'gap', url: 'http://127.0.0.1:1', model: 'm', displayName: 'Gap', maxMinutes: 15,
    contextTokens: 1000, auto: false, inputs: { text: true, images: false } };
  let script, posts, gap, negative;
  const reply = status => ({ statusCode: status, headers: {}, setEncoding() {}, destroy() {}, async *[Symbol.asyncIterator]() {
    yield 'data: {"choices":[{"delta":{"content":"Blue"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
  } });
  http.request = (url, options, answer) => ({
    setHeader() {},
    on(_, fail) { options.signal.addEventListener('abort', () => fail(new Error('aborted')), { once: true }); },
    end() {
      posts++;
      const [status, after] = script.shift();
      later(() => answer(reply(status)), after);
    },
  });
  keys.resolve = () => key;
  // The queue for the model's one slot lives there.
  fs.mkdirSync(path.join(os.homedir(), '.spar', 'api-keys'), { recursive: true, mode: 0o700 });
  // Holds up the second request before it is sent.
  keys.read = () => {
    if (posts === 1 && gap) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, gap);
    return secret;
  };
  global.setTimeout = (callback, ms, ...args) => { if (ms < 0) negative.push(ms); return timer(callback, ms, ...args); };
  const play = (answers, wait, localLimits, signal) => {
    script = answers; posts = 0; gap = wait; negative = [];
    return local.makePlayer('gap').play({ prompt: 'Level', effort: 'medium', localLimits, signal });
  };
  try {
    // Busy after the refusal: the request after the wait has its full limits again.
    assert.equal((await play([[400, 1000], [503, 0], [200, 1000]], 0, { total: 1800, backoff: 10 })).text, 'Blue');
    assert.equal(posts, 3);
    // Time between the two requests counts too. Past a limit, nothing is sent and no listener is left behind.
    for (const [after, localLimits, code] of [[500, { total: 700 }, 'deadline'], [0, { total: 5000, prefill: 300 }, 'local_prefill_timeout']]) {
      const stop = new AbortController();
      await assert.rejects(play([[400, after], [200, 0]], 400, localLimits, stop.signal), { code });
      assert.equal(posts, 1);
      assert.deepEqual(negative, []);
      assert.equal(getEventListeners(stop.signal, 'abort').length, 0);
    }
  } finally {
    http.request = request;
    Object.assign(keys, { resolve, read });
    global.setTimeout = timer;
  }
  ok('a request sent again without its effort level counts the time since the first, and has full limits after a busy server');
}

async function policy(ok) {
  assert.equal(keys.getProvider('local').billing, 'local');
  assert.deepEqual(keys.budgetProviderIds, ['anthropic', 'gemini', 'openai']);
  assert(!runs.budgetIds().includes(id) && !runs.isBudgetPlayer(id));
  // Naming works in any case; automatic paths still refuse (see the connector tests below).
  assert.equal(runs.realPlayer(' Local:QWEN '), id);
  // Your own local player keeps its name, also where a built-in player got the same one later.
  const { inventory } = keys;
  try {
    keys.inventory = () => ['grok', 'qwen', 'xai'].map(alias => ({ alias }));
    for (const alias of ['grok', 'xai']) {
      assert.equal(runs.realPlayer(alias.toUpperCase()), 'local:' + alias);
      assert.throws(() => require('../lib/hub/run-owner').runOwner(['always-player', alias]), new RegExp('local:' + alias));
    }
    assert.deepEqual(runs.cloudAliases('grok'), []);
    keys.inventory = () => [];
    assert.deepEqual(['grok', 'xai'].map(runs.realPlayer), ['grok', 'grok']);
    assert.deepEqual(runs.cloudAliases('grok'), ['xai']);
    // A list that cannot be read: the name may be yours, so it never becomes Grok via Cursor.
    keys.inventory = () => { throw new Error('made-up damage'); };
    for (const alias of ['grok', 'xai']) {
      const unknown = { expose: true, message: new RegExp('cannot tell whether ' + alias + ' is one of them\\. Nothing was sent') };
      assert.throws(() => runs.realPlayer(alias.toUpperCase()), unknown);
      assert.throws(() => require('../lib/hub/run-owner').runOwner(['always-player', alias]), unknown);
    }
    assert.deepEqual([runs.cloudAliases('grok'), runs.realPlayer('chatgpt'), runs.realPlayer('qwen'), runs.localIds()], [[], 'codex', 'qwen', []]);
  } finally { keys.inventory = inventory; }
  // New ones cannot take it. One that has it already still loads and can be renamed away.
  for (const alias of ['grok', 'xai']) {
    assert.throws(() => local.newAlias(alias), /not a built-in player name/);
    const saved = { alias, url: 'http://127.0.0.1:1', model: 'm', displayName: 'Mine', contextTokens: 1000, auto: false, inputs: { text: true, images: false }, maxSlots: 1 };
    local.validate(saved);
  }
  assert(!require('../lib/players').playerIds().includes(id));
  const plan = require('../lib/plan');
  const { fastPlan } = require('../lib/hub/run-engine');
  const agents = [{ id, kind: 'local', max_minutes: 15 }, { id: 'claude', kind: 'claude' }];
  const preview = fastPlan({ agents, names: agents.map(agent => agent.id), providerOf: name => name.split(':')[0],
    systemPrompt: () => '', firstPrompt: (_, text) => text });
  assert.equal(preview.rounds[1].closer, 'claude');
  assert(!plan.assign(plan.fallbackPieces('Write a note', false), [id])[0].player);
  for (const type of ['review', 'image.review']) {
    assert.equal(plan.strength(id, type), 0);
    assert.equal(plan.whyNot(id, type), 'local players do not review');
  }
  const writers = [{ id, optIn: true }, 'claude'];
  const pieces = [{ id: 'draft', type: 'writing', proposed: id }, { type: 'review', depends: ['draft'], proposed: id }];
  assert.deepEqual(plan.assign(pieces, writers).map(piece => piece.player), [id, 'claude']);
  assert(!plan.assign(pieces, writers, { claude: { blocked: true } })[1].player);
  assert(!plan.eligible(id, 'code') && !plan.eligible(id, 'image'));
  for (const host of ['localhost', '127.20.1.5', '[::1]', '[::ffff:127.0.0.1]']) {
    for (const scheme of ['http', 'https']) assert.equal(local.endpoint(scheme + '://' + host).zone, 'loopback');
  }
  assert.equal(local.endpoint('https://pc.lake.ts.net:8443/v1').zone, 'tailnet');
  // Raw tailnet and carrier-grade NAT addresses are refused on every scheme, as is plain http to a tailnet name.
  for (const host of ['100.64.0.0', '100.127.255.255', '[fd7a:115c:a1e0::5]', '[::ffff:100.65.1.1]']) {
    for (const scheme of ['http', 'https']) assert.throws(() => local.endpoint(scheme + '://' + host), /tailnet name/);
  }
  assert.throws(() => local.endpoint('http://pc.lake.ts.net:8443'), /Plain http is allowed only on this machine/);
  assert.throws(() => local.endpoint('http://pc.lake.ts.net'), /tailnet/);
  for (const host of ['0.0.0.0', '[::]', '10.0.0.5', '172.16.2.1', '192.168.1.50', '100.63.255.255',
    '100.128.0.0', '[::ffff:8.8.8.8]', '[fd7a:115c:a1e1::1]', 'example.com', 'api.openai.com:443/v1',
    'user:pass@127.0.0.1', '127.0.0.1?', '127.0.0.1#', '127.0.0.1?x=1', 'pc.ts.net.example.com']) {
    for (const scheme of ['http', 'https']) assert.throws(() => local.endpoint(scheme + '://' + host), /tailnet/);
  }
  assert.throws(() => local.endpoint('file:///etc'), /tailnet/);
  const lookup = dns.lookup;
  try {
    let ips = ['100.64.1.2'];
    dns.lookup = async (_, opts) => {
      assert.equal(opts.all, true);
      return ips.map(address => ({ address, family: 4 }));
    };
    const url = 'https://pc.lake.ts.net:8443';
    const pinned = await local.address(url);
    ips.push('8.8.8.8');
    await assert.rejects(local.address(url), /tailnet/);
    pinned.lookup('', {}, (err, address) => assert.equal(address, '100.64.1.2'));
    ips.pop();
    await assert.rejects(local.address('http://pc.lake.ts.net:8443'), /Plain http/);
    await assert.rejects(local.address('https://100.64.1.2:8443'), /tailnet name/);
    await assert.rejects(local.address('http://localhost'), /tailnet/);
    ips = ['127.0.0.1'];
    assert.equal((await local.address('https://localhost')).zone, 'loopback');
  } finally { dns.lookup = lookup; }
  ok('local address ranges, DNS pinning, connector and automatic selection refusals');
  // A local player fills a gap only: fewer than two healthy subscription players. A provider that was
  // never signed in is not a gap while two others are healthy, because only healthy players are counted.
  const rules = require('../lib/roster');
  assert.deepEqual([0, 1, 2, 3].map(rules.hasGap), [true, true, false, false]);
  ok('a local player fills a gap of fewer than two healthy subscription players');
  // A private request is local or private reasoning too. A free request is a separate trigger: it is not private.
  for (const text of ['Think it over with local reasoning', 'Use private reasoning for this', 'Answer privately']) {
    assert(rules.privateRequest(text) && !rules.freeRequest(text), text);
  }
  for (const text of ['Use a free model for this', 'Pick a free player', 'Do it at no cost', 'Do it with no cost',
    'Answer without paying', 'Use Qwen for free', 'Use the local model for free']) {
    assert(rules.freeRequest(text), text);
  }
  for (const text of ['A free speech essay', 'Sugar-free recipes', 'Free of charge shipping policy', 'The no costs clause', 'Pay for it']) {
    assert(!rules.freeRequest(text) && !rules.privateRequest(text), text);
  }
  assert(!rules.privateRequest('Use a free model for this'));
  // The privacy notice names cloud players by display name, never an address, and says plainly when the
  // local player was left out.
  const seated = { seated: { alias: 'qwen', name: 'Qwen' } };
  assert.equal(rules.privacyNotice('Write it privately', ['claude'], seated),
    'This private request will also be sent to Claude (cloud). Name only qwen to keep it on your PC.');
  assert.equal(rules.privacyNotice('Write it privately', ['claude@work', 'codex', 'claude'], seated),
    'This private request will also be sent to Claude and Codex (cloud). Name only qwen to keep it on your PC.');
  assert.equal(rules.privacyNotice('Write it privately', ['claude', 'codex', 'gemini'], seated),
    'This private request will also be sent to Claude, Codex and Gemini (cloud). Name only qwen to keep it on your PC.');
  const skipped = { skipped: { alias: 'qwen', name: 'Qwen', reason: 'PC is off or asleep (unreachable)' } };
  assert.equal(rules.privacyNotice('Write it offline', ['claude', 'codex'], skipped),
    'Qwen is not available (PC is off or asleep (unreachable)), so this private request will be sent to Claude and Codex (cloud). ' +
    'Name only qwen to keep it on your PC.');
  assert.equal(rules.privacyNotice('Write a note', ['claude'], seated), null);
  assert.equal(rules.privacyNotice('Write it privately', [], seated), null);
  assert.equal(rules.privacyNotice('Write it privately', ['claude']), null);
  // Of the local players left out, one with auto-pick on is named before one with it off.
  const items = [{ id: 'a', reason: rules.reasons.off }, { id: 'b', reason: rules.reasons.busy }, { id: 'c', reason: null }];
  assert.equal(rules.leftOut(items).id, 'b');
  assert.equal(rules.leftOut(items.slice(0, 1)).id, 'a');
  assert.equal(rules.leftOut(items.slice(2)), undefined);
  ok('private requests name the cloud players that see them, and a free request is its own trigger');
}

// The terminal roster, through spar plan: a local player with auto-pick on is picked on its own only for
// a private request or to fill a gap, and the plan says plainly why it was left out.
async function terminalRoster(run, ok, home, sqlite) {
  // Both local keys are eligible, but no cloud CLI is installed.
  keys.edit('auto', 'local', 'qwen', 'on');
  try {
    const empty = { PATH: home, SPAR_MANAGED_PATHS: '' };
    for (const task of ['Write a note', 'Write a note offline', 'Write a note privately', 'Write a note without paying']) {
      const refused = await run(['--auto', '--turns', '2', task], '', false, empty);
      assert.match(refused.err, /no other player is available/);
      assert.doesNotMatch(refused.err, /skipped:/);
      assert.doesNotMatch(refused.err, /Local-only run| · turn 1/);
      const fallback = JSON.parse((await run(['plan', '--json', task], '', false, empty)).out);
      assert.equal(fallback.ok, false);
      assert.match(fallback.fallback, /no signed-in chat player/);
      assert(!fallback.local_only);
      assert(!fallback.players.some(name => name.startsWith('local:')), JSON.stringify(fallback));
      assert(fallback.pieces.every(piece => !piece.player));
    }
  } finally {
    keys.edit('auto', 'local', 'qwen', 'off');
  }
  const reply = '<answer>' + JSON.stringify([{ title: 'Write a note', type: 'writing', size: 'small' }]) + '</answer>';
  const plan = async (task, env) => {
    const result = await run(['plan', '--json', task], '', true, { FAKE_REPLY: reply, FAKE_PASS_AT: '99', FAKE_FAIL: '',
      SPAR_MANAGED_PATHS: '', ...env });
    const json = JSON.parse(result.out);
    assert(json.players.includes(json.planner) && !json.planner.startsWith('local:'), result.out);
    assert(!json.local_only && !json.disclosures?.some(item => item.local_only), result.out);
    return { ...result, json };
  };
  const draft = await run(['plan', '--json', '--players', 'local:qwen,claude', 'Draft and check a note'], '', true, {
    FAKE_REPLY: '<answer>' + JSON.stringify([
      { title: 'Draft', type: 'writing', size: 'small', player: id },
      { title: 'Check', type: 'review', size: 'small', player: id, depends: [0] },
    ]) + '</answer>', FAKE_PASS_AT: '99', FAKE_FAIL: '', SPAR_MANAGED_PATHS: '',
  });
  assert.deepEqual(JSON.parse(draft.out).pieces.map(piece => piece.player), [id, 'claude']);
  assert.match(draft.err, /local players do not review/);
  const never = 'skipped: Pond, subscription players are available';
  const healthy = await plan('Write a note');
  assert(healthy.json.notices.includes(never), JSON.stringify(healthy.json.notices));
  assert(healthy.json.notices.some(line => /^skipped: .+, auto-pick is off$/.test(line)), JSON.stringify(healthy.json.notices));
  assert(!healthy.json.players.some(player => player.startsWith('local:')));
  // Gemini is not signed in, but Claude and Codex are healthy, so there is no gap and no local player.
  const unsigned = await plan('Write a note', { FAKE_SIGNED_OUT: 'agy' });
  assert.match(unsigned.err, /Skipping gemini: not signed in/);
  assert(unsigned.json.notices.includes(never), JSON.stringify(unsigned.json.notices));
  assert(!unsigned.json.players.some(player => player.startsWith('local:')));
  assert(unsigned.json.pieces.every(piece => !piece.player.startsWith('local:')));
  // A private request puts the local player first.
  const priv = await plan('Write a note privately');
  assert.equal(priv.json.pieces[0].player, 'local:pond');
  assert.match(priv.err, /local:pond via local_openai \| local \| \$0/);
  assert(priv.json.notices.includes('This private request will also be sent to Claude (cloud). Name only pond to keep it on your PC.'), priv.err);
  assert((await plan('Write a note offline')).json.players.includes('local:pond'));
  await plan('Write a note privately', { FAKE_SIGNED_OUT: 'codex' });
  const noCost = await plan('Write a note without paying');
  assert(noCost.json.players.includes('local:pond'));
  assert(!noCost.json.notices.some(line => line.includes('private request')));
  ok('spar plan considers a local player for privacy, free requests and gaps and discloses the cloud planner');

  // A terminal match with no player named: the header lines say who will see a private request, and a
  // free request seats the local player. Qwen has auto-pick off here and Pond has it on.
  const match = async (task, env) => {
    const result = await run(['--auto', '--turns', '1', task], '', true,
      { FAKE_FAIL: '', FAKE_SIGNED_OUT: '', SPAR_MANAGED_PATHS: '', ...env });
    let record;
    if (sqlite) {
      const db = require('../lib/hub/store').openHub(path.join(home, 'hub'));
      try { record = JSON.parse(db.prepare('SELECT raw_json FROM matches ORDER BY rowid DESC LIMIT 1').get().raw_json); }
      finally { db.close(); }
    } else {
      const pending = path.join(home, '.spar/history-pending');
      record = fs.readdirSync(pending).filter(name => name.endsWith('.jsonl'))
        .map(name => JSON.parse(fs.readFileSync(path.join(pending, name), 'utf8')))
        .find(entry => entry.task === task && entry.kind !== 'plan' && entry.turns.length);
    }
    assert.equal(record.task, task);
    assert(record.players.some(player => ['claude', 'codex'].includes(player.id)));
    assert(!record.local_only);
    if (result.err.includes('Picked Pond')) {
      assert(record.players.some(player => player.id === 'local:pond'));
    }
    return result;
  };
  {
    require('./weekly').seed(home, 80, 'claude@alias');
    const capped = await match('Write a short note');
    assert.match(capped.err, /Claude is at 80%/);
    assert.match(capped.err, /Picked Pond/);
    const refused = await run(['plan', '--players', 'claude', '--planner', 'claude', 'Write'], '', false,
      { FAKE_FAIL: '', FAKE_SIGNED_OUT: '', SPAR_MANAGED_PATHS: '' });
    assert.match(refused.err, /Claude is at 80%.*local:pond/);
    fs.unlinkSync(path.join(home, '.spar', 'usage.json'));
  }
  assert.match((await match('Write a note offline', { FAKE_SIGNED_OUT: 'codex' })).err, /Picked Pond/);
  const implicit = await run(['--code', '--auto', '--swap', '--left', 'local:pond', '--write-scope', 'app.js', '--turns', '2', 'Edit'], '', false);
  assert.match(implicit.err, /can only draft code/);
  const seated = await match('Write a note privately');
  assert(seated.err.includes('Picked Pond (local, $0): a private, local or offline request.'), seated.err);
  assert(seated.err.includes('This private request will also be sent to Claude (cloud). Name only pond to keep it on your PC.'), seated.err);
  const named = await run(['--auto', '--left', 'claude', '--right', 'local:pond', '--turns', '1', 'Use private reasoning']);
  assert(named.err.includes('This private request will also be sent to Claude (cloud). Name only pond to keep it on your PC.'), named.err);
  // Pond cannot take an image, so the private request goes to the cloud players only, and says so.
  const left = await match('Generate an image of a blue lake privately');
  assert(left.err.includes('skipped: Pond, does not accept image input'), left.err);
  assert(left.err.includes('Pond is not available (does not accept image input), so this private request will be sent to ' +
    'Claude and Codex (cloud). Name only pond to keep it on your PC.'), left.err);
  assert(!left.err.includes('Picked Pond'), left.err);
  // A request for a free player seats Pond beside the first healthy player. It is not a private request.
  const gap = await run(['--auto', '--turns', '3', '--no-history', 'Write a note'], '', true,
    { FAKE_FAIL: '', FAKE_SIGNED_OUT: 'codex', FAKE_PASS_AT: '99', SPAR_MANAGED_PATHS: '' });
  assert.match(gap.err, /Pond only drafts and never reviews; review turns go to Claude/);
  assert.match(gap.err, /Pond · turn 1[\s\S]*Claude · turn 2[\s\S]*Claude · turn 3/);
  const free = await match('Write a note with a free model');
  assert(free.err.includes('Picked Pond (local, $0): the request asks for a free player.'), free.err);
  assert(!/private request/.test(free.err), free.err);
  const failed = await run(['--auto', '--left', id, '--right', 'claude', '--turns', '4', '--no-history', 'Check a note'],
    '', false, { FAKE_FAIL: 'claude', FAKE_SIGNED_OUT: '', SPAR_MANAGED_PATHS: '' });
  assert.match(failed.err, /Qwen · turn 1/);
  assert.match(failed.err, /usage limit/i);
  assert.doesNotMatch(failed.err, /Qwen · turn [2-4]/);
  // A word like "free" alone asks for nothing.
  const plain = await match('Write a note for a free speech blog');
  assert(plain.err.includes('skipped: Pond, subscription players are available'), plain.err);
  assert(!plain.err.includes('Picked Pond') && !/private request/.test(plain.err), plain.err);
  ok('a terminal match says who will see a private request, and a free request seats the local player');
}

function cli(home, args, input = '', success = true, extra = {}) {
  const { onChild, ...envExtra } = extra;
  const env = { ...process.env, HOME: home, USERPROFILE: home, SPAR_HUB_DIR: path.join(home, 'hub'),
    FAKE_STATE: home, NO_COLOR: '1', SPAR_TEST_DISABLE_API_KEYCHAIN: '1',
    PATH: path.resolve(__dirname, 'fakes/bin') + path.delimiter + process.env.PATH, ...envExtra };
  const argv = ['-r', require.resolve('./fakes/local-cli'), require.resolve('../bin/spar'), ...args];
  assert(!JSON.stringify(argv).includes(secret));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, argv, { env, cwd: extra.CWD || home, timeout: 60000 });
    extra.onChild?.(child);
    let out = '', err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('error', reject);
    child.on('close', status => {
      try {
        assert(!(out + err).includes(secret));
        assert.equal(status === 0, success, out + err);
        resolve({ out, err, status });
      } catch (error) { reject(error); }
    });
    if (!extra.OPEN_STDIN) child.stdin.end(input);
  });
}

// File text attached with --file to a local-only match is kept for replay and never queued for sync.
async function attachedFile(home, run) {
  const store = require('../lib/hub/store');
  const sync = require('../lib/hub/sync-data');
  const attachment = path.join(home, 'lake-notes.txt');
  fs.writeFileSync(attachment, 'Blue Lake attachment text');
  await run(['--auto', '--left', id, '--right', 'local:pond', '--turns', '2', '--file', attachment, 'Private file']);
  const db = store.openHub(path.join(home, 'hub'));
  try {
    const row = db.prepare("SELECT id, raw_json FROM matches WHERE json_extract(raw_json, '$.task') = 'Private file'").get();
    assert.equal(JSON.parse(row.raw_json).local_only, true);
    const segments = db.prepare('SELECT id FROM conversation_segments WHERE conversation_id = ?').all(row.id).map(s => s.id);
    const messages = db.prepare(`SELECT m.id, m.native_id, m.content FROM messages m
      JOIN conversation_segments s ON s.id = m.segment_id WHERE s.conversation_id = ?`).all(row.id);
    const files = messages.filter(message => message.native_id?.startsWith('artifact:'));
    assert.equal(files.length, 1);
    assert.equal(files[0].content, 'Blue Lake attachment text');
    assert(messages.some(message => message.content.includes('Blue Lake attachment text') && !message.native_id));
    const marked = new Set(db.prepare('SELECT message_id FROM local_only_messages').all().map(entry => entry.message_id));
    for (const message of messages) assert(marked.has(message.id));
    const stored = `FROM attachments a JOIN messages m ON m.id = a.message_id
      JOIN conversation_segments s ON s.id = m.segment_id WHERE s.conversation_id = ?`;
    const attachments = db.prepare('SELECT a.id ' + stored).all(row.id).map(entry => entry.id);
    assert.equal(attachments.length, 1);
    const mine = new Set([row.id, ...segments, ...messages.map(message => message.id), ...attachments]);
    const assertPrivate = () => {
      assert(!db.prepare('SELECT id FROM sync_outbox').all().some(entry => mine.has(entry.id)));
      assert(!sync.snapshotPage(db, { phase: 0 }, 100000).entries.some(entry => mine.has(entry.id)));
    };
    assertPrivate();
    for (const message of messages) assert.equal(sync.outgoing(db, { entity: 'messages', id: message.id }, 'fixture'), null);
    assert(require('../lib/hub/sync-files').exists(db, 'file_changes'));
    assert.equal(db.prepare(`SELECT count(*) n FROM file_changes WHERE local_id IN (SELECT a.id ${stored})`).get(row.id).n, 0);
    // Text added to a local-only match without being marked is still kept out of sync.
    db.prepare(`INSERT INTO messages (id, segment_id, position, role, content, created_at)
      VALUES ('unmarked-note', ?, 900, 'user', 'Unmarked text', '2026')`).run(segments[0]);
    mine.add('unmarked-note');
    assertPrivate();
    assert.equal(sync.outgoing(db, { entity: 'messages', id: 'unmarked-note' }, 'fixture'), null);
  } finally { db.close(); }
}

async function replay(home, run, ok, state) {
  const store = require('../lib/hub/store');
  const sync = require('../lib/hub/sync-data');
  const open = () => store.openHub(path.join(home, 'hub'));
  let db = open();
  try {
    const project = store.addProject(db, 'Lake');
    for (const name of [id, 'local:pond']) store.grant(db, store.addAccount(db, 'local', name), project);
    require('../lib/hub/runs').initialize(db);
    db.exec("INSERT INTO connector_run_settings VALUES ('always-player:claude')");
    db.prepare(`INSERT INTO memory_entries(id,scope,project_id,kind,status,content,created_at,updated_at)
      VALUES('lake','project',?,'fact','verified','Choose a blue boat','2026','2026')`).run(project);
    db.exec(`INSERT INTO sync_config(singleton,enabled,device,folder,group_id) VALUES(1,1,'device','folder','group1');
      DROP TRIGGER sync_matches_UPDATE;
      CREATE TRIGGER sync_matches_UPDATE AFTER UPDATE ON matches BEGIN SELECT 1; END;`);
  } finally { db.close(); }
  const args = ['--auto', '--web', '--left', id, '--recall-project', 'Lake'];
  const preview = JSON.parse((await run(['plan', '--json', '--players', id, 'Private note'])).out);
  assert(preview.local_only && preview.disclosures[0].local_only && preview.web === false);
  assert(preview.notices.includes('Cloud always-player claude was skipped to keep this run local-only.'));
  const sent = state.headers.length;
  const consult = await run([...args, '--turns', '1', 'Private note'], secret);
  const [sentTurn] = state.headers.slice(sent).filter(entry => entry.path === '/v1/chat/completions');
  assert(consult.err.includes('Local-only run: Qwen runs on your PC ($0). Spar makes zero cloud model calls; outputs are recorded locally for replay and kept out of cloud sync.'));
  assert.match(consult.err, /Cloud always-player claude was skipped/);
  assert.match(consult.out, /Blue Lake Supply/);
  assert.equal((await run(['--no-history', '--solo', id, '--stream', 'Private note'])).out, 'Blue Lake Supply\n');
  const debate = await run([...args, '--right', 'local:pond', '--turns', '3', 'Private debate']);
  assert.match(debate.err, /Pond only drafts and never reviews; no review turns are available\. Add claude, codex or gemini to get the draft reviewed\./);
  assert(!fs.existsSync(path.join(home, 'cloud-call')));
  db = open();
  try {
    const matches = db.prepare('SELECT * FROM matches').all();
    assert.equal(matches.length, 2);
    assert.equal(sentTurn.session,matches.find(row => JSON.parse(row.raw_json).task === 'Private note').id);
    for (const row of matches) {
      const match = JSON.parse(row.raw_json);
      assert(match.local_only && !match.web && match.cost_usd === 0 && match.billing === 'local');
      assert.equal(match.players.length, match.task === 'Private note' ? 1 : 2);
      assert.equal(sync.outgoing(db, { entity: 'matches', id: row.id }, 'fixture'), null);
    }
    const messages = db.prepare('SELECT * FROM messages').all();
    assert.equal(messages.length, 6);
    assert.equal(messages.filter(message => message.content.includes('Choose a blue boat')).length, 3);
    assert(!JSON.stringify(messages).includes(secret));
    assert.equal(db.prepare('SELECT count(*) n FROM local_only_messages').get().n, messages.length);
    assert.match(messages[0].content, /Choose a blue boat/);
    assert.equal(messages[1].content, 'Blue Lake Supply');
    const turn = JSON.parse(messages[0].raw_json);
    assert.equal(turn.cost_usd, 0);
    assert.equal(turn.attempts[0].provider.completion_id, 'fixture-completion');
    assert.equal(turn.attempts[0].provider.usage.total_tokens, 15);
    for (const row of messages) assert.equal(sync.outgoing(db, { entity: 'messages', id: row.id }, 'fixture'), null);
    const privateRows = row => ['matches', 'messages', 'conversations', 'conversation_segments'].includes(row.entity);
    assert(!db.prepare('SELECT * FROM sync_outbox').all().some(privateRows));
    assert(!sync.snapshotPage(db, { phase: 0 }, 100).entries.some(privateRows));
    const history = await run(['history', 'match', matches[0].id]);
    assert.match(history.out + history.err, /Blue Lake Supply/);
  } finally { db.close(); }
  const mixed = await run(['--auto', '--left', 'claude', '--right', id, '--turns', '3', 'Shared note'], '', true,
    { FAKE_PASS_AT: '99' });
  assert.match(mixed.err, /Qwen only drafts and never reviews; review turns go to Claude/);
  db = open();
  try {
    const shared = require('../lib/hub/matches').matchDetails(db, db.prepare('SELECT raw_json FROM matches ORDER BY rowid DESC LIMIT 1').get(), -1, 0, false);
    assert.equal(shared.local_only, false);
    assert.deepEqual(shared.turns.map(turn => turn.side), ['right', 'left', 'left']);
    assert.match(shared.turns[2].attempts[0].prompt, /<peer_output from="Claude">/);
    assert.equal(db.prepare("SELECT count(*) n FROM sync_outbox WHERE entity = 'matches'").get().n, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM sync_outbox WHERE entity = 'messages'").get().n, 6);
  } finally { db.close(); }
  await attachedFile(home, run);
  ok('local-only recall and replay stay private, mixed debates sync normally');
}

async function fastTests(agent, pond, state, ok) {
  const { runFast, fastPlan } = require('../lib/hub/run-engine');
  const agents = [agent, pond];
  const plan = players => fastPlan({ agents: players, names: players.map(player => player.id),
    providerOf: id => id.split(':')[0], systemPrompt: () => '', firstPrompt: (_, text) => text });
  const cloud = { id: 'claude', kind: 'claude' };
  const mixed = plan([agent, cloud]);
  assert.deepEqual(mixed.rounds[0].deadlines_by_player, { [id]: 900, claude: 100 });
  assert.equal(mixed.rounds[1].closer, 'claude');
  assert.equal(mixed.rounds[1].deadline_seconds, 70);
  assert.deepEqual(mixed.disclosures.map(item => item.peer_output), [false, true]);
  assert.deepEqual(mixed.output_flow[0].receives_output_of.map(item => item.player), [id]);
  assert.equal(plan([cloud, agent]).rounds[1].deadline_seconds, 70);
  const short = plan([{ ...pond, max_minutes: 1 }, agent]);
  assert.deepEqual(short.rounds[0].deadlines_by_player, { 'local:pond': 60, [id]: 900 });
  assert.equal(short.rounds.length, 1);
  assert.deepEqual(short.output_flow, []);
  const record = { players: agents.map(({ id }, side) => ({ id, side })), turns: [], task: 'Write a note' };
  const progress = [];
  const before = state.posts;
  await runFast({ agents, record, signal: new AbortController().signal, save: async () => {},
    saveProgress: () => progress.push(record.turns[1].attempts[0]?.waiting_for),
    web: () => false, prepare: async () => true, systemPrompt: () => '',
    promptFor: (_, text) => text, recordedPrompt: (_, text) => text, deadlines: { 2: 10 } });
  assert.deepEqual(progress, ['Pond', undefined]);
  assert.equal(state.posts, before + 2);
  assert.deepEqual(record.turns.map(turn => turn.round), [1, 1]);
  assert.equal(record.result.sequence, 2);
  const failed = { api: true, id: 'openrouter:test/model', kind: 'openrouter', play: async ({ prompt }) => {
    if (JSON.parse(prompt).answers) throw new Error('Closer failed');
    return { text: 'Opening' };
  } };
  const pair = [agent, failed];
  const fallback = { players: pair.map(({ id }, side) => ({ id, side })), turns: [], task: 'Check a draft' };
  await runFast({ agents: pair, record: fallback, signal: new AbortController().signal, save: async () => {},
    web: () => false, prepare: async () => true, systemPrompt: () => '',
    promptFor: (_, text) => text, recordedPrompt: (_, text) => text });
  assert.equal(state.posts, before + 3);
  assert.deepEqual(fallback.turns.map(turn => turn.side), [0, 1, 1]);
  assert.equal(fallback.turns[2].attempts[0].error_code, 'player_failed');
  assert.equal(fallback.result.sequence, 2);
  ok('fast local openings queue, no local closer runs and cloud limits stay unchanged');
}

async function queueTests({ agent, run, options, state, root, url, ok, home }) {
  const { setTimeout: delay } = require('node:timers/promises');
  const { playWatched, timings, watchAttempt } = require('../lib/hub/run-leases');
  const { summarize, waitForRun, readSince } = require('../lib/hub/run-status');
  const pond = local.makePlayer('pond');
  const dir = path.join(root, 'local-slots', require('node:crypto').createHash('sha256').update(url).digest('hex'));
  const tickets = () => fs.readdirSync(dir).filter(name => name.endsWith('.json'));
  const until = async ready => {
    for (let i = 0; i < 1200 && !ready(); i++) await delay(10);
    assert(ready());
  };
  const blocker = new AbortController();
  options.hang = true;
  const held = assert.rejects(pond.play({ prompt: 'Hold', signal: blocker.signal }), { name: 'AbortError' });
  await until(() => state.chats.at(-1)?.messages.at(-1).content === 'Hold');
  const lease = () => JSON.parse(fs.readFileSync(path.join(dir, tickets().sort()[0]), 'utf8'));
  const original = lease();
  assert.equal(original.pid, process.pid);
  assert(original.acquired_at && original.heartbeat_at && original.token && original.host_hash);
  if (process.platform !== 'win32') assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  delete options.hang;
  const before = state.posts;
  const cliTurn = run(['--no-history', '--left', id, '--turns', '1', 'Second']);
  try {
    await until(() => fs.existsSync(dir) && tickets().length === 2 || state.posts > before);
    assert.equal(state.posts, before, 'queued turn must not reach the busy server');
    const personTicket = JSON.parse(fs.readFileSync(path.join(dir, tickets().sort((a, b) => parseInt(a) - parseInt(b))[1]), 'utf8'));
    assert.equal(personTicket.queue_class, 'person');
    const controller = new AbortController();
    const queued = agent.play({ prompt: 'Cancel', signal: controller.signal });
    await until(() => tickets().length === 3);
    controller.abort();
    await assert.rejects(queued, { name: 'AbortError' });
    assert.equal(tickets().length, 2);
    await assert.rejects(agent.play({ prompt: 'Expire', localLimits: { queue: 40 } }),
      { code: 'local_slot_timeout', message: 'Qwen stayed busy too long: another order on this computer is using Qwen, waited less than 1 s. Try again later or pick another player.' });
    assert.equal(tickets().length, 2);
    if (process.platform !== 'win32') {
      for (const [kind, args] of [['factory', ['--no-history', '--solo', id, 'Solo class']], [' Feeder ', ['--no-history', '--auto', '--left', id, '--right', 'local:pond', '--turns', '2', 'Debate class']]]) {
        let classChild;
        const classRun = cli(home, args, '', false, { onChild: c => { classChild = c; }, SPAR_QUEUE_CLASS: kind });
        await until(() => tickets().length === 3);
        const classTicket = JSON.parse(fs.readFileSync(path.join(dir, tickets().sort((a, b) => parseInt(a) - parseInt(b)).at(-1)), 'utf8'));
        assert.equal(classTicket.queue_class, kind.trim().toLowerCase());
        classChild.kill('SIGTERM');
        const classResult = await classRun;
        assert.doesNotMatch(classResult.err, /SPAR_QUEUE_CLASS must be/);
        await until(() => tickets().length === 2);
      }
      let child;
      const hubDir = path.join(home, 'hub-stopped');
      const stopped = cli(home, ['--left', id, '--turns', '1', 'Stopped'], '', false, { onChild: c => { child = c; }, SPAR_HUB_DIR: hubDir, SPAR_QUEUE_CLASS: 'feedr' });
      await until(() => tickets().length === 3);
      const feederTicket = JSON.parse(fs.readFileSync(path.join(dir, tickets().sort((a, b) => parseInt(a) - parseInt(b)).at(-1)), 'utf8'));
      assert.equal(feederTicket.queue_class, 'feeder');
      await delay(300);
      child.kill('SIGTERM');
      const { err, status } = await stopped;
      assert.equal(status, 143);
      assert.equal(err.split('SPAR_QUEUE_CLASS must be person, factory or feeder.').length - 1, 1);
      assert.equal(err.split('The turn was stopped while waiting').length - 1, 1);
      assert.match(err, /The turn was stopped while waiting: another order on this computer is using Qwen, waited (?:less than 1 s|\d+ s)\./);
      assert.equal(tickets().length, 2);
      let sqlite; try { sqlite = require('node:sqlite'); } catch { sqlite = null; }
      if (!sqlite) {
        console.log('skipped: the hub row of the stopped turn, this Node has no node:sqlite');
      } else {
        const store = require('../lib/hub/store');
        const db = store.openHub(hubDir);
        try {
          const row = db.prepare("SELECT * FROM matches WHERE json_extract(raw_json, '$.task') = 'Stopped' ORDER BY rowid DESC LIMIT 1").get();
          assert(row);
          const details = require('../lib/hub/matches').matchDetails(db, row, -1, 0, false);
          const warnings = details.turns.flatMap(turn => turn.warnings || []);
          assert(warnings.some(warning => /The turn was stopped while waiting: another order on this computer is using Qwen, waited (?:less than 1 s|\d+ s)\./.test(warning)));
        } finally {
          db.close();
        }
      }
    }
  } catch (error) {
    blocker.abort();
    await Promise.allSettled([held, cliTurn]);
    throw error;
  }
  const attempt = { started_at: new Date().toISOString() };
  const record = { started_at: attempt.started_at, players: [{ id, side: 'left' }],
    turns: [{ side: 'left', turn: 1, attempts: [attempt] }], turn_limit: 1 };
  const details = () => ({ run_id: 'lake', status: 'running', record });
  const progress = [], saves = [];
  const signal = new AbortController().signal;
  const activity = watchAttempt(attempt, signal, () => saves.push(attempt.waiting_for));
  const silent = timings.silent;
  timings.silent = 15;
  try {
    const third = playWatched(agent, { prompt: 'Third', signal, onWait: activity.onWait }, () => {});
    await until(() => attempt.waiting_for === 'Qwen');
    const follow = (marker, extra) => waitForRun(details, { wait_seconds: 0.05 }, new Set(), () => true, null,
      { follow: marker, remote: true, ...extra });
    assert.equal(summarize(details()).turns[0].waiting_for, 'Qwen');
    const notice = await follow(readSince(undefined, 'lake'));
    assert.match(notice.show_now, /Waiting for Qwen \(another turn is using the local model\)\./);
    const marker = readSince(notice.since, 'lake');
    await waitForRun(details, { wait_seconds: 5.2 }, new Set(), () => true, null,
      { follow: marker, onProgress: text => progress.push(text) });
    assert.deepEqual(progress, ['Waiting for Qwen', 'Waiting for Qwen']);
    assert.doesNotMatch((await follow({ ...marker, polls: 7, started: Date.now() - 250000 })).show_now || '', /Still running/);
    assert.match((await follow({ ...marker, polls: 11 })).show_now, /Still running/);
    assert.match((await follow({ ...marker, started: Date.now() - 361000 })).show_now, /Still running/);
    await until(() => lease().heartbeat_at > original.heartbeat_at);
    blocker.abort();
    await held;
    const result = await cliTurn;
    assert.equal(result.err.match(/Waiting for Qwen\.\.\./g)?.length, 1);
    assert.equal((await third).text, 'Blue Lake Supply');
    assert.deepEqual(saves, ['Qwen', undefined]);
    assert.match((await follow(marker)).show_now, /thinking/);
    assert.equal(state.posts, before + 2);
    assert.equal(state.chats.at(-1).messages.at(-1).content, 'Third');
    assert.equal(state.maxConcurrency, 1);
    assert.deepEqual(tickets(), []);
  } finally {
    activity.finish();
    timings.silent = silent;
    blocker.abort();
  }
  ok('one slot queue and waiting notice across processes, aliases, run status and progress');

  const dead = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await once(dead, 'exit');
  const token = require('node:crypto').randomUUID();
  const file = path.join(dir, '1-' + token + '.json');
  const stale = { token, pid: dead.pid, boot: null,
    host_hash: require('node:crypto').createHash('sha256').update(os.hostname()).digest('hex'),
    acquired_at: 1, heartbeat_at: 1 };
  for (const other of [{ ...stale, pid: process.pid }, { ...stale, host_hash: 'different' }, { ...stale, token: 'replacement' }]) {
    fs.writeFileSync(file, JSON.stringify(other));
    await assert.rejects(agent.play({ prompt: 'Wait', localLimits: { queue: 30 } }), { code: 'local_slot_timeout' });
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), other);
  }
  fs.writeFileSync(file, JSON.stringify(stale));
  fs.mkdirSync(path.join(dir, 'lock'), { mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'lock', token), JSON.stringify(stale));
  await agent.play({ prompt: 'Recover', localLimits: { queue: 1000 } });
  assert(!fs.existsSync(file));
  const modes = [], steps = [];
  options.busy = true;
  options.retryAfter = '1';
  const start = Date.now();
  const count = state.requests;
  const retry = agent.play({ prompt: 'Busy', onMode: mode => modes.push(mode), onStep: step => steps.push(step),
    localLimits: { queue: 3000, backoff: 10 } });
  await until(() => modes.includes('wait'));
  delete options.busy;
  delete options.retryAfter;
  await retry;
  assert(Date.now() - start >= 950);
  assert.equal(state.requests, count + 2);
  assert.deepEqual(steps, ['waiting for Qwen']);
  assert.equal(modes.at(-1), 'think');
  options.busy = true;
  await assert.rejects(agent.play({ prompt: 'Still busy', localLimits: { queue: 80, backoff: 20 } }),
    { code: 'local_slot_timeout' });
  delete options.busy;
  assert.deepEqual(tickets(), []);
  ok('dead process recovery and HTTP 503 retry with Retry-After');

  const play = localLimits => agent.play({ prompt: 'Slow', localLimits });
  await play({ prefill: 1000 });
  for (const [limits, code, message] of [
    [{ prefill: 10 }, 'local_prefill_timeout', /start/],
    [{ idle: 25 }, 'local_idle_timeout', /stopped/],
    [{ total: 10 }, 'deadline', /too long/]
  ]) {
    options.delay = 80;
    options.parts = ['湖'.repeat(900), 'Lake'];
    await assert.rejects(play(limits), error => {
      assert.equal(error.code, code);
      assert.match(error.message, message);
      assert.ok(error.message.includes(Object.keys(limits)[0] + ' limit reached; prompt about '));
      assert.match(error.message, /k tokens, [0-9.]+k tokens written/);
      if (limits.idle) assert.match(error.message, /0\.9k tokens written/);
      assert(!error.message.includes(url) && !error.message.includes(secret));
      return true;
    });
    await until(() => !state.inFlight);
    assert.deepEqual(tickets(), []);
  }
  delete options.parts;
  options.delay = 5;
  // Roomy idle limit: same-process server can pause >100ms on a busy machine.
  await play({ idle: 5000 });
  const probes = state.requests;
  await pond.probe();
  await local.makePlayer('pond').probe();
  assert.equal(state.requests, probes + 1);
  ok('slow local model timeouts release the slot and probes are cached');
  await fastTests(agent, pond, state, ok);
}

// Chat apps list a local player as reachable or not from GET /health: a quick try with one more try,
// one check per endpoint every 30 seconds. A code match is still refused plainly.
async function reachability(agent, state, run, ok) {
  // A connector path that cannot seat a local player says so and what to do.
  assert.equal(require('../lib/hub/run-players').localRefusal, 'This step cannot use a local player. Name one when you start a chat run, or pick codex, claude or gemini here.');
  await assert.rejects(agent.play({ prompt: 'Change it', code: true }), { message: 'Local players can only play chat matches. Use ' + agent.id + ' in a chat match, or use claude, codex or gemini to write code.' });
  const health = state.requests;
  const up = agent.reachable();
  assert.equal(await up.done, true);
  assert.equal(local.makePlayer('qwen').reachable(), up);
  assert.equal(agent.reachable(false), up);
  assert.equal(state.requests, health + 1);
  const stalled = fixture({ stall: true });
  stalled.server.listen(0, '127.0.0.1');
  await once(stalled.server, 'listening');
  const address = 'http://127.0.0.1:' + stalled.server.address().port;
  await run(['keys', 'add', 'local', 'slow', '--url', address, '--model', 'slow', '--name', 'Slow', '--stdin'], 'fixture-slow-pond-key');
  try {
    assert.equal(local.makePlayer('slow').reachable(false), undefined);
    const http = require('node:http');
    const { request } = http;
    const { setTimeout } = global;
    const expires = [];
    const signals = [];
    try {
      // Hold both deadlines until the server has received each request, even on a busy host.
      global.setTimeout = (callback, ms, ...args) => {
        if (expires.length === 0 && ms === 3000) {
          expires.push(callback);
          return 0;
        }
        if (expires.length === 1 && ms > 5000 && ms <= 10000) {
          expires.push(callback);
          return 0;
        }
        return setTimeout(callback, ms, ...args);
      };
      http.request = (url, options, done) => {
        signals.push(options.signal);
        return request(url, options, done);
      };
      const first = once(stalled.server, 'request');
      const check = local.makePlayer('slow').reachable();
      await Promise.race([first, check.done]);
      assert.equal(typeof expires[0], 'function', 'expected a 3000 ms health deadline');
      assert.equal(signals[0].aborted, false);
      const second = once(stalled.server, 'request');
      expires[0]();
      assert.equal(signals[0].aborted, true);
      await Promise.race([second, check.done]);
      assert.equal(typeof expires[1], 'function', 'expected a retry health deadline between 5000 and 10000 ms');
      assert.equal(signals[1].aborted, false);
      expires[1]();
      assert.equal(signals[1].aborted, true);
      assert.equal(await check.done, true);
      assert.equal(check.slow, true);
    } finally {
      global.setTimeout = setTimeout;
      http.request = request;
    }
    assert.equal(stalled.state.requests, 2);
    assert.equal(local.makePlayer('slow').reachable(false).ok, true);
    assert.equal(local.makePlayer('slow').reachable(false).slow, true);
  } finally {
    stalled.server.closeAllConnections();
    stalled.server.close();
    keys.edit('remove', 'local', 'slow', undefined, keys.removalTarget('local', 'slow'));
  }
  ok('local reachability is a health check with one more try, shared for 30 seconds, and code matches are refused');
  // Two players at one address with different keys: the server takes only the key of "near".
  for (const order of [['near', 'far'], ['far', 'near']]) {
    const shared = fixture({ secret: 'fixture-near-pond-key' });
    shared.server.listen(0, '127.0.0.1');
    await once(shared.server, 'listening');
    const url = 'http://127.0.0.1:' + shared.server.address().port;
    const added = [];
    try {
      for (const alias of order) {
        await run(['keys', 'add', 'local', alias, '--url', url, '--model', alias, '--name', alias, '--stdin'], `fixture-${alias}-pond-key`);
        added.push(alias);
      }
      for (const alias of order) {
        const check = local.makePlayer(alias).reachable();
        assert.equal(await check.done, alias === 'near', order.join(' then ') + ': ' + alias);
        assert.equal(check.code, alias === 'near' ? undefined : 'local_auth');
      }
      for (const alias of order) assert.equal(local.makePlayer(alias).reachable(false).ok, alias === 'near');
      assert.equal(shared.state.requests, 2, 'one health check for each key');
    } finally {
      shared.server.closeAllConnections();
      shared.server.close();
      for (const alias of added) keys.edit('remove', 'local', alias, undefined, keys.removalTarget('local', alias));
    }
  }
  ok('two local players at one address with different keys each get their own health check');
  await keyReads(run, ok);
}

// Reading a stored key can start a program. Only a real check reads it, and only once.
async function keyReads(run, ok) {
  const own = fixture({ secret: 'fixture-fern-pond-key' });
  own.server.listen(0, '127.0.0.1');
  await once(own.server, 'listening');
  const url = 'http://127.0.0.1:' + own.server.address().port;
  await run(['keys', 'add', 'local', 'fern', '--url', url, '--model', 'fern', '--name', 'Fern', '--stdin'], 'fixture-fern-pond-key');
  const { read } = keys;
  let reads = 0;
  try {
    keys.read = (...args) => { reads++; return read(...args); };
    const agent = local.makePlayer('fern');
    assert.equal(agent.reachable(false), undefined);
    assert.equal(reads, 0, 'a remembered answer is looked up without the key');
    const check = agent.reachable();
    assert.equal(await check.done, true);
    assert.equal(reads, 1, 'one check reads the key once');
    assert.equal(agent.reachable(false), check);
    assert.equal(reads, 1);
  } finally {
    keys.read = read;
    own.server.closeAllConnections();
    own.server.close();
    keys.edit('remove', 'local', 'fern', undefined, keys.removalTarget('local', 'fern'));
  }
  ok('a local reachability lookup never reads the key, and a check reads it once');
}

// Named local players in Claude Desktop (stdio, with and without --machine) and the remote bridge in
// RUNS and PRIVATE mode, in their own process and home folder.
async function connectors(ok) {
  const child = spawn(process.execPath, [...process.execArgv.filter(arg => arg === '--experimental-sqlite'),
    require.resolve('./fakes/local-connector')], { env: { ...process.env, SPAR_TEST_DISABLE_API_KEYCHAIN: '1' } });
  let out = '', err = '';
  child.stdout.on('data', chunk => { out += chunk; });
  child.stderr.on('data', chunk => { err += chunk; });
  const timer = setTimeout(() => child.kill(), 240_000);
  const [status] = await once(child, 'close');
  clearTimeout(timer);
  assert.equal(status, 0, err + out);
  for (const line of out.trim().split('\n')) ok(line);
}

module.exports = async function localTests(ok, sqlite) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'local-player-'));
  const options = { secret, prefill: 40, delay: 5 };
  const { server, state } = fixture(options);
  const run = (...args) => cli(home, ...args);
  const original = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  try {
    process.env.HOME = process.env.USERPROFILE = home;
    // Windows CI has no usable DPAPI, so every in-process key read must go through the same fake the
    // subprocesses load (local-cli). Install it before the first in-process play() reads a key.
    require('./fakes/windows-dpapi');
    await policy(ok);
    await resendLimits(ok);
    const drafts = [];
    const drafter = name => ({ name, runs_on: 'this machine', id: 'local:' + name.toLowerCase(), api: true, kind: 'local',
      play: async ({ prompt }) => {
        drafts.push({ name, prompt });
        return { text: name + ' draft' };
      } });
    const result = await require('../lib/match').play({ leftAgent: drafter('Qwen'), rightAgent: drafter('Pond'),
      turns: 3, task: 'Private note', models: {}, efforts: {}, quiet: true, noHistory: true,
      recall: { line: 'Local recall', text: { left: 'Lake fact', right: 'Lake fact' }, search: {} } });
    assert.deepEqual(drafts.map(draft => draft.name), ['Qwen', 'Pond']);
    assert(drafts.every(draft => draft.prompt.includes('Lake fact') && !draft.prompt.includes('<peer_output')));
    assert.match(result.answer, /Qwen draft[\s\S]*Pond draft/);
    ok('two local terminal players draft independently with recall and no review');
    const old = { url: 'http://127.0.0.1', model: 'pond', name: 'Pond' };
    assert.equal((await local.settings('pond', old, secret)).maxMinutes, 15);
    await assert.rejects(local.settings('pond', { ...old, maxMinutes: 121 }, secret), /1 to 120/);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + server.address().port;
    const add = ['keys', 'add', 'local', 'qwen', '--url'];
    for (const host of ['https://api.openai.com:443/v1', 'https://example.com', 'http://pc.lake.ts.net:8443',
      'http://100.64.1.2:8080', 'https://100.64.1.2:8443', 'https://[fd7a:115c:a1e0::5]:8443']) {
      assert.match((await run([...add, host, '--stdin'], secret, false)).err, /tailnet/);
    }
    assert.equal(state.requests, 0);
    assert(!fs.existsSync(path.join(home, '.spar/api-keys/registry.json')));
    await run([...add, url, '--api-key', 'forbidden'], '', false);
    await run([...add, url, '--context', '0', '--stdin'], secret, false);
    await run([...add, url, '--max-minutes', '121', '--stdin'], secret, false);
    assert.match((await run([...add, url, '--max-think-minutes', '16', '--stdin'], secret, false)).err, /1 to 15 for --max-think-minutes/);
    await run([...add, url + '/v1', '--stdin'], secret);
    assert.equal(local.makePlayer('qwen').max_minutes, 15);
    const thinking = local.makePlayer('qwen');
    const progress = [], output = [], provenance = {};
    options.reasoning = ['private thought', 'hidden'];
    options.hangAfterThought = true;
    try {
      await assert.rejects(thinking.play({ prompt: 'Think', localLimits: { think: 35 }, provenance,
        onOutput: message => { if (message) progress.push(message); }, onText: text => output.push(text) }),
      { code: 'local_think_timeout', message: /Qwen thought for .*about 5 tokens.*without starting its answer.*spar keys set local@qwen --max-think-minutes 12/ });
      assert.deepEqual(progress, ['Qwen is thinking (about 5 tokens, 0 s)']);
      assert.deepEqual(output, []);
      assert(!JSON.stringify(provenance).includes('private thought'));
      assert.equal(state.chats.at(-1).max_tokens, 65536);
      await state.closed;
      assert.equal(state.inFlight, 0);
    } finally { delete options.hangAfterThought; }

    // Advance only the thought timer when the first answer text arrives.
    const { setTimeout, clearTimeout } = global;
    const think = 60_001;
    let pending;
    try {
      global.setTimeout = (callback, ms, ...args) => {
        if (ms !== think) return setTimeout(callback, ms, ...args);
        pending = callback;
        return callback;
      };
      global.clearTimeout = timer => {
        if (timer === pending) pending = undefined;
        else clearTimeout(timer);
      };
      const answer = await thinking.play({ prompt: 'Answer', localLimits: { think },
        onOutput: message => { if (message) progress.push(message); },
        onText: () => pending?.() });
      assert.equal(answer.text, 'Blue Lake Supply');
      assert.equal(progress.length, 2);
    } finally { Object.assign(global, { setTimeout, clearTimeout }); }
    const visible = await run(['--left', id, '--turns', '1', 'Answer directly'], '', true, { SPAR_HUB_DIR: path.join(home, 'thinking-hub') });
    assert.equal(visible.err.match(/Qwen is thinking \(about 5 tokens, 0 s\)/g)?.length, 1);
    assert.doesNotMatch(visible.out + visible.err, /private thought|hidden/);
    delete options.reasoning;
    assert.equal(thinking.max_think_minutes, 6);
    assert.equal(keys.thinkMinutes({ maxMinutes: 3 }), 2);
    assert.equal(require('../lib/local-slot').speed(url)?.prompt, undefined);
    for (const invalid of ['0', '121', '1.5', '1e1']) {
      assert.match((await run(['keys', 'set', 'local@qwen', '--max-think-minutes', invalid], '', false)).err, /max-think-minutes/);
      assert.match((await run(['keys', 'set', 'local@qwen', '--max-minutes', invalid], '', false)).err, /1 to 120/);
    }
    for (const args of [['keys', 'set', 'local@Bad!', '--max-minutes', '10'], ['keys', 'set', 'local@', '--max-think-minutes', '2'],
      ['keys', 'set-url', 'local@', '--url', 'http://127.0.0.1:1234'], ['keys', 'set-url', 'local@Bad!', '--url', url]]) {
      assert.match((await run(args, '', false)).err, /Use spar keys set\S* local@<alias> .* with a lowercase key alias\./);
    }
    await run(['keys', 'set', 'local@qwen', '--max-minutes', '120']);
    assert.match((await run(['keys', 'list'])).err, /local@qwen .*120 min/);
    await run(['keys', 'set', 'local@qwen', '--max-minutes', '15']);
    assert.equal(keys.resolve('local', 'qwen').model, 'fixture-qwen');
    const file = path.join(home, 'fixture.key');
    fs.writeFileSync(file, secret);
    await run(['players', 'add', 'local', 'lake', '--url', url, '--model', 'pond', '--name', 'Pond',
      '--context', '8192', '--max-minutes', '1', '--max-think-minutes', '1', '--auto', 'off', '--from-file', file]);
    await run(['keys', 'rename', 'local', 'lake', 'pond']);
    assert.equal(keys.resolve('local', 'pond').auto, false);
    assert.equal(local.makePlayer('pond').max_minutes, 1);
    await run(['keys', 'set', 'local@pond', '--max-minutes', '15']);
    assert.equal(local.makePlayer('pond').max_think_minutes, 1);
    await run(['keys', 'set', 'local@pond', '--max-think-minutes', '7']);
    assert.match((await run(['keys', 'list', 'local'])).err, /local@pond .*7 min thinking/);
    await run(['keys', 'set', 'local@pond', '--max-minutes', '6'], '', false);
    await run(['keys', 'set', 'local@pond', '--max-think-minutes', '16'], '', false);
    assert.equal(local.makePlayer('pond').context_tokens, 8192);
    const qwenBefore = { ...keys.resolve('local', 'qwen') };
    const twoMin = await run(['keys', 'set', 'local@pond', '--max-minutes', '20', '--max-think-minutes', '18']);
    assert.match(twoMin.err, /Updated local@pond: 20 min, 18 min thinking/);
    assert.equal(keys.resolve('local', 'pond').maxThinkMinutes, 18);
    const beforeFail = { ...keys.resolve('local', 'pond') };
    await run(['keys', 'set', 'local@pond', '--max-minutes', '5', '--max-think-minutes', '9'], '', false);
    assert.deepEqual({ ...keys.resolve('local', 'pond') }, beforeFail);
    const ctxOnly = await run(['keys', 'set', 'local@pond', '--context', '16384']);
    assert.match(ctxOnly.err, /Updated local@pond: 16384 tokens/);
    assert.equal(keys.resolve('local', 'pond').contextTokens, 16384);
    const allThree = await run(['keys', 'set', 'local@pond', '--max-think-minutes', '12', '--context', '131072', '--max-minutes', '30']);
    assert.match(allThree.err, /Updated local@pond: 131072 tokens, 30 min, 12 min thinking/);
    const beforeBad = { ...keys.resolve('local', 'pond') };
    const usageRe = /Use spar keys set local@<alias> \[--context N\] \[--max-minutes N\] \[--max-think-minutes N\]/;
    const ctxRe = /Use a positive whole number for --context/;
    for (const [args, re] of [
      [['keys', 'set', 'local@pond'], usageRe],
      [['keys', 'set', 'local@pond', '--bogus', '1'], usageRe],
      [['keys', 'set', 'local@pond', '--context', '8192', '--context', '16384'], usageRe],
      [['keys', 'set', 'local@pond', '--max-minutes', '20', '--max-minutes', '21'], usageRe],
      [['keys', 'set', 'local@pond', '--context'], usageRe],
      [['keys', 'set', 'local@pond', '--max-minutes'], usageRe],
      [['keys', 'set', 'local@pond', '--max-think-minutes'], usageRe],
      [['keys', 'set', 'local@pond', '--context', '0'], ctxRe],
      [['keys', 'set', 'local@pond', '--context', '-1'], ctxRe],
      [['keys', 'set', 'local@pond', '--context', '8192.0'], ctxRe],
      [['keys', 'set', 'local@pond', '--context', '1e4'], ctxRe],
      [['keys', 'set', 'local@pond', '--context', 'abc'], ctxRe],
      [['keys', 'set', 'local@pond', '--max-minutes', '0'], /1 to 120/],
      [['keys', 'set', 'local@pond', '--max-minutes', '121'], /1 to 120/],
      [['keys', 'set', 'local@pond', '--max-think-minutes', '0'], /1 to 120/],
      [['keys', 'set', 'local@pond', '--max-think-minutes', '121'], /1 to 120/],
    ]) {
      assert.match((await run(args, '', false)).err, re);
      assert.deepEqual({ ...keys.resolve('local', 'pond') }, beforeBad);
    }
    const single = await run(['keys', 'set', 'local@pond', '--max-minutes', '22']);
    assert.equal(keys.resolve('local', 'pond').maxMinutes, 22);
    assert.ok(single.err && !/Updated local@pond:/.test(single.err));
    await run(['keys', 'set', 'local@pond', '--context', '8192', '--max-minutes', '15', '--max-think-minutes', '7']);
    assert.equal(local.makePlayer('pond').context_tokens, 8192);
    assert.equal(local.makePlayer('pond').max_minutes, 15);
    assert.equal(local.makePlayer('pond').max_think_minutes, 7);
    assert.deepEqual({ ...keys.resolve('local', 'qwen') }, qwenBefore);
    await run(['keys', 'auto', 'local@pond', 'on']);
    await run(['keys', 'set-url', 'local@pond', '--url', url]);
    for (const bad of ['http://pc.lake.ts.net:8443', 'http://100.64.1.2:8080', 'https://100.64.1.2:8443', 'https://example.com']) {
      assert.match((await run(['keys', 'set-url', 'local@pond', '--url', bad], '', false)).err, /tailnet/);
    }
    assert.equal(keys.resolve('local', 'pond').url, url);
    await run(['keys', 'rename', 'local', 'pond', 'claude'], '', false);
    // A new local endpoint, even the first, starts with auto-pick off until the owner turns it on.
    assert.equal(keys.resolve('local', 'qwen').auto, false);
    assert.match((await run(['keys', 'list', 'local'])).err, /local@qwen .*auto off.*\$0[\s\S]*local@pond .*auto on/);
    assert.match((await run(['players', 'list', 'local'])).err, /local:pond .*Pond.*ready/);
    const listed = (await run(['players', 'list', '--json'])).out;
    const pond = JSON.parse(listed).players.find(player => player.id === 'local:pond');
    assert.deepEqual([pond.kind, pond.state, pond.reason, pond.machine], ['local', 'ready', null, pond.machine]);
    assert.match(pond.machine, /^(?:this machine \(local\)|your PC \(tailnet-only\))$/);
    for (const hidden of [secret, url, new URL(url).host]) assert.ok(!listed.includes(hidden), 'the JSON list names an address or a key');
    for (const name of ['local', 'local@qwen']) {
      assert.match((await run(['keys', 'budget', name], '', false)).err, /Local players cost \$0 and do not use a budget/);
    }
    const fix = new RegExp('can only draft code.*Use ' + id + ' in a chat match, or use claude, codex or gemini to write code\\.');
    assert.match((await run(['--code', '--left', 'claude', '--right', id, 'Change it'], '', false)).err, fix);
    assert.match((await run(['--code', '--left', id, 'Change it'], '', false)).err, fix);
    assert.equal(require('../lib/roster').cheapSkip({ auto: true }, { code: true }),
      'local players can only play chat matches; use claude, codex or gemini to write code');
    const plan = JSON.parse((await run(['plan', '--players', id, '--json', 'Write a note'])).out);
    assert(plan.local_only && !plan.planner);
    assert.equal(plan.disclosures[0].local_only, true);
    assert(plan.notices.includes('Local-only run: Qwen runs on your PC ($0). Spar makes zero cloud model calls; outputs are recorded locally for replay and kept out of cloud sync.'));
    assert.equal(plan.disclosures[0].context_tokens, 262144);
    assert.equal(plan.disclosures[0].model_class, 'local_chat');
    assert.equal(plan.disclosures[0].session.max_slots, 1);
    assert.equal(plan.pieces[0].cost_estimate, 0);
    const root = path.join(home, '.spar/api-keys');
    const registry = path.join(root, 'registry.json');
    const saved = fs.readFileSync(registry, 'utf8');
    assert(!saved.includes(secret));
    const legacy = JSON.parse(saved);
    delete legacy.local.keys[0].maxMinutes;
    fs.writeFileSync(registry, JSON.stringify(legacy));
    assert.equal(local.makePlayer('qwen').max_minutes, 15);
    assert.equal(keys.resolve('local', 'qwen').maxMinutes, 15);
    assert.equal(keys.inventory('local')[0].max_minutes, 15);
    fs.writeFileSync(registry, saved);
    for (const key of JSON.parse(saved).local.keys) {
      const dir = path.join(root, key.ledgerDir);
      assert.deepEqual(fs.readdirSync(dir), ['secret']);
      if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'secret')).mode & 0o777, 0o600);
    }
    const before = state.requests;
    for (const edited of ['https://api.openai.com/v1', 'http://pc.lake.ts.net:8443', 'https://100.64.1.2:8443']) {
      fs.writeFileSync(registry, saved.replace(url, edited));
      assert.match((await run(['--left', id, '--turns', '1', 'Test'], '', false)).err, /tailnet/);
      assert.equal(state.requests, before);
    }
    fs.writeFileSync(registry, saved);
    // A renamed local player still answers to every name it had.
    assert.equal(keys.currentLocal('local:lake'), 'local:pond');
    assert.equal(keys.currentLocal('lake'), 'local:pond');
    for (const other of ['nobody', 'claude', null]) assert.equal(keys.currentLocal(other), other);
    assert.equal(local.makePlayer('lake').id, 'local:pond');
    assert.equal(runs.realPlayer(' LAKE '), 'local:pond');
    assert.match((await run(['keys', 'list', 'local'])).err, /local@pond .*old names: lake/);
    await run(['keys', 'set', 'local@lake', '--max-minutes', '10'], '', false);
    for (const name of ['local:lake', 'lake', 'pond']) {
      assert.match((await run(['--no-history', '--solo', name, 'Old name'])).out, /Blue Lake Supply/);
    }
    // cli() also asserts that the secret is nowhere in the output.
    const oldPlan = JSON.parse((await run(['plan', '--json', '--players', 'lake', 'Note'])).out);
    assert.equal(oldPlan.pieces[0].player, 'local:pond');
    assert.equal(require('../lib/plan').parsePrefer('writing=local:lake').player, 'local:pond');
    const addLimited = name => run(['players', 'add', 'local', name, '--url', url, '--model', name + '-model',
      '--context', '8192', '--from-file', file]);
    const removeLimited = name => run(['keys', 'remove', 'local', name, '--yes']);
    const oldNames = name => keys.inventory('local').find(key => key.alias === name).aliases;
    await addLimited('fir');
    await run(['keys', 'rename', 'local', 'fir', 'elm']);
    await run(['keys', 'rename', 'local', 'elm', 'fir']);
    assert.deepEqual(oldNames('fir'), ['elm']);
    await addLimited('elm');
    assert.equal(keys.currentLocal('elm'), 'local:elm');
    assert.deepEqual(oldNames('fir'), []);
    await removeLimited('elm');
    assert.equal(keys.currentLocal('elm'), 'elm');
    await removeLimited('fir');
    const damaged = saved.replace('"aliases":["lake"]', '"aliases":"lake"');
    assert.notEqual(damaged, saved);
    fs.writeFileSync(registry, damaged);
    assert.throws(() => keys.resolve('local', 'qwen'), /Invalid registry/);
    fs.writeFileSync(registry, saved);
    // Every request says who sends it, and a turn of a recorded match says which one.
    const last = () => state.headers.filter(entry => entry.path === '/v1/chat/completions').at(-1);
    await local.makePlayer('qwen').play({ prompt: 'Head', matchId: 'fixture-match' });
    assert.deepEqual([last().agent, last().session], [sentBy('chat'), 'fixture-match']);
    await local.makePlayer('qwen', { client: 'code' }).play({ prompt: 'Head' });
    assert.deepEqual([last().agent, last().session], [sentBy('code'), undefined]);
    const sent = state.headers.length;
    await run(['--no-history', '--solo', id, 'No saved id']);
    const unsaved = state.headers.slice(sent);
    assert(unsaved.some(entry => entry.path === '/v1/chat/completions'));
    assert(unsaved.every(entry => entry.agent === sentBy('chat') && entry.session === undefined));
    // A local player is never silently paired with a cloud player.
    const requests = state.requests;
    assert.match((await run(['--auto', '--left', id, '--turns', '2', 'Test'], '', false)).err, /Name the other player with --right/);
    assert.match((await run(['--auto', '--right', id, '--turns', '2', 'Test'], '', false)).err, /Name the other player with --left/);
    assert.equal(state.requests, requests);
    assert(!fs.existsSync(path.join(home, 'cloud-call')));
    ok('local key commands, model discovery, V1 plan, zero budget and edited registry refusal');
    {
      const draft = ['--code', '--auto', '--left', id, '--right', 'claude', '--write-scope', 'app.js', '--turns', '2', 'Edit'];
      const here = require('../lib/run').CODE_PLATFORMS.includes(process.platform);
      // Outside a repository a code match is refused before the local player is asked anything.
      const unasked = state.requests;
      const outside = await run(draft, '', false);
      assert.match(outside.err, here ? /Code matches need a git repository/ : /aren't supported on this platform/);
      assert.equal(state.requests, unasked, 'the local player was asked before the repository check');
      // A local draft with a named reviewer is not mistaken for a player that cannot edit files.
      const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'local-draft-'));
      // The match itself needs a home the agents cannot write, so not one under the temp folder.
      const own = fs.mkdtempSync(path.join(__dirname, '.home-local-draft-'));
      try {
        fs.cpSync(path.join(home, '.spar'), path.join(own, '.spar'), { recursive: true });
        // Key storage wants private folders, and a copy does not keep that.
        const lock = at => {
          const folder = fs.statSync(at).isDirectory();
          fs.chmodSync(at, folder ? 0o700 : 0o600);
          if (folder) for (const name of fs.readdirSync(at)) lock(path.join(at, name));
        };
        lock(path.join(own, '.spar'));
        // The reviewer needs a lockdown pass, the one the fake Claude CLI's version would have earned.
        fs.writeFileSync(path.join(own, '.spar', 'lockdown-probes.json'), JSON.stringify([{ provider: 'claude', passed: true,
          platform: process.platform, recipe: require('../lib/connector-recipes').recipes.claude.id, version: 'fake-claude test' }]), { mode: 0o600 });
        const git = (...args) => require('node:child_process').execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo });
        git('init', '-q');
        fs.writeFileSync(path.join(repo, 'app.js'), '1\n');
        git('add', '-A');
        git('commit', '-qm', 'start');
        const seated = await run(draft, '', false, { CWD: repo, HOME: own, USERPROFILE: own, FAKE_FAIL: '', FAKE_SIGNED_OUT: '', SPAR_MANAGED_PATHS: '' });
        assert.doesNotMatch(seated.err, /can't edit files|OpenRouter/);
        if (here) {
          assert.match(seated.err, /local players can only code in npm repos/);
          assert.deepEqual([state.headers.at(-1).path, state.headers.at(-1).agent], ['/v1/models', sentBy('code')]);
          fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'lake', version: '1.0.0', scripts: { test: 'node -e 0' } }, null, 2) + '\n');
          git('add', '-A');
          git('commit', '-qm', 'tests');
          const { createHash } = require('node:crypto');
          const sha = value => createHash('sha256').update(value).digest('hex');
          const line = path.join(own, '.spar', 'api-keys', 'local-slots', sha(url));
          fs.rmSync(line, { recursive: true, force: true });
          fs.mkdirSync(line, { recursive: true, mode: 0o700 });
          fs.writeFileSync(path.join(line, '1-lake.json'), JSON.stringify({ pid: process.pid, boot: Date.now() - os.uptime() * 1000, host_hash: sha(os.hostname()), token: 'lake', acquired_at: Date.now(), heartbeat_at: Date.now(), queue_class: 'person', queued_at: Date.now() }, null, 2) + '\n');
          let child;
          let ended;
          const coded = cli(own, draft, '', false, { onChild: c => { child = c; }, CWD: repo, FAKE_FAIL: '', FAKE_SIGNED_OUT: '', SPAR_MANAGED_PATHS: '', SPAR_QUEUE_CLASS: 'factory' });
          coded.then(result => { ended = result; });
          const deadline = Date.now() + 60000;
          while (Date.now() < deadline) {
            if (ended) break;
            let names = [];
            try { names = fs.readdirSync(line).filter(name => /^\d+-.*\.json$/.test(name)); } catch {}
            if (names.length >= 2) break;
            await require('node:timers/promises').setTimeout(10);
          }
          assert(!ended, ended?.err);
          const names = fs.readdirSync(line).filter(name => /^\d+-.*\.json$/.test(name) && name !== '1-lake.json');
          assert.equal(names.length, 1);
          assert.equal(JSON.parse(fs.readFileSync(path.join(line, names[0]), 'utf8')).queue_class, 'factory');
          child.kill('SIGTERM');
          await coded;
        }
      } finally {
        fs.rmSync(repo, { recursive: true, force: true });
        fs.rmSync(own, { recursive: true, force: true });
      }
      ok('a local draft reaches the match, and outside a repository the local player is never asked');
    }
    {
      // Two local players and input that never ends: named after a few seconds, then refused.
      const waited = await run(['--players', 'local:qwen,local:pond', '--no-history', 'Private note'], '', false,
        { OPEN_STDIN: '1', NODE_OPTIONS: '--require ' + JSON.stringify(path.join(__dirname, 'fakes', 'short-wait.js')) });
      assert.equal(waited.status, 2, waited.err);
      assert.match(waited.err, /Still getting ready: waiting for piped input to end/);
      assert.match(waited.err, /Nothing was sent/);
      const held = path.join(home, '.gemini/antigravity-cli/agy-launcher.lock');
      const match = 'cf66acb7-9639-48f6-851f-57346ec721a9';
      fs.mkdirSync(path.dirname(held), { recursive: true });
      try {
        fs.writeFileSync(held, JSON.stringify({ pid: process.pid, estimated: true, start: 'live', match_id: match }));
        const one = await run(['--auto', '--no-history', '--left', id, '--right', 'gemini', '--turns', '1', 'Test']);
        assert.match(one.err, /was not checked because it gets no turn/);
        assert.doesNotMatch(one.err, /waiting for Gemini/);
        const two = ['--auto', '--no-history', '--left', id, '--right', 'gemini', '--turns', '2', '--no-wait-for-busy', 'Test'];
        const busy = await run(two, '', false);
        assert(busy.err.includes(match) && busy.err.includes('Held by process ' + process.pid), busy.err);
        fs.writeFileSync(held, 'broken');
        assert.match((await run(two, '', false)).err, /names no process/);
      } finally { fs.rmSync(held, { force: true }); }
      ok('an unused Gemini is not waited for, and a busy one names the process that holds it');
    }
    assert.deepEqual(runs.redactKeyInput([secret]), ['[redacted]']);
    const agent = local.makePlayer('qwen');
    assert.deepEqual(agent.inputs, { text: true, images: false });
    assert.equal(agent.noWeb, true);
    assert.deepEqual(runs.runBilling([agent]), ['local']);
    assert(!JSON.stringify(agent).includes(url));
    // A match is local-only only when every seated player is local, whatever the caller says.
    const seat = extra => require('../lib/hub/matches').startMatch({ files: [], models: {}, efforts: {}, left: id, right: 'local:pond',
      localAgents: { [id]: agent, 'local:pond': local.makePlayer('pond') }, localOnly: true, ...extra }, 'Task', false);
    assert.equal(seat({ localOnly: false, web: true }).local_only, true);
    assert.equal(seat({ web: true }).web, false);
    for (const extra of [{}, { p3: id }, { p3: id, p4: 'local:pond' }]) {
      assert.equal(seat(extra).local_only, true);
      assert.equal(seat(extra).billing, 'local');
    }
    for (const extra of [{ p3: 'claude' }, { p4: 'codex' }, { p3: id, p4: 'claude' }, { right: 'claude' }, { left: 'claude' }]) {
      const record = seat(extra);
      assert.equal(record.local_only, false);
      assert(!('billing' in record) && !('cost_usd' in record));
    }
    const sample = path.join(root, 'local-slots', require('node:crypto').createHash('sha256').update(url).digest('hex'), 'speed');
    fs.rmSync(sample, { force: true });
    options.timings = { prompt_n: 256, prompt_per_second: 0.1, predicted_per_second: 9000 };
    await agent.play({ prompt: 'Clamp' });
    assert.deepEqual(JSON.parse(fs.readFileSync(sample)), { prompt: 0.5, output: 5000 });
    fs.rmSync(sample);
    const long = '湖'.repeat(21000);
    const slow = agent.estimate(Buffer.byteLength(long));
    assert.match(slow.warning, /about 21k tokens; Qwen may need about 19 min \(estimated\)/);
    assert.match(slow.warning, /spar keys set local@qwen --max-minutes 19/);
    const posts = state.posts;
    await assert.rejects(agent.play({ prompt: long, autoPicked: true }), { code: 'local_slow' });
    assert.equal(state.posts, posts);
    options.timings = { prompt_n: 300, prompt_per_second: 1, predicted_per_second: 8 };
    const warnings = [];
    await agent.play({ prompt: long, onWarning: warning => {
      assert.equal(state.posts, posts);
      warnings.push(warning);
    } });
    assert.equal(warnings.length, 1);
    assert.equal(state.posts, posts + 1);
    delete options.timings;
    assert.deepEqual(JSON.parse(fs.readFileSync(sample)), { prompt: 1, output: 8 });
    if (process.platform !== 'win32') assert.equal(fs.statSync(sample).mode & 0o777, 0o600);
    assert.equal(local.makePlayer('pond').estimate(3000).reason, 'prompt likely too slow (about 18 min)');
    const large = 'Review ' + 'blue lake '.repeat(400);
    const skipped = await run(['plan', '--json', large + ' privately'], '', true, {
      SPAR_HUB_DIR: path.join(home, 'warning-hub'),
      FAKE_REPLY: '<answer>[{"title":"Review a note","type":"review","size":"small"}]</answer>', FAKE_PASS_AT: '99', FAKE_FAIL: '',
    });
    assert.match(skipped.out, /skipped: Pond, prompt likely too slow/);
    assert.equal(state.posts, posts + 1);
    options.timings = { prompt_n: 255, prompt_per_second: 100, predicted_per_second: 18 };
    await agent.play({ prompt: 'Tiny', localLimits: { total: 2000 } });
    assert.equal(state.chats.at(-1).max_tokens, 512);
    assert.deepEqual(JSON.parse(fs.readFileSync(sample)), { prompt: 1, output: 11 });
    options.timings = { prompt_n: 256, prompt_ms: 12800, predicted_per_second: 21 };
    const named = await run(['--left', id, '--turns', '1', large], '', true, { SPAR_HUB_DIR: path.join(home, 'warning-hub') });
    assert.match(named.err, /Qwen may need about .*longer than its 15 min limit/);
    delete options.timings;
    assert.equal(state.posts, posts + 3);
    assert.equal(state.chats.at(-1).max_tokens, 12375);
    const rates = JSON.parse(fs.readFileSync(sample));
    assert.deepEqual(rates, { prompt: 6.7, output: 14 });
    assert.equal(agent.estimate(3000), null);
    ok('local speed from timings and usage, private shared estimates, named warning and automatic skip');
    // An old or damaged speed file is cleaned on read: bad rates are unknown, odd ones are clamped.
    const good = fs.readFileSync(sample, 'utf8');
    for (const text of ['{"output":1e300}', '{"output":1e999}', '{"output":-1}', '{"prompt":"x"}', '{"prompt":"x","output":"y"}',
      '{"prompt":-5}', '[1,2]', 'null', 'not json {']) {
      fs.writeFileSync(sample, text);
      const rates = require('../lib/local-slot').speed(url);
      for (const field of ['prompt', 'output']) assert(rates?.[field] === undefined || rates[field] >= 0.5 && rates[field] <= 5000, text);
      assert.equal(agent.estimate(3000), null, text);
      await agent.play({ prompt: 'Bad speed', autoPicked: true });
      const cap = state.chats.at(-1).max_tokens;
      assert(Number.isInteger(cap) && cap >= 512 && cap <= 65536, text + ' gave ' + cap);
    }
    fs.writeFileSync(sample, '{"output":1e300}');
    await agent.play({ prompt: 'Huge rate' });
    assert.equal(state.chats.at(-1).max_tokens, 65536);
    // A rate below the floor is raised to it, so its forecast matches the floor's.
    fs.writeFileSync(sample, '{"prompt":0.0001}');
    const floored = agent.estimate(3000);
    fs.writeFileSync(sample, '{"prompt":0.5}');
    assert.deepEqual(floored, agent.estimate(3000));
    assert.match(floored.reason, /about \d{1,3} min/);
    // A new sample is clamped before it is averaged into the old rate.
    fs.writeFileSync(sample, '{"output":1}');
    options.timings = { predicted_per_second: 9000 };
    await agent.play({ prompt: 'Fast sample' });
    delete options.timings;
    assert(Math.abs(JSON.parse(fs.readFileSync(sample)).output - (1 + 0.3 * (5000 - 1))) < 1e-6);
    fs.writeFileSync(sample, good);
    ok('a damaged or extreme local speed file never sets max_tokens or a forecast, and samples are clamped first');
    const chunks = [];
    options.parts = ['Blue ', secret.slice(0, 9), secret.slice(9), ' Lake'];
    const first = await agent.play({ prompt: 'Note ' + secret, onText: text => chunks.push(text) });
    assert.equal(first.text, 'Blue [redacted] Lake');
    assert(chunks.includes('Blue ') && !chunks.some(text => text.includes(secret.slice(0, 9))));
    delete options.parts;
    await agent.play({ prompt: 'Continue', resume: first.session });
    assert.equal(state.chats.at(-1).messages.length, 4);
    await agent.play({ prompt: 'Separate session' });
    await agent.play({ prompt: 'Third', resume: first.session });
    assert.equal(state.chats.at(-1).messages.length, 6);
    assert(!JSON.stringify(state.chats.at(-1)).includes('Separate session'));
    const changed = saved.replace(url, 'http://127.0.0.1:12345');
    fs.writeFileSync(registry, changed);
    await assert.rejects(agent.play({ prompt: 'Do not send' }), /changed/);
    fs.writeFileSync(registry, saved);
    for (const [name, value, pattern] of [['redirect', url + '/health', /redirect/], ['secret', 'different', /rejected/],
      ['error', true, /incomplete/], ['truncated', true, /incomplete/], ['length', true, /model limit.*tokens.*--max-minutes/], ['drop', true, /unreachable/]]) {
      const count = state.requests;
      options[name] = value;
      await assert.rejects(agent.play({ prompt: 'Test' }), pattern);
      assert.equal(state.requests, count + 1);
      delete options[name];
      options.secret = secret;
    }
    // Alone, the text before the limit is printed in both modes, and the exit code says it was cut off.
    options.length = true;
    for (const [flags, out] of [[[], 'Blue Lake Supply\n'], [['--stream'], 'Blue Lake Supply']]) {
      const cut = await run(['--no-history', '--solo', id, ...flags, 'Cut note'], '', false);
      assert.deepEqual([cut.out, cut.status], [out, 43], cut.err);
      assert.match(cut.err, /model limit[\s\S]*not complete/);
    }
    delete options.length;
    await effortTests({ agent, run, options, state });
    ok('authenticated SSE, split secrets, slow first byte, history, redirects and interrupted replies');
    // The terminal deadline never counts a local turn's wait for the local server: a turn that waits
    // longer than the deadline for its first byte still succeeds.
    options.prefill = 1500;
    const waited = await require('../lib/match').play({
      task: 'Local wait', left: id, right: id, leftAgent: agent, rightAgent: agent, web: false, code: false,
      interactive: false, auto: true, turns: 1, models: {}, efforts: {}, noHistory: true, quiet: true, noAnim: true,
      cwd: home, turnDeadlineMs: 300,
    });
    options.prefill = 40;
    assert.equal(waited.turns, 1);
    assert.match(waited.answer, /Blue Lake Supply/);
    assert.equal(waited.log[0].truncated, undefined);
    ok('a local turn that waits longer than the terminal deadline still succeeds');
    await queueTests({ agent, run, options, state, root, url, ok, home });
    await reachability(agent, state, run, ok);
    for (const route of ['/v1/models', '/health']) {
      const checks = state.headers.filter(entry => entry.path === route);
      assert(checks.length, route);
      assert(checks.every(entry => entry.agent?.startsWith(`spar/${version} (`) && entry.session === undefined), route);
    }
    if (sqlite) {
      await replay(home, run, ok, state);
      await connectors(ok);
    } else {
      await run(['--left', id, '--turns', '1', 'Private note']);
      const pending = path.join(home, '.spar/history-pending');
      assert(fs.readdirSync(pending).some(name => fs.readFileSync(path.join(pending, name), 'utf8').includes('"local_only":true')));
    }
    await terminalRoster(run, ok, home, sqlite);
    assert.match((await run(['players', 'list'])).err, /local:qwen .*ready/);
    assert.match((await run(['doctor'])).err, /local:qwen .*ready/);
    const remove = ['keys', 'remove', 'local', 'pond'];
    assert.match((await run(remove, '', false)).err, /--yes/);
    await run([...remove, '--yes', '--yes'], '', false);
    assert.match((await run([...remove, '--yes'])).err.trim(), /^Warning:.*local@pond.*$/);
    assert.equal(keys.inventory('local').length, 1);
    assert.deepEqual(fs.readdirSync(path.join(root, keys.resolve('local', 'qwen').ledgerDir)), ['secret']);
    server.close();
    await assert.rejects(agent.probe(), /unreachable/);
    assert.match((await run(['--left', id, '--turns', '1', 'Test'], '', false)).err, /unreachable/);
    ok('local doctor, confirmed removal and offline refusal');
  } finally {
    if (server.listening) server.close();
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
};
