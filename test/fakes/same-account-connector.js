'use strict';

// Two models of one account in connector runs, on this computer and through the remote bridge, in their
// own process. No CLI starts. Prints one line per passed check for test/same-account.js.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-same-account-'));
Object.assign(process.env, { HOME: root, USERPROFILE: root, FAKE_STATE: root, SPAR_HUB_DIR: path.join(root, 'hub'),
  SPAR_ERROR_LOG: path.join(root, 'mcp-errors.log'), SPAR_TEST_DISABLE_API_KEYCHAIN: '1', SPAR_MANAGED_PATHS: '',
  PATH: path.join(__dirname, 'bin') + path.delimiter + process.env.PATH });
for (const name of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME']) delete process.env[name];
for (const name of ['.spar', '.spar/profiles', '.spar/profiles/claude-work']) {
  fs.mkdirSync(path.join(root, name), { mode: 0o700 });
}
require('./local-connector-stubs');
if (process.platform === 'win32') require('../../lib/players').privateWindowsStorage(path.join(root, '.spar', 'profiles', 'claude-work'));
const { AGENTS } = require('../../lib/agents');
const calls = [];
let held;
for (const name of ['claude', 'codex']) {
  AGENTS[name].play = async function ({ prompt, model, code }) {
    calls.push({ account: this.id, model, prompt: String(prompt), code });
    await held;
    return { text: `${/"answers":/.test(prompt) ? 'Final' : 'Answer'} from ${model ?? this.id}`, cost: 0 };
  };
}
// One Gemini account takes one turn at a time here: a second turn at the same moment fails.
let geminiBusy = false;
AGENTS.gemini.signedIn = async (...args) => { args[3]?.('subscription'); return true; };
AGENTS.gemini.play = async ({ model }) => {
  if (geminiBusy) throw new Error('Two Gemini turns at once.');
  geminiBusy = true;
  await delay(30);
  geminiBusy = false;
  return { text: `Answer from ${model}`, cost: 0 };
};
const checked = [];
// Reports the model an alias is pointed at, as the real check does.
require('../../lib/connector-recipes').checkModel = async (agent, model) => {
  checked.push([agent.id, model]);
  return process.env[`ANTHROPIC_DEFAULT_${model.toUpperCase()}_MODEL`];
};

let client;
require('../../lib/remote/oauth').createOAuth = () => ({ authenticate: () => client, challenge: 'Bearer', handle: () => {}, sync: () => {} });
const { createUsage } = require('../../lib/usage');
const { attachBridge } = require('../../lib/remote/bridge');
const { openHub, addAccount, addProject, grant } = require('../../lib/hub/store');
const { initialize, runScope } = require('../../lib/hub/runs');
const { createTools } = require('../../lib/hub/mcp-tools');
const { callTool } = require('../../lib/hub/mcp');
const { listMatches } = require('../../lib/hub/matches');

const opus = 'claude@work:claude-opus-5-6';
const fable = 'claude@work:claude-fable-5-2';

function bridge(db) {
  const server = new EventEmitter();
  const activation = { mode: 'RUNS', run: 'test-run', pid: process.pid, dir: root, port: 1 };
  const store = { state: () => ({ ...activation }), lock: work => work(), config: () => ({ clients: [client] }),
    saveConfig() {}, audit() {}, checkSynthetic() {} };
  // Space calls on the bridge clock to respect the 60 requests per minute limit.
  let time = Date.now();
  attachBridge(server, { clock: () => time, activation, db, identity: null, store, issuer: 'https://bridge.test', local: 'http://127.0.0.1:1',
    print() {}, checkRuns() {}, stops: new Set() });
  let next = 0;
  return (name, args) => new Promise(resolve => {
    time += 2000;
    const listing = name === 'tools/list';
    const body = { jsonrpc: '2.0', id: ++next, method: listing ? name : 'tools/call',
      params: listing ? {} : { name: 'spar_' + name, arguments: args } };
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    Object.assign(req, { url: '/mcp', method: 'POST', complete: true,
      headers: { host: 'bridge.test', 'content-type': 'application/json', authorization: 'Bearer test' } });
    const res = new EventEmitter();
    res.writeHead = () => {};
    res.destroy = () => {};
    res.end = text => {
      res.writableEnded = true;
      const { result } = JSON.parse(text);
      if (listing) resolve(result.tools);
      else resolve(result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text));
      res.emit('finish');
    };
    server.emit('request', req, res);
  });
}

async function checkSurface(surface, call, db, project) {
  const finish = async started => {
    assert.ok(started.run_id, JSON.stringify(started));
    let status = started;
    for (let tries = 0; tries < 300; tries++) {
      status = await call('get_run', { run_id: started.run_id });
      if (status.status !== 'running') break;
      await delay(20);
    }
    assert.equal(status.status, 'completed', JSON.stringify(status));
    return status;
  };
  const run = args => call('run', { project, wait_seconds: 0, progress: false, recall: false, ...args });

  // The plan names both seats, says they share one account and reads its usage once.
  createUsage().observe('claude@work', { type: 'rate_limit_event', rate_limit_info: { status: 'allowed',
    rateLimitType: 'five_hour', unifiedWindows: { five_hour: { utilization: 0.4, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } } });
  const plan = await call('plan_run', { project, task: 'Compare two ponds', players: [opus, fable], recall: false });
  assert.deepEqual(plan.disclosures?.map(item => [item.player, item.provider, item.model]),
    [[opus, 'anthropic', 'claude-opus-5-6'], [fable, 'anthropic', 'claude-fable-5-2']], JSON.stringify(plan));
  assert.deepEqual(plan.output_flow[0].receives_output_of.map(item => item.player), [fable]);
  assert.ok(plan.notices.includes('Two models of one account share its usage limits.'), JSON.stringify(plan.notices));
  assert.deepEqual(Object.keys(plan.usage), ['claude@work']);

  // Fast: both models open and the first closes. Each launch gets its own model on the one account.
  calls.length = checked.length = 0;
  let release;
  held = new Promise(resolve => { release = resolve; });
  const first = await call('run', { project, task: 'Compare two rivers', players: [opus, fable], recall: false, wait_seconds: 1 });
  assert.match(String(first.show_now), /Asking Claude \(claude-opus-5-6\) and Claude \(claude-fable-5-2\)/, JSON.stringify(first));
  assert.equal(db.prepare("SELECT count(*) AS n FROM connector_run_leases WHERE resource LIKE 'player:%'").get().n, 1);
  release();
  held = undefined;
  const fast = await finish(first);
  assert.deepEqual(fast.turns.map(turn => turn.player), [opus, fable, opus]);
  assert.deepEqual(checked, [['claude@work', 'claude-opus-5-6'], ['claude@work', 'claude-fable-5-2']]);
  assert.deepEqual(calls.map(item => item.account), Array(3).fill('claude@work'));
  // The two openings start together, in either order.
  assert.deepEqual(calls.slice(0, 2).map(item => item.model).sort(), ['claude-fable-5-2', 'claude-opus-5-6']);
  assert.equal(calls[2].model, 'claude-opus-5-6');
  assert.ok(calls.at(-1).prompt.includes(opus) && calls.at(-1).prompt.includes(fable));
  assert.equal(fast.result.player, opus);
  const result = await call('get_run_result', { run_id: first.run_id });
  assert.deepEqual(result.player_replies.map(item => item.player), [opus, fable]);
  const one = await call('get_run_result', { run_id: first.run_id, player: fable });
  assert.equal(one.player_replies[0].reply, 'Answer from claude-fable-5-2');
  assert.match(String((await call('get_run_result', { run_id: first.run_id, player: 'claude@work' })).error),
    /Name one of claude@work:claude-opus-5-6, claude@work:claude-fable-5-2/);
  assert.deepEqual((await call('get_run_events', { run_id: first.run_id })).items.map(item => item.player), [opus, fable, opus]);

  // History keeps both names, under the one hub account.
  assert.deepEqual(listMatches(db).find(match => match.id === first.run_id).players.map(item => [item.id, item.requested_model]),
    [[opus, 'claude-opus-5-6'], [fable, 'claude-fable-5-2']]);
  assert.deepEqual(db.prepare("SELECT label FROM provider_accounts WHERE label LIKE 'claude@work%'").all().map(row => row.label), ['claude@work']);
  console.log(`${surface}: two models of one account debate with their own names in replies and history`);

  // A relay with a third player and a closer named by model.
  const [astra, sol] = ['codex:gpt-6.3-astra', 'codex:gpt-6.2-sol'];
  calls.length = 0;
  const relay = await finish(await run({ task: 'Compare three lakes', mode: 'relay', players: [astra, sol, 'claude'], closer: sol }));
  assert.deepEqual(relay.turns.map(turn => turn.player), [astra, 'claude', sol]);
  assert.deepEqual(calls.map(item => item.model), ['gpt-6.3-astra', undefined, 'gpt-6.2-sol']);
  assert.match(calls.at(-1).prompt, /You are codex:gpt-6\.2-sol\./);
  assert.match(calls.at(-1).prompt, /Codex: gpt-6\.3-astra/);
  const vague = await run({ task: 'Compare odd lakes', mode: 'relay', players: [astra, sol], closer: 'codex' });
  assert.match(String(vague.error), /Name one of codex:gpt-6\.3-astra, codex:gpt-6\.2-sol/);
  console.log(`${surface}: two models of one account relay with a third player and a named closer`);

  // An always-player on the same account is already seated, so it neither joins nor stops the plan.
  db.prepare('INSERT INTO connector_run_settings VALUES (?)').run('always-player:claude@work');
  const always = await call('plan_run', { project, task: 'Compare two hills', players: [opus, fable], recall: false });
  db.exec("DELETE FROM connector_run_settings WHERE key GLOB 'always-player:*'");
  assert.deepEqual(always.disclosures?.map(item => item.player), [opus, fable], JSON.stringify(always));

  for (const players of [
    [opus, 'claude@work:CLAUDE-OPUS-5-6'],
    [opus, 'claude@work'],
    ['claude@work', fable],
    [opus, 'claude@work:opus'],
    [opus, opus + '-20261101'],
    [opus, opus + '-latest'],
    [opus, opus + '@20261101'],
    [opus, 'claude@work:claude-opus-5-6[1m]'],
    [opus, 'codex', fable, 'claude@work'],
  ]) {
    calls.length = 0;
    const refused = await run({ task: 'Compare one hill', players });
    assert.match(String(refused.error), /another account or provider/, JSON.stringify(players));
    assert.equal(calls.length, 0);
  }
  for (const id of ['local:pond', 'anthropic:claude-haiku-5-5']) {
    const refused = await run({ task: 'Compare one pond', players: [id, id] });
    assert.match(String(refused.error), /distinct players/, id);
  }
  process.env.CLAUDE_CONFIG_DIR = path.join(root, '.spar', 'profiles', 'claude-work');
  try {
    const refused = await call('plan_run', { project, task: 'Compare one pond', players: ['claude:claude-opus-5-6', opus], recall: false });
    assert.match(String(refused.error), /two different models/);
  } finally { delete process.env.CLAUDE_CONFIG_DIR; }
  console.log(`${surface}: the same model twice, or a model spar cannot tell apart, stays refused`);

  // Settings point both aliases at one model: the run ends before any player gets the task.
  Object.assign(process.env, { ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5-6', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-opus-5-6' });
  try {
    calls.length = 0;
    let twin = await run({ task: 'Compare two alias ponds', players: ['claude:opus', 'claude:haiku'] });
    const id = twin.run_id;
    assert.ok(id, JSON.stringify(twin));
    for (let tries = 0; tries < 300 && (twin = await call('get_run', { run_id: id })).status === 'running'; tries++) await delay(20);
    assert.deepEqual([twin.status, twin.error_code], ['error', 'same_account'], JSON.stringify(twin));
    assert.equal(calls.length, 0);
  } finally { for (const name of ['OPUS', 'HAIKU']) delete process.env[`ANTHROPIC_DEFAULT_${name}_MODEL`]; }
  console.log(`${surface}: two aliases for one model are refused before the task is sent`);

  // Two Gemini models open one after the other, and both spellings find a reply.
  const gemini = { players: ['gemini:pro', 'gemini:flash'], web: true };
  const preview = await call('plan_run', { project, task: 'Compare two bays', recall: false, ...gemini });
  assert.deepEqual([preview.rounds?.[0].at_once, preview.rounds?.[0].one_after_another], [false, ['agy:pro', 'agy:flash']], JSON.stringify(preview));
  const bays = await finish(await run({ task: 'Compare two bays', ...gemini }));
  for (const player of ['gemini:pro', 'agy:pro', 'gemini:flash', 'agy:flash']) {
    const reply = await call('get_run_result', { run_id: bays.run_id, player });
    assert.equal(reply.player_replies?.[0].reply, 'Answer from ' + player.split(':')[1], JSON.stringify(reply));
  }
  assert.match(String((await call('get_run_result', { run_id: bays.run_id, player: 'gemini:gemini-2.5-flash-lite' })).error), /Unknown player/);
  const mixed = await finish(await run({ task: 'Compare two coves', players: ['claude:claude-opus-5-6', 'codex'] }));
  assert.equal((await call('get_run_result', { run_id: mixed.run_id, player: 'claude:claude-opus-5-6' })).player_replies?.length, 1);
  console.log(`${surface}: two Gemini models take turns, and every accepted spelling finds its reply`);

  // No tool takes a code option, and every run is stored and played as a chat.
  const listed = await call('tools/list');
  for (const name of ['run', 'plan_run', 'start_run', 'consult']) assert.ok(listed.some(tool => tool.name === 'spar_' + name), name);
  for (const { name, inputSchema } of listed) {
    assert.equal(inputSchema.additionalProperties, false, name);
    for (const option of ['code', 'write_scope']) assert.ok(!Object.hasOwn(inputSchema.properties, option), name + ' ' + option);
    assert.ok(!inputSchema.properties.mode?.enum?.includes('code'), name);
  }
  for (const option of ['code', 'write_scope']) {
    for (const [name, args] of [['run', { task: 'Write', players: [opus, fable] }], ['plan_run', { task: 'Write', players: [opus, fable] }],
      ['start_run', { plan_id: plan.plan_id }], ['consult', { player: opus, question: 'Write' }]]) {
      assert.match(String((await call(name, { ...args, [option]: true })).error), /Unknown tool argument/, name);
    }
  }
  assert.ok(calls.every(item => !item.code));
  assert.equal(db.prepare("SELECT count(*) AS n FROM matches WHERE mode <> 'chat'").get().n, 0);
  // Each seat's segment holds only its own replies.
  const segments = db.prepare(`SELECT s.native_id AS seat, m.content FROM conversation_segments s JOIN messages m ON m.segment_id = s.id
    WHERE s.conversation_id = ? AND m.role = 'assistant'`).all(first.run_id);
  assert.equal(segments.length, 3);
  for (const { seat, content } of segments) {
    assert.ok(content.endsWith(seat.endsWith(':left') ? 'claude-opus-5-6' : 'claude-fable-5-2'), seat + content);
  }
  console.log(`${surface}: no tool can start a code match with two seats of one account`);
}

(async () => {
  const db = openHub(process.env.SPAR_HUB_DIR);
  try {
    initialize(db);
    require('../../lib/hub/run-guards').configure(db, ['loop', '100']);
    const project = addProject(db, 'Pond project');
    const caller = addAccount(db, 'local', 'Desk');
    const phone = addAccount(db, 'remote', 'Phone');
    for (const id of [caller, phone]) {
      db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(id, project, runScope);
      grant(db, id, project);
    }
    const tools = createTools(db, { id: caller, provider: 'local' }, { local: true, connector: { stops: new Set() } });
    client = { id: phone, approved: true, revoked: false, images: false, last_used: new Date().toISOString() };
    const surfaces = [['connector on this computer', async (name, args) => {
      if (name === 'tools/list') return Array.from(tools, ([tool, { inputSchema }]) => ({ name: tool, inputSchema }));
      const { content: [{ text }], isError } = await callTool(tools, { name: 'spar_' + name, arguments: args }, 'masked');
      return isError ? { error: text } : JSON.parse(text);
    }], ['remote connector', bridge(db)]];
    for (const [name, call] of surfaces) {
      try { await checkSurface(name, call, db, project); }
      catch (error) { console.error(name + ': ' + error.stack); process.exitCode = 1; }
    }
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
})().then(() => process.exit(), error => {
  console.error(error);
  process.exit(1);
});
