'use strict';

// UNUSED-PLAYER-GATE and SOLO-START in the terminal: a player that gets no turn never stops a match, and
// spar --solo runs one player alone. The connector half is test/fakes/unused-connector.js.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const init = { type: 'system', subtype: 'init', session_id: 'sess-solo', tools: [], mcp_servers: [] };
const says = text => ({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
const stops = reason => ({ type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: reason } } });
const tool = { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'look', name: 'Read', input: {} }] } };
const block = text => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
const broke = result => ({ type: 'result', subtype: 'success', is_error: true, session_id: 'sess-solo', result });
const done = result => ({ type: 'result', subtype: 'success', session_id: 'sess-solo', result });
const live = (events, more) => ({ FAKE_LIVE: JSON.stringify({ events, ...more }) });
const calls = result => result.log.split('\n').filter(Boolean);
const silent = /was not checked because it gets no turn/g;

module.exports = async function testUnusedPlayer(ok, run, { sqlite, code, claudeConfig }) {
  writer(ok);
  await localLimit(ok);
  await limitBeatsCut(ok);
  await standby(ok);
  const home = fs.mkdtempSync(path.join(__dirname, '.home-unused-'));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-unused-'));
  const env = { HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'), SPAR_HUB_DIR: path.join(home, 'hub') };
  const start = (args, extra = {}, options = {}) => run(args, { ...options, env: { ...env, ...extra } });
  try {
    fs.mkdirSync(env.CODEX_HOME, { recursive: true });
    require('./private-folder')(path.join(home, '.spar'));
    unused(ok, start, home);
    if (code) unusedCode(ok, start, work);
    planner(ok, start);
    refusals(ok, start);
    alone(ok, start, { home, work, sqlite });
    promptTooLong(ok, start);
    streaming(ok, start, sqlite, env.SPAR_HUB_DIR);
    caller(ok, start);
    await require('./output-watch')(ok, work);
    await closed(ok, start, { env, claudeConfig, work });
    await ended(ok, { env, claudeConfig, work, sqlite });
  } finally {
    for (const dir of [home, work]) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
};

// A player error is named from what the player reported, never from events that hold paths and its own text.
function promptTooLong(ok, start) {
  const events = [{ ...init, cwd: '/work/auth-service' }];
  const solo = result => start(['--solo', 'claude', 'Name a boat'], live([...events, result], { code: 1 }));
  for (const result of [broke('Prompt is too long'), { ...broke(''), api_error: 'prompt_too_long' }]) {
    const long = solo(result);
    assert.deepEqual([long.status, long.stdout], [1, ''], long.stderr);
    assert.match(long.stderr, /prompt is too long for its model/);
    assert.doesNotMatch(long.stderr, /sign-in on this computer|"type":/);
  }
  const busy = solo(broke('Overloaded'));
  assert.match(busy.stderr, /stopped with an error \(exit 1\)/);
  assert.match(busy.stderr, /Overloaded/);
  assert.doesNotMatch(busy.stderr, /sign-in on this computer|"type":/);
  const codex = start(['--solo', 'codex', '--no-web', 'Name a boat'], live([
    { type: 'thread.started', thread_id: 'thread-solo' },
    { type: 'item.completed', item: { type: 'agent_message', text: 'I read src/author.js' } },
    { type: 'turn.failed', error: { message: 'Codex ran out of room in the model\'s context window.' } }], { code: 1 }));
  assert.match(codex.stderr, /prompt is too long for its model/, codex.stderr);
  assert.doesNotMatch(codex.stderr, /sign-in on this computer|"type":/);
  const match = start(['--auto', '--turns', '1', '--players', 'claude,codex', 'x'], live([init, broke('Prompt is too long')]));
  assert.deepEqual([match.status, match.stdout], [1, ''], match.stderr);
  assert.match(match.stderr, /prompt is too long for its model/);
  const signedOut = solo(broke('Not logged in · Please run /login'));
  assert.match(signedOut.stderr, /sign-in on this computer has expired or is missing\. Run: claude auth login/);
  ok('a prompt that is too long is named so, never as a sign-in problem, alone and in a match');
}

// A limit or a paid stop is the cause also after some text, on every way a turn can end.
async function limitBeatsCut(ok) {
  const { play } = require('../lib/match');
  const { soloAnswer } = require('../lib/solo-stream');
  const fails = flags => async ({ onText }) => { onText('Half'); throw Object.assign(new Error('Stopped'), flags, { partialText: 'Half' }); };
  const late = flags => async ({ onText, signal }) => {
    onText('Half');
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    throw Object.assign(new Error('Stopped'), flags, { partialText: 'Half' });
  };
  const silent = flags => async ({ signal }) => {
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    throw Object.assign(new Error('Stopped'), flags);
  };
  for (const [name, turn, cause] of [['an overage', fails({ overage: true }), 'limit'],
    ['a spent budget', fails({ budgetUnavailable: true }), 'limit'],
    ['another failure', fails({}), 'cut_off'],
    ['a limit at the deadline', late({ usageLimit: true }), 'limit'],
    ['the deadline alone', late({}), 'cut_off'],
    ['a limit at the deadline without text', silent({ usageLimit: true }), 'limit'],
    ['a limit reported with a complete answer', async () => ({ text: 'Full', limited: true }), undefined],
    ['a paid stop of a cut reply', async () => ({ text: 'Half', cutShort: true, paidStop: 'Paid stop.' }), 'limit']]) {
    for (const stream of [false, true]) {
      const player = { id: 'claude', name: 'Claude', bin: 'claude', play: turn };
      const result = await play({ task: 'Name a boat', materials: [], left: 'claude', right: 'claude', leftAgent: player, rightAgent: player,
        turns: 1, solo: true, stream, answer: soloAnswer(stream ? () => {} : undefined), web: false, models: {}, efforts: {}, user: 'the user',
        cwd: os.tmpdir(), noHistory: true, quiet: true, turnDeadlineMs: 100 });
      assert.equal(result.cause, cause, name + (stream ? ' with --stream' : ''));
    }
  }
  ok('a limit or a paid stop is named as the cause also after some text');
}

async function localLimit(ok) {
  const { play } = require('../lib/match');
  const { soloAnswer } = require('../lib/solo-stream');
  for (const stream of [false, true]) {
    let printed = '';
    const answer = soloAnswer(stream ? text => { printed += text; } : undefined);
    const pond = { id: 'local:pond', name: 'Pond', kind: 'local', runs_on: 'your PC', api: true, color: 'blue', play: async ({ onText }) => {
      // The redactor held back "lake" because a key starts with those letters.
      onText('Blue ');
      throw Object.assign(new Error('Model limit'), { local: true, code: 'local_length', partialText: 'Blue lake' });
    } };
    const result = await play({ task: 'Name a boat', materials: [], left: pond.id, right: pond.id, leftAgent: pond, rightAgent: pond,
      turns: 1, solo: true, stream, answer, web: false, models: {}, efforts: {}, user: 'the user', cwd: os.tmpdir(), noHistory: true, quiet: true });
    assert.deepEqual([stream ? printed : answer.text(), result.cause], ['Blue lake', 'cut_off']);
  }
  ok('a local length limit releases the last safe letters in both solo output modes');
}

function writer(ok) {
  const { soloAnswer } = require('../lib/solo-stream');
  // After a tool, a last message that came without deltas is new, also when an earlier one reads much the same.
  // A fallback, such as the text kept after a timeout, only repeats what is out.
  for (const [first, reply, fallback, saved] of [['A B', 'AB', false, 'A B\n\nAB'], ['Yes', 'Yes', false, 'Yes\n\nYes'],
    ['A B', 'AB', true, 'A B'], ['Yes', 'Yes', true, 'Yes']]) {
    const answer = soloAnswer();
    answer.push(first);
    answer.boundary();
    assert.equal(answer.finish(reply, fallback), saved, `${first} then ${reply}, fallback ${fallback}`);
  }
  const collect = (pushes, reply, fallback) => {
    const out = [];
    const answer = soloAnswer(text => out.push(text));
    for (const text of pushes) if (text === tool) answer.boundary(); else answer.push(text);
    const saved = answer.finish(reply, fallback);
    assert.equal(out.join(''), saved, 'what is printed is what is saved');
    return saved;
  };
  assert.equal(collect(['Blue', 'Blue ', 'Blue lake'], 'Blue lake'), 'Blue lake');
  assert.equal(collect([], 'Blue lake'), 'Blue lake');
  assert.equal(collect(['Looking.', 'Blue'], 'Blue lake'), 'Looking.\n\nBlue lake');
  assert.equal(collect(['Blue\u001b[2J\u0007 lake\r\n\tend'], 'Blue\u001b[2J\u0007 lake\r\n\tend'), 'Blue[2J lake\n\tend');
  assert.equal(collect(['Hi \ud83d', 'Hi 😀'], 'Hi 😀'), 'Hi 😀');
  assert.equal(collect(['Same text'], 'Same text\n'), 'Same text');
  // After a tool the text is new, even when it repeats what came before. Without one it is not.
  assert.equal(collect(['The boat is Blue', tool], 'Blue'), 'The boat is Blue\n\nBlue');
  assert.equal(collect(['The boat is Blue', tool, 'Blue'], 'Blue'), 'The boat is Blue\n\nBlue');
  assert.equal(collect(['Blue', tool, 'Blue', 'Blue lake'], 'Blue lake'), 'Blue\n\nBlue lake');
  assert.equal(collect(['The boat is Blue'], 'Blue'), 'The boat is Blue');
  // A fallback text that is out already is not printed again: an earlier message, or a shorter part of this one.
  assert.equal(collect(['Found it.', tool, 'Blue'], 'Found it.', true), 'Found it.\n\nBlue');
  assert.equal(collect(['Found it.', tool], 'Found it.', true), 'Found it.');
  assert.equal(collect(['Blue lake'], 'Blue', true), 'Blue lake');
  ok('a solo answer is only appended to, never repeated, without control characters, and equals the saved text');
}

// Chat, one turn, an opener spar picked on its own: the other seat is checked right before it serves.
async function standby(ok) {
  const { play } = require('../lib/match');
  const match = async ({ gone, problem }) => {
    const order = [];
    const seat = (id, name, extra) => ({ id, name, api: true, color: 'blue', ...extra });
    const L = seat('local:pond', 'Pond', { kind: 'local', autoPicked: true, runs_on: 'your PC', play: async () => {
      order.push('pond');
      if (gone) throw Object.assign(new Error('gone'), { code: 'local_unreachable' });
      return { text: '<answer>Green boat</answer>', session: 'one' };
    } });
    const R = seat('codex', 'Codex', { play: async () => {
      order.push('codex');
      return { text: '<answer>Blue boat</answer>', session: 'two' };
    } });
    const result = await play({ task: 'Name a boat', materials: [], left: L.id, right: R.id, leftAgent: L, rightAgent: R,
      turns: 1, web: false, models: {}, efforts: {}, user: 'the user', cwd: os.tmpdir(), noHistory: true, quiet: true,
      checkPlayer: async agent => { order.push('check ' + agent.id); return problem; } });
    return { order, result };
  };
  const steps = await match({ gone: true });
  assert.deepEqual(steps.order, ['pond', 'check codex', 'codex']);
  assert.equal(steps.result.turns, 1);
  assert.deepEqual(steps.result.unchecked, []);
  const refused = await match({ gone: true, problem: 'signed_out:codex' });
  assert.deepEqual(refused.order, ['pond', 'check codex']);
  assert.equal(refused.result.turns, 0);
  assert.equal(refused.result.ended, 'error');
  const spared = await match({ gone: false });
  assert.deepEqual(spared.order, ['pond']);
  assert.deepEqual(spared.result.unchecked.map(agent => agent.id), ['codex']);
  ok('a player that only steps in is checked right before its first turn, and not at all when it is not needed');
}

function unused(ok, start, home) {
  const once = (args, extra) => {
    const result = start([...args, '--auto', '--turns', '1', 'Name a boat'], extra);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(calls(result).length, 1, result.log);
    assert.match(result.log, new RegExp('^' + args[1] + ' '));
    assert.equal(result.stderr.match(silent)?.length, 1, result.stderr);
  };
  for (const [right, extra] of [
    ['codex', { FAKE_SIGNED_OUT: 'codex' }],
    ['codex:missing-blue', {}],
    ['codex@ghost', {}],
    ['gemini', { FAKE_SIGNED_OUT: 'agy' }],
    ['gemini:missing-blue', {}],
    ['openrouter:blue/lake', { OPENROUTER_API_KEY: '' }],
    ['anthropic:claude-fable-5-2', {}],
  ]) once(['--left', 'claude', '--right', right], extra);
  const { seed } = require('./weekly');
  seed(home, 85);
  once(['--left', 'codex', '--right', 'claude'], {});
  fs.unlinkSync(path.join(home, '.spar', 'usage.json'));
  // Another account is at its weekly limit and the default Claude is not: nobody has to be replaced.
  seed(home, 85, 'claude@work');
  const free = start(['--auto', '--turns', '1', 'Name a boat'], { FAKE_CLAUDE_ORG: 'green-lake' });
  assert.equal(free.status, 0, free.stderr);
  assert.match(free.log, /^claude /);
  assert.doesNotMatch(fs.readFileSync(path.join(free.state, 'status.log'), 'utf8'), /^codex /m, 'the idle player was checked');
  fs.unlinkSync(path.join(home, '.spar', 'usage.json'));
  // With a second turn the same player plays, so it is checked before anything starts.
  for (const [flags, extra] of [[['--right', 'codex'], { FAKE_SIGNED_OUT: 'codex' }], [['--right', 'codex@ghost'], {}]]) {
    const refused = start(['--left', 'claude', ...flags, '--auto', '--turns', '2', 'Name a boat'], extra);
    assert.notEqual(refused.status, 0);
    assert.equal(refused.log, '', refused.log);
  }
  // The player that plays is still checked.
  const first = start(['--left', 'claude', '--right', 'codex', '--auto', '--turns', '1', 'Name a boat'], { FAKE_SIGNED_OUT: 'claude' });
  assert.equal(first.status, 1);
  assert.equal(first.log, '');
  ok('a player without a turn never stops a chat match, and one line says it was not checked');
}

function unusedCode(ok, start, work) {
  const cwd = path.join(work, 'repo');
  fs.mkdirSync(cwd);
  const git = args => assert.equal(spawnSync('git', args, { cwd, encoding: 'utf8' }).status, 0);
  git(['init', '-q']);
  git(['-c', 'user.name=test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-qm', 'start']);
  const match = turns => start(['--code', '--auto', '--left', 'claude', '--right', 'codex', '--turns', turns, 'edit code'],
    { FAKE_SIGNED_OUT: 'codex' }, { cwd });
  const reviewed = match('2');
  assert.equal(reviewed.status, 1);
  assert.equal(reviewed.log, '');
  const result = match('1');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(calls(result).length, 1, result.log);
  assert.equal(result.stderr.match(silent)?.length, 1, result.stderr);
  const same = start(['--code', '--auto', '--left', 'claude', '--right', 'claude', '--turns', '1', 'edit code'], {}, { cwd });
  assert.equal(same.status, 1, 'one account on both sides stays refused');
  assert.equal(same.log, '');
  ok('a reviewer without a turn never stops a code match, and one with a turn is checked first');
}

function planner(ok, start) {
  const result = start(['plan', '--players', 'claude,codex:missing-blue', '--planner', 'claude', '--json', 'Write a note'], {
    FAKE_REPLY: JSON.stringify([{ title: 'Write a note', type: 'writing', size: 'small', depends: [] }]), FAKE_NO_MODEL: '1' }, { history: true });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.log, /^codex /m);
  assert.match(result.log, /^claude /m);
  const bad = start(['plan', '--players', 'claude,codex:missing-blue', '--planner', 'codex', '--json', 'Write a note'], { FAKE_NO_MODEL: '1' }, { history: true });
  assert.notEqual(bad.status, 0, 'the model of the planner is checked');
  // The same when two seats share one account and when a wish names the provider of a seat. With
  // FAKE_NO_MODEL every model check fails, so a plan that works made none.
  const task = [{ title: 'Write a note', type: 'writing', size: 'small', depends: [] }];
  for (const args of [['--players', 'codex:blue-one,codex:missing-blue'],
    ['--players', 'claude,codex:missing-blue', '--prefer', 'review=codex:missing-blue'],
    ['--players', 'claude,codex:missing-blue', '--prefer', 'avoid=codex:blue-two']]) {
    const plan = start(['plan', ...args, '--planner', 'claude', '--json', 'Write a note'],
      { FAKE_REPLY: JSON.stringify(task), FAKE_NO_MODEL: '1' }, { history: true });
    assert.equal(plan.status, 0, args + ': ' + plan.stderr);
    assert.doesNotMatch(plan.log, /^codex /m);
    assert.doesNotMatch(plan.stderr, /The model check uses/);
  }
  // Without --planner, only the seat that spar picks as the planner is checked.
  const picked = start(['plan', '--players', 'claude:blue-one,claude:missing-blue', '--json', 'Write a note'],
    { FAKE_REPLY: JSON.stringify(task) }, { history: true });
  assert.equal(picked.status, 0, picked.stderr);
  assert.equal(picked.stderr.match(/The model check uses/g)?.length, 1, picked.stderr);
  // The match itself checks the model before anybody gets the question.
  for (const players of ['codex:blue-one,codex:missing-blue', 'claude,codex:missing-blue']) {
    const match = start(['--auto', '--turns', '2', '--players', players, 'Name a boat']);
    assert.equal(match.status, 1, match.stderr);
    assert.match(match.stderr, /Unknown model missing-blue/);
    assert.ok(!fs.existsSync(path.join(match.state, 'prompt-1.md')), players);
  }
  ok('spar plan checks the model of the planner only');
}

function refusals(ok, start) {
  for (const [flags, name] of [
    [['--left', 'codex'], '--left'], [['-r', 'codex'], '--right'], [['--players', 'claude,codex'], '--players'],
    [['--turns', '2'], '--turns above 1'], [['--auto'], '--auto'], [['--code'], '--code'], [['--swap'], '--swap'],
  ]) {
    const result = start(['--solo', 'claude', ...flags, 'Name a boat']);
    assert.equal(result.status, 2, result.stderr);
    assert.ok(result.stderr.includes('cannot be used with ' + name), result.stderr);
    assert.equal(result.stdout + result.log, '');
  }
  for (const [args, message, status = 2] of [[['--stream'], /--stream needs --solo/], [['--solo', 'claude,codex'], /one player/],
    [['--solo', 'no such player'], /Invalid --solo/, 42]]) {
    const result = start([...args, 'Name a boat']);
    assert.equal(result.status, status, result.stderr);
    assert.match(result.stderr, message);
    assert.equal(result.stdout + result.log, '');
  }
  ok('--solo gives a plain error for every option that needs a second player, more turns or code');
}

function alone(ok, start, { home, work, sqlite }) {
  const reply = live([init, says('Blue '), says('lake'), stops('end_turn'), done('Blue lake')]);
  const file = path.join(work, 'note.txt');
  fs.writeFileSync(file, 'The boat is wooden.');
  const result = start(['--solo', 'claude', '--no-web', '-f', file, 'Name a boat'], { ...reply, FAKE_SIGNED_OUT: 'codex' }, { history: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'Blue lake\n');
  assert.equal(calls(result).length, 1);
  assert.doesNotMatch(result.log, /WebSearch/);
  assert.match(result.prompt(1), /The boat is wooden/);
  assert.doesNotMatch(result.prompt(1), /sparring|<answer>/);
  assert.match(result.stderr, /Nobody checks this answer/);
  assert.doesNotMatch(result.stderr, /was not checked because/);
  if (sqlite) {
    const db = require('../lib/hub/store').openHub(path.join(home, 'hub'));
    try {
      const row = db.prepare('SELECT raw_json FROM matches ORDER BY rowid DESC LIMIT 1').get();
      const record = require('../lib/hub/matches').matchDetails(db, row, -1, 0, false);
      assert.equal(record.solo, true);
      assert.deepEqual(record.players.map(player => player.id), ['claude']);
      assert.ok(record.notices.some(line => line.includes('Nobody checks this answer')));
      assert.equal(record.turns[0].attempts[0].reply, 'Blue lake');
    } finally { db.close(); }
  }
  // The whole text is the question, also when it is a command word or close to one.
  for (const words of [['doctor'], ['statsu'], ['player', 'list']]) {
    const asked = start(['--solo', 'claude', ...words], reply);
    assert.equal(asked.status, 0, words + ': ' + asked.stderr);
    assert.equal(asked.stdout, 'Blue lake\n');
    assert.ok(asked.prompt(1).includes(words.join(' ')), words.join(' '));
    assert.doesNotMatch(asked.stderr, /Did you mean/);
  }
  const model = start(['--solo', 'claude:blue-model', 'Name a boat'], reply);
  assert.equal(model.status, 0, model.stderr);
  assert.match(model.log, /blue-model/);
  if (process.platform === 'darwin' || process.platform === 'win32') {
    for (const name of ['profiles', 'profiles/claude-work']) require('./private-folder')(path.join(home, '.spar', name));
    const account = start(['--solo', 'claude@work', 'Name a boat'], reply);
    assert.equal(account.status, 0, account.stderr);
    assert.equal(account.stdout, 'Blue lake\n');
  }
  // Every way to end without a complete answer has its own reason and an exit code that is not 0.
  const reject = { type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } };
  for (const [name, status, extra, stdout, reason] of [
    ['a limit known from its text only', 1, { FAKE_FAIL: 'claude' }, '', /usage limit/],
    ['a limit', 40, live([init, reject], { code: 1 }), '', /stopped with an error/],
    ['a lost sign-in', 41, { FAKE_SIGNED_OUT: 'claude' }, '', /isn't signed in/],
    ['an empty answer', 1, live([init, done('')]), '', /gave no answer/],
    ['an error result after real text', 43, live([init, says('Real answer'), broke('Request failed')]), 'Real answer\n', /error.*not complete/is],
    ['an error result after a tool', 43, live([init, says('Found it'), tool, broke('Request failed')]), 'Found it\n', /error.*not complete/is],
    ['a refused result', 1, live([init, { ...done('Declined'), is_error: true }]), '', /reported an error[^]*Declined/],
    ['a refused result after a refused plan', 40, live([init, reject, { ...done('Declined'), is_error: true }]), '', /reported an error[^]*Declined/],
    ['a refused plan and an error result after real text', 40, live([init, reject, says('Real answer'), broke('Request failed')]), 'Real answer\n', /not complete/],
    ['a refusal', 43, live([init, says('I will'), stops('refusal'), done('I will')]), 'I will\n', /refus.*not complete/is],
    ['a cut-off answer', 43, live([init, says('Half'), stops('max_tokens'), done('Half')]), 'Half\n', /not complete/],
    ['an answer without its end', 43, live([init, says('Half')]), 'Half\n', /before it reported the end.*not complete/is],
    ['a crash after text that did not stream', 43, live([init, block('Half')], { code: 1 }), 'Half\n', /not complete/],
    ['a crash with an error result', 43, live([init, block('Half'), block('Overloaded'), broke('Overloaded')], { code: 1 }), 'Half\n', /not complete/],
    ['an error result alone', 1, live([init, block('Overloaded'), broke('Overloaded')], { code: 1 }), '', /not complete|Overloaded/],
    ['a crash after the start', 43, live([init, says('Half')], { code: 1 }), 'Half\n', /not complete/],
  ]) {
    const failed = start(['--solo', 'claude', 'Name a boat'], extra);
    assert.equal(failed.status, status, name + ': ' + failed.stderr);
    assert.equal(failed.stdout, stdout, name);
    assert.match(failed.stderr, reason, name);
    assert.doesNotMatch(failed.log, /^codex /m, 'no other player steps in');
  }
  // The text of a try that failed counts only when no other try follows.
  for (const [text, fails, status, stdout] of [['Blue lake', '', 0, 'Blue lake\n'], ['Blue', '1', 43, 'Blue\n'], ['', '1', 1, '']]) {
    const retried = start(['--solo', 'claude', 'Name a boat'],
      { SOLO_RETRY: text, SOLO_RETRY_FAILS: fails, NODE_OPTIONS: preload }, { history: true });
    assert.deepEqual([retried.status, retried.stdout], [status, stdout], retried.stderr);
    if (!sqlite) continue;
    const db = require('../lib/hub/store').openHub(path.join(home, 'hub'));
    try {
      const record = require('../lib/hub/matches').matchDetails(db, db.prepare('SELECT * FROM matches ORDER BY rowid DESC LIMIT 1').get(), -1, 0, false);
      const { attempts } = record.turns[0];
      assert.equal(attempts.length, 2);
      assert.equal(attempts[1].reply?.trim() ?? '', text);
    } finally { db.close(); }
  }
  errorText(ok, start, sqlite, path.join(home, 'hub'));
  limitAfterText(ok, start, sqlite, path.join(home, 'hub'));
  // Codex names its usage limit in the code of the error and may give no text.
  const thread = { type: 'thread.started', thread_id: 'thread-solo' };
  for (const [error, code, status] of [[{ code: 'usage_limit', message: 'Stopped' }, 0, 40], [{ code: 'usage_limit', message: 'Stopped' }, 1, 40],
    [{ message: 'usage limit' }, 1, 1], [{ message: 'You\u2019ve hit your usage limit. Try again later.' }, 1, 40],
    [{ message: 'Quota exceeded. Check your plan and billing details.' }, 1, 40]]) {
    const limited = start(['--solo', 'codex', '--no-web', 'Name a boat'], live([thread, { type: 'turn.failed', error }], { code }));
    assert.deepEqual([limited.status, limited.stdout], [status, ''], limited.stderr);
    assert.equal(calls(limited).length, 1);
  }
  // A limit that the model check finds is a limit too, and the time it ends is shown.
  for (const player of ['claude:finch-full', 'claude:finch-rate', 'codex:finch-rate']) {
    const checked = start(['--solo', player, 'Name a boat']);
    assert.deepEqual([checked.status, checked.stdout], [40, ''], player + ': ' + checked.stderr);
    assert.match(checked.stderr, /resets in 5[456] min, at /, player);
    assert.ok(!fs.existsSync(path.join(checked.state, 'prompt-1.md')), player);
    fs.rmSync(path.join(home, '.spar', 'usage.json'), { force: true });
  }
  const { seed } = require('./weekly');
  seed(home, 85);
  const capped = start(['--solo', 'claude', 'Name a boat']);
  assert.equal(capped.status, 40, capped.stderr);
  assert.equal(capped.log, '');
  assert.match(capped.stderr, /Claude is at 85%/);
  assert.doesNotMatch(capped.stderr, /Available now/);
  fs.unlinkSync(path.join(home, '.spar', 'usage.json'));
  ok('--solo runs one named player once, records that nobody checked it, and exits 0 only with a complete answer');
}

const savedReply = dir => {
  const db = require('../lib/hub/store').openHub(dir);
  try {
    const row = db.prepare('SELECT * FROM matches ORDER BY rowid DESC LIMIT 1').get();
    return require('../lib/hub/matches').matchDetails(db, row, -1, 0, false).turns[0].attempts[0].reply;
  } finally { db.close(); }
};

// Claude can stream the text of an error before the error result. It is never saved as an answer. The newest
// message of a failed turn is the answer, and no text is printed twice.
function errorText(ok, start, sqlite, dir) {
  const failure = [says('Overloaded'), broke('Overloaded')];
  // saved: without --stream. With it, everything that was printed is saved, without the text of the error.
  for (const [name, events, saved, printed, kept = saved] of [
    ['only the error text', [init, ...failure], undefined, 'Overloaded'],
    ['text, then the error text', [init, says('Half'), ...failure], 'Half', 'HalfOverloaded'],
    ['text, a tool, then the error text', [init, says('Old'), tool, ...failure], 'Old', 'Old\n\nOverloaded'],
    ['a newer message that did not stream', [init, says('Old'), tool, block('Newer')], 'Newer', 'Old\n\nNewer', 'Old\n\nNewer'],
    ['nothing after the tool', [init, says('Old'), tool], 'Old', 'Old'],
  ]) {
    for (const stream of [false, true]) {
      const label = name + (stream ? ' with --stream' : '');
      const failed = start(['--solo', 'claude', ...(stream ? ['--stream'] : []), 'Name a boat'], live(events, { code: 1 }), { history: true });
      assert.equal(failed.status, saved ? 43 : 1, label + ': ' + failed.stderr);
      // With --stream, what was written is already on the screen.
      assert.equal(failed.stdout.trim(), stream ? printed : saved ?? '', label);
      if (sqlite) assert.equal(savedReply(dir)?.trim(), stream ? kept : saved, label);
    }
  }
  // The CLI can end with exit 0 all the same. Shown text cannot be taken back, so the exit code and the record
  // say that it is no answer.
  for (const stream of [false, true]) {
    const label = 'an error result with exit 0' + (stream ? ' with --stream' : '');
    const failed = start(['--solo', 'claude', ...(stream ? ['--stream'] : []), 'Name a boat'], live([init, ...failure]), { history: true });
    assert.equal(failed.status, 1, label + ': ' + failed.stderr);
    assert.equal(failed.stdout.trim(), stream ? 'Overloaded' : '', label);
    if (stream) assert.match(failed.stderr, /not complete/, label);
    if (!sqlite) continue;
    const db = require('../lib/hub/store').openHub(dir);
    try {
      const row = db.prepare('SELECT * FROM matches ORDER BY rowid DESC LIMIT 1').get();
      const record = require('../lib/hub/matches').matchDetails(db, row, -1, 0, false);
      const attempt = record.turns[0].attempts[0];
      assert.deepEqual([record.outcome.ended_reason, record.outcome.completed_turns, attempt.reply, Boolean(attempt.error)],
        ['error', 0, undefined, true], label + ': ' + JSON.stringify(record.outcome));
    } finally { db.close(); }
  }
  ok('a failed solo turn saves the newest text of the player, never the text of the error');
}

// The text before a usage limit is kept, and the cause is the limit.
function limitAfterText(ok, start, sqlite, dir) {
  const thread = { type: 'thread.started', thread_id: 'thread-solo' };
  const wrote = { type: 'item.completed', item: { type: 'agent_message', text: 'Half' } };
  const stopped = { type: 'turn.failed', error: { code: 'usage_limit', message: 'Stopped' } };
  const reject = { type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } };
  for (const [player, events, codes] of [['codex', [thread, wrote, stopped], [0, 1]], ['claude', [init, reject, says('Half')], [1]]]) {
    for (const code of codes) {
      for (const stream of [false, true]) {
        const label = player + ' ' + code + (stream ? ' with --stream' : '');
        const limited = start(['--solo', player, ...(player === 'codex' ? ['--no-web'] : []), ...(stream ? ['--stream'] : []), 'Name a boat'],
          live(events, { code }), { history: true });
        assert.equal(limited.status, 40, label + ': ' + limited.stderr);
        assert.equal(limited.stdout.trim(), 'Half', label);
        if (sqlite) assert.equal(savedReply(dir)?.trim(), 'Half', label);
        fs.rmSync(path.join(path.dirname(dir), '.spar', 'usage.json'), { force: true });
      }
    }
  }
  ok('a usage limit after some text keeps the text and names the limit');
}

function streaming(ok, start, sqlite, dir) {
  const args = ['--solo', 'claude', '--stream', 'Name a boat'];
  const events = [init, says('Looking.'), tool, says('Blue\u0007 '), says('lake'), stops('end_turn'), done('Blue\u0007 lake')];
  const good = start(args, live(events), { history: true });
  assert.equal(good.status, 0, good.stderr);
  assert.equal(good.stdout, 'Looking.\n\nBlue lake\n');
  assert.match(good.stderr, /Nobody checks this answer/);
  if (sqlite) {
    const db = require('../lib/hub/store').openHub(dir);
    try {
      const row = db.prepare('SELECT * FROM matches ORDER BY rowid DESC LIMIT 1').get();
      const saved = require('../lib/hub/matches').matchDetails(db, row, -1, 0, false);
      assert.equal(saved.turns[0].attempts[0].reply, good.stdout);
    } finally { db.close(); }
  }
  // Text after a tool is a new message, also when it only comes with the result.
  const repeated = start(args, live([init, says('The boat is Blue'), tool, done('Blue')]));
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.equal(repeated.stdout, 'The boat is Blue\n\nBlue\n');
  const broken = start(args, live([init, says('Half an answer')], { code: 1 }));
  assert.equal(broken.status, 43);
  assert.equal(broken.stdout, 'Half an answer');
  assert.match(broken.stderr, /not complete/);
  assert.equal(calls(broken).length, 1, 'nothing is tried again after text was printed');
  // This turn used to end without turn.completed and counted as whole. Codex always reports that mark at the
  // end of a whole turn, so text without it was cut off. The same turn is tested with and without the mark.
  const spoken = [
    { type: 'thread.started', thread_id: 'thread-solo' },
    { type: 'item.started', item: { id: 'search', type: 'web_search', query: 'boats' } },
    { type: 'item.completed', item: { id: 'search', type: 'web_search', query: 'boats', action: { type: 'search' } } },
    { type: 'item.completed', item: { type: 'agent_message', text: 'Blue boat' } }];
  const late = start(['--solo', 'codex', '--stream', 'Name a boat'], live([...spoken, { type: 'turn.completed' }]));
  assert.equal(late.status, 0, late.stderr);
  assert.equal(late.stdout, 'Blue boat\n');
  for (const code of [0, 1]) {
    for (const flags of [[], ['--stream']]) {
      const cut = start(['--solo', 'codex', ...flags, 'Name a boat'], live(spoken, { code }));
      assert.equal(cut.status, 43, code + ': ' + cut.stderr);
      assert.equal(cut.stdout.trim(), 'Blue boat');
      assert.match(cut.stderr, /not complete/);
      if (!code) assert.match(cut.stderr, /before it reported the end/);
    }
  }
  // The CLI can exit cleanly even though the turn failed after an answer began.
  const failed = start(['--solo', 'codex', '--no-web', 'Name a boat'], live([
    { type: 'thread.started', thread_id: 'thread-solo' },
    { type: 'item.completed', item: { type: 'agent_message', text: 'Blue' } },
    { type: 'turn.failed', error: { message: 'length' } }]));
  assert.deepEqual([failed.status, failed.stdout], [43, 'Blue\n'], failed.stderr);
  // Codex text is printed as it comes once its web search is done, and never before that.
  const search = { id: 'search', type: 'web_search', query: 'boats', action: { type: 'search' } };
  for (const [events, stdout] of [
    [[{ type: 'item.completed', item: search }, { type: 'item.updated', item: { type: 'agent_message', text: 'Blue' } }], 'Blue'],
    [[{ type: 'item.updated', item: { type: 'agent_message', text: 'Blue' } }], ''],
  ]) {
    const partial = start(['--solo', 'codex', '--stream', 'Name a boat'],
      live([{ type: 'thread.started', thread_id: 'thread-solo' }, ...events], { code: 1 }));
    assert.equal(partial.status, stdout ? 43 : 1, partial.stderr);
    assert.equal(partial.stdout, stdout, partial.stderr);
    if (stdout) assert.match(partial.stderr, /not complete/);
  }
  const gemini = start(['--solo', 'gemini', '--stream', 'Name a boat'], {}, { history: true });
  assert.equal(gemini.status, 0, gemini.stderr);
  assert.equal(gemini.stdout, '<answer>Gemini answer</answer>\nVERDICT: REVISE: clarified the answer\n');
  // The end mark of Gemini is a result that reports success.
  const drop = { event: 'step_update', step_update: { step_index: 1, step_type: 'agent_response', text_delta: 'Blue' } };
  const ended = more => ({ event: 'result', result: { status: 'SUCCESS', response: 'Blue', ...more } });
  for (const [events, code, status] of [[[drop, ended()], 0, 0], [[drop], 0, 43], [[drop], 1, 43],
    [[drop, ended({ finished_reason: 'MAX_TOKENS' })], 0, 43], [[drop, ended({ status: undefined })], 0, 43]]) {
    const turn = start(['--solo', 'gemini', 'Name a boat'], { FAKE_AGY_LIVE: JSON.stringify({ events, code }) }, { history: true });
    assert.deepEqual([turn.status, turn.stdout], [status, 'Blue\n'], turn.stderr);
  }
  for (const [failure, code] of [['key:401', 41], ['key:429', 40], ['completions:429', 40]]) {
    const refused = start(['--solo', 'openrouter:fixture/pond', 'Name a boat'],
      { NODE_OPTIONS: preload, SOLO_ROUTER: failure, OPENROUTER_API_KEY: 'fixture' });
    assert.equal(refused.status, code, refused.stderr);
    assert.equal(refused.stdout, '');
  }
  for (const reason of ['content_filter', 'disconnect', 'length', 'stop']) {
    const router = start(['--solo', 'openrouter:fixture/pond', '--stream', 'Name a boat'],
      { NODE_OPTIONS: preload, SOLO_ROUTER: reason, OPENROUTER_API_KEY: 'fixture' });
    assert.equal(router.stdout, 'Blue\n', router.stderr);
    assert.equal(router.status, reason === 'stop' ? 0 : 43, reason);
    if (router.status) assert.match(router.stderr, /not complete/);
  }
  // Linux by a stand-in: the same turn with another platform name. Not on Windows: under that name spar looks
  // for claude without PATHEXT, so it cannot find the .cmd shim that it starts on a real Windows PC.
  if (process.platform !== 'win32') {
    const linux = start(args, { ...live(events), SOLO_PLATFORM: 'linux', NODE_OPTIONS: preload });
    assert.equal(linux.status, 0, linux.stderr);
    assert.equal(linux.stdout, good.stdout);
    // Without Python on Linux, the CLI says once on stderr that it cannot watch, and stdout holds the answer only.
    // Not on Windows: the watch forced here writes nothing to the pipe, which can look like its end there.
    const blind = start(args, { ...live(events), SOLO_NO_PYTHON: '1', NODE_OPTIONS: preload });
    assert.equal(blind.status, 0, blind.stderr);
    assert.equal(blind.stdout, good.stdout);
    assert.equal(blind.stderr.match(/spar cannot watch stdout here/g)?.length, 1, blind.stderr);
  }
  ok('--stream appends the answer to stdout, keeps notices on stderr and says when the text is not complete');
}

const preload = '--require ' + JSON.stringify(path.join(__dirname, 'fakes', 'solo-platform.js'));

// What a program that starts spar relies on: material on stdin, the answer on stdout and the exit code.
function caller(ok, start) {
  const reply = live([init, says('Blue lake'), stops('end_turn'), done('Blue lake')]);
  const input = 'The boat is wooden.';
  for (const flags of [[], ['--stream'], ['--no-web'], ['--stream', '--no-web']]) {
    for (const history of [true, false]) {
      const result = start(['--solo', 'claude', ...flags, 'Name a boat'], reply, { input, history });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, 'Blue lake\n');
      assert.match(result.prompt(1), /The boat is wooden/);
      assert.equal(result.log.includes('WebSearch'), !flags.includes('--no-web'));
      // With history off, the player saves no session of its own.
      assert.equal(result.log.includes('--no-session-persistence'), !history, result.log);
    }
  }
  const model = start(['--solo', 'claude:blue-model', 'Name a boat'], reply);
  assert.equal(model.status, 0, model.stderr);
  assert.ok(calls(model).every(line => line.includes('--no-session-persistence')), 'the model check saves no session either');
  const search = { type: 'item.completed', item: { id: 'search', type: 'web_search', query: 'boats', action: { type: 'search' } } };
  const codex = start(['--solo', 'codex', 'Name a boat'], live([{ type: 'thread.started', thread_id: 'thread-solo' }, search,
    { type: 'item.completed', item: { type: 'agent_message', text: 'Blue boat' } }, { type: 'turn.completed' }]), { input });
  assert.equal(codex.status, 0, codex.stderr);
  assert.match(codex.log, /"--ephemeral"/);
  // A player that would keep its own copy is refused before anything is sent to it.
  for (const [player, extra] of [['claude', { FAKE_KEEPS_HISTORY: '1' }], ['claude:blue-model', { FAKE_KEEPS_HISTORY: '1' }],
    ['codex', { FAKE_KEEPS_HISTORY: '1' }], ['codex', { FAKE_KEEPS_HISTORY: 'mention' }], ['gemini', {}]]) {
    const refused = start(['--solo', player, 'Name a boat'], extra, { input });
    assert.equal(refused.status, 44, player + ': ' + refused.stderr);
    assert.match(refused.stderr, /--no-history cannot be kept.*Nothing was sent/);
    assert.equal(refused.stdout + refused.log, '');
  }
  for (const [player, status, extra, flags = []] of [['claude:missing-blue', 42], ['claude@ghost', 42],
    ['openrouter:blue/lake', 41, { OPENROUTER_API_KEY: '' }], ['claude', 2, {}, ['-f', 'no-such-file']]]) {
    const refused = start(['--solo', player, ...flags, 'Name a boat'], extra);
    assert.equal(refused.status, status, player + ': ' + refused.stderr);
    assert.equal(refused.stdout + refused.log, '');
  }
  const help = start(['--help']).stderr;
  for (const text of [/--solo <player/, /--stream  /, ...[40, 41, 42, 43, 44].map(code => new RegExp('^    ' + code + ' ', 'm'))]) assert.match(help, text);
  const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
  const { soloExit, soloCause } = require('../lib/solo-result');
  for (const code of Object.values(soloExit)) assert.ok(readme.includes('| `' + code + '` |'), 'README names exit code ' + code);
  assert.deepEqual([soloCause({ message: 'usage limit, sign in' }), soloCause('signed_out:claude'), soloCause({ code: 'local_unreachable' }),
    soloCause({ budgetUnavailable: true }), soloCause({ budgetUnavailable: true, keyProblem: true })],
  ['other', 'sign_in', 'unavailable', 'limit', 'sign_in']);
  ok('--solo takes material from stdin, keeps history off or refuses, and has one documented exit code per cause');
}

// Waits for what spar itself did, not for a time.
async function seen(check, what) {
  for (let tries = 0; tries < 400 && !check(); tries++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.ok(check(), what);
}

// Loaded into spar. held: every text spar kept for a stop, in order. full: a write to stdout did not go through at once.
const marks = `'use strict';
if (process.argv.includes('--solo')) {
  const fs = require('fs'), path = require('path');
  const mark = (name, text) => {
    const file = path.join(process.env.FAKE_STATE, name);
    fs.writeFileSync(file + '.new', text);
    fs.renameSync(file + '.new', file);
  };
  const stream = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'solo-stream'))});
  const make = stream.soloAnswer;
  stream.soloAnswer = write => {
    const answer = make(write), hold = answer.hold, texts = [];
    answer.hold = current => { hold(current); texts.push(current); mark('held', JSON.stringify(texts)); };
    return answer;
  };
  if (process.env.FAKE_NONBLOCKING) {
    process.stdout._handle?.setBlocking(false);
    const write = fs.writeSync;
    // Linux buffers more than the long answer, so the channel is filled first. Down to single bytes,
    // because small writes can still fit where large ones are refused. The filler never marks full.
    let filled = 0, topped = false;
    const fill = () => {
      if (!process.env.FAKE_FILL) return;
      const bytes = Buffer.alloc(65536, '#');
      for (let size = bytes.length; size;) {
        try { filled += write(1, bytes, 0, size); }
        catch (error) { if (error.code !== 'EAGAIN') throw error; size >>= 1; }
      }
      mark('filler', String(filled));
    };
    fill();
    // The parent buffers some even while paused, so what that freed is filled again before spar's first write.
    const top = () => { if (!topped) { topped = true; fill(); } };
    fs.writeSync = function (fd, data, at) {
      // The closed-pipe watch writes nothing on a timer. That is no answer, so it neither tops up nor marks full.
      if (fd === 1 && !data.length) return write.apply(this, arguments);
      if (fd === 1) top();
      try {
        const done = write.apply(this, arguments);
        if (fd === 1 && done < data.length - (at || 0)) mark('full', '');
        return done;
      } catch (error) {
        if (fd === 1 && error.code === 'EAGAIN') mark('full', '');
        throw error;
      }
    };
    // A stream also says false for a large text that goes out whole. Only what it still holds counts.
    const out = process.stdout.write;
    process.stdout.write = function () {
      top();
      const through = out.apply(this, arguments);
      if (process.stdout.writableLength > 0) mark('full', '');
      return through;
    };
  }
}
`;
const heldTexts = state => {
  try { return JSON.parse(fs.readFileSync(path.join(state, 'held'), 'utf8')); } catch { return []; }
};
const heldIs = (state, text) => heldTexts(state).at(-1) === text;

// The caller ends its whole process group. The player runs in its own group, so spar has to end it.
async function ended(ok, { env, claudeConfig, work, sqlite }) {
  const spar = path.join(__dirname, '..', 'bin', 'spar.js');
  const events = live([init, says('Half an answer')], { wait: 60_000 });
  const preload = path.join(work, 'marks.js');
  fs.writeFileSync(preload, marks);
  // Not on Windows: it has no process groups to signal, and a kill from another process ends spar at once,
  // so this test cannot deliver the interrupt that a console sends there.
  const signals = process.platform === 'win32' ? [] : [['SIGTERM', 143], ['SIGINT', 130]];
  for (const [signal, code] of signals) {
    for (const flags of [[], ['--stream']]) {
      const state = path.join(work, signal + flags.length);
      fs.mkdirSync(state);
      const hub = path.join(state, 'hub');
      const child = spawn(process.execPath, [...process.execArgv, '--require', preload, spar, '--solo', 'claude', ...flags, 'Name a boat'], {
        cwd: state, detached: true, stdio: ['pipe', 'pipe', 'pipe'], timeout: 30_000,
        env: { ...process.env, ...env, ...events, SPAR_HUB_DIR: hub, FAKE_STATE: state, NO_COLOR: '1', SPAR_MANAGED_PATHS: '',
          CLAUDE_CONFIG_DIR: claudeConfig, PATH: path.join(__dirname, 'fakes', 'bin') + path.delimiter + process.env.PATH } });
      child.stdin.end('The boat is wooden.');
      let printed = '';
      child.stdout.on('data', chunk => { printed += chunk; });
      child.stderr.resume();
      const exit = new Promise(resolve => child.on('exit', (status, by) => resolve([status, by])));
      const file = path.join(state, 'live-pid');
      const read = () => { try { return Number(fs.readFileSync(file, 'utf8')); } catch { return 0; } };
      for (let tries = 0; tries < 400 && !read(); tries++) await new Promise(resolve => setTimeout(resolve, 25));
      const pid = read();
      assert.ok(pid, signal + ': the player started');
      await seen(() => (flags.length ? printed === 'Half an answer' : heldIs(state, 'Half an answer')), signal + ': spar read the words');
      process.kill(-child.pid, signal);
      assert.deepEqual(await exit, [code, null], signal);
      const running = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
      for (let tries = 0; tries < 100 && running(); tries++) await new Promise(resolve => setTimeout(resolve, 50));
      assert.ok(!running(), signal + ': no player runs on');
      assert.equal(printed.trim(), 'Half an answer', signal + ' ' + flags.join(' ') + ': the text is printed once');
      if (!sqlite) continue;
      const db = require('../lib/hub/store').openHub(hub);
      try {
        const saved = require('../lib/hub/matches').matchDetails(db, db.prepare('SELECT * FROM matches').get(), -1, 0, false);
        assert.equal(saved.outcome.ended_reason, 'interrupted');
        assert.equal(saved.outcome.completed_turns, 0);
        assert.equal(saved.exit_code, code);
        assert.equal(saved.turns[0].attempts[0].error, 'Interrupted');
        assert.equal(saved.turns[0].attempts[0].reply?.trim(), 'Half an answer', signal + ' ' + flags.join(' '));
      } finally { db.close(); }
    }
  }
  if (signals.length) ok('a signal to the whole process group ends the solo player, and nothing is saved as complete');

  // The stop switch, without --stream: nothing was printed yet, and the text comes out once.
  const state = path.join(work, 'stop-switch'), hub = path.join(state, 'hub'), stop = path.join(env.HOME, '.spar', 'STOP');
  fs.mkdirSync(state);
  const child = spawn(process.execPath, [...process.execArgv, '--require', preload, spar, '--solo', 'claude', 'Name a boat'], {
    cwd: state, stdio: ['pipe', 'pipe', 'pipe'], timeout: 30_000,
    env: { ...process.env, ...env, ...events, SPAR_HUB_DIR: hub, FAKE_STATE: state, NO_COLOR: '1', SPAR_MANAGED_PATHS: '',
      CLAUDE_CONFIG_DIR: claudeConfig, PATH: path.join(__dirname, 'fakes', 'bin') + path.delimiter + process.env.PATH } });
  child.stdin.end();
  let printed = '';
  child.stdout.on('data', chunk => { printed += chunk; });
  child.stderr.resume();
  const exit = new Promise(resolve => child.on('close', resolve));
  try {
    for (let tries = 0; tries < 400 && !fs.existsSync(path.join(state, 'live-pid')); tries++) await new Promise(resolve => setTimeout(resolve, 25));
    await seen(() => heldIs(state, 'Half an answer'), 'spar read the words');
    fs.writeFileSync(stop, JSON.stringify({ when: new Date().toISOString(), reason: 'test' }), { mode: 0o600 });
    assert.notEqual(await exit, 0);
  } finally { fs.rmSync(stop, { force: true }); }
  assert.equal(printed, 'Half an answer\n', 'the stop switch: the text is printed once');
  if (sqlite) {
    const db = require('../lib/hub/store').openHub(hub);
    try {
      const saved = require('../lib/hub/matches').matchDetails(db, db.prepare('SELECT * FROM matches').get(), -1, 0, false);
      assert.equal(saved.turns[0].attempts[0].reply?.trim(), 'Half an answer');
    } finally { db.close(); }
  }
  ok('the stop switch ends a solo player without --stream, and its text is printed once');

  // The rest sends SIGINT from here, which Windows cannot do, as said above.
  if (process.platform === 'win32') return;

  // An interrupt right after an error result, before the player has ended, does not print the error.
  // A long answer on a full pipe is printed whole. The pipe is made non-blocking, as it is on Linux.
  const long = 'Blue boat '.repeat(10_000).trim();
  // held: what spar keeps, in order. With an error result, the last one follows that result.
  for (const [name, said, held, expected] of [['an error result', [says('Overloaded'), broke('Overloaded')], ['Overloaded', ''], ''],
    ['text and an error result', [says('Half'), says('Overloaded'), broke('Overloaded')], ['Half', 'HalfOverloaded', 'Half'], 'Half\n'],
    ['a long answer', [says(long)], [long], long + '\n']]) {
    const folder = path.join(work, name.replaceAll(' ', '-'));
    fs.mkdirSync(folder);
    const player = spawn(process.execPath, ['--require', preload, spar, '--solo', 'claude', '--no-history', 'Name a boat'], {
      cwd: folder, stdio: ['pipe', 'pipe', 'pipe'], timeout: 30_000,
      env: { ...process.env, ...env, ...live([init, ...said], { wait: 60_000 }), SPAR_HUB_DIR: path.join(folder, 'hub'), FAKE_STATE: folder,
        NO_COLOR: '1', SPAR_MANAGED_PATHS: '', CLAUDE_CONFIG_DIR: claudeConfig, FAKE_NONBLOCKING: '1',
        FAKE_FILL: expected.length > 1000 ? '1' : '',
        PATH: path.join(__dirname, 'fakes', 'bin') + path.delimiter + process.env.PATH } });
    player.stdin.end();
    let out = '', notices = '';
    // Listened to and paused, so Node keeps what arrives when the player ends before it is read.
    player.stdout.on('data', chunk => { out += chunk; });
    player.stdout.pause();
    player.stderr.on('data', chunk => { notices += chunk; });
    const closed = new Promise(resolve => player.on('close', resolve));
    await seen(() => JSON.stringify(heldTexts(folder)) === JSON.stringify(held), name + ': spar read what the player wrote');
    player.kill('SIGINT');
    // Nobody reads until a write did not go through, so a long text has filled the pipe.
    const full = () => fs.existsSync(path.join(folder, 'full'));
    if (expected.length > 1000) await seen(() => full() || player.exitCode !== null, name + ': the player ended or filled the pipe');
    const tested = expected.length <= 1000 || full();
    player.stdout.resume();
    await closed;
    assert.ok(tested, name + ': not tested, the pipe was never full');
    const filled = expected.length > 1000 ? Number(fs.readFileSync(path.join(folder, 'filler'), 'utf8')) : 0;
    assert.ok(out.slice(0, filled) === '#'.repeat(filled), name + ': the filler came first, whole');
    const answer = out.slice(filled);
    assert.ok(answer === expected, `${name}: ${answer.length} characters, ${JSON.stringify(answer.slice(-60))}\n${notices.slice(-600)}`);
  }
  ok('an interrupt prints no error text, and a long answer is not cut on a full pipe');
}

async function closed(ok, start, { env, claudeConfig, work }) {
  const args = ['--solo', 'claude', '--stream', 'Name a boat'];
  const long = live([init, ...Array.from({ length: 20 }, (_, i) => says('word' + i + ' '))], { wait: 60_000 });
  // Windows reports EOF where other systems report EPIPE.
  for (const closedCode of ['EPIPE', 'EOF']) {
    const result = start(args, { ...long, SOLO_CLOSED: closedCode, NODE_OPTIONS: preload });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /output was closed/);
    assert.match(result.stderr, /not complete/);
  }
  const spar = path.join(__dirname, '..', 'bin', 'spar.js');
  // quiet: one word, then a minute of silence, so no later write can show that the pipe is closed.
  const quiet = live([init, says('word')], { wait: 60_000 });
  // A shell gives a real pipe. Node gives its children a socket, which behaves differently.
  const piped = '{ "$NODE" "$SPAR" --no-history --solo claude --stream "Name a boat"; echo $? > status; } | head -c 1';
  for (const [name, events, shell] of [['talking', long], ['quiet', quiet], ['quiet-pipe', quiet, true]]) {
    // Windows stops a player only at its next write (README), which a silent player never makes.
    if (process.platform === 'win32' && events === quiet) continue;
    const state = path.join(work, name);
    fs.mkdirSync(state);
    const [file, argv] = shell ? ['/bin/sh', ['-c', piped]] : [process.execPath, [spar, '--no-history', ...args]];
    const child = spawn(file, argv, { cwd: state, stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000,
      env: { ...process.env, ...env, ...events, FAKE_STATE: state, NO_COLOR: '1', SPAR_MANAGED_PATHS: '', CLAUDE_CONFIG_DIR: claudeConfig,
        NODE: process.execPath, SPAR: spar, PATH: path.join(__dirname, 'fakes', 'bin') + path.delimiter + process.env.PATH } });
    child.stderr.resume();
    if (shell) child.stdout.resume();
    else child.stdout.once('data', () => child.stdout.destroy());
    const status = await new Promise(resolve => child.on('exit', resolve));
    if (shell) assert.ok(fs.existsSync(path.join(state, 'status')),
      name + ': spar did not end after the reader of the pipe was gone, so the shell was killed and wrote no status');
    assert.equal(shell ? Number(fs.readFileSync(path.join(state, 'status'), 'utf8')) : status, 1, name);
    const pid = Number(fs.readFileSync(path.join(state, 'live-pid'), 'utf8'));
    const running = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    for (let tries = 0; tries < 100 && running(); tries++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(!running(), name + ': the player is stopped with the pipe');
  }
  ok('a closed pipe stops the solo player, also a silent one on macOS and Linux, and at the next write on Windows');
}
