'use strict';

// Local players named in chat apps. The same checks run on every surface: Claude Desktop over spar mcp
// (with and without --machine) and the remote bridge in RUNS and PRIVATE mode, which serves claude.ai,
// ChatGPT, Gemini and the Claude Desktop custom connector. Runs in its own process and home folder with
// fake local servers (test/fakes/local-openai-server.js), so nothing leaves this machine. Names are made up.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter, once } = require('node:events');
const { Readable } = require('node:stream');
const { spawn, execFileSync } = require('node:child_process');
const { createInterface } = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-local-connector-'));
const hubDir = path.join(root, 'hub');
const errorLog = path.join(root, 'logs', 'mcp-errors.log');
Object.assign(process.env, { HOME: root, USERPROFILE: root, SPAR_HUB_DIR: hubDir, SPAR_ERROR_LOG: errorLog,
  SPAR_TEST_DISABLE_API_KEYCHAIN: '1', SPAR_CONNECTOR_OPENROUTER_API_KEY: 'fixture-router-key-value', NO_COLOR: '1' });
delete process.env.SPAR_MACHINE;
const keyStore = require('../../lib/api-key-store');
if (process.platform !== 'win32') keyStore.newRef = () => 'file';
require('./windows-dpapi');
const stubs = require.resolve('./local-connector-stubs');
require('./local-cli');
const clock = require('./local-connector-stubs');

let client;
require('../../lib/remote/oauth').createOAuth = () => ({ authenticate: () => client, challenge: 'Bearer', handle() {}, sync() {} });
const { attachBridge } = require('../../lib/remote/bridge');
const { openHub, addAccount } = require('../../lib/hub/store');
const { initialize, runScope, chatsProject } = require('../../lib/hub/runs');
const { matchDetails } = require('../../lib/hub/matches');
const keys = require('../../lib/api-keys');
const local = require('../../lib/local-player');
const fixture = require('./local-openai-server');

const secrets = ['fixture-blue-lake-only', 'fixture-pond-secret-key', 'fixture-lake-secret-key', 'fixture-gate-wrong-key'];
const [secret] = secrets;
const options = { secret, prefill: 20, delay: 5 };
const servers = [];
const transcript = [];
const audit = [];
const notes = new Map();
const note = (message, surface) => notes.set(message, [...(notes.get(message) ?? []), surface.name]);

async function listen(fake) {
  servers.push(fake.server);
  fake.server.listen(0, '127.0.0.1');
  await once(fake.server, 'listening');
  return 'http://127.0.0.1:' + fake.server.address().port;
}

// A remote connection, answered by lib/remote/bridge.js with a stand-in store and sign-in.
function bridge(db, mode) {
  const server = new EventEmitter();
  const active = { mode, run: 'test-run', pid: process.pid, dir: root, port: 1 };
  const store = { state: () => ({ ...active }), lock: work => work(), config: () => ({ clients: [client] }),
    saveConfig() {}, audit: entry => audit.push(entry), checkSynthetic() {} };
  // Space calls on the bridge clock to respect the 60 requests per minute limit.
  let now = Date.now();
  attachBridge(server, { clock: () => now, activation: active, db, identity: null, store, issuer: 'https://bridge.test', local: 'http://127.0.0.1:1',
    print() {}, checkRuns() {}, checkPrivate() {}, stops: new Set() });
  return body => new Promise(resolve => {
    now += 2_000;
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    Object.assign(req, { url: '/mcp', method: 'POST', complete: true, headers: { host: 'bridge.test',
      'content-type': 'application/json', authorization: 'Bearer test' } });
    const res = new EventEmitter();
    let status;
    res.writeHead = code => { status = code; res.headersSent = true; };
    res.write = () => true;
    res.end = (text = '') => {
      res.writableEnded = true;
      resolve({ status, body: text });
      res.emit('finish');
    };
    res.destroy = () => { res.destroyed = true; resolve({ status: 'destroyed' }); };
    server.emit('request', req, res);
  });
}

let next = 0;
function remote(db, mode, account) {
  const call = bridge(db, mode);
  const mine = { id: account, approved: true, revoked: false, images: false, last_used: new Date().toISOString() };
  const send = async (method, params) => {
    client = mine;
    const reply = await call({ jsonrpc: '2.0', id: ++next, method, params });
    assert.equal(reply.status, 200, JSON.stringify(reply));
    return JSON.parse(reply.body).result;
  };
  return {
    name: 'remote ' + mode, remote: true, account, clock,
    async call(tool, args) {
      const result = await send('tools/call', { name: 'spar_' + tool, arguments: args });
      return result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text);
    },
    async tools() { return (await send('tools/list', {})).tools; },
    async close() {},
  };
}

// Claude Desktop: the real spar mcp over stdio, in a child process.
async function stdio(machine, account) {
  const prefix = machine ? machine.toLowerCase().replace(/[^a-z0-9]+/g, '_') + '_' : '';
  const args = [...process.execArgv.filter(arg => arg === '--experimental-sqlite'), '-r', path.join(__dirname, 'local-cli.js'),
    '-r', stubs, path.join(__dirname, '..', '..', 'bin', 'spar.js'), 'mcp', '--as', 'Desktop', ...(machine ? ['--machine', machine] : [])];
  const child = spawn(process.execPath, args, { env: { ...process.env, SPAR_MACHINE: undefined }, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const pending = new Map();
  createInterface({ input: child.stdout }).on('line', line => {
    const message = JSON.parse(line);
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  });
  let id = 0;
  const send = (method, params) => new Promise(resolve => {
    pending.set(++id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const reply = await send('initialize', { protocolVersion: '2025-11-25' });
  assert.ok(reply.result, JSON.stringify(reply));
  return {
    name: machine ? 'Claude Desktop with --machine' : 'Claude Desktop', remote: false, account,
    async clock(action) {
      const reply = once(child, 'message');
      child.send(action);
      assert.equal((await reply)[0], action);
    },
    async call(tool, args) {
      const message = await send('tools/call', { name: prefix + 'spar_' + tool, arguments: args });
      assert.ok(message.result, JSON.stringify(message));
      const { result } = message;
      return result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text);
    },
    async tools() { return (await send('tools/list', {})).result.tools; },
    async close() {
      child.stdin.end();
      await once(child, 'close');
      // What spar mcp wrote to its own error output is a log line too.
      transcript.push(stderr);
    },
  };
}

const until = async (ready, message = 'timed out') => {
  for (let i = 0; i < 1500 && !ready(); i++) await delay(10);
  assert.ok(ready(), message);
};

async function main() {
  const qwen = fixture(options);
  const url = await listen(qwen);
  keys.add('local', 'qwen', secret, await local.settings('qwen', { url, name: 'Qwen', maxMinutes: 22 }, secret));
  // The same server under a second alias, for a run that names two local players.
  keys.add('local', 'reef', secret, { url, model: 'reef-model', displayName: 'Reef', contextTokens: 8192, auto: false });
  // A server that is off: its port is closed.
  const off = fixture();
  const offUrl = await listen(off);
  off.server.close();
  keys.add('local', 'pond', secrets[1], { url: offUrl, model: 'pond', displayName: 'Pond', contextTokens: 8192, auto: false });
  // A tailnet name that cannot be reached.
  keys.add('local', 'lake', secrets[2], { url: 'https://pc.lake.ts.net:8443', model: 'lake', displayName: 'Lake', contextTokens: 8192, auto: false });
  // A server that refuses this key (it wants a different one). The check is shared per server, so it has its own.
  const gated = fixture({ secret: 'fixture-gate-server-key' });
  const gateUrl = await listen(gated);
  keys.add('local', 'gate', secrets[3], { url: gateUrl, model: 'gate', displayName: 'Gate', contextTokens: 8192, auto: false });
  // Nothing a remote caller sees may show where a local player runs.
  const hostBits = ['127.0.0.1', ':' + new URL(url).port, ':' + new URL(offUrl).port, ':' + new URL(gateUrl).port, 'pc.lake.ts.net', 'ts.net', ':8443'];

  const db = openHub(hubDir);
  initialize(db);
  // This matrix repeats the same prompt across player combinations.
  require('../../lib/hub/run-guards').configure(db, ['loop', '100']);
  // Both stdio surfaces share one account, and together they start more runs than the burst guard allows.
  require('../../lib/hub/run-guards').configure(db, ['burst', '200']);
  db.exec("INSERT INTO sync_config(singleton,enabled,device,folder,group_id) VALUES(1,1,'device','folder','group1')");
  // A private bridge reads this table on every request.
  db.exec(`CREATE TABLE IF NOT EXISTS remote_checkpoint_grants (
    account_id TEXT NOT NULL, project_id TEXT NOT NULL, PRIMARY KEY(account_id, project_id))`);
  const desktop = addAccount(db, 'local', 'Desktop');
  const phone = addAccount(db, 'remote', 'Phone');
  const tablet = addAccount(db, 'remote', 'Tablet');
  const chats = chatsProject(db);
  db.prepare(`INSERT INTO memory_entries(id,scope,project_id,kind,status,content,created_at,updated_at)
    VALUES('lake','project',?,'fact','verified',?,'2026','2026')`).run(chats, 'Choose a blue boat ' + secret);
  for (const account of [phone, tablet]) db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, chats, runScope);
  db.prepare('INSERT INTO connector_api_players VALUES (?, ?, ?)').run('openrouter:test/model', 'test-provider', 2);
  const count = table => db.prepare(`SELECT count(*) n FROM ${table}`).get().n;
  const row = runId => matchDetails(db, db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(runId), -1, 0, false);
  const stored = planId => JSON.parse(db.prepare('SELECT plan FROM connector_runs WHERE id = ?').get(planId).plan);
  const setting = (key, on) => on ? db.prepare('INSERT INTO connector_run_settings VALUES (?)').run(key)
    : db.prepare('DELETE FROM connector_run_settings WHERE key = ?').run(key);
  const speakers = record => record.turns.map(turn => record.players.find(entry => entry.side === turn.side).id);
  const cloud = 'openrouter:test/model';
  const sync = require('../../lib/hub/sync-data');

  // A turn queued behind another on the same server shows "Waiting for Qwen" in status and progress, and
  // the local follow budget applies to it.
  async function queue(surface, call) {
    const blocker = new AbortController();
    options.hang = true;
    const seen = qwen.state.chats.length;
    const held = assert.rejects(local.makePlayer('qwen').play({ prompt: 'Hold', signal: blocker.signal }), { name: 'AbortError' });
    let runId, marker;
    try {
      // A new chat, not an earlier "Hold" that is still the last one on the server.
      await until(() => qwen.state.chats.length > seen && qwen.state.chats.at(-1).messages.at(-1).content === 'Hold');
      delete options.hang;
      const started = await call('run', { task: 'Queued note', players: ['qwen'], recall: false });
      runId = started.run_id;
      marker = started.since;
      assert.equal(started.status, 'running', JSON.stringify(started));
      assert.equal(started.show_now, 'Waiting for Qwen (another turn is using the local model).');
      assert.equal((await call('get_run', { run_id: runId })).turns[0].waiting_for, 'Qwen');
      // Nine polls and 250 seconds in: a cloud run would be paused here, a local one goes on.
      const since = Buffer.from(JSON.stringify([runId, 'x', [], 9, Date.now() - 250_000])).toString('base64url');
      const followed = await call('get_run', { run_id: runId, since });
      assert.doesNotMatch(followed.show_now ?? '', /Still running/);
      assert.match(followed.show_now, /Waiting for Qwen/);
      const expired = Buffer.from(JSON.stringify([runId, 'x', [], 11, Date.now() - 361_000])).toString('base64url');
      const paused = await call('get_run', { run_id: runId, since: expired });
      assert.equal(paused.status, 'running');
      assert.equal(paused.show_now, 'Still running. Say check to continue.');
    } finally {
      delete options.hang;
      options.reasoning = ['private thought'];
      options.thinkDelay = 1200;
      blocker.abort();
    }
    await held;
    let live = await call('get_run', { run_id: runId, since: marker });
    if (live.status === 'running' && !live.show_now?.includes('tokens')) live = await call('get_run', { run_id: runId, since: live.since });
    assert.match(live.show_now, /Qwen is thinking .*about 5 tokens/);
    assert(!JSON.stringify([live, row(runId)]).includes('private thought'));
    delete options.reasoning;
    delete options.thinkDelay;
    const finished = await call('get_run', { run_id: runId, wait_seconds: 40, progress: false });
    assert.equal(finished.status, 'completed', JSON.stringify(finished));
    assert.equal(finished.result.reply, 'Blue Lake Supply');
    assert.equal(qwen.state.maxConcurrency, 1);
    note('a queued local turn shows Waiting for Qwen, keeps the local follow budget and runs when the slot opens', surface);
  }

  // Roster rules: spar picks a local player on its own only when its key has auto-pick on and every hard
  // filter passes, and says why in a plain "skipped:" notice when it does not. The same cases run on every
  // surface. A file named claude-capped in the home folder makes Claude look out of usage.
  async function roster(surface, call) {
    const wait = { progress: false, wait_seconds: 40 };
    const cap = path.join(root, 'claude-capped');
    const aliases = ['qwen', 'reef', 'pond', 'lake', 'gate'];
    const only = alias => { for (const name of aliases) keys.edit('auto', 'local', name, name === alias ? 'on' : 'off'); };
    const clean = () => db.prepare('DELETE FROM connector_runs WHERE started IS NULL AND account_id = ?').run(surface.account);
    const plan = async args => {
      clean();
      const reply = await call('plan_run', { recall: false, ...args });
      assert.equal(reply.error, undefined, JSON.stringify(reply));
      return reply;
    };
    const team = reply => stored(reply.plan_id).players;
    const finish = args => call('run', { recall: false, ...wait, ...args });
    const away = 'Picked player local:qwen was skipped because your PC is off or asleep (unreachable). Continuing with the other players.';
    const plain = 'Qwen is unreachable (your PC may be off, asleep, or llama-server is not running). Start it on your PC or pick another player.';
    const pick = 'Picked Qwen (local, $0): a subscription player is capped, unavailable or signed out.';
    const task = 'Compare two designs';
    const alsoSent = 'This private request will also be sent to Claude (cloud). Name only qwen to keep it on your PC.';
    // A private request that Qwen could not take goes to the cloud players only, and the notice says why.
    const notQwen = reason => `Qwen is not available (${reason}), so this private request will be sent to Claude and Codex (cloud). ` +
      'Name only qwen to keep it on your PC.';
    try {
      // A healthy subscription pair is never replaced, and Qwen is not added to it.
      only(null);
      const disabled = await plan({ task: task + ' privately' });
      assert.ok(disabled.notices.includes(notQwen('auto-pick is off')), JSON.stringify(disabled.notices));
      only('qwen');
      options.timings = { prompt_n: 300, prompt_per_second: 1, predicted_per_second: 8 };
      try { await local.makePlayer('qwen').play({ prompt: 'Measure speed' }); }
      finally { delete options.timings; }
      const review = 'Review privately. ' + 'blue lake '.repeat(500);
      const before = qwen.state.posts;
      const slow = await plan({ task: review });
      assert.ok(!team(slow).includes('local:qwen'));
      assert.ok(slow.notices.some(line => /^skipped: Qwen, prompt likely too slow \(about \d+ min\)$/.test(line)));
      assert.equal(qwen.state.posts, before);
      const namedSlow = await plan({ task: review, players: ['qwen'] });
      assert.ok(namedSlow.notices.some(line => line.includes('longer than its 22 min limit')));
      clean();
      const slowRun = await finish({ task: review, players: ['qwen'] });
      assert.equal(slowRun.status, 'completed', JSON.stringify(slowRun));
      assert.ok(slowRun.warnings.some(line => line.includes('spar keys set local@qwen --max-minutes')));
      assert.equal(qwen.state.posts, before + 1);
      note('a slow prompt warns a named player before sending and skips an automatic pick', surface);
      options.hang = true;
      try {
        for (const mode of ['fast', 'relay']) {
          const timed = await finish({ task: 'Time the lake review', players: ['qwen', cloud], mode,
            ...(mode === 'relay' && { turns: 2 }) });
          assert.ok(timed.warnings.some(line => /Qwen took too long to reply .*total limit reached; prompt about .* tokens written/.test(line)),
            JSON.stringify(timed));
          assert.equal(row(timed.run_id).turns[0].attempts[0].error_code, 'deadline');
          await until(() => !qwen.state.inFlight);
        }
      } finally { delete options.hang; }
      note('fast and relay use the local key deadline and show timeout sizes', surface);
      options.reasoning = ['private thought'];
      // No answer follows the thought, so a limit timer that fires late still ends the attempt.
      options.hangAfterThought = true;
      try {
        for (const mode of ['fast', 'relay']) {
          const timed = await finish({ task: 'Time the thinking', players: ['qwen', cloud], mode,
            ...(mode === 'relay' && { turns: 2 }) });
          const saved = row(timed.run_id);
          assert.equal(saved.turns[0].attempts[0].error_code, 'local_think_timeout');
          assert.ok(timed.warnings.some(line => line.includes('Qwen thought for 9 min (about 5 tokens)')));
          assert(!JSON.stringify([saved, timed]).includes('private thought'));
          await until(() => !qwen.state.inFlight);
        }
      } finally {
        delete options.reasoning;
        delete options.hangAfterThought;
      }
      note('fast and relay stop thinking without saving reasoning', surface);
      options.length = true;
      try {
        const limited = await finish({ task: 'Limit the answer', players: ['qwen'] });
        assert.ok(limited.warnings.some(line => /model limit.*tokens.*--max-minutes/.test(line)), JSON.stringify(limited));
      } finally { delete options.length; }
      const ordinary = await plan({ task });
      assert.deepEqual(team(ordinary), ['claude', 'codex'], surface.name + JSON.stringify(ordinary.notices));
      assert.ok(ordinary.notices.includes('skipped: Qwen, subscription players are available'), JSON.stringify(ordinary.notices));
      for (const label of ['Reef', 'Pond', 'Lake', 'Gate']) assert.ok(ordinary.notices.includes(`skipped: ${label}, auto-pick is off`));
      // A private request puts Qwen first, with one cloud player so two providers play.
      const priv = await plan({ task: task + ' privately' });
      assert.deepEqual(team(priv), ['local:qwen', 'claude']);
      assert.equal(priv.rounds[1].closer, 'claude');
      assert.deepEqual(stored(priv.plan_id).auto_locals, ['local:qwen']);
      assert.equal(stored(priv.plan_id).auto_player, undefined);
      const [first] = priv.disclosures;
      assert.deepEqual([first.player, first.provider, first.via, first.billing, first.cost_usd, first.runs_on, first.web, first.model_class, first.context_tokens],
        ['local:qwen', 'local', 'local_openai', 'local', 0, 'this machine (local)', false, 'local_chat', 262144]);
      assert.deepEqual([first.inputs, first.session], [{ text: true, images: false }, { kind: 'stateless_http', max_slots: 1 }]);
      assert.deepEqual(priv.web_access[0], { player: 'local:qwen', web: 'none' });
      // The plan and the run both say the cloud player will also see the private request, by display name.
      assert.ok(priv.notices.includes(alsoSent), JSON.stringify(priv.notices));
      assert.ok(!hostBits.some(bit => JSON.stringify(priv.notices).includes(bit)), JSON.stringify(priv.notices));
      const privRun = await call('start_run', { plan_id: priv.plan_id, ...wait });
      assert.equal(privRun.status, 'completed', JSON.stringify(privRun));
      assert.deepEqual(speakers(row(privRun.run_id)), ['local:qwen', 'claude', 'claude']);
      assert.ok(row(privRun.run_id).notices.includes(alsoSent), JSON.stringify(row(privRun.run_id).notices));
      // Local or private reasoning is a private request too.
      for (const phrase of ['with local reasoning', 'with private reasoning']) {
        const reasoned = await plan({ task: `${task} ${phrase}` });
        assert.deepEqual(team(reasoned), ['local:qwen', 'claude'], phrase);
        assert.ok(reasoned.notices.includes(alsoSent), JSON.stringify(reasoned.notices));
      }
      const mixed = await plan({ task: task + ' privately', players: ['qwen', 'claude'] });
      assert.ok(mixed.notices.includes(alsoSent), JSON.stringify(mixed.notices));
      const namedCloud = await plan({ task: task + ' offline', players: ['codex'] });
      assert.ok(namedCloud.notices.some(line => line.includes('sent to Codex (cloud)')), JSON.stringify(namedCloud.notices));
      // An ordinary task that is not private says nothing of the kind.
      assert.ok(!ordinary.notices.some(text => /private request/.test(text)), JSON.stringify(ordinary.notices));
      // An offline request while a subscription player is capped does the same.
      fs.writeFileSync(cap, '');
      assert.deepEqual(team(await plan({ task, web: false })), ['local:qwen', 'codex']);
      const freeGap = await plan({ task: task + ' without paying', web: false });
      assert.deepEqual(team(freeGap), ['codex', 'local:qwen']);
      assert.ok(freeGap.notices.includes('Picked Qwen (local, $0): the request asks for a free player.'));
      // On an ordinary online task, a capped subscription player lets Qwen stand in beside the other one.
      const capped = await plan({ task });
      assert.deepEqual(team(capped), ['codex', 'local:qwen']);
      assert.ok(capped.notices.includes(pick), JSON.stringify(capped.notices));
      const ran = await call('start_run', { plan_id: capped.plan_id, ...wait });
      assert.equal(ran.status, 'completed', JSON.stringify(ran));
      assert.equal(ran.result.player, 'codex');
      const record = row(ran.run_id);
      assert.deepEqual(speakers(record), ['codex', 'local:qwen', 'codex']);
      assert.equal(record.local_only, false);
      assert.equal(ran.local_only, false);
      assert.equal(capped.local_only, false);
      assert(db.prepare("SELECT 1 FROM sync_outbox WHERE entity = 'matches' AND id = ?").get(ran.run_id));
      assert(sync.snapshotPage(db, { phase: 0 }, 100000).entries.some(item => item.entity === 'matches' && item.id === ran.run_id));
      // Claude is capped and Gemini signed out. Even with two eligible local keys, Codex must play.
      keys.edit('auto', 'local', 'reef', 'on');
      const requests = [task, task + ' privately', task + ' offline', task + ' without paying'];
      for (const request of requests) {
        const preview = await plan({ task: request });
        const run = await finish({ task: request });
        assert.equal(run.status, 'completed', JSON.stringify(run));
        const match = row(run.run_id);
        for (const result of [preview, run, stored(preview.plan_id), stored(run.run_id), match]) {
          assert.equal(result.local_only, false, surface.name + ' ' + request);
        }
        for (const ids of [team(preview), stored(run.run_id).players, match.players.map(player => player.id)]) {
          assert.deepEqual([...ids].sort(), ['codex', 'local:qwen']);
        }
        // Keep the matrix outside the burst window.
        db.prepare("UPDATE connector_runs SET started = '2000-01-01' WHERE id = ?").run(run.run_id);
        const unnamed = await call('consult', { question: request });
        assert.match(unnamed.error, /Missing required argument "player"/);
      }
      clean();
      fs.writeFileSync(cap, 'all');
      const beforeRefusal = [count('connector_runs'), count('matches'), qwen.state.posts];
      for (const request of requests) {
        for (const tool of ['plan_run', 'run']) {
          const refused = await call(tool, { task: request, recall: false });
          assert.match(refused.error, /Two available players from different providers are required/, JSON.stringify(refused));
        }
        assert.match((await call('consult', { question: request })).error, /Missing required argument "player"/);
      }
      assert.deepEqual([count('connector_runs'), count('matches'), qwen.state.posts], beforeRefusal);
      only('qwen');
      fs.writeFileSync(cap, '');
      note('unnamed plans and runs require a cloud peer, and consult requires a name', surface);
      const searched = await plan({ task, web: true });
      assert.deepEqual(team(searched), ['codex', 'local:qwen']);
      assert.deepEqual(searched.web_access, [{ player: 'codex', web: 'search only, no URL fetching' }, { player: 'local:qwen', web: 'none' }]);
      const gapRelay = await plan({ task, mode: 'relay', turns: 2 });
      assert.deepEqual(team(gapRelay), ['codex', 'local:qwen']);
      assert.deepEqual(gapRelay.turn_order, ['local:qwen', 'codex']);
      assert.ok(gapRelay.notices.includes('Qwen only drafts and never reviews; review turns go to ChatGPT.'), JSON.stringify(gapRelay.notices));
      note('spar picks a local player when auto-pick is on: private requests first, a capped provider filled in, never two healthy ones replaced', surface);

      // The PC goes away after the plan. An auto-picked Qwen is skipped and the other player finishes.
      const lost = await plan({ task });
      options.drop = true;
      let dropped;
      try { dropped = await call('start_run', { plan_id: lost.plan_id, ...wait }); } finally { delete options.drop; }
      assert.equal(dropped.status, 'completed', JSON.stringify(dropped));
      assert.equal(dropped.result.player, 'codex');
      const droppedRecord = row(dropped.run_id);
      assert.ok(droppedRecord.notices.includes(away), JSON.stringify(droppedRecord.notices));
      assert.equal(droppedRecord.turns[1].attempts[0].error_code, 'local_unreachable');
      // The same in a relay: its failed turn stays in the record with its error code, it never answered,
      // and the run ends well.
      const relayLost = await plan({ task, mode: 'relay', turns: 2 });
      options.drop = true;
      let relayed;
      try { relayed = await call('start_run', { plan_id: relayLost.plan_id, ...wait }); } finally { delete options.drop; }
      assert.equal(relayed.status, 'completed', JSON.stringify(relayed));
      const relayedRecord = row(relayed.run_id);
      assert.ok(relayedRecord.notices.includes(away), JSON.stringify(relayedRecord.notices));
      assert.deepEqual(speakers(relayedRecord), ['local:qwen', 'codex']);
      assert.equal(relayedRecord.turns[0].attempts.at(-1).error_code, 'local_unreachable');
      assert.equal(relayedRecord.turns[0].attempts.at(-1).reply, undefined);
      assert.deepEqual(relayedRecord.outcome.completed_turns, 1);

      // A named Qwen that drops mid-turn is never skipped quietly.
      options.drop = true;
      try {
        const debate = await finish({ task, players: ['qwen', cloud] });
        assert.equal(debate.status, 'completed', JSON.stringify(debate));
        const debated = row(debate.run_id);
        assert.equal(debated.turns[0].attempts[0].error_code, 'local_unreachable');
        assert.ok(debated.warnings.includes('Qwen became unreachable (your PC may be off or asleep).'), JSON.stringify(debated.warnings));
        assert.ok(!debated.notices?.some(text => text.startsWith('Picked player')));
        const none = row((await finish({ task, players: ['qwen', 'reef'] })).run_id);
        assert.deepEqual([none.outcome.ended_reason, none.outcome.error_code], ['error', 'no_answers']);
        const relay = row((await finish({ task, players: [cloud, 'qwen'], mode: 'relay', turns: 2 })).run_id);
        assert.deepEqual([relay.outcome.ended_reason, relay.outcome.error_code, relay.outcome.completed_turns], ['error', 'local_unreachable', 0]);
        assert.ok(relay.warnings.includes(plain), JSON.stringify(relay.warnings));
        const alone = row((await call('consult', { player: 'qwen', question: 'A quick question', recall: false, ...wait })).run_id);
        assert.deepEqual([alone.outcome.ended_reason, alone.outcome.error_code], ['error', 'local_unreachable']);
        assert.ok(alone.warnings.includes(plain), JSON.stringify(alone.warnings));
      } finally { delete options.drop; }
      note('an auto-picked local player that drops mid-run is skipped and the others finish, a named one records local_unreachable', surface);

      // Hard filters, one local player at a time, with healthy subscription players.
      fs.rmSync(cap);
      for (const [alias, label, reason] of [['pond', 'Pond', 'PC is off or asleep (unreachable)'],
        ['lake', 'Lake', 'PC is off or asleep (unreachable)'], ['gate', 'Gate', 'API key rejected']]) {
        only(alias);
        const reply = await plan({ task });
        assert.deepEqual(team(reply), ['claude', 'codex']);
        assert.ok(reply.notices.includes(`skipped: ${label}, ${reason}`), JSON.stringify(reply.notices));
      }
      only('pond');
      const offline = await plan({ task: task + ' with private reasoning' });
      assert.ok(offline.notices.includes('Pond is not available (PC is off or asleep (unreachable)), so this private request ' +
        'will be sent to Claude and Codex (cloud). Name only pond to keep it on your PC.'), JSON.stringify(offline.notices));
      only('qwen');
      const image = await plan({ task: 'Generate an image of a blue lake privately' });
      assert.deepEqual(team(image), ['claude', 'codex']);
      assert.ok(image.notices.includes('skipped: Qwen, does not accept image input'), JSON.stringify(image.notices));
      assert.ok(image.notices.includes(notQwen('does not accept image input')), JSON.stringify(image.notices));
      assert.ok(!image.notices.some(text => /^This private request/.test(text)), JSON.stringify(image.notices));
      // Reef has an 8192 token window: a small task fits, a long one is skipped, and a named long one is refused.
      only('reef');
      assert.deepEqual(team(await plan({ task: task + ' privately' })), ['local:reef', 'claude']);
      const big = 'Compare these designs. ' + 'blue lake supply '.repeat(800);
      const long = await plan({ task: big });
      assert.deepEqual(team(long), ['claude', 'codex']);
      assert.ok(long.notices.includes('skipped: Reef, prompt exceeds 8k context window'), JSON.stringify(long.notices));
      assert.ok(!long.notices.some(text => /private request/.test(text)), JSON.stringify(long.notices));
      const longPrivate = await plan({ task: big + 'privately' });
      assert.deepEqual(team(longPrivate), ['claude', 'codex']);
      assert.ok(longPrivate.notices.includes('Reef is not available (prompt exceeds 8k context window), so this private request ' +
        'will be sent to Claude and Codex (cloud). Name only reef to keep it on your PC.'), JSON.stringify(longPrivate.notices));
      clean();
      const posts = qwen.state.posts;
      const plans = count('connector_runs');
      const refused = await call('plan_run', { task: big, players: ['reef', cloud], recall: false });
      assert.match(refused.error, /^Reef: prompt exceeds 8k context window\. Shorten the task or pick another player\./);
      assert.deepEqual([count('connector_runs'), qwen.state.posts], [plans, posts]);
      assert.equal((await call('plan_run', { task: big, players: ['qwen', cloud], recall: false })).error, undefined);
      // A busy slot with two idle subscription players is skipped. With one, Qwen still goes and queues.
      only('qwen');
      const blocker = new AbortController();
      options.hang = true;
      const seen = qwen.state.chats.length;
      const held = assert.rejects(local.makePlayer('qwen').play({ prompt: 'Hold', signal: blocker.signal }), { name: 'AbortError' });
      try {
        // A new chat, not an earlier "Hold" that is still the last one on the server.
        await until(() => qwen.state.chats.length > seen && qwen.state.chats.at(-1).messages.at(-1).content === 'Hold');
        delete options.hang;
        const busy = await plan({ task: task + ' privately' });
        assert.deepEqual(team(busy), ['claude', 'codex']);
        assert.ok(busy.notices.includes('skipped: Qwen, busy'), JSON.stringify(busy.notices));
        assert.ok(busy.notices.includes(notQwen('busy')), JSON.stringify(busy.notices));
        fs.writeFileSync(cap, '');
        assert.deepEqual(team(await plan({ task })), ['codex', 'local:qwen']);
        fs.rmSync(cap);
      } finally {
        delete options.hang;
        blocker.abort();
        await held;
      }
      note('hard filters skip a local player with a plain notice: image, context, unreachable, key rejected and busy', surface);
      note('a private request names the cloud players that will also see it, or says plainly why Qwen was left out', surface);

      // A request for a free player lets Qwen join beside a healthy pair, last, never first. It is not a
      // private request, so there is no privacy notice, and every hard filter still applies.
      only('qwen');
      const freePick = 'Picked Qwen (local, $0): the request asks for a free player.';
      for (const phrase of ['with a free model', 'with a free player', 'at no cost', 'at no cost to me', 'without paying', 'use qwen for free']) {
        const joined = await plan({ task: `${task} ${phrase}` });
        assert.deepEqual(team(joined), ['claude', 'codex', 'local:qwen'], phrase + JSON.stringify(joined.notices));
        assert.ok(joined.notices.includes(freePick), JSON.stringify(joined.notices));
        assert.ok(!joined.notices.some(text => /private request/.test(text)), JSON.stringify(joined.notices));
        assert.deepEqual(stored(joined.plan_id).auto_locals, ['local:qwen']);
      }
      const freeAsk = await plan({ task: task + ' with a free model' });
      const freeRun = await call('start_run', { plan_id: freeAsk.plan_id, ...wait });
      assert.equal(freeRun.status, 'completed', JSON.stringify(freeRun));
      const freeRecord = row(freeRun.run_id);
      assert.ok(freeRecord.notices.includes(freePick), JSON.stringify(freeRecord.notices));
      assert.ok(speakers(freeRecord).includes('local:qwen'), JSON.stringify(speakers(freeRecord)));
      assert.equal(freeRecord.local_only, false);
      // A word like "free" alone asks for nothing, so the healthy pair stays as it is.
      const plainFree = await plan({ task: task + ' for a free speech blog' });
      assert.deepEqual(team(plainFree), ['claude', 'codex']);
      assert.ok(plainFree.notices.includes('skipped: Qwen, subscription players are available'), JSON.stringify(plainFree.notices));
      // The auto flag, the roster limit and the other hard filters still decide.
      const relayFree = await plan({ task: task + ' with a free model', mode: 'relay', turns: 2 });
      assert.deepEqual(team(relayFree), ['claude', 'codex']);
      assert.ok(relayFree.notices.includes('skipped: Qwen, roster limit 2'), JSON.stringify(relayFree.notices));
      const freeImage = await plan({ task: 'Generate an image of a blue lake with a free model' });
      assert.deepEqual(team(freeImage), ['claude', 'codex']);
      assert.ok(freeImage.notices.includes('skipped: Qwen, does not accept image input'), JSON.stringify(freeImage.notices));
      only('pond');
      const freeOff = await plan({ task: task + ' with a free model' });
      assert.deepEqual(team(freeOff), ['claude', 'codex']);
      assert.ok(freeOff.notices.includes('skipped: Qwen, auto-pick is off'), JSON.stringify(freeOff.notices));
      note('a request for a free player lets Qwen join beside a healthy pair, under every hard filter', surface);
      only('qwen');

      // The always-player may be a local player. It joins under the same filters.
      setting('always-player:local:qwen', true);
      const always = await plan({ task });
      assert.deepEqual(team(always), ['local:qwen', 'claude', 'codex']);
      assert.ok(always.notices.includes('Added always-player local:qwen.'), JSON.stringify(always.notices));
      assert.deepEqual(stored(always.plan_id).auto_locals, ['local:qwen']);
      const beside = await plan({ task, players: [cloud, 'reef'] });
      assert.deepEqual(team(beside), [cloud, 'local:reef', 'local:qwen']);
      assert.deepEqual(stored(beside.plan_id).auto_locals, ['local:qwen']);
      // Web search needs a player that can search beside it, and none here can.
      const webless = await plan({ task, players: [cloud, 'reef'], web: true });
      assert.deepEqual(team(webless), [cloud, 'local:reef']);
      assert.ok(webless.notices.includes('skipped: Qwen, no web search'), JSON.stringify(webless.notices));
      only('pond');
      const off = await plan({ task });
      assert.deepEqual(team(off), ['claude', 'codex']);
      assert.ok(off.notices.includes('skipped: Qwen, auto-pick is off'), JSON.stringify(off.notices));
      note('a local always-player joins runs, except when a filter refuses it with its notice', surface);
    } finally {
      setting('always-player:local:qwen', false);
      fs.rmSync(cap, { force: true });
      delete options.drop;
      delete options.hang;
      only(undefined);
      clean();
    }
  }

  // A renamed local player keeps its old name, and every turn says which run it belongs to.
  async function renamed(surface, call) {
    const wait = { progress: false, wait_seconds: 40 };
    const finish = args => call('run', { recall: false, ...wait, ...args });
    const clean = () => db.prepare('DELETE FROM connector_runs WHERE started IS NULL AND account_id = ?').run(surface.account);
    const plan = async args => {
      const reply = await call('plan_run', { recall: false, ...args });
      assert.equal(reply.error, undefined, surface.name + ' ' + JSON.stringify(reply));
      return reply;
    };
    const sentBy = `spar/${require('../../package.json').version} (connector)`;
    let name = 'glimmer';
    keys.add('local', name, secret, { url, model: 'glimmer-model', displayName: 'Glimmer', contextTokens: 8192, auto: false });
    try {
      clean();
      let first;
      for (const args of [{ players: ['glimmer'] }, { players: ['glimmer', cloud] },
        { players: ['glimmer', cloud], mode: 'relay', turns: 2 }]) {
        const sent = qwen.state.headers.length;
        const run = await finish({ task: 'Say who sends this', ...args });
        assert.equal(run.status, 'completed', surface.name + ' ' + JSON.stringify(run));
        const turns = qwen.state.headers.slice(sent).filter(entry => entry.path === '/v1/chat/completions');
        assert.ok(turns.length);
        assert.ok(turns.every(entry => entry.agent === sentBy && entry.session === run.run_id), JSON.stringify(turns));
        first ??= run;
      }
      const alone = await plan({ task: 'Planned before the rename', players: ['glimmer'] });
      const pair = await plan({ task: 'Picked before the rename', players: [cloud, 'glimmer'], mode: 'relay', turns: 2 });
      db.prepare('UPDATE connector_runs SET plan = ? WHERE id = ?')
        .run(JSON.stringify({ ...stored(pair.plan_id), auto_locals: ['local:glimmer'] }), pair.plan_id);
      keys.edit('rename', 'local', 'glimmer', 'daywalker');
      name = 'daywalker';
      for (const spelled of ['glimmer', 'local:glimmer', 'LOCAL:Glimmer']) {
        const reply = await plan({ task: 'Old name', players: [spelled] });
        assert.deepEqual(stored(reply.plan_id).players, ['local:daywalker']);
        if (spelled === 'glimmer') {
          assert.ok(reply.notices.includes('Player names: glimmer means local:daywalker.'), JSON.stringify(reply.notices));
        }
      }
      const twice = await call('plan_run', { task: 'Twice', players: ['glimmer', 'daywalker'], recall: false });
      assert.match(twice.error, /distinct players/);
      const listed = await call('list_players', { limit: 100 });
      assert.deepEqual(listed.items.find(entry => entry.id === 'local:daywalker')?.aliases, ['daywalker', 'glimmer']);
      assert.ok(!listed.items.some(entry => entry.id === 'local:glimmer'));
      const started = await call('start_run', { plan_id: alone.plan_id, ...wait });
      assert.equal(started.status, 'completed', JSON.stringify(started));
      assert.deepEqual(row(started.run_id).players.map(entry => entry.id), ['local:daywalker']);
      const skipped = await call('start_run', { plan_id: pair.plan_id, ...wait });
      assert.equal(skipped.status, 'completed', JSON.stringify(skipped));
      assert.deepEqual([...new Set(speakers(row(skipped.run_id)))], [cloud]);
      const notice = 'Picked player local:daywalker was skipped because auto-pick was turned off. Continuing with the other players.';
      assert.ok(row(skipped.run_id).notices.includes(notice), JSON.stringify(row(skipped.run_id).notices));
      for (const player of ['glimmer', 'local:glimmer', 'daywalker']) {
        const result = await call('get_run_result', { run_id: first.run_id, player });
        assert.equal(result.error, undefined, JSON.stringify(result));
        assert.match(JSON.stringify(result.player_replies), /Blue Lake Supply/);
      }
      keys.edit('auto', 'local', 'daywalker', 'on');
      setting('always-player:local:glimmer', true);
      const added = await plan({ task: 'Compare two designs', players: [cloud, 'reef'] });
      assert.deepEqual(stored(added.plan_id).players, [cloud, 'local:reef', 'local:daywalker']);
    } finally {
      setting('always-player:local:glimmer', false);
      keys.edit('remove', 'local', name, undefined, keys.removalTarget('local', name));
      clean();
    }
    await reused(surface, call, finish);
    clean();
  }

  // A saved seat stays selectable after another player takes its name.
  async function reused(surface, call, finish) {
    const names = new Set(['ash', 'oak']);
    const drop = name => {
      keys.edit('remove', 'local', name, undefined, keys.removalTarget('local', name));
      names.delete(name);
    };
    for (const name of names) {
      keys.add('local', name, secret, { url, model: name + '-model', displayName: name, contextTokens: 8192, auto: false });
    }
    try {
      const run = await finish({ task: 'Two local answers', players: ['ash', 'oak'] });
      assert.equal(run.status, 'completed', surface.name + ' ' + JSON.stringify(run));
      drop('oak');
      keys.edit('rename', 'local', 'ash', 'oak');
      names.delete('ash');
      names.add('oak');
      for (const [player, seat] of [['local:oak', 'local:oak'], [' OAK ', 'local:oak'], ['ash', 'local:ash']]) {
        const result = await call('get_run_result', { run_id: run.run_id, player });
        assert.equal(result.error, undefined, JSON.stringify(result));
        assert.deepEqual(result.player_replies.map(entry => entry.player), [seat], player);
      }
    } finally {
      for (const name of names) drop(name);
    }
  }

  async function suite(surface) {
    const call = async (tool, args) => {
      const result = await surface.call(tool, args);
      transcript.push(JSON.stringify(result));
      if (surface.remote) for (const bit of hostBits) assert.ok(!JSON.stringify(result).includes(bit), `${surface.name} showed ${bit}`);
      return result;
    };
    const wait = { progress: false, wait_seconds: 40 };
    const finish = { ...wait, recall: false };

    // Guard before list_players can warm a cloud sign-in cache.
    const guarded = path.join(root, 'local-only');
    fs.writeFileSync(guarded, '');
    setting('always-player:claude', true);
    options.reportedModel = 'fixture-reported';
    const home = await call('plan_run', { task: 'Keep it home', players: ['qwen', 'reef'], recall: true, web: true });
    assert.equal(home.error, undefined, surface.name + ' ' + JSON.stringify(home));
    assert.deepEqual(stored(home.plan_id).players, ['local:qwen', 'local:reef']);
    assert.equal(home.local_only, true);
    assert(home.disclosures.every(item => item.local_only && !item.web));
    assert.equal(stored(home.plan_id).web, false);
    const started = await call('start_run', { plan_id: home.plan_id, ...wait });
    const consulted = await call('consult', { player: 'local:qwen', question: 'A quick question', web: true, recall: true, ...wait });
    assert(consulted.notices.includes('Local-only run: Qwen runs on your PC ($0). Spar makes zero cloud model calls; outputs are recorded locally for replay and kept out of cloud sync.'));
    const twins = await call('run', { task: 'Two views', players: ['qwen', 'reef'], recall: true, ...wait });
    for (const reply of [home, started, consulted, twins]) {
      assert.equal(reply.local_only, true);
      assert(reply.notices.includes('Cloud always-player claude was skipped to keep this run local-only.'));
      assert.equal(reply.notices.includes('The reply is returned to this chat app so you can read it.'), surface.remote);
    }
    for (const { run_id, status } of [started, consulted, twins]) {
      assert.equal(status, 'completed');
      assert(stored(run_id).local_only && stored(run_id).recall);
      const saved = row(run_id);
      assert(saved.local_only && !saved.web);
      const turns = run_id === consulted.run_id ? 1 : 2;
      assert.equal(saved.turns.length, turns);
      for (const { attempts: [attempt] } of saved.turns) {
        assert(attempt.prompt.includes('Choose a blue boat [redacted]'), 'replay must store the redacted recall brief');
        assert(attempt.reply === 'Blue Lake Supply' && attempt.started_at && attempt.ended_at);
        assert.equal(attempt.provider.completion_id, 'fixture-completion');
        assert.equal(attempt.provider.usage.total_tokens, 15);
        assert(['fixture-qwen', 'reef-model'].includes(attempt.provider.requested_model));
        assert.equal(attempt.provider.reported_model, 'fixture-reported');
      }
      const events = await call('get_run_events', { run_id });
      assert.equal(events.items.length, turns);
      assert(events.items.every(item => item.reply === 'Blue Lake Supply'));
      for (const result of [events, await call('get_run', { run_id }), await call('get_run_result', { run_id })]) {
        assert.equal(result.local_only, true);
      }
      const messages = db.prepare(`SELECT m.id, l.message_id FROM messages m JOIN conversation_segments s ON s.id = m.segment_id
        LEFT JOIN local_only_messages l ON l.message_id = m.id WHERE s.conversation_id = ?`).all(run_id);
      assert.equal(messages.length, 2 * turns);
      assert(messages.every(m => m.message_id === m.id));
      const ids = new Set([run_id, ...messages.map(m => m.id),
        ...db.prepare('SELECT id FROM conversation_segments WHERE conversation_id = ?').all(run_id).map(s => s.id)]);
      assert(!db.prepare('SELECT id FROM sync_outbox').all().some(item => ids.has(item.id)));
      assert(!sync.snapshotPage(db, { phase: 0 }, 100000).entries.some(item => ids.has(item.id)));
      assert.equal(sync.outgoing(db, { entity: 'matches', id: run_id }, 'fixture'), null);
    }
    const auditRun = JSON.parse(execFileSync(process.execPath, [...process.execArgv.filter(arg => arg === '--experimental-sqlite'),
      '-r', require.resolve('./local-cli'), require.resolve('../../bin/spar'), 'runs', 'audit', consulted.run_id], { encoding: 'utf8' }));
    assert(auditRun.plan.local_only && auditRun.match.local_only);
    assert.equal(auditRun.match.turns[0].attempts[0].provider.completion_id, 'fixture-completion');
    assert(!JSON.stringify(auditRun).includes(secret));
    const offline = await call('consult', { player: 'pond', question: 'Stay local', recall: true, ...wait });
    assert.match(offline.error, /Pond is unreachable.*local:qwen/);
    delete options.reportedModel;
    setting('always-player:claude', false);
    fs.unlinkSync(guarded);
    assert(!fs.existsSync(path.join(root, 'cloud-call')));
    note('local-only plans, recall, replay and sync exclude cloud calls and cloud always-players', surface);

    // The tool descriptions tell the chat app a named local player is allowed.
    const tools = await surface.tools();
    const description = tools.find(tool => tool.name.endsWith('spar_run')).inputSchema.properties.players.description;
    assert.match(description, /local player the owner set up \(see spar_list_players\) is named by its alias or local:<alias>/);

    // 1. Listing: each local key is a player, with reachability from a health check and nothing about where.
    let listed;
    try {
      await surface.clock('hold');
      const before = qwen.state.requests;
      listed = await call('list_players', { limit: 100 });
      const asked = qwen.state.requests;
      assert.ok(asked <= before + 1, 'one health check at most');
      await call('list_players', { limit: 100 });
      assert.equal(qwen.state.requests, asked);
      await surface.clock('advance');
      await call('list_players', { limit: 100 });
      assert.equal(qwen.state.requests, asked + 1);
    } finally {
      await surface.clock('restore');
    }
    const item = id => listed.items.find(entry => entry.id === id);
    // The V1 descriptor: what a local chat model takes, how it is served, and how much it can read.
    const shown = { kind: 'local', max_minutes: 15, max_think_minutes: 6, billing: 'local', cost_usd: 0, provider: 'local', busy: false, signed_in: null,
      signed_in_note: 'A local player needs no sign-in.', model_class: 'local_chat', inputs: { text: true, images: false },
      session: { kind: 'stateless_http', max_slots: 1 }, auto_pick: false };
    assert.deepEqual(item('local:qwen'), { id: 'local:qwen', name: 'Qwen', ...shown, max_minutes: 22, max_think_minutes: 9, context_tokens: 262144, runs_on: 'this machine (local)',
      available: true, reachable: true, aliases: ['qwen'], status: 'ready' });
    assert.deepEqual(item('local:pond'), { id: 'local:pond', name: 'Pond', ...shown, context_tokens: 8192, runs_on: 'this machine (local)',
      available: false, reachable: false, reason: 'PC is off, asleep, or Pond is not reachable right now.', aliases: ['pond'], status: 'PC is off, asleep, or Pond is not reachable right now.' });
    assert.deepEqual(item('local:lake'), { id: 'local:lake', name: 'Lake', ...shown, context_tokens: 8192, runs_on: 'your PC (tailnet-only)',
      available: false, reachable: false, status: 'PC is off, asleep, or Lake is not reachable right now.', reason: 'PC is off, asleep, or Lake is not reachable right now.', aliases: ['lake'] });
    assert.equal(item('local:reef').available, true);
    // Never in a recommendation or the key inventory.
    assert.ok(!listed.suggested_players.some(id => id.startsWith('local:')), JSON.stringify(listed.suggested_players));
    assert.ok(!JSON.stringify(listed.key_inventory).includes('local'));
    note('spar_list_players lists local keys with reachability, kind, cost and where they run, and never an address', surface);

    // 2. Plans: named by id or plain alias, alone or with a cloud player, with their disclosures.
    const alone = await call('plan_run', { task: 'Write a note', players: ['local:qwen'], recall: false });
    assert.equal(alone.error, undefined, JSON.stringify(alone));
    const [disclosure] = alone.disclosures;
    assert.deepEqual([disclosure.player, disclosure.provider, disclosure.via, disclosure.billing, disclosure.cost_usd, disclosure.runs_on, disclosure.web],
      ['local:qwen', 'local', 'local_openai', 'local', 0, 'this machine (local)', false]);
    assert.deepEqual(alone.web_access, [{ player: 'local:qwen', web: 'none' }]);
    assert.deepEqual(stored(alone.plan_id).players, ['local:qwen']);
    const plain = await call('plan_run', { task: 'Write a note', players: ['QWEN'], recall: false });
    assert.deepEqual(stored(plain.plan_id).players, ['local:qwen']);
    assert.ok(plain.notices.includes('Player names: QWEN means local:qwen.'), JSON.stringify(plain.notices));
    const fastPlan = await call('plan_run', { task: 'Compare two plans', players: ['qwen', cloud], recall: false, web: true });
    assert.equal(fastPlan.error, undefined, JSON.stringify(fastPlan));
    assert.equal(fastPlan.mode, 'fast');
    assert.equal(fastPlan.rounds[0].deadlines_by_player['local:qwen'], 1320);
    assert.equal(fastPlan.rounds[1].closer, cloud);
    assert.equal(fastPlan.rounds[1].deadline_seconds, 120);
    const [fastDisclosure] = fastPlan.disclosures;
    assert.deepEqual([fastDisclosure.via, fastDisclosure.billing, fastDisclosure.cost_usd, fastDisclosure.runs_on],
      ['local_openai', 'local', 0, 'this machine (local)']);
    assert.ok(fastPlan.notices.includes('Qwen has no web search; it answered without the web.'), JSON.stringify(fastPlan.notices));
    assert.deepEqual(stored(fastPlan.plan_id).player_web, [false, false]);
    const relayPlan = await call('plan_run', { task: 'Compare two plans', players: [cloud, 'local:qwen'], mode: 'relay', turns: 2, recall: false });
    assert.equal(relayPlan.deadlines_by_player['local:qwen'], 1320);
    assert.equal(relayPlan.error, undefined, JSON.stringify(relayPlan));
    assert.deepEqual(relayPlan.turn_order, ['local:qwen', cloud]);
    assert.equal(relayPlan.disclosures[1].billing, 'local');
    assert.deepEqual(relayPlan.web_access.map(entry => entry.web), ['none', 'none']);
    note('plans disclose local_openai, billing local, cost 0 and where it runs, alone and with a cloud player', surface);

    // 3. Runs. A local player alone, through the same adapter and slot queue as the terminal.
    const first = await call('run', { task: 'Write a note', players: ['Qwen'], ...finish });
    assert.equal(first.status, 'completed', JSON.stringify(first));
    assert.deepEqual([first.result.player, first.result.reply, first.billing], ['local:qwen', 'Blue Lake Supply', ['local']]);
    assert.match(qwen.state.chats.at(-1).messages.at(-1).content, /Write a note/);
    const record = row(first.run_id);
    assert.deepEqual([record.local_only, record.billing, record.cost_usd, record.players[0].kind, record.players[0].runs_on],
      [true, 'local', 0, 'local', 'this machine (local)']);
    assert.equal(record.turns[0].attempts[0].billing, 'local');
    const messages = db.prepare(`SELECT m.id FROM messages m JOIN conversation_segments s ON s.id = m.segment_id
      WHERE s.conversation_id = ?`).all(first.run_id);
    assert.ok(messages.length >= 2);
    for (const { id } of messages) assert.ok(db.prepare('SELECT 1 FROM local_only_messages WHERE message_id = ?').get(id));
    const result = await call('get_run_result', { run_id: first.run_id });
    assert.deepEqual([result.reply, result.billing], ['Blue Lake Supply', ['local']]);
    assert.equal(consulted.status, 'completed', JSON.stringify(consulted));
    assert.ok(consulted.notices.includes('Qwen has no web search; it answered without the web.'), JSON.stringify(consulted.notices));
    assert.equal(row(consulted.run_id).turns[0].attempts[0].web, false);
    // With a cloud player, from a stored plan: fast, then relay.
    const mixed = await call('start_run', { plan_id: fastPlan.plan_id, ...wait });
    assert.equal(mixed.status, 'completed', JSON.stringify(mixed));
    assert.equal(row(mixed.run_id).local_only, false);
    assert.deepEqual(speakers(row(mixed.run_id)), ['local:qwen', cloud, cloud]);
    const relayed = await call('start_run', { plan_id: relayPlan.plan_id, ...wait });
    assert.equal(relayed.status, 'completed', JSON.stringify(relayed));
    assert.deepEqual(speakers(row(relayed.run_id)), ['local:qwen', cloud]);
    assert.equal(relayed.result.player, cloud);
    const long = await call('run', { task: 'Write and check', players: [cloud, 'qwen', 'reef'],
      mode: 'relay', closer: 'qwen', turns: 4, ...finish });
    assert.deepEqual(speakers(row(long.run_id)), ['local:qwen', cloud, cloud, cloud]);
    assert.match(row(long.run_id).turns[2].attempts[0].prompt, /Cloud answer/);
    assert.ok(long.notices.some(line => line.startsWith('Reef only drafts and never reviews; review turns go to ')));
    const localRelay = await call('run', { task: 'One draft', players: ['qwen', 'reef'], mode: 'relay', turns: 4, ...finish });
    assert.deepEqual(speakers(row(localRelay.run_id)), ['local:qwen']);
    const rotation = await call('plan_run', { task: 'Rotate reviewers', players: ['claude', 'qwen', 'codex'],
      mode: 'relay', turns: 5, closer: 'codex', recall: false });
    assert.deepEqual(rotation.turn_order, ['local:qwen', 'claude', 'codex', 'claude', 'codex']);
    const oldPlan = { ...stored(rotation.plan_id), order: [0, 1, 2, 0, 1] };
    db.prepare('UPDATE connector_runs SET plan = ? WHERE id = ?').run(JSON.stringify(oldPlan), rotation.plan_id);
    const stale = await call('start_run', { plan_id: rotation.plan_id, ...wait });
    assert.match(stale.error, /Local players only draft/);
    // Two local players on one server take turns on its single slot.
    assert.equal(twins.status, 'completed', JSON.stringify(twins));
    assert.equal(row(twins.run_id).local_only, true);
    assert.deepEqual(speakers(row(twins.run_id)), ['local:qwen', 'local:reef']);
    assert.equal(qwen.state.maxConcurrency, 1);
    assert.ok(qwen.state.chats.every(chat => !('reasoning_effort' in chat)));
    note('named local players run alone and with a cloud player, fast and relay, and are recorded like any player', surface);

    // The local key never reaches a reply, a plan, an error or the hub, even when the model repeats it.
    options.parts = ['The key is ', secret, '.'];
    const echoed = await call('consult', { player: 'qwen', question: 'Repeat it', ...finish });
    delete options.parts;
    assert.equal(echoed.result.reply, 'The key is [redacted].');
    const plans = count('connector_runs');
    const pasted = await call('plan_run', { task: 'Use this key ' + secret, players: ['qwen'], recall: false });
    assert.ok(pasted.error, 'a pasted local key is refused');
    assert.equal(count('connector_runs'), plans);
    note('a local key is redacted from replies and refused in tasks', surface);

    // 4. A local player that is off or asleep is refused plainly before anything starts, and never swapped.
    const state = [count('connector_runs'), count('matches'), qwen.state.posts];
    const away = 'is unreachable \\(your PC may be off, asleep, or llama-server is not running\\)\\. Start it on your PC or pick another player\\. Players that work right now: ';
    for (const [name, label, others] of [['pond', 'Pond', 'local:qwen'], ['lake', 'Lake', 'local:qwen'], ['local:POND', 'Pond', 'local:reef']]) {
      for (const args of [{ task: 'Hello', players: [name] }, { task: 'Hello', players: [name, cloud], web: false }]) {
        const refused = await call('run', { ...args, recall: false });
        assert.match(refused.error, new RegExp(`^${label} ${away}.*${others}`), JSON.stringify(refused));
        assert.doesNotMatch(refused.error.split('right now: ')[1], /local:(pond|lake)/);
      }
    }
    assert.deepEqual([count('connector_runs'), count('matches'), qwen.state.posts], state);
    // A plan made while it was up is refused at start when it has gone away since.
    const plan = await call('plan_run', { task: 'Hello', players: ['qwen'], recall: false });
    db.prepare('UPDATE connector_runs SET plan = ? WHERE id = ?').run(JSON.stringify({ ...stored(plan.plan_id), players: ['local:pond'] }), plan.plan_id);
    const late = await call('start_run', { plan_id: plan.plan_id, ...wait });
    assert.match(late.error, /^Pond is unreachable .*Players that work right now: /, JSON.stringify(late));
    assert.deepEqual([count('matches'), qwen.state.posts], state.slice(1));
    assert.equal(db.prepare('SELECT started FROM connector_runs WHERE id = ?').get(plan.plan_id).started, null);
    note('an unreachable named local player is refused before anything starts and is never swapped', surface);

    // 5. With auto-pick off (the default), never in automatic rosters, recommendations or the always-player.
    // A plan that considered a local player says so plainly.
    const automatic = await call('plan_run', { task: 'Compare two designs', recall: false });
    assert.equal(automatic.error, undefined, JSON.stringify(automatic));
    assert.ok(!stored(automatic.plan_id).players.some(id => id.startsWith('local:')));
    for (const label of ['Qwen', 'Reef', 'Pond', 'Lake']) {
      assert.ok(automatic.notices.includes(`skipped: ${label}, auto-pick is off`), JSON.stringify(automatic.notices));
    }
    setting('always-player:local:qwen', true);
    const picked = await call('plan_run', { task: 'Compare two designs', recall: false });
    const named = await call('plan_run', { task: 'Compare two designs', players: ['claude', 'codex'], recall: false });
    setting('always-player:local:qwen', false);
    assert.equal(picked.error, undefined, JSON.stringify(picked));
    assert.ok(!stored(picked.plan_id).players.some(id => id.startsWith('local:')));
    assert.deepEqual(stored(named.plan_id).players, ['claude', 'codex']);
    for (const planned of [picked, named]) {
      assert.ok(planned.notices.includes('skipped: Qwen, auto-pick is off'), JSON.stringify(planned.notices));
    }
    note('with auto-pick off a local player is never in an automatic roster, a recommendation or the always-player, and the plan says so', surface);

    await renamed(surface, call);
    await roster(surface, call);
    await queue(surface, call);
    db.prepare('DELETE FROM connector_runs WHERE started IS NULL AND account_id = ?').run(surface.account);
  }

  const surfaces = [remote(db, 'RUNS', phone), remote(db, 'PRIVATE', tablet), await stdio(undefined, desktop), await stdio('Office PC', desktop)];
  try {
    for (const surface of surfaces) await suite(surface);
  } finally {
    for (const surface of surfaces) await surface.close();
  }

  // Secrets: not in any answer, plan, run record, audit line, hub row, error output or error log.
  const everything = JSON.stringify([transcript, audit, db.prepare('SELECT raw_json FROM matches').all(),
    db.prepare('SELECT plan FROM connector_runs').all(), db.prepare('SELECT content, raw_json FROM messages').all()]);
  for (const value of secrets) assert.ok(!everything.includes(value), 'a local key reached ' + value.slice(0, 12));
  for (const bit of hostBits) assert.ok(!JSON.stringify(audit).includes(bit), 'the audit shows ' + bit);
  const log = fs.existsSync(errorLog) ? fs.readFileSync(errorLog, 'utf8') : '';
  for (const value of [...secrets, ...hostBits]) assert.ok(!log.includes(value), 'the error log shows ' + value);
  note('local keys never appear in plans, run records, hub rows, audit lines, error output or mcp-errors.log', { name: 'all surfaces' });
  db.close();
}

main().then(() => {
  for (const [message, names] of notes) console.log(`${message} (${names.join(', ')})`);
  for (const server of servers) server.closeAllConnections?.();
  fs.rmSync(root, { recursive: true, force: true });
  process.exit(0);
}, error => {
  console.error(error);
  process.exit(1);
});
