'use strict';

const { spawnSync } = require('node:child_process');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openHub, sqlite, addAccount, addProject, grant } = require('../lib/hub/store');
const { exportCanonical, deleteConversation } = require('../lib/hub/owner');
const { importCanonical } = require('../lib/hub/import');
const { createHash } = require('node:crypto');
const { createTools } = require('../lib/hub/mcp-tools');
const { callTool } = require('../lib/hub/mcp');

module.exports = function testMatchHistory(run, ok) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-match-history-'));
  const hub = path.join(home, '.spar', 'hub');
  const pending = path.join(home, '.spar', 'history-pending');
  const secret = 'synthetic-secret-for-history-test';
  const env = { HOME: home, USERPROFILE: home, SPAR_HUB_DIR: hub, OPENAI_API_KEY: secret, FAKE_HISTORY_METADATA: '1', CODEX_HOME: path.join(home, 'codex'), FAKE_HISTORY_ROLLOUT: '1' };
  const play = (args, options = {}) => run(['--auto', ...args], { ...options, history: true, env: { ...env, ...options.env } });
  const command = (args, options = {}) => run(args, { ...options, env: { ...env, ...options.env } });
  const json = result => { assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout); };
  const rows = (db, statement, ...params) => db.prepare(statement).all(...params);
  const matches = db => rows(db, 'SELECT raw_json FROM matches ORDER BY rowid').map(row => JSON.parse(row.raw_json));
  const turns = (db, id) => rows(db, `SELECT m.raw_json FROM messages m JOIN conversation_segments s ON s.id = m.segment_id
    WHERE s.conversation_id = ? AND m.raw_json IS NOT NULL ORDER BY m.position`, id).map(row => JSON.parse(row.raw_json));

  function isolated(body, extra = {}) {
    const result = spawnSync(process.execPath, ['-e', `
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const path = require('node:path');
      const hub = process.env.SPAR_HUB_DIR;
      const pending = path.join(process.env.HOME, '.spar', 'history-pending');
      ${body}
    `], { cwd: path.join(__dirname, '..'), env: { ...process.env, ...env, ...extra }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }

  try {
    const skipped = play(['--no-history', '--turns', '1', 'skip']);
    assert.equal(skipped.status, 0, skipped.stderr);
    assert.ok(!fs.existsSync(path.dirname(hub)));
    ok('--no-history leaves both the hub and pending history absent');

    const reviewHub = path.join(home, 'review-hub');
    const credentials = [
      ...['ghp_', 'gho_', 'ghs_', 'ghr_', 'github_pat_', 'sk-proj-', 'sk-ant-api03-'].map(prefix => prefix + 'Ab3'.repeat(14)),
      'xoxb-1234567890-9876543210-demoToken',
      'AKIA' + 'AB12'.repeat(4), 'ASIA' + 'CD34'.repeat(4),
      'AIza' + 'Ab3'.repeat(11) + 'XY',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJkZW1vIn0.' + 'Ab3'.repeat(12),
      'Bearer ' + 'Ab3/'.repeat(5) + '==. Keep this sentence.',
      '-----BEGIN OPENSSH PRIVATE KEY-----\n' + 'Ab3='.repeat(12) + '\n-----END OPENSSH PRIVATE KEY-----',
      'postgres://demo:synth-pass@localhost/db',
      'AWS_SECRET_ACCESS_KEY=' + 'Ab3/'.repeat(10),
      'TOKEN=' + '3'.repeat(32),
      'DEMO_PASSWORD: "Synth3tic!Pass"',
      'export SERVICE_API_KEY=' + 'Ab3'.repeat(8),
      'DEMO_TOKEN: ' + 'Ab3'.repeat(8) + ' # keep this comment',
      'LOCAL_PRIVATE_KEY=' + 'a'.repeat(32),
    ];
    const structured = JSON.stringify({
      Credentials: { SecretAccessKey: 'Ab3/'.repeat(10), SessionToken: 'Ab3/'.repeat(16) },
      authorization: 'Custom Ab3-custom', cookie: 'sid=Ab3-cookie', input_tokens: 1200,
      pathToken: '/tmp/production2024/token.json', tokenReader: 'config.productionPassword2024',
    });
    credentials.push(...['Basic', 'Token', 'ApiKey', 'Bearer', 'Custom'].map(scheme =>
      'Authorization: ' + scheme + ' Ab3-header'));
    credentials.push('Cookie: sid=Ab3-cookie; other=Ab3-second',
      'Set-Cookie: sid=Ab3-cookie; Path=/; HttpOnly',
      '  session_token: Ab3YamlCredential2026== # keep YAML comment',
      "const data = { clientCredential:\n  'Ab3JsCredential2026', usage: 12 };");
    const plain = 'MY_TOKEN: ordinary prose\nMAX_TOKEN=32000\nAPI_KEY=process.env.API_KEY\n' +
      'PRIVATE_KEY = getPrivateKey()\nPASSWORD = config.productionPassword2024\nCACHE_SECRET = undefined\nTOKEN = "readable settings"\n' +
      'Use https://docs.example.com/foo and leave https://user@example.com alone.\n' +
      'https://docs.example.com:443?user=demo@example.com\n' +
      'const config = { password: productionPassword2024, tokenPath: "/tmp/production2024/token.json" };';
    const content = [...credentials, plain, structured].join('\n');
    isolated(`
      const { startMatch, recordMatch } = require('./lib/hub/matches');
      const { openHub } = require('./lib/hub/store');
      const record = startMatch({ files: [], left: 'claude', right: 'codex', models: {}, efforts: {} }, 'synthetic review', false);
      const content = ${JSON.stringify(content)};
      record.turns.push({ side: 'left', attempts: [{ prompt: 'Attachment:\\n' + content, reply: content,
        started_at: record.started_at, ended_at: record.started_at }] });
      const clean = value => {
        for (const credential of ${JSON.stringify(credentials)}) {
          assert.ok(!value.includes(credential), 'credential survived');
        }
        assert.ok(value.includes(${JSON.stringify(plain)}));
        assert.ok(value.includes('postgres://[redacted]@localhost/db'));
        assert.ok(value.includes('# keep this comment'));
        assert.ok(value.includes('[redacted]. Keep this sentence.'));
        assert.deepEqual(JSON.parse(value.split('\\n').at(-1)), {
          Credentials: { SecretAccessKey: '[redacted]', SessionToken: '[redacted]' },
          authorization: '[redacted]', cookie: '[redacted]', input_tokens: 1200,
          pathToken: '/tmp/production2024/token.json', tokenReader: 'config.productionPassword2024',
        });
        assert.doesNotMatch(value, /Ab3|synth-pass|Synth3tic|\\[redacted\\]==/);
      };
      fs.mkdirSync(hub, { mode: 0o700 });
      fs.writeFileSync(path.join(hub, 'synthetic.json'), '{}');
      record.ended_at = record.started_at;
      record.structured = ${JSON.stringify(String.raw`{"client\u0054oken":"Ab3SyntheticCredential2026","input_tokens":1200}`)};
      const queued = recordMatch(record).pending;
      const snapshot = JSON.parse(fs.readFileSync(queued, 'utf8'));
      assert.deepEqual(JSON.parse(snapshot.structured), { clientToken: '[redacted]', input_tokens: 1200 });
      const attempt = snapshot.turns[0].attempts[0];
      clean(attempt.prompt);
      clean(attempt.reply);
      fs.rmSync(hub, { recursive: true });
      const db = openHub(hub);
      try {
        assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n, 2);
        for (const row of db.prepare('SELECT content FROM messages').all()) clean(row.content);
        for (const row of db.prepare('SELECT content FROM messages_fts').all()) clean(row.content);
        assert.equal(db.prepare("SELECT count(*) AS n FROM messages_fts WHERE messages_fts MATCH 'Synth3tic'").get().n, 0);
      } finally { db.close(); }
    `, { SPAR_HUB_DIR: reviewHub });
    ok('ledger redacts credential formats in pending snapshots, SQLite messages and FTS while preserving ordinary text');

    const inlineHeaders = `curl -H "Authorization: Basic ZGVtbzp0ZXN0" -H 'authorization: token Ab3-example' https://example.com`;
    const dockerConfig = {
      auths: { 'registry.example.com': { auth: 'ZGVtbzp0ZXN0', identitytoken: 'opaque-registry-token' } },
      defaults: { auth: 'none', authMethod: 'opaque-registry-token' },
    };
    for (const [description, content, expected] of [
      ['inline authorization headers preserve shell quoting', inlineHeaders,
        `curl -H "Authorization: [redacted]" -H 'authorization: [redacted]' https://example.com`],
      ['Docker credentials are redacted without changing other JSON fields', JSON.stringify(dockerConfig),
        JSON.stringify({ ...dockerConfig, auths: {
          'registry.example.com': { auth: '[redacted]', identitytoken: '[redacted]' },
        } })],
    ]) {
      const redactionHome = fs.mkdtempSync(path.join(home, 'redaction-'));
      isolated(`
        const { startMatch, recordMatch } = require('./lib/hub/matches');
        const record = startMatch({ files: [], left: 'claude', right: 'codex', models: {}, efforts: {} },
          ${JSON.stringify(content)}, false);
        record.ended_at = record.started_at;
        fs.mkdirSync(hub, { mode: 0o700 });
        fs.writeFileSync(path.join(hub, 'synthetic.json'), '{}');
        const snapshot = JSON.parse(fs.readFileSync(recordMatch(record).pending, 'utf8'));
        assert.equal(snapshot.task, ${JSON.stringify(expected)});
      `, { HOME: redactionHome, USERPROFILE: redactionHome, SPAR_HUB_DIR: path.join(redactionHome, 'hub') });
      ok(description);
    }

    isolated(`
      const { recordMatch } = require('./lib/hub/matches');
      assert.deepEqual(recordMatch({ get git() { throw new Error('unavailable'); } }), {});
      assert.deepEqual(recordMatch({ circular: 1n }), {});
    `);
    ok('history preparation failures never escape the recorder');

    isolated(`
      const { startMatch, recordMatch } = require('./lib/hub/matches');
      const repo = path.join(process.env.HOME, 'repo');
      fs.mkdirSync(repo);
      for (const dir of [path.join(repo, 'history'), path.join(process.env.HOME, 'temp-history')]) {
        process.env.SPAR_HUB_DIR = dir;
        assert.equal(recordMatch(Object.assign(startMatch({ files: [], code: true, left: 'claude', right: 'codex', models: {}, efforts: {} }, 'test', false), { git: { repo } })).file, undefined);
        assert.equal(fs.existsSync(dir), false);
      }
    `);
    ok('code history refuses hub destinations in the checkout and temp folders');

    const windowsHome = fs.mkdtempSync(path.join(home, 'windows-'));
    isolated(`
      require('./lib/run').IS_WIN = true;
      require('node:os').homedir = () => process.env.HOME;
      require('node:os').userInfo = () => ({ username: 'Tester' });
      const account = 'DEMO' + String.fromCharCode(92) + 'Tester';
      const secured = new Set();
      // Marking a path unsafe stands in for an ACL change. On NTFS that updates the path's change time,
      // which invalidates spar's cached ACL check; these fake paths do not change, so drop the cache instead.
      // Load players lazily: it captures spawnSync when first required, after the stub below.
      const clearWindowsAclCacheForTest = () => require('./lib/players').clearWindowsAclCacheForTest();
      const unsafe = new class extends Set {
        add(value) { clearWindowsAclCacheForTest(); return super.add(value); }
        delete(value) { clearWindowsAclCacheForTest(); return super.delete(value); }
      }();
      require('node:child_process').spawnSync = (file, [dir, ...args]) => {
        if (file.endsWith('whoami.exe')) return { status: 0, stdout: account + '\\r\\n', stderr: '' };
        if (args.length) {
          assert.deepEqual(args.slice(0, 2), ['/inheritance:r', '/grant:r']);
          secured.add(dir);
        }
        const ace = unsafe.has(dir) || !([...secured].some(folder => dir === folder || path.dirname(dir) === folder)) ? 'Everyone:(F)' : account + ':(OI)(CI)(F)';
        return { status: 0, stdout: dir + ' ' + ace + '\\r\\n\\r\\nSuccessfully processed 1 files; Failed processing 0 files\\r\\n', stderr: '' };
      };
      const { startMatch, recordMatch } = require('./lib/hub/matches');
      const record = startMatch({ files: [], left: 'claude', right: 'codex', models: {}, efforts: {} }, 'ACL check', false);
      assert.equal(recordMatch(record).file, path.join(hub, 'spar.db'));
      assert.ok(secured.has(hub));
      for (const suffix of ['', '-wal', '-shm']) {
        const file = path.join(hub, 'spar.db' + suffix);
        if (suffix) fs.writeFileSync(file, 'synthetic sidecar');
        const original = fs.readFileSync(file);
        unsafe.add(file);
        try {
          const refused = recordMatch(record);
          assert.equal(refused.file, undefined, 'accepted unsafe database file ' + suffix);
          assert.equal(refused.aclRefused, true);
          assert.deepEqual(fs.readFileSync(file), original);
        } finally {
          unsafe.delete(file);
          if (suffix) fs.rmSync(file, { force: true });
        }
      }
      unsafe.add(hub);
      const queued = recordMatch(record);
      assert.equal(queued.file, undefined);
      assert.equal(queued.aclRefused, true);
      assert.ok(queued.pending && secured.has(pending));
      const before = fs.readFileSync(queued.pending, 'utf8');
      unsafe.add(queued.pending);
      assert.equal(recordMatch(record).aclRefused, true);
      assert.equal(fs.readFileSync(queued.pending, 'utf8'), before);
      unsafe.delete(hub);
      const recovered = recordMatch({ ...record, id: require('node:crypto').randomUUID() });
      assert.equal(recovered.file, path.join(hub, 'spar.db'));
      assert.equal(recovered.aclRefused, true);
      assert.equal(fs.readFileSync(queued.pending, 'utf8'), before);
      unsafe.delete(queued.pending);
      unsafe.add(hub);
      unsafe.add(pending);
      const refused = recordMatch(record);
      assert.equal(refused.pending, undefined);
      assert.equal(refused.aclRefused, true);
      assert.equal(fs.readFileSync(queued.pending, 'utf8'), before);
      fs.unlinkSync(queued.pending);
    `, { HOME: windowsHome, SPAR_HUB_DIR: path.join(windowsHome, 'hub'), SystemRoot: 'C:/Windows' });
    ok('Windows history verifies existing database, sidecar and pending file ACLs before use');

    const warningStub = path.join(home, 'refuse-acl.cjs');
    fs.writeFileSync(warningStub, `
      const error = () => { throw Object.assign(new Error('ACL refused'), { code: 'SPAR_PRIVATE_ACL' }); };
      require(${JSON.stringify(require.resolve('../lib/hub/store'))}).openHub = error;
      const fs = require('node:fs');
      const mkdir = fs.mkdirSync;
      fs.mkdirSync = (dir, ...args) => String(dir).endsWith('history-pending') ? error() : mkdir(dir, ...args);
    `);
    const warned = play(['--turns', '2', 'ACL warning'], { env: { NODE_OPTIONS: `--require "${warningStub.replace(/\\/g, '/')}"` } });
    assert.equal(warned.status, 0, warned.stderr);
    assert.equal(warned.stderr.match(/Couldn't verify a private Windows ACL/g)?.length, 1);
    assert.doesNotMatch(warned.stderr, /Couldn't record or queue match history/);
    assert.match(warned.stdout, /Version 2 by codex/);

    const material = path.join(home, 'notes.txt');
    fs.writeFileSync(material, `synthetic material: ${credentials[0]}`);
    const chat = play(['--save', '--file', material, '--turns', '2', 'ordinary chat'], { pass: 2, input: 'synthetic pipe' });
    assert.equal(chat.status, 0, chat.stderr);
    assert.match(chat.stderr, /Created the local continuity hub/);
    assert.match(chat.stderr, /Match history [a-f0-9-]+ in /);
    assert.ok(!fs.existsSync(path.join(chat.state, 'spar-matches')));
    const retry = play(['--turns', '3', 'retry'], { env: { FAKE_LOSE: 'claude' } });
    assert.equal(retry.status, 0, retry.stderr);
    assert.doesNotMatch(retry.stderr, /Created the local continuity hub/);
    const failed = play(['--turns', '2', '--use-api-keys', 'failed'], { fail: 'codex' });
    assert.match(failed.stderr, /hit your plan.s usage limit/);
    const refusal = play(['--turns', '1', 'refused'], { env: { FAKE_SIGNED_OUT: 'claude' } });
    assert.equal(refusal.status, 1, refusal.stderr);
    assert.match(refusal.stderr, /isn't signed in/);
    assert.ok(!fs.readFileSync(path.join(hub, 'spar.db')).includes(secret));
    const db = openHub(hub);
    try {
      const [first, retried, problem, refused] = matches(db);
      assert.equal(first.task, 'ordinary chat');
      assert.equal(first.turn_limit, 2);
      assert.equal(first.piped_input, true);
      assert.deepEqual(first.files, ['notes.txt']);
      assert.match(first.host.hostname_hash, /^[a-f0-9]{64}$/);
      assert.equal(first.outcome.stood, 'left');
      assert.deepEqual(first.outcome.score, { left: 0, right: 0 });
      assert.equal(first.outcome.ended_reason, 'agreement');
      assert.deepEqual(first.players.map(player => player.cli_version), ['fake-claude 1.0', 'fake-codex 1.0']);
      const [claude, codex] = turns(db, first.id);
      assert.ok(chat.prompt(1).includes(credentials[0]));
      assert.equal(claude.attempts[0].prompt, chat.prompt(1).replaceAll(credentials[0], '[redacted]'));
      assert.equal(codex.attempts[0].prompt, chat.prompt(2).replaceAll(credentials[0], '[redacted]'));
      assert.match(claude.attempts[0].reply, /Version 1 by claude/);
      assert.equal(claude.attempts[0].provider.session_id, 'sess-claude-1');
      assert.ok(claude.attempts[0].provider.usage);
      assert.ok(claude.attempts[0].provider.model);
      assert.equal(typeof claude.attempts[0].provider.total_cost_usd, 'number');
      assert.equal(codex.attempts[0].provider.thread_id, 'thread-codex-2');
      assert.equal(codex.attempts[0].provider.token_count[0].rate_limits.primary.used_percent, 42);
      assert.equal(codex.attempts[0].provider.model, 'synthetic-codex-model');
      const rolloutUsage = codex.attempts[0].provider.rollout_token_count;
      assert.equal(rolloutUsage.length, 1);
      assert.equal(rolloutUsage[0].rate_limits.secondary.used_percent, 24);
      assert.equal(codex.point, undefined);
      assert.equal(codex.verdict, 'PASS');
      assert.ok(claude.steps.length);
      assert.equal(claude.attempts[0].provenance.prompt, 'spar_observed');
      assert.equal(claude.attempts[0].provenance.model, 'provider_reported');
      assert.equal(claude.attempts[0].provenance.usage, 'provider_reported');
      assert.equal(claude.attempts[0].provenance.cost, 'provider_reported');
      assert.equal(claude.attempts[0].provenance.session_id, 'provider_reported');
      assert.equal(codex.attempts[0].provenance.cost, 'unknown');
      assert.equal(claude.attempts[0].cli_realpath, fs.realpathSync(claude.attempts[0].cli_path));
      const [lost, fresh] = turns(db, retried.id)[2].attempts;
      assert.equal(lost.resumed_session, 'sess-claude-1');
      assert.equal(lost.lost_session, true);
      assert.equal(lost.prompt, retry.prompt(3));
      assert.equal(fresh.resumed_session, null);
      assert.equal(fresh.prompt, retry.prompt(4));
      assert.equal(refused.outcome.refused, true);
      assert.equal(refused.outcome.refusal_reason, 'signed_out:claude');
      assert.deepEqual(turns(db, refused.id), []);
      assert.equal(problem.outcome.ended_reason, 'error');
      assert.match(turns(db, problem.id)[1].attempts[0].error, /\[redacted\]/);
      const archive = path.join(home, 'canonical.jsonl');
      exportCanonical(db, archive);
      assert.ok(!fs.readFileSync(archive).includes(secret));
      const restored = openHub(path.join(home, 'restored'));
      try {
        assert.deepEqual(importCanonical(restored, archive, null, true).problems, []);
        assert.deepEqual(matches(restored), matches(db));
        deleteConversation(restored, first.id);
        assert.equal(matches(restored).length, 3);
      } finally { restored.close(); }
      ok('chat history preserves prompts, replies, usage, retries and errors, with credential exclusion and owner round-trip');

      db.exec('BEGIN IMMEDIATE');
      let locked;
      try { locked = play(['--turns', '1', 'locked hub']); }
      finally { db.exec('ROLLBACK'); }
      assert.equal(locked.status, 0, locked.stderr);
      assert.match(locked.stderr, /Match history queued for import/);
      const files = fs.readdirSync(pending);
      assert.equal(files.length, 1);
      const backlog = JSON.parse(fs.readFileSync(path.join(pending, files[0]), 'utf8'));
      assert.equal(backlog.task, 'locked hub');
      const recovery = play(['--turns', '1', 'recover']);
      assert.equal(recovery.status, 0, recovery.stderr);
      assert.deepEqual(fs.readdirSync(pending), []);
      assert.equal(matches(db).filter(match => match.id === backlog.id).length, 1);
      ok('a locked hub queues one private fallback file and the next match imports it');
    } finally { db.close(); }

    const history = json(command(['history', 'matches']));
    const listed = history.find(row => row.outcome.ended_reason === 'agreement');
    assert.ok(listed);
    assert.equal(listed.mode, 'chat');
    assert.ok(Number.isFinite(Date.parse(listed.started_at)));
    assert.ok(listed.players.every(player => player.id && player.reported_model));
    const detail = json(command(['history', 'match', listed.id]));
    assert.equal(detail.turns.length, 2);
    assert.equal(detail.turns[0].attempts[0].prompt, chat.prompt(1).replaceAll(credentials[0], '[redacted]'));
    assert.equal(detail.turns[0].attempts[0].provenance.model, 'provider_reported');
    ok('owner match listing shows dates, players, observed models and outcomes, and detail shows turns');

    const repo = path.join(home, 'checkout');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    const sharing = openHub(hub);
    try {
      const project = addProject(sharing, 'Synthetic checkout');
      const account = { id: addAccount(sharing, 'remote', 'history-reader') };
      const tools = createTools(sharing, account, { remote: true });
      const invoke = (name, args = {}) => {
        const result = callTool(tools, { name: 'spar_' + name, arguments: args });
        return result.isError ? result : JSON.parse(result.content[0].text);
      };
      sharing.prepare('INSERT INTO capture_mappings VALUES (?, ?, ?)').run(account.id, fs.realpathSync(repo), project);
      grant(sharing, account.id, project);
      const filed = play(['--turns', '1', 'quartzmarker'], { cwd: repo });
      assert.equal(filed.status, 0, filed.stderr);
      const [visible] = invoke('list_conversations').items;
      assert.equal(visible.project_id, project);
      assert.equal(invoke('list_conversations').items.length, 1);
      assert.equal(invoke('get_conversation', { conversation: listed.id }).isError, true);
      assert.deepEqual(invoke('search_history', { query: '"ordinary chat"' }).items, []);
      assert.equal(invoke('search_history', { query: 'quartzmarker' }).items[0].match_id, visible.id);

      const area = sharing.prepare('SELECT id FROM projects WHERE id = ?').get(listed.project_id);
      assert.equal(area.id, 'spar-matches');
      grant(sharing, account.id, area.id);
      assert.ok(invoke('list_conversations').items.some(row => row.match.id === listed.id));
      const read = invoke('get_conversation', { conversation: listed.id, limit: 1 });
      assert.equal(read.match.turns[0].attempts[0].reply, detail.turns[0].attempts[0].reply);
      assert.equal(read.match.next_offset, 1);
      assert.ok(detail.host && detail.players[0].config_dir && detail.turns[0].attempts[0].cli_path);
      assert.equal(read.match.host, undefined);
      for (const item of [...read.match.players, ...read.match.turns[0].attempts]) {
        for (const key of ['cli_path', 'cli_realpath', 'config_dir']) assert.equal(item[key], undefined);
      }
      assert.equal(invoke('get_conversation', { conversation: visible.id }).match.git.repo, undefined);
      assert.equal(detail.turns[0].attempts[0].provenance.resumed_session, 'spar_observed');
      assert.equal(invoke('get_conversation', { conversation: listed.id, limit: 1, offset: 1 }).match.turns[0].sequence, 2);
      assert.ok(invoke('search_history', { query: '"ordinary chat"' }).items.some(row => row.match_id === listed.id));
      const hits = json(command(['history', 'search', '"ordinary chat"', '--as', 'history-reader']));
      assert.ok(hits.some(row => row.match_id === listed.id));
      ok('MCP lists, gets and searches matches with project grants, and denies unfiled matches until granted');

      const prefix = createHash('sha256').update(fs.realpathSync(hub)).digest('hex');
      const staging = path.join(pending, `${prefix}-${listed.id}.jsonl.abandoned.partial`);
      fs.writeFileSync(staging, 'synthetic aborted snapshot', { mode: 0o600 });
      const denied = command(['history', 'match', listed.id, '--delete']);
      assert.equal(denied.status, 2);
      assert.match(denied.stderr, /Confirm deletion/);
      assert.deepEqual(json(command(['history', 'match', listed.id, '--delete', '--confirm'])), { deleted: true });
      assert.equal(invoke('get_conversation', { conversation: listed.id }).isError, true);
      assert.deepEqual(invoke('search_history', { query: '"ordinary chat"' }).items, []);
      assert.deepEqual(turns(sharing, listed.id), []);
      assert.ok(!fs.existsSync(staging));
      assert.ok(!matches(sharing).some(row => row.id === listed.id));
      ok('confirmed owner deletion removes the match, turns and FTS hits');
    } finally { sharing.close(); }

    const stub = path.join(home, 'openrouter.cjs');
    fs.writeFileSync(stub, `global.fetch = async (url, opts) => {
      if (url.endsWith('/key')) return Response.json({ data: { limit: 1, limit_remaining: 1 } });
      if (url.endsWith('/models')) return Response.json({ data: [{ id: 'demo/model',
        pricing: { prompt: '0.000002', completion: '0.00001' }, top_provider: { max_completion_tokens: 32000 } }] });
      if (!url.endsWith('/chat/completions') || !JSON.parse(opts.body).messages.at(-1).content) throw Error('Unexpected request');
      const event = { id: 'gen-fake', model: 'demo/reported', choices: [{ delta: { content: 'It holds up.\\nVERDICT: PASS' } }],
        usage: { prompt_tokens: 7, completion_tokens: 9, cost: 0.001 } };
      return new Response('data: ' + JSON.stringify(event) + '\\n\\ndata: [DONE]\\n\\n');
    };`);
    const router = play(['--right', 'openrouter:demo/model', '--turns', '2', 'router'],
      { env: { NODE_OPTIONS: `--require "${stub.replace(/\\/g, '/')}"`, OPENROUTER_API_KEY: secret } });
    assert.equal(router.status, 0, router.stderr);
    const routed = openHub(hub);
    try {
      const match = matches(routed).at(-1);
      assert.equal(match.players[1].id, 'openrouter:demo/model');
      assert.equal(match.players[1].sign_in, 'api_key');
      const attempt = turns(routed, match.id)[1].attempts[0];
      assert.equal(attempt.provider.model, 'demo/reported');
      assert.equal(attempt.provider.completion_id, 'gen-fake');
      assert.equal(attempt.provider.usage.cost, 0.001);
    } finally { routed.close(); }
    ok('OpenRouter history preserves the requested model, reported model, completion ID and cost');

    // Settings whose names merely look secret (a token limit, a flag) must not blank out history.
    const hangup = path.join(home, 'hangup.cjs');
    fs.writeFileSync(hangup, `global.fetch = async url => {
      if (url.endsWith('/key')) return Response.json({ data: { limit: 1, limit_remaining: 1 } });
      if (url.endsWith('/models')) return Response.json({ data: [{ id: 'demo/model',
        pricing: { prompt: '0.000002', completion: '0.00001' }, top_provider: { max_completion_tokens: 32000 } }] });
      process.emit('SIGHUP');
      return new Promise(() => {});
    };`);
    const closed = play(['--right', 'openrouter:demo/model', '--turns', '3', 'fix 2 bugs, true story'],
      { env: { NODE_OPTIONS: `--require "${hangup.replace(/\\/g, '/')}"`, OPENROUTER_API_KEY: secret, CLAUDE_CODE_MAX_OUTPUT_TOKENS: '2', SYNTHETIC_TOKEN_CACHE: 'true' } });
    assert.deepEqual([closed.status, closed.signal], process.platform === 'win32' ? [129, null] : [null, 'SIGHUP'], closed.stderr);
    const elapsed = closed.stderr.match(/Interrupted after (\d+)s/);
    assert.ok(elapsed, closed.stderr);
    const cut = openHub(hub);
    try {
      const match = matches(cut).at(-1);
      assert.equal(match.task, 'fix 2 bugs, true story');
      assert.ok(Number.isFinite(Date.parse(match.started_at)), match.started_at);
      assert.equal(match.outcome.ended_reason, 'interrupted');
      assert.equal(Number(elapsed[1]), Math.round(match.duration_ms / 1000));
      assert.equal(match.outcome.completed_turns, 1);
      assert.equal(turns(cut, match.id)[1].attempts[0].error, 'Interrupted');
    } finally { cut.close(); }
    ok('a closed terminal still records the match, and numeric or boolean settings are not redacted');

    const killedStub = path.join(home, 'killed.cjs');
    const store = require.resolve('../lib/hub/store');
    const beforeKill = path.join(home, 'before-kill');
    fs.writeFileSync(killedStub, `global.fetch = async url => {
      if (url.endsWith('/key')) return Response.json({ data: { limit: 1, limit_remaining: 1 } });
      if (url.endsWith('/models')) return Response.json({ data: [{ id: 'demo/model',
        pricing: { prompt: '0.000002', completion: '0.00001' }, top_provider: { max_completion_tokens: 32000 } }] });
      const db = require(${JSON.stringify(store)}).openHub();
      const row = db.prepare("SELECT id, raw_json FROM matches WHERE json_extract(raw_json, '$.task') = 'abrupt interruption'").get();
      if (JSON.parse(row.raw_json).status !== 'running' ||
          !db.prepare("SELECT 1 FROM messages m JOIN conversation_segments s ON s.id = m.segment_id WHERE s.conversation_id = ? AND m.role = 'assistant'").get(row.id)) {
        process.exit(77);
      }
      db.close();
      require('node:fs').writeFileSync(${JSON.stringify(beforeKill)}, 'ready');
      process.kill(process.pid, 'SIGKILL');
    };`);
    const killed = play(['--right', 'openrouter:demo/model', '--turns', '3', 'abrupt interruption'],
      { env: { NODE_OPTIONS: `--require "${killedStub.replace(/\\/g, '/')}"`, OPENROUTER_API_KEY: secret } });
    assert.notEqual(killed.status, 0, killed.stderr);
    assert.ok(fs.existsSync(beforeKill), killed.stderr);
    if (process.platform !== 'win32') assert.equal(killed.signal, 'SIGKILL', killed.stderr);
    const reopened = openHub(hub);
    let recovered;
    try { recovered = matches(reopened).find(match => match.task === 'abrupt interruption'); }
    finally { reopened.close(); }
    assert.equal(recovered.status, 'interrupted');
    const afterKill = json(command(['history', 'match', recovered.id]));
    assert.equal(afterKill.task, 'abrupt interruption');
    assert.equal(afterKill.outcome.ended_reason, 'interrupted');
    assert.equal(afterKill.turns.length, 1);
    assert.equal(afterKill.outcome.completed_turns, 1);
    assert.match(afterKill.turns[0].attempts[0].reply, /Version 1 by claude/);
    ok('a forced kill retains the completed attempt and the next hub open marks the match interrupted');

    const legacy = path.join(home, 'legacy');
    const old = openHub(legacy);
    require('./hub-migrations').dropSync(old);
    old.exec(`DROP TABLE matches; DELETE FROM migrations WHERE version >= 5;
      INSERT INTO conversations (id, title, created_at, updated_at) VALUES ('legacy', 'old', '2026-01-01', '2026-01-01');`);
    old.close();
    const upgraded = play(['--turns', '1', 'migrate'], { env: { SPAR_HUB_DIR: legacy } });
    assert.equal(upgraded.status, 0, upgraded.stderr);
    const backupName = fs.readdirSync(legacy).find(name => name.includes('.pre-v4-') && name.endsWith('.bak'));
    assert.ok(backupName);
    const DatabaseSync = sqlite();
    const backup = new DatabaseSync(path.join(legacy, backupName), { readOnly: true });
    try { assert.equal(backup.prepare('SELECT max(version) AS version FROM migrations').get().version, 4); }
    finally { backup.close(); }
    const current = openHub(legacy);
    try {
      assert.equal(current.prepare('SELECT title FROM conversations WHERE id = ?').get('legacy').title, 'old');
      assert.equal(matches(current)[0].task, 'migrate');
    } finally { current.close(); }
    ok('recording upgrades a populated schema 4 hub and leaves a staging-backed recovery copy');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
};
