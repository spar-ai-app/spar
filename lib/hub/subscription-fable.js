'use strict';
// The plain name "fable": Claude Fable 5.2 on a signed-in Claude subscription account that has room.
// The paid API budget player plays only when it is named in full.

const os = require('node:os');
const { fable: paid } = require('./player-fit');
const { resetText } = require('../reset-time');
const { weeklyCap } = require('../weekly-cap');

const model = 'claude-fable-5-2';
// The stored readings: Fable's own week and the general week.
const fableWeek = 'seven_day_overage_included';
const generalWeek = 'seven_day';
const shortLimit = 'five_hour';

// What a person or a chat model writes for it, in any case: fable, claude fable, fable 5.2, claude-fable-5-2,
// claude:fable and claude@work:fable. Only a profile names an account. A full player ID such as
// claude:claude-fable-5-2 is not a plain name, and neither is another version such as "fable 5.1".
const plainName = /^(?:claude(?:@([a-z0-9-]+))?[\s:]\s*|claude-)?fable(?:[\s-]*5[.\s-]2)?$/;
const read = value => typeof value === 'string' ? plainName.exec(value.trim().toLowerCase()) : null;
const isName = value => Boolean(read(value));
// The account a plain name fixes, or undefined when spar may choose one.
const accountOf = value => {
  const profile = read(value)?.[1];
  return profile && 'claude@' + profile;
};
const isOpen = value => isName(value) && !accountOf(value);
const claudeIds = ids => [...new Set(ids.filter(id => /^claude(?:@[a-z0-9-]+)?$/.test(id)))];
const choiceName = id => `${id}:${model}`;
// Any spelling of the paid Fable player, with or without a key alias.
const isPaid = id => typeof id === 'string' && (id === paid || id.startsWith(paid + '@'));
const elsewhere = 'Fable is also in your Claude subscriptions: name fable to play it there.';
const paidHint = `The paid player ${paid} (Claude API budget) plays only when you name it in full.`;

// One account after its sign-in check. signed: true only for a subscription sign-in. problem: why the
// account cannot play at all (lockdown, missing profile, usage limit). usage: a createUsage() store.
function state(usage, id, signed, problem) {
  const windows = usage.applicable?.(id)?.windows ?? [];
  const week = windows.find(window => window.name === fableWeek);
  const general = windows.find(window => window.name === generalWeek);
  // The owner's weekly stop is about the general week. Fable's own week has room until it is used up.
  let stop;
  // With an unreadable cap file no account is known to have room.
  try { stop = weeklyCap(os.homedir()); }
  catch (error) {
    if (!error.weeklyCap) throw error;
    stop = 0;
    problem ??= `spar cannot read ~/.spar/weekly-cap (${error.code})`;
  }
  // The five-hour limit counts only with its reset time: without one the reading says nothing about now.
  const short = windows.find(window => window.name === shortLimit && window.reset != null);
  const full = [[week, 'Fable week', 100], [general, 'week', stop], [short, 'five-hour limit', 100]].filter(([window, , end]) => window && window.used >= end);
  // Every full window must reset before the account has room again. Any other limit names its own reset in problem.
  const reset = full.length ? Math.max(...full.map(([window]) => window.reset ?? 0)) || null : null;
  const why = signed !== true
    ? (signed === false ? 'not signed in with a subscription' : problem ?? 'sign-in could not be confirmed')
    : full.length ? full.map(([window, label, end]) => `${label} ${Number(window.used.toFixed(2))}% used` +
        (end < 100 ? ` (spar stops at ${end}%)` : '')).join(' and ')
      : problem ?? (usage.overage?.(id) ? 'would bill paid extra usage' : undefined);
  return { id, used: week?.used ?? null, weekReset: week?.reset ?? null, full: full.length > 0, reset, room: !why, ...(why && { why }) };
}

// The accounts with room, best first: the most Fable room, one with a reading before one never read. On a
// tie the default account. taken: accounts the request already seats, used only when no other has room.
// busy: accounts that another run holds now, used only when no free one has room.
function ranked(states, taken = [], busy = []) {
  return states.filter(item => item.room).sort((a, b) =>
    taken.includes(a.id) - taken.includes(b.id) || busy.includes(a.id) - busy.includes(b.id) ||
    (a.used == null) - (b.used == null) || a.used - b.used ||
    (b.id === 'claude') - (a.id === 'claude')).map(item => item.id);
}
const choose = (states, taken, busy) => ranked(states, taken, busy)[0];

const resetLine = reset => reset == null ? 'reset time unknown' : resetText(reset * 1000, { now: Date.now() });
const plain = text => String(text).replace(/[.\s]+$/, '');
const accountLines = states => states.map(item => `${item.id}: ${plain(item.why ?? (item.used == null ? 'not read yet' : 'has room'))}` +
  (item.full ? `, ${resetLine(item.reset)}` : '')).join('; ');

// tried: the accounts that seemed to have room and whose check then failed, with the reason.
function failed(states, tried) {
  return states.map(item => item.room && tried.has(item.id) ? { ...item, room: false, why: tried.get(item.id), tried: true } : item);
}

function refusal(states) {
  const checked = states.some(item => item.tried);
  return `${checked ? 'No Claude subscription can play Fable now.' : 'No Claude subscription has room for Fable.'} ` +
    `${states.length ? accountLines(states) : 'No Claude account is set up'}. ${paidHint}`;
}

// The refusal for a name that fixes its account, such as claude@work:fable. No other account takes its place.
function accountRefusal(states, account) {
  const item = states.find(entry => entry.id === account);
  return item ? `${account} ${item.tried ? 'cannot play Fable now' : 'has no room for Fable'}. ${accountLines([item])}. ${paidHint}`
    : `${account} is not set up on this computer. The owner can add it with spar players add. ${paidHint}`;
}

// What the refusal of the paid player says about the subscriptions.
function instead(states, busy) {
  const id = choose(states, [], busy);
  if (id) return `Fable is also in your Claude subscriptions: name ${choiceName(id)} (or fable) to play it there.`;
  return `Fable is also in your Claude subscriptions, but no account has room now. ${accountLines(states)}.`;
}

module.exports = { model, isName, isOpen, accountOf, isPaid, claudeIds, choiceName, elsewhere, paidHint, state, ranked, choose, failed, refusal, accountRefusal, instead };
