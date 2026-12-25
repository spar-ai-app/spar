'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const plan = require('../lib/plan');
const { CODING_REQUIREMENTS } = require('../lib/prompts');

module.exports = function checkPlan(ok, run) {
  // depends are given as 0-based indexes and become ids ("p1"), the form the planner is asked for.
  const piece = (title, type, size = 'medium', depends = []) => ({ title, type, size, depends: depends.map(d => typeof d === 'number' ? `p${d + 1}` : d) });
  // What parsePieces returns for a list of pieces.
  const parsedOf = list => list.map((p, i) => ({ id: `p${i + 1}`, ...p, brief: '', proposed: null }));
  const core = list => list.map(({ title, type, size, depends }) => ({ title, type, size, depends }));
  // Invisible characters by code point, so this file holds none of them.
  const RLO = String.fromCharCode(0x202e), ZWSP = String.fromCharCode(0x200b);

  // kindOf
  assert.equal(plan.kindOf('claude'), 'claude');
  assert.equal(plan.kindOf('claude@work'), 'claude');
  assert.equal(plan.kindOf('codex@home'), 'codex');
  assert.equal(plan.kindOf('gemini'), 'gemini');
  assert.equal(plan.kindOf('openrouter:google/gemini-2.5-pro'), 'openrouter');
  assert.equal(plan.kindOf('anthropic:claude-haiku-5-5'), 'anthropic');
  assert.equal(plan.kindOf('mystery'), null);
  ok('plan: kindOf maps profiles and API players to their kind');

  // parsePieces: valid
  const good = JSON.stringify([piece('  Write the parser  ', 'code'), piece('Review it', 'review', 'small', [0]), piece('Draw a logo', 'image', 'large', [0, 1])]);
  const parsed = plan.parsePieces(`Here you go.\n<answer>${good}</answer>`);
  assert.deepEqual(parsed, parsedOf([piece('Write the parser', 'code'), piece('Review it', 'review', 'small', [0]), piece('Draw a logo', 'image', 'large', [0, 1])]));
  assert.deepEqual(plan.parsePieces('[note] then ' + JSON.stringify([{ title: 'a', type: 'plan', size: 'small' }])),
    parsedOf([piece('a', 'plan', 'small')]), 'skips a bracket that is not JSON; depends defaults to none');
  ok('plan: parsePieces takes the first JSON array, trims titles and keeps dependencies');

  // Schema: stable ids, index depends converted to ids, brief and the players' proposal.
  const withIndexes = plan.parsePieces(JSON.stringify([
    { title: 'a', type: 'code', size: 'small', brief: '  Do a.\r\nTests pass.  ', player: 'codex' },
    { title: 'b', type: 'review', size: 'small', depends: [0], player: 'not a player!' },
    { title: 'c', type: 'writing', size: 'large', depends: ['p1', 1], brief: 'x'.repeat(700) },
  ]));
  assert.deepEqual(withIndexes.map(p => p.id), ['p1', 'p2', 'p3']);
  assert.deepEqual(withIndexes.map(p => p.depends), [[], ['p1'], ['p1', 'p2']]);
  assert.equal(withIndexes[0].brief, 'Do a.\nTests pass.');
  assert.equal(withIndexes[0].proposed, 'codex');
  assert.equal(withIndexes[1].proposed, null, 'an invalid proposed player is dropped');
  assert.equal(withIndexes[2].brief.length, 700);
  assert.throws(() => plan.parsePieces(JSON.stringify([piece('a', 'code'), { ...piece('b', 'code'), brief: 7 }])), /brief that is not text/);
  assert.throws(() => plan.parsePieces(JSON.stringify([{ ...piece('a', 'code'), brief: 'a\u0007b' }])), /brief with control characters/);
  assert.throws(() => plan.parsePieces(JSON.stringify([{ ...piece('a', 'code'), brief: `a${RLO}b` }])), /brief with invisible/);
  // N8: a zero-width joiner (emoji) or space in a brief is stripped, not a reason to drop the plan.
  const ZWJ = String.fromCharCode(0x200d);
  assert.equal(plan.parsePieces(JSON.stringify([{ ...piece('a', 'code'), brief: `a${ZWJ}b${ZWSP}c` }]))[0].brief, 'abc');
  assert.throws(() => plan.parsePieces(JSON.stringify([piece('a', 'code'), piece('b', 'code', 'small', ['p2'])])), /earlier pieces \(p1 to p1\)/);
  assert.throws(() => plan.parsePieces(JSON.stringify([piece('a', 'code'), piece('b', 'code', 'small', [0, 'p1'])])), /dependency twice/);
  ok('plan: pieces get ids p1.., the full brief, depends as ids (indexes still accepted) and a proposed player');

  // <answer> first, and prose arrays like "[1]" or "[]" before the plan don't break it.
  const one = JSON.stringify([piece('a', 'code', 'small')]);
  const oneParsed = parsedOf([piece('a', 'code', 'small')]);
  assert.deepEqual(plan.parsePieces(`See [1] and [] first. <answer>${one}</answer>`), oneParsed);
  assert.deepEqual(plan.parsePieces(`<answer>Per [1]: ${one}</answer>`), oneParsed);
  assert.deepEqual(plan.parsePieces(`As in [1], and [] is empty. ${one}`), oneParsed);
  assert.deepEqual(plan.parsePieces(`${JSON.stringify([piece('outside', 'code')])} <answer>${one}</answer>`), oneParsed,
    'the answer wins over an earlier piece list outside it');
  assert.throws(() => plan.parsePieces('<answer>[]</answer>'), /1 to 8 pieces/);
  ok('plan: parsePieces reads <answer> first and skips arrays that are not a piece list');

  assert.throws(() => plan.parsePieces(JSON.stringify([piece('a', 'code', 'small', [0])])), /^Error: Piece 1 cannot depend on other pieces\.$/);
  assert.throws(() => plan.parsePieces(JSON.stringify([piece('a', 'code', 'small', [5])])), /Piece 1 cannot depend/);
  for (const ch of ['\u0080', '\u0085', '\u009f', '\u0000', '\u007f']) {
    assert.throws(() => plan.parsePieces(JSON.stringify([piece(`a${ch}b`, 'code')])), /control characters/, JSON.stringify(ch));
  }
  assert.deepEqual(plan.parsePieces(JSON.stringify([piece('café', 'code')])), parsedOf([piece('café', 'code')]), 'U+00A0 and up are fine');
  assert.deepEqual(core(plan.fallbackPieces('fix\u0085the\u0007bug\u009b now\u0000', false)), [piece('fix the bug now', 'writing')]);
  assert.equal(plan.fallbackPieces('fix\u0085the\u0007bug\u009b now\u0000', false)[0].brief, 'fix the bug  now');
  ok('plan: piece 1 cannot depend on anything; C1 controls are rejected in titles and replaced with spaces in the fallback');

  // Bidi, zero-width and separator characters, every one of them, in titles.
  const invisible = [[0x200b, 0x200f], [0x2028, 0x202e], [0x2066, 0x2069], [0xfeff, 0xfeff]];
  for (const [from, to] of invisible) {
    for (let code = from; code <= to; code++) {
      const ch = String.fromCodePoint(code);
      assert.throws(() => plan.parsePieces(JSON.stringify([piece(`a${ch}b`, 'code')])), /invisible or direction-changing/, code.toString(16));
    }
  }
  for (const code of [0x200a, 0x2010, 0x2027, 0x202f, 0x2065, 0x206a, 0xfefe]) {
    assert.equal(plan.parsePieces(JSON.stringify([piece(`a${String.fromCodePoint(code)}b`, 'code')]))[0].title.length, 3, code.toString(16));
  }
  assert.equal(plan.fallbackPieces(`fix${RLO}the${ZWSP}bug`, false)[0].title, 'fixthebug');
  assert.equal(plan.fallbackPieces(`fix${RLO}the${ZWSP}bug\n${'Juniper '.repeat(100)}`, false)[0].brief,
    `fixthebug\n${'Juniper '.repeat(100)}`.trim());
  ok('plan: titles with bidi or zero-width characters (U+200B-U+200F, U+2028-U+202E, U+2066-U+2069, U+FEFF) are refused');

  // strength uses only the kind's own types, not inherited properties.
  assert.equal(plan.strength('claude', 'toString'), 0);
  assert.equal(plan.strength('claude', '__proto__'), 0);
  assert.equal(plan.eligible('claude', 'constructor'), false);
  ok('plan: strength ignores inherited property names');

  // usageFor: active vs expired windows, the most used window, fallback vs stored by observedAt.
  const now = 1_800_000_000_000, future = now / 1000 + 3600, past = now / 1000 - 3600;
  const storeOf = (latest, refusal) => ({ entry: () => (latest ? { latest } : {}), refusal: () => refusal });
  const windows = [{ name: 'five_hour', used: 90, reset: past }, { name: 'seven_day', used: 30, reset: future }, { name: 'primary', used: 10, reset: null }];
  const meters = require('../lib/usage');
  meters.claudeAccount('claude', require('./fixtures/player-usage.json').signIn);
  const meter = meters.createUsage({ memoryOnly: true, now: () => now });
  meter.observe('claude', { type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } });
  const fresh = meter.entry('claude').latest;
  const details = { account: 'Max', age_minutes: 0, read_at: new Date(now).toISOString(), stale: false };
  assert.deepEqual(plan.usageFor(storeOf({ ...fresh, windows }), 'claude', undefined, now), { ...details, used: 30, window: 'seven_day', blocked: undefined },
    'an expired window is ignored; the most used active window counts');
  assert.deepEqual(plan.usageFor(storeOf({ ...fresh, windows: windows.slice(0, 1) }), 'claude', undefined, now), { ...details, used: null, window: null, blocked: undefined });
  assert.equal(plan.usageFor(storeOf(null, 'limit used up'), 'claude', undefined, now).blocked, 'limit used up');
  const stored = { observedAt: 10, windows: [{ name: 'stored', used: 20, reset: null }] };
  const newer = { observedAt: 20, windows: [{ name: 'fallback', used: 40, reset: null }] };
  const older = { observedAt: 5, windows: [{ name: 'fallback', used: 40, reset: null }] };
  assert.equal(plan.usageFor(storeOf(stored), 'codex', newer, now).window, 'fallback');
  assert.equal(plan.usageFor(storeOf(stored), 'codex', older, now).window, 'stored');
  assert.equal(plan.usageFor(storeOf(null), 'codex', older, now).window, 'fallback');
  assert.equal(plan.usageFor(storeOf({ windows: stored.windows }), 'codex', { windows: newer.windows }, now).window, 'stored',
    'a missing observedAt counts as 0, so the stored one stands on a tie');
  assert.equal(plan.usageFor(storeOf({ windows: stored.windows }), 'codex', newer, now).window, 'fallback');
  const broken = { entry: () => { throw new Error('bad'); }, refusal: () => { throw new Error('bad'); } };
  assert.deepEqual(plan.usageFor(broken, 'codex', undefined, now), { used: null, window: null, blocked: undefined });
  ok('plan: usageFor picks the most used active window and the newer of fallback and stored usage');

  // Friendly window names in the reason text.
  assert.equal(plan.windowLabel('secondary (10080 min)'), 'weekly');
  assert.equal(plan.windowLabel('primary (300 min)'), '5-hour');
  assert.equal(plan.windowLabel('seven_day'), 'weekly');
  assert.equal(plan.windowLabel('five_hour'), '5-hour');
  assert.equal(plan.windowLabel('seven_day_opus'), 'weekly Opus');
  assert.equal(plan.windowLabel('primary (60 min)'), 'primary (60 min)');
  const [weekly] = plan.assign([piece('code it', 'code')], ['codex'], { codex: { used: 12, window: 'secondary (10080 min)' } });
  assert.equal(weekly.reason, 'codex: best at code, 12% of weekly used');
  const [fiveHour] = plan.assign([piece('code it', 'code')], ['claude'], { claude: { used: 40, window: 'five_hour' } });
  assert.equal(fiveHour.reason, 'claude: best at code, 40% of 5-hour used');
  ok('plan: usage reasons say weekly and 5-hour');

  // Two vendors: a review goes to a different kind of player from the writer, when one can review.
  const written = plan.assign([piece('Write it', 'code'), piece('Review it', 'review', 'small', [0])], ['claude', 'claude@work', 'gemini', 'codex'],
    { claude: { used: 0 }, 'claude@work': { used: 0 }, codex: { used: 99 }, gemini: { used: 99 } });
  assert.equal(written[0].player, 'claude');
  assert.ok(['gemini', 'codex'].includes(written[1].player), `review went to ${written[1].player}`);
  assert.match(written[1].reason, /, different player from the writer$/);
  const prose = plan.assign([piece('Draft it', 'writing'), piece('Review it', 'review', 'small', [0])], ['gemini', 'claude'], { gemini: { used: 0 }, claude: { used: 99 } });
  assert.equal(prose[0].player, 'claude', 'claude is best at writing');
  assert.equal(prose[1].player, 'gemini');
  const pair = [piece('Write it', 'code'), piece('Review it', 'review', 'small', [0])];
  const soloReview = plan.assign(pair, ['codex'])[1];
  assert.match(soloReview.reason, /^no reviewer: .+/);
  assert.deepEqual([soloReview.player, soloReview.source, soloReview.billing], [null, null, null]);
  assert.match(plan.formatPlan([soloReview])[0], /no reviewer: /);
  for (const options of [{ locked: { p2: 'claude' } }, { proposals: { p2: 'claude' } },
    ...['SPAR.md', '--prefer'].map(from => ({ directives: [{ type: 'review', player: 'claude', from }] }))]) {
    const review = plan.assign(pair, ['claude', 'codex'], {}, options)[1];
    assert.equal(review.player, 'codex');
    assert.match(review.refused[0].reason, /writer/);
    assert.deepEqual(review.runners_up, []);
  }
  const aliases = [{ id: 'claude', account: 'shared' }, { id: 'claude@work', account: 'shared' }];
  assert.equal(plan.assign(pair, aliases)[1].player, null);
  const mixedAuthors = [pair[0], piece('Document it', 'writing', 'small', [0]), piece('Review both', 'review', 'small', [1])];
  const lockedAuthors = { locked: { p1: 'claude', p2: 'codex', p3: 'claude' } };
  assert.equal(plan.assign(mixedAuthors, ['claude', 'codex', 'gemini'], {}, lockedAuthors)[2].player, 'gemini');
  const models = ['openrouter:a/one', 'openrouter:b/two'].map(id => ({ id, optIn: true }));
  assert.equal(plan.assign([piece('Write', 'writing'), pair[1]], models)[1].player, null);
  // S4 fix 2: the planner's depends are untrusted. In a code plan every review excludes every code and writing author.
  for (const depends of [[], ['p9']]) {
    const loose = [pair[0], piece('Review it', 'review', 'small', depends)];
    for (const options of [{}, { locked: { p2: 'claude' } }, { proposals: { p2: 'claude' } }]) {
      const out = plan.assign(loose, ['claude', 'codex'], {}, { locked: { p1: 'claude', ...options.locked }, proposals: options.proposals });
      assert.equal(out[1].player, 'codex', `review with depends ${JSON.stringify(depends)} went to ${out[1].player}`);
    }
    const lone = plan.assign(loose, ['codex'])[1];
    assert.equal(lone.player, null);
    assert.match(lone.reason, /^no reviewer: /);
  }
  const laterWriter = [piece('Check the notes', 'review'), piece('Write the notes', 'writing'), piece('Wire it', 'code')];
  const late = plan.assign(laterWriter, ['claude', 'codex'], {}, { locked: { p1: 'claude', p2: 'claude', p3: 'codex' } })[0];
  assert.deepEqual([late.player, late.source], [null, null]);
  assert.match(late.reason, /^no reviewer: /);
  // A review that depends on a later piece is checked once every piece has a player.
  const forward = [piece('Review it', 'review', 'small', ['p2']), piece('Write it', 'writing')];
  for (const players of [['claude'], ['claude', 'codex']]) {
    const out = plan.assign(forward, players, {}, { locked: { p1: 'claude', p2: 'claude' } });
    assert.equal(out[1].player, 'claude');
    assert.deepEqual([out[0].player, out[0].billing, out[0].score], [null, null, null]);
    assert.match(out[0].reason, /^no reviewer: /);
  }
  const forwardFree = plan.assign(forward, ['claude', 'codex'], {}, { locked: { p2: 'claude' } });
  assert.notEqual(forwardFree[0].player, 'claude');
  const alone = plan.assign([piece('Write it', 'code'), piece('Review it', 'review', 'small', [0])], ['claude', 'claude@work']);
  assert.equal(plan.kindOf(alone[1].player), 'claude', 'with no other kind of reviewer, the same kind still reviews');
  assert.doesNotMatch(alone[1].reason, /different player/);
  assert.equal(alone[1].player, 'claude@work');
  assert.match(alone[1].reason, /same provider, different accounts/);
  // Outside a code plan, a review with no dependencies is not moved. In a code plan it reviews the code (fix 2 above).
  const unrelated = plan.assign([piece('Write it', 'writing'), piece('Review the design', 'review')], ['claude', 'codex'], { codex: { used: 90 }, claude: { used: 0 } });
  assert.equal(unrelated[0].player, 'claude');
  assert.equal(unrelated[1].player, 'claude', 'a review with no dependencies is not moved');
  // The Claude API is the same vendor as Claude Code: it is not "a different player from the writer".
  const api = 'anthropic:claude-haiku-5-5';
  const viaApi = plan.assign([piece('Write it', 'code'), piece('Review it', 'review', 'small', [0])], ['claude', api, 'codex'],
    { claude: { used: 0 }, [api]: { used: 0 }, codex: { used: 90 } });
  assert.equal(viaApi[1].player, 'codex', `review went to ${viaApi[1].player}`);
  const onlyClaude = plan.assign([piece('Write it', 'code'), piece('Review it', 'review', 'small', [0])], ['claude', api], { claude: { used: 0 }, [api]: { used: 0 } });
  assert.doesNotMatch(onlyClaude[1].reason, /different player/);
  assert.equal(plan.vendorOf(api), 'claude');
  ok('plan: a review goes to a different player kind from the one that wrote what it reviews');

  // parsePieces: invalid
  const bad = {
    'no array': 'I would split it in two.',
    'empty': '[]',
    'too many': JSON.stringify(Array.from({ length: 9 }, (_, i) => piece(`p${i}`, 'code'))),
    'not an object': '["code"]',
    'no title': JSON.stringify([{ type: 'code', size: 'small' }]),
    'blank title': JSON.stringify([piece('   ', 'code')]),
    'long title': JSON.stringify([piece('x'.repeat(81), 'code')]),
    'newline title': JSON.stringify([piece('a\nb', 'code')]),
    'unknown type': JSON.stringify([piece('a', 'video')]),
    'unknown size': JSON.stringify([piece('a', 'code', 'huge')]),
    'depends on itself': JSON.stringify([piece('a', 'code', 'small', [0])]),
    'depends on later': JSON.stringify([piece('a', 'code'), piece('b', 'code', 'small', [2]), piece('c', 'code')]),
    'depends not a list': JSON.stringify([piece('a', 'code'), { ...piece('b', 'code'), depends: 0 }]),
    'depends not integer': JSON.stringify([piece('a', 'code'), piece('b', 'code', 'small', [0.5])]),
    'depends twice': JSON.stringify([piece('a', 'code'), piece('b', 'code', 'small', [0, 0])]),
  };
  for (const [name, text] of Object.entries(bad)) {
    assert.throws(() => plan.parsePieces(text), /\S/, name);
  }
  assert.throws(() => plan.parsePieces('[]'), /1 to 8 pieces/);
  assert.throws(() => plan.parsePieces(JSON.stringify([piece('a', 'video')])), /unknown type/);
  assert.throws(() => plan.parsePieces(null), /no text/);
  ok('plan: parsePieces rejects malformed plans with a clear error');

  assert.deepEqual(core(plan.fallbackPieces('fix  the\nbug', true)), [piece('fix the bug', 'code')]);
  assert.deepEqual(core(plan.fallbackPieces('write a poem', false)), [piece('write a poem', 'writing')]);
  assert.equal(plan.fallbackPieces('write a poem', false)[0].id, 'p1');
  assert.equal(plan.fallbackPieces('write a poem', false)[0].brief, 'write a poem');
  assert.ok(plan.fallbackPieces('y'.repeat(200), false)[0].title.length <= 80);
  ok('plan: the fallback is one piece, code with --code and writing otherwise');

  // An OpenAI API player is a paid chat player of the same vendor as Codex.
  const luna = 'openai:gpt-6-luna';
  assert.deepEqual([plan.kindOf(luna), plan.kindOf('openai'), plan.vendorOf(luna)], ['openai-api', null, 'codex']);
  const [, checkedBy] = plan.assign([{ ...piece('Write', 'writing'), id: 'p1' }, { ...piece('Check', 'review'), id: 'p2', depends: ['p1'] }],
    ['codex', { id: luna, optIn: true }, 'gemini'], { [luna]: { used: 0 }, gemini: { used: 90 } }, { locked: { p1: 'codex' } });
  assert.equal(checkedBy.player, 'gemini');

  // The billing and safety filter, over every type and every player kind.
  const ids = ['claude', 'claude@work', 'codex', 'codex@home', 'gemini', 'openrouter:google/gemini-2.5-pro',
    'anthropic:claude-haiku-5-5', 'openai:gpt-6-luna', 'gemini@x', 'mystery', 'openrouter:nomodel'];
  for (const type of plan.TYPES) {
    for (const id of ids) {
      const kind = plan.kindOf(id);
      const allowed = plan.eligible(id, type);
      if (type === 'code') assert.equal(allowed, ['claude', 'claude@work', 'codex', 'codex@home'].includes(id), `${id} code`);
      if (type === 'image') assert.equal(allowed, ['codex', 'codex@home'].includes(id), `${id} image`);
      if (['gemini', 'openrouter', 'anthropic', 'openai-api'].includes(kind)) assert.notEqual(type === 'code' && allowed, true, `${id} must never get code`);
      if (['gemini@x', 'mystery', 'openrouter:nomodel'].includes(id)) assert.equal(allowed, false, `${id} is not a valid player`);
      if (allowed) assert.ok(plan.strength(id, type) > 0);
      // assign agrees with the filter, alone and among others.
      const [alone] = plan.assign([piece('x', type)], [id]);
      assert.equal(alone.player, allowed && !plan.describe(id).api ? id : null, `${id} ${type} alone`);
      const [named] = plan.assign([piece('x', type)], [{ id, optIn: true }]);
      assert.equal(named.player, allowed ? id : null, `${id} ${type} named`);
      const [mixed] = plan.assign([piece('x', type)], [id, ...ids]);
      assert.ok(mixed.player === null || plan.eligible(mixed.player, type), `${type} went to ${mixed.player}`);
    }
  }
  for (const kind of ['openrouter', 'anthropic', 'openai-api']) {
    for (const type of plan.TYPES) assert.equal(plan.STRENGTHS[kind][type] > 0, ['research', 'writing', 'review'].includes(type), `${kind} ${type}`);
  }
  ok('plan: code goes only to claude or codex, image only to codex, never to an invalid ID (every type x every kind)');

  const everyone = ['openrouter:a/b', 'anthropic:m', 'gemini', 'claude', 'codex'];
  const [image] = plan.assign([piece('Make an icon', 'image')], everyone, { codex: { used: 12, window: 'weekly' } });
  assert.equal(image.player, 'codex');
  assert.equal(image.reason, 'codex: best at image, 12% of weekly used');
  const many = plan.assign(Array.from({ length: 6 }, (_, i) => piece(`c${i}`, 'code')), ['gemini', 'openrouter:a/b', 'anthropic:m', 'claude', 'codex']);
  assert.ok(many.every(p => ['claude', 'codex'].includes(p.player)));
  assert.ok(many.some(p => p.player === 'claude') && many.some(p => p.player === 'codex'), 'ties are spread');
  ok('plan: assign picks codex for image and never gives code to gemini or API players');

  const blocked = plan.assign([piece('code it', 'code')], ['claude', 'codex'], { claude: { used: 0, blocked: 'limit used up' } });
  assert.equal(blocked[0].player, 'codex');
  const none = plan.assign([piece('code it', 'code')], ['claude'], { claude: { used: 0, blocked: 'limit used up' } });
  assert.equal(none[0].player, null);
  assert.match(none[0].reason, /out of usage \(claude\)/);
  ok('plan: blocked players are excluded');

  const tie = plan.assign([piece('code it', 'code')], ['claude', 'codex'], { claude: { used: 80, window: 'five_hour' }, codex: { used: 10 } });
  assert.equal(tie[0].player, 'codex');
  const unknown = plan.assign([piece('code it', 'code')], ['claude', 'codex'], { claude: { used: 60 } });
  assert.equal(unknown[0].player, 'codex', 'unknown usage counts as 50');
  assert.match(unknown[0].reason, /usage unknown/);
  ok('plan: on equal strength the less used player wins');

  const nobody = plan.assign([piece('Draw it', 'image'), piece('Code it', 'code')], ['gemini', 'openrouter:a/b', 'anthropic:m']);
  assert.deepEqual(nobody.map(p => p.player), [null, null]);
  assert.match(nobody[0].reason, /no available player can do image/);
  assert.match(plan.formatPlan(nobody)[1], /^2\. Code it \(code, medium\) -> nobody {2}no available player can do code$/);
  ok('plan: a piece nobody qualifies for is unassigned with the reason');

  // A. Paid API players do not win by default: used only when opted in.
  const or = 'openrouter:a/b', an = 'anthropic:m';
  const busy = { codex: { used: 60 }, gemini: { used: 70 } };
  const [review] = plan.assign([piece('Review the essay', 'review')], ['codex', 'gemini', or], busy);
  assert.equal(review.player, 'codex', 'codex 60% beats openrouter at unknown usage');
  assert.equal(review.billing, 'subscription');
  assert.ok(review.runners_up.every(r => r.player !== or), 'a paid player that is not opted in is not even a runner-up');
  const [geminiOnly] = plan.assign([piece('Review the essay', 'review')], ['gemini', or, an], { gemini: { used: 70 } });
  assert.equal(geminiOnly.player, 'gemini');
  const [optedIn] = plan.assign([piece('Review the essay', 'review')], ['codex', 'gemini', { id: or, optIn: true }], busy);
  assert.equal(optedIn.player, or, 'opted in, it competes on score');
  assert.equal(optedIn.billing, 'paid');
  const [onlyPaid] = plan.assign([piece('Research it', 'research')], [or]);
  assert.equal(onlyPaid.player, null);
  assert.match(onlyPaid.reason, /paid players not opted in: openrouter:a\/b$/);
  const unapproved = plan.assign([{ ...piece('Research it', 'research'), proposed: or }], [or])[0];
  assert.equal(unapproved.player, null);
  assert.equal(unapproved.refused[0].reason, 'paid player, not opted in');
  // N6: a subscription player that is only out of usage does not open the paid fallback.
  const [outOfUsage] = plan.assign([piece('Research it', 'research')], ['claude', or], { claude: { blocked: 'limit used up' } });
  assert.equal(outOfUsage.player, null);
  assert.match(outOfUsage.reason, /every player who can do research is out of usage \(claude\); paid players not opted in: openrouter:a\/b/);
  const [outButOptedIn] = plan.assign([piece('Research it', 'research')], ['claude', { id: or, optIn: true }], { claude: { blocked: 'limit used up' } });
  assert.equal(outButOptedIn.player, or, 'an opted-in paid player still takes it');
  // H1: an avoid covering every subscription player does not open the paid fallback either, from SPAR.md or --prefer.
  for (const from of ['SPAR.md', '--prefer']) {
    const avoidAll = { directives: ['claude*', 'codex*', 'gemini*'].map(player => ({ type: 'avoid', player, from })) };
    for (const type of ['research', 'writing']) {
      const [shut] = plan.assign([piece('Do it', type)], ['claude', 'codex', 'gemini', or], {}, avoidAll);
      assert.equal(shut.player, null, `${from} ${type}`);
      assert.equal(shut.reason, 'subscription players avoided; paid players not opted in: openrouter:a/b');
      const [opened] = plan.assign([piece('Do it', type)], ['claude', 'codex', 'gemini', { id: or, optIn: true }], {}, avoidAll);
      assert.deepEqual([opened.player, opened.billing], [or, 'paid'], `${from} ${type}, opted in`);
    }
  }
  ok('plan: paid API players win only when opted in, even without a subscription alternative');

  // B. A review that depends (transitively) on code never goes to an API player.
  const chain = [piece('Write it', 'code'), piece('Document it', 'writing', 'small', [0]), piece('Review the docs', 'review', 'small', [1])];
  for (const players of [['claude', { id: or, optIn: true }, { id: an, optIn: true }], ['claude', or, an]]) {
    const out = plan.assign(chain, players, { claude: { used: 99 } });
    assert.equal(out[0].player, 'claude');
    assert.equal(out[2].player, null, `review of code went to ${out[2].player}`);
    assert.match(out[2].reason, /^no reviewer: /);
  }
  const apisOnly = plan.assign(chain, [{ id: or, optIn: true }, { id: an, optIn: true }]);
  assert.equal(apisOnly[2].player, null, 'no API player reviews code, even alone and opted in');
  const toGemini = plan.assign(chain, ['claude', 'gemini', { id: or, optIn: true }], { claude: { used: 0 }, gemini: { used: 99 }, [or]: { used: 0 } });
  assert.equal(toGemini[2].player, 'gemini', 'gemini (subscription) may review code');
  assert.equal(plan.dependsOnCode({ depends: ['p2'] }, new Map([['p1', { type: 'code', depends: [] }], ['p2', { type: 'research', depends: ['p1'] }]])), true);
  assert.equal(plan.dependsOnCode({ depends: ['p1'] }, new Map([['p1', { type: 'research', depends: [] }]])), false);
  for (const id of [or, an, 'openrouter:x/y']) assert.equal(plan.eligible({ id, optIn: true }, 'review', { reviewsCode: true }), false);
  for (const id of ['claude', 'codex@home', 'gemini']) assert.equal(plan.eligible(id, 'review', { reviewsCode: true }), true);
  // N1: a paid CLI (on API keys) never reviews code either, even when it is the only reviewer left.
  const keyedClaude = { id: 'claude', kind: 'claude', api: false, billing: 'paid' };
  const keyedCodex = { id: 'codex', kind: 'codex', api: false, billing: 'paid' };
  assert.equal(plan.eligible(keyedClaude, 'review', { seesCode: true }), false);
  assert.equal(plan.eligible(keyedClaude, 'writing', { code: true }), false, 'writing in a code task needs a subscription');
  const paidReview = plan.assign([piece('Write it', 'code'), piece('Review it', 'review', 'small', [0])], ['codex', keyedClaude]);
  assert.equal(paidReview[0].player, 'codex');
  assert.deepEqual([paidReview[1].player, paidReview[1].billing], [null, null], 'neither the writer nor paid claude');
  assert.equal(plan.assign([piece('Write it', 'code'), piece('Review it', 'review', 'small', [0])], ['codex', keyedClaude], { codex: { blocked: 'out' } })[1].player, null);
  // N2: without --code, any piece that depends on code sees it, so writing or research after code stays off paid players.
  for (const type of ['writing', 'research']) {
    const after = plan.assign([piece('Write it', 'code'), piece('Then this', type, 'small', [0])], ['codex', { id: or, optIn: true }, { id: an, optIn: true }], { codex: { used: 99 } });
    assert.equal(after[1].player, 'codex', `${type} after code went to ${after[1].player}`);
    assert.equal(plan.assign([piece('Write it', 'code'), piece('Then this', type, 'small', [0])], [{ id: or, optIn: true }])[1].player, null);
  }
  // N2: in a plan with a code piece, a review with empty depends is still a review of code, and API players leave the pool.
  // S4: it is also a review of claude's code, so claude may not take it either.
  const loose = plan.assign([piece('Write it', 'code'), piece('Review it', 'review')], ['claude', { id: or, optIn: true }, keyedCodex], { claude: { used: 99 } });
  assert.equal(loose[0].player, 'claude');
  assert.deepEqual([loose[1].player, loose[1].billing], [null, null]);
  assert.match(loose[1].reason, /^no reviewer: /);
  const looseSeen = plan.assign([piece('Write it', 'code'), piece('Review it', 'review')], ['claude', 'claude@work', { id: or, optIn: true }], { claude: { used: 99 } }, { locked: { p1: 'claude' } });
  assert.deepEqual([looseSeen[1].player, looseSeen[1].billing], ['claude@work', 'subscription']);
  const looseResearch = plan.assign([piece('Write it', 'code'), piece('Look it up', 'research')], ['claude', { id: or, optIn: true }], { claude: { used: 99 } });
  assert.equal(looseResearch[1].player, 'claude', 'a plan with code is a code task');
  // M1: a paid CLI is left out of a code plan too, even opted in, for a piece that declares no dependency.
  const keyedResearch = plan.assign([piece('Write it', 'code'), piece('Look it up', 'research')], ['claude', { ...keyedCodex, optIn: true }], { claude: { used: 99 }, codex: { used: 0 } });
  assert.deepEqual([keyedResearch[1].player, keyedResearch[1].billing], ['claude', 'subscription']);
  assert.equal(plan.assign([piece('Write it', 'code'), piece('Look it up', 'research')], [{ ...keyedCodex, optIn: true }])[1].player, null);
  assert.equal(plan.whyNot({ ...keyedCodex, optIn: true }, 'research', { code: true }), 'paid players are left out of code tasks');
  // Without a code piece, an opted-in API player may still review.
  assert.equal(plan.assign([piece('Write it', 'writing'), piece('Review it', 'review', 'small', [0])], ['claude', { id: or, optIn: true }], { claude: { used: 99 } })[1].player, or);
  ok('plan: anything that sees code goes only to claude, codex or gemini on a subscription, never a paid player');

  // Grok: named only, billing unknown, text only.
  const seat = { id: 'grok', optIn: true };
  assert.deepEqual(plan.describe(seat), { id: 'grok', kind: 'grok', api: false, billing: 'unknown', optIn: true });
  assert.equal(plan.whyNot(seat, 'code'), 'Grok writes code only as a proposed diff, in spar --code');
  assert.equal(plan.whyNot(seat, 'research', { web: true }), 'no web search');
  assert.match(plan.whyNot(seat, 'writing', { code: true }), /only to Claude Code or Codex/);
  assert.match(plan.whyNot(seat, 'image'), /cannot generate images/);
  // Research on what the task already holds needs no search. Only a clear false from the planner counts.
  for (const [web, who] of [[false, 'grok'], [true, null], [undefined, null], ['false', null], [0, null]]) {
    const [found] = plan.assign(parsedOf([{ ...piece('Compare the notes', 'research'), web }]), [seat], {}, { web: true });
    assert.equal(found.player, who, String(web));
    // The plain list says it as well as the JSON.
    assert.match(plan.formatPlan([found], true)[0], web === false ? /\(research, \w+, no web search\) -> grok/ : /\(research, \w+, searches the web\) -> nobody/);
    assert.match(plan.formatPlan([found], false)[0], /, no web search\)/);
  }
  // The planner's answer about the web counts only when Grok is in the roster. Without Grok a local player takes no
  // research piece of a web run, as before.
  const searchless = () => parsedOf([{ ...piece('Compare the notes', 'research'), web: false }]);
  const local = { id: 'local:glimmer', optIn: true };
  assert.equal(plan.assign(searchless(), [local], {}, { web: true })[0].player, null);
  assert.equal(plan.assign(searchless(), [local, seat], { grok: { used: 99 } }, { web: true })[0].player, 'local:glimmer');
  // Read from a planner's reply: only a research piece keeps its answer about the web.
  const read = type => plan.parsePieces(JSON.stringify([{ ...piece('Piece', type), web: false }]))[0].web;
  assert.deepEqual([read('research'), read('writing')], [false, undefined]);
  assert.match(plan.plannerTask('do it', { roster: plan.rosterLines([seat]), byPiece: true }), /"web": true when it must search[\s\S]*- grok \(unknown\): review 2, research 2 without web search, writing 2, plan 2/);
  for (const [type, ctx] of [['plan'], ['writing'], ['research', {}], ['review', { code: true, seesCode: true }]]) assert.equal(plan.whyNot(seat, type, ctx), null, type);
  const [coded, checked] = plan.assign(parsedOf([piece('Write', 'code'), piece('Check', 'review', 'small', [0])]), ['codex', seat]);
  assert.deepEqual([coded.player, checked.player, checked.billing], ['codex', 'grok', 'unknown']);
  assert.equal(plan.assign(parsedOf([piece('Write', 'writing')]), ['grok'])[0].player, null, 'a bare grok was not named');
  ok('plan: Grok takes writing, planning and reviews when named, never code, and its billing is unknown');

  // C. Under --code, writing goes only to code players and API players leave the pool. Each piece has a mode.
  const codeTask = plan.assign([piece('Change it', 'code'), piece('Write the notes', 'writing'), piece('Look things up', 'research')],
    ['gemini', { id: or, optIn: true }, 'codex'], { gemini: { used: 0 }, codex: { used: 99 } }, { code: true });
  assert.equal(codeTask[1].player, 'codex', 'writing in a code task goes to a code player');
  assert.equal(codeTask[2].player, 'gemini', 'research may still go to gemini, but never the API player');
  assert.deepEqual(codeTask.map(p => p.mode), ['code-worktree', 'chat', 'chat']);
  const chatTask = plan.assign([piece('Write the notes', 'writing')], ['gemini', 'codex'], { gemini: { used: 0 }, codex: { used: 99 } });
  assert.equal(chatTask[0].player, 'gemini', 'without --code, writing is not restricted');
  for (const type of plan.TYPES) assert.equal(plan.modeOf(type), type === 'code' ? 'code-worktree' : 'chat');
  for (const id of [or, an]) for (const type of plan.TYPES) assert.equal(plan.eligible({ id, optIn: true }, type, { code: true }), false, `${id} ${type} in a code task`);
  ok('plan: --code keeps writing on claude or codex, drops API players, and every piece says code-worktree or chat');

  // D. IMAGE_KINDS is a hard allowlist: no strengths table, context or descriptor gets an image past it.
  assert.deepEqual([...plan.IMAGE_KINDS], ['codex']);
  const anyone = ['claude', 'claude@work', 'codex', 'codex@home', 'gemini', or, an, 'openrouter:x/y', 'gemini@x', 'mystery'];
  const everyStrength = Object.fromEntries(Object.keys(plan.STRENGTHS).map(kind => [kind, Object.fromEntries(plan.TYPES.map(t => [t, 3]))]));
  for (const id of anyone) {
    for (const ctx of [{}, { code: true }, { reviewsCode: true }]) {
      for (const desc of [id, { id, optIn: true }, { id, billing: 'paid' }, { id, api: false }]) {
        // An image in a code task or one that depends on code: a paid codex may not draw it.
        const paidSeeing = (ctx.code || ctx.reviewsCode) && desc.billing === 'paid';
        assert.equal(plan.eligible(desc, 'image', ctx), ['codex', 'codex@home'].includes(id) && !paidSeeing, `${JSON.stringify(desc)} image ${JSON.stringify(ctx)}`);
      }
    }
    const [drawn] = plan.assign([piece('Draw it', 'image')], [id], {}, { strengths: everyStrength });
    assert.equal(drawn.player, ['codex', 'codex@home'].includes(id) ? id : null, `${id} image with every strength at 3`);
    const [coded] = plan.assign([piece('Code it', 'code')], [id], {}, { strengths: everyStrength });
    assert.equal(coded.player, ['claude', 'claude@work', 'codex', 'codex@home'].includes(id) ? id : null, `${id} code with every strength at 3`);
  }
  ok('plan: image goes only to codex and code only to claude or codex, even with an edited strengths table');

  // E. Descriptors: a CLI on API keys is paid, follows rule A, and never gets code.
  assert.deepEqual(plan.describe('claude'), { id: 'claude', kind: 'claude', api: false, billing: 'subscription', optIn: false });
  assert.deepEqual(plan.describe(or), { id: or, kind: 'openrouter', api: true, billing: 'paid', optIn: false });
  assert.equal(plan.describe({ id: or, api: false, billing: 'subscription' }).billing, 'paid', 'an API kind is always paid');
  const keyed = { id: 'claude', kind: 'claude', api: false, billing: 'paid' };
  assert.equal(plan.eligible(keyed, 'code'), false);
  assert.equal(plan.eligible(keyed, 'writing'), true);
  const [keyedWriting] = plan.assign([piece('Write it', 'writing')], [keyed, 'gemini'], { claude: { used: 0 }, gemini: { used: 99 } });
  assert.equal(keyedWriting.player, 'gemini', 'the subscription player beats the paid one');
  const [unpaid] = plan.assign([piece('Write it', 'writing')], [keyed]);
  assert.equal(unpaid.player, null);
  assert.match(unpaid.reason, /paid players not opted in: claude/);
  const [keyedAlone] = plan.assign([piece('Write it', 'writing')], [{ ...keyed, optIn: true }]);
  assert.equal(keyedAlone.player, 'claude');
  assert.equal(keyedAlone.billing, 'paid');
  ok('plan: a player descriptor carries billing; a CLI on API keys is paid and follows the paid rule');

  // K. A large piece does not go to a player over 85% used when another can take it. USED_UNKNOWN is 50.
  assert.equal(plan.USED_UNKNOWN, 50);
  const [big] = plan.assign([piece('Write the book', 'writing', 'large')], ['claude', 'gemini'], { claude: { used: 90 }, gemini: { used: 85 } });
  assert.equal(big.player, 'gemini');
  assert.match(big.reason, /others are over 85% used/);
  const [small] = plan.assign([piece('Write a line', 'writing', 'small')], ['claude', 'gemini'], { claude: { used: 90 }, gemini: { used: 85 } });
  assert.equal(small.player, 'claude', 'small pieces only weigh usage');
  const [bigAlone] = plan.assign([piece('Write the book', 'writing', 'large')], ['claude'], { claude: { used: 95 } });
  assert.equal(bigAlone.player, 'claude', 'with nobody else, the busy player still gets it');
  ok('plan: a large piece avoids a player over 85% used when another eligible player exists');

  // M. Per piece: billing, mode, cost estimate, score breakdown and up to 2 runners-up. Strengths and weights are injectable.
  const [rich] = plan.assign([piece('Review it', 'review', 'large')], ['claude', 'codex', 'gemini', 'claude@work'], { claude: { used: 20 }, codex: { used: 10 } });
  assert.deepEqual(rich.score_breakdown, { strength: 30, usage: -2, spread: 0, total: 28 });
  assert.equal(rich.score, 28);
  assert.equal(rich.cost_estimate, 8);
  assert.equal(rich.runners_up.length, 2);
  assert.deepEqual(rich.runners_up[0], { player: 'claude@work', score: 25 });
  assert.equal(rich.source, 'table');
  assert.deepEqual(plan.assign([piece('a', 'writing', 'small'), piece('b', 'writing')], ['claude']).map(p => p.cost_estimate), [1, 3]);
  const flipped = { ...plan.STRENGTHS, gemini: { ...plan.STRENGTHS.gemini, review: 3 }, claude: { ...plan.STRENGTHS.claude, review: 1 } };
  assert.equal(plan.assign([piece('Review it', 'review')], ['claude', 'gemini'], {}, { strengths: flipped })[0].player, 'gemini');
  assert.equal(plan.assign([piece('Review it', 'review')], ['claude', 'claude@work'], { claude: { used: 90 } }, { weights: { used: 0, spread: 1 } })[0].player, 'claude',
    'with usage weighted 0, the first listed wins the tie');
  assert.equal(plan.STRENGTHS.claude.review, 3, 'injecting a table changes nothing saved');
  ok('plan: each piece carries billing, mode, cost, score breakdown and runners-up; strengths and weights are injectable');

  // N. Precedence: locked > directive > players' proposal > table. The hard filter always wins, with a visible reason.
  const both = ['claude', 'codex', 'gemini'];
  const quiet = { claude: { used: 0 }, codex: { used: 0 }, gemini: { used: 0 } };
  const research = [{ ...piece('Look it up', 'research'), id: 'p1' }];
  assert.equal(plan.assign(research, both, quiet)[0].source, 'table');
  assert.equal(plan.assign(research, both, quiet)[0].player, 'gemini');
  const proposedOut = plan.assign([{ ...research[0], proposed: 'codex' }], both, quiet)[0];
  assert.deepEqual([proposedOut.player, proposedOut.source], ['codex', 'players']);
  assert.match(proposedOut.reason, /^codex: proposed by the players/);
  assert.deepEqual(plan.assign(research, both, quiet, { proposals: { p1: 'claude' } }).map(p => [p.player, p.source]), [['claude', 'players']]);
  const directed = plan.assign([{ ...research[0], proposed: 'codex' }], both, quiet, { directives: [{ type: 'research', player: 'claude', from: 'SPAR.md' }] })[0];
  assert.deepEqual([directed.player, directed.source], ['claude', 'directive']);
  assert.match(directed.reason, /^claude: SPAR.md says research: claude/);
  const lastWins = plan.assign(research, both, quiet, { directives: [{ type: 'research', player: 'claude', from: 'SPAR.md' }, { type: 'research', player: 'codex', from: '--prefer' }] })[0];
  assert.deepEqual([lastWins.player, lastWins.source], ['codex', 'directive'], '--prefer (later) beats SPAR.md');
  const lockedOut = plan.assign(research, both, quiet, { locked: { p1: 'codex' }, directives: [{ type: 'research', player: 'claude', from: 'SPAR.md' }] })[0];
  assert.deepEqual([lockedOut.player, lockedOut.source], ['codex', 'locked']);
  // A directive that breaks the hard filter is refused, visibly, and the piece is not silently rerouted.
  const drawing = [{ ...piece('Draw it', 'image'), id: 'p1' }];
  const refusedDirective = plan.assign(drawing,['claude', 'codex', 'gemini'], quiet, { directives: [{ type: 'image', player: 'gemini', from: 'SPAR.md' }] })[0];
  assert.deepEqual(refusedDirective.refused, [{ from: 'SPAR.md', player: 'gemini', reason: 'player cannot generate images' }]);
  assert.match(refusedDirective.reason, /\(SPAR\.md asked for gemini, refused: player cannot generate images\)$/);
  assert.equal(refusedDirective.source, 'table');
  const codeDirective = plan.assign([{ ...piece('Change it', 'code'), id: 'p1' }], ['claude', { id: or, optIn: true }], quiet,
    { directives: [{ type: 'code', player: 'openrouter:*', from: '--prefer' }] })[0];
  assert.equal(codeDirective.player, 'claude');
  assert.equal(codeDirective.refused[0].reason, 'code goes only to Claude Code or Codex on a subscription');
  const badLock = plan.assign(drawing,['claude', 'codex'], quiet, { locked: { p1: 'claude' } })[0];
  assert.equal(badLock.player, 'codex');
  assert.equal(badLock.refused[0].from, 'locked');
  const badProposal = plan.assign([{ ...drawing[0], proposed: 'gemini' }], ['codex', 'gemini'], quiet)[0];
  assert.deepEqual([badProposal.player, badProposal.refused[0].reason], ['codex', 'player cannot generate images']);
  const paidProposal = plan.assign([{ ...research[0], proposed: or }], ['gemini', or], quiet)[0];
  assert.deepEqual([paidProposal.player, paidProposal.refused[0].reason], ['gemini', 'paid player, not opted in']);
  // N3: only --prefer opts in a paid player. A SPAR.md directive naming one is refused, visibly.
  const paidDirective = plan.assign(research, ['gemini', or], quiet, { directives: [{ type: 'research', player: 'openrouter:*', from: '--prefer' }] })[0];
  assert.deepEqual([paidDirective.player, paidDirective.source, paidDirective.billing], [or, 'directive', 'paid']);
  const paidSpar = plan.assign(research, ['gemini', or], quiet, { directives: [{ type: 'research', player: 'openrouter:*', from: 'SPAR.md' }] })[0];
  assert.deepEqual([paidSpar.player, paidSpar.source, paidSpar.billing], ['gemini', 'table', 'subscription']);
  assert.deepEqual(paidSpar.refused, [{ from: 'SPAR.md', player: 'openrouter:*', reason: 'paid player; only --prefer or --players opts in to one, not SPAR.md' }]);
  const paidSparOptedIn = plan.assign(research, ['gemini', { id: or, optIn: true }], quiet, { directives: [{ type: 'research', player: 'openrouter:*', from: 'SPAR.md' }] })[0];
  assert.equal(paidSparOptedIn.player, or, 'SPAR.md may pick a paid player the person listed in --players');
  // A wildcard in SPAR.md matching a paid and a subscription player picks the subscription one, whatever the score.
  const wild = plan.assign(research, ['claude', keyedCodex], { claude: { used: 99 }, codex: { used: 0 } }, { directives: [{ type: 'research', player: 'c*', from: 'SPAR.md' }] })[0];
  assert.deepEqual([wild.player, wild.billing], ['claude', 'subscription']);
  // N5: avoid beats a directive, from SPAR.md or --prefer.
  for (const from of ['SPAR.md', '--prefer']) {
    const avoidWins = plan.assign(research, ['gemini', { id: or, optIn: true }], quiet,
      { directives: [{ type: 'avoid', player: 'openrouter:*', from }, { type: 'research', player: 'openrouter:*', from }] })[0];
    assert.equal(avoidWins.player, 'gemini');
    assert.deepEqual(avoidWins.refused, [{ from, player: 'openrouter:*', reason: 'avoided by a directive' }]);
  }
  // N4: a lock naming a paid, absent or avoided player, or one out of usage, is refused like any other pick.
  for (const [players, options, usageNow, reason] of [
    [['gemini', or], {}, quiet, 'paid player, not opted in'],
    [['gemini'], {}, quiet, 'not available'],
    [['gemini', 'codex'], { directives: [{ type: 'avoid', player: 'codex', from: 'SPAR.md' }] }, quiet, 'avoided by a directive'],
    [['gemini', 'codex'], {}, { ...quiet, codex: { blocked: 'limit used up' } }, 'out of usage'],
  ]) {
    const lock = players.includes(or) ? or : 'codex';
    const out = plan.assign(research, players, usageNow, { ...options, locked: { p1: lock } })[0];
    assert.equal(out.player, 'gemini', reason);
    assert.notEqual(out.source, 'locked');
    assert.deepEqual(out.refused, [{ from: 'locked', player: lock, reason }]);
  }
  const lockedOptIn = plan.assign(research, ['gemini', { id: or, optIn: true }], quiet, { locked: { p1: or } })[0];
  assert.deepEqual([lockedOptIn.player, lockedOptIn.source], [or, 'locked']);
  // N8: lock and directive paths honour an injected strengths table too.
  const noResearch = { ...plan.STRENGTHS, codex: { ...plan.STRENGTHS.codex, research: 0 } };
  assert.equal(plan.assign(research, both, quiet, { strengths: noResearch, locked: { p1: 'codex' } })[0].source, 'table');
  assert.equal(plan.assign(research, both, quiet, { strengths: noResearch, directives: [{ type: 'research', player: 'codex', from: '--prefer' }] })[0].source, 'table');
  // avoid drops players; a directive for an unavailable player says so.
  const avoided = plan.assign(research, ['gemini', 'codex'], quiet, { directives: [{ type: 'avoid', player: 'gemini', from: 'SPAR.md' }] })[0];
  assert.equal(avoided.player, 'codex');
  const missing = plan.assign(research, ['gemini'], quiet, { directives: [{ type: 'research', player: 'codex', from: '--prefer' }] })[0];
  assert.equal(missing.player, 'gemini');
  assert.match(missing.reason, /\(--prefer asked for codex, not available\)$/);
  // An avoid of a model also holds where the default model of a seat is not known.
  const avoidOf = player => ({ type: 'avoid', player, from: 'SPAR.md' });
  const haiku = { id: 'claude', model: 'haiku' };
  const wrong = [];
  for (const [type, players, used, avoid, expected] of [
    ['writing', ['claude', 'codex'], [0, 50], 'claude:opus', 'codex'],
    ['writing', ['claude', 'codex'], [0, 50], 'claude:opus*', 'codex'],
    ['writing', ['claude', 'codex'], [0, 50], 'claude:*', 'codex'],
    ['writing', [haiku, 'codex'], [0, 50], 'claude:opus', 'claude'],
    ['writing', [{ id: 'claude', reported: 'claude-haiku-5-5' }, 'codex'], [0, 50], 'claude:opus', 'claude'],
    ['writing', ['claude', 'codex'], [0, 50], 'claude@work:opus', 'claude'],
    ['research', ['codex', 'claude'], [0, 50], 'codex:gpt-6.3-astra', 'claude'],
    ['research', ['gemini', 'codex'], [], 'agy:pro', 'codex'],
    ['research', ['gemini'], [], 'gemini:gemini-2.5-flash*', 'gemini'],
    ['research', ['gemini', 'codex'], [], 'gemini:*', 'codex'],
    ['research', ['gemini', 'codex'], [], 'gemini:g*', 'codex'],
    ['research', ['gemini', 'codex'], [], 'gemini:gemini-*', 'codex'],
  ]) {
    const usageNow = Object.fromEntries(used.map((value, i) => [players[i].id ?? players[i], { used: value }]));
    const got = plan.assign([piece('Do it', type)], players, usageNow, { directives: [avoidOf(avoid)] })[0].player;
    if (got !== expected) wrong.push(`${avoid}: ${got}, not ${expected}`);
  }
  assert.deepEqual(wrong, []);
  assert.equal(plan.assign([piece('Write', 'writing')], ['claude'], {},
    { directives: [{ type: 'writing', player: 'claude:opus', from: 'SPAR.md' }] })[0].source, 'table');
  // A Gemini API model in a pattern names the key seat, not the subscription seat with that model.
  const lite = 'agy:gemini-2.5-flash-lite';
  const keyOnly = { directives: [{ type: 'avoid', player: 'gemini:gemini-2.5-flash*', from: '--prefer' }] };
  assert.equal(plan.assign(research, [lite], {}, keyOnly)[0].player, lite);
  // A reported name must also resolve to a Gemini seat.
  const pond = { id: 'agy:pond', reported: 'gemini-2.5-flash-pond@latest' };
  assert.equal(plan.assign(research, [pond], {}, keyOnly)[0].player, pond.id);
  assert.equal(plan.assign(research, [{ id: 'gemini:gemini-2.5-flash-lite', optIn: true }], {}, keyOnly)[0].player, null);
  ok('plan: locked, then directive, then the players, then the table; filter-breaking choices are refused with a reason');

  // SPAR.md and --prefer.
  const sparFile = [
    '# Project notes', 'Keep answers short.', '',
    '```spar-players', 'review: codex', 'image: codex  # only codex draws', 'research: gemini', 'avoid: openrouter:*',
    'video: codex', 'review codex', 'writing: not a player!', '', '```', `Use British spelling.${RLO}`,
  ].join('\n');
  const spar = plan.parseSparFile(sparFile);
  assert.deepEqual(spar.directives, [
    { type: 'review', player: 'codex', from: 'SPAR.md' }, { type: 'image', player: 'codex', from: 'SPAR.md' },
    { type: 'research', player: 'gemini', from: 'SPAR.md' }, { type: 'avoid', player: 'openrouter:*', from: 'SPAR.md' }]);
  assert.equal(spar.problems.length, 3);
  assert.match(spar.problems.join('\n'), /"video" is not a piece type/);
  assert.match(spar.problems.join('\n'), /"review codex" is not "type: player"/);
  assert.match(spar.problems.join('\n'), /"not" is not "type: player"|not a player/);
  assert.equal(spar.context, '# Project notes\nKeep answers short.\n\n\nUse British spelling.');
  assert.deepEqual(plan.parseSparFile('Just prose.'), { directives: [], context: 'Just prose.', problems: [] });
  assert.deepEqual(plan.parsePrefer('review=codex'), { type: 'review', player: 'codex', from: '--prefer' });
  assert.deepEqual(plan.parsePrefer('avoid=anthropic:*'), { type: 'avoid', player: 'anthropic:*', from: '--prefer' });
  for (const bad of ['review', '=codex', 'review=', 'video=codex', 'review=bogus player']) assert.throws(() => plan.parsePrefer(bad), /\S/, bad);
  assert.equal(plan.matchesPattern('openrouter:*', or), true);
  assert.equal(plan.matchesPattern('codex', 'codex@home'), false);
  ok('plan: SPAR.md spar-players blocks and --prefer parse into directives; prose goes to the planner');

  // The planner prompt asks for ids, a brief and a proposed player, and shows the roster and SPAR.md notes.
  const prompt = plan.plannerTask('do it', { code: true, roster: plan.rosterLines(['claude', or], { code: true }), context: 'Keep it short.' });
  assert.match(prompt, /Keep the full scope. Split oversized work into shippable steps/);
  assert.match(prompt, /Start with the brief's acceptance criteria/);
  assert.match(prompt, /"id": "p1"/);
  assert.match(prompt, /"brief": "<instructions and acceptance criteria/);
  assert.match(prompt, /"player": /);
  assert.match(prompt, /- claude \(subscription\): code 3, review 3, research 2, writing 3, plan 3/);
  assert.match(prompt, /- openrouter:a\/b \(paid\): nothing in this task/);
  assert.match(prompt, /Notes from the project \(SPAR\.md\):\nKeep it short\./);
  ok('plan: the planner prompt asks for ids, briefs and proposals, with the roster and project notes');

  // End to end with the stand-in CLIs: the planner is one ordinary chat turn on the least used player.
  const reply = '<answer>' + JSON.stringify([piece('Write the parser', 'code'), piece('Make an icon', 'image', 'small'),
    piece('Find prior art', 'research', 'small'), piece('Review the parser', 'review', 'small', [0])]) + '</answer>';
  const incomplete = run(['plan', '--players', 'codex', '--json', 'write and review'],
    { history: true, env: { FAKE_REPLY: JSON.stringify(pair) } });
  assert.equal(incomplete.status, 3, incomplete.stderr);
  const unreviewed = JSON.parse(incomplete.stdout);
  assert.equal(unreviewed.ok, false);
  assert.equal(unreviewed.pieces[1].player, null);
  assert.match(unreviewed.pieces[1].reason, /^no reviewer: .+/);
  // S4 fix 1: a model suffix is the same account, in the plan CLI and in profileAccount itself.
  const suffixed = run(['plan', '--players', 'codex,codex:gpt-6.3-astra', '--json', 'write and review'],
    { history: true, env: { FAKE_REPLY: JSON.stringify(pair) } });
  assert.equal(suffixed.status, 3, suffixed.stderr);
  assert.equal(JSON.parse(suffixed.stdout).pieces[1].player, null);
  assert.match(JSON.parse(suffixed.stdout).pieces[1].reason, /^no reviewer: /);
  const writingPair = [piece('Draft it', 'writing'), pair[1]];
  for (const players of ['claude,claude:River-X', 'codex,codex:Finch.2']) {
    const result = run(['plan', '--use-api-keys', '--players', players, '--json', 'write and review'],
      { history: true, env: { OPENAI_API_KEY: 'fake-key', FAKE_REPLY: JSON.stringify(writingPair) } });
    assert.equal(result.status, 3, players + result.stderr);
    const [writer, review] = JSON.parse(result.stdout).pieces;
    assert.ok(writer.player);
    assert.equal(review.player, null);
    assert.match(review.reason, /^no reviewer: /);
  }
  const { profileAccount, keyAccount } = require('../lib/players');
  assert.deepEqual(['claude:River-X', 'codex:Finch.2'].map(keyAccount), ['claude:api-key', 'codex:api-key']);
  assert.equal(profileAccount('codex:gpt-6.3-astra'), profileAccount('codex'));
  assert.equal(profileAccount('claude@business:River-X'), profileAccount('claude@business'));
  assert.notEqual(profileAccount('claude@business'), profileAccount('claude'));
  const namedModel = run(['plan', '--players', 'codex:Finch.2,claude', '--json', 'build a parser'],
    { history: true, env: { FAKE_REPLY: reply } });
  assert.equal(namedModel.status, 0, namedModel.stderr);
  assert.deepEqual(JSON.parse(namedModel.stdout).models, { codex: 'Finch.2' });
  assert.match(namedModel.log.trim().split('\n').at(-1), /"-m","Finch.2"/);
  const autoMatch = run(['--auto', '--turns', '2', 'check'], { pass: 2 });
  assert.match(autoMatch.stderr, /skipped: Gemini, roster limit 2/);
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-fable-'));
  try {
    const preload = path.join(fixture, 'budget.cjs');
    // A subscription with room changes no automatic pick: the paid player is still quoted.
    fs.writeFileSync(preload, `require(${JSON.stringify(require.resolve('../lib/hub/run-players'))}).budgetStatus = () => ({ ok: true });` +
      `require(${JSON.stringify(require.resolve('../lib/hub/subscription-fable'))}).choose = () => 'claude';`);
    const env = { NODE_OPTIONS: '--require ' + JSON.stringify(preload), FAKE_REPLY: JSON.stringify([piece('Review', 'review')]) };
    const line = 'skipped: anthropic:claude-fable-5-2, paid API player; name it to use it (about $5.12 per turn)';
    const match = run(['--auto', '--no-web', '--turns', '2', 'Review this'], { pass: 2, env });
    const preview = run(['plan', '--no-web', 'Review this'], { history: true, env });
    const json = run(['plan', '--no-web', '--json', 'Review this'], { history: true, env });
    for (const result of [match, preview, json]) assert.equal(result.status, 0, result.stderr);
    const data = JSON.parse(json.stdout);
    assert.deepEqual([match.stderr, preview.stdout, data.notices.join('\n')].map(text => text.split(line).length - 1), [1, 1, 1]);
    assert.ok(!data.players.includes('anthropic:claude-fable-5-2'));
    assert.equal(data.models?.claude, undefined);
  } finally { fs.rmSync(fixture, { recursive: true, force: true }); }
  ok('automatic matches and plans quote a paid Fable turn without seating it');
  const offlinePlan = run(['plan', '--json', '--no-web', '--prefer', 'writing=gemini', 'write'],
    { history: true, env: { FAKE_REPLY: JSON.stringify([piece('Write', 'writing')]) } });
  assert.ok(JSON.parse(offlinePlan.stdout).notices.includes('Gemini may still search the web even when web is off.'));
  const signedOut = run(['plan', '--json', 'check'], { history: true, env: { FAKE_REPLY: reply, FAKE_SIGNED_OUT: 'agy' } });
  assert.ok(JSON.parse(signedOut.stdout).notices.includes('skipped: Gemini, not signed in'));
  assert.match(signedOut.stderr, /Skipping gemini: not signed in/);
  const textPlan = run(['plan', 'check'], { history: true, env: { FAKE_REPLY: reply, FAKE_SIGNED_OUT: 'agy' } });
  assert.match(textPlan.stdout, /skipped: Gemini, not signed in/);
  assert.doesNotMatch(textPlan.stderr, /Skipping gemini: not signed in/);
  // A low Gemini reading with no verified account cannot outrank the first candidate.
  const automatic = run(['plan', 'build a parser with an icon'], { history: true, env: { FAKE_REPLY: reply } });
  assert.match(automatic.stderr, /Asking claude to split the task/);
  // The Gemini stand-in always answers "Gemini answer", so its plan falls back to one piece: exit 3.
  let r = run(['plan', '--players', 'gemini,claude,codex', 'build a parser with an icon'], { history: true, env: { FAKE_REPLY: reply } });
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, /Asking gemini to split the task/);
  assert.ok(!/^(claude|codex) /m.test(r.log), 'only the planner ran');
  const agyArgs = JSON.parse(fs.readFileSync(path.join(r.state, 'agy.log'), 'utf8').trim().split('\n')[0]).args;
  assert.equal(agyArgs[agyArgs.indexOf('--effort') + 1], 'low', 'gemini plans on low effort');
  assert.ok(!agyArgs.includes('--model'), 'no model name is guessed for gemini');
  // claude and codex have unknown usage (a tie at 50): the first listed plans, on haiku.
  r = run(['plan', '--players', 'claude,codex,gemini', 'build a parser with an icon'], { history: true, env: { FAKE_REPLY: reply, FAKE_SIGNED_OUT: 'agy' } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /Skipping gemini: not signed in/);
  const lines = r.stdout.trim().split('\n');
  assert.match(lines[0], /^1\. Write the parser \(code, medium\) -> claude {2}claude: /, r.stderr);
  assert.match(lines[1], /^2\. Make an icon \(image, small\) -> codex {2}codex: best at image/);
  assert.match(lines[2], /^3\. Find prior art \(research, small\) -> (claude|codex) /);
  assert.match(lines[3], /^4\. Review the parser \(review, small, after 1\) -> /);
  assert.equal(lines.at(-1), 'Plan only. Nothing was run.');
  const calls = r.log.trim().split('\n').filter(line => line.startsWith('claude '));
  assert.equal(calls.length, 1, 'one planner turn');
  const args = JSON.parse(calls[0].slice('claude '.length));
  assert.equal(args[args.indexOf('--model') + 1], 'haiku');
  assert.ok(!r.log.split('\n').some(line => line.startsWith('codex ')), 'nothing else ran');
  assert.match(r.prompt(1), /JSON array/);
  assert.match(r.prompt(1), /build a parser with an icon/);
  ok('plan: spar plan runs one cheap planner turn and prints one line per piece');

  const iconOptions = { history: true, env: { FAKE_REPLY: JSON.stringify([piece('Make an icon', 'image')]) } };
  const single = ['plan', '--players', 'claude,codex', 'make an icon'];
  const skipped = 'skipped: Claude, no matching capability';
  r = run(single, iconOptions);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.split('\n').includes(skipped), r.stdout);
  assert.deepEqual(JSON.parse(run([...single, '--json'], iconOptions).stdout).notices, [skipped]);

  r = run(['plan', '--json', '--planner', 'codex', '--players', 'claude,codex', 'build a parser'], { history: true, env: { FAKE_REPLY: reply } });
  assert.equal(r.status, 0, r.stderr);
  const json = JSON.parse(r.stdout);
  assert.equal(json.version, 1);
  assert.equal(json.ok, true);
  assert.equal(json.planner, 'codex');
  assert.equal(json.fallback, null);
  assert.deepEqual(json.players, ['claude', 'codex']);
  assert.equal(json.pieces.length, 4);
  assert.deepEqual(json.pieces.map(p => p.id), ['p1', 'p2', 'p3', 'p4']);
  assert.deepEqual(json.pieces[3].depends, ['p1']);
  assert.deepEqual(json.pieces.map(p => p.mode), ['code-worktree', 'chat', 'chat', 'chat']);
  assert.deepEqual(json.pieces.map(p => p.cost_estimate), [3, 1, 1, 1]);
  assert.ok(json.pieces.every(p => p.billing === 'subscription' && p.source === 'table' && p.score_breakdown && Array.isArray(p.runners_up) && p.runners_up.length <= 2));
  assert.equal(json.pieces[1].player, 'codex');
  assert.equal(json.pieces[2].player === 'gemini', false);
  const codexCall = r.log.split('\n').find(line => line.startsWith('codex '));
  assert.ok(codexCall);
  assert.ok(codexCall.includes('model_reasoning_effort=low'), 'codex plans on low effort');
  assert.ok(!/"-m"/.test(codexCall), 'no model name is guessed for codex');
  ok('plan: --json, --planner and --players; JSON has version, ids, mode, billing, cost, scores and runners-up');

  // --json: stdout is only the JSON, even with skip lines, fallbacks and usage notices on stderr.
  // Its own HOME, so no cached Gemini usage from earlier tests hides the 95% reading.
  const freshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-plan-home-'));
  r = run(['plan', '--json', '--planner', 'gemini', '--players', 'gemini,openrouter:a/b', 'tidy the readme'],
    { history: true, env: { FAKE_AGY_FIVE_HOUR: '5%', OPENROUTER_API_KEY: '', HOME: freshHome, USERPROFILE: freshHome } });
  fs.rmSync(freshHome, { recursive: true, force: true });
  assert.equal(r.status, 3, r.stderr);
  const fellBack = JSON.parse(r.stdout);
  assert.equal(fellBack.ok, false);
  assert.equal(fellBack.usage.gemini.account, 'account unknown');
  assert.equal(fellBack.usage.gemini.stale, false);
  assert.match(fellBack.fallback, /JSON array/);
  assert.match(r.stderr, /Skipping openrouter:a\/b: no OpenRouter key\./);
  assert.match(r.stderr, /Using one piece for the whole task/);
  assert.match(r.stderr, /gemini usage: /, 'quiet still shows usage notices');
  ok('plan: with --json stdout parses as JSON and everything else goes to stderr; quiet mode keeps usage notices');

  r = run(['plan', '--code', '--planner', 'claude', '--players', 'claude,codex', 'build a parser'],
    { history: true, env: { FAKE_REPLY: '<answer>' + JSON.stringify([piece('Write the parser', 'code')]) + '</answer>' } });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.prompt(1).includes(CODING_REQUIREMENTS));
  ok('plan: a coding planner receives the shared coding requirements');

  for (const [env, code] of [[{ FAKE_REPLY: 'Sorry, here is prose only.' }, false], [{ FAKE_REPLY: '[{"title":"x","type":"video","size":"small"}]' }, true]]) {
    r = run(['plan', ...(code ? ['--code'] : []), 'tidy the readme'], { history: true, env });
    assert.equal(r.status, 3, r.stderr);
    assert.match(r.stderr, /Using one piece for the whole task/);
    const out = r.stdout.trim().split('\n');
    assert.equal(out.length, 4);
    assert.ok(out.includes('skipped: Gemini, ' + (code ? 'no matching capability' : 'another player ranked higher')));
    assert.ok(out.includes('skipped: ChatGPT, another player ranked higher'));
    assert.equal(out[3], 'Plan only. Nothing was run.');
    assert.match(out[0], code ? /^1\. tidy the readme \(code, medium\) -> (claude|codex) / : /^1\. tidy the readme \(writing, medium\) -> claude /);
  }
  r = run(['plan', '--players', 'gemini', 'tidy the readme'], { history: true, env: { FAKE_SIGNED_OUT: 'agy' } });
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, /no signed-in chat player/);
  assert.match(r.stdout, /-> nobody {2}no available player can do writing/);
  ok('plan: bad planner output falls back to one piece and exits 3');

  // Exit 3 also when the split worked but a piece has nobody.
  r = run(['plan', '--json', '--players', 'claude', 'build a parser with an icon'], { history: true, env: { FAKE_REPLY: reply } });
  assert.equal(r.status, 3, r.stderr);
  assert.equal(JSON.parse(r.stdout).ok, false);
  assert.equal(JSON.parse(r.stdout).pieces[1].player, null);
  ok('plan: an unassigned piece exits 3 with ok: false');

  // SPAR.md and --prefer steer this plan only.
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-plan-md-'));
  try {
    const notes = 'Prefer short pieces.\n' + 'Juniper '.repeat(8500) + 'Orchard notes.';
    fs.writeFileSync(path.join(folder, 'SPAR.md'), notes + '\n\n```spar-players\nresearch: codex\nimage: claude\nbogus line\n```\n');
    r = run(['plan', '--json', '--players', 'claude,codex', 'build a parser with an icon'], { history: true, cwd: folder, env: { FAKE_REPLY: reply } });
    assert.equal(r.status, 0, r.stderr);
    let steered = JSON.parse(r.stdout);
    assert.deepEqual([steered.pieces[2].player, steered.pieces[2].source], ['codex', 'directive']);
    assert.deepEqual([steered.pieces[1].player, steered.pieces[1].source], ['codex', 'table'], 'image: claude is refused, not rerouted silently');
    assert.match(r.stderr, /Piece p2: SPAR\.md asked for claude, refused: player cannot generate images\./);
    assert.match(r.stderr, /SPAR\.md: skipped "bogus line" is not "type: player"/);
    assert.match(r.prompt(1), /Notes from the project \(SPAR\.md\):\nPrefer short pieces\./);
    assert.ok(r.prompt(1).includes(notes));
    assert.match(r.prompt(1), /Players available/);
    assert.doesNotMatch(r.prompt(1), /spar-players/);
    r = run(['plan', '--json', '--players', 'claude,codex', '--prefer', 'research=claude', 'build a parser with an icon'], { history: true, cwd: folder, env: { FAKE_REPLY: reply } });
    steered = JSON.parse(r.stdout);
    assert.deepEqual([steered.pieces[2].player, steered.pieces[2].source], ['claude', 'directive'], '--prefer beats SPAR.md');
    assert.equal(plan.STRENGTHS.codex.research, 2, 'nothing saved changed');
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
  // The players' proposal is used when it passes the filter.
  const proposing = '<answer>' + JSON.stringify([{ ...piece('Find prior art', 'research', 'small'), player: 'codex' }]) + '</answer>';
  r = run(['plan', '--json', '--players', 'claude,codex', 'find prior art'], { history: true, env: { FAKE_REPLY: proposing } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([JSON.parse(r.stdout).pieces[0].player, JSON.parse(r.stdout).pieces[0].source], ['codex', 'players']);
  ok('plan: SPAR.md directives and --prefer steer one plan; refused directives are shown; proposals are used');

  r = run(['plan', '--players', 'bogus', 'x'], { history: true });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Invalid player ID bogus/);
  ok('plan: invalid player IDs are refused');

  // CLI error paths.
  for (const [args, message] of [
    [['plan'], /Give a task/],
    [['plan', '   '], /Give a task/],
    [['plan', '--wat', 'x'], /Unknown option --wat/],
    [['plan', '--planner'], /--planner needs a value/],
    [['plan', '--planner', 'bogus', 'x'], /Invalid --planner player ID/],
    [['plan', '--planner', 'openrouter:a/b', 'x'], /openrouter:a\/b can't plan/],
    [['plan', '--planner', 'anthropic:claude-haiku-5-5', 'x'], /can't plan/],
    [['plan', '--players', ' , ', 'x'], /--players needs at least one/],
    [['plan', '--prefer', 'video=codex', 'x'], /"video" is not a piece type/],
    [['plan', '--prefer', 'review', 'x'], /--prefer needs type=player/],
    // N7: code pieces run only on plans, so a --code plan on API keys is refused up front.
    [['plan', '--code', '--use-api-keys', 'x'], /--use-api-keys can't be used with --code/],
  ]) {
    r = run(args, { history: true });
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stderr}`);
    assert.match(r.stderr, message);
    assert.equal(r.stdout, '');
    assert.equal(r.log, '', 'nothing ran');
  }
  ok('plan: a missing task, an unknown flag and a bad --planner are refused before anything runs');

  // API players: skipped without their key, and never the default planner.
  const hasAnthropicKey = require('../lib/anthropic').hasKey();
  r = run(['plan', '--players', 'openrouter:a/b,anthropic:claude-haiku-5-5,gemini:gemini-2.5-flash-lite,claude', 'tidy the readme'],
    { history: true, env: { FAKE_REPLY: reply, OPENROUTER_API_KEY: '' } });
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, /Skipping openrouter:a\/b: no OpenRouter key\./);
  if (!hasAnthropicKey) assert.match(r.stderr, /Skipping anthropic:claude-haiku-5-5: no Anthropic key\./);
  assert.match(r.stderr, /Skipping gemini:gemini-2\.5-flash-lite: no Gemini API key\./);
  // hasKey itself, independent of this machine's Keychain.
  const { hasKey } = require('../lib/anthropic');
  assert.equal(hasKey(() => 'sk-ant-test\n'), true);
  assert.equal(hasKey(() => ''), false);
  assert.equal(hasKey(() => null), false);
  assert.equal(hasKey(() => undefined), false);
  assert.equal(hasKey(() => { throw new Error('Keychain lookup failed.'); }), false);
  assert.match(r.stderr, /Asking claude to split the task/);
  r = run(['plan', '--json', '--players', 'openrouter:a/b,claude', 'tidy the readme'],
    { history: true, env: { FAKE_REPLY: reply, OPENROUTER_API_KEY: 'sk-or-test' } });
  assert.equal(r.status, 3, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).players, ['openrouter:a/b', 'claude']);
  assert.equal(JSON.parse(r.stdout).planner, 'claude', 'an API player is never the default planner, even listed first');
  r = run(['plan', '--players', 'openrouter:a/b', 'tidy the readme'], { history: true, env: { OPENROUTER_API_KEY: 'sk-or-test' } });
  assert.equal(r.status, 3, r.stderr, 'no planner: the one-piece fallback');
  assert.match(r.stdout, /-> openrouter:a\/b /, 'opted in with --players, the API player takes the writing piece');
  assert.match(r.stderr, /no signed-in chat player is available to plan/);
  assert.equal(r.log, '');
  ok('plan: API players without a key are skipped and are never the default planner');

  // N7: under --use-api-keys the planner turn still runs on the subscription (it never takes keys),
  // so claude and codex can still plan; their pieces are marked paid.
  r = run(['plan', '--json', '--use-api-keys', '--players', 'claude', 'find prior art'],
    { history: true, env: { FAKE_REPLY: '<answer>' + JSON.stringify([piece('Find prior art', 'research', 'small')]) + '</answer>' } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).planner, 'claude');
  assert.equal(JSON.parse(r.stdout).pieces[0].billing, 'paid');
  // A Claude player with paid overage on, or under a managed policy, is paid too; without either it is a subscription.
  const oneResearch = { FAKE_REPLY: '<answer>' + JSON.stringify([piece('Find prior art', 'research', 'small')]) + '</answer>' };
  const billingHome = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-plan-billing-'));
  try {
    const homeEnv = { HOME: billingHome, USERPROFILE: billingHome };
    const billing = env => {
      const out = run(['plan', '--json', '--players', 'claude', 'find prior art'], { history: true, env: { ...oneResearch, ...homeEnv, ...env } });
      assert.equal(out.status, 0, out.stderr);
      const piece0 = JSON.parse(out.stdout).pieces[0];
      assert.equal(piece0.player, 'claude');
      return piece0.billing;
    };
    assert.equal(billing({}), 'subscription');
    const policy = path.join(billingHome, 'managed-settings.json');
    fs.writeFileSync(policy, '{"permissions":{}}');
    assert.equal(billing({ SPAR_MANAGED_PATHS: policy }), 'paid', 'managed Claude counts as paid');
    assert.equal(run(['players', 'overage', 'claude', 'on'], { env: homeEnv }).status, 0);
    assert.equal(billing({}), 'paid', 'paid overage on counts as paid');
    const auto = run(['plan', '--json', 'find prior art'], { history: true, env: { ...oneResearch, ...homeEnv, FAKE_SIGNED_OUT: 'agy' } });
    assert.equal(JSON.parse(auto.stdout).planner, 'codex', 'paid extra usage cannot auto-plan');
    assert.equal(run(['players', 'overage', 'claude', 'off'], { env: homeEnv }).status, 0);
    assert.equal(billing({}), 'subscription');
    // An unreadable usage store fails closed: nothing is planned as a subscription piece (the billing
    // check treats it as possible overage, and the planner turn itself refuses an invalid usage file).
    const usageFile = path.join(billingHome, '.spar', 'usage.json');
    fs.writeFileSync(usageFile, '{ not json');
    const unreadable = run(['plan', '--json', '--players', 'claude', 'find prior art'], { history: true, env: { ...oneResearch, ...homeEnv } });
    assert.notEqual(unreadable.status, 0);
    assert.doesNotMatch(unreadable.stdout, /"billing":\s*"subscription"/);
    assert.match(unreadable.stderr, /Invalid spar usage file/);
  } finally { fs.rmSync(billingHome, { recursive: true, force: true }); }
  // N5: avoid applies to the planner choice; a plan: directive picks among the rest. No recall for the planner turn.
  const avoidFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-plan-avoid-'));
  try {
    fs.writeFileSync(path.join(avoidFolder, 'SPAR.md'), '```spar-players\navoid: claude\n```\n');
    r = run(['plan', '--json', '--players', 'claude,codex', 'build a parser'], { history: true, cwd: avoidFolder, env: { FAKE_REPLY: reply } });
    assert.equal(JSON.parse(r.stdout).planner, 'codex', 'an avoided player does not plan');
    assert.doesNotMatch(r.prompt(1), /recall/i, 'the planner prompt carries no recall brief or tools');
    fs.writeFileSync(path.join(avoidFolder, 'SPAR.md'), '```spar-players\nplan: codex\n```\n');
    r = run(['plan', '--json', '--players', 'claude,codex', 'build a parser'], { history: true, cwd: avoidFolder, env: { FAKE_REPLY: reply } });
    assert.equal(JSON.parse(r.stdout).planner, 'codex', 'a plan: directive picks the planner');
  } finally { fs.rmSync(avoidFolder, { recursive: true, force: true }); }
  ok('plan: --use-api-keys, paid overage on or a managed Claude policy make pieces paid; avoid and plan: directives steer the planner');

  // Calm output: only the asking line and the plan, no match banner.
  r = run(['plan', '--players', 'claude,codex', 'build a parser'], { history: true, env: { FAKE_REPLY: reply } });
  assert.equal(r.status, 0, r.stderr);
  // Without node:sqlite (Node 20 and older) history is queued for import, and that one notice is kept.
  assert.equal(r.stderr.split('\n').filter(line => line.trim() && !/^\s*Match history queued for import at /.test(line)).join('\n').trim(), 'Asking claude to split the task.', r.stderr);
  for (const noise of [/SPAR/, / vs /, /serves|opens the rally|steps up/, /score/, /thinking/, /turn 1/]) assert.doesNotMatch(r.stderr, noise);
  ok('plan: the planner turn prints only "Asking <player> to split the task." and the plan');

  // An explicit planner that can't run is an error, not a silent fallback.
  // An explicit --planner gets the same installed and signed-in checks as candidates, before it runs.
  r = run(['plan', '--planner', 'gemini', '--players', 'claude', 'tidy the readme'], { history: true, env: { FAKE_SIGNED_OUT: 'agy' } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /gemini couldn't plan this task: not signed in\./);
  assert.doesNotMatch(r.stderr, /Using one piece|Asking/);
  assert.equal(r.stdout, '');
  assert.ok(!fs.existsSync(path.join(r.state, 'agy.log')), 'the planner never ran');
  r = run(['plan', '--planner', 'codex', 'tidy the readme'], { history: true, env: { FAKE_FAIL: 'codex' } });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /codex couldn't plan this task\./);
  assert.equal(r.stdout, '');
  r = run(['plan', '--players', 'codex', 'tidy the readme'], { history: true, env: { FAKE_FAIL: 'codex' } });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Pick another with --planner\./);
  assert.equal(r.stdout, '');
  ok('plan: an explicit planner that cannot run says so and exits non-zero');

  // Ctrl-C during the planner turn: no plan, exit 130. child.kill('SIGINT') force-kills on Windows, so
  // this runs where a real SIGINT can be sent (as test/audit.js does).
  if (process.platform !== 'win32') {
    r = spawnInterrupted();
    assert.equal(r.status, 130, r.stderr);
    assert.equal(r.stdout, '');
    assert.doesNotMatch(r.stderr, /Using one piece|Plan only/);
  }
  ok('plan: Ctrl-C during the planner turn stops without a plan and exits 130');

  // The planner turn's history record is complete, like any match's.
  const DatabaseSync = require('../lib/hub/store').sqlite();
  if (DatabaseSync) {
    const hub = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-plan-hub-'));
    try {
      r = run(['plan', '--players', 'claude,codex', 'build a parser'], { history: true, env: { FAKE_REPLY: reply, SPAR_HUB_DIR: hub } });
      assert.equal(r.status, 0, r.stderr);
      const db = new DatabaseSync(path.join(hub, 'spar.db'), { readOnly: true });
      try {
        const records = db.prepare('SELECT raw_json FROM matches').all().map(row => JSON.parse(row.raw_json));
        assert.equal(records.length, 1);
        const [record] = records;
        assert.equal(record.kind, 'plan', 'the planner turn is tagged as a plan turn');
        assert.equal(record.mode, 'chat');
        assert.ok(record.ended_at && Number.isFinite(record.duration_ms), 'ended');
        assert.equal(record.exit_code, 0);
        assert.equal(record.turn_limit, 1);
        assert.deepEqual(record.players.map(p => p.id), ['claude', 'claude']);
        assert.equal(record.outcome.ended_reason, 'limit');
        assert.equal(record.outcome.completed_turns, 1);
        assert.equal(record.outcome.refused, false);
        assert.equal(record.outcome.stopped, false);
        const turns = db.prepare('SELECT raw_json FROM messages WHERE raw_json IS NOT NULL').all().map(row => JSON.parse(row.raw_json));
        assert.equal(turns.length, 1);
        assert.ok(turns[0].ended_at && turns[0].attempts[0].ended_at && turns[0].attempts[0].reply, 'the planner turn is closed with its reply');
      } finally { db.close(); }
    } finally { fs.rmSync(hub, { recursive: true, force: true }); }
    ok('plan: the planner match record is finished like any match');

    // Recall (the brief and recall search) skips plan-kind records; the owner's own search still finds them.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-plan-recall-'));
    try {
      const { openHub, addAccount, addProject, grant } = require('../lib/hub/store');
      const { searchMessages } = require('../lib/hub/search');
      const recall = require('../lib/hub/recall');
      const db = openHub(dir);
      try {
        const at = '2026-12-01T00:00:00.000Z';
        const account = addAccount(db, 'anthropic', 'claude', at);
        addProject(db, 'Garden', '', at, at, 'garden');
        grant(db, account, 'garden');
        for (const [id, kind] of [['plan-chat', 'plan'], ['real-chat', undefined]]) {
          db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)').run(id, 'garden', id, at, at);
          db.prepare('INSERT INTO matches (id, mode, raw_json) VALUES (?, ?, ?)').run(id, 'chat', JSON.stringify({ id, mode: 'chat', ...(kind ? { kind } : {}) }));
          db.prepare(`INSERT INTO conversation_segments (id, conversation_id, provider_account_id, native_id, native_title, imported_from, created_at)
            VALUES (?, ?, ?, ?, ?, 'spar-match', ?)`).run(`${id}-s`, id, account, `spar-match:${id}:left`, id, at); // the native id the real archive path writes
          db.prepare(`INSERT INTO messages (id, segment_id, native_id, position, role, content, created_at)
            VALUES (?, ?, NULL, 0, 'assistant', ?, ?)`).run(`${id}-m`, `${id}-s`, `The orchard parser notes from ${id}.`, at);
          // The real archive path (saveMatch) marks each spar-run message released as it writes it.
          require('../lib/hub/quarantine').markRun(db, `${id}-m`);
        }
        const found = options => searchMessages(db, account, 'orchard', options).map(row => row.conversation_id).sort();
        assert.deepEqual(found({}), ['plan-chat', 'real-chat'], 'every chat is recorded and the owner can search it');
        assert.deepEqual(found({ excludePlans: true }), ['real-chat']);
        const body = recall.brief(db, { id: 'garden', name: 'Garden' }, account, 'orchard parser', null).body;
        assert.match(body, /real-chat/);
        assert.doesNotMatch(body, /plan-chat/);
      } finally { db.close(); }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    ok('plan: recall leaves out plan-kind match records');

    // The planner turn passes recall: false, which runMatch reads as off. Against a hub holding a
    // matching chat that a recall match does read, the planner prompt has none of it and no recall tools.
    const seeded = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-plan-seeded-'));
    try {
      const { seed, TASK } = require('./recall');
      seed(seeded);
      const env = { SPAR_HUB_DIR: seeded, FAKE_REPLY: reply };
      const claudeArgs = result => result.log.split('\n').filter(line => line.startsWith('claude ')).map(line => JSON.parse(line.slice('claude '.length)));
      const recalled = run(['--auto', '--turns', '1', '--recall-project', 'Garden', TASK], { history: true, env });
      assert.equal(recalled.status, 0, recalled.stderr);
      assert.match(recalled.prompt(1), /lunar orchard parser fail[\s\S]*February 29|February 29[\s\S]*lunar orchard parser fail/, 'control: a recall match reads the seeded chat');
      assert.ok(claudeArgs(recalled)[0].includes('--mcp-config'), 'control: a recall match attaches recall tools');
      // spar plan cannot turn recall on: --recall and --recall-project are refused before anything runs
      // (bin/spar.js passes recall: false to runMatch, and runMatch only recalls when o.recall is true).
      for (const flag of [['--recall'], ['--recall-project', 'Garden']]) {
        const refused = run(['plan', '--players', 'claude,codex', ...flag, TASK], { history: true, env });
        assert.notEqual(refused.status, 0);
        assert.match(refused.stderr, /Unknown option --recall/);
        assert.equal(refused.log, '');
      }
      r = run(['plan', '--json', '--players', 'claude,codex', TASK], { history: true, env });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(JSON.parse(r.stdout).planner, 'claude');
      for (const leak of [/lunar/, /February 29/, /recalled_context/, /spar_recall/, /Garden/]) assert.doesNotMatch(r.prompt(1), leak);
      const [plannerArgs] = claudeArgs(r);
      assert.ok(plannerArgs && !plannerArgs.includes('--mcp-config'), 'no recall server for the planner');
      assert.ok(!plannerArgs.join(' ').includes('mcp__spar_recall'), 'no recall tools allowed for the planner');
      assert.deepEqual(fs.readdirSync(r.state).filter(name => name.startsWith('mcp-') || name.startsWith('claude-mcp-config')), []);
      assert.doesNotMatch(r.stderr, /Garden|[Rr]ecall/);
    } finally { fs.rmSync(seeded, { recursive: true, force: true }); }
    ok('plan: the planner turn reads nothing from a hub with a matching chat and gets no recall tools');
  }
};

// Runs spar plan with a planner that hangs, then sends SIGINT once the planner CLI has started.
function spawnInterrupted() {
  const { spawnSync } = require('node:child_process');
  // A tiny driver starts spar, waits for the stand-in claude to start, then sends SIGINT.
  const driver = `
    const { spawn } = require('node:child_process');
    const fs = require('node:fs'), path = require('node:path');
    const [bin, state] = process.argv.slice(1);
    const child = spawn(process.execPath, [bin, 'plan', '--players', 'claude', 'build a parser'], { env: { ...process.env, FAKE_STATE: state, FAKE_HANG: 'claude' } });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { err += d; });
    const pid = path.join(state, 'agent.pid');
    const wait = setInterval(() => { if (fs.existsSync(pid)) { clearInterval(wait); child.kill('SIGINT'); } }, 25);
    const limit = setTimeout(() => { clearInterval(wait); child.kill('SIGKILL'); }, 20000);
    child.on('close', status => {
      clearTimeout(limit);
      try { process.kill(Number(fs.readFileSync(pid, 'utf8')), 'SIGKILL'); } catch { /* already gone */ }
      process.stdout.write(JSON.stringify({ status, stdout: out, stderr: err }));
    });
  `;
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-plan-int-'));
  const config = path.join(state, 'claude-config');
  fs.mkdirSync(config);
  try {
    const r = spawnSync(process.execPath, ['-e', driver, path.join(__dirname, '..', 'bin', 'spar.js'), state], {
      cwd: state, encoding: 'utf8', env: { ...process.env, PATH: path.join(__dirname, 'fakes', 'bin') + path.delimiter + process.env.PATH,
        NO_COLOR: '1', FAKE_PASS_AT: '99', FAKE_FAIL: '', SPAR_MANAGED_PATHS: '', CLAUDE_CONFIG_DIR: config },
    });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  } finally { fs.rmSync(state, { recursive: true, force: true }); }
}
