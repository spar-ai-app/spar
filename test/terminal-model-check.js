'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// A terminal model check must start the CLI as a terminal match does, so it never asks for the Windows
// connector process guard (runCli asks for it whenever a launch is guarded). A connector run keeps it.
module.exports = async function testTerminalModelCheck(ok) {
  const run = require('../lib/run');
  const file = require.resolve('../lib/connector-recipes');
  const original = require.cache[file];
  const realRunCli = run.runCli;
  const calls = [];
  const replies = {
    agy: { event: 'result', result: { response: 'OK' } },
    codex: { type: 'item.completed', item: { type: 'agent_message', text: 'OK' } }
  };
  run.runCli = async (bin, args, options) => {
    calls.push({ bin, args, options });
    if (args.includes('--help')) return { code: 0, stdout: '  -m, --model <name>\n', stderr: '' };
    if (replies[bin]) options.onData?.(JSON.stringify(replies[bin]) + '\n');
    return { code: 0, stdout: '', stderr: '' };
  };
  let recipes;
  try {
    // connector-recipes keeps the runCli it finds when it loads, so load a copy that finds the stand-in.
    delete require.cache[file];
    recipes = require(file);
  } finally {
    run.runCli = realRunCli;
    if (original) require.cache[file] = original;
    else delete require.cache[file];
  }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-terminal-check-'));
  try {
    for (const [id, bin] of [['gemini', 'agy'], ['codex', 'codex']]) {
      calls.length = 0;
      await recipes.checkModel({ id, bin }, 'fixture-model');
      const stream = calls.filter(call => !call.args.includes('--help'));
      assert.equal(stream.length, 1, id + ' check starts one model turn');
      assert.ok(!stream[0].options.guarded, id + ' terminal check must not ask for the connector guard');
      assert.equal(stream[0].options.terminal, true);
      assert.equal(stream[0].options.nativeWindows, false);
      assert.ok(calls.every(call => !call.options.guarded));
    }
    calls.length = 0;
    await recipes.runConnectorStream(recipes.recipes.gemini, [], { cwd: home, env: {}, input: '' });
    assert.equal(calls[0].options.guarded, true, 'connector runs keep the guard');
    assert.equal(calls[0].options.nativeWindows, true);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
  ok('a terminal model check never asks for the connector guard, and connector runs still do');
};
