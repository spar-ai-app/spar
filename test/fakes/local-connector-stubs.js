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

const router = require('../../lib/openrouter');
router.checkConnectorKey = async () => true;
const makePlayer = router.makePlayer;
router.makePlayer = model => ({ ...makePlayer(model), play: async () => ({ text: 'Cloud answer', cost: 0.001 }) });
