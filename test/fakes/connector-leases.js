'use strict';
require('./in-copy');
const { ANSWER_GUIDANCE } = require('../../lib/prompts');

const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { timings } = require('../../lib/hub/run-leases');
const run = require('../../lib/run');
const players = require('../../lib/players');
const anthropic = require('../../lib/anthropic');

Object.assign(timings, { heartbeat: 120, finalRetry: 100, finalWindow: 15_000, cancel: 650,
  ...JSON.parse(process.env.FAKE_LEASE_TIMINGS ?? '{}') });

if (process.env.FAKE_START_TIME) {
  let time = Number(process.env.FAKE_START_TIME);
  global.Date = class extends Date {
    constructor(...args) { super(...(args.length ? args : [time])); }
    static now() { return time; }
  };
  process.on('message', message => {
    time = message.time;
    process.send(time);
  });
}

const root = process.env.FAKE_STATE;
const ids = ['codex@fern', 'codex@juniper', 'codex@spruce', 'claude@mint', 'claude@basil'];
players.listedPlayerIds = players.playerIds = () => ids;
players.validPlayer = id => ids.includes(id);
players.player = id => ({
  id, bin: id.split('@')[0],
  // FAKE_BAD_PROFILE: a profile path that cannot be resolved (ENOTDIR), for claude@basil only.
  configDir: id === 'claude@basil' && process.env.FAKE_BAD_PROFILE ? process.env.FAKE_BAD_PROFILE : path.join(root, id),
  signedIn: async (_a, _b, _c, report) => { report('subscription'); return true; },
  preparePrompt(prompt) {
    if (prompt.includes('broken-prompt') && fs.existsSync(path.join(root, 'broken-prompt.finish'))) {
      throw new Error('Fixture prompt preparation failed');
    }
    return prompt;
  },
  async play({ prompt, signal, onOutput, watchLease }) {
    // Fast prompts carry the same task in JSON.
    const task = prompt.startsWith('{') ? JSON.parse(prompt).task
      : prompt.split(ANSWER_GUIDANCE + '\n\n').at(-1);
    if (task === 'broken-player') throw new Error('Fixture player failed');
    if (task.startsWith('late-cancel')) {
      // The run's last reply (a one-turn relay, or a fast closing turn, whose prompt carries answers)
      // sets the cancel flag just before it returns, so the cancel arrives after the final reply.
      if (!prompt.startsWith('{') || JSON.parse(prompt).answers) {
        const hub = require('../../lib/hub/store').openHub(process.env.SPAR_HUB_DIR);
        try { hub.prepare("UPDATE connector_runs SET cancel = 1 WHERE json_extract(plan, '$.task') = ?").run(task); }
        finally { hub.close(); }
      }
      return { text: 'Reply from ' + id };
    }
    if (task === 'silent' || task === 'emitting' || (task === 'hung' && id === 'claude@mint')) {
      const script = `const fs = require('node:fs');
        fs.writeFileSync(process.argv[2], String(process.pid));
        setInterval(() => {
          if (process.argv[3] === 'emitting') process.stderr.write('tick');
          if (process.argv[3] === 'hung') fs.appendFileSync(process.argv[2] + '.ticks', 'x');
        }, 60);
        if (process.argv[3] === 'emitting') setTimeout(() => process.exit(0), 700);`;
      // A script file, not node -e: Windows launches can mangle a multi-line -e argument.
      const file = path.join(root, 'fixture-player.js');
      if (!fs.existsSync(file)) fs.writeFileSync(file, script);
      const result = await run.runCli(process.execPath, [file, path.join(root, task + '.started'), task],
        // An explicit launch: on Windows, looking up node.exe by its full path can fail.
        { signal, onOutput, watchLease, guarded: task === 'hung', launch: { command: process.execPath, prefix: [] } });
      if (result.code !== 0) throw new Error('Fixture player stopped');
    } else {
      fs.appendFileSync(path.join(root, task + '.started'), id + '\n');
      try {
        while (!fs.existsSync(path.join(root, task + '.finish'))) await delay(15, undefined, { signal });
      } catch (error) {
        // A player that takes a while to stop after a cancel.
        if (task === 'slow-cancel') await delay(1500);
        throw error;
      }
    }
    if (task === 'leaky') return { text: 'Reply from ' + id, warnings: ['Fixture saw ' + process.env.FAKE_LEAKY_TOKEN] };
    return { text: 'Reply from ' + id };
  }
});
require('../../lib/agents').connectorRefusal = () => null;
run.pinCli = () => process.execPath;
run.cliVersion = () => 'fixture 1.0';
run.managedClaudeSources = () => [];
require('../../lib/usage').createUsage = () => ({
  rank: list => [...list], refusal: () => undefined, describe: () => 'unknown', overage: () => false
});
require('../../lib/active').registerMatch = () => ({ release() {} });

const makePlayer = anthropic.makePlayer;
anthropic.hasKey = () => true;
anthropic.makePlayer = model => makePlayer(model, {
  keyReader: () => 'fixture-budget-key',
  fetch: async (_url, { signal, body }) => {
    if (process.env.FAKE_BUDGET_SERVER) return fetch(process.env.FAKE_BUDGET_SERVER, { signal, body, method: 'POST' });
    const task = JSON.parse(body).messages[0].content.split(ANSWER_GUIDANCE + '\n\n').at(-1);
    fs.writeFileSync(path.join(root, task + '.started'), '');
    while (!fs.existsSync(path.join(root, task + '.finish'))) await delay(15, undefined, { signal });
    return new Response(process.env.FAKE_BUDGET_REPLY);
  }
});
