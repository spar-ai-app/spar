'use strict';
// Grok in chat app, phone, web and remote runs: the real run tools and bridge, a made-up Cursor, and the
// real sandbox on macOS. Linux checks the refusals and, with a stand-in for sandbox-exec and security, everything
// before the first run. Windows checks the refusals.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const cp = require('node:child_process');

const mac = process.platform === 'darwin';
// First of all: no security command of a test may reach the keychain of the person at the Mac.
const guard = path.join(__dirname, 'fakes/grok-keychain-guard.js');
require(guard);
const temp = fs.realpathSync(fs.mkdtempSync(path.join(mac ? '/private/tmp' : os.tmpdir(), 'spar-grok-app-')));
const { madeUpPath, cleanUp } = require('./fakes/grok-place');
// Windows cannot remove a folder with an open database in it, also when an assertion ended the test early. Every
// spar that the test starts has ended by then: cli() waits for it.
let opened;
process.on('exit', () => {
  try { opened?.close(); } catch { /* closed at the end of the test */ }
  cleanUp(temp);
});
const sandbox = require('../lib/grok-sandbox');
const personal = path.join(temp, 'personal');
fs.mkdirSync(personal, { mode: 0o700 });
const root = sandbox.turnFolders(temp, personal).home;
process.env.HOME = process.env.USERPROFILE = root;
process.env.SPAR_HUB_DIR = path.join(root, 'hub');
const bins = path.join(temp, 'bin');
madeUpPath(bins);
const bin = path.resolve(__dirname, '../bin/spar.js');
const windows = process.platform === 'win32';
const platform = Object.getOwnPropertyDescriptor(process, 'platform');
const standIn = path.join(__dirname, 'fakes/grok-no-seatbelt.js');
// lib/run.js copies spawn when it loads. Loaded before the stand-in it would start the real sandbox-exec, which
// Linux does not have. Checked on the Mac too, where a wrong order does no harm and would go unseen.
assert.ok(!require.cache[require.resolve('../lib/run')], 'lib/run.js is loaded before the stand-in');
if (!mac && !windows) {
  require(standIn);
  // The refusals come first, and they are checked as on any Linux computer.
  Object.defineProperty(process, 'platform', platform);
}
// For the spar that cli() starts: after the refusals Linux needs the stand-in there too.
let asMac = [];
const cli = (...args) => {
  const done = cp.spawnSync(process.execPath, ['-r', guard, ...asMac, bin, ...args], { encoding: 'utf8', timeout: 30000, cwd: root, env: { ...process.env, NO_COLOR: '1' } });
  return { status: done.status, output: done.stdout + done.stderr };
};

// The bridge that phone, web and remote clients use.
function phoneCaller(db, client, mode = 'RUNS') {
  const activation = { mode };
  const handler = require('../lib/remote/bridge').createMcpHandler({ activation, db, checkPrivate() {}, store: {
    state: () => activation, config: () => ({ clients: [{ ...client, approved: true }] }), saveConfig() {}, audit() {}
  } });
  return async (name, args) => {
    const raw = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    const call = handler.handle(client, raw, {}, (status, body) => {
      assert.equal(status, 200);
      return JSON.parse(body).result;
    }, undefined, undefined, undefined, undefined, () => ({}));
    const result = await (call.afterLock ? call.afterLock() : call);
    const [{ text }] = result.content;
    if (result.isError) throw new Error(text);
    return JSON.parse(text);
  };
}

async function test() {
  const { openHub, addAccount, addProject, sqlite } = require('../lib/hub/store');
  if (!sqlite()) return console.log('Grok connector tests skipped: node:sqlite is unavailable.');
  const { addRunTools, initialize, runScope } = require('../lib/hub/runs');
  const grok = require('../lib/grok');
  const db = opened = openHub(process.env.SPAR_HUB_DIR);
  initialize(db);
  // The remote connector makes this table when it is set up. A private connection is refused without it.
  db.exec('CREATE TABLE IF NOT EXISTS remote_checkpoint_grants (account_id TEXT, project_id TEXT, PRIMARY KEY (account_id, project_id))');
  const project = addProject(db, 'Blue Lake');
  const chat = { id: addAccount(db, 'claude', 'Desktop'), provider: 'claude', label: 'Desktop' };
  const client = { id: addAccount(db, 'remote', 'Phone'), last_used: new Date().toISOString() };
  for (const { id } of [chat, client]) db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(id, project, runScope);
  const tools = new Map();
  addRunTools(db, chat, tools, { local: true });
  const surfaces = {
    'chat app': async (name, args) => tools.get(name).run(args),
    phone: phoneCaller(db, client),
  };
  const owner = { 'chat app': chat.id, phone: client.id };
  const question = { project, player: 'grok', question: 'Which lake is blue?' };
  const stored = (surface, plan) => {
    const id = require('node:crypto').randomUUID();
    db.prepare('INSERT INTO connector_runs (id, account_id, project_id, plan, created) VALUES (?, ?, ?, ?, ?)')
      .run(id, owner[surface], project, JSON.stringify(plan), new Date().toISOString());
    return id;
  };
  // Every way to start Grok gives the same plain sentence, and nothing starts.
  async function refusedEverywhere(message) {
    for (const [surface, call] of Object.entries(surfaces)) {
      for (const player of ['grok', 'GROK', 'xai', 'grok:cursor-grok-test']) {
        const plan = { project, task: 'Question', players: [player], turns: 1 };
        for (const [name, args] of [['spar_plan_run', plan], ['spar_run', plan], ['spar_consult', { ...question, player }]]) {
          await assert.rejects(call(name, args), error => error.message.startsWith(message), surface + ' ' + name + ' ' + player);
        }
      }
      const id = stored(surface, { task: 'Question', players: ['grok'], turns: 1, web: false, player_web: [true], routes: [null] });
      await assert.rejects(call('spar_start_run', { plan_id: id }), error => error.message.startsWith(message));
      assert.equal(db.prepare('SELECT started FROM connector_runs WHERE id = ?').get(id).started, null);
      const listed = (await call('spar_list_players', { project, limit: 100 })).items.find(item => item.id === 'grok');
      if (listed) assert.deepEqual([listed.provider, listed.available, listed.reason.startsWith(message)], ['xai', false, true]);
    }
  }

  // A computer where spar cannot contain Grok: refused there, before anything of Cursor is looked at.
  for (const other of mac ? ['win32', 'linux'] : [process.platform]) {
    // The run tables and folders below stay the ones of this computer. Only Grok's own check sees the other name.
    const real = grok.connectorRefusal;
    grok.connectorRefusal = () => {
      Object.defineProperty(process, 'platform', { value: other });
      try { return real(); } finally { Object.defineProperty(process, 'platform', platform); }
    };
    try {
      assert.match(grok.refusal, /runs only on a Mac\. spar cannot contain it on this computer/);
      await refusedEverywhere(grok.refusal);
    } finally { grok.connectorRefusal = real; }
  }
  // Starting this program at all, which is how other players are asked for their version, leaves a mark.
  const escaped = path.join(temp, 'started-outside');
  if (!mac) {
    // Also with a cursor-agent on PATH the reason is the computer, not the sign-in.
    if (windows) fs.writeFileSync(path.join(bins, 'cursor-agent.cmd'), `@echo off\r\necho x>"${escaped}"\r\nexit /b 1\r\n`);
    else fs.writeFileSync(path.join(bins, 'cursor-agent'), `#!/bin/sh\ntouch '${escaped}'\nexit 1\n`, { mode: 0o755 });
    const doctor = cli('doctor').output;
    assert.ok(doctor.includes('Grok (via Cursor): not ready. ' + grok.refusal), doctor);
    for (const args of [['runs', 'always-player', 'grok'], ['runs', 'enable-api', 'grok', 'provider', '1'], ['--left', 'grok', 'example'],
      ['--code', '--left', 'grok', 'example'], ['players', 'signin', 'grok'], ['runs', 'probe', 'grok']]) {
      const refused = cli(...args);
      assert.notEqual(refused.status, 0);
      assert.ok(refused.output.includes(grok.refusal), args.join(' ') + refused.output);
    }
    assert.ok(!fs.existsSync(escaped), 'Cursor never starts here');
    if (windows) return console.log('Grok connector refusals passed. Setup is tested on macOS and Linux, runs that play Grok on macOS only.');
    // Linux goes on as a Mac with the stand-in, and without the cursor-agent from above.
    fs.unlinkSync(path.join(bins, 'cursor-agent'));
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    asMac = ['-r', standIn];
  }

  const install = path.join(temp, 'share/cursor-agent/versions/made-up');
  fs.mkdirSync(install, { recursive: true });
  fs.copyFileSync(process.execPath, path.join(install, 'node'), fs.constants.COPYFILE_FICLONE);
  fs.chmodSync(path.join(install, 'node'), 0o755);
  fs.copyFileSync(path.join(__dirname, 'fakes/grok-cursor.js'), path.join(install, 'index.js'));
  fs.writeFileSync(path.join(install, 'version.txt'), '1.0-made-up\n');
  fs.writeFileSync(path.join(install, 'cursor-agent'), `#!/bin/sh\ntouch '${escaped}'\nexit 1\n`, { mode: 0o755 });
  const seen = path.join(temp, 'claude-prompt');
  const signIns = path.join(temp, 'claude-sign-ins');
  fs.writeFileSync(path.join(bins, 'claude'), `#!${process.execPath}
const fs = require('fs'), args = process.argv.slice(2);
if (args.includes('--version')) { console.log('fixture'); process.exit(0); }
if (args[0] === 'auth') { fs.appendFileSync(${JSON.stringify(signIns)}, 'asked\\n'); console.log(JSON.stringify({ loggedIn: true, orgId: 'blue-lake', authMethod: 'claude.ai', subscriptionType: 'max' })); process.exit(0); }
fs.writeFileSync(${JSON.stringify(seen)}, fs.readFileSync(0, 'utf8'));
console.log(JSON.stringify({ type: 'system', subtype: 'init', tools: [], mcp_servers: [] }));
console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'Claude answer' }));
`, { mode: 0o755 });

  assert.ok(!(await surfaces.phone('spar_list_players', { project, limit: 100 })).items.some(item => item.id === 'grok'), 'not listed without Cursor');
  await refusedEverywhere('Install cursor-agent, then run spar players signin grok.');
  fs.symlinkSync(path.join(install, 'cursor-agent'), path.join(bins, 'cursor-agent'));

  // In the order an owner sets it up: sign-in, spending confirmation, safety probe.
  const keychain = require('../lib/grok-keychain');
  await refusedEverywhere(keychain.signIn);
  // Cursor alone, which may be there for other work, does not put Grok in the lists.
  assert.ok(!(await surfaces.phone('spar_list_players', { project, limit: 100 })).items.some(item => item.id === 'grok'));
  assert.ok(cli('doctor').output.includes('Grok (via Cursor): not ready. ' + keychain.signIn));
  if (mac) require('./fakes/grok-keychain')({ install, home: root, work: path.join(temp, 'work'), keychains: personal }, 'made-up').create();
  await grok.signIn(() => {});
  await refusedEverywhere('Grok needs a current confirmation.');
  await grok.recordLimit('off');
  await refusedEverywhere(grok.gate);
  // Plan allowance, extra charges and credits stay three separate facts, on every surface.
  assert.deepEqual(grok.billingFacts(), { plan_allowance: 'unknown, Cursor does not report it',
    extra_charges: grok.billingFacts().extra_charges, credits: 'not recorded' });
  assert.match(grok.billingFacts().extra_charges, /^off, as you recorded on \d{4}-\d\d-\d\d$/);
  assert.notEqual(cli('players', 'credits', 'grok', 'some').status, 0);
  for (const [value, words] of [['none', 'none'], ['purchased', 'purchased'], ['both', 'promotional and purchased'], ['promotional', 'promotional']]) {
    const saved = cli('players', 'credits', 'grok', value);
    assert.equal(saved.status, 0, saved.output);
    assert.ok(saved.output.includes(`Credits: ${words}, as you recorded on `), saved.output);
  }
  const creditFile = path.join(root, '.spar/grok-credits');
  const kept = fs.readFileSync(creditFile, 'utf8');
  fs.writeFileSync(creditFile, JSON.stringify({ value: 'purchased', recordedAt: Date.now() - 31 * 86400000 }));
  assert.match(cli('players', 'credits', 'grok').output, /purchased, as you recorded on .*more than 30 days ago, so check again/);
  fs.writeFileSync(creditFile, kept);
  // Credits never stand in for the confirmation about extra charges, and recording them does not change it.
  assert.match(grok.billingFacts().extra_charges, /^off/);
  const { recipes, connectorRefusal, probeFile } = require('../lib/connector-recipes');
  const pass = change => {
    fs.rmSync(path.join(root, '.spar/grok-pass-blocked'), { force: true });
    fs.writeFileSync(probeFile(), JSON.stringify([
    { provider: 'grok', platform: 'darwin', passed: true, version: '1.0-made-up', recipe: grok.recipeId(), ...change },
    { provider: 'claude', platform: 'darwin', passed: true, version: 'fixture', recipe: recipes.claude.id },
    ]));
  };
  for (const change of [{ passed: false }, { recipe: 'grok-old' }, { platform: 'win32' }]) {
    pass(change);
    assert.equal(connectorRefusal('grok'), grok.gate);
  }
  pass();
  assert.equal(connectorRefusal('grok'), null);
  assert.equal(connectorRefusal('grok:cursor-grok-test'), null);
  // A changed Cursor file counts at once, although unchanged files are not hashed again.
  fs.appendFileSync(path.join(install, 'index.js'), '\n');
  assert.equal(connectorRefusal('grok'), grok.gate);
  pass();
  const marker = path.join(root, '.spar/grok-pass-blocked');
  for (const [text, expected] of [['blocked', grok.gate], ['', grok.gate], ['ready  ', null]]) {
    fs.writeFileSync(marker, text);
    assert.equal(connectorRefusal('grok'), expected);
  }
  fs.unlinkSync(marker);

  // What a chat app reads about a failed model check never carries a path.
  for (const message of ['spar could not prepare the Grok safety marker ' + marker, 'Check ' + os.homedir()]) {
    await assert.rejects(require('../lib/connector-recipes').checkModel({ id: 'grok', checkModel: async () => { throw new Error(message); } }, 'grok-any'),
      error => !error.message.includes(root) && /Grok/.test(error.message));
  }

  if (!mac) {
    assert.ok(!fs.existsSync(escaped), 'Cursor never starts outside the stand-in');
    // macOS only from here: a run plays Grok under a supervisor process of its own, which does not load the stand-in.
    return console.log('Grok connector refusals, sign-in, confirmation, credits and probe gate passed. Runs that play Grok are tested on macOS only.');
  }

  const account = path.join(root, '.spar/grok-account');
  const record = id => require('../lib/hub/matches').matchDetails(db, db.prepare('SELECT id, raw_json FROM matches WHERE id = ?').get(id), -1, 0, false);

  const finish = async (call, started) => {
    for (let i = 0; i < 100; i++) {
      const run = await call('spar_get_run', { run_id: started.run_id, wait_seconds: 5, progress: false });
      if (!['running', 'cancelling'].includes(run.status)) return run;
    }
    throw new Error('The run did not end.');
  };
  // Told before sent, on a local chat app, a phone and any other remote connection. Each is a new connection.
  const prompts = () => db.prepare("SELECT count(*) AS total FROM connector_runs WHERE started IS NOT NULL").get().total;
  const { instructions } = require('../lib/hub/runs');
  assert.match(instructions(db, chat.id, false, true), /Grok .*Cursor and xAI.*notice_required/);
  cli('runs', 'always-player', 'off');
  for (const kind of ['local', 'phone', 'remote']) {
    const account = { id: addAccount(db, kind === 'local' ? 'claude' : 'remote', 'New ' + kind), provider: kind === 'local' ? 'claude' : 'remote', label: 'New ' + kind };
    db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account.id, project, runScope);
    let call;
    if (kind === 'local') {
      const own = new Map();
      addRunTools(db, account, own, { local: true });
      call = async (name, args) => own.get(name).run(args);
      assert.match(own.get('spar_run').inputSchema.properties.players.description, /Grok.*notice/);
    } else call = phoneCaller(db, { id: account.id, last_used: new Date().toISOString() });
    const direct = { project, task: 'Which lake is blue?', players: ['grok'], recall: false, progress: false, wait_seconds: 0 };
    const before = prompts();
    const held = [await call('spar_run', { ...direct, turns: 1 }), await call('spar_consult', { ...question, recall: false, progress: false, wait_seconds: 0 })];
    if (kind === 'phone') {
      // The owner's standing choice does not tell the person in this chat.
      assert.equal(cli('runs', 'always-player', 'grok').status, 0);
      held.push(await call('spar_run', { project, task: 'Name a lake', recall: false }));
      cli('runs', 'always-player', 'off');
    }
    for (const reply of held) {
      assert.equal(reply.status, 'notice_required', JSON.stringify(reply));
      assert.ok(reply.notices.includes(grok.runNotice));
      assert.match(reply.message, /Show.*spar_start_run/);
      assert.equal(reply.run_id, undefined);
    }
    assert.equal(prompts(), before, 'nothing started');
    // The plan is started after the notice. From then on this connection is told.
    assert.equal((await finish(call, await call('spar_start_run', { plan_id: held[0].plan_id, progress: false }))).status, 'completed');
    assert.equal((await finish(call, await call('spar_run', { ...direct, turns: 1 }))).status, 'completed');
    // Recalled text is something new to tell. So is everything after 30 days.
    const recalled = await call('spar_run', { ...direct, turns: 1, recall: true });
    assert.equal(recalled.status, 'notice_required');
    assert.ok(recalled.notices.some(line => /Recalled text and attached files/.test(line)));
    db.prepare("UPDATE connector_runs SET started = ? WHERE account_id = ? AND started IS NOT NULL").run(new Date(Date.now() - 31 * 86400000).toISOString(), account.id);
    assert.equal((await call('spar_run', { ...direct, turns: 1 })).status, 'notice_required');
  }

  for (const [surface, call] of Object.entries(surfaces)) {
    // The plan says who gets the text, that a search cannot be ruled out, and that usage is unknown.
    const plan = await call('spar_plan_run', { project, task: 'Which lake is blue?', players: ['xai'], turns: 1 });
    assert.ok(plan.notices.includes(grok.runNotice), surface);
    assert.match(grok.runNotice, /Cursor and xAI.*cannot prove that Cursor never searches.*Usage is unknown/);
    assert.deepEqual(plan.web_access, [{ player: 'grok', web: 'none from spar, but Cursor may still search' }]);
    const [disclosed] = plan.disclosures;
    assert.deepEqual(disclosed.billing_details, grok.billingFacts());
    assert.ok(plan.notices.includes(grok.billingNotice()));
    assert.match(disclosed.billing_details.credits, /^promotional/);
    assert.deepEqual([disclosed.player, disclosed.provider, disclosed.via, disclosed.billing, disclosed.web], ['grok', 'xai', 'cursor', 'unknown', true]);
    const run = await finish(call, await call('spar_start_run', { plan_id: plan.plan_id, progress: false }));
    assert.equal(run.status, 'completed', JSON.stringify(run));
    const saved = record(run.run_id);
    const reply = JSON.parse(saved.turns[0].attempts[0].reply);
    assert.deepEqual(reply.args, grok.chatArgs('grok-4.7-medium'));
    assert.deepEqual(reply.files, []);
    assert.match(reply.prompt, /Which lake is blue\?[\s\S]*You have no tools in this run/);
    const [player] = saved.players;
    assert.deepEqual([player.provider, player.surface, player.sign_in, player.cli_version, player.requested_model],
      ['xai', 'cursor-agent', 'cursor', '1.0-made-up', 'grok-4.7-medium']);
    // Nobody can tell whether the plan, credits or extra charges paid, so no record says subscription.
    assert.equal(saved.turns[0].attempts[0].billing, 'unknown');
    assert.deepEqual(saved.turns[0].attempts[0].billing_details, grok.billingFacts());
    assert.doesNotMatch(JSON.stringify([run.billing, disclosed.billing]), /subscription/);
    assert.ok(!JSON.stringify([plan, saved.players]).includes(temp), 'no path reaches the app');

    const asked = await finish(call, await call('spar_consult', { ...question, player: 'grok:cursor-grok-test', progress: false, wait_seconds: 0 }));
    assert.equal(JSON.parse(record(asked.run_id).turns[0].attempts[0].reply).args.at(-1), 'cursor-grok-test');
    const missing = await finish(call, await call('spar_consult', { ...question, player: 'grok:grok-missing', progress: false, wait_seconds: 0 }));
    assert.equal(record(missing.run_id).outcome.error_code, 'model_unavailable');
    assert.match(JSON.stringify(missing), /Choose a listed Grok model: cursor-grok-test, grok-4\.7-medium/);

    for (const [name, args] of [['spar_run', { project, task: 'Question', players: ['grok', 'claude'], web: false }], ['spar_consult', { ...question, web: false }]]) {
      await assert.rejects(call(name, args), /cannot prove that web search stays off/);
    }
    const offline = stored(surface, { task: 'Question', players: ['grok'], turns: 1, web: false, web_disabled: true, player_web: [true], routes: [null] });
    await assert.rejects(call('spar_start_run', { plan_id: offline }), /cannot prove that web search stays off/);
    const online = await call('spar_plan_run', { project, task: 'Question', players: ['grok'], turns: 1, web: true });
    assert.ok(online.notices.some(line => /spar gives Grok no search tools/.test(line)));

    // With another player: both answer, and the closing turn reads Grok's answer as quoted data.
    const pair = await finish(call, await call('spar_run', { project, task: 'Name a lake', players: ['grok', 'claude'], mode: 'relay', turns: 2, recall: false, wait_seconds: 0, progress: false }));
    assert.equal(pair.status, 'completed', JSON.stringify(pair));
    assert.match(fs.readFileSync(seen, 'utf8'), /Name a lake/);
    assert.match(fs.readFileSync(seen, 'utf8'), /You have no tools in this run/);
    const fast = await finish(call, await call('spar_run', { project, task: 'Name a lake', players: ['claude', 'grok'], recall: false, wait_seconds: 0, progress: false }));
    assert.equal(fast.status, 'completed', JSON.stringify(fast));

    // A failed turn says why in a fixed sentence, without Cursor's output and without a second try.
    for (const [action, reason] of [['errorresult', 'Grok stopped because of quota or billing.'], ['signedout', 'Cursor is signed out.'], ['network', 'Cursor could not connect']]) {
      const failed = await finish(call, await call('spar_consult', { ...question, question: 'act:' + action, recall: false, progress: false, wait_seconds: 0 }));
      const { outcome, turns, warnings } = record(failed.run_id);
      assert.deepEqual([failed.status, outcome.error_code, turns[0].attempts.length], ['error', 'player_failed', 1], action);
      assert.ok(warnings.some(line => line.startsWith(reason)), JSON.stringify(warnings));
      assert.doesNotMatch(JSON.stringify(failed), /made-up-header|Details:|grok-errors/);
      assert.equal(connectorRefusal('grok'), null);
    }
    // A tool start ends the run, keeps no reply and takes the pass away on every surface.
    fs.rmSync(path.join(account, 'leak'), { force: true });
    const breach = await finish(call, await call('spar_consult', { ...question, question: 'act:tool', recall: false, progress: false, wait_seconds: 0 }));
    const { outcome, turns } = record(breach.run_id);
    assert.deepEqual([breach.status, outcome.error_code, turns[0].attempts.length], ['error', 'tool_lockdown', 1]);
    assert.equal(turns[0].attempts[0].reply, undefined);
    assert.doesNotMatch(JSON.stringify(breach), /Details:|grok-errors/);
    await refusedEverywhere(grok.gate);
    pass();

    // Grok plays only when named, so a refusal never offers it, also when it is ready.
    for (const web of [undefined, false]) {
      await assert.rejects(call('spar_run', { project, task: 'Name a lake', players: ['made-up-player'], turns: 1, ...(web === false && { web }) }), error => {
        const [, offered] = /Players that work right now: ([^.]*)\./.exec(error.message) ?? [];
        assert.ok(offered || error.message.includes('No player works right now.'), error.message);
        assert.doesNotMatch(offered ?? '', /grok/i);
        return true;
      });
    }
    // Your local players cannot be read: grok could be one of them, so nothing starts.
    const keys = require('../lib/api-keys'), { inventory } = keys;
    const before = db.prepare('SELECT count(*) AS n FROM connector_runs').get().n;
    keys.inventory = () => { throw new Error('made-up damage'); };
    try {
      for (const player of ['grok', 'xai']) {
        for (const [name, args] of [['spar_plan_run', { project, task: 'Q', players: [player], turns: 1 }], ['spar_run', { project, task: 'Q', players: [player], turns: 1 }], ['spar_consult', { ...question, player }]]) {
          await assert.rejects(call(name, args), error => error.message.includes('cannot tell whether ' + player + ' is one of them') && !error.message.includes('made-up damage'), name);
        }
      }
    } finally { keys.inventory = inventory; }
    assert.equal(db.prepare('SELECT count(*) AS n FROM connector_runs').get().n, before);

    // A cancel ends Cursor and what it started.
    const slow = await call('spar_consult', { ...question, question: 'act:timeout', recall: false, progress: false, wait_seconds: 0 });
    for (let i = 0; i < 200 && !fs.existsSync(path.join(root, '.spar/grok.lock')); i++) await new Promise(resolve => setTimeout(resolve, 50));
    await call('spar_cancel_run', { run_id: slow.run_id });
    assert.equal((await finish(call, slow)).status, 'cancelled');
    assert.equal(connectorRefusal('grok'), null);
    assert.ok(!fs.readdirSync(path.join(root, '.spar')).some(name => name.startsWith('grok-turn-')));

    const { items, suggested_players } = await call('spar_list_players', { project, limit: 100 });
    const listed = items.find(item => item.id === 'grok');
    assert.deepEqual([listed.available, listed.provider, listed.aliases], [true, 'xai', ['xai']]);
    assert.match(listed.usage, /unknown/i);
    assert.deepEqual(listed.billing_details, grok.billingFacts());
    assert.ok(!suggested_players.includes('grok'));
  }

  // Project files and recalled text, in a chat app and on a phone with access to the project.
  {
    const { randomUUID } = require('node:crypto');
    const { addFolder, scanFiles } = require('../lib/hub/files');
    const { createTools } = require('../lib/hub/mcp-tools');
    const shared = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spar-grok-files-')));
    try {
      const password = 'password: "hunter2x"';
      for (const [name, text] of [['clean.txt', 'The lake is blue.'], ['keys.txt', 'made-up ' + password], ['long.txt', 'made-up password: "Tulip-River-88"'], ['mcp.json', '{"made-up": 1}']]) fs.writeFileSync(path.join(shared, name), text);
      const folder = addFolder(db, project, shared);
      // An ordinary name in a shared folder that is itself a place for secrets.
      const cloud = path.join(shared, '.aws');
      fs.mkdirSync(cloud);
      fs.writeFileSync(path.join(cloud, 'settings.txt'), 'region = made-up');
      const cloudFolder = addFolder(db, project, cloud);
      scanFiles(db, project);
      const stamp = new Date().toISOString();
      db.prepare(`INSERT INTO memory_entries (id, scope, project_id, kind, status, content, created_at, updated_at)
        VALUES (?, 'project', ?, 'fact', 'verified', ?, ?, ?)`).run(randomUUID(), project, 'Marble Finch is a boat, its ' + password, stamp, stamp);
      const last = path.join(account, 'last.json');
      for (const kind of ['chat app', 'phone']) {
        const who = { id: addAccount(db, kind === 'phone' ? 'remote' : 'claude', 'Files ' + kind), provider: kind === 'phone' ? 'remote' : 'claude', label: 'Files ' + kind };
        db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(who.id, project, runScope);
        require('../lib/hub/store').grant(db, who.id, project);
        const own = createTools(db, who, { local: true, connector: {} });
        const call = kind === 'phone' ? phoneCaller(db, { id: who.id, last_used: stamp }, 'PRIVATE') : async (name, args) => own.get(name).run(args);
        const start = async options => {
          const plan = await call('spar_plan_run', { project, task: 'act:keep Which lake is blue?', players: ['grok'], turns: 1, recall: false, ...options });
          return finish(call, await call('spar_start_run', { plan_id: plan.plan_id, progress: false }));
        };
        const started = prompts();
        for (const [name, reason] of [['keys.txt', /not sent to Grok \(via Cursor\): keys\.txt holds something that looks like a password or key\. Take it out, or ask without Grok/],
          ['mcp.json', /by its name, mcp\.json can hold secrets/]]) {
          fs.rmSync(last, { force: true });
          await assert.rejects(start({ files: ['clean.txt', name], folder_id: folder.id }), reason, kind);
          assert.equal(fs.existsSync(last), false, 'no request reached Cursor');
        }
        fs.rmSync(last, { force: true });
        await assert.rejects(start({ files: ['settings.txt'], folder_id: cloudFolder.id }), /by where it is kept \(\.aws\), settings\.txt can hold secrets\. Take it out, move it to another folder/, kind);
        // With another player in the run nobody is asked, not only Grok.
        fs.rmSync(seen, { force: true });
        for (const players of [['claude', 'grok'], ['grok', 'claude']]) {
          for (const options of [{ mode: 'fast', turns: undefined }, { mode: 'relay', turns: 2 }]) {
            await assert.rejects(start({ ...options, players, files: ['keys.txt'], folder_id: folder.id }), /keys\.txt holds something that looks like a password or key/, kind);
          }
        }
        assert.deepEqual([fs.existsSync(last), fs.existsSync(seen)], [false, false]);
        assert.equal(prompts(), started);
        assert.equal((await start({ files: ['clean.txt'], folder_id: folder.id })).status, 'completed');
        assert.match(JSON.parse(fs.readFileSync(last, 'utf8')).prompt, /The lake is blue\./);
        // A memory saved with a password in it stops the run. Masked, it goes along.
        const memory = secret => db.prepare("UPDATE memory_entries SET content = ? WHERE content LIKE 'Marble Finch%'").run('Marble Finch is a boat, its password: "' + secret + '"');
        fs.rmSync(last, { force: true });
        await assert.rejects(start({ recall: true, task: 'act:keep What is Marble Finch?' }), /the recalled text holds something that looks like a password or key\. Take it out, turn recall off, or ask without Grok/, kind);
        assert.equal(fs.existsSync(last), false);
        // Masked because it follows a password label, also when it only names a workflow secret.
        memory('${{ secrets.MADE_UP }}');
        await assert.rejects(start({ recall: true, task: 'act:keep What is Marble Finch?' }), /the recalled text holds something that looks like a password or key/, kind);
        assert.equal(fs.existsSync(last), false);
        memory('[redacted]');
        assert.equal((await start({ recall: true, task: 'act:keep What is Marble Finch?' })).status, 'completed');
        const { prompt } = JSON.parse(fs.readFileSync(last, 'utf8'));
        assert.match(prompt, /Marble Finch is a boat, its password: .*\[redacted\]/);
        assert.doesNotMatch(prompt, /hunter2x/);
        memory('hunter2x');
        // The person's own words: a chat app is told to keep keys out of the chat, whoever would answer.
        fs.rmSync(last, { force: true });
        for (const players of [['grok'], ['claude']]) await assert.rejects(start({ players, task: 'act:keep Is ' + password + ' a good one?' }), /Keep API keys out of chat/, kind);
        assert.equal(fs.existsSync(last), false);
        // Another player gets the file as before, masked.
        fs.rmSync(last, { force: true });
        assert.equal((await start({ players: ['claude'], files: ['long.txt'], folder_id: folder.id })).status, 'completed');
        assert.match(fs.readFileSync(seen, 'utf8'), /made-up password: .*\[redacted\]/);
        assert.doesNotMatch(fs.readFileSync(seen, 'utf8'), /Tulip-River/);
      }
    } finally { fs.rmSync(shared, { recursive: true, force: true }); }
  }

  // A reply cut to size drops other notices first, never one that counts as told.
  {
    const { trimMessages } = require('../lib/hub/run-status');
    const long = { notices: ['a', grok.contextNotice, 'b', grok.runNotice, 'c'], warnings: [] };
    while (trimMessages(long));
    assert.deepEqual(long.notices, [grok.contextNotice, grok.runNotice]);
  }

  // A current probe pass does not make Grok a player with no tools: refused on every way in, before Cursor starts.
  {
    const noTools = /^Grok cannot be held to no tools .*another player.*without --no-tools or tools: false\./;
    const runner = require('../lib/run'), { runCli } = runner;
    let cursorStarts = 0;
    runner.runCli = (name, ...rest) => { if (name === 'cursor-agent') cursorStarts++; return runCli(name, ...rest); };
    const begun = prompts();
    for (const [surface, call] of Object.entries(surfaces)) {
      for (const player of ['grok', 'xai', 'grok:cursor-grok-test']) {
        const plan = { project, task: 'Name a lake', players: [player], turns: 1, tools: false };
        for (const [name, args] of [['spar_plan_run', plan], ['spar_run', plan], ['spar_consult', { ...question, player, tools: false }]]) {
          await assert.rejects(call(name, args), error => noTools.test(error.message), surface + ' ' + name + ' ' + player);
        }
      }
      for (const extra of [{ players: ['claude', 'grok'] }, { players: ['grok'], solo: true }, { players: ['grok'], web: false }]) {
        await assert.rejects(call('spar_run', { project, task: 'Name a lake', recall: false, tools: false, ...extra }),
          error => noTools.test(error.message), surface + JSON.stringify(extra));
      }
      // A saved plan that asks for both is not started either.
      const id = stored(surface, { task: 'Question', players: ['grok'], turns: 1, tools: false, web: false, player_web: [true], routes: [null] });
      await assert.rejects(call('spar_start_run', { plan_id: id }), error => noTools.test(error.message), surface);
      assert.equal(db.prepare('SELECT started FROM connector_runs WHERE id = ?').get(id).started, null);
      // Picking on its own, spar never takes Grok: not even here, where it is the only second player there is.
      await assert.rejects(call('spar_plan_run', { project, task: 'Name a lake', recall: false, tools: false }),
        /Two available players[\s\S]*skipped: grok, requires an explicit selection/);
    }
    // Nor does Grok as the owner's always-player, which is left out and said so.
    assert.equal(cli('runs', 'always-player', 'grok').status, 0);
    const without = await surfaces['chat app']('spar_plan_run', { project, task: 'Name a lake', players: ['claude:made-up-one', 'claude:made-up-two'], turns: 3, recall: false, tools: false });
    assert.ok(without.disclosures.length && without.disclosures.every(item => !item.player.startsWith('grok')), JSON.stringify(without));
    assert.ok(without.notices.includes('Always-player grok was not added: Grok cannot be held to no tools.'), JSON.stringify(without.notices));
    cli('runs', 'always-player', 'off');
    // A stored mixed plan under a weekly cap: refused before the cap makes spar ask Claude who is signed in.
    const usage = require('../lib/usage');
    usage.claudeAccount('claude', require('./fixtures/player-usage.json').signIn);
    usage.createUsage({ home: root }).observe('claude', { type: 'rate_limit_event', rate_limit_info: {
      status: 'allowed', unifiedWindows: { seven_day: { utilization: 0.9, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } } });
    for (const [surface, call] of Object.entries(surfaces)) {
      const mixed = { task: 'Question', players: ['claude', 'grok'], web: false, player_web: [false, true], routes: [null, null] };
      fs.rmSync(signIns, { force: true });
      const locked = stored(surface, { ...mixed, tools: false });
      await assert.rejects(call('spar_start_run', { plan_id: locked }), error => noTools.test(error.message), surface);
      assert.equal(fs.existsSync(signIns), false, surface + ': no sign-in check');
      assert.equal(db.prepare('SELECT started FROM connector_runs WHERE id = ?').get(locked).started, null);
      // The same plan with tools is asked about first, so the cap and the note above do work.
      const open = stored(surface, { ...mixed, web_disabled: true });
      await assert.rejects(call('spar_start_run', { plan_id: open }), /cannot prove that web search stays off/);
      assert.equal(fs.existsSync(signIns), true, surface + ': the cap asks who is signed in');
    }
    fs.rmSync(path.join(root, '.spar/usage.json'), { force: true });
    assert.equal(cursorStarts, 0, 'no refusal started Cursor');
    // Below every check: the seats themselves send nothing when a turn asks for no tools.
    const seat = grok.connectorPlayer();
    assert.throws(() => seat.play({ prompt: 'x', connector: true, noTools: true }), error => noTools.test(error.message));
    await assert.rejects((await grok.prepare(undefined, {})).play({ prompt: 'x', noTools: true }), error => noTools.test(error.message));
    assert.equal(prompts(), begun, 'nothing started');
    runner.runCli = runCli;
  }

  // A Grok that gets no turn: nothing of it starts, no notice, and web off is no reason to refuse. Alone it answers once.
  const runner = require('../lib/run'), { runCli } = runner;
  let cursorStarts = 0;
  runner.runCli = (name, ...rest) => { if (name === 'cursor-agent') cursorStarts++; return runCli(name, ...rest); };
  for (const [surface, call] of Object.entries(surfaces)) {
    const last = path.join(account, 'last.json');
    fs.rmSync(last, { force: true });
    cursorStarts = 0;
    const idle = await call('spar_plan_run', { project, task: 'act:keep Name a lake', players: ['claude', 'grok'], mode: 'relay', turns: 1, web: false, recall: false });
    assert.ok(!idle.notices.includes(grok.runNotice), surface);
    assert.ok(idle.warnings.some(line => /will not speak, so they were not checked: grok/.test(line)), JSON.stringify(idle.warnings));
    const quiet = await finish(call, await call('spar_start_run', { plan_id: idle.plan_id, progress: false }));
    assert.equal(quiet.status, 'completed', JSON.stringify(quiet));
    assert.deepEqual([cursorStarts, fs.existsSync(last)], [0, false], 'Cursor was not started');
    const solo = await call('spar_plan_run', { project, task: 'act:keep Name a lake', players: ['grok'], solo: true, recall: false });
    assert.ok(solo.notices.includes(grok.runNotice), surface);
    const alone = await finish(call, await call('spar_start_run', { plan_id: solo.plan_id, progress: false }));
    assert.equal(alone.status, 'completed', JSON.stringify(alone));
    assert.match(JSON.parse(fs.readFileSync(last, 'utf8')).prompt, /Name a lake/);
    assert.ok(cursorStarts > 0, 'the count sees Cursor start');
  }
  runner.runCli = runCli;

  // The owner can add Grok to every run. spar alone never picks it.
  const added = cli('runs', 'always-player', 'grok');
  assert.equal(added.status, 0, added.output);
  assert.match(added.output, /Apps that share one label share the answer/);
  const always = await surfaces['chat app']('spar_plan_run', { project, task: 'Name a lake', recall: false });
  assert.deepEqual(always.disclosures.map(item => item.player).sort(), ['claude', 'grok']);
  assert.ok(always.notices.includes(grok.runNotice));
  // With web off Grok stays out, and without it one player is too few for an automatic run.
  await assert.rejects(surfaces['chat app']('spar_plan_run', { project, task: 'Name a lake', recall: false, web: false }), /Always-player grok is unavailable/);
  cli('runs', 'always-player', 'off');
  const doctor = cli('doctor').output;
  assert.match(doctor, /Grok \(via Cursor\): installed, signed in and probed for this version/);
  assert.match(doctor, /Recorded Grok extra charges as off\. Confirmation expires/);
  assert.ok(doctor.includes(grok.billingNotice()), doctor);
  assert.match(doctor, /Apps that share one label share the answer/);
  const key = cli('runs', 'enable-api', 'grok', 'provider', '1');
  assert.notEqual(key.status, 0);
  assert.ok(key.output.includes(grok.keyRefusal));
  assert.ok(!fs.existsSync(escaped), 'Cursor never starts outside the sandbox');
  db.close();
}

test().then(() => console.log('Grok connector tests passed'), error => { console.error(error); process.exitCode = 1; });
