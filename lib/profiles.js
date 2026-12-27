// What spar knows about each kind of player. Every claim has a date and says whether it was measured or stated.
'use strict';

const claim = (text, basis, date) => Object.freeze({ text, basis, date });

const sc = (code, review, research, writing, gen, rev, plan) =>
  Object.freeze({
    code, review, research, writing,
    'image.generate': gen, 'image.review': rev, plan,
  });

const empty = () => Object.freeze([]);
const list = (...items) => Object.freeze(items);

const kind = (scores, goodFor, avoid, weaknesses, write, review, tools, cost) =>
  Object.freeze({ scores, goodFor, avoid, weaknesses, write, review, tools, cost });

const chatKind = (scores, tools) =>
  kind(
    scores,
    list(claim('Research, writing and reviews in chat.', 'stated', '2026-12-24')),
    list(claim('Code matches.', 'stated', '2026-12-24')),
    empty(),
    'no', true, tools, 'paid',
  );

const KINDS = Object.freeze({
  local: kind(
    sc(0, 0, 2, 2, 0, 0, 0),
    list(
      claim('Drafts code as a diff, with a reviewer that is not local.', 'stated', '2026-12-24'),
      claim('Answers and research from the text it is given.', 'stated', '2026-12-24'),
    ),
    list(claim('Reviewing or closing a match.', 'stated', '2026-12-24')),
    empty(),
    'diff', false, 'none', 'local',
  ),
  claude: kind(
    sc(3, 3, 2, 3, 0, 3, 3),
    list(
      claim('Writes and reviews code, and plans.', 'stated', '2026-12-24'),
      claim('Reads images in a review.', 'stated', '2026-12-24'),
    ),
    empty(),
    empty(),
    'edits', true, 'code', 'subscription',
  ),
  codex: kind(
    sc(3, 2, 2, 2, 2, 2, 2),
    list(
      claim('Writes and reviews code.', 'stated', '2026-12-24'),
      claim('Creates images with the Codex CLI.', 'stated', '2026-12-24'),
    ),
    empty(),
    empty(),
    'edits', true, 'code', 'subscription',
  ),
  gemini: kind(
    sc(0, 2, 3, 2, 0, 0, 2),
    list(
      claim('Research and long inputs.', 'stated', '2026-12-24'),
      claim('Writes in code matches on a Mac, after its safety check has passed.', 'stated', '2026-12-24'),
    ),
    list(claim('Code pieces of a plan: spar gives it none.', 'stated', '2026-12-24')),
    list(claim('May search the web although a run says no web.', 'stated', '2026-12-24')),
    'edits', true, 'code', 'subscription',
  ),
  openrouter: chatKind(sc(0, 2, 2, 2, 0, 0, 0), 'web'),
  'gemini-api': chatKind(sc(0, 2, 2, 2, 0, 0, 0), 'none'),
  anthropic: chatKind(sc(0, 2, 2, 2, 0, 0, 0), 'web'),
  'openai-api': chatKind(sc(0, 2, 2, 2, 0, 0, 0), 'none'),
  grok: kind(
    sc(0, 2, 2, 2, 0, 0, 2),
    list(claim('Answers and reviews from the text it is given.', 'stated', '2026-12-24')),
    list(claim('Secret or private data: it may search the web.', 'stated', '2026-12-24')),
    list(claim('Proposes a diff only, and only when it is named.', 'stated', '2026-12-24')),
    'diff', true, 'none', 'unknown',
  ),
});

const model = (kinds, base) => Object.freeze({ kinds: Object.freeze(kinds), base });

const MODELS = Object.freeze({
  'claude-fable-5-2': model(['anthropic', 'claude'], 'claude-fable-5-2'),
  'claude-opus-5-5': model(['anthropic'], 'claude-opus-5-5'),
  'claude-sonnet-5-5': model(['anthropic'], 'claude-sonnet-5-5'),
  'claude-haiku-5-5': model(['anthropic'], 'claude-haiku-5-5'),
  'gemini-2.5-flash-lite': model(['gemini-api'], 'gemini-2.5-flash-lite'),
  'gpt-6-luna': model(['openai-api'], 'gpt-6-luna'),
});

function scores() {
  const out = {};
  for (const k of Object.keys(KINDS)) {
    out[k] = { ...KINDS[k].scores };
  }
  return out;
}

function profileOf(kind, model, reported) {
  if (!Object.hasOwn(KINDS, kind)) return null;
  const given = model !== undefined && model !== null;
  const reportedGiven = reported !== undefined && reported !== null;
  let base;
  let profiled;
  if (kind === 'local') {
    base = reported ?? null;
    profiled = !given && !reportedGiven;
  } else {
    const known = given && Object.hasOwn(MODELS, model) && MODELS[model].kinds.includes(kind);
    base = known ? MODELS[model].base : null;
    profiled = !given || known;
  }
  return {
    kind,
    model: model ?? null,
    base,
    profiled,
    note: profiled ? null : 'model not profiled',
    ...KINDS[kind],
  };
}

function limitsOf(kind, model, player) {
  if (kind === 'grok') {
    return { input: require('./grok').CONTEXT_TOKENS, output: null };
  }
  if (kind === 'local') {
    if (Number.isInteger(player?.context_tokens) && player.context_tokens > 0) {
      return { input: player.context_tokens, output: null };
    }
    return null;
  }
  let mod;
  if (kind === 'anthropic') mod = require('./anthropic');
  else if (kind === 'gemini-api') mod = require('./gemini-api');
  else if (kind === 'openai-api') mod = require('./openai-api');
  else return null;
  if (model === undefined || model === null) return null;
  if (!Object.hasOwn(mod.catalog, model)) return null;
  const entry = mod.catalog[model];
  return {
    input: entry.maxInputTokens ?? null,
    output: entry.maxOutputTokens ?? entry.maxTokens ?? null,
  };
}

module.exports = { KINDS, MODELS, scores, profileOf, limitsOf };
