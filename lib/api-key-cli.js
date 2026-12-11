'use strict';

const fs = require('fs');
const keys = require('./api-keys');
const budget = require('./anthropic-budget');
const { validSecret } = require('./api-key-store');

const usage = 'Use spar players keys add|list|rename|default|auto|remove with provider anthropic.';
const inputUsage = 'Use a hidden terminal prompt, --from-file PATH or --stdin to enter a Claude API key.';

async function readSecret(args) {
  let value;
  try {
    if (args.length === 0 && process.stdin.isTTY && process.stdout.isTTY) {
      const io = require('./hub/sync-pair').terminal();
      try { value = await io.secret('Claude API key: '); }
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
  } catch { throw new Error('Could not read the Claude API key. ' + inputUsage); }
  if (value === undefined) throw new Error(inputUsage);
  const secret = value.trim();
  if (!validSecret(secret)) throw new Error('Invalid Claude API key. Enter one line of printable characters.');
  return secret;
}

async function run([action, provider, alias, ...args], say) {
  if (action === 'list' && alias === undefined) {
    const inventory = keys.inventory(provider ?? 'anthropic');
    if (!inventory.length) say('No Claude API keys. Run spar players keys add anthropic <alias>.');
    for (const key of inventory) {
      const balance = key.until === null ? 'no budget' : `${budget.dollars(key.left_usd)} left until ${key.until}`;
      say(`anthropic@${key.alias}${key.default ? ' (default)' : ''} | auto ${key.auto ? 'on' : 'off'} | ${balance}`);
    }
    return;
  }
  if (provider !== 'anthropic' || !keys.validAlias(alias)) throw new Error(usage + ' Use a lowercase key alias.');
  if (action === 'add') {
    keys.add(provider, alias, await readSecret(args));
    say(`Added ${provider}@${alias}. Set its budget with spar players budget ${provider}@${alias}.`);
    return;
  }
  if (action === 'rename' && args.length === 1 && keys.validAlias(args[0]) ||
      action === 'auto' && args.length === 1 && ['on', 'off'].includes(args[0]) ||
      action === 'default' && args.length === 0) {
    keys.edit(action, provider, alias, args[0]);
    const messages = { rename: `Renamed ${provider}@${alias} to ${provider}@${args[0]}.`,
      default: `Default Claude API key: ${alias}.`, auto: `Auto-pick for ${provider}@${alias}: ${args[0]}.` };
    say(messages[action]);
    return;
  }
  if (action !== 'remove' || args.length) throw new Error(usage);
  const id = keys.removalTarget(provider, alias);
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Remove a Claude API key from a terminal to confirm deletion.');
  const io = require('./hub/sync-pair').terminal();
  let answer;
  try { answer = await io.ask(`Delete the secret for ${provider}@${alias}? [y/N] `); }
  finally { io.close(); }
  if (!/^y(?:es)?$/i.test(answer.trim())) return say('Key removal cancelled.');
  keys.edit(action, provider, alias, undefined, id);
  say(`Removed ${provider}@${alias}.`);
}

module.exports = { run };
