'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const modulePath = path.join(__dirname, '..', '..', 'lib', 'solo-json-turn.js');
const soloJsonPath = path.join(__dirname, '..', '..', 'lib', 'solo-json.js');

assert.ok(fs.existsSync(modulePath), 'lib/solo-json-turn.js must exist');

const J = (answer, player, model, complete, cause) =>
  JSON.stringify({ answer, player, model, complete, cause }) + '\n';

const collector = text => ({ text: () => text });

// One table drives both suites. answer, player and model are the exact values
// handed to A1; expected is the exact bytes real A1 writes back.
const cases = [
  { inactive: true, code: 0 },
  { code: 0, requested: 'claude', make: () => ({}), after: (turn, options) => { options.answer = collector('OK'); turn.setModel('opus'); },
    answer: 'OK', player: 'claude', model: 'opus', expected: J('OK', 'claude', 'opus', true, null) },
  { code: 0, requested: ' claude ', make: () => ({}), after: (turn, options) => { options.answer = collector('OK'); turn.setModel(' opus '); },
    answer: 'OK', player: ' claude ', model: ' opus ', expected: J('OK', 'claude', 'opus', true, null) },
  { code: 41, requested: 'fable', make: () => ({ left: 'claude' }), after: (_turn, options) => { options.left = 'changed'; options.player = 'changed'; },
    answer: '', player: 'fable', model: null, expected: J('', 'fable', null, false, 'sign_in') },
  { code: 0, requested: 'fable', make: () => ({ left: 'claude' }), after: (turn, options) => { options.answer = collector('X'); turn.setPlayer('claude@work'); turn.setModel('m'); },
    answer: 'X', player: 'claude@work', model: 'm', expected: J('X', 'claude@work', 'm', true, null) },
  { code: 42, requested: 'missing', make: () => ({}), after: null,
    answer: '', player: 'missing', model: null, expected: J('', 'missing', null, false, 'unavailable') },
  { code: 43, requested: 'codex', make: () => ({}), after: (turn, options) => { options.answer = collector('P'); turn.setModel('m'); },
    answer: 'P', player: 'codex', model: 'm', expected: J('P', 'codex', 'm', false, 'cut_off') },
  { code: 0, requested: 'codex', make: () => ({}), after: (turn, options) => { options.answer = collector('A\nVERDICT: YES'); turn.setModel('  '); },
    answer: 'A\nVERDICT: YES', player: 'codex', model: '  ', expected: J('A\nVERDICT: YES', 'codex', null, true, null) },
  { code: 0, requested: 'codex', make: () => ({}), after: (turn, options) => { options.answer = collector('R'); },
    answer: 'R', player: 'codex', model: null, expected: J('R', 'codex', null, true, null), reentrant: true, second: true },
  { code: 2, requested: 'codex', make: () => ({}), after: null,
    answer: '', player: 'codex', model: null, expected: J('', 'codex', null, false, 'other') },
];

const SENTINEL = { answer: 'stub-answer', player: 'stub-player', model: 'stub-model', complete: true, cause: null };

function assertExports(turn) {
  assert.deepEqual(Object.keys(turn).sort(), ['accept', 'active', 'finish', 'setModel', 'setPlayer']);
  for (const name of Object.keys(turn)) assert.equal(typeof turn[name], 'function');
}

function runSuite(turn, real) {
  for (const row of cases) {
    const writes = [];
    let reentered = false;
    const write = text => {
      writes.push(text);
      if (row.reentrant && !reentered) { reentered = true; turn.finish(row.code, write); }
    };
    if (row.inactive) {
      assert.equal(turn.active(), false);
      turn.setPlayer('nobody');
      turn.setModel('nobody');
      turn.finish(row.code, write);
      assert.equal(writes.length, 0);
      assert.equal(turn.active(), false);
      continue;
    }
    const options = row.make();
    turn.accept(options, row.requested);
    assert.equal(turn.active(), true);
    row.after?.(turn, options);
    turn.finish(row.code, write);
    if (row.second) turn.finish(row.code, write);
    assert.equal(turn.active(), false);
    assert.equal(writes.length, 1);
    assert.equal(writes[0], real ? row.expected : JSON.stringify(SENTINEL) + '\n');
  }
}

function main() {
  const savedHome = process.env.HOME;
  const savedUserProfile = process.env.USERPROFILE;
  let home;
  let hadSoloJson = false;
  let originalSoloJson;
  try {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-a2b-'));
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    hadSoloJson = soloJsonPath in require.cache;
    originalSoloJson = require.cache[soloJsonPath];
    const calls = [];
    require.cache[soloJsonPath] = {
      id: soloJsonPath,
      filename: soloJsonPath,
      loaded: true,
      exports: { soloJson: input => { calls.push(input); return SENTINEL; } },
    };
    const stubTurn = require(modulePath);
    assertExports(stubTurn);
    runSuite(stubTurn, false);
    const expectedInputs = cases.filter(row => !row.inactive).map(row => ({
      answer: row.answer, player: row.player, model: row.model, exitCode: row.code,
    }));
    assert.equal(calls.length, expectedInputs.length);
    assert.deepEqual(calls, expectedInputs);
    for (const call of calls) assert.deepEqual(Object.keys(call), ['answer', 'player', 'model', 'exitCode']);
    delete require.cache[soloJsonPath];
    delete require.cache[modulePath];
    const realTurn = require(modulePath);
    assertExports(realTurn);
    runSuite(realTurn, true);
  } finally {
    if (hadSoloJson) require.cache[soloJsonPath] = originalSoloJson;
    else delete require.cache[soloJsonPath];
    delete require.cache[modulePath];
    if (home) fs.rmSync(home, { recursive: true, force: true });
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedUserProfile;
  }
}

try { main(); } catch (error) { console.error(error); process.exitCode = 1; }
