'use strict';

// Stand-ins for the local connector tests (test/fakes/local-connector.js). Loaded first, in the test
// process and in the spar mcp children, before any spar module reads what it patches: no CLI starts, no
// cloud call is made and no name is looked up. Cloud players answer with fixed text.
const child = require('node:child_process');
const dns = require('node:dns');
const { EventEmitter } = require('node:events');

// A run start posts a desktop notice on macOS. None is needed here.
const spawn = child.spawn;
child.spawn = (file, ...rest) => {
  if (file !== '/usr/bin/osascript') return spawn(file, ...rest);
  return Object.assign(new EventEmitter(), { unref() {} });
};

// A tailnet name is never resolved: the lookup fails at once, as it does with the tailnet off.
dns.promises.lookup = async host => {
  throw Object.assign(new Error('getaddrinfo ENOTFOUND ' + host), { code: 'ENOTFOUND' });
};

const agents = require('../../lib/agents');
agents.connectorRefusal = () => null;
require('../../lib/run').pinCli = () => process.execPath;
const signedIn = async (...args) => {
  args[3]?.('subscription');
  return true;
};
agents.AGENTS.claude.signedIn = signedIn;
agents.AGENTS.codex.signedIn = signedIn;
agents.AGENTS.gemini.signedIn = async () => false;

// A subscription player answers with fixed text, so a roster that picks one can run. A closing turn of a
// fast run (its prompt carries the openings as "answers") answers differently, so it is not a repeat.
for (const name of ['claude', 'codex']) {
  agents.AGENTS[name].play = async ({ prompt } = {}) => ({ text: /"answers":/.test(String(prompt)) ? `${name} final answer` : `${name} answer`, cost: 0 });
}

// A file named claude-capped in the home folder makes Claude look out of usage, in this process and in
// the spar mcp children alike, so the roster tests can switch it on and off between calls.
const fs = require('node:fs');
const path = require('node:path');
const usage = require('../../lib/usage');
const createUsage = usage.createUsage;
usage.createUsage = (...args) => {
  const store = createUsage(...args);
  if (!fs.existsSync(path.join(process.env.HOME, 'claude-capped'))) return store;
  const capped = id => id.split('@')[0] === 'claude';
  return Object.assign(Object.create(store), {
    rank: ids => store.rank(ids.filter(id => !capped(id))),
    refusal: id => capped(id) ? 'Claude is out of usage.' : store.refusal(id),
  });
};

const router = require('../../lib/openrouter');
router.checkConnectorKey = async () => true;
const makePlayer = router.makePlayer;
router.makePlayer = model => ({ ...makePlayer(model), play: async () => ({ text: 'Cloud answer', cost: 0.001 }) });

// Compress the real adapter timer on the timeout fixture only. Keep the connector's chosen
// deadline observable so a short fixed stage limit cannot pass as the key's configured limit.
const local = require('../../lib/local-player');
const makeLocal = local.makePlayer;
local.makePlayer = alias => {
  const agent = makeLocal(alias);
  const play = agent.play;
  agent.play = options => {
    if (options.prompt.includes('Time the thinking')) options.localLimits.think = 50;
    if (options.prompt.includes('Time the lake review')) {
      require('node:assert/strict').equal(options.localLimits.total, agent.max_minutes * 60_000);
      options.localLimits.total = 50;
    }
    return play(options);
  };
  return agent;
};
