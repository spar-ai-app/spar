'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-p34-'));
process.env.HOME = home;
process.env.USERPROFILE = home;

const { realPlayer, cloudAliases, aliasList, aliasHelp } = require('../../lib/hub/run-players');

assert.equal(realPlayer('astra'), 'codex:gpt-6.3-astra');
assert.equal(realPlayer('Astra'), 'codex:gpt-6.3-astra');
assert.equal(realPlayer('ASTRA'), 'codex:gpt-6.3-astra');
assert.equal(realPlayer('astra@work'), 'codex@work:gpt-6.3-astra');
assert.equal(realPlayer('codex:astra'), 'codex:gpt-6.3-astra');
assert.equal(realPlayer('codex@work:astra'), 'codex@work:gpt-6.3-astra');
assert.equal(realPlayer('chatgpt:astra'), 'codex:gpt-6.3-astra');
assert.equal(realPlayer('gpt:astra'), 'codex:gpt-6.3-astra');
assert.equal(realPlayer('codex'), 'codex');
assert.equal(realPlayer('chatgpt'), 'codex');
assert.equal(realPlayer('codex:gpt-6.3-astra'), 'codex:gpt-6.3-astra');
assert.deepEqual(aliasList.codex, ['chatgpt', 'gpt', 'openai', 'astra']);
assert.equal(aliasHelp, 'Plain names work too: chatgpt, gpt or openai for codex, astra for the model gpt-6.3-astra on your ChatGPT subscription, google for gemini, anthropic for claude, xai for grok, fable for Claude Fable 5.2 on your Claude subscription.');

// Other names stay what they are. openai:<model> is a key player.
for (const name of ['openai:astra', 'claude:astra', 'astral', 'astra:x', 'gemini']) assert.equal(realPlayer(name), name);

// Your own local player named astra keeps the name, so its text never goes to OpenAI.
const keys = require('../../lib/api-keys');
const inventory = keys.inventory;
try {
  keys.inventory = () => [{ alias: 'astra' }];
  assert.equal(realPlayer('Astra'), 'local:astra');
  assert.equal(realPlayer('codex:astra'), 'codex:gpt-6.3-astra');
  assert.equal(realPlayer('astra@work'), 'codex@work:gpt-6.3-astra');
  assert.deepEqual(cloudAliases('codex'), ['chatgpt', 'gpt', 'openai']);
  // Also after a rename, as every other former name does.
  keys.inventory = () => [{ alias: 'cedar', aliases: ['astra'] }];
  assert.equal(realPlayer('astra'), 'local:cedar');
  assert.deepEqual(cloudAliases('codex'), ['chatgpt', 'gpt', 'openai']);
  keys.inventory = () => { throw new Error('damaged'); };
  assert.throws(() => realPlayer('astra'), /could not read the list of your local players/);
  assert.deepEqual(cloudAliases('codex'), ['chatgpt', 'gpt', 'openai']);
} finally { keys.inventory = inventory; }
assert.deepEqual(cloudAliases('codex'), ['chatgpt', 'gpt', 'openai', 'astra']);
// A new local player cannot take it.
assert.throws(() => require('../../lib/local-player').newAlias('astra'), /not a built-in player name/);

// The terminal knows the name too: it gets as far as the sign-in check, which fails in this empty home.
const { spawnSync } = require('node:child_process');
const env = { ...process.env, PATH: home, CODEX_HOME: path.join(home, '.codex'), SPAR_TEST_DISABLE_API_KEYCHAIN: '1' };
for (const args of [['--solo', 'astra'], ['--solo', 'astra@work'], ['--solo', 'codex:Astra'], ['--left', 'ASTRA', '--right', 'claude']]) {
  const run = spawnSync(process.execPath, [path.join(__dirname, '../../bin/spar.js'), ...args, '--no-anim', '--no-history', 'hi'],
    { env, cwd: home, input: '', encoding: 'utf8' });
  const said = run.stdout + run.stderr;
  assert.notEqual(run.status, 0);
  assert.match(said, /ChatGPT|codex/, args.join(' ') + ': ' + said);
  assert.doesNotMatch(said, /player ID/, args.join(' ') + ': ' + said);
}
fs.rmSync(home, { recursive: true, force: true });
