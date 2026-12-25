'use strict';

// Stand-ins for the local connector tests (test/fakes/local-connector.js). Loaded first, in the test
// process and in the spar mcp children, before any spar module reads what it patches: no CLI starts, no
// cloud call is made and no name is looked up. Cloud players answer with fixed text.
require('./in-copy');
const child = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const dns = require('node:dns');
const { EventEmitter } = require('node:events');

// The bridge runs here, but each stdio connector owns its own health cache and clock.
let originalNow;
let now = 0;
function clock(action) {
  if (action === 'hold') {
    originalNow = Object.getOwnPropertyDescriptor(performance, 'now');
    // Start past any entry left by an earlier plan or bridge suite.
    now = Math.max(now, performance.now()) + 30_000;
    Object.defineProperty(performance, 'now', { configurable: true, value: () => now });
  } else if (action === 'advance') {
    now += 30_000;
  } else if (originalNow) {
    Object.defineProperty(performance, 'now', originalNow);
  } else {
    delete performance.now;
  }
}
module.exports = clock;
// The MCP front forwards the command to the worker that serves the listing.
let worker;
if (process.send) {
  process.on('message', action => {
    if (!['hold', 'advance', 'restore'].includes(action)) return;
    if (worker) return worker.send(action);
    clock(action);
    process.send(action);
  });
  process.channel.unref();
}

// A run start posts a desktop notice on macOS. None is needed here.
const spawn = child.spawn;
child.spawn = (file, ...rest) => {
  if (file === '/usr/bin/osascript') return Object.assign(new EventEmitter(), { unref() {} });
  const proc = spawn(file, ...rest);
  if (process.send && rest[1]?.env?.SPAR_MCP_WORKER === '1') {
    worker = proc;
    worker.on('message', reply => { if (typeof reply === 'string') process.send(reply); });
  }
  return proc;
};

// A tailnet name is never resolved: the lookup fails at once, as it does with the tailnet off.
dns.promises.lookup = async host => {
  throw Object.assign(new Error('getaddrinfo ENOTFOUND ' + host), { code: 'ENOTFOUND' });
};

const agents = require('../../lib/agents');
agents.connectorRefusal = id => { cloudCall('lockdown check ' + id); return null; };
require('../../lib/run').pinCli = () => process.execPath;
const guarded = () => fs.existsSync(path.join(process.env.HOME, 'local-only'));
function cloudCall(name) {
  if (guarded()) fs.appendFileSync(path.join(process.env.HOME, 'cloud-call'), name + '\n');
}
const signedIn = async (...args) => {
  cloudCall('sign-in');
  args[3]?.('subscription');
  return true;
};
agents.AGENTS.claude.signedIn = signedIn;
agents.AGENTS.codex.signedIn = signedIn;
agents.AGENTS.gemini.signedIn = async () => { cloudCall('agy'); return false; };

// A subscription player answers with fixed text, so a roster that picks one can run. A closing turn of a
// fast run (its prompt carries the openings as "answers") answers differently, so it is not a repeat.
for (const name of ['claude', 'codex']) {
  agents.AGENTS[name].play = async ({ prompt } = {}) => {
    cloudCall(name);
    return { text: /"answers":/.test(String(prompt)) ? `${name} final answer` : `${name} answer`, cost: 0 };
  };
}

// A file named claude-capped in the home folder makes Claude look out of usage, in this process and in
// the spar mcp children alike, so the roster tests can switch it on and off between calls.
const usage = require('../../lib/usage');
const createUsage = usage.createUsage;
usage.createUsage = (...args) => {
  const store = createUsage(...args);
  // A cached account normally triggers a fresh sign-in check for a cloud always-player.
  if (guarded()) return Object.assign(Object.create(store), {
    entry: () => ({ latest: { accountId: 'fixture' } }), report: () => ({ stale: false }),
  });
  if (!fs.existsSync(path.join(process.env.HOME, 'claude-capped'))) return store;
  const all = fs.readFileSync(path.join(process.env.HOME, 'claude-capped'), 'utf8') === 'all';
  const capped = id => all || id.split('@')[0] === 'claude';
  return Object.assign(Object.create(store), {
    rank: ids => store.rank(ids.filter(id => !capped(id))),
    refusal: id => capped(id) ? (all ? id : 'Claude') + ' is out of usage.' : store.refusal(id),
  });
};

const router = require('../../lib/openrouter');
router.checkConnectorKey = async () => { cloudCall('router check'); return true; };
const makePlayer = router.makePlayer;
router.makePlayer = model => ({ ...makePlayer(model), play: async () => {
  cloudCall('router');
  return { text: 'Cloud answer', cost: 0.001 };
} });

// Compress the real adapter timer on the timeout fixture only. Keep the connector's chosen
// deadline observable so a short fixed stage limit cannot pass as the key's configured limit.
const local = require('../../lib/local-player');
const makeLocal = local.makePlayer;
local.makePlayer = (alias, options) => {
  const agent = makeLocal(alias, options);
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
