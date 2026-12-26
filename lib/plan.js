'use strict';
// spar plan: split a task into pieces and pick a player for each. Plan only: nothing here runs a piece.
const { metadata, usable, counted, fullest, context } = require('./usage');

// Everything except usageFor and matches (it looks up account folders) is a pure function so the billing
// and safety filter can be tested exhaustively.
//
// Three layers decide who does a piece (see DESIGN.md, "Orchestrator"):
//   1. The hard filter (eligible). Code only. No directive, proposal or table can get past it.
//   2. Directives: what the person asked for, in SPAR.md or with --prefer. Pinned per piece type.
//   3. The players' proposal (the planner's "player" field), then the strengths table.
const { BUILD_RULES } = require('./prompts');
const { canReview } = require('./roster');
const { currentLocal } = require('./api-keys');
const { validPlayer, playerIds, profileAccount, keyAccount, seatAccount, seatName, sameModel, subscriptionChoice } = require('./players');

// A player ID, or the seat name of one model on an account (claude@work:claude-opus-5-6).
const validSeat = id => typeof id === 'string' && validPlayer(seatAccount(id));

const VERSION = 1;
const TYPES = ['code', 'review', 'research', 'writing', 'image', 'plan'];
const SIZES = ['small', 'medium', 'large'];
const MAX_PIECES = 8;
const MAX_TITLE = 80;
// C0 controls, DEL and C1 controls.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
// Zero-width, direction-changing and line or paragraph separator characters (U+200B-U+200F,
// U+2028-U+202E, U+2066-U+2069, U+FEFF): invisible in a terminal and able to make a title read
// differently from what it says. Built from code points so the source holds none of them.
const span = (from, to) => `${String.fromCharCode(from)}-${String.fromCharCode(to)}`;
const INVISIBLE_CLASS = `[${span(0x200b, 0x200f)}${span(0x2028, 0x202e)}${span(0x2066, 0x2069)}${String.fromCharCode(0xfeff)}]`;
const INVISIBLE = new RegExp(INVISIBLE_CLASS);
const INVISIBLE_ALL = new RegExp(INVISIBLE_CLASS, 'g');
// Zero-width space, non-joiner, joiner and U+FEFF: no direction change, safe to strip from a brief.
const ZERO_WIDTH_ALL = new RegExp(`[${span(0x200b, 0x200d)}${String.fromCharCode(0xfeff)}]`, 'g');
// A brief keeps tabs and line breaks; nothing else below U+0020.
const BRIEF_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

// How good each kind of player is at each type of piece, 0 to 3. 0 means it cannot do it and is never picked.
const STRENGTHS = {
  local: { code: 0, review: 0, research: 2, writing: 2, 'image.generate': 0, 'image.review': 0, plan: 0 },
  // Claude Code: strong code writing, review and writing.
  claude: { code: 3, review: 3, research: 2, writing: 3, 'image.generate': 0, 'image.review': 3, plan: 3 },
  // Codex: strong code writing, image generation (the Codex CLI image_generation feature), can review.
  codex: { code: 3, review: 2, research: 2, writing: 2, 'image.generate': 2, 'image.review': 2, plan: 2 },
  // Gemini (agy): chat only today, so no code-mode writing. Strong research and long context, reviews in chat.
  gemini: { code: 0, review: 2, research: 3, writing: 2, 'image.generate': 0, 'image.review': 0, plan: 2 },
  // API chat players: research, writing and review only. Never code-mode writing.
  openrouter: { code: 0, review: 2, research: 2, writing: 2, 'image.generate': 0, 'image.review': 0, plan: 0 },
  'gemini-api': { code: 0, review: 2, research: 2, writing: 2, 'image.generate': 0, 'image.review': 0, plan: 0 },
  anthropic: { code: 0, review: 2, research: 2, writing: 2, 'image.generate': 0, 'image.review': 0, plan: 0 },
  'openai-api': { code: 0, review: 2, research: 2, writing: 2, 'image.generate': 0, 'image.review': 0, plan: 0 },
  // Grok (via Cursor): text only, no tools and no web search from spar. Only in a plan that names it.
  grok: { code: 0, review: 2, research: 2, writing: 2, 'image.generate': 0, 'image.review': 0, plan: 2 },
};
// Code pieces only ever go to subscription CLIs that run in spar's sandboxed code mode.
const CODE_KINDS = new Set(['claude', 'codex']);
// Image pieces require an enabled image generation capability.
const IMAGE_KINDS = new Set(Object.keys(STRENGTHS).filter(kind => STRENGTHS[kind]['image.generate'] > 0));
// Reviews of code see the code: only signed-in CLIs, never a paid API.
const CODE_REVIEW_KINDS = new Set(['claude', 'codex', 'gemini', 'grok']);
const API_KINDS = new Set(['openrouter', 'anthropic', 'gemini-api', 'openai-api']);

// Scoring. Injectable through assign's options so the hub can replace them later.
const WEIGHTS = { used: 0.1, spread: 1 };   // 100% used costs one strength level; each piece already given costs 1
const USED_UNKNOWN = 50;
// A large piece does not go to a player over this much used when another eligible player has room.
const BUSY = 85;
// Rough relative cost of a piece by size, for the ledger.
const COST = { small: 1, medium: 3, large: 8 };

function kindOf(id) {
  if (typeof id !== 'string') return null;
  if (id.startsWith('local:')) return 'local';
  if (id.startsWith('openrouter:')) return 'openrouter';
  if (id.startsWith('gemini:')) return 'gemini-api';
  if (id.startsWith('anthropic:')) return 'anthropic';
  if (id.startsWith('openai:')) return 'openai-api';
  const kind = seatAccount(id).split('@')[0];
  return Object.hasOwn(STRENGTHS, kind) ? kind : null;
}

const strengthIn = (table, kind, type) => {
  if (!kind || !Object.hasOwn(table, kind)) return 0;
  const entry = table[kind];
  if (Object.hasOwn(entry, type)) return entry[type];
  return type === 'image' && Object.hasOwn(entry, 'image.generate') ? entry['image.generate'] : 0;
};
const strength = (id, type) => strengthIn(STRENGTHS, kindOf(id), type);

// A player as the filter sees it. The CLI builds this from the player object; a bare ID is read
// conservatively: API kinds are paid, everything else is a subscription.
// billing: 'paid' when the player is an API player or runs on API keys (--use-api-keys) in this run.
// optIn: the person listed it in --players, so a paid player may compete for pieces.
function describe(player) {
  const object = player && typeof player === 'object';
  const id = object ? player.id : player;
  const kind = kindOf(id);
  // optIn: the person named it. auto: its key lets spar pick it (spar keys auto local <alias> on).
  if (kind === 'local') return { id, kind, api: false, billing: 'local', optIn: Boolean(player.optIn), auto: Boolean(player.auto) };
  // Cursor does not say what paid for a turn. The owner's spending confirmation is checked before each one.
  if (kind === 'grok') return { id, kind, api: false, billing: 'unknown', optIn: Boolean(object && player.optIn) };
  const api = API_KINDS.has(kind) || Boolean(object && (player.api || player.billing === 'api'));
  const billing = api || (object && player.billing === 'paid') ? 'paid' : 'subscription';
  return { id, kind, api, billing, optIn: Boolean(object && player.optIn), ...(object && player.account && { account: player.account }),
    ...(object && player.model && { model: player.model }), ...(object && player.reported && { reported: player.reported }) };
}

// Why a player may not take a piece of this type, or null when it may. Every assignment goes through it.
// ctx.code: a --code task, or a plan with a code piece in it.
// ctx.seesCode (old name reviewsCode): the piece, of any type, depends (transitively) on a code piece,
// or it is a review in a plan that has a code piece.
// ctx.web: the piece has to search the web (see needsWeb). A local player and Grok have no web search from spar.
function whyNot(player, type, ctx = {}) {
  const p = describe(player);
  const subscription = !p.api && p.billing === 'subscription';
  const signedIn = subscription || p.kind === 'grok';
  if ((type === 'review' || type === 'image.review') && !canReview(p)) return 'local players do not review';
  if (ctx.writers?.has(p.id)) return 'same account as the writer';
  if (!TYPES.includes(type)) return `${type} is not a piece type`;
  if (!validSeat(p.id) || !p.kind) return `${p.id} is not a valid player`;
  if (['local', 'grok'].includes(p.kind) && type === 'research' && ctx.web) return 'no web search';
  if (type === 'code' && p.kind === 'grok') return 'Grok writes code only as a proposed diff, in spar --code';
  if (type === 'code' && (!CODE_KINDS.has(p.kind) || !subscription)) return 'code goes only to Claude Code or Codex on a subscription';
  if (type === 'image' && !IMAGE_KINDS.has(p.kind)) return 'player cannot generate images';
  if (strength(p.id, type) <= 0) return `${p.id} can't do ${type}`;
  if (ctx.code && !signedIn) return 'paid players are left out of code tasks';
  if (ctx.code && type === 'writing' && (!CODE_KINDS.has(p.kind) || !subscription)) return 'writing in a code task goes only to Claude Code or Codex on a subscription';
  if ((ctx.seesCode || ctx.reviewsCode) && (!signedIn || !CODE_REVIEW_KINDS.has(p.kind))) return 'work that sees code goes only to Claude Code, Codex or Gemini on a subscription, never a paid player';
  return null;
}
// With Grok in the roster, research may need a search, or only what the task and the brief hold. The planner says
// which, and without a clear false it needs one. Without Grok every research piece of a web run searches.
const hasGrok = players => players.some(player => describe(player).kind === 'grok');
const needsWeb = (piece, web, byPiece) => Boolean(web) && !(byPiece && piece.web === false);
const eligible = (player, type, ctx) => whyNot(player, type, ctx) === null;

// The run step enforces by mode: only code-worktree pieces ever get write access.
const modeOf = type => (type === 'code' ? 'code-worktree' : 'chat');

// A JSON array that looks like a piece list: one or more objects.
const pieceList = value => value.length > 0 && value.every(item => item && typeof item === 'object' && !Array.isArray(item));

// The first JSON array in a reply that passes accept, skipping brackets that are not one.
function firstJsonArray(text, accept = () => true) {
  for (let start = text.indexOf('['); start >= 0; start = text.indexOf('[', start + 1)) {
    let depth = 0, inString = false, escaped = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '[' || ch === '{') depth++;
      else if (ch === ']' || ch === '}') {
        if (--depth === 0) {
          try {
            const value = JSON.parse(text.slice(start, i + 1));
            if (Array.isArray(value) && accept(value)) return value;
          } catch { /* not JSON, try the next bracket */ }
          break;
        }
      }
    }
  }
  return null;
}

const pieceId = i => `p${i + 1}`;

function parsePieces(text) {
  if (typeof text !== 'string') throw new Error('The planner gave no text.');
  // Inside <answer></answer> first, then anywhere; a piece list wins over prose like "see [1]" or "[]".
  const answers = [...text.matchAll(/<answer>([\s\S]*?)<\/answer>/g)].map(m => m[1]);
  let items = null;
  for (const part of [...answers, text]) if ((items = firstJsonArray(part, pieceList))) break;
  items ??= firstJsonArray(answers[0] ?? text);
  if (!items) throw new Error('The planner reply has no JSON array.');
  if (items.length < 1 || items.length > MAX_PIECES) throw new Error(`The plan needs 1 to ${MAX_PIECES} pieces, not ${items.length}.`);
  return items.map((item, i) => {
    const n = i + 1;
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(`Piece ${n} is not an object.`);
    if (typeof item.title !== 'string') throw new Error(`Piece ${n} has no title.`);
    const title = item.title.trim();
    if (!title) throw new Error(`Piece ${n} has an empty title.`);
    if (title.length > MAX_TITLE) throw new Error(`Piece ${n} has a title over ${MAX_TITLE} characters.`);
    if (CONTROL.test(title)) throw new Error(`Piece ${n} has a title with control characters.`);
    if (INVISIBLE.test(title)) throw new Error(`Piece ${n} has a title with invisible or direction-changing characters.`);
    if (!TYPES.includes(item.type)) throw new Error(`Piece ${n} has an unknown type. Use one of ${TYPES.join(', ')}.`);
    if (!SIZES.includes(item.size)) throw new Error(`Piece ${n} has an unknown size. Use one of ${SIZES.join(', ')}.`);
    let brief = '';
    if (item.brief != null) {
      if (typeof item.brief !== 'string') throw new Error(`Piece ${n} has a brief that is not text.`);
      // Zero-width joiners and spaces (emoji, some scripts) are dropped; direction changes still refuse the plan.
      brief = item.brief.replace(/\r\n?/g, '\n').replace(ZERO_WIDTH_ALL, '').trim();
      if (BRIEF_CONTROL.test(brief)) throw new Error(`Piece ${n} has a brief with control characters.`);
      if (INVISIBLE.test(brief)) throw new Error(`Piece ${n} has a brief with invisible or direction-changing characters.`);
    }
    const raw = item.depends ?? [];
    if (!Array.isArray(raw)) throw new Error(`Piece ${n} has depends that is not a list.`);
    if (i === 0 && raw.length) throw new Error('Piece 1 cannot depend on other pieces.');
    // Earlier pieces by 0-based index (the old form) or by id ("p1").
    const depends = raw.map(d => {
      const index = typeof d === 'string' && /^p[1-9]\d*$/.test(d) ? Number(d.slice(1)) - 1 : d;
      if (!Number.isSafeInteger(index) || index < 0 || index >= i) throw new Error(`Piece ${n} can only depend on earlier pieces (p1 to p${i}).`);
      return pieceId(index);
    });
    if (new Set(depends).size !== depends.length) throw new Error(`Piece ${n} lists a dependency twice.`);
    // The planner may propose a player. It is checked against the filter in assign, never trusted.
    const proposed = typeof item.player === 'string' && validSeat(item.player.trim()) ? item.player.trim() : null;
    return { id: pieceId(i), title, type: item.type, size: item.size, brief, depends, proposed,
      ...(item.type === 'research' && item.web === false && { web: false }) };
  });
}

const flatten = text => String(text).replace(INVISIBLE_ALL, '').replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim();

// One piece covering the whole task, when the planner's output can't be used.
function fallbackPieces(task, code) {
  const flat = flatten(task);
  const title = flat.length > MAX_TITLE ? flat.slice(0, MAX_TITLE - 3).trimEnd() + '...' : flat || 'The whole task';
  const brief = String(task).replace(/\r\n?/g, '\n').replace(INVISIBLE_ALL, '').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, ' ').trim();
  return [{ id: 'p1', title, type: code ? 'code' : 'writing', size: 'medium', brief, depends: [], proposed: null }];
}

// Friendly window names: Codex reports "secondary (10080 min)", Claude "seven_day".
function windowLabel(name) {
  if (typeof name !== 'string') return null;
  const minutes = Number(/\((\d+) min\)$/.exec(name)?.[1]);
  if (minutes === 10080 || /^(seven_day|secondary[-_ ]weekly)$/.test(name)) return 'weekly';
  if (minutes === 300 || name === 'five_hour') return '5-hour';
  const model = /^seven_day_([a-z]+)$/.exec(name);
  if (model) return `weekly ${model[1].charAt(0).toUpperCase()}${model[1].slice(1)}`;
  return name;
}

const usedText = info => info?.used == null ? 'usage unknown'
  : `${Math.round(info.used)}% of ${info.window ? `${windowLabel(info.window)} ` : 'limit '}used` + (info.read_at ? `, ${context(info)}` : '');

// A review can see every dependency, including work passed through an intermediate piece.
function reviewAuthors(piece, byId, authors = new Set(), seen = new Set()) {
  for (const id of piece.depends) {
    const dep = byId.get(id);
    if (!dep || seen.has(id)) continue;
    seen.add(id);
    if (dep.player) authors.add(dep.player);
    reviewAuthors(dep, byId, authors, seen);
  }
  return authors;
}

function accountOf(player) {
  const id = seatAccount(player.id ?? player);
  if (player.account) return player.account;
  if (id.startsWith('openrouter:')) return 'openrouter';
  if (API_KINDS.has(kindOf(id))) return kindOf(id) + '@' + (id.split('@')[1] ?? 'default');
  return id;
}

// The company behind a player: Claude Code and the Claude API are the same vendor for the two-vendors rule.
const vendorOf = id => { const kind = kindOf(id); return ({ anthropic: 'claude', 'gemini-api': 'gemini', 'openai-api': 'codex' })[kind] ?? kind; };

// Directive patterns: a player ID, or a prefix ending in * (openrouter:*, claude@*). An account also
// covers its seats, so avoid: claude@work leaves out every model seated on it. A pattern with a model
// (claude:opus) covers the account only while it plays that model, whether it holds one seat or more.
const PATTERN = /^[a-z][a-z0-9:@._/-]*\*$/;
const validPattern = value => validSeat(value) || (typeof value === 'string' && PATTERN.test(value));
// Whether a name of an account is the account of this player.
function sameSeat(player) {
  const id = player.id ?? player, account = seatAccount(id);
  return other => other === account || [profileAccount(other), keyAccount(other)].includes(player.account ?? profileAccount(id));
}
// player: an ID, or a descriptor with the ID, its account, the chosen model and the model its CLI reported.
// Settings can point the chosen name at another model, so a directive may name either one. Two IDs can be
// one account (a default redirected to a profile, or an environment key), so accounts are compared too.
function matches(pattern, player) {
  const id = player.id ?? player, account = seatAccount(id);
  const models = [player.model ?? subscriptionChoice(id).model, player.reported];
  const same = sameSeat(player);
  if (pattern.endsWith('*')) {
    const prefix = pattern.slice(0, -1), at = prefix.indexOf(':');
    if ([id, ...models.map(model => seatName({ id: account, model }))].some(name => name.startsWith(prefix))) return true;
    // Without a model part, any name of the account may match. Only a profile name (claude@w*) can add one.
    if (at < 0) return prefix.includes('@') && playerIds().some(name => name.startsWith(prefix) && same(name));
    // Only Claude and Codex can find the account without the model.
    // Gemini uses the model to choose between a key and a subscription.
    const name = prefix.slice(0, at);
    const byAccount = ['claude', 'codex'].includes(name.split('@')[0]);
    return models.some(model => Boolean(model) && model.toLowerCase().startsWith(prefix.slice(at + 1)) &&
      same(byAccount ? name : subscriptionChoice(name + ':' + model).id));
  }
  if (id === pattern) return true;
  const wanted = subscriptionChoice(pattern);
  return same(wanted.id) && (!wanted.model || models.some(model => Boolean(model) && sameModel(wanted.model, model)));
}

// An avoid also holds where spar cannot see the model: the default of the seat may be the avoided one.
function mayPlay(pattern, player) {
  const id = player.id ?? player;
  if (player.model ?? subscriptionChoice(id).model ?? player.reported) return false;
  const same = sameSeat(player);
  if (!pattern.endsWith('*')) {
    const wanted = subscriptionChoice(pattern);
    return Boolean(wanted.model) && same(wanted.id);
  }
  const [, name, model] = /^((?:claude|codex)(?:@[a-z0-9-]+)?|gemini|agy|grok):(.*)\*$/.exec(pattern) ?? [];
  if (!name) return false;
  // gemini:<model> with a model of the API names the key player. Up to "gemini-" it names no model yet.
  if (name === 'gemini' && !'gemini-'.startsWith(model) &&
    require('./gemini-api').models.some(known => known.startsWith(model))) return false;
  return same(name === 'agy' ? 'gemini' : name);
}
const avoids = (pattern, player) => matches(pattern, player) || mayPlay(pattern, player);

// One directive line: "review: codex" or "avoid: openrouter:*". Returns the directive or throws.
function directive(key, value, from) {
  key = String(key).trim(); value = String(value).trim();
  if (key !== 'avoid' && !TYPES.includes(key)) throw new Error(`"${key}" is not a piece type or avoid. Use one of ${[...TYPES, 'avoid'].join(', ')}.`);
  value = currentLocal(value);
  if (!validPattern(value)) throw new Error(`"${value}" is not a player ID or a pattern like openrouter:*.`);
  return { type: key, player: value, from };
}

// --prefer type=player
function parsePrefer(text) {
  const at = String(text).indexOf('=');
  if (at < 1) throw new Error(`--prefer needs type=player, like review=codex, not "${text}".`);
  return directive(text.slice(0, at), text.slice(at + 1), '--prefer');
}

// SPAR.md in the current folder: a ```spar-players block of directives, and prose for the planner.
// Bad lines are reported and skipped; nothing here changes STRENGTHS or any saved setting.
function parseSparFile(text) {
  const directives = [], problems = [];
  let rest = String(text ?? '');
  const block = /^```spar-players[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/m.exec(rest);
  if (block) {
    rest = rest.slice(0, block.index) + rest.slice(block.index + block[0].length);
    for (const raw of block[1].split(/\r?\n/)) {
      const line = raw.replace(/#.*$/, '').trim();
      if (!line) continue;
      const kv = /^([A-Za-z]+)\s*:\s*(\S+)$/.exec(line);
      if (!kv) { problems.push(`"${flatten(line).slice(0, 60)}" is not "type: player"`); continue; }
      try { directives.push(directive(kv[1], kv[2], 'SPAR.md')); } catch (e) { problems.push(e.message); }
    }
  }
  const context = rest.replace(INVISIBLE_ALL, '').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '').trim();
  return { directives, context, problems };
}

// Whether a piece (transitively) depends on a code piece.
function dependsOnCode(piece, byId, seen = new Set()) {
  for (const d of piece.depends ?? []) {
    if (seen.has(d)) continue;
    seen.add(d);
    const dep = byId.get(d);
    if (dep && (dep.type === 'code' || dependsOnCode(dep, byId, seen))) return true;
  }
  return false;
}

// Two decimals, and never -0.
const round = n => Math.round(n * 100) / 100 + 0;

// pieces: from parsePieces. players: player IDs or descriptors (see describe).
// usage: { [playerId]: { used: percent or null, window: name or null, blocked: message or undefined } }
// options:
//   directives: [{ type, player, from }] from SPAR.md and --prefer; type 'avoid' drops matching players.
//     For a type, the last directive wins (--prefer comes after SPAR.md).
//   proposals: { [pieceId]: playerId }, the players' choice (defaults to each piece's proposed field).
//   locked: { [pieceId]: playerId }, assignments fixed by an earlier round.
//   code: the run is a --code task. strengths, weights: replace the table and the scoring weights.
//   web: the run may search the web (a player without search then takes only research with web: false).
//   local: { prefer, fill }, when spar may pick a local player whose key has auto-pick on (never one the
//     person did not name otherwise). prefer: a private, local or offline request, so local players rank first.
//     fill: a subscription player is capped, unavailable or signed out, so a local player may stand in.
// Precedence: locked, directive, players' proposal, table. The hard filter always wins: a lock,
// directive or proposal that breaks it is refused with the reason in `refused`, never silently rerouted.
function assign(pieces, players, usage = {}, options = {}) {
  const { directives = [], locked = {}, code = false, strengths = STRENGTHS, weights = WEIGHTS, web = false, local = {} } = options;
  const proposals = { ...Object.fromEntries(pieces.map((p, i) => [p.id ?? pieceId(i), p.proposed]).filter(([, who]) => who)), ...options.proposals };
  const accounts = new Map(players.map(p => [p.id ?? p, accountOf(p)]));
  const everyone = players.map(describe).filter(p => p.kind !== 'local' || p.optIn || (p.auto && (local.prefer || local.fill)));
  const preferred = p => (local.prefer && p.kind === 'local' ? 1 : 0);
  const avoid = directives.filter(d => d.type === 'avoid');
  const pool = everyone.filter(p => !avoid.some(d => avoids(d.player, p)));
  const usedOf = id => usage[id]?.used ?? USED_UNKNOWN;
  const given = new Map();
  const byId = new Map();
  const done = [];
  // A plan with a code piece is a code task, whatever the flags: its other pieces may see that code.
  const codePlan = Boolean(code) || pieces.some(p => p.type === 'code');
  // A local player is free, so it never needs an opt-in to be paid for.
  const payable = p => p.billing === 'subscription' || p.billing === 'local' || p.optIn;
  pieces.forEach((input, index) => {
    const piece = { ...input, id: input.id ?? pieceId(index), depends: input.depends ?? [] };
    // Any piece that depends on code sees it; in a code plan every review is a review of code,
    // whatever its depends says.
    const ctx = { code: codePlan, web: needsWeb(piece, web, hasGrok(players)), seesCode: dependsOnCode(piece, byId) || (piece.type === 'review' && codePlan) };
    // The planner's depends are untrusted: in a code plan a review excludes every code and writing author so far.
    const authors = piece.type === 'review' ? [...reviewAuthors(piece, byId), ...(codePlan ? writtenBy(done) : [])] : [];
    const vendors = new Set(authors.map(vendorOf));
    if (authors.length) {
      const excluded = new Set(authors.map(id => accounts.get(id)));
      ctx.writers = new Set(everyone.filter(p => excluded.has(accounts.get(p.id))).map(p => p.id));
    }
    const skillOf = p => strengthIn(strengths, p.kind, piece.type);
    const able = pool.filter(p => eligible(p, piece.type, ctx) && skillOf(p) > 0);
    const free = able.filter(p => !usage[p.id]?.blocked);
    const blocked = able.filter(p => usage[p.id]?.blocked);
    // Paid CLIs and API players both require opt-in, even when nobody else can do the piece.
    let candidates = free.filter(payable);
    const canPay = everyone.filter(p => payable(p) && eligible(p, piece.type, ctx) && skillOf(p) > 0);
    const avoidedOnly = canPay.length > 0 && canPay.every(p => !pool.includes(p));
    // Prefer a different vendor among eligible accounts.
    const others = candidates.filter(p => !vendors.has(vendorOf(p.id)));
    const other = vendors.size > 0 && others.length > 0;
    if (other) candidates = others;
    // A large piece goes to a player with room, when one can take it.
    let roomy = false;
    if (piece.size === 'large') {
      const room = candidates.filter(p => usedOf(p.id) <= BUSY);
      if (room.length && room.length < candidates.length) { candidates = room; roomy = true; }
    }
    const scoreOf = p => ({ p, breakdown: scorePlayer(skillOf(p), usedOf(p.id), given.get(p.id), weights) });
    // Highest score first; on an exact tie the earlier player in the list.
    const ranked = candidates.map(scoreOf).sort((a, b) => preferred(b.p) - preferred(a.p) || b.breakdown.total - a.breakdown.total);
    const refused = [], notes = [];
    let pick = null, source = null;

    // A lock passes the same checks as any pick: available, not avoided, the filter, not out of usage, paid only if opted in.
    const lock = locked[piece.id];
    if (lock) {
      const found = everyone.find(p => p.id === lock);
      const why = !found ? 'not available'
        : whyNot(found, piece.type, ctx) ?? (skillOf(found) <= 0 ? `${lock} can't do ${piece.type}`
          : !pool.includes(found) ? 'avoided by a directive'
            : usage[lock]?.blocked ? 'out of usage'
              : !payable(found) ? 'paid player, not opted in' : null);
      if (why) refused.push({ from: 'locked', player: lock, reason: why });
      else { pick = scoreOf(found); source = 'locked'; }
    }
    const rule = !pick && directives.filter(d => d.type === piece.type).at(-1);
    if (rule) {
      const named = everyone.filter(p => matches(rule.player, p));
      const unavoided = named.filter(p => pool.includes(p));
      const allowed = unavoided.filter(p => eligible(p, piece.type, ctx) && skillOf(p) > 0);
      // Only --prefer, typed by the person, opts in a paid player. SPAR.md is a file in the repo
      // (maybe a cloned one), so it may pick among subscription players and opted-in ones only.
      const affordable = rule.from === '--prefer' ? allowed : allowed.filter(payable);
      const ready = affordable.filter(p => !usage[p.id]?.blocked);
      if (!named.length) notes.push(`${rule.from} asked for ${rule.player}, not available`);
      else if (!unavoided.length) refused.push({ from: rule.from, player: rule.player, reason: 'avoided by a directive' });
      else if (!allowed.length) refused.push({ from: rule.from, player: rule.player, reason: whyNot(unavoided[0], piece.type, ctx) ?? `${unavoided[0].id} can't do ${piece.type}` });
      else if (!affordable.length) refused.push({ from: rule.from, player: rule.player, reason: 'paid player; only --prefer or --players opts in to one, not SPAR.md' });
      else if (!ready.length) notes.push(`${rule.from} asked for ${rule.player}, out of usage`);
      else {
        pick = ready.map(scoreOf).sort((a, b) => b.breakdown.total - a.breakdown.total)[0];
        source = 'directive';
      }
    }
    const proposal = !pick && proposals[piece.id];
    if (proposal) {
      const chosen = ranked.find(r => r.p.id === proposal);
      if (chosen) { pick = chosen; source = 'players'; }
      else {
        const found = everyone.find(p => p.id === proposal);
        const why = whyNot(found ?? proposal, piece.type, ctx)
          ?? (!found ? 'not available' : !pool.includes(found) ? 'avoided by a directive'
            : usage[proposal]?.blocked ? 'out of usage'
              : !able.includes(found) ? `can't do ${piece.type}`
                : !payable(found) ? 'paid player, not opted in'
                  : piece.size === 'large' && roomy && usedOf(proposal) > BUSY ? `over ${BUSY}% used for a large piece`
                    : 'same provider as the writer while another provider is available');
        refused.push({ from: 'players', player: proposal, reason: why });
      }
    }
    if (!pick && ranked.length) { pick = ranked[0]; source = 'table'; }

    if (!pick) {
      const prefix = piece.type === 'review' ? 'no reviewer: ' : '';
      const reason = prefix + (blocked.length ? `every player who can do ${piece.type} is out of usage (${blocked.map(p => p.id).join(', ')})`
        : avoidedOnly ? 'subscription players avoided; paid players not opted in'
          : ctx.writers?.size && !free.length ? 'no eligible account other than the writer'
            : `no available player can do ${piece.type}`) +
        (free.length ? `${avoidedOnly && !blocked.length ? ':' : '; paid players not opted in:'} ${free.map(p => p.id).join(', ')}` : '') + tail(refused, notes);
      const out = record(piece, { player: null, billing: null, source: null, score: null, score_breakdown: null, runners_up: [], reason, refused });
      byId.set(piece.id, out); done.push(out);
      return;
    }
    const id = pick.p.id;
    const already = given.get(id) ?? 0;
    given.set(id, already + 1);
    let reason;
    if (source === 'locked') reason = `${id}: locked by an earlier round`;
    else if (source === 'directive') reason = `${id}: ${rule.from} says ${rule.type}: ${rule.player}`;
    else if (source === 'players') reason = `${id}: proposed by the players`;
    else {
      const s = skillOf(pick.p), best = Math.max(...candidates.map(skillOf));
      const skill = s === best ? 'best at' : s === 3 ? 'strong at' : s === 2 ? 'good at' : 'can do';
      reason = `${id}: ${skill} ${piece.type}`;
    }
    reason += `, ${usedText(usage[id])}` +
      (already ? `, already has ${already} piece${already === 1 ? '' : 's'}` : '') +
      (other && source === 'table' ? ', different player from the writer' : '') +
      (vendors.has(vendorOf(id)) ? ', same provider, different accounts' : '') +
      (roomy && source === 'table' ? `, others are over ${BUSY}% used` : '') +
      tail(refused, notes);
    const runners = ranked.filter(r => r.p.id !== id).slice(0, 2).map(r => ({ player: r.p.id, score: r.breakdown.total }));
    const out = record(piece, { player: id, billing: pick.p.billing, source, score: pick.breakdown.total,
      score_breakdown: pick.breakdown, runners_up: runners, reason, refused });
    byId.set(piece.id, out); done.push(out);
  });
  // A review whose depends point at a later piece, or a code plan's review placed before the code, was
  // picked before every author was known. Check each review again now; never reassign, only withdraw.
  const written = codePlan ? writtenBy(done) : [];
  done.forEach((out, index) => {
    if (out.type !== 'review' || !out.player) return;
    const authors = [...reviewAuthors(out, byId, new Set(), new Set([out.id])), ...written];
    const account = accounts.get(out.player) ?? accountOf(out.player);
    const writers = authors.filter(id => (accounts.get(id) ?? accountOf(id)) === account);
    if (!writers.length) return;
    const reason = `no reviewer: ${out.player} has the same account as the writer (${[...new Set(writers)].join(', ')})`;
    const withdrawn = { ...out, player: null, billing: null, source: null, score: null, score_breakdown: null, runners_up: [], reason };
    byId.set(out.id, withdrawn); done[index] = withdrawn;
  });
  return done;
}

// The players of a plan's code and writing pieces so far.
const writtenBy = pieces => pieces.filter(p => p.player && (p.type === 'code' || p.type === 'writing')).map(p => p.player);

const tail = (refused, notes) => [...refused.map(r => `${r.from} asked for ${r.player}, refused: ${r.reason}`), ...notes]
  .map(text => ` (${text})`).join('');

function record(piece, fields) {
  const { proposed, ...rest } = piece;
  return { ...rest, proposed: proposed ?? null, mode: modeOf(piece.type), cost_estimate: fields.billing === 'local' ? 0 : COST[piece.size] ?? COST.medium, ...fields };
}

function scorePlayer(skill, used = USED_UNKNOWN, given = 0, weights = WEIGHTS) {
  const breakdown = { strength: skill * 10, usage: round(-used * weights.used), spread: round(-given * weights.spread) };
  return { ...breakdown, total: round(breakdown.strength + breakdown.usage + breakdown.spread) };
}

function rankPlayers(capability, candidates, exclude) {
  return candidates.filter(({ agent, usage }) => strength(agent.id, capability) > 0 && !usage.blocked)
    .map(candidate => ({ ...candidate, score: scorePlayer(strength(candidate.agent.id, capability), candidate.usage.used ?? undefined) }))
    .sort((a, b) => Number(a.agent.id === exclude) - Number(b.agent.id === exclude) || b.score.total - a.score.total);
}

// What the usage store knows about a player: the most used active window, and a refusal if any.
function usageFor(store, id, fallback, now = Date.now()) {
  let entry = {};
  try { entry = store.entry(id) ?? {}; } catch { /* unreadable usage counts as unknown */ }
  const latest = fallback && (!entry.latest || (fallback.observedAt ?? 0) > (entry.latest.observedAt ?? 0)) ? fallback : entry.latest;
  // Claude's windows are the merged ones of the account, the same as every other surface shows.
  const merged = /^claude(?:@|$)/.test(id) && store.applicable;
  let reading = latest;
  if (merged) try { reading = store.applicable(id); } catch { reading = undefined; }
  const top = fullest(merged ? counted(id, reading, now) : usable(id, latest, now) ? latest.windows ?? [] : [], now);
  let blocked;
  try { blocked = store.refusal(id); } catch { /* not blocked as far as spar can tell */ }
  return { used: top ? top.used : null, window: (top ?? fullest(reading?.windows ?? [], now))?.name ?? null, blocked,
    ...(latest && metadata(merged && top ? { observedAt: top.at, account: reading.account } : latest, now)) };
}

// The roster the planner sees: who is available and what each is good at.
function rosterLines(players, { code = false, web = false } = {}) {
  const marked = web || hasGrok(players) ? ['local', 'grok'] : [];
  return players.map(describe).map(p => {
    const can = TYPES.filter(t => eligible(p, t, { code })).map(t => `${t} ${strength(p.id, t)}` + (t === 'research' && marked.includes(p.kind) ? ' without web search' : ''));
    return `- ${p.id} (${p.billing}): ${can.length ? can.join(', ') : 'nothing in this task'}`;
  });
}

// The planner prompt: JSON only, with the piece schema.
// options: code (a coding task), roster (lines from rosterLines), context (prose from SPAR.md), byPiece (Grok is in
// the roster, so each research piece says whether it searches).
function plannerTask(task, { code = false, roster = [], context = '', byPiece = false } = {}) {
  return [
    'Split the task below into pieces that can be handed to different AI players. Do not do the task itself.',
    `Reply with only a JSON array inside <answer></answer>, and nothing else. Use 1 to ${MAX_PIECES} pieces; fewer is better.`,
    'Each piece is an object. Number the ids p1, p2 and so on, in order:',
    `{"id": "p1", "title": "<what to do, under ${MAX_TITLE} characters>", "type": "<${TYPES.join('|')}>", "size": "<${SIZES.join('|')}>", ` +
      `"brief": "<instructions and acceptance criteria for whoever does it>", ` +
      '"depends": [<ids of earlier pieces it needs, like "p1">], "player": "<the player from the roster best suited to it>"}',
    ...(byPiece ? ['A research piece also has "web": true when it must search the web, or false when everything it needs is in the task and its brief.'] : []),
    code ? `This is a coding task in a git repository. Follow these build rules when planning and carry them into the briefs where applicable.
${BUILD_RULES}` : '',
    ...(roster.length ? ['', 'Players available (strength 0 to 3 per type; prefer subscription players):', ...roster] : []),
    ...(context ? ['', 'Notes from the project (SPAR.md):', context] : []),
    '',
    'Task:',
    task,
  ].filter((line, i, all) => line !== '' || all[i - 1] !== '').join('\n');
}

// web: given when Grok is in the roster of a run that may search. Then a research piece says whether it does.
function formatPlan(planned, web) {
  const number = new Map(planned.map((p, i) => [p.id, i + 1]));
  return planned.map((p, i) => {
    const after = p.depends.length ? `, after ${p.depends.map(d => number.get(d) ?? d).join(', ')}` : '';
    return `${i + 1}. ${p.title} (${p.type}, ${p.size}${p.type === 'research' && web !== undefined ? (needsWeb(p, web, true) ? ', searches the web' : ', no web search') : ''}${after}) -> ${p.player ?? 'nobody'}  ${p.reason}`;
  });
}

module.exports = {
  VERSION, TYPES, SIZES, STRENGTHS, WEIGHTS, COST, BUSY, USED_UNKNOWN, CODE_KINDS, IMAGE_KINDS, CODE_REVIEW_KINDS,
  vendorOf, kindOf, strength, describe, eligible, whyNot, modeOf, firstJsonArray, parsePieces, windowLabel, fallbackPieces,
  assign, usageFor, rankPlayers, rosterLines, plannerTask, formatPlan, parsePrefer, parseSparFile, dependsOnCode, hasGrok, needsWeb, matchesPattern: matches, avoids,
};
