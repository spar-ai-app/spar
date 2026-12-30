'use strict';
// The outcome of one solo turn becomes an object with five fixed keys, and only the exit code decides the cause.
// The calls run in a child of this same script, so that its whole output can be compared.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const modulePath = path.join(__dirname, '..', '..', 'lib', 'solo-json.js');
const KEYS = ['answer', 'player', 'model', 'complete', 'cause'];

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

// The examples of the ticket in order. A field shown there as undefined is left out.
const examples = deepFreeze([
  [{ answer: 'Yes.', player: 'claude', model: 'opus', exitCode: 0 },
    ['Yes.', 'claude', 'opus', true, null]],
  [{ answer: '  A\r\nVERDICT: NO\n', player: ' codex@work ', model: ' gpt-x ', exitCode: 0 },
    ['  A\r\nVERDICT: NO\n', 'codex@work', 'gpt-x', true, null]],
  [{ answer: 'part', player: 'local:q', model: '', exitCode: 40 },
    ['part', 'local:q', null, false, 'limit']],
  [{ player: 'claude', exitCode: 41 },
    ['', 'claude', null, false, 'sign_in']],
  [{ answer: '', player: 'codex', model: null, exitCode: 42 },
    ['', 'codex', null, false, 'unavailable']],
  [{ answer: 'half', player: 'codex', model: 'm', exitCode: 43 },
    ['half', 'codex', 'm', false, 'cut_off']],
  [{ answer: '', player: 'gemini', exitCode: 44 },
    ['', 'gemini', null, false, 'history']],
  [{ answer: 17, player: '  ', model: false, exitCode: 2 },
    ['', null, null, false, 'other']],
  [{ answer: '', player: 'local:q', exitCode: 0, requestedModel: 'q', cause: 'limit', secret: 'X' },
    ['', 'local:q', null, true, null]],
  [{ answer: 'x', player: 'p', model: 'm', exitCode: 1 },
    ['x', 'p', 'm', false, 'other']],
  [{ answer: 'x', player: 'p', model: null, exitCode: '0' },
    ['x', 'p', null, false, 'other']],
]);

// More inputs for the rules: missing fields, nested values, a blank model and exit codes with no cause.
const more = deepFreeze([
  [{}, ['', null, null, false, 'other']],
  [{ answer: ['a', { b: [1] }], player: { id: 'claude' }, model: ['opus'], exitCode: 0 },
    ['', null, null, true, null]],
  [{ answer: 'x', player: 'claude', model: ' \t\n', exitCode: 0 },
    ['x', 'claude', null, true, null]],
  ...['40', null, false, NaN, -40, 45, 130, [0], { code: 40 }].map(exitCode => [
    { answer: 'x', player: 'p', model: 'm', exitCode },
    ['x', 'p', 'm', false, 'other'],
  ]),
]);

function child() {
  const { soloJson } = require(modulePath);
  const { soloExit } = require('../../lib/solo-result');

  const call = ([input, values]) => {
    const before = structuredClone(input);
    const result = soloJson(input);
    assert.deepEqual(Object.keys(result), KEYS);
    assert.deepEqual(Reflect.ownKeys(result), KEYS);
    assert.equal(Object.getPrototypeOf(result), Object.prototype);
    const [answer, player, model, complete, cause] = values;
    assert.deepEqual(result, { answer, player, model, complete, cause });
    assert.notEqual(result, input);
    assert.deepEqual(input, before);
    return result;
  };

  const results = examples.map(call);
  more.forEach(call);

  // Example 10 a second time: another object, which a change to an earlier result does not reach.
  const again = call(examples[9]);
  assert.notEqual(again, results[9]);
  const changed = call(examples[9]);
  changed.answer = 'changed';
  changed.cause = 'changed';
  call(examples[9]);

  // Every cause of the existing table comes back from its own code, whatever the answer.
  for (const [cause, exitCode] of Object.entries(soloExit)) {
    for (const answer of ['', 'partial text']) {
      call(deepFreeze([{ answer, player: 'p', model: 'm', exitCode }, [answer, 'p', 'm', false, cause]]));
    }
  }

  process.stdout.write([...results, again].map(result => `${JSON.stringify(result)}\n`).join(''));
}

// Written out by hand, so that any stray output or changed value shows.
const expectedOutput = [
  String.raw`{"answer":"Yes.","player":"claude","model":"opus","complete":true,"cause":null}`,
  String.raw`{"answer":"  A\r\nVERDICT: NO\n","player":"codex@work","model":"gpt-x","complete":true,"cause":null}`,
  String.raw`{"answer":"part","player":"local:q","model":null,"complete":false,"cause":"limit"}`,
  String.raw`{"answer":"","player":"claude","model":null,"complete":false,"cause":"sign_in"}`,
  String.raw`{"answer":"","player":"codex","model":null,"complete":false,"cause":"unavailable"}`,
  String.raw`{"answer":"half","player":"codex","model":"m","complete":false,"cause":"cut_off"}`,
  String.raw`{"answer":"","player":"gemini","model":null,"complete":false,"cause":"history"}`,
  String.raw`{"answer":"","player":null,"model":null,"complete":false,"cause":"other"}`,
  String.raw`{"answer":"","player":"local:q","model":null,"complete":true,"cause":null}`,
  String.raw`{"answer":"x","player":"p","model":"m","complete":false,"cause":"other"}`,
  String.raw`{"answer":"x","player":"p","model":null,"complete":false,"cause":"other"}`,
  String.raw`{"answer":"x","player":"p","model":"m","complete":false,"cause":"other"}`,
].map(line => `${line}\n`).join('');

function parent() {
  assert.ok(fs.existsSync(modulePath), 'lib/solo-json.js is missing');
  const run = spawnSync(process.execPath, [__filename, 'child'], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(run.error, undefined);
  assert.equal(run.stderr, '');
  assert.equal(run.status, 0);
  assert.equal(run.stdout, expectedOutput);
  console.log('ok: a solo outcome becomes one predictable object');
}

if (process.argv[2] === 'child') child();
else parent();
