'use strict';

const assert = require('node:assert/strict');
const { check, digest } = require('../../lib/hub/mailbox-envelope');

function test(name, fn) {
  try {
    fn();
    console.log('ok - ' + name);
  } catch (err) {
    console.log('not ok - ' + name);
    console.error(err);
    process.exitCode = 1;
  }
}

function refused(fn, code) {
  try {
    fn();
  } catch (err) {
    assert.equal(err.code, code);
    return err;
  }
  assert.fail('expected refusal with code ' + code);
}

function valid(change) {
  return {
    schema: 'spar.handoff/1',
    scope: 'team-a',
    id: 'env-1',
    from: 'alice',
    to: 'bob',
    type: 'ready',
    at: '2026-12-25T10:00:00Z',
    ...change
  };
}

test('1 valid envelope returns new ordered object with null optionals', () => {
  const input = valid();
  const out = check(input);
  assert.notStrictEqual(out, input);
  assert.deepEqual(Object.keys(out), [
    'schema', 'scope', 'id', 'from', 'to', 'type', 'correlation',
    'reply_to', 'contract', 'revision', 'ref', 'result', 'next', 'at'
  ]);
  assert.equal(out.schema, 'spar.handoff/1');
  assert.equal(out.scope, 'team-a');
  assert.equal(out.id, 'env-1');
  assert.equal(out.from, 'alice');
  assert.equal(out.to, 'bob');
  assert.equal(out.type, 'ready');
  assert.equal(out.at, '2026-12-25T10:00:00Z');
  assert.equal(out.correlation, null);
  assert.equal(out.reply_to, null);
  assert.equal(out.contract, null);
  assert.equal(out.revision, null);
  assert.equal(out.ref, null);
  assert.equal(out.result, null);
  assert.equal(out.next, null);
  assert.equal('sequence' in out, false);
});

test('2 unknown field is refused without naming it', () => {
  const err = refused(
    () => check(valid({ 'made-up-secret-name': 'secret-value' })),
    'mailbox_invalid'
  );
  assert.equal(err.message.includes('made-up-secret-name'), false);
});

test('3 schema, type, from, to and id violations are refused', () => {
  refused(() => check(valid({ schema: 'spar.handoff/2' })), 'mailbox_invalid');
  refused(() => check(valid({ type: 'unknown-type' })), 'mailbox_invalid');
  refused(() => check(valid({ from: 'al ice' })), 'mailbox_invalid');
  refused(() => check(valid({ to: 'a'.repeat(65) })), 'mailbox_invalid');
  refused(() => check(valid({ id: 'a'.repeat(129) })), 'mailbox_invalid');
  refused(() => check(valid({ id: '' })), 'mailbox_invalid');
});

test('4 sequence 1 refused, null and absent pass', () => {
  refused(() => check(valid({ sequence: 1 })), 'mailbox_invalid');
  assert.equal(check(valid({ sequence: null })).at, '2026-12-25T10:00:00Z');
  assert.equal(check(valid()).at, '2026-12-25T10:00:00Z');
});

test('5 at validation', () => {
  assert.equal(check(valid({ at: '2026-12-25T10:00:00Z' })).at, '2026-12-25T10:00:00Z');
  refused(() => check(valid({ at: '2026-12-25 10:00' })), 'mailbox_invalid');
  refused(() => check(valid({ at: '2026-13-01T00:00:00Z' })), 'mailbox_invalid');
  refused(() => check(valid({ at: 1766666400 })), 'mailbox_invalid');
});

test('6 forbidden characters in result are refused', () => {
  refused(() => check(valid({ result: 'line\nbreak' })), 'mailbox_invalid');
  refused(() => check(valid({ result: 'before\u202Eafter' })), 'mailbox_invalid');
  refused(() => check(valid({ result: 'before\u2028after' })), 'mailbox_invalid');
  refused(() => check(valid({ result: 'before\uD800after' })), 'mailbox_invalid');
});

test('7 credential-like result is refused without leaking it', () => {
  const secretPart = 'A1b2C3d4';
  const err = refused(
    () => check(valid({ result: 'sk-ant-api03-' + secretPart.repeat(11) })),
    'mailbox_invalid'
  );
  assert.equal(err.message.includes(secretPart), false);
  assert.equal(err.message.includes('sk-ant-api03-'), false);
});

test('8 result length boundary at 2000 code points', () => {
  assert.equal(check(valid({ result: 'a'.repeat(2000) })).result.length, 2000);
  refused(() => check(valid({ result: 'a'.repeat(2001) })), 'mailbox_invalid');
});

test('9 combined byte length over 8192 is refused', () => {
  refused(
    () => check(valid({ result: '\u20AC'.repeat(2000), next: '\u20AC'.repeat(2000) })),
    'mailbox_invalid'
  );
});

test('10 non-plain-object inputs are refused', () => {
  refused(() => check(null), 'mailbox_invalid');
  refused(() => check([]), 'mailbox_invalid');
  refused(() => check('envelope'), 'mailbox_invalid');
  refused(() => check(new Date('2026-12-25T10:00:00Z')), 'mailbox_invalid');
});

test('11 digest ignores field order and changes with at', () => {
  const a = valid({ result: 'hello' });
  const b = {};
  for (const key of Object.keys(a).reverse()) {
    b[key] = a[key];
  }
  assert.deepEqual(b, a);
  assert.equal(digest(a), digest(b));
  assert.notEqual(digest(a), digest(valid({ result: 'hello', at: '2026-12-25T10:00:01Z' })));
});

test('13 invisible characters are refused, joiners of languages pass', () => {
  refused(() => check(valid({ result: 'before\u200Bafter' })), 'mailbox_invalid');
  refused(() => check(valid({ result: 'before\uFEFFafter' })), 'mailbox_invalid');
  refused(() => check(valid({ result: 'before\u{E0041}after' })), 'mailbox_invalid');
  assert.equal(check(valid({ result: 'before\u200Dafter' })).result, 'before\u200Dafter');
});

test('14 a credential as a name is refused', () => {
  const secret = 'ghp_' + 'A1b2'.repeat(9);
  const err = refused(() => check(valid({ scope: secret })), 'mailbox_invalid');
  assert.equal(err.message.includes(secret), false);
});

test('12 __proto__ from JSON.parse is refused', () => {
  const parsed = JSON.parse('{"__proto__":{"x":1}}');
  const input = JSON.parse(JSON.stringify(valid()));
  Object.defineProperty(input, '__proto__', {
    value: parsed.__proto__,
    enumerable: true,
    writable: true,
    configurable: true
  });
  assert.deepEqual(Object.keys(parsed), ['__proto__']);
  refused(() => check(input), 'mailbox_invalid');
});
