'use strict';

const os = require('node:os');
const { AsyncLocalStorage } = require('node:async_hooks');
const { createHash } = require('node:crypto');
const { privateJson } = require('./private-json');
const { createOverage, dollars, USD, SMALLEST } = require('./overage');
const { clockText, howLong, resetText } = require('./reset-time');

const subscriptionId = /^(?:(?:claude|codex)(?:@[a-z0-9-]+)?|gemini)$/;
const resetTime = value => Number.isFinite(value) && value > 0 && value <= 8.64e12 ? value : null;
const percent = value => Number.isFinite(value) && value >= 0 ? value : null;
// The one filter for window names, both from a CLI and from the saved file.
const windowName = value => typeof value === 'string' && /^[a-z0-9_]{1,40}(?: \(\d{1,16} min\))?$/i.test(value) ? value : null;
// An unknown name is never saved or shown. Its hash only tells two such windows apart.
function windowId(raw, saved) {
  const name = windowName(raw);
  if (name !== null) return { name };
  const key = typeof raw === 'string' ? createHash('sha256').update(raw).digest('hex').slice(0, 16)
    : typeof saved === 'string' && /^[0-9a-f]{16}$/.test(saved) ? saved : undefined;
  return { name, ...(key && { key }) };
}
// No window name can hold this space, see windowName.
const windowKey = ({ name, key }) => name ?? 'null ' + (key ?? '');
const GEMINI_USAGE_TTL = 5 * 60 * 1000;
const GEMINI_USAGE_RETRY = 30 * 1000;

// `agy usage` prints one tab-separated row per limit: model group, limit name, percent remaining, reset
// time. Only the "Gemini Models" rows count; a row whose reset is the epoch is a limit that is not in use.
function geminiUsage(text, observedAt = Date.now()) {
  if (typeof text !== 'string') return;
  const windows = text.split(/\r?\n/).flatMap(line => {
    const [group, limit, remaining, resets] = line.split('\t').map(cell => cell.trim());
    if (group !== 'Gemini Models' || !limit) return [];
    const left = /^(\d+(?:\.\d+)?)%$/.exec(remaining ?? '');
    const time = Date.parse(resets ?? '');
    const name = windowName(limit.replace(/\s+limit\s+remaining$/i, '').toLowerCase().replace(/\s+/g, '_'));
    if (!left || !Number.isFinite(time) || time <= 0) return [];
    const used = percent(Math.round((100 - Number(left[1])) * 100) / 100);
    return used === null ? [] : [{ name, used, reset: resetTime(Math.floor(time / 1000)) }];
  });
  if (windows.length) return { observedAt, windows };
}

function observation(id, event, observedAt = Date.now()) {
  if (id === 'gemini') return event?.type === 'agy_usage' ? geminiUsage(event.text, observedAt) : undefined;
  const count = event?.type === 'event_msg' ? event.payload : event;
  if (id.split('@')[0] === 'codex' && count?.type === 'token_count') {
    const windows = ['primary', 'secondary'].flatMap(name => {
      const window = count.rate_limits?.[name];
      const used = percent(window?.used_percent);
      if (used === null) return [];
      const minutes = window.window_minutes;
      return [{ name: windowName(Number.isSafeInteger(minutes) && minutes > 0 ? `${name} (${minutes} min)` : name),
        used, reset: resetTime(window.resets_at) }];
    });
    if (windows.length) return { observedAt, windows };
  }
  if (id.split('@')[0] !== 'claude' || event?.type !== 'rate_limit_event') return;
  const info = event.rate_limit_info;
  if (!info) return;
  const status = ['allowed', 'allowed_warning', 'rejected'].includes(info.status) ? info.status : null;
  const paid = info.isUsingOverage === true || info.overageInUse === true;
  if (!status && !paid) return;
  const name = windowName(info.rateLimitType);
  const reset = resetTime(info.resetsAt) ?? (name && resetTime(info.unifiedWindows?.[name]?.resetsAt));
  const windows = Object.entries(info.unifiedWindows ?? {}).flatMap(([key, window]) => {
    const used = Number.isFinite(window?.utilization) ? percent(window.utilization * 100) : null;
    return used !== null ? [{ ...windowId(key), used, ...(window.status === 'rejected' && { rejected: true }),
      reset: resetTime(window.resetsAt) ?? (name === key ? reset : null) }] : [];
  });
  return { observedAt, status, rateLimitType: name, windows, reset, paid,
    // A wrong type is not the same as no type: its block has its own key.
    ...(!name && info.rateLimitType != null && { wrongType: true }),
    blocks: paid || (status === 'rejected' && ['allowed', 'allowed_warning'].includes(info.overageStatus)) };
}

// Each connector request checks its own sign-in. Concurrent runs must not relabel one another.
const requests = new AsyncLocalStorage();
const localAccounts = new Map();
const accounts = () => requests.getStore() ?? localAccounts;
const withAccounts = (run, ...args) => requests.run(new Map(), run, ...args);
const plans = new Map(['Free', 'Pro', 'Max', 'Team', 'Enterprise'].map(label => [label.toLowerCase(), label]));
const unknown = 'account unknown';
// Claude names several API sign-ins, such as api_key and api_key_helper.
const isApiKey = method => /api.?key/i.test(method);
function claudeAccount(id, status) {
  accounts().delete(id);
  if (status?.loggedIn !== true) return;
  if (isApiKey(status.authMethod)) {
    accounts().set(id, { apiKey: true });
    return;
  }
  const identity = [status.orgId, status.accountId].find(value => typeof value === 'string' && value.trim());
  const subscription = /^(claude\.ai|oauth|subscription)$/i.test(status.authMethod);
  setAccount(id, subscription ? status.subscriptionType : undefined, identity);
}
function geminiAccount(quota) {
  accounts().delete('gemini');
  if (quota) setAccount('gemini', quota.plan, quota.accountId);
}
function setAccount(id, plan, identity) {
  const account = plans.get(plan?.toLowerCase?.());
  if (!account && !(id.startsWith('claude') && identity)) return;
  const accountId = typeof identity === 'string' && identity.trim() ? createHash('sha256').update(identity).digest('hex') : undefined;
  accounts().set(id, { account: account ?? unknown, accountId });
}
const accountFor = id => accounts().get(id)?.account ?? unknown;
const apiKeySignIn = id => accounts().get(id)?.apiKey === true;
const readTime = reading => reading?.read_at == null ? reading?.observedAt : Date.parse(reading.read_at);
// Nothing can have been read later than now. A reading that says so was saved while the clock ran ahead, so
// its real time is unknown. A few minutes are only a clock correction.
const ahead = (time, now) => time - now > 5 * 60000;
function metadata(reading, now) {
  const time = readTime(reading);
  const valid = Number.isFinite(time) && Math.abs(time) <= 8.64e15 && !ahead(time, now);
  const age = valid ? Math.max(0, now - time) : null;
  const account = reading?.account;
  return { read_at: valid ? new Date(time).toISOString() : null,
    age_minutes: valid ? Math.floor(age / 60000) : null,
    account: plans.get(account?.toLowerCase?.()) === account && account ? account : unknown,
    stale: !valid || age > 2 * 3600000 };
}
const ageText = minutes => minutes == null ? 'read time unknown' : minutes < 60 ? `read ${minutes} min ago` : `read ${Math.floor(minutes / 60)} h ago`;
const outdated = stale => stale ? ', may be out of date' : '';
const context = ({ age_minutes, account, stale }) => `${ageText(age_minutes)}, ${account}${outdated(stale)}`;
function sameAccount(id, reading) {
  const current = accounts().get(id);
  return Boolean(current?.accountId && current.account !== unknown && reading?.accountId === current.accountId &&
    reading.account === current.account);
}
const usable = (id, reading, now) => sameAccount(id, reading) && !metadata(reading, now).stale;
// The windows that may steer a pick: of the signed-in account and plan, and read lately. A Claude window has
// its own time.
const counted = (id, reading, now) => !sameAccount(id, reading) ? [] : (reading.windows ?? [])
  .filter(window => !metadata(isClaude(id) ? { observedAt: window.at } : reading, now).stale);
// The most used window that has not reset, for the plan and the ranking alike. A reset one says nothing about
// the use since, so with no other one the use is unknown.
const fullest = (windows, now) => windows.filter(window => active(window.reset, now))
  .reduce((top, window) => (!top || window.used > top.used ? window : top), null);
// No account is named for Gemini, so only a full window counts there, never a partly used one.
const usedUp = (id, reading, now) => {
  if (isClaude(id) || !reading || metadata(reading, now).stale) return false;
  const current = accounts().get(id);
  if (!sameAccount(id, reading) && (reading.accountId || current?.accountId)) return false;
  return (reading.windows ?? []).some(window => active(window.reset, now) && window.used >= 100);
};

const active = (reset, now) => reset == null || reset * 1000 > now;
const windowText = now => ({ name, used, reset }) => `${name ?? 'window not reported'} ${Number(used.toFixed(2))}% used, ` +
  (resetTime(reset) === null ? 'resets unknown' : resetText(reset * 1000, { now }));
// A Claude window read at another time than its line says so.
function claudeText(window, line, now) {
  const show = windowText(now);
  const own = metadata({ observedAt: window.at }, now);
  if (!own.read_at) return `${show(window)}, read time unknown`;
  if (line.read_at && Math.abs(Date.parse(line.read_at) - window.at) <= 5 * 60000) return show(window);
  return `${show(window)}, ${ageText(own.age_minutes)}${outdated(own.stale)}`;
}
// One block per window, account and plan, so another subscription's reading never clears or replaces it.
// The window is always the first word of the name.
// '?' can never be a window name, see windowName.
const blockWindow = event => event.rateLimitType ?? (event.wrongType ? '?' : '');
const planOf = ({ account }) => account ?? unknown;
const blockName = event => [blockWindow(event), event.accountId, planOf(event) === unknown ? undefined : event.account]
  .filter(part => part !== undefined).join(' ');
// An earlier spar names a block by its window, or by window and account. The block itself always says
// whose it is, so it gets its full name here.
function blocks(entry) {
  if (!entry.blocks) return entry.latest?.blocks ? { [blockName(entry.latest)]: entry.latest } : {};
  const named = {};
  for (const [name, block] of Object.entries(entry.blocks)) {
    if (!block) continue;
    const full = blockName({ ...block, rateLimitType: name.split(' ')[0] });
    if (!(readTime(named[full]) > readTime(block))) named[full] = block;
  }
  return named;
}
// A used-up plan limit stays used up until it resets, however long ago that was read. Only a limit whose
// reset is unknown counts by the age of its reading.
const counts = (block, now) => block.reset == null ? !metadata(block, now).stale : active(block.reset, now);
// One organization can have several plans, each with its own limits.
const samePlan = (a, b) => planOf(a) === planOf(b) || [a, b].some(item => planOf(item) === unknown);
// The blocks after one more event. A good reading clears its window for its own account, and a verified one
// also what named no account. A verified good reading also ends the block of any other window it shows below
// 100%, because Claude can reset a limit early. An event never clears what was read after it. A new block
// replaces only the one of exactly the same plan.
function blocksLeft(saved, event, now, own = true) {
  const key = event.accountId;
  const recovered = window => key && !event.blocks && ['allowed', 'allowed_warning'].includes(event.status) &&
    event.windows.some(({ name, used }) => name === window && used < 100);
  return Object.fromEntries(Object.entries(saved).filter(([name, block]) => {
    if (!active(block.reset, now)) return false;
    const window = name.split(' ')[0];
    if ((window !== blockWindow(event) && !recovered(window)) || readTime(block) > event.observedAt) return true;
    if (block.accountId !== key) return block.accountId || event.blocks || !own;
    return event.blocks ? planOf(block) !== planOf(event) : !samePlan(block, event);
  }));
}
function blocksAfter(saved, event, now, live) {
  const key = event.accountId;
  const next = blocksLeft(saved, event, now);
  // A turn billed just now cannot have a reliable reset in the past.
  const reset = live && event.blocks && !active(event.reset, now) ? null : event.reset;
  if (event.blocks && active(reset, now) && !(readTime(next[blockName(event)]) > event.observedAt)) {
    next[blockName(event)] = { reset, read_at: event.read_at, account: event.account, accountId: key };
  }
  return next;
}
function sameBlocks(a, b) {
  const text = saved => JSON.stringify(Object.entries(saved).map(([name, { reset, accountId, read_at }]) =>
    [name, reset ?? null, accountId ?? null, reset == null ? read_at : null]).sort());
  return text(a) === text(b);
}
// The profiles of the same subscription share its limits, so a good reading of one also clears the blocks
// that the others saved for that account. Returns whether it did.
function clearShared(data, id, event, now) {
  let changed = false;
  if (event.accountId && !event.blocks) for (const [other, saved] of Object.entries(data)) {
    if (other === id || !isClaude(other) || !saved) continue;
    const left = blocksLeft(blocks(saved), event, now, false);
    if (sameBlocks(left, blocks(saved))) continue;
    saved.blocks = left;
    changed = true;
  }
  return changed;
}
// The used-up plan limit that applies to a player now: its own, or one that another profile of the same
// account and plan met. When the sign-in cannot be read, any block of the player counts. A block of the
// player's own that names no account always counts, because it can be the account that is signed in now.
function blocked(id, entry, data, now) {
  const current = accounts().get(id);
  if (current?.apiKey) return;
  const shared = current?.accountId ? Object.entries(data).filter(([other]) => other !== id && isClaude(other))
    .flatMap(([, saved]) => Object.values(blocks(saved ?? {})).filter(block => block.accountId)) : [];
  return [...Object.values(blocks(entry)), ...shared].find(block => counts(block, now) && (!current?.accountId ||
    !block.accountId || (block.accountId === current.accountId && samePlan(block, current))));
}
// Whether an event says that Claude bills this turn as paid extra usage.
const paidEvent = (id, event) => isClaude(id) && Boolean(observation(id, event)?.blocks);
function blockMessage(id, block, now, budget) {
  const reset = resetTime(block.reset);
  const until = reset === null ? ' (reset time unknown)'
    : ` until ${clockText(reset * 1000, { now })} (resets ${howLong(reset * 1000, now)})`;
  const start = `${id === 'claude' ? 'Claude' : id}'s plan limit is used up${until} and `;
  if (!budget) return start + 'more turns would bill paid extra usage. Say if you want to allow it. ' +
    `If Claude has reset it early, run in a terminal: spar players overage ${id} clear.`;
  if (budget.missing) return start + 'the record of the spending is missing, so nothing is left of the paid extra usage you allowed. ' +
    `To start a new total, run: spar players overage ${id} on --amount <dollars>.`;
  return start + `the ${dollars(budget.limit)} of paid extra usage you allowed is used: ${dollars(budget.spent)} spent` +
    `${budget.held ? `, ${dollars(budget.held)} set aside for a turn that is still running or was interrupted. The money of an interrupted turn counts as spent, because spar never learned its cost` : ''}. ` +
    `To set a new total, run: spar players overage ${id} on --amount <dollars>.`;
}

const isClaude = id => /^claude(?:@|$)/.test(id);
const newest = readings => readings.filter(Boolean).reduce((best, reading) =>
  best && (readTime(best) ?? 0) >= (readTime(reading) ?? 0) ? best : reading, undefined);

// The newest reading of a window wins whole, value and reset. One without a time loses to any with one. At the
// same time: the higher value, then the later reset, none last.
const stamp = ({ at }) => Number.isFinite(at) ? at : 0;
const replaces = (a, b) => (stamp(a) - stamp(b) || a.used - b.used || (a.reset ?? 0) - (b.reset ?? 0)) > 0;
function mergeReading(readings, time = -Infinity) {
  const winners = new Map();
  const winnerTimes = new Map();
  const info = {};
  const identities = new Set(), labels = new Set();
  let recent;
  for (const reading of readings) {
    if (!reading) continue;
    for (const window of reading.windows ?? []) {
      const key = windowKey(window);
      const readAt = readTime(reading);
      if (!winners.has(key) || replaces(window, winners.get(key))) { winners.set(key, window); winnerTimes.set(key, readAt); }
      else if (!replaces(winners.get(key), window) && Number.isFinite(readAt) && (!Number.isFinite(winnerTimes.get(key)) || readAt > winnerTimes.get(key))) winnerTimes.set(key, readAt);
    }
    // Read time is only for display age and the separate live overage status.
    const at = readTime(reading);
    if (Number.isFinite(at)) {
      if (!(at < info.observedAt)) recent = reading;
      info.observedAt = Math.max(info.observedAt ?? -Infinity, at);
    }
    identities.add(reading.accountId);
    labels.add(reading.account);
  }
  // Paid overage can clear before a window resets.
  for (const reading of readings) {
    if (reading?.paid && readTime(reading) === info.observedAt && active(reading.reset, time)) {
      info.paid = true;
      info.reset = Math.max(info.reset ?? 0, reading.reset ?? 0) || null;
    }
  }
  if (identities.size === 1) [info.accountId] = identities;
  // One account that changed its plan has the plan of its newest reading.
  info.account = labels.size === 1 ? [...labels][0] : info.accountId && recent?.account || unknown;
  if (Math.abs(info.observedAt) <= 8.64e15) info.read_at = new Date(info.observedAt).toISOString();
  // The winner is chosen before it is asked whether it has expired, so no older value comes back.
  const windows = [...winners.keys()].sort().map(name => ({ name, window: winners.get(name) })).filter(({ window, name }) => resetTime(window.reset) !== null ? active(window.reset, time) : time === -Infinity || ((Number.isFinite(window.at) || Number.isFinite(winnerTimes.get(name))) && time - (Number.isFinite(window.at) ? window.at : winnerTimes.get(name)) <= 7 * 24 * 3600 * 1000)).map(({ window }) => window);
  if (time !== -Infinity && !windows.length && !info.paid) return;
  return { ...info, windows };
}

// Takes the read time from saved readings of the future, so they are out of date and any true one is newer.
// A block with a reset time counts until then all the same. One without counts by its age, so it gets the
// time in read. Returns whether there was such a block: its new time must be saved, or it would never end.
function forgetFuture(data, now, read = now) {
  let dated = false;
  const profiles = Object.values(data).filter(value => value && typeof value === 'object');
  // An earlier spar kept a block only in the latest reading, which is about to lose its time.
  for (const profile of profiles) {
    if (profile.latest?.blocks && ahead(readTime(profile.latest), now)) profile.blocks ??= { [blockName(profile.latest)]: { ...profile.latest } };
    for (const block of Object.values(profile.blocks ?? {})) {
      if (!block || block.reset != null || !ahead(readTime(block), now)) continue;
      block.read_at = new Date(read).toISOString();
      dated = true;
    }
  }
  for (const reading of [...Object.values(data.claudeAccounts ?? {}),
    ...profiles.flatMap(({ latest, verified, unverified, blocks }) => [latest, verified, unverified, ...Object.values(blocks ?? {})])]) {
    for (const window of reading?.windows ?? []) if (ahead(window.at, now)) delete window.at;
    if (!reading || !ahead(readTime(reading), now)) continue;
    delete reading.read_at;
    delete reading.observedAt;
  }
  return dated;
}

// The one filter for window names also holds for names read from a saved file.
function nameWindows(value) {
  if (!value || typeof value !== 'object') return;
  for (const [key, item] of Object.entries(value)) {
    if (key === 'windows' && Array.isArray(item)) {
      for (const window of item) {
        const id = windowId(window.name, window.key);
        if (window.reset != null && resetTime(window.reset) === null) window.reset = null;
        delete window.key;
        Object.assign(window, id);
      }
      // An old unnamed window without a key or a reset could never be replaced or expire.
      value[key] = item.filter(window => window.name !== null || window.key || window.reset != null);
    }
    else nameWindows(item);
  }
}

function upgradeClaude(data) {
  nameWindows(data);
  // Contenders of an earlier spar are neither read nor written.
  for (const reading of [...Object.values(data.claudeAccounts ?? {}),
    ...Object.values(data).flatMap(entry => [entry?.latest, entry?.verified, entry?.unverified])]) delete reading?.contenders;
  for (const [id, profile] of Object.entries(data)) {
    // A reading of an API key never feeds a subscription window.
    if (!isClaude(id) || !profile?.latest || profile.latest.apiKey) continue;
    const reading = profile.latest;
    if (!('verified' in profile || 'unverified' in profile)) {
      if (reading.accountId) {
        profile.verified = reading;
        const shared = data.claudeAccounts ??= {};
        shared[reading.accountId] = mergeReading([shared[reading.accountId], reading]);
      } else profile.unverified = reading;
    } else if (reading.accountId && profile.verified?.accountId !== reading.accountId && newest([reading, profile.verified]) === reading) {
      // An earlier spar let a late reading of another account replace this one.
      profile.verified = data.claudeAccounts?.[reading.accountId] ?? reading;
    }
    // An earlier spar kept the highest value for an account. A profile's latest reading is what Claude
    // reported then, so it counts for its windows with its own time. It changes no block or paid state.
    const at = readTime(reading);
    if (!reading.accountId || !Number.isFinite(at)) continue;
    const windows = (reading.windows ?? []).map(window => Number.isFinite(window.at) ? window : { ...window, at });
    const shared = data.claudeAccounts ??= {};
    // A missing entry gets who and when only, never a paid or block state.
    const { accountId, account, observedAt, read_at } = reading;
    const saved = shared[accountId] ?? { accountId, account, observedAt, read_at, windows: [] };
    shared[reading.accountId] = { ...saved, windows: mergeReading([saved, { windows }]).windows };
  }
  return data;
}

function createUsage({ memoryOnly = false, home = os.homedir(), now = Date.now } = {}) {
  const store = privateJson(home, 'usage', { help: 'Move ~/.spar/usage.json aside to start fresh. Saved plan limits and paid extra usage permission are then forgotten.' });
  const spending = createOverage({ home });
  const memory = new Map();
  let stopped;
  // seen: when the event that is being saved was read, so that it is not older than the time a block gets here.
  const read = seen => {
    const data = store.read();
    forgetFuture(Object.fromEntries(memory), now(), seen);
    if (forgetFuture(data, now(), seen)) {
      try { store.update(saved => { forgetFuture(saved, now(), seen); }); } catch { /* the next read tries again */ }
    }
    return upgradeClaude(data);
  };
  function update(id, apply, seen) {
    if (!subscriptionId.test(id)) return;
    store.update(data => {
      forgetFuture(data, now(), seen);
      upgradeClaude(data);
      data[id] = apply(data[id] ?? {}, data);
    });
  }
  // What is saved for a player ID, whichever account it was signed in to.
  function profile(id, data) {
    if (!subscriptionId.test(id)) return {};
    const saved = (data ?? read())[id] ?? {};
    const observed = memory.get(id);
    return observed && observed.latest.observedAt >= (saved.latest?.observedAt ?? 0)
      // Every process saves its blocks, also without history, so the file knows them best.
      ? { ...observed, allow_overage: saved.allow_overage, overage_account: saved.overage_account,
        ...(isClaude(id) && { blocks: blocks(saved) }) } : saved;
  }
  // The name of the record that pays for this player's extra usage, or nothing when the owner has not
  // allowed it. A permission is for one subscription: after a switch to another one it does not count.
  // One that an earlier spar saved names no subscription. Nothing tells which one was meant, so it does not
  // count until the owner allows it again.
  function allowance(id, current) {
    const account = accounts().get(id)?.accountId;
    if (current.allow_overage === true && account && current.overage_account === account) return account;
  }
  function notAllowed(id, block, current) {
    return blockMessage(id, block, now()) + (current.allow_overage === true && !current.overage_account
      ? ` You allowed it in an earlier spar, which did not save for which subscription. To allow it again, run: spar players overage ${id} on --amount <dollars>.` : '');
  }
  // The same, with latest from the account that is signed in now. Its last event on this player ID comes
  // first, then what other events said about that account, and never another account's reading.
  function entry(id) {
    const saved = profile(id);
    const current = accounts().get(id);
    if (!isClaude(id) || !current) return saved;
    const latest = newest([saved.latest, saved.verified].filter(reading => reading && reading.accountId === current.accountId)) ??
      (current.accountId ? applicable(id) : undefined);
    return latest === saved.latest ? saved : { ...saved, latest };
  }
  function applicable(id) {
    const probe = accounts().get(id);
    if (!isClaude(id) || probe?.apiKey) return;
    const data = read();
    const key = probe?.accountId;
    if (key) return mergeReading([memory.get('claudeAccounts')?.[key], data.claudeAccounts?.[key]], now());
    // Without a known sign-in, the account seen last applies, plus readings that named no account.
    const local = memory.get(id), saved = data[id];
    const verified = [local?.verified, saved?.verified];
    const last = newest(verified)?.accountId;
    const known = [memory.get('claudeAccounts')?.[last], data.claudeAccounts?.[last],
      ...verified.filter(reading => reading?.accountId === last)];
    const unnamed = [local?.unverified, saved?.unverified];
    const reading = mergeReading([...known, ...unnamed], now());
    // Nothing tells whose a reading with no account is. It never lowers what an account reported, nor the
    // other way round: of the two, the fuller window counts.
    const fuller = new Map();
    for (const window of [known, unnamed].flatMap(group => mergeReading(group, now())?.windows ?? [])) {
      if (!(fuller.get(windowKey(window))?.used >= window.used)) fuller.set(windowKey(window), window);
    }
    return fuller.size ? { ...reading, windows: [...fuller.keys()].sort().map(name => fuller.get(name)) } : reading;
  }
  // Without observedAt the event comes from the turn that runs now. If that one is paid, the player stops
  // whatever the clock or another process says, unless the owner allowed it.
  const observe = (id, event, observedAt) => save(id, event, observedAt ?? now(), undefined, observedAt === undefined);
  // extra is saved for the player in the same write as the reading.
  function save(id, event, observedAt, extra, live = false) {
    if (!subscriptionId.test(id) || !Number.isFinite(observedAt) || Math.abs(observedAt) > 8.64e15) return;
    if (ahead(observedAt, now())) observedAt = now();
    const latest = observation(id, event, observedAt);
    if (!latest) return;
    latest.read_at = new Date(observedAt).toISOString();
    latest.account = accountFor(id);
    latest.accountId = accounts().get(id)?.accountId;
    if (accounts().get(id)?.apiKey) latest.apiKey = true;
    if (isClaude(id)) latest.windows = latest.windows.map(window => ({ ...window, at: observedAt }));
    // Old events of a rollout file say nothing about when a block was read.
    const seen = now() - observedAt < 5 * 60000 ? Math.min(observedAt, now()) : undefined;
    let clearedOthers = false;
    const stop = current => {
      const payer = allowance(id, current);
      if (!payer) {
        stopped ??= notAllowed(id, latest, current);
        return;
      }
      // With extra usage allowed, the run goes on while its budget has something left. This turn's own hold is
      // not spent yet. What is learned here is saved also when the budget cannot be read.
      try {
        const budget = spending.status(payer, id);
        if (budget.spent >= budget.limit) stopped ??= blockMessage(id, latest, now(), budget);
      } catch (error) { stopped ??= error.message; }
    };
    const merge = (current, data) => {
      const claude = isClaude(id), key = latest.accountId;
      if (live && latest.blocks) stop(current);
      // Events are ordered within their own account. A late event of one account still counts for it after
      // a newer event of another.
      const own = claude && key ? [current.latest, current.verified].filter(reading => reading?.accountId === key) : [current.latest];
      const last = newest(own);
      if (claude && !accounts().get(id)?.apiKey) {
        if (key) {
          const shared = data.claudeAccounts ??= {};
          shared[key] = mergeReading([shared[key], latest]);
          const verified = current.verified;
          if (!verified || verified.accountId === key) current = { ...current, verified: mergeReading([verified, latest]) };
          else if (!(readTime(verified) > observedAt)) current = { ...current, verified: shared[key] };
        } else current = { ...current, unverified: mergeReading([current.unverified, latest]) };
      }
      // Only the raw overage event and other providers use chronological ordering.
      if (last?.observedAt > observedAt) {
        // This turn is billed now, so the next process must know it, also when another one read usage later.
        return claude && live && latest.blocks
          ? { ...current, blocks: blocksAfter(blocks(current), latest, now(), live) } : current;
      }
      const next = { ...current, latest: current.latest?.observedAt > observedAt ? current.latest : latest };
      if (claude) {
        // Explicit empty slots distinguish an API-key event from a legacy profile.
        next.verified ??= null;
        next.unverified ??= null;
        const time = now();
        next.blocks = blocksAfter(blocks(current), latest, time, live);
        clearedOthers = clearShared(data, id, latest, time);
        if (latest.blocks && counts(latest, time)) stop(next);
        else if (!allowance(id, next)) {
          const block = blocked(id, next, data, time);
          if (block) stopped ??= notAllowed(id, block, next);
        }
      }
      return next;
    };
    try { write(); }
    catch (error) {
      // A retry or a later turn of this match must still see how full the week is.
      if (isClaude(id) && !latest.apiKey) {
        let data = {};
        try { data = read(seen); } catch { /* it may be readable again before the next turn */ }
        try { remember(data); } catch { /* the save error below ends the turn */ }
      }
      // The write can fail before merge checks permission and the budget.
      if (live && latest.blocks) {
        let current = {};
        try { current = profile(id); } catch { /* unreadable: not allowed */ }
        try { stop(current); } catch { stopped ??= blockMessage(id, latest, now()); }
      }
      throw error;
    }
    // Keeps the reading in this store only.
    function remember(data) {
      const current = profile(id, data);
      const local = memory.get(id);
      data.claudeAccounts = memory.get('claudeAccounts');
      const next = merge(isClaude(id)
        ? { ...current, verified: local?.verified, unverified: local?.unverified } : current, data);
      memory.set(id, next);
      if (data.claudeAccounts) memory.set('claudeAccounts', data.claudeAccounts);
      return next;
    }
    function write() {
      if (memoryOnly) {
        const data = read(seen);
        const next = remember(data);
        // The next process must know that the plan limit is used up, or it would start a paid turn. That is
        // all a match without history saves: no reading.
        if (isClaude(id) && (clearedOthers || !sameBlocks(blocks(data[id] ?? {}), blocks(next)))) {
          update(id, (saved, data) => {
            clearShared(data, id, latest, now());
            return { ...saved, blocks: blocksAfter(blocks(saved), latest, now(), live) };
          }, seen);
        }
      } else update(id, (current, data) => ({ ...merge(current, data), ...extra }), seen);
    }
  }
  function capped(reading) {
    const window = reading?.windows.find(w => w.name === 'seven_day');
    if (window && window.used >= require('./weekly-cap').weeklyCap(home)) return window;
  }
  function weekly(id) {
    const label = id === 'claude' ? 'Claude' : id;
    let window;
    try {
      // Also without a reading: how full the week is may be unknown, and so is the owner's stop.
      if (isClaude(id) && !accounts().get(id)?.apiKey) require('./weekly-cap').weeklyCap(home);
      window = capped(applicable(id));
    } catch (error) {
      if (!error.weeklyCap) throw error;
      return `spar cannot read ~/.spar/weekly-cap (${error.code}), so it starts no turn of ${label}. ` +
        'Make the file readable, or run: spar players weekly-cap <1-100>.';
    }
    if (!window) return;
    const text = resetTime(window.reset) === null ? 'reset time unknown' : resetText(window.reset * 1000, { now: now() });
    const reset = text[0].toUpperCase() + text.slice(1);
    return `${label} is at ${Number(window.used.toFixed(2))}% of its weekly limit. ${reset}.`;
  }
  function limit(id) {
    const message = weekly(id);
    const paid = paidRefusal(id);
    if (message) return { message: paid ? paid + ' ' + message : message, code: 'weekly_cap' };
    if (paid) return { message: paid, code: 'paid_overage' };
  }
  function refusal(id) { return limit(id)?.message; }
  // The last reading, only when it is current and belongs to the signed-in account.
  function verified(id) {
    const latest = entry(id).latest;
    if (usable(id, latest, now())) return latest;
  }
  function paidRefusal(id) {
    if (!isClaude(id)) return;
    return stops(id, entry(id));
  }
  // Why no new turn may start on paid extra usage: it is not allowed, or its budget is used or held.
  function stops(id, current) {
    const block = blocked(id, current, read(), now());
    if (!block) return;
    const payer = allowance(id, current);
    if (!payer) {
      // Keep the spent total visible even when we cannot verify who is signed in.
      if (current.allow_overage && current.overage_account && !accounts().get(id)?.accountId) {
        const budget = spending.status(current.overage_account, id);
        if (budget.left < SMALLEST) return blockMessage(id, block, now(), budget);
      }
      return notAllowed(id, block, current);
    }
    const budget = spending.status(payer, id);
    if (budget.left < SMALLEST) return blockMessage(id, block, now(), budget);
  }
  // Whether the next turn of this player starts on allowed extra usage, so Claude Code must hold a limit.
  function needsBudget(id) {
    if (!isClaude(id)) return false;
    const current = entry(id);
    const payer = allowance(id, current);
    // Without a record of the total no turn starts, so not even the check of Claude Code runs.
    return Boolean(payer && blocked(id, current, read(), now()) && !spending.status(payer, id).missing);
  }
  // One launched Claude turn of a player whose extra usage is allowed. On extra usage it starts only with
  // the money that is left set aside, and Claude Code stops itself there. A turn that moves onto extra
  // usage while it runs has no such limit, so runCli stops it, and it is counted too. end() records the
  // cost Claude Code reported, or the whole hold when it reported none or 0. A turn that turns out to be on
  // the plan, or whose prompt was never sent, costs nothing.
  function paidTurn(id) {
    if (!isClaude(id) || accounts().get(id)?.apiKey) return;
    const current = entry(id);
    const payer = allowance(id, current);
    if (!payer) return;
    const block = blocked(id, current, read(), now());
    let hold = block ? spending.hold(payer, id) : null;
    if (block && !hold) return { refusal: blockMessage(id, block, now(), spending.status(payer, id)) };
    let billed = false, onPlan = false, prompted = false, cost, ended = false;
    return {
      args: hold ? ['--max-budget-usd', (Math.floor(hold.amount / SMALLEST) / 100).toFixed(2)] : [],
      // The prompt goes to Claude Code now. From here on the turn can cost money, also without an answer.
      sent() { prompted = true; },
      observe(event) {
        const reading = observation(id, event);
        if (event) prompted = true;
        if (reading?.blocks) {
          billed = true;
          // If this fails, end() counts the turn without a hold.
          try { hold ??= spending.hold(payer, id, { started: true }); } catch { /* end() reports it */ }
        } else if (reading?.status) onPlan = true;
        const reported = event?.type === 'result' ? event.total_cost_usd : undefined;
        // A billed turn is never free, so a reported 0 says nothing about its cost.
        if (Number.isFinite(reported) && reported > 0) cost = Math.max(cost ?? 0, Math.ceil(reported * USD));
      },
      // spar itself exits, so end() will not come. What was set aside is free if the prompt was never sent.
      // Otherwise the cost is unknown and the hold stays, or is counted now if taking it had failed.
      exit() {
        if (!prompted) this.end({ sent: false });
        else if (billed && !hold) this.end();
      },
      end({ sent = true } = {}) {
        if (ended || !(hold || billed)) return;
        ended = true;
        const free = !sent || (onPlan && !billed);
        try { spending.settle(payer, id, hold, free ? 0 : cost); }
        catch (error) {
          stopped ??= `spar could not record the paid extra usage of ${id}, so it starts no more turns: ${error.message}`;
          throw error;
        }
        if (!billed || block) return;
        // What another running turn has set aside is not spent yet, so only spent money counts here.
        try {
          const { limit, spent } = spending.status(payer, id);
          if (limit - spent < SMALLEST) stopped ??= paidRefusal(id);
        } catch (error) { stopped ??= error.message; }
      },
    };
  }
  function extraUsage(id) {
    const payer = isClaude(id) && allowance(id, profile(id));
    if (!payer) return [];
    const { limit, spent, held, missing } = spending.status(payer, id);
    if (missing) {
      return [`paid extra usage on, but the record of the spending is missing, nothing is left (to start a new total, run: spar players overage ${id} on --amount <dollars>)`];
    }
    return [`paid extra usage on: ${dollars(spent)} of ${dollars(limit)} used${held ? `, ${dollars(held)} set aside` : ''}`];
  }
  function latestFor(id, fallback, saved = entry(id).latest) {
    return fallback && (!saved || readTime(fallback) > (readTime(saved) ?? 0)) ? fallback : saved;
  }
  // Reads a player's usage with read() (an event for observe, or nothing when unknown) at most once per
  // ttl after a good read, across spar processes, and returns the latest observation. A failed read is
  // not saved: this process tries again after GEMINI_USAGE_RETRY and a new process tries at once.
  const checked = new Map(), failed = new Map();
  async function refresh(id, read, ttl = GEMINI_USAGE_TTL) {
    if (!subscriptionId.test(id)) return;
    const time = now();
    const recent = (at, window) => at > 0 && at <= time && time - at < window;
    const saved = profile(id);
    // A checkedAt with no usage (written by an earlier spar after a failed read) does not count.
    const last = Math.max(saved.latest ? saved.checkedAt ?? 0 : 0, checked.get(id) ?? 0);
    if (!recent(last, ttl) && !recent(failed.get(id) ?? 0, Math.min(ttl, GEMINI_USAGE_RETRY))) {
      let event = null;
      try { event = await read(); } catch { /* usage unknown */ }
      const observedAt = now();
      if (event && observation(id, event, observedAt)) {
        save(id, event, observedAt, { checkedAt: time });
        checked.set(id, time);
        failed.delete(id);
      } else failed.set(id, time);
    }
    return entry(id).latest;
  }
  return {
    observe, entry, verified, refusal, refresh, applicable, weekly, limit, needsBudget, paidTurn,
    // A cap on another profile or a retained account may apply after sign-in. This is a probe hint only.
    hasWeeklyCap() {
      const data = read();
      // With an unreadable cap file, any reading may be over it.
      const full = readings => {
        try { return capped(mergeReading(readings, now())); }
        catch (error) { if (!error.weeklyCap) throw error; return true; }
      };
      const keys = new Set([data.claudeAccounts, memory.get('claudeAccounts')].flatMap(shared => Object.keys(shared ?? {})));
      return [...keys].some(key => full([memory.get('claudeAccounts')?.[key], data.claudeAccounts?.[key]])) ||
        [...Object.keys(data), ...memory.keys()].some(id => weekly(id));
    },
    // The same kind of hint for a plan limit that would bill paid extra usage, whichever account it belongs
    // to. For one Claude player this is the block of any profile, because it may be the same subscription.
    hasPaidBlock(only) {
      if (only && !isClaude(only)) return false;
      const data = read(), time = now();
      return [...new Set([...Object.keys(data), ...memory.keys()])].some(id => isClaude(id) &&
        Object.values(blocks(profile(id, data))).some(block => counts(block, time)));
    },
    get stopped() { return stopped; },
    // True while the next turn of this player would bill paid overage, also when the owner allowed it: the
    // latest observation says so, or a used-up plan limit applies, whichever process or profile met it.
    // Players picked for the caller are never on paid overage. While spar does not know who is signed in, the
    // used-up plan limit of any profile may be this player's.
    overage(id) {
      const signIn = accounts().get(id);
      if (isClaude(id) && !signIn?.apiKey && !signIn?.accountId && this.hasPaidBlock()) return true;
      const current = entry(id), { latest } = current;
      if (latest?.paid && sameAccount(id, latest) && counts(latest, now())) return true;
      return isClaude(id) && Boolean(blocked(id, current, read(), now()));
    },
    // The owner says that Claude has reset the limit early. Drops the block of the account that is signed in,
    // for every profile of it, or all blocks of this player when the sign-in cannot be read. Returns whether
    // there was one.
    clearBlock(id) {
      const current = accounts().get(id);
      let cleared = false;
      update(id, (saved, data) => {
        const own = Object.values(blocks(saved));
        const keys = new Set(current?.accountId ? [current.accountId] : own.map(block => block.accountId).filter(Boolean));
        const gone = (reading, mine) => reading.accountId
          ? keys.has(reading.accountId) && (!current?.accountId || samePlan(reading, current)) : mine;
        const time = now(), windows = new Set();
        const drop = (entry, mine) => {
          const found = Object.entries(blocks(entry));
          const left = found.filter(([, block]) => !gone(block, mine));
          if (left.length === found.length) return;
          for (const [name, block] of found) if (gone(block, mine)) windows.add(name.split(' ')[0]);
          cleared ||= found.some(([, block]) => gone(block, mine) && counts(block, time));
          entry.blocks = Object.fromEntries(left);
        };
        const readings = Object.values(data.claudeAccounts ?? {}).map(reading => [reading, false]);
        for (const [other, entry] of Object.entries({ ...data, [id]: saved })) {
          if (!isClaude(other) || !entry) continue;
          drop(entry, other === id);
          for (const reading of [entry.latest, entry.verified, entry.unverified]) readings.push([reading, other === id]);
        }
        for (const [reading, mine] of readings) {
          if (!reading) continue;
          const own = gone(reading, mine);
          if (own && (reading.paid || reading.blocks)) Object.assign(reading, { paid: false, blocks: false });
          // A reading of the account under another plan name loses the window too, or the repair of an
          // earlier file would bring it back.
          if (!own && !keys.has(reading.accountId)) continue;
          // The same goes for how full that window was, or the weekly stop would still hold.
          if (reading.windows) reading.windows = reading.windows.filter(({ name }) => !windows.has(name));
        }
        return saved;
      });
      return cleared;
    },
    // Allowing it starts a new total for the subscription that is signed in, shared by all its profiles.
    // The bound is written first, so it is there before any turn may bill.
    // Returns the new total, or nothing when it was switched off.
    allowOverage(id, allow_overage, amount) {
      if (!allow_overage) {
        update(id, current => ({ ...current, allow_overage }));
        return;
      }
      const data = read();
      const overage_account = accounts().get(id)?.accountId;
      if (!overage_account) {
        throw new Error('spar could not verify the Claude subscription. Sign in before allowing paid extra usage.');
      }

      const others = Object.entries(data).filter(([other, saved]) => other !== id && isClaude(other) && saved?.allow_overage === true)
        .map(([other, saved]) => saved.overage_account ?? other).filter(other => other !== overage_account);
      const budget = spending.allow(overage_account, id, amount, others);
      update(id, current => ({ ...current, allow_overage, overage_account }));
      return budget;
    },
    report(id, fallback) {
      const latest = latestFor(id, fallback);
      const windows = isClaude(id) ? applicable(id)?.windows : latest?.windows;
      const info = metadata(latest, now());
      const text = window => isClaude(id) ? claudeText(window, info, now()) : windowText(now())(window);
      const usage = [windows?.map(text).join(', ') || 'unknown',
        ...(latest?.paid && active(latest.reset, now()) ? ['on paid overage'] : []),
        ...(latest ? [context(info)] : []), ...extraUsage(id)].join(', ');
      return { usage, ...info };
    },
    windows(id, fallback) {
      const latest = latestFor(id, fallback);
      const windows = isClaude(id) ? applicable(id)?.windows : latest?.windows;
      const { read_at, stale } = metadata(latest, now());
      return { windows: windows ?? null, read_at: read_at ?? null, stale: stale ?? null };
    },
    paidOverage(id) {
      if (!isClaude(id)) return null;
      if (!accounts().get(id)?.accountId) return null;
      const current = profile(id);
      if (current.allow_overage !== true) return { on: false, amount: null, spent: null };
      const payer = allowance(id, current);
      if (!payer) return { on: false, amount: null, spent: null };
      const { limit, spent, missing, unknown } = spending.status(payer, id);
      if (missing) return { on: true, amount: null, spent: null };
      if (unknown === true) return { on: true, amount: limit / USD, spent: null };
      return { on: true, amount: limit / USD, spent: spent / USD };
    },
    describe(id, fallback) {
      return this.report(id, fallback).usage;
    },
    notice(id, fallback) {
      const latest = latestFor(id, fallback);
      const near = windows => (windows ?? []).filter(window => window.used >= 90 && active(window.reset, now()));
      const line = (windows, reading) => {
        const info = metadata(reading, now());
        const text = window => isClaude(id) ? claudeText(window, info, now()) : windowText(now())(window);
        return `${windows.map(text).join(', ')}, ${context(info)}`;
      };
      // The same merged windows as report and the weekly stop. A newer event that named no account is worth
      // a warning of its own, and says so.
      const merged = near(isClaude(id) ? applicable(id)?.windows : latest?.windows);
      const last = isClaude(id) ? profile(id).latest : undefined;
      const other = !last || last.accountId ? [] : near(last.windows).filter(window =>
        !merged.some(shown => windowKey(shown) === windowKey(window) && shown.at === window.at && shown.used === window.used));
      const lines = [merged.length && line(merged, latest), other.length && line(other, last)].filter(Boolean);
      if (lines.length) return `${id} usage: ${lines.join('; ')}`;
    },
    rank(players) {
      return players.map(player => {
        const id = typeof player === 'string' ? player : player.id;
        const top = fullest(counted(id, isClaude(id) ? applicable(id) : entry(id).latest, now()), now());
        let blocked;
        // A damaged record of what one player spent rules out that player only.
        try { blocked = limit(id); } catch { blocked = true; }
        if (!blocked && usedUp(id, entry(id).latest, now())) blocked = true;
        return { player, blocked, used: top ? top.used : 50 };
      }).filter(item => !item.blocked).sort((a, b) => a.used - b.used).map(item => item.player);
    }
  };
}

const usageRank = players => createUsage().rank(players);
module.exports = { claudeAccount, isApiKey, geminiAccount, withAccounts, accountFor, apiKeySignIn, metadata, usable, counted, fullest, context, createUsage, observation, paidEvent, geminiUsage, usageRank, GEMINI_USAGE_TTL, GEMINI_USAGE_RETRY };
