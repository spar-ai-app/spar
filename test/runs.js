'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { createInterface } = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');
const { openHub, addAccount, addProject, grant } = require('../lib/hub/store');
const { initialize, runScope, historyScope } = require('../lib/hub/runs');

module.exports = async function testRuns(ok) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-runs-'));
  const database = path.join(root, 'hub');
  const hold = path.join(root, 'hold');
  const secret = 'sk-connectorFixtureSecret123456789';
  const env = { ...process.env, HOME: root, USERPROFILE: root, SPAR_HUB_DIR: database,
    FAKE_STATE: root, FAKE_CONNECTOR_HOLD_FILE: hold, OPENAI_API_KEY: secret, FAKE_CLAUDE_AUTH_METHOD: 'claude.ai',
    CLAUDE_CONFIG_DIR: path.join(root, 'claude'), CODEX_HOME: path.join(root, 'codex'),
    PATH: path.join(__dirname, 'fakes', 'bin') + path.delimiter + process.env.PATH };
  const db = openHub(database);
  const project = addProject(db, 'Test project', 'PRIVATE PROJECT TEXT');
  const account = addAccount(db, 'test', 'Caller');
  const stranger = addAccount(db, 'test', 'Stranger');
  grant(db, account, project);
  initialize(db);
  const children = [];
  const cli = path.join(__dirname, '..', 'bin', 'spar.js');
  const startClient = label => {
    const child = spawn(process.execPath, [...process.execArgv.filter(arg => arg === '--experimental-sqlite'), '--require', require.resolve('./fakes/connector-notification'), cli, 'mcp', '--as', label], { env });
    const closed = new Promise(resolve => child.once('close', resolve));
    children.push({ child, closed });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let id = 0;
    async function request(method, params) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
      const line = await lines.next();
      assert.equal(line.done, false);
      const reply = JSON.parse(line.value);
      assert.equal(reply.id, id);
      assert.ok(reply.result);
      return reply.result;
    }
    async function tool(name, args) {
      const result = await request('tools/call', { name: 'spar_' + name, arguments: args });
      const text = result.content[0].text;
      assert.ok(!text.includes(secret));
      return result.isError ? { error: text } : JSON.parse(text);
    }
    return { child, closed, request, tool };
  };
  const until = async (tool, id, status) => {
    for (let tries = 0; tries < 100; tries++) {
      const result = await tool('get_run', { run_id: id });
      if (result.status === status) return;
      assert.equal(result.status, 'running', JSON.stringify(result));
      await delay(30);
    }
    assert.fail('Run did not reach ' + status);
  };
  try {
    const { request, tool, child, closed } = startClient('Caller');
    const init = { protocolVersion: '2025-11-25' };
    assert.match((await request('initialize', init)).instructions, /spar_save_conversation/);
    const params = { project, task: 'Answer this ' + secret, players: ['claude', 'codex'], turns: 2 };
    assert.match((await tool('plan_run', params)).error, /permission denied/);
    db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, project, runScope);
    const players = await tool('list_players', { project });
    assert.equal(players.total, 3);
    assert.ok(players.items.some(item => item.provider === 'google'));
    const page = await tool('list_projects', { offset: 1, limit: 1 });
    assert.deepEqual(page, { items: [], total: 1, has_more: false });
    assert.match((await tool('plan_run', { ...params, turns: 7 })).error, /Invalid value/);
    assert.match((await tool('plan_run', { ...params, task: 'z'.repeat(4097) })).error, /Invalid value/);
    assert.match((await tool('plan_run', { ...params, players: ['openrouter:test/model'] })).error, /one for a single turn/);
    assert.match((await tool('plan_run', { ...params, turns: 1, players: ['openrouter:test/model'] })).error, /Player unavailable/);
    const plan = await tool('plan_run', params);
    assert.equal(plan.disclosures[0].first_prompt, 'Answer this [redacted]');
    assert.equal(plan.disclosures[1].provider, 'openai');
    assert.match((await tool('start_run', { plan_id: plan.plan_id, task: 'replacement' })).error, /Unknown tool argument/);
    db.exec("INSERT INTO connector_run_settings VALUES ('paused')");
    assert.match((await tool('start_run', { plan_id: plan.plan_id })).error, /paused/);
    db.exec("DELETE FROM connector_run_settings; INSERT INTO connector_run_settings VALUES ('approval')");
    assert.equal((await tool('start_run', { plan_id: plan.plan_id })).status, 'approval_required');
    db.prepare('UPDATE connector_runs SET approved = 1 WHERE id = ?').run(plan.plan_id);
    const competing = await tool('plan_run', params);
    db.prepare('UPDATE connector_runs SET approved = 1 WHERE id = ?').run(competing.plan_id);
    assert.equal((await tool('start_run', { plan_id: plan.plan_id })).status, 'running');
    assert.match((await tool('start_run', { plan_id: competing.plan_id })).error, /Another connector run is active/);
    await until(tool, plan.plan_id, 'completed');
    assert.equal((await tool('start_run', { plan_id: plan.plan_id })).already_started, true);
    if (process.platform === 'darwin') {
      const notices = fs.readFileSync(path.join(root, 'notice.log'), 'utf8').trim().split('\n');
      assert.equal(notices.length, 1);
      assert.match(notices[0], /A connector run started/);
      assert.doesNotMatch(notices[0], /Answer this/);
    }
    const args = fs.readFileSync(path.join(root, 'args.log'), 'utf8');
    assert.match(args, /--strict-mcp-config/);
    assert.match(args, /features.shell_tool=false/);
    assert.doesNotMatch(args, /workspace-write|--dangerously-skip-permissions/);
    const result = await tool('get_run_result', { run_id: plan.plan_id });
    assert.equal(result.status, 'completed');
    assert.match(result.label, /Untrusted quoted/);
    assert.equal(result.billing, 'subscription');
    const history = db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(plan.plan_id);
    assert.ok(!history.raw_json.includes(secret));
    const flags = process.execArgv.filter(arg => arg === '--experimental-sqlite');
    const audit = spawnSync(process.execPath, [...flags, cli, 'runs', 'audit', plan.plan_id], { env, encoding: 'utf8' });
    assert.equal(audit.status, 0, audit.stderr);
    assert.ok(!audit.stdout.includes(secret));
    assert.equal(JSON.parse(audit.stdout).match.turns[0].attempts[0].prompt, 'Answer this [redacted]');
    const first = fs.readFileSync(path.join(root, 'prompt-1.md'), 'utf8');
    assert.equal(first, 'Answer this [redacted]');
    assert.doesNotMatch(fs.readFileSync(path.join(root, 'prompt-2.md'), 'utf8'), /PRIVATE PROJECT TEXT/);
    const events = await tool('get_run_events', { run_id: plan.plan_id });
    assert.equal(events.total, 2);
    assert.equal(events.has_more, true);
    const other = startClient('Stranger');
    await other.request('initialize', init);
    db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(stranger, project, runScope);
    assert.match((await other.tool('get_run_result', { run_id: plan.plan_id })).error, /access denied/);
    assert.match((await other.tool('cancel_run', { run_id: plan.plan_id })).error, /access denied/);
    assert.match((await other.tool('start_run', { plan_id: competing.plan_id })).error, /access denied/);

    const conversation = { project, chat_id: 'chat', messages: [{ id: 'one', role: 'user', content: 'Message ' + secret }] };
    assert.match((await tool('save_conversation', conversation)).error, /permission denied/);
    db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, project, historyScope);
    assert.equal((await tool('save_conversation', conversation)).saved, 1);
    assert.equal((await tool('save_conversation', conversation)).saved, 0);
    assert.ok(db.prepare("SELECT content FROM messages WHERE content LIKE 'Message %'").get().content.endsWith('[redacted]'));

    db.exec('DELETE FROM connector_run_settings');
    const consultation = { project, player: 'codex', question: 'One question' };
    const cancelled = await tool('consult', consultation);
    assert.equal((await tool('cancel_run', { run_id: cancelled.run_id })).cancellation_requested, true);
    await until(tool, cancelled.run_id, 'cancelled');

    let providerPid;
    if (process.platform !== 'win32') fs.writeFileSync(hold, '');
    const interrupted = await tool('consult', consultation);
    if (process.platform !== 'win32') {
      for (let tries = 0; tries < 100 && !providerPid; tries++) {
        providerPid = Number(fs.readFileSync(hold, 'utf8'));
        if (!providerPid) await delay(20);
      }
      assert.ok(providerPid, 'The fake provider started before the server was killed.');
    }
    child.kill('SIGKILL');
    await closed;
    if (providerPid) {
      let active;
      for (let tries = 0; tries < 100; tries++) {
        const status = spawnSync('ps', ['-p', String(providerPid), '-o', 'stat='], { encoding: 'utf8' });
        active = status.status === 0 && !status.stdout.trim().startsWith('Z');
        if (!active) break;
        await delay(20);
      }
      assert.equal(active, false, 'The provider process ended when the MCP server died.');
      fs.unlinkSync(hold);
    }
    assert.match((await other.tool('get_run', { run_id: interrupted.run_id })).error, /access denied/);
    const replacement = startClient('Caller');
    await replacement.request('initialize', init);
    assert.equal((await replacement.tool('get_run', { run_id: interrupted.run_id })).status, 'interrupted');
    db.prepare('UPDATE connector_runs SET started = ? WHERE started IS NOT NULL').run(new Date().toISOString());
    const seed = db.prepare('INSERT INTO connector_runs (id, account_id, project_id, plan, created, started) VALUES (?, ?, ?, ?, ?, ?)');
    for (let i = 0; i < 20; i++) seed.run('limit-' + i, account, project, '{}', new Date().toISOString(), new Date().toISOString());
    assert.match((await replacement.tool('consult', consultation)).error, /Daily connector run limit/);
    const { startMatch, saveMatch, matchDetails } = require('../lib/hub/matches');
    const { fileArtifact } = require('../lib/hub/artifacts');
    const made = fileArtifact(path.join(root, 'result.md'), Buffer.from('# Searchable artifact'), true);
    assert.equal(fileArtifact(path.join(root, '.env'), Buffer.from(secret)), null);
    assert.equal(fileArtifact(path.join(root, 'build', 'secrets.txt'), Buffer.from(secret), true), null);
    for (let i = 0; i < 2; i++) {
      const record = startMatch({ left: 'claude', right: 'codex', files: [], turns: 1, models: {}, efforts: {} }, 'Artifacts', false);
      record.artifacts = [made, fileArtifact(path.join(root, 'src.js'), Buffer.from('const key = "' + secret + '";'), true)];
      saveMatch(db, record);
      const row = db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(record.id);
      assert.equal(matchDetails(db, row).artifacts.length, 2);
    }
    assert.equal(db.prepare('SELECT count(*) AS count FROM artifact_blobs').get().count, 1);
    assert.equal(db.prepare("SELECT count(*) AS count FROM messages_fts WHERE messages_fts MATCH 'Searchable'").get().count, 2);
    assert.ok(db.prepare("SELECT content FROM messages WHERE content LIKE 'const key%'").get().content.includes('[redacted]'));

    const { checkConnectorKey, makePlayer } = require('../lib/openrouter');
    const originalFetch = global.fetch;
    const keyVar = 'SPAR_CONNECTOR_OPENROUTER_API_KEY';
    const originalKey = process.env[keyVar];
    process.env[keyVar] = secret;
    let limit = null;
    try {
      global.fetch = async (url, options) => {
        assert.equal(options.redirect, 'error');
        assert.equal(options.headers.authorization, 'Bearer ' + secret);
        if (url.endsWith('/key')) {
          assert.equal(url, 'https://openrouter.ai/api/v1/key');
          return Response.json({ data: { limit, is_management_key: false, include_byok_in_limit: true,
            limit_remaining: 1, limit_reset: null } });
        }
        assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
        assert.deepEqual(JSON.parse(options.body).provider, { only: ['test-provider'], allow_fallbacks: false });
        return new Response('data: {"choices":[{"delta":{"content":"Api answer"}}],"usage":{"cost":0.01}}\n');
      };
      assert.equal(await checkConnectorKey(2), false);
      limit = 3;
      assert.equal(await checkConnectorKey(2), false);
      limit = 1;
      assert.equal(await checkConnectorKey(2), true);
      assert.equal((await makePlayer('test/model').play({ prompt: 'Question', connectorRoute: 'test-provider' })).cost, 0.01);
    } finally {
      global.fetch = originalFetch;
      if (originalKey === undefined) delete process.env[keyVar];
      else process.env[keyVar] = originalKey;
    }
    if (process.platform !== 'win32') {
      const autocapture = spawnSync(process.execPath, [...flags, '-e', `
        const assert = require('node:assert/strict');
        const fs = require('node:fs');
        const path = require('node:path');
        const cp = require('node:child_process');
        Object.defineProperty(process, 'platform', { value: 'darwin' });
        let loaded = false;
        cp.spawnSync = (file, [action, domain, plist]) => {
          assert.equal(file, '/bin/launchctl');
          assert.match(domain, /^gui\\//);
          if (action === 'print') return { status: loaded ? 0 : 1 };
          if (action === 'bootstrap') {
            const xml = fs.readFileSync(plist, 'utf8');
            assert.match(xml, /<key>StartInterval<\\/key><integer>300<\\/integer>/);
            assert.match(xml, /<string>tick<\\/string>/);
            loaded = true;
          } else if (action === 'bootout') loaded = false;
          else assert.fail(action);
          return { status: 0 };
        };
        const { autocapture, captureTick } = require('./lib/hub/autocapture');
        assert.equal(autocapture('on').enabled, true);
        assert.equal(autocapture('status').installed, true);
        assert.equal(autocapture('off').enabled, false);
        assert.equal(autocapture('status').installed, false);
        const commands = [];
        assert.equal(captureTick(args => { commands.push(args); }), 0);
        assert.deepEqual(commands.map(args => args[2]), ['claude-code', 'codex']);
      `], { cwd: path.dirname(path.dirname(cli)), env, encoding: 'utf8' });
      assert.equal(autocapture.status, 0, autocapture.stderr);
    }
    ok('Connector stdio grants, immutable plans, approval, redaction, pagination, cancellation, daily limits and restart recovery');
  } finally {
    for (const { child, closed } of children) { child.stdin.end(); await closed; }
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
};
