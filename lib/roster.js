'use strict';
// Roster rules for local players (the local model on your own PC). They say when spar may pick a local
// player on its own and give the plain skip notice when it may not. Nothing here starts a player, and the
// same rules serve the terminal, spar plan, spar mcp and the remote bridge.
const { SYSTEM } = require('./openrouter');
const { fable } = require('./hub/player-fit');

const canReview = agent => agent.kind !== 'local';
const draftNotice = (agent, reviewers) => reviewers.length
  ? `${agent.name} only drafts and never reviews; review turns go to ${nameList(reviewers.map(player => player.name))}.`
  : `${agent.name} only drafts and never reviews; no review turns are available. Add claude, codex or gemini to get the draft reviewed.`;

// What to do instead when a local player is asked to write code. id: the player, as it is named.
const codeFix = id => `Use ${id} in a chat match, or use claude, codex or gemini to write code.`;
const codeRefusal = id => `Local players can only play chat matches. ${codeFix(id)}`;

// The room a turn keeps free for the reply, and again for the peer replies a debate adds to the prompt.
const OUTPUT_RESERVE = 8192;

const reasons = {
  off: 'auto-pick is off',
  code: 'local players can only play chat matches; use claude, codex or gemini to write code',
  images: 'does not accept image input',
  unreachable: 'PC is off or asleep (unreachable)',
  stuck: 'its model may be stuck (its last turns got no answer)',
  rejected: 'API key rejected',
  web: 'no web search',
  busy: 'busy',
  available: 'subscription players are available',
};

// 262144 tokens reads "262k".
const contextReason = tokens => `prompt exceeds ${Math.floor(tokens / 1000)}k context window`;

// The bytes a prompt can carry: the system prompt, the task, the recall brief and attached files.
const promptBytes = (...texts) => [SYSTEM, ...texts].reduce((total, text) => total + Buffer.byteLength(String(text ?? ''), 'utf8'), 0);

// Conservative: three bytes to a token, plus the reply reserve twice (the player's own reply and the peer
// replies of a debate). A window too small for the full reserve keeps a quarter of itself free, so a
// small test model is not refused for any prompt at all.
const estimateTokens = (bytes, window) => Math.ceil(bytes / 3) + 2 * Math.min(OUTPUT_RESERVE, Math.floor(window / 4));
const overContext = (agent, bytes) => estimateTokens(bytes, agent.context_tokens) > agent.context_tokens ? contextReason(agent.context_tokens) : null;

// How many input tokens fit after keeping room for the reply and peer replies.
function inputLimit(agent) {
  const window = typeof agent === 'number' ? agent : agent?.context_tokens;
  if (!Number.isFinite(window) || window <= 0) return null;
  return window - 2 * Math.min(OUTPUT_RESERVE, Math.floor(window / 4));
}

// The terms of a private, local or offline request. Plain phrases only, so a task about a "local
// business" or a "private key" does not count.
const PRIVATE = /\b(?:privately|offline|on-device|no cloud|locally|local[- ]only|local (?:model|player|llm|run|mode|reasoning)|private (?:run|chat|debate|session|question|review|answer|mode|reasoning)|keep (?:it|this) (?:local|private)|in private)\b/i;
const privateRequest = task => PRIVATE.test(String(task ?? ''));

// The terms of a request for a free player. It is not a privacy request: a local player may join a
// run on an ordinary online task, beside the cloud players, and nothing else about the roster changes.
const FREE = /\b(?:free (?:model|player|reasoning)|(?:at )?no[- ]cost|without paying|use (?:qwen|the local (?:model|player)) for free)\b/i;
const freeRequest = task => FREE.test(String(task ?? ''));

// A request to generate an image, or to review one. Local chat models take text only.
const IMAGE = /\b(?:(?:generate|create|draw|make|render|design)\s+(?:an?\s+|the\s+|some\s+)?(?:new\s+)?(?:image|picture|photo|illustration|logo)s?|(?:review|critique|describe|look at)\s+(?:this|the|my|these)\s+(?:image|picture|photo|screenshot)s?)\b/i;
const IMAGE_FILE = /\.(?:png|jpe?g|gif|webp|bmp|heic|tiff?)$/i;
const wantsImage = (task, files = []) => IMAGE.test(String(task ?? '')) || files.some(file => IMAGE_FILE.test(String(file)));

// The filters that need no network, in the order the notice is chosen. Returns the reason or null.
// agent: a local player (auto, context_tokens). ctx: code, images, bytes (see promptBytes).
function cheapSkip(agent, ctx = {}) {
  if (ctx.code) return reasons.code;
  if (agent.auto !== true) return reasons.off;
  if (ctx.images) return reasons.images;
  return ctx.bytes === undefined ? null : overContext(agent, ctx.bytes) ?? agent.estimate?.(ctx.bytes)?.reason ?? null;
}

// All the filters up to and including the reachability check (a 3 second health check shared for 30
// seconds). Web and the busy slot depend on the other players, so the caller applies those.
async function verdict(agent, ctx = {}) {
  const early = cheapSkip(agent, ctx);
  if (early) return early;
  const entry = agent.reachable();
  if (await entry.done) return agent.standing?.()?.resting ? reasons.stuck : null;
  return entry.code === 'local_auth' ? reasons.rejected : reasons.unreachable;
}

// A run needs two healthy subscription players. A local player fills a gap, only when fewer than that
// can play (one of the default pair is capped, unavailable or signed out). A provider the owner never
// signed in to is no gap while two others are healthy, so the count is of healthy players, not of failures.
const PAIR = 2;
const hasGap = healthy => healthy < PAIR;

const skipNotice = (id, reason, name) => `skipped: ${name ?? id}, ${reason}`;

// Why a local player was picked on its own: a private request leads, a free request or a gap joins.
const picks = {
  private: 'a private, local or offline request',
  free: 'the request asks for a free player',
  gap: 'a subscription player is capped, unavailable or signed out',
};
const pickKind = ({ prefer, free }) => prefer ? 'private' : free ? 'free' : 'gap';
const pickNotice = (name, kind) => `Picked ${name} (local, $0): ${picks[kind]}.`;

// The name a person says for a cloud player, never an address: claude@work is Claude.
const CLOUD_NAMES = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', [fable]: 'Fable' };
const cloudName = id => {
  const text = String(id);
  if (Object.hasOwn(CLOUD_NAMES, text)) return CLOUD_NAMES[text];
  // Two models of one account send the request to the same place.
  const seat = /^(claude|codex|agy)[^:]*:/.exec(text)?.[1];
  if (seat) return CLOUD_NAMES[seat === 'agy' ? 'gemini' : seat];
  const base = text.split('@')[0];
  if (Object.hasOwn(CLOUD_NAMES, base)) return CLOUD_NAMES[base];
  const model = base.replace(/^[^:]*:/, '').split('/').pop();
  return model.charAt(0).toUpperCase() + model.slice(1);
};
const nameList = names => names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

// The local player to name when none was seated: one the owner turned auto-pick on for comes before one
// that is off. items: { reason } entries from the checks.
const leftOut = items => items.find(item => item.reason && item.reason !== reasons.off) ??
  items.find(item => item.reason && item.default) ?? items.find(item => item.reason);

// A private request that cloud players will also see, so every surface says so. cloud: the ids of the cloud
// players that are seated. seated: the local player that is seated, or skipped: the one that was left out
// and why. Each is { alias, name } (skipped has reason too). Returns the plain notice, or null.
function privacyNotice(task, cloud, roster) {
  if (!roster || !privateRequest(task) || !cloud.length) return null;
  const { seated, skipped } = roster;
  const names = [...new Set(cloud.map(cloudName))];
  const who = `${nameList(names)} (cloud)`;
  if (seated) return `This private request will also be sent to ${who}. Name only ${seated.alias} to keep it on your PC.`;
  if (!skipped) return `This private request will be sent to ${who}.`;
  return `${skipped.name} is not available (${skipped.reason}), so this private request will be sent to ${who}. ` +
    `Name only ${skipped.alias} to keep it on your PC.`;
}

// The plain refusal for a local player the user named with a prompt that does not fit.
const oversized = (agent, reason) => `${agent.name}: ${reason}. Shorten the task or pick another player.`;

// Who may review a local player's draft: Claude and Codex can turn off every tool and web search. Grok has no
// tools either. That it may still search is said before the match, and --no-web refuses it.
const DRAFT_REVIEWERS = ['claude', 'codex', 'grok'];

function localCodeRefusal({ code, left, right, named, turns, writeScope }) {
  if (!code) return;
  const localLeft = left.startsWith('local:');
  const localRight = right.startsWith('local:');
  if (!localLeft && !localRight) return;
  // The same reviewers lib/match.js accepts for a draft.
  const reviewer = (localLeft ? right : left).split('@')[0];
  if (!writeScope || turns === 1 || !(localLeft ? named.right : named.left) || !DRAFT_REVIEWERS.includes(reviewer)) {
    return 'A local player can only draft code, and only with --write-scope, at least two turns, ' +
      'and Claude or Codex named as the reviewer (Gemini cannot review a draft). ' + codeFix(localLeft ? left : right);
  }
}

function localOnlyNotice(players, noHistory = false) {
  const names = players.map(agent => agent.name).join(' and ');
  const verb = players.length === 1 ? 'runs' : 'run';
  return `Local-only run: ${names} ${verb} on your PC ($0). Spar makes zero cloud model calls` +
    (noHistory ? '. History is off.' : '; outputs are recorded locally for replay and kept out of cloud sync.');
}

const skippedCloud = id => `Cloud always-player ${id} was skipped to keep this run local-only.`;

module.exports = { DRAFT_REVIEWERS, codeRefusal, localCodeRefusal, localOnlyNotice, skippedCloud, canReview, draftNotice, OUTPUT_RESERVE, reasons, contextReason, promptBytes, estimateTokens, overContext, inputLimit, privateRequest, freeRequest, wantsImage,
  cheapSkip, verdict, hasGap, skipNotice, oversized, pickKind, pickNotice, cloudName, leftOut, privacyNotice };
