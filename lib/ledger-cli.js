'use strict';
// spar budget: the owner's commands for budget scopes. There is no chat connector tool for any of these.
const ledger = require('./ledger');

const HELP = `spar budget: hard caps on budget scopes (tokens, seconds, frames, requests, usd)
  spar budget scope add <id> [--parent <id>] --until <date> [--cap <unit>=<amount> ...] [--note <text>]
  spar budget scope edit <id> [--cap <unit>=<amount> ...] [--uncap <unit> ...] [--until <date>] [--note <text>]
  spar budget scope freeze <id> [--reason <text>]
  spar budget scope unfreeze <id>
  spar budget scope remove <id>
  spar budget show <id> [--json]
  spar budget list [--json]
Amounts: usd in dollars (up to 9 decimals), seconds as 90, 90s, 30m or 2h, the rest as whole numbers.
Dates: 2027-01-31 (midnight UTC) or a full time with an offset, such as 2027-01-31T18:00:00+01:00.
A child scope can never cap a unit above its parent, nor end after it. Scopes are local to this computer.
A tokens cap must leave room for a whole call: API calls hold their model's full context window.`;

function parseAmount(unit, text) {
  const value = String(text ?? '').trim();
  if (unit === 'usd') {
    const match = /^(\d+)(?:\.(\d{1,9}))?$/.exec(value.replace(/^\$/, ''));
    if (!match) throw new Error(`usd amounts look like 5 or 0.25 (up to 9 decimals), not "${value}".`);
    const nano = BigInt(match[1]) * 1000000000n + BigInt((match[2] ?? '').padEnd(9, '0'));
    if (nano > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('That usd amount is too large.');
    return Number(nano);
  }
  if (unit === 'seconds') {
    // Exact decimal arithmetic: a cap is never rounded up, and a fraction of a millisecond is refused.
    const match = /^(\d+)(?:\.(\d{1,9}))?(ms|s|m|h)?$/.exec(value);
    if (!match) throw new Error(`seconds look like 90, 90s, 30m or 2h, not "${value}".`);
    const factor = { ms: 1n, s: 1000n, m: 60000n, h: 3600000n }[match[3] ?? 's'];
    const fraction = match[2] ?? '';
    const scaled = BigInt(match[1] + fraction) * factor;
    const divisor = 10n ** BigInt(fraction.length);
    if (scaled % divisor) throw new Error(`seconds are kept to the millisecond, so "${value}" is too precise.`);
    const ms = scaled / divisor;
    if (ms > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('That seconds amount is too large.');
    return Number(ms);
  }
  if (!ledger.UNITS.includes(unit)) throw new Error(`Unknown unit "${unit}". Units: ${ledger.UNITS.join(', ')}.`);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error(`${unit} amounts are whole numbers, not "${value}".`);
  return Number(value);
}

function parseDate(text) {
  const value = String(text ?? '');
  let ms;
  if (/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d))?$/.test(value)) {
    // A month or day that does not exist is refused in both forms, before Date can roll it over.
    const date = value.slice(0, 10);
    const day = Date.parse(date + 'T00:00:00Z');
    if (!Number.isNaN(day) && new Date(day).toISOString().startsWith(date)) {
      ms = Date.parse(value.length === 10 ? value + 'T00:00:00Z' : value);
    }
  }
  if (!Number.isFinite(ms)) throw new Error(`Dates look like 2027-01-31 or 2027-01-31T18:00:00+01:00, not "${value}".`);
  return ms;
}

function parseFlags(args, allowed) {
  const flags = { cap: [], uncap: [] };
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith('--')) { rest.push(arg); continue; }
    const name = arg.slice(2);
    if (!allowed.includes(name)) throw new Error(`Unknown option ${arg}. Run spar budget for help.`);
    if (name === 'json') { flags.json = true; continue; }
    if (i + 1 >= args.length) throw new Error(`${arg} needs a value.`);
    const value = args[++i];
    if (name === 'cap' || name === 'uncap') flags[name].push(value);
    else if (flags[name] !== undefined) throw new Error(`${arg} was given twice.`);
    else flags[name] = value;
  }
  return { flags, rest };
}

function capsFrom(list) {
  const caps = {};
  for (const item of list) {
    const at = item.indexOf('=');
    if (at < 1) throw new Error(`Caps look like usd=5 or tokens=200000, not "${item}".`);
    const unit = item.slice(0, at);
    if (Object.hasOwn(caps, unit)) throw new Error(`The ${unit} cap was given twice.`);
    caps[unit] = parseAmount(unit, item.slice(at + 1));
  }
  return caps;
}

function formatAmount(unit, value) {
  if (value === null) return 'no cap';
  if (unit === 'usd') {
    const exact = BigInt(value);
    const size = exact < 0n ? -exact : exact;
    const text = `${exact < 0n ? '-' : ''}${size / 1000000000n}.${String(size % 1000000000n).padStart(9, '0')}`;
    return '$' + text.replace(/0+$/, '').replace(/\.$/, '.00');
  }
  if (unit === 'seconds') return (value / 1000) + ' s';
  return String(value);
}

function describe(scope) {
  const lines = [`${scope.id}${scope.parent ? ` (child of ${scope.parent})` : ' (root)'}, ends ${new Date(scope.until_ms).toISOString()}` +
    (scope.frozen_ms ? `, FROZEN: ${scope.frozen_reason}` : '')];
  for (const [unit, row] of Object.entries(scope.units)) {
    lines.push(`  ${unit}: cap ${formatAmount(unit, row.cap)}, spent ${formatAmount(unit, row.spent)}, held ${formatAmount(unit, row.held)}` +
      (row.left === null ? '' : `, left ${formatAmount(unit, row.left)}`));
  }
  if (scope.children.length) lines.push(`  children: ${scope.children.join(', ')}`);
  if (scope.note) lines.push(`  note: ${scope.note}`);
  return lines.join('\n');
}

async function runBudget(argv, say = console.log) {
  // A player started by a run must never change budgets, whatever the marker says.
  if (process.env.SPAR_RUN_MARKER !== undefined) {
    throw new Error('spar budget cannot be used from inside a spar run.');
  }
  const [command, ...args] = argv;
  if (!command || command === 'help' || command === '--help' || command === '-h') { say(HELP); return 0; }
  const db = ledger.open();
  try {
    if (command === 'list') {
      const { flags, rest } = parseFlags(args, ['json']);
      if (rest.length) throw new Error('spar budget list takes no names.');
      const scopes = ledger.list(db);
      if (flags.json) say(JSON.stringify(scopes, null, 2));
      else if (!scopes.length) say('No budget scopes yet. Add one with spar budget scope add.');
      else for (const s of scopes) say(`${s.id}${s.parent ? ` <- ${s.parent}` : ''}${s.frozen_ms ? ' (frozen)' : ''}`);
      return 0;
    }
    if (command === 'show') {
      const { flags, rest } = parseFlags(args, ['json']);
      if (rest.length !== 1) throw new Error('Usage: spar budget show <id> [--json]');
      const scope = ledger.show(db, rest[0]);
      say(flags.json ? JSON.stringify(scope, null, 2) : describe(scope));
      return 0;
    }
    if (command !== 'scope') throw new Error(`Unknown budget command "${command}". Run spar budget for help.`);
    const [action, ...more] = args;
    if (action === 'add') {
      const { flags, rest } = parseFlags(more, ['parent', 'until', 'cap', 'note']);
      if (rest.length !== 1 || flags.until === undefined) throw new Error('Usage: spar budget scope add <id> [--parent <id>] --until <date> [--cap <unit>=<amount> ...]');
      say(describe(ledger.addScope(db, { id: rest[0], parent: flags.parent ?? null, caps: capsFrom(flags.cap), untilMs: parseDate(flags.until), note: flags.note ?? '' })));
      return 0;
    }
    if (action === 'edit') {
      const { flags, rest } = parseFlags(more, ['until', 'cap', 'uncap', 'note']);
      if (rest.length !== 1) throw new Error('Usage: spar budget scope edit <id> [--cap <unit>=<amount> ...] [--uncap <unit> ...] [--until <date>]');
      say(describe(ledger.editScope(db, { id: rest[0], setCaps: capsFrom(flags.cap), removeCaps: flags.uncap,
        untilMs: flags.until === undefined ? undefined : parseDate(flags.until), note: flags.note })));
      return 0;
    }
    if (action === 'freeze' || action === 'unfreeze' || action === 'remove') {
      const { flags, rest } = parseFlags(more, action === 'freeze' ? ['reason'] : []);
      if (rest.length !== 1) throw new Error(`Usage: spar budget scope ${action} <id>`);
      if (action === 'remove') { ledger.removeScope(db, rest[0]); say(`Removed budget scope ${rest[0]}.`); return 0; }
      const scope = action === 'freeze' ? ledger.freezeScope(db, rest[0], flags.reason ?? 'frozen by the owner')
        : ledger.unfreezeScope(db, rest[0], 'owner terminal');
      say(describe(scope));
      return 0;
    }
    throw new Error(`Unknown scope action "${action ?? ''}". Run spar budget for help.`);
  } finally { db.close(); }
}

module.exports = { runBudget, parseAmount, parseDate };
