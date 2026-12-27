'use strict';

module.exports = function checkProfiles(ok) {
  const assert = require('node:assert/strict');
  const { KINDS, MODELS, scores, profileOf, limitsOf } = require('../lib/profiles');
  const { STRENGTHS } = require('../lib/plan');
  const anthropicCatalog = require('../lib/anthropic').catalog;
  const geminiApiCatalog = require('../lib/gemini-api').catalog;
  const openaiApiCatalog = require('../lib/openai-api').catalog;

  assert.deepEqual(scores(), {
    local: { code: 0, review: 0, research: 2, writing: 2, 'image.generate': 0, 'image.review': 0, plan: 0 },
    claude: { code: 3, review: 3, research: 2, writing: 3, 'image.generate': 0, 'image.review': 3, plan: 3 },
    codex: { code: 3, review: 2, research: 2, writing: 2, 'image.generate': 2, 'image.review': 2, plan: 2 },
    gemini: { code: 0, review: 2, research: 3, writing: 2, 'image.generate': 0, 'image.review': 0, plan: 2 },
    openrouter: { code: 0, review: 2, research: 2, writing: 2, 'image.generate': 0, 'image.review': 0, plan: 0 },
    'gemini-api': { code: 0, review: 2, research: 2, writing: 2, 'image.generate': 0, 'image.review': 0, plan: 0 },
    anthropic: { code: 0, review: 2, research: 2, writing: 2, 'image.generate': 0, 'image.review': 0, plan: 0 },
    'openai-api': { code: 0, review: 2, research: 2, writing: 2, 'image.generate': 0, 'image.review': 0, plan: 0 },
    grok: { code: 0, review: 2, research: 2, writing: 2, 'image.generate': 0, 'image.review': 0, plan: 2 },
  });
  assert.deepEqual(STRENGTHS, scores());
  ok('Player profiles score every kind as the planner does');

  const catalogKinds = [
    [anthropicCatalog, 'anthropic'],
    [geminiApiCatalog, 'gemini-api'],
    [openaiApiCatalog, 'openai-api'],
  ];
  for (const [catalog, kind] of catalogKinds) {
    for (const id of Object.keys(catalog)) {
      assert.ok(Object.hasOwn(MODELS, id), id);
      assert.ok(MODELS[id].kinds.includes(kind), id);
    }
  }
  assert.deepEqual(Object.keys(KINDS).sort(), ['anthropic', 'claude', 'codex', 'gemini', 'gemini-api', 'grok', 'local', 'openai-api', 'openrouter']);
  for (const kind of Object.keys(STRENGTHS)) {
    assert.ok(Object.hasOwn(KINDS, kind), kind);
  }
  const fableModel = require('../lib/hub/subscription-fable').model;
  assert.ok(Object.hasOwn(MODELS, fableModel), fableModel);
  ok('Every known model and kind has a profile');

  const valid = (c) =>
    Boolean(c) &&
    typeof c.text === 'string' && c.text.length > 0 &&
    (c.basis === 'measured' || c.basis === 'stated') &&
    typeof c.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(c.date);
  assert.equal(valid({ text: 'x', basis: 'stated' }), false);
  assert.equal(valid({ text: 'x', date: '2026-12-24' }), false);
  for (const kind of Object.keys(KINDS)) {
    assert.ok(KINDS[kind].goodFor.length >= 1, kind);
    for (const field of ['goodFor', 'avoid', 'weaknesses']) {
      for (const entry of KINDS[kind][field]) {
        assert.ok(valid(entry), `${kind}.${field}`);
      }
    }
  }
  ok('Every claim in a profile has a date and says measured or stated');

  assert.equal(profileOf('claude').profiled, true);
  assert.equal(profileOf('claude').note, null);
  assert.equal(profileOf('anthropic', 'claude-opus-5-5').base, 'claude-opus-5-5');
  const unknownModel = profileOf('openrouter', 'x/y');
  assert.equal(unknownModel.profiled, false);
  assert.equal(unknownModel.base, null);
  assert.equal(profileOf('local', 'gpt-6-luna').profiled, false);
  assert.equal(profileOf('local', 'gpt-6-luna').base, null);
  assert.equal(profileOf('local', 'gpt-6-luna').note, 'model not profiled');
  assert.equal(profileOf('codex', 'claude-opus-5-5').profiled, false);
  assert.equal(profileOf('codex', 'claude-opus-5-5').base, null);
  assert.equal(profileOf('claude', 'claude-fable-5-2').profiled, true);
  assert.equal(profileOf('claude', 'claude-fable-5-2').base, 'claude-fable-5-2');
  assert.equal(profileOf('local', 'pond', 'some-model').base, 'some-model');
  assert.equal(profileOf('local', 'pond', 'some-model').profiled, false);
  assert.equal(profileOf('nobody'), null);
  assert.equal(profileOf('constructor'), null);
  assert.equal(profileOf('__proto__'), null);
  ok('An unknown model gets the profile of its kind, an unknown kind gets none');

  assert.deepEqual(
    limitsOf('openai-api', 'gpt-6-luna'),
    {
      input: openaiApiCatalog['gpt-6-luna'].maxInputTokens,
      output: openaiApiCatalog['gpt-6-luna'].maxOutputTokens,
    },
  );
  assert.equal(
    limitsOf('anthropic', 'claude-opus-5-5').output,
    anthropicCatalog['claude-opus-5-5'].maxTokens,
  );
  assert.equal(limitsOf('claude'), null);
  assert.equal(limitsOf('openai-api', 'nope'), null);
  assert.equal(limitsOf('grok').input, require('../lib/grok').CONTEXT_TOKENS);
  assert.ok(Number.isInteger(limitsOf('grok').input) && limitsOf('grok').input > 0);
  assert.deepEqual(limitsOf('local', 'pond', { context_tokens: 4096 }), { input: 4096, output: null });
  assert.equal(limitsOf('local', 'pond'), null);
  ok('Limits in a profile are read from the code that enforces them');
};
