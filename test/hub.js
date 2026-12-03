'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { openHub, accountByLabel, grant, projectByName } = require('../lib/hub/store');
const { importCanonical } = require('../lib/hub/import');
const { searchMessages, searchMemory } = require('../lib/hub/search');
const { createCheckpoint, latestCheckpoint, resumeContext, appendSegment } = require('../lib/hub/continuity');

module.exports = function testHub(ok) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-hub-'));
  const config = path.join(dir, 'claude-fixture');
  const env = { ...process.env, SPAR_HUB_DIR: dir, CLAUDE_CONFIG_DIR: config, NO_COLOR: '1' };
  const db = openHub(dir);
  try {
    const spawnCli = (args, input, label) => spawnSync(process.execPath, [
      ...process.execArgv.filter(arg => arg === '--experimental-sqlite'), '--require', path.join(dir, 'offline.cjs'), path.join(__dirname, '../bin/spar.js'), ...args
    ], { env: { ...env, SPAR_ACCOUNT: label }, input, encoding: 'utf8', timeout: 10000, maxBuffer: 4 * 1024 * 1024 });
    const command = (...args) => spawnCli(args);
    fs.writeFileSync(path.join(dir, 'offline.cjs'), `
      const fs = require('node:fs');
      for (const method of ['openSync', 'readFileSync']) {
        const original = fs[method];
        fs[method] = function (file, ...args) {
          if (typeof file === 'string' && /(?:credential|outside|skip-me)\\.jsonl$/.test(file)) {
            process.exit(97);
          }
          return original.call(this, file, ...args);
        };
      }
      global.fetch = () => { throw new Error('Network used'); };
      const net = require('node:net');
      net.Socket.prototype.connect = net.Server.prototype.listen = global.fetch;
      require('node:dgram').createSocket = global.fetch;
      require('node:dns').lookup = global.fetch;
      for (const name of ['http', 'https']) {
        const mod = require('node:' + name);
        mod.request = mod.get = global.fetch;
      }
      require('node:http2').connect = global.fetch;
      const cp = require('node:child_process');
      cp.spawn = cp.spawnSync = cp.exec = cp.execSync = cp.execFile = cp.execFileSync = cp.fork = global.fetch;
    `);
    const cli = (...args) => {
      const result = command(...args);
      assert.equal(result.status, 0, result.stderr + result.stdout);
      return JSON.parse(result.stdout);
    };
    assert.equal(cli('hub', 'init').schema_version, 2);
    assert.equal(cli('hub', 'status').schema_version, 2);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(dir, 'spar.db')).mode & 0o777, 0o600);
    }
    const reader = cli('account', 'add', 'codex', 'Reader').id;
    const outsider = cli('account', 'add', 'chatgpt', 'Outsider').id;
    cli('project', 'add', 'X');
    cli('grant', 'Reader', 'X');
    const date = '2026-11-01T12:00:00.000Z';
    const content = '  A quiet lunar   orchard.\nOriginal spacing stays.  ';
    const raw = '{ "tool_calls": [ { "name": "synthetic" } ] }';
    const record = (type, id, rest) => ({ type, id, ...rest });
    const conversation = (suffix, project_id) => record('conversation', 'c' + suffix, { project_id, title: 'Chat ' + suffix });
    const segment = suffix => record('segment', 's' + suffix, {
      conversation_id: 'c' + suffix, provider_account_id: 'author', native_id: 'chat-' + suffix
    });
    const message = (suffix, text = content) => record('message', 'm' + suffix, {
      segment_id: 's' + suffix, native_id: 'native-' + suffix, position: 0,
      role: 'user', model: 'synthetic-model', content: text, raw_json: raw, created_at: date
    });
    const memory = (id, rest) => record('memory', id, {
      scope: 'project', project_id: 'x', kind: 'fact', status: 'verified', content: 'orchard fact ' + id, ...rest
    });
    const prefix = [
      record('account', 'author', { provider: 'claude', label: 'Author' }),
      record('project', 'x', { name: 'X' }),
      record('project', 'y', { name: 'Y', instructions: 'Y instructions' }),
      memory('known', { source_message_id: null }),
      memory('pending', { status: 'pending', content: 'excluded pending' }),
      memory('rejected', { status: 'rejected', content: 'excluded rejected' }),
      memory('global', { scope: 'global', project_id: null, content: 'global orchard fact' }),
      conversation('X', 'x'), segment('X'), message('X'),
      record('attachment', 'lost', { message_id: 'mX', name: 'absent.txt', status: 'present' }),
      record('attachment', 'kept', { message_id: 'mX', name: 'saved.txt', content_base64: 'YWJj' }),
      conversation('Y', 'y'), segment('Y')
    ];
    const suffix = [message('Y', 'Private lunar orchard'), memory('secret', { project_id: 'y', source_message_id: 'mY' })];
    const file = path.join(dir, 'canonical.jsonl');
    const write = (records, bad = '') => {
      const lines = records.map(item => JSON.stringify(item)).join('\n') + '\n' + bad;
      fs.writeFileSync(file, lines);
      return lines;
    };
    const original = write(prefix, '{ broken\n');
    const failed = importCanonical(db, file);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.counts.message, 1, JSON.stringify(failed));
    assert.equal(failed.problems.at(-1).line, prefix.length + 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM conversations WHERE title = 'Chat Y'").get().n, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), original);

    const repaired = write([...prefix, ...suffix]);
    const loaded = importCanonical(db, file);
    assert.equal(loaded.status, 'completed', JSON.stringify(loaded));
    assert.equal(loaded.counts.message, 1);
    assert.equal(loaded.counts.attachment, 0);
    const repeated = importCanonical(db, file);
    assert.ok(Object.values(repeated.counts).every(value => value === 0));
    const run = db.prepare('SELECT * FROM import_runs WHERE id = ?').get(repeated.id);
    assert.equal(JSON.parse(run.problems)[0].code, 'attachment_missing');
    assert.match(run.source_sha256, /^[0-9a-f]{64}$/);
    assert.equal(fs.readFileSync(file, 'utf8'), repaired);
    ok('hub import rolls back a malformed conversation, records its problems, and retries without duplicates');

    const phrase = '"lunar orchard"';
    const hits = cli('history', 'search', phrase, '--as', 'Reader', '--project', 'X', '--provider', 'claude',
      '--since', date, '--until', date);
    assert.equal(hits.length, 1);
    const [hit] = hits;
    assert.ok(content.includes(hit.excerpt));
    assert.match(hit.excerpt, /lunar   orchard/);
    assert.equal(hit.provider, 'claude');
    assert.equal(hit.account_label, 'Author');
    assert.equal(hit.native_conversation_id, 'chat-X');
    assert.equal(hit.native_message_id, 'native-X');
    assert.equal(hit.message_timestamp, date);
    assert.equal(db.prepare('SELECT raw_json FROM messages WHERE id = ?').get(hit.message_id).raw_json, raw);
    assert.deepEqual(hit.attachments.map(a => a.status), ['missing', 'present']);
    assert.equal(searchMessages(db, reader, phrase, { account: 'Someone else' }).length, 0);
    assert.equal(searchMessages(db, reader, phrase, { since: '2026-12-01' }).length, 0);
    assert.equal(searchMessages(db, outsider, phrase).length, 0);
    assert.equal(searchMemory(db, reader, 'orchard').length, 1);
    assert.equal(searchMemory(db, reader, 'orchard', { project: 'Y' }).length, 0);
    const author = accountByLabel(db, 'Author').id;
    grant(db, author, projectByName(db, 'Y').id);
    assert.equal(searchMemory(db, author, 'orchard', { provider: 'claude', account: 'Author' })[0].native_message_id, 'native-Y');
    assert.equal(searchMessages(db, author, phrase)[0].message_timestamp, date);
    createCheckpoint(db, author, { project: 'Y', objective: 'Private objective' });
    assert.throws(() => latestCheckpoint(db, reader, { project: 'Y' }), /Access denied/);
    assert.throws(() => resumeContext(db, reader, { project: 'Y' }), /Access denied/);
    ok('hub search returns exact excerpts, provenance and attachment status within account grants');

    const save = cli('checkpoint', 'save', '--as', 'Reader', '--project', 'X', '--conversation', hit.conversation_id,
      '--objective', 'Continue the work', '--open-issues', 'An issue', '--next-actions', 'The next step',
      '--source-refs', hit.message_id);
    assert.equal(latestCheckpoint(db, reader, { project: 'X', conversation: hit.conversation_id }).id, save.id);
    const id = appendSegment(db, reader, hit.conversation_id, { provider: 'codex', nativeId: 'codex-X', title: 'Continued' });
    assert.equal(appendSegment(db, reader, hit.conversation_id, { provider: 'codex', nativeId: 'codex-X' }), id);
    assert.equal(db.prepare('SELECT conversation_id FROM conversation_segments WHERE id = ?').get(id).conversation_id, hit.conversation_id);
    assert.throws(() => appendSegment(db, outsider, hit.conversation_id, { provider: 'chatgpt', nativeId: 'no' }), /Access denied/);

    const context = cli('resume', '--as', 'Reader', '--project', 'X', '--budget-chars', '2500');
    assert.equal(context.checkpoint.id, save.id);
    assert.deepEqual(context.open_issues, ['An issue']);
    assert.deepEqual(context.next_actions, ['The next step']);
    assert.deepEqual(context.source_refs, [hit.message_id]);
    assert.equal(context.reference_material.messages[0].content, content);
    assert.deepEqual(context.reference_material.memories.map(m => m.content), ['orchard fact known']);
    cli('grant', 'Reader', 'global');
    const withGlobal = resumeContext(db, reader, { project: 'X', budgetChars: 2500 });
    assert.ok(withGlobal.reference_material.memories.some(m => m.scope === 'global'));
    const budget = 580;
    const small = resumeContext(db, reader, { project: 'X', budgetChars: budget });
    assert.ok(JSON.stringify(small).length <= budget);
    assert.equal(small.reference_material.messages.length, 0);
    ok('hub checkpoint and bounded resume preserve references, exclude unverified memory and link a second account');

    const allowed = write([
      record('account', 'author', { provider: 'claude', label: 'Author' }),
      record('project', 'x', { name: 'X' }), conversation('X', 'x'), segment('X'), message('X')
    ]);
    assert.equal(cli('history', 'import', file, '--as', 'Reader').status, 'completed');
    assert.equal(fs.readFileSync(file, 'utf8'), allowed);
    const denied = command('history', 'import', file, '--as', 'Outsider');
    assert.equal(denied.status, 1);
    assert.match(denied.stdout, /Access denied/);
    ok('hub commands work with network and child-process entry points disabled');

    grant(db, author, projectByName(db, 'X').id);
    function mcp(label, calls, useEnv = false) {
      const request = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });
      const input = [
        request(0, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } }),
        request(undefined, 'notifications/initialized'),
        request(1, 'ping'),
        request(2, 'tools/list'),
        ...calls.map(([name, args], i) => request(i + 3, 'tools/call', { name: 'spar_' + name, arguments: args }))
      ].map(value => JSON.stringify(value)).join('\n') + '\n';
      const result = spawnCli(useEnv ? ['mcp'] : ['mcp', '--as', label], input, useEnv ? label : 'Outsider');
      assert.equal(result.status, 0, result.error?.message || result.stderr);
      assert.equal(result.stderr, '');
      const replies = result.stdout.trim().split('\n').map(line => JSON.parse(line));
      assert.deepEqual(replies.map(reply => reply.id), Array.from({ length: calls.length + 3 }, (_, i) => i));
      assert.ok(replies.every(reply => reply.jsonrpc === '2.0'));
      assert.equal(replies[0].result.protocolVersion, '2025-06-18');
      assert.deepEqual(replies[1].result, {});
      const tools = replies[2].result.tools;
      assert.deepEqual(tools.map(tool => tool.name).sort(), [
        'append_segment', 'create_checkpoint', 'get_checkpoint', 'get_conversation', 'get_memory', 'get_messages',
        'get_project', 'get_working_state', 'list_conversations', 'list_projects', 'propose_memory',
        'resume_context', 'search_history', 'search_memory'
      ].map(name => 'spar_' + name));
      assert.ok(tools.every(tool => tool.description && tool.inputSchema.type === 'object'));
      return replies.slice(3).map(({ result: { isError, content: [item] } }) => {
        assert.equal(item.type, 'text');
        if (isError) {
          assert.doesNotMatch(item.text, /\n\s+at /);
          return { error: item.text };
        }
        return JSON.parse(item.text);
      });
    }

    const target = { project: 'X', conversation: hit.conversation_id };
    const [history, project, conversations, checkpoint, proposal] = mcp('Author', [
      ['search_history', { query: phrase, project: 'X', provider: 'claude', account: 'Author', since: date, until: date }],
      ['get_project', { project: 'X' }],
      ['list_conversations', { project: 'X' }],
      ['create_checkpoint', { ...target, objective: 'MCP handoff', open_issues: ['Issue'], next_actions: ['Next'], source_refs: [hit.message_id] }],
      ['propose_memory', { ...target, content: 'Pending seed observation' }]
    ]);
    assert.equal(project.name, 'X');
    assert.equal(conversations.items[0].id, target.conversation);
    assert.match(history.label, /Archived reference material/);
    assert.equal(history.items.length, 1);
    for (const key of ['message_id', 'excerpt', 'account_label', 'provider', 'native_message_id', 'native_conversation_id', 'message_timestamp']) {
      assert.equal(history.items[0][key], hit[key]);
    }
    assert.deepEqual(proposal.status, 'pending');
    const [resumed, linked, combined, pendingMemory, memorySearch, savedCheckpoint, working] = mcp('Reader', [
      ['resume_context', { ...target, budget_chars: 2500 }],
      ['append_segment', { conversation: target.conversation, provider: 'codex', native_id: 'mcp-reader', title: 'MCP continuation' }],
      ['get_conversation', { conversation: target.conversation }],
      ['get_memory', { memory_id: proposal.id }],
      ['search_memory', { query: 'seed', project: 'X' }],
      ['get_checkpoint', { conversation: target.conversation }],
      ['get_working_state', { project: 'X' }]
    ], true);
    assert.equal(resumed.checkpoint.id, checkpoint.id);
    assert.deepEqual(resumed.source_refs, [hit.message_id]);
    assert.ok(JSON.stringify(resumed).length <= 2500);
    assert.ok(!resumed.reference_material.memories.some(memory => memory.id === proposal.id));
    assert.deepEqual(combined.segments.filter(s => ['chat-X', 'mcp-reader'].includes(s.native_id)).map(s =>
      [s.account_label, s.provider]), [['Author', 'claude'], ['Reader', 'codex']]);
    assert.equal(combined.segments.find(s => s.native_id === 'mcp-reader').id, linked.id);
    assert.equal(pendingMemory.status, 'pending');
    assert.equal(pendingMemory.source, 'Author');
    assert.equal(memorySearch.items[0].memory_id, proposal.id);
    assert.equal(savedCheckpoint.id, checkpoint.id);
    assert.equal(working.checkpoint.id, checkpoint.id);
    assert.deepEqual(working.open_issues, ['Issue']);
    assert.deepEqual(working.next_actions, ['Next']);
    ok('MCP initializes, lists tools, preserves exact search provenance and supports a cross-account handoff');

    const hidden = db.prepare("SELECT id FROM conversations WHERE title = 'Chat Y'").get().id;
    const secret = searchMemory(db, author, 'secret', { project: 'Y' })[0].memory_id;
    const [projects, visible, hiddenHistory, hiddenMemory, ...refused] = mcp('Reader', [
      ['list_projects', {}],
      ['list_conversations', {}],
      ['search_history', { query: phrase, project: 'Y' }],
      ['search_memory', { query: 'secret', project: 'Y' }],
      ['get_project', { project: 'Y' }],
      ['get_conversation', { conversation: hidden }],
      ['get_messages', { conversation: hidden }],
      ['get_memory', { memory_id: secret }],
      ['propose_memory', { project: 'Y', content: 'Denied' }],
      ['create_checkpoint', { project: 'Y', objective: 'Denied' }],
      ['get_checkpoint', { project: 'Y' }],
      ['resume_context', { project: 'Y' }],
      ['append_segment', { conversation: hidden, provider: 'codex', native_id: 'denied' }],
      ['get_working_state', { project: 'Y' }],
      ['get_project', { project: 'Y', as: 'Author' }]
    ]);
    assert.deepEqual(projects.map(p => p.name), ['X']);
    assert.deepEqual(visible.items.map(c => c.id), [target.conversation]);
    assert.deepEqual(hiddenHistory.items, []);
    assert.deepEqual(hiddenMemory.items, []);
    for (const denial of refused.slice(0, -1)) assert.match(denial.error, /Access denied/);
    assert.match(refused.at(-1).error, /Unknown tool argument/);
    ok('MCP enforces the fixed account and denies project reads and writes without a grant');

    const insert = db.prepare(`
      INSERT INTO messages (id, segment_id, position, role, content, created_at)
      VALUES (?, ?, ?, 'user', ?, ?)
    `);
    for (let i = 1; i <= 101; i++) insert.run('page-' + i, hit.segment_id, i, 'pagination ' + 'x'.repeat(9000), date);
    const [pageFirst, pageLast, single, oversized, nextSearch, segmentPage] = mcp('Reader', [
      ['get_messages', { conversation: target.conversation }],
      ['get_messages', { conversation: target.conversation, limit: 100, offset: 2 }],
      ['get_messages', { conversation: target.conversation, limit: 1, offset: 1 }],
      ['get_messages', { conversation: target.conversation, limit: 101 }],
      ['search_history', { query: 'pagination', limit: 1, offset: 1 }],
      ['get_conversation', { conversation: target.conversation, limit: 1, offset: 1 }]
    ]);
    assert.equal(pageFirst.items.length, 20);
    assert.equal(pageFirst.items[0].content, content);
    assert.equal(pageLast.items.length, 100);
    assert.equal(pageLast.items.at(-1).message_id, 'page-101');
    assert.equal(single.items[0].message_id, 'page-1');
    assert.equal(single.items[0].content.length, 8192);
    assert.match(oversized.error, /limit/);
    assert.equal(nextSearch.items.length, 1);
    assert.equal(segmentPage.segments.length, 1);
    ok('MCP applies page offsets, default and maximum limits, and bounded archive text');
    // Preserve existing v1 data through the same migration used by the CLI.
    db.exec('DROP TABLE capture_state; DROP TABLE capture_mappings; DELETE FROM migrations WHERE version = 2');
    assert.equal(cli('hub', 'status').schema_version, 2);
    assert.equal(accountByLabel(db, 'Reader').id, reader);

    const group = path.join(config, 'projects', 'encoded-folder');
    const workspace = path.join(dir, 'workspace');
    const cwd = path.join(workspace, 'private', 'subfolder');
    const session = path.join(group, 'chat.jsonl');
    fs.mkdirSync(group, { recursive: true });
    const event = (uuid, rest = {}) => ({
      sessionId: 'local-session', uuid, cwd, timestamp: date, type: 'user',
      message: { role: 'user', content: 'capture fixture' }, ...rest
    });
    const line = value => JSON.stringify(value) + '\n';
    const first = line(event('u1'));
    const second = '  ' + line(event('a1', {
      parentUuid: 'u1', type: 'assistant', message: {
        role: 'assistant', model: 'synthetic-model', content: [
          { type: 'text', text: 'captured orchard' }, { type: 'thinking', thinking: 'private reasoning' },
          { type: 'tool_use', id: 'tool1', input: { value: 1 } }, { type: 'text', text: 'second block' }
        ]
      }
    })).trimEnd() + '  \r\n';
    fs.writeFileSync(session, first + second);
    const canary = line(event('canary', { sessionId: 'must-not-open' }));
    fs.writeFileSync(path.join(config, 'outside.jsonl'), canary);
    fs.writeFileSync(path.join(group, 'credential.jsonl'), canary);
    fs.writeFileSync(path.join(group, 'skip-me.jsonl'), canary);
    if (process.platform !== 'win32') {
      fs.symlinkSync(path.join(config, 'outside.jsonl'), path.join(group, 'alias.jsonl'));
      fs.symlinkSync(config, path.join(config, 'projects', 'alias'));
    }

    const captureAccount = cli('account', 'add', 'claude-code', 'Capture').id;
    cli('grant', 'Capture', 'X');
    cli('grant', 'Capture', 'Y');
    cli('grant', 'Capture', 'global');
    const capture = (...args) => cli('history', 'capture', 'claude-code', '--as', 'Capture',
      '--exclude', 'encoded-folder/skip-*.jsonl', ...args);
    const loadedCapture = capture('--config-dir', config, '--map', workspace + '=X',
      '--map', path.join(workspace, 'private') + '=Y');
    assert.equal(loadedCapture.counts.conversation, 1);
    assert.equal(loadedCapture.counts.segment, 1);
    assert.equal(loadedCapture.counts.message, 2);
    assert.equal(loadedCapture.counts.skipped, process.platform === 'win32' ? 1 : 2);
    const storedRun = db.prepare('SELECT * FROM import_runs WHERE id = ?').get(loadedCapture.id);
    assert.equal(storedRun.format, 'claude-code');
    assert.deepEqual(JSON.parse(storedRun.problems), loadedCapture.problems);
    assert.equal(fs.readFileSync(session, 'utf8'), first + second);
    const captured = searchMessages(db, captureAccount, 'captured orchard', { project: 'Y' })[0];
    assert.equal(captured.provider, 'claude-code');
    assert.equal(captured.account_label, 'Capture');
    assert.equal(captured.native_conversation_id, 'local-session');
    assert.equal(captured.native_message_id, 'a1');
    assert.equal(captured.message_timestamp, date);
    const stored = db.prepare('SELECT * FROM messages WHERE id = ?').get(captured.message_id);
    assert.equal(stored.raw_json, second.slice(0, -2));
    assert.equal(stored.position, 1);
    assert.equal(stored.role, 'assistant');
    assert.equal(stored.content, 'captured orchard\nsecond block');
    assert.equal(db.prepare('SELECT imported_from FROM conversation_segments WHERE id = ?').get(stored.segment_id).imported_from,
      fs.realpathSync(session));
    assert.equal(searchMessages(db, reader, 'captured orchard').length, 0);
    const noChange = capture();
    assert.equal(noChange.counts.message, 0);
    assert.equal(noChange.counts.file, 1);
    assert.deepEqual(noChange.problems, loadedCapture.problems);
    ok('Claude Code capture preserves provenance, uses the longest project mapping and skips excluded and unsafe sources');

    const third = line(event('u2', { parentUuid: 'a1', message: {
      role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool1', content: 'result' }]
    } }));
    const fourth = Buffer.from(line(event('u3', { parentUuid: 'a1', message: { role: 'user', content: 'café' } })));
    const split = fourth.indexOf(0xc3) + 1;
    fs.appendFileSync(session, Buffer.concat([Buffer.from(third), fourth.subarray(0, split)]));
    assert.equal(capture().counts.message, 1);
    const state = db.prepare('SELECT * FROM capture_state WHERE account_id = ? AND path = ?')
      .get(captureAccount, fs.realpathSync(session));
    assert.equal(state.offset, Buffer.byteLength(first + second + third));
    assert.equal(state.size, state.offset + split);
    assert.equal(capture().counts.message, 0);
    fs.appendFileSync(session, fourth.subarray(split));
    assert.equal(capture().counts.message, 1);
    assert.equal(searchMessages(db, captureAccount, 'café')[0].native_message_id, 'u3');

    fs.writeFileSync(session, first + line(event('after-truncate')));
    assert.equal(capture().counts.message, 1);
    const replacement = path.join(group, 'replacement.tmp');
    fs.writeFileSync(replacement, first + line(event('after-replace')));
    fs.renameSync(replacement, session);
    assert.equal(capture().counts.message, 1);
    assert.equal(capture().counts.message, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM messages WHERE segment_id = ?').get(stored.segment_id).n, 6);

    fs.writeFileSync(path.join(group, 'next.jsonl'), line(event('next', { sessionId: 'another-session' })));
    fs.writeFileSync(path.join(group, 'global.jsonl'), line(event('global', {
      sessionId: 'global-session', cwd: workspace + '-unmapped'
    })));
    assert.equal(capture().counts.message, 2);
    const projectOf = db.prepare(`
      SELECT c.project_id FROM conversations c JOIN conversation_segments s ON s.conversation_id = c.id
      WHERE s.provider_account_id = ? AND s.native_id = ?
    `);
    assert.equal(projectOf.get(captureAccount, 'another-session').project_id, projectByName(db, 'Y').id);
    assert.equal(projectOf.get(captureAccount, 'global-session').project_id, null);
    ok('Claude Code capture resumes by byte offset, dedupes truncation and replacement, and reuses saved mappings');

  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
};
