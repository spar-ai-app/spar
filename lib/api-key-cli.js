'use strict';

const fs = require('fs');
const keys = require('./api-keys');
const budget = require('./anthropic-budget');
const { validSecret } = require('./api-key-store');

const usage = `Use spar players keys add|set|list|rename|default|auto|remove with provider ${keys.orList(keys.providerIds)}.`;
async function readSecret(args, label) {
  const inputUsage = `Use a hidden terminal prompt, --from-file PATH or --stdin to enter a ${label} key.`;
  let value;
  try {
    if (args.length === 0 && process.stdin.isTTY && process.stdout.isTTY) {
      const io = require('./hub/sync-pair').terminal();
      try { value = await io.secret(`${label} key: `); }
      finally { io.close(); }
    } else if (args.length === 1 && args[0] === '--stdin') {
      const chunks = [];
      let size = 0;
      for await (const chunk of process.stdin) {
        size += chunk.length;
        if (size > 8194) throw new Error('Input is too large.');
        chunks.push(chunk);
      }
      value = Buffer.concat(chunks).toString('utf8');
    } else if (args.length === 2 && args[0] === '--from-file' && !args[1].startsWith('--')) {
      const fd = fs.openSync(args[1], fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
      try {
        if (!fs.fstatSync(fd).isFile()) throw new Error('Input must be a regular file.');
        const buffer = Buffer.alloc(8195);
        let size = 0, count;
        while (size < buffer.length && (count = fs.readSync(fd, buffer, size, buffer.length - size))) size += count;
        if (size > 8194) throw new Error('Input is too large.');
        value = buffer.toString('utf8', 0, size);
      } finally { fs.closeSync(fd); }
    }
  } catch { throw new Error(`Could not read the ${label} key. ` + inputUsage); }
  if (value === undefined) throw new Error(inputUsage);
  const secret = value.trim();
  if (!validSecret(secret)) throw new Error(`Invalid ${label} key. Enter one line of printable characters.`);
  return secret;
}

function list(provider, say) {
  const inventory = keys.inventory(provider);
  const { label } = keys.checkProvider(provider);
  if (!inventory.length) say(`No ${label} keys. Run spar keys add ${provider} <alias>.`);
  for (const key of inventory) {
    const balance = provider === 'local' ? `$0 | ${key.max_minutes} min limit | ${key.max_think_minutes} min thinking` : key.until === null ? 'no budget' : budget.balanceText(key.left_usd, key.until);
    say(`${provider}@${key.alias}${key.default ? ' (default)' : ''} | auto ${key.auto ? 'on' : 'off'} | ${balance}${key.aliases?.length ? ' | old names: ' + key.aliases.join(', ') : ''}`);
  }
}

function minutes(value, flag = '--max-minutes') {
  if (!/^[1-9][0-9]*$/.test(value) || Number(value) > 120) throw new Error('Use a whole number from 1 to 120 for ' + flag + '.');
  return Number(value);
}

async function addLocal(alias, args, say) {
  const local = require('./local-player');
  const options = {};
  const input = [];
  while (args.length) {
    const flag = args.shift();
    if (flag === '--stdin') input.push(flag);
    else if (flag === '--from-file') input.push(flag, args.shift() ?? '');
    else {
      const value = args.shift();
      if (!/^--(url|name|model|context|auto|max-minutes|max-think-minutes)$/.test(flag) || !value || value.startsWith('--') ||
          Object.hasOwn(options, flag.slice(2))) throw new Error('Use spar keys add local <alias> --url <base-url> [--model <id>] [--context <tokens>] [--name <label>] [--auto on|off] [--max-minutes N] [--max-think-minutes M].');
      options[flag.slice(2)] = value;
    }
  }
  if (options.auto !== undefined && !['on', 'off'].includes(options.auto)) throw new Error('Use on or off for auto-pick.');
  if (options.context !== undefined && !/^[1-9][0-9]*$/.test(options.context)) throw new Error('Use a positive whole number for --context.');
  if (options['max-minutes'] !== undefined) options.maxMinutes = minutes(options['max-minutes']);
  if (options['max-think-minutes'] !== undefined) options.maxThinkMinutes = minutes(options['max-think-minutes'], '--max-think-minutes');
  local.endpoint(options.url);
  const secret = await readSecret(input, 'Local');
  keys.add('local', alias, secret, await local.settings(alias, options, secret));
  say('Added local@' + alias + ' ($0).');
}

async function run([action, provider, alias, ...args], say) {
  if (action === 'set' && provider?.startsWith('local@') && ['--max-minutes', '--max-think-minutes'].includes(alias) && args.length === 1) {
    const limit = minutes(args[0], alias);
    const think = alias === '--max-think-minutes';
    if (!keys.validAlias(provider.slice(6))) throw new Error(`Use spar keys set local@<alias> ${alias} N with a lowercase key alias.`);
    keys.edit(think ? 'set-think-minutes' : 'set-minutes', 'local', provider.slice(6), limit);
    say(`Updated ${provider} to a ${limit} min${think ? ' thinking' : ''} limit.`);
    return;
  }
  if (action === 'set' && provider?.startsWith('local@')) {
    const setUsage = 'Use spar keys set local@<alias> [--context N] [--max-minutes N] [--max-think-minutes N]';
    const flags = [alias, ...args];
    if (!flags.length || flags.length % 2 !== 0) throw new Error(setUsage);
    const seen = new Set();
    const values = {};
    for (let i = 0; i < flags.length; i += 2) {
      const flag = flags[i];
      const value = flags[i + 1];
      if (!['--context', '--max-minutes', '--max-think-minutes'].includes(flag) || !value || value.startsWith('--') || seen.has(flag)) throw new Error(setUsage);
      seen.add(flag);
      if (flag === '--context') {
        if (!/^[1-9][0-9]*$/.test(value)) throw new Error('Use a positive whole number for --context.');
        values.contextTokens = Number(value);
      } else if (flag === '--max-minutes') {
        values.maxMinutes = minutes(value, flag);
      } else {
        values.maxThinkMinutes = minutes(value, flag);
      }
    }
    const name = provider.slice(6);
    if (!keys.validAlias(name)) throw new Error(setUsage);
    keys.edit('set-limits', 'local', name, values);
    const parts = [];
    if (values.contextTokens !== undefined) parts.push(`${values.contextTokens} tokens`);
    if (values.maxMinutes !== undefined) parts.push(`${values.maxMinutes} min`);
    if (values.maxThinkMinutes !== undefined) parts.push(`${values.maxThinkMinutes} min thinking`);
    say(`Updated ${provider}: ${parts.join(', ')}.`);
    return;
  }
  if (action === 'set-url' && provider?.startsWith('local@') && alias === '--url' && args.length === 1) {
    const name = provider.slice(6);
    if (!keys.validAlias(name)) throw new Error('Use spar keys set-url local@<alias> --url <base-url> with a lowercase key alias.');
    const target = await require('./local-player').address(args[0]).catch(() => { throw new Error('Check the local or tailnet address.'); });
    keys.edit(action, 'local', name, target.base);
    say('Updated the endpoint for local@' + name + '.');
    return;
  }
  if (action === 'auto' && provider?.includes('@') && args.length === 0) {
    args = [alias];
    const separator = provider.indexOf('@');
    alias = provider.slice(separator + 1);
    provider = provider.slice(0, separator);
  }
  if (action === 'list' && alias === undefined) {
    for (const id of provider === undefined ? keys.providerIds : [provider]) list(id, say);
    return;
  }
  const config = keys.getProvider(provider);
  if (!config || !keys.validAlias(alias)) throw new Error(usage + ' Use a lowercase key alias.');
  const { label } = config;
  if (action === 'add') {
    if (provider === 'local') return addLocal(alias, args, say);
    keys.add(provider, alias, await readSecret(args, label));
    say(`Added ${provider}@${alias}. Set its budget with spar keys budget ${provider}@${alias}.`);
    return;
  }
  if (action === 'rename' && args.length === 1 && keys.validAlias(args[0]) ||
      action === 'auto' && args.length === 1 && ['on', 'off'].includes(args[0]) ||
      action === 'default' && args.length === 0) {
    keys.edit(action, provider, alias, args[0]);
    const messages = { rename: `Renamed ${provider}@${alias} to ${provider}@${args[0]}.`,
      default: `Default ${label} key: ${alias}.`, auto: `Auto-pick for ${provider}@${alias}: ${args[0]}.` };
    say(messages[action]);
    return;
  }
  const yes = args.length === 1 && args[0] === '--yes';
  if (action !== 'remove' || (args.length && !yes)) throw new Error(usage);
  const id = keys.removalTarget(provider, alias);
  if (!yes) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error(`Remove a ${label} key from a terminal to confirm deletion, or pass --yes.`);
    const io = require('./hub/sync-pair').terminal();
    let answer;
    try { answer = await io.ask(`Delete the secret for ${provider}@${alias}? [y/N] `); }
    finally { io.close(); }
    if (!/^y(?:es)?$/i.test(answer.trim())) return say('Key removal cancelled.');
  }
  keys.edit(action, provider, alias, undefined, id);
  if (yes) return process.stderr.write(`Warning: removed ${provider}@${alias} without prompting.\n`);
  say(`Removed ${provider}@${alias}.`);
}

module.exports = { list, run };
