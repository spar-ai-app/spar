'use strict';
// A match in the terminal did not record which stored API key paid for a turn. Chat runs did.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-attempt-key-'));
process.env.HOME = process.env.USERPROFILE = home;
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));
const { play } = require('../../lib/match');

(async () => {
  let key;
  const paid = { id: 'anthropic', name: 'Paid player', color: 'purple', api: true, get budgetKey() { return key; },
    // Like the real one, it picks its key when the turn starts.
    play: async () => { key = { alias: 'monthly', id: 'made-up' }; if (fail) throw new Error('made-up failure'); return { text: 'Answer.', session: 's1' }; } };
  const free = { id: 'birch', name: 'Birch', color: 'green', play: async () => ({ text: 'Reply.', session: 's2' }) };
  let fail = false;
  const run = async turns => {
    key = undefined;
    const history = { turns: [], players: [{}, {}], git: {} };
    await play({ task: 'Name a boat', leftAgent: paid, rightAgent: free, turns, quiet: true, noAnim: true, noHistory: true,
      models: {}, efforts: {}, history, persistHistory: () => {} });
    return history.turns.map(turn => turn.attempts.at(-1).key_alias);
  };
  assert.deepEqual(await run(2), ['monthly', undefined]);
  fail = true;
  assert.equal((await run(1))[0], 'monthly', 'a failed turn can cost money too');
  console.log('ok');
})().catch(error => { console.error(error); process.exitCode = 1; });
