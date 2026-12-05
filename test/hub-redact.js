'use strict';

// Hub-wide redaction, end to end: history import, Claude Code and Codex capture, and `spar hub redact`.
// Everything here is synthetic and lives in a temporary folder. HOME points there too, so no command
// can reach a real hub. Credential-shaped strings are assembled at run time.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

module.exports = function testHubRedact(ok) {
  const root = path.join(__dirname, '..');
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spar-hub-redact-')));
  const hub = path.join(home, 'hub');
  const env = { ...process.env, HOME: home, USERPROFILE: home, SPAR_HUB_DIR: hub, NO_COLOR: '1',
    CLAUDE_CONFIG_DIR: path.join(home, 'claude'), CODEX_HOME: path.join(home, 'codex') };
  // Values of secret-named variables are redacted wherever they appear, so start from a known set.
  for (const name of Object.keys(env)) {
    if (/KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTHORIZATION|CUSTOM_HEADERS/i.test(name)) delete env[name];
  }
  env.DEMO_SERVICE_TOKEN = 'env-' + 'Zx9'.repeat(6);

  const spar = (...args) => spawnSync(process.execPath, [path.join(root, 'bin', 'spar.js'), ...args],
    { cwd: home, env, encoding: 'utf8', timeout: 60000 });
  const cli = (...args) => {
    const result = spar(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  // Looks inside the temporary hub from a separate process and returns what the script prints.
  const inspect = (data, body) => {
    const result = spawnSync(process.execPath, ['-e', `
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const data = JSON.parse(process.env.REDACT_TEST_DATA);
      const db = require('./lib/hub/store').openHub();
      try { ${body} } finally { db.close(); }
    `], { cwd: root, env: { ...env, REDACT_TEST_DATA: JSON.stringify(data) }, encoding: 'utf8', timeout: 60000 });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };

  const key = 'Ab3'.repeat(8);
  const late = 'Qr7'.repeat(8);
  const pass = 'Synth3tic!' + 'Pass';
  const short = 'hunter' + '2';
  const terms = [key, late, 'Synth3tic', 'Zx9'.repeat(6), short];
  // No table, index or database file may hold a synthetic credential, in any letter case.
  const clean = `
    const marker = /ab3ab3|synth3tic|zx9zx9|qr7qr7|hunter2/i;
    const tables = ['messages', 'matches', 'conversations', 'conversation_segments', 'memory_entries', 'checkpoints',
      'projects', 'attachments', 'capture_state', 'import_runs', 'messages_fts', 'memory_entries_fts'];
    for (const table of tables) for (const row of db.prepare('SELECT * FROM ' + table).all()) {
      for (const [column, value] of Object.entries(row)) {
        const text = value instanceof Uint8Array ? Buffer.from(value).toString('latin1') : String(value);
        assert.doesNotMatch(text, marker, table + '.' + column);
      }
    }
    for (const term of data.terms) for (const index of ['messages_fts', 'memory_entries_fts']) {
      assert.equal(db.prepare('SELECT count(*) AS n FROM ' + index + ' WHERE ' + index + ' MATCH ?').get('"' + term + '"').n, 0, index);
    }
    assert.ok(db.prepare("SELECT count(*) AS n FROM messages_fts WHERE messages_fts MATCH 'ordinary'").get().n > 0);
    const main = db.prepare("SELECT file FROM pragma_database_list WHERE name = 'main'").get().file;
    for (const suffix of ['', '-wal']) {
      if (fs.existsSync(main + suffix)) assert.doesNotMatch(fs.readFileSync(main + suffix, 'latin1'), marker, 'database file' + suffix);
    }
    for (const row of db.prepare('SELECT raw_json FROM messages WHERE raw_json IS NOT NULL').all()) {
      if (!row.raw_json.startsWith('invalid JSON')) JSON.parse(row.raw_json);
    }
    const messages = native => db.prepare('SELECT m.content, m.raw_json FROM messages m JOIN conversation_segments s ON s.id = m.segment_id WHERE s.native_id = ? ORDER BY m.position').all(native);
    console.log(JSON.stringify({
      imported: messages('native-1'), claude: messages('claude-session'), codex: messages('codex-session'),
      match: db.prepare('SELECT raw_json FROM matches').get()?.raw_json,
      title: db.prepare("SELECT title FROM conversations WHERE id = 'conv-redact'").get().title,
      segment: db.prepare("SELECT native_title FROM conversation_segments WHERE id = 'seg-redact'").get().native_title,
      project: db.prepare("SELECT instructions FROM projects WHERE name = 'redact-demo'").get().instructions,
      memory: db.prepare('SELECT content FROM memory_entries').get().content,
      checkpoint: db.prepare('SELECT objective, decisions, source_refs FROM checkpoints').get(),
      attachments: db.prepare('SELECT id, note, hex(content) AS hex FROM attachments ORDER BY id').all(),
      problems: db.prepare('SELECT problems FROM import_runs ORDER BY rowid LIMIT 1').get().problems,
      state: db.prepare('SELECT a.provider, hex(s.partial) AS hex, s.offset, s.size FROM capture_state s JOIN provider_accounts a ON a.id = s.account_id ORDER BY a.provider').all(),
    }));
  `;
  const look = () => JSON.parse(inspect({ terms }, clean));
  const text = hex => Buffer.from(hex, 'hex').toString();

  try {
    // History import.
    const rawPlain = '{ "tool_calls": [ { "name": "synthetic" } ], "usage": {"input_tokens": 1200, "big": 12345678901234567890} }';
    const rawSecret = `{ "request": {"headers": {"Authorization": "Bearer ${key}", "Accept": "*/*"}}, "arguments": ` +
      JSON.stringify(JSON.stringify({ command: 'deploy', api_key: key, retries: 3 })) + ', "big": 12345678901234567890 }';
    const binary = Buffer.from([0, 255, 254, 1, 2, 3]);
    const utf16 = Buffer.from('\uFEFFDB_PASSWORD=Summer2024\r\nMODE=café\r\n', 'utf16le');
    const cleanUtf16 = Buffer.from('\uFEFFDB_PASSWORD=[redacted]\r\nMODE=café\r\n', 'utf16le');
    const records = [
      { type: 'account', id: 'acct-import', provider: 'chatgpt', label: 'import-demo' },
      { type: 'project', id: 'proj-redact', name: 'redact-demo', instructions: `Deploy with DEPLOY_TOKEN=${key} from the ordinary runbook.` },
      { type: 'conversation', id: 'conv-redact', project_id: 'proj-redact', title: `Fix login for postgres://demo:${pass}@db.example.com/app` },
      { type: 'segment', id: 'seg-redact', conversation_id: 'conv-redact', provider_account_id: 'acct-import', native_id: 'native-1',
        native_title: `Ticket with password: "${pass}"` },
      { type: 'message', id: 'msg-1', segment_id: 'seg-redact', native_id: 'n1', position: 0, role: 'user', raw_json: rawSecret,
        content: `Please run curl -H "Authorization: Bearer ${key}" https://example.com with the ordinary flags.` },
      { type: 'message', id: 'msg-2', segment_id: 'seg-redact', native_id: 'n2', position: 1, role: 'assistant', raw_json: rawPlain,
        content: 'Benign imported message.' },
      { type: 'attachment', id: 'att-binary', message_id: 'msg-1', name: 'image.bin', content_base64: binary.toString('base64') },
      { type: 'attachment', id: 'att-text', message_id: 'msg-1', name: 'settings.env', note: `fetched with ?api_key=${key}&page=2`,
        content_base64: Buffer.from(`SERVICE_API_KEY=${key}\nMODE=test\n`).toString('base64') },
      { type: 'attachment', id: 'att-utf16', message_id: 'msg-1', name: 'windows.env',
        content_base64: utf16.toString('base64') },
      null,
      { type: 'memory', id: 'mem-1', scope: 'project', project_id: 'proj-redact', kind: 'fact', status: 'verified', source: 'import',
        content: `The staging value is ${env.DEMO_SERVICE_TOKEN} and the word ordinary.` },
      { type: 'checkpoint', id: 'cp-1', project_id: 'proj-redact', conversation_id: 'conv-redact', created_by_account_id: 'acct-import',
        objective: `Ship with mysql --password=${pass} --host db`, decisions: [`tool --api-key ${key} run`, 'An ordinary decision'],
        source_refs: ['msg-1'] },
    ];
    const file = path.join(home, 'history.jsonl');
    fs.writeFileSync(file, records.map(record => record ? JSON.stringify(record) : '').join('\n') + '\n');
    cli('hub', 'init');
    const imported = cli('history', 'import', file);
    assert.equal(imported.status, 'completed', JSON.stringify(imported.problems));
    let seen = look();
    assert.equal(seen.imported[0].content, 'Please run curl -H "Authorization: [redacted]" https://example.com with the ordinary flags.');
    const raw = JSON.parse(seen.imported[0].raw_json);
    assert.deepEqual(raw.request.headers, { Authorization: '[redacted]', Accept: '*/*' });
    assert.deepEqual(JSON.parse(raw.arguments), { command: 'deploy', api_key: '[redacted]', retries: 3 });
    assert.ok(seen.imported[0].raw_json.startsWith('{ "request": {"headers": {"Authorization": "[redacted]", "Accept": "*/*"}}, "arguments": '));
    assert.ok(seen.imported[0].raw_json.endsWith(', "big": 12345678901234567890 }'));
    assert.equal(seen.imported[1].raw_json, rawPlain);
    assert.equal(seen.title, 'Fix login for postgres://[redacted]@db.example.com/app');
    assert.equal(seen.segment, 'Ticket with password: "[redacted]"');
    assert.equal(seen.project, 'Deploy with DEPLOY_TOKEN=[redacted] from the ordinary runbook.');
    assert.equal(seen.memory, 'The staging value is [redacted] and the word ordinary.');
    assert.equal(seen.checkpoint.objective, 'Ship with mysql --password=[redacted] --host db');
    assert.deepEqual(JSON.parse(seen.checkpoint.decisions), ['tool --api-key [redacted] run', 'An ordinary decision']);
    assert.deepEqual(JSON.parse(seen.checkpoint.source_refs), ['msg-1']);
    assert.equal(seen.attachments[0].hex, binary.toString('hex').toUpperCase());
    assert.equal(text(seen.attachments[1].hex), 'SERVICE_API_KEY=[redacted]\nMODE=test\n');
    assert.equal(seen.attachments[1].note, 'fetched with ?api_key=[redacted]&page=2');
    assert.deepEqual(Buffer.from(seen.attachments[2].hex, 'hex'), cleanUtf16);
    ok('history import redacts messages, raw JSON, text attachments, memory, checkpoints, titles and the search index');

    // Claude Code and Codex capture. The last line of each session file is unfinished at first.
    const stamp = '2026-12-04T10:00:00.000Z';
    const claudeLines = [
      { uuid: 'c1', sessionId: 'claude-session', cwd: home, timestamp: stamp, parentUuid: null, message: { role: 'user',
        content: `Run this: curl -H "Authorization: Bearer ${key}" https://example.com and keep the ordinary words.` } },
      { uuid: 'c2', sessionId: 'claude-session', timestamp: stamp, parentUuid: 'c1', message: { role: 'assistant', model: 'claude-synthetic',
        content: [{ type: 'text', text: 'Plain reply with no credentials.' }, { type: 'tool_use', id: 'toolu_1', name: 'Bash',
          input: { command: `PGPASSWORD=${pass} psql -h db.example.com`, env: { SERVICE_API_KEY: key } } }] } },
      { uuid: 'c3', sessionId: 'claude-session', timestamp: stamp, parentUuid: 'c2', message: { role: 'user',
        content: `x-api-key: ${late}\nThat header came from the ordinary log.` } },
    ].map(line => JSON.stringify(line));
    const item = payload => JSON.stringify({ timestamp: stamp, type: 'response_item', payload });
    const codexLines = [
      JSON.stringify({ timestamp: stamp, type: 'session_meta', payload: { id: 'codex-session', cwd: home, model: 'gpt-synthetic' } }),
      item({ type: 'message', role: 'user', content: [{ type: 'input_text', text: `Use --api-key ${key} for the ordinary deploy.` }] }),
      item({ type: 'function_call', name: 'shell', call_id: 'call_1',
        arguments: JSON.stringify({ command: `curl -u demo:${pass} https://example.com` }) }),
      item({ type: 'function_call_output', call_id: 'call_1', output: `client_secret=${key}&grant_type=client_credentials` }),
      item({ type: 'message', role: 'user', content: [{ type: 'input_text', text: `level=info token=${late} user=demo` }] }),
    ];
    const claudeFile = path.join(home, 'claude', 'projects', 'demo', 'session-1.jsonl');
    const codexFile = path.join(home, 'codex', 'sessions', '2026', '12', '04',
      'rollout-2026-12-04T10-00-00-0b9d8c7e-1f2a-4b3c-8d4e-5f6a7b8c9d0e.jsonl');
    for (const [target, lines] of [[claudeFile, claudeLines], [codexFile, codexLines]]) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, lines.slice(0, -1).join('\n') + '\n' + lines.at(-1).slice(0, -12));
    }
    cli('account', 'add', 'claude-code', 'cc-demo');
    cli('account', 'add', 'codex', 'codex-demo');
    cli('grant', 'cc-demo', 'global');
    cli('grant', 'codex-demo', 'global');
    const capture = provider => cli('history', 'capture', provider, '--as', provider === 'codex' ? 'codex-demo' : 'cc-demo');
    assert.deepEqual([capture('claude-code').counts.message, capture('codex').counts.message], [2, 3]);
    seen = look();
    assert.deepEqual(seen.claude.map(message => message.content), [
      'Run this: curl -H "Authorization: [redacted]" https://example.com and keep the ordinary words.',
      'Plain reply with no credentials.']);
    assert.deepEqual(JSON.parse(seen.claude[1].raw_json).message.content[1].input,
      { command: 'PGPASSWORD=[redacted] psql -h db.example.com', env: { SERVICE_API_KEY: '[redacted]' } });
    assert.deepEqual(seen.codex.map(message => message.content),
      ['Use --api-key [redacted] for the ordinary deploy.', '[Tool call: shell]', '[Tool output: shell]']);
    assert.equal(JSON.parse(JSON.parse(seen.codex[1].raw_json).payload.arguments).command, 'curl -u demo:[redacted] https://example.com');
    assert.equal(JSON.parse(seen.codex[2].raw_json).payload.output, 'client_secret=[redacted]&grant_type=client_credentials');
    // The unfinished lines hold a credential. Only the cursor is saved, plus one line of Codex session context.
    const [claudeState, codexState] = seen.state;
    assert.equal(claudeState.hex, '');
    assert.equal(text(codexState.hex).indexOf('\n'), text(codexState.hex).length - 1);
    assert.equal(JSON.parse(text(codexState.hex)).sessionId, 'codex-session');
    for (const [target, lines] of [[claudeFile, claudeLines], [codexFile, codexLines]]) {
      fs.appendFileSync(target, lines.at(-1).slice(-12) + '\n');
    }
    ok.check('legacy size cursors read the full newly completed session line', () => {
      for (const [target, lines, state] of [[claudeFile, claudeLines, claudeState], [codexFile, codexLines, codexState]]) {
        assert.equal(state.size, state.offset, 'legacy and current readers must start at the same byte');
        assert.equal(fs.readFileSync(target).subarray(state.size).toString('utf8'), lines.at(-1) + '\n');
      }
    });
    assert.deepEqual([capture('claude-code').counts.message, capture('codex').counts.message], [1, 1]);
    seen = look();
    assert.equal(seen.claude[2].content, 'x-api-key: [redacted]\nThat header came from the ordinary log.');
    assert.equal(seen.codex[3].content, 'level=info token=[redacted] user=demo');
    ok('Claude Code and Codex capture redact text and archived events, and never store an unfinished line');

    // An older hub: put credentials straight into every kind of stored text, as earlier versions did.
    const plant = {
      messageA: [`Old note.\nAuthorization: Bearer ${key}\nSecond line with the ordinary word.`,
        `{ "note": "kept spacing", "token": "${key}", "n": 12345678901234567890 }`],
      messageB: [`export SERVICE_API_KEY=${key}`, `invalid JSON token=${key}`],
      match: JSON.stringify({ id: 'conv-redact', status: 'completed', mode: 'chat',
        task: `clone https://demo:${pass}@git.example.com/repo.git`, turns: [] }),
      memory: `The deploy password is in the vault. mysql --password=${pass} --host db`,
      decisions: JSON.stringify([`Use ${env.DEMO_SERVICE_TOKEN} for staging`, 'An ordinary decision']),
      title: `Token glpat-${key} leaked`,
      attachment: [`PGPASSWORD=${pass} psql`, `curl -u demo:${short} https://example.com`],
      utf16: Buffer.from(utf16).swap16().toString('base64'),
      instructions: `See https://api.example.com/v1?api_key=${key}&page=2`,
      problems: JSON.stringify([{ line: 1, code: 'invalid_record', message: `Unexpected token in "password": "${pass}"` }]),
      tail: `{"uuid":"c9","message":{"content":"x-api-key: ${late}`,
    };
    inspect(plant, `
      db.prepare("UPDATE messages SET content = ?, raw_json = ? WHERE id = 'msg-1'").run(...data.messageA);
      db.prepare("UPDATE messages SET content = ?, raw_json = ? WHERE id = 'msg-2'").run(...data.messageB);
      db.prepare("INSERT INTO matches (id, mode, raw_json) VALUES ('conv-redact', 'chat', ?)").run(data.match);
      db.prepare('UPDATE memory_entries SET content = ?').run(data.memory);
      db.prepare('UPDATE checkpoints SET decisions = ?').run(data.decisions);
      db.prepare("UPDATE conversations SET title = ? WHERE id = 'conv-redact'").run(data.title);
      db.prepare("UPDATE attachments SET content = ?, note = ? WHERE id = 'att-text'").run(Buffer.from(data.attachment[0]), data.attachment[1]);
      db.prepare("UPDATE attachments SET content = ? WHERE id = 'att-utf16'").run(Buffer.from(data.utf16, 'base64'));
      db.prepare("UPDATE projects SET instructions = ? WHERE name = 'redact-demo'").run(data.instructions);
      db.prepare('UPDATE import_runs SET problems = ? WHERE rowid = (SELECT min(rowid) FROM import_runs)').run(data.problems);
      for (const row of db.prepare('SELECT rowid AS n, partial FROM capture_state').all()) {
        db.prepare('UPDATE capture_state SET partial = ? WHERE rowid = ?')
          .run(Buffer.concat([Buffer.from(row.partial), Buffer.from(data.tail)]), row.n);
      }
    `);
    const patterns = { assignment: 4, basic_auth: 1, environment: 1, field: 2, header: 1, option: 1, parameter: 1,
      service_token: 1, unfinished_line: 2, url_credentials: 1 };
    const rows = { messages: 2, matches: 1, memory_entries: 1, checkpoints: 1, conversations: 1, attachments: 2, projects: 1,
      import_runs: 1, capture_state: 2 };
    const backups = () => fs.readdirSync(hub).filter(name => name.includes('pre-redact'));
    const output = [];
    const redactHub = (...args) => {
      const result = spar('hub', 'redact', ...args);
      output.push(result.stdout, result.stderr);
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };

    assert.deepEqual(redactHub('--dry-run'), { dry_run: true, found: 15, patterns, rows, unscanned_attachments: 1, backup: null });
    assert.deepEqual(backups(), []);
    assert.equal(inspect({}, `console.log(db.prepare("SELECT content FROM messages WHERE id = 'msg-1'").get().content)`).trim(),
      plant.messageA[0]);

    const report = redactHub();
    assert.deepEqual({ ...report, backup: null, compacted: null },
      { dry_run: false, found: 15, patterns, rows, unscanned_attachments: 1, backup: null, compacted: null });
    assert.ok(report.compacted.after.database_bytes > 0 && report.compacted.after.wal_bytes === 0);
    // The copy made before the first change is private and still holds the original text.
    assert.deepEqual(backups(), [path.basename(report.backup)]);
    assert.match(path.basename(report.backup), /^spar\.db\.pre-redact-\d{4}-\d\d-\d\dT[\d.-]+Z\.bak$/);
    if (process.platform !== 'win32') assert.equal(fs.statSync(report.backup).mode & 0o777, 0o600);
    assert.ok(fs.readFileSync(report.backup, 'latin1').includes(pass));

    seen = look();
    assert.equal(seen.imported[0].content, 'Old note.\nAuthorization: [redacted]\nSecond line with the ordinary word.');
    assert.equal(seen.imported[0].raw_json, '{ "note": "kept spacing", "token": "[redacted]", "n": 12345678901234567890 }');
    assert.deepEqual([seen.imported[1].content, seen.imported[1].raw_json], ['export SERVICE_API_KEY=[redacted]', 'invalid JSON token=[redacted]']);
    assert.deepEqual(JSON.parse(seen.match), { id: 'conv-redact', status: 'completed', mode: 'chat',
      task: 'clone https://[redacted]@git.example.com/repo.git', turns: [] });
    assert.equal(seen.memory, 'The deploy password is in the vault. mysql --password=[redacted] --host db');
    assert.deepEqual(JSON.parse(seen.checkpoint.decisions), ['Use [redacted] for staging', 'An ordinary decision']);
    assert.equal(seen.title, 'Token [redacted] leaked');
    assert.equal(seen.project, 'See https://api.example.com/v1?api_key=[redacted]&page=2');
    assert.equal(JSON.parse(seen.problems)[0].message, 'Unexpected token in "password": "[redacted]"');
    assert.equal(seen.attachments[0].hex, binary.toString('hex').toUpperCase());
    assert.deepEqual([text(seen.attachments[1].hex), seen.attachments[1].note],
      ['PGPASSWORD=[redacted] psql', 'curl -u demo:[redacted] https://example.com']);
    assert.deepEqual(Buffer.from(seen.attachments[2].hex, 'hex'), Buffer.from(cleanUtf16).swap16());
    assert.equal(seen.state[0].hex, '');
    assert.equal(JSON.parse(text(seen.state[1].hex)).sessionId, 'codex-session');
    assert.equal(text(seen.state[1].hex).indexOf('\n'), text(seen.state[1].hex).length - 1);

    // A second run finds nothing and makes no second copy. No run printed a value.
    assert.deepEqual({ ...redactHub(), compacted: null },
      { dry_run: false, found: 0, patterns: {}, rows: {}, unscanned_attachments: 1, backup: null, compacted: null });
    assert.equal(backups().length, 1);
    assert.doesNotMatch(output.join('\n'), /ab3ab3|synth3tic|zx9zx9|qr7qr7|hunter2/i);
    assert.equal(spar('hub', 'redact', 'extra').status, 2);

    // Capture carries on from its cursor after the stored unfinished lines were dropped.
    fs.appendFileSync(claudeFile, JSON.stringify({ uuid: 'c4', sessionId: 'claude-session', timestamp: stamp, parentUuid: 'c3',
      message: { role: 'assistant', content: 'One more ordinary reply.' } }) + '\n');
    fs.appendFileSync(codexFile, item({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'One more ordinary reply.' }] }) + '\n');
    assert.deepEqual([capture('claude-code').counts.message, capture('codex').counts.message], [1, 1]);
    ok('hub redact reports counts by pattern, backs up first, cleans every table, rebuilds the index and compacts the files');

    // Review of 4 Dec 2026: data safety of the owner command. Start without the copy made above.
    const dropBackups = () => { for (const name of backups()) fs.rmSync(path.join(hub, name)); };
    dropBackups();
    const secrets = /synth3tic|ab3ab3|qr7qr7/i;
    // A match and a file path that both look like a key. IDs and paths identify things and stay.
    const matchKey = 'sk-' + 'Md5'.repeat(8);
    const notes = `notes/${matchKey}/plan.md`;
    const header = task => JSON.stringify({ id: matchKey, status: 'completed', mode: 'chat', task, turns: [] });
    const dirty = header(`clone https://demo:${pass}@git.example.com/repo.git`);
    const tidy = header('clone https://[redacted]@git.example.com/repo.git');
    const stored = () => JSON.parse(inspect({ matchKey }, `console.log(JSON.stringify({
      match: db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(data.matchKey)?.raw_json,
      checkpoint: db.prepare("SELECT files, decisions FROM checkpoints WHERE id = 'cp-2'").get(),
      message: db.prepare("SELECT content FROM messages WHERE id = 'msg-2'").get().content,
      indexed: db.prepare("SELECT count(*) AS n FROM messages_fts WHERE messages_fts MATCH 'reviewmarker'").get().n,
    }))`));
    const more = path.join(home, 'more.jsonl');
    fs.writeFileSync(more, [
      records[0], { ...records[1], instructions: '' },
      { type: 'conversation', id: matchKey, project_id: 'proj-redact', title: 'A match with a key-shaped ID', match: { mode: 'chat', raw_json: dirty } },
      null,
      { type: 'checkpoint', id: 'cp-2', project_id: 'proj-redact', created_by_account_id: 'acct-import', objective: 'Keep paths',
        files: [notes], decisions: [`tool --api-key ${key} run`] },
    ].map(record => record ? JSON.stringify(record) : '').join('\n') + '\n');
    const again = cli('history', 'import', more);
    assert.equal(again.status, 'completed', JSON.stringify(again.problems));
    ok.check('review 8 and 13: import redacts a match whose ID looks like a key, and leaves checkpoint file paths alone', () => {
      const seen = stored();
      assert.equal(seen.match, tidy);
      assert.deepEqual([JSON.parse(seen.checkpoint.files), JSON.parse(seen.checkpoint.decisions)], [[notes], ['tool --api-key [redacted] run']]);
    });

    // The same record as an older hub holds it, plus an unfinished session line next to each capture cursor.
    const plantOld = () => inspect({ matchKey, dirty, notes, tail: plant.tail }, `
      db.prepare('UPDATE matches SET raw_json = ? WHERE id = ?').run(data.dirty, data.matchKey);
      db.prepare("UPDATE checkpoints SET files = ? WHERE id = 'cp-2'").run(JSON.stringify([data.notes]));
      for (const row of db.prepare('SELECT rowid AS n, partial FROM capture_state').all()) {
        db.prepare('UPDATE capture_state SET partial = ? WHERE rowid = ?')
          .run(Buffer.concat([Buffer.from(row.partial), Buffer.from(data.tail)]), row.n);
      }
    `);
    plantOld();
    const expected = { found: 3, patterns: { unfinished_line: 2, url_credentials: 1 }, rows: { matches: 1, capture_state: 2 } };
    let dry;
    let real;
    ok.check('review 14: a dry run counts unfinished session lines as findings', () => {
      dry = spar('hub', 'redact', '--dry-run');
      assert.deepEqual(JSON.parse(dry.stdout), { dry_run: true, ...expected, unscanned_attachments: 1, backup: null });
      assert.equal(dry.stderr, '');
    });
    ok.check('review 1: hub redact warns that the backup still holds the original text and prints its path', () => {
      real = spar('hub', 'redact');
      assert.equal(real.status, 0, real.stderr);
      const report = JSON.parse(real.stdout);
      assert.deepEqual({ ...report, backup: null, compacted: null }, { dry_run: false, ...expected, unscanned_attachments: 1, backup: null, compacted: null });
      assert.deepEqual(backups(), [path.basename(report.backup)]);
      assert.ok(real.stderr.includes(report.backup), real.stderr);
      assert.match(real.stderr, /still holds the original text/);
      assert.match(real.stderr, /delete/i);
      assert.doesNotMatch(real.stdout + real.stderr, secrets);
    });
    ok.check('review 8 and 13: hub redact cleans a match whose ID looks like a key, and leaves checkpoint file paths alone', () => {
      const seen = stored();
      assert.equal(seen.match, tidy);
      assert.deepEqual(JSON.parse(seen.checkpoint.files), [notes]);
    });
    dropBackups();

    ok.check('hub redact reports attachments it could not scan separately from replacements', () => {
      for (const args of [[], ['--dry-run']]) {
        const report = cli('hub', 'redact', ...args);
        assert.equal(report.unscanned_attachments, 1);
        assert.equal(report.found, 0);
      }
    });

    ok.check('hub redact warns about old backup and staging files without opening or deleting them', () => {
      const names = ['spar.db.pre-v5-synthetic.bak', 'spar.db.pre-v5-synthetic.partial', 'another.db.old.bak'];
      const original = 'synthetic backup contents';
      for (const name of names) fs.writeFileSync(path.join(hub, name), original);
      try {
        const result = spar('hub', 'redact', '--dry-run');
        assert.equal(result.status, 0, result.stderr);
        for (const name of names.slice(0, 2)) assert.ok(result.stderr.includes(name), result.stderr);
        assert.match(result.stderr, /delete/i);
        assert.ok(!result.stderr.includes(names[2]));
        assert.ok(!result.stderr.includes(original));
        for (const name of names) assert.equal(fs.readFileSync(path.join(hub, name), 'utf8'), original);
      } finally {
        for (const name of names) fs.unlinkSync(path.join(hub, name));
      }
    });

    // A failure before the commit: nothing changes, and no copy of the original text is left behind.
    const original = `reviewmarker export SERVICE_API_KEY=${key}`;
    const plantMessage = () => inspect({ original, title: `Token glpat-${key} leaked` }, `
      db.prepare("UPDATE messages SET content = ? WHERE id = 'msg-2'").run(data.original);
      db.prepare("UPDATE conversations SET title = ? WHERE id = 'conv-redact'").run(data.title);
    `);
    const untouched = (result, why) => {
      assert.equal(result.status, 2, result.stdout + result.stderr);
      assert.match(result.stderr, why);
      assert.equal(result.stdout, '');
      assert.doesNotMatch(result.stderr, secrets);
      assert.deepEqual(backups(), []);
      assert.deepEqual([stored().message, stored().indexed], [original, 1]);
    };
    plantMessage();
    inspect({}, `db.exec("CREATE TRIGGER review_failure BEFORE UPDATE OF title ON conversations BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END")`);
    ok.check('review 1: a failed write rolls back and removes the backup that was no longer needed', () => {
      untouched(spar('hub', 'redact'), /synthetic write failure/);
    });
    inspect({}, 'db.exec("DROP TRIGGER review_failure; DROP TABLE memory_entries_fts")');
    ok.check('review 2: redaction and the index rebuild commit together, so a failed rebuild changes nothing', () => {
      untouched(spar('hub', 'redact'), /memory_entries_fts/);
    });
    inspect({}, `db.exec("CREATE VIRTUAL TABLE memory_entries_fts USING fts5(content, content='memory_entries'); INSERT INTO memory_entries_fts(memory_entries_fts) VALUES ('rebuild')")`);

    // A failure after the commit: another session holds the database open, so compaction is refused.
    dropBackups();
    plantMessage();
    const { DatabaseSync } = require('node:sqlite');
    const reader = new DatabaseSync(path.join(hub, 'spar.db'), { readOnly: true });
    let busy;
    try {
      reader.exec('BEGIN');
      reader.prepare('SELECT count(*) FROM messages').get();
      busy = spar('hub', 'redact');
    } finally {
      reader.close();
    }
    ok.check('review 2: when compaction fails after the commit, the report, the backup path and the next step are printed', () => {
      assert.equal(busy.status, 2, busy.stdout + busy.stderr);
      const report = JSON.parse(busy.stdout);
      assert.deepEqual({ ...report, backup: null }, { dry_run: false, found: 2, patterns: { assignment: 1, service_token: 1 },
        rows: { messages: 1, conversations: 1 }, unscanned_attachments: 1, backup: null, compacted: null });
      assert.deepEqual(backups(), [path.basename(report.backup)]);
      assert.ok(busy.stderr.includes(report.backup), busy.stderr);
      assert.match(busy.stderr, /still holds the original text/);
      assert.match(busy.stderr, /Redaction is saved[^]*spar hub compact/);
      assert.doesNotMatch(busy.stdout + busy.stderr, secrets);
      assert.deepEqual([stored().message, stored().indexed], ['reviewmarker export SERVICE_API_KEY=[redacted]', 1]);
      assert.ok(cli('hub', 'compact').after.wal_bytes === 0);
    });
    dropBackups();
    look();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
};
