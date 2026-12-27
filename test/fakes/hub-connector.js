'use strict';

// Stand-in players and both chat surfaces for tests in test/repairs: the desktop tools and the phone or
// web tools through createMcpHandler. No program starts and nothing leaves this computer.
// Load it before anything else from lib.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-hub-connector-'));
Object.assign(process.env, { HOME: root, USERPROFILE: root, FAKE_STATE: root, SPAR_HUB_DIR: path.join(root, 'hub'),
  SPAR_TEST_DISABLE_API_KEYCHAIN: '1' });
for (const name of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'SPAR_PLAYER']) delete process.env[name];
process.on('exit', () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* the system clears it */ } });
require('./connector-notification');

// play: what a turn does. It gets the player's name and the turn's options.
const state = { play: async id => ({ text: 'Answer by ' + id }), signedOut: new Set() };
const players = require('../../lib/players');
players.listedPlayerIds = players.playerIds = () => ['claude', 'codex', 'gemini'];
players.validPlayer = id => ['claude', 'codex', 'gemini'].includes(id);
players.player = id => ({ id, name: id, bin: id === 'gemini' ? 'agy' : id, configDir: id === 'gemini' ? undefined : path.join(root, id),
  signedIn: async (_a, _b, _c, report) => { report?.('subscription'); return !state.signedOut.has(id); },
  play: options => state.play(id, options) });
require('../../lib/agents').connectorRefusal = () => null;
const run = require('../../lib/run');
run.pinCli = () => '/fake/cli';
run.cliVersion = () => 'fake 1.0';
run.managedClaudeSources = () => [];
require('../../lib/usage').createUsage = () => ({ hasWeeklyCap: () => false, rank: list => list, describe: () => 'unknown',
  overage: () => false, refusal: () => undefined });
const active = require('../../lib/active');
active.registerMatch = () => ({ update() {}, release() {} });
active.activeMatches = () => [];

const { openHub, addAccount, addProject, grant } = require('../../lib/hub/store');
const { addRunTools, runScope, initialize } = require('../../lib/hub/runs');
const { callTool } = require('../../lib/hub/mcp');
const { createMcpHandler } = require('../../lib/remote/bridge');

function open() {
  const db = openHub(process.env.SPAR_HUB_DIR);
  initialize(db);
  const project = addProject(db, 'Blue Lake Supply');
  db.prepare('INSERT INTO connector_run_settings VALUES (?)').run('always-player:off');
  require('../../lib/hub/run-guards').configure(db, ['loop', '100']);
  const local = addAccount(db, 'local', 'Maple desk');
  const remote = addAccount(db, 'remote', 'Maple phone');
  for (const account of [local, remote]) {
    grant(db, account, project);
    db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, project, runScope);
  }
  const tools = new Map();
  addRunTools(db, { id: local, label: 'Maple desk' }, tools, { stops: new Set(), local: true });
  const read = result => {
    const text = result.content[0].text;
    return result.isError ? { error: text, ...result.structuredContent } : JSON.parse(text);
  };
  const desktop = async (name, args = {}) => read(await callTool(tools, { name: 'spar_' + name, arguments: args }, 'masked'));

  const activation = { mode: 'PRIVATE', run: 'hub-connector', pid: process.pid, dir: process.env.SPAR_HUB_DIR, port: 1 };
  const client = { id: remote, name: 'Maple phone', approved: true, revoked: false, last_used: new Date().toISOString() };
  const audit = [];
  const store = { state: () => activation, config: () => ({ clients: [client] }), saveConfig() {}, lock: work => work(),
    audit: entry => { audit.push(entry); }, checkSynthetic() {} };
  db.exec('CREATE TABLE IF NOT EXISTS remote_checkpoint_grants (account_id TEXT, project_id TEXT, PRIMARY KEY (account_id, project_id))');
  const handler = createMcpHandler({ activation, db, identity: null, store, checkRuns() {}, checkPrivate() {}, stops: new Set() });
  let rpc = 0;
  const phone = (name, args = {}) => new Promise((resolve, reject) => {
    const raw = JSON.stringify({ jsonrpc: '2.0', id: ++rpc, method: 'tools/call', params: { name: 'spar_' + name, arguments: args } });
    const send = (status, body) => {
      try {
        assert.equal(status, 200, body);
        const parsed = JSON.parse(body);
        assert.equal(parsed.error, undefined, body);
        resolve(read(parsed.result));
      } catch (error) { reject(error); }
    };
    const outcome = handler.handle(client, raw, store.config(), send, (status, data) => send(status, JSON.stringify(data)),
      new AbortController().signal, performance.now(), undefined, () => ({ accept: 'json', protocol_version: '2025-11-25', response: 'json', progress_sent: 0 }));
    Promise.resolve(outcome?.afterLock?.()).catch(reject);
  });
  return { db, project, local, remote, desktop, phone, surfaces: [['desktop', desktop, local], ['phone and web', phone, remote]], store, audit, handler, client };
}

module.exports = { root, state, open };
