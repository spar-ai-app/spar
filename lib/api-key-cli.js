'use strict';

const fs = require('fs');
const keys = require('./api-keys');
const budget = require('./anthropic-budget');
const { validSecret } = require('./api-key-store');

const usage = `Use spar players keys add|list|rename|default|auto|remove with provider ${keys.providerIds.join(' or ')}.`;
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
    const balance = key.until === null ? 'no budget' : `${budget.dollars(key.left_usd)} left until ${key.until}`;
    say(`${provider}@${key.alias}${key.default ? ' (default)' : ''} | auto ${key.auto ? 'on' : 'off'} | ${balance}`);
  }
}

async function run([action, provider, alias, ...args], say) {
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
  if (action !== 'remove' || args.length) throw new Error(usage);
  const id = keys.removalTarget(provider, alias);
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error(`Remove a ${label} key from a terminal to confirm deletion.`);
  const io = require('./hub/sync-pair').terminal();
  let answer;
  try { answer = await io.ask(`Delete the secret for ${provider}@${alias}? [y/N] `); }
  finally { io.close(); }
  if (!/^y(?:es)?$/i.test(answer.trim())) return say('Key removal cancelled.');
  keys.edit(action, provider, alias, undefined, id);
  say(`Removed ${provider}@${alias}.`);
}

module.exports = { list, run };
