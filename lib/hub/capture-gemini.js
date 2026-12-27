'use strict';

// Captures Gemini CLI (Antigravity `agy`) chats through agy's ACP server, never by parsing agy's own
// conversation files. The ACP exchange runs in acp-gemini.js; this file applies the same identity,
// dedupe, redaction, deleted-at-source and owner rules as the Claude Code capture.

const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { now, requireGrant, transaction } = require('./store');
const { redactor } = require('./redact');
const { deletedAtSource, hasTombstones } = require('./sync-data');
const { cliLaunch, geminiEnv, playerEnv } = require('../run');
const { excludedBy } = require('./acp-gemini');

const sessionName = /^(?!\.\.?$)[\w.:-]{1,200}$/;
const statePath = sessionId => 'gemini:' + sessionId;

function readSessions(known, { callMs = 30000, overallMs = 120000, exclude = [] } = {}) {
  let launch;
  try { launch = cliLaunch('agy'); } catch (error) { return { status: 'skipped', reason: error.message }; }
  if (!launch) return { status: 'skipped', reason: 'agy is not installed or not on PATH.' };
  const helper = path.join(__dirname, 'acp-gemini.js');
  // SIGTERM lets the helper kill agy's process group before it exits; the helper ends itself at
  // overallMs, so this timeout is only a backstop.
  const run = spawnSync(process.execPath, [helper], {
    input: JSON.stringify({ launch, known, exclude, callMs, overallMs }), env: playerEnv(geminiEnv()), cwd: os.homedir(),
    encoding: 'utf8', shell: false, windowsHide: true, timeout: overallMs + 10000, killSignal: 'SIGTERM',
    maxBuffer: 256 * 1024 * 1024
  });
  try {
    const result = JSON.parse(run.stdout.trim().split('\n').at(-1));
    if (result && typeof result === 'object' && Array.isArray(result.sessions)) return result;
  } catch { /* reported below */ }
  return { status: 'failed', reason: run.error?.code === 'ETIMEDOUT' ? 'agy acp timed out.' : 'agy acp gave no result.', sessions: [], problems: [] };
}

function captureGemini(db, account, options = {}) {
  const stopSwitch = require('../stop');
  stopSwitch.check();
  if (account.provider !== 'gemini') throw new Error('Capture requires a gemini account.');
  if (options['config-dir'] !== undefined) throw new Error('--config-dir does not apply to Gemini capture: agy acp reads its own chats.');
  const exclude = options.exclude ?? [];
  if (!Array.isArray(exclude) || !exclude.every(glob => typeof glob === 'string')) throw new Error('Use --exclude <glob>.');
  const { captureMappings, inside } = require('./capture');
  const mappings = captureMappings(db, account, options);
  const id = randomUUID();
  const started = now();
  const counts = { file: 0, skipped: 0, conversation: 0, segment: 0, message: 0 };
  const known = Object.fromEntries(db.prepare("SELECT path, mtime FROM capture_state WHERE account_id = ? AND path LIKE 'gemini:%'")
    .all(account.id).map(row => [row.path.slice('gemini:'.length), row.mtime]));
  const read = readSessions(known, { callMs: options.callMs, overallMs: options.overallMs, exclude });
  stopSwitch.check();
  counts.skipped += Number.isSafeInteger(read.excluded) ? read.excluded : 0;
  const problems = [...(read.problems ?? [])];
  const source = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'conversations');
  const finish = (status, extra = {}) => {
    db.prepare('INSERT INTO import_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, 'gemini', 'agy acp', '', started, now(), status, JSON.stringify(counts), JSON.stringify(problems));
    require('./standing').recover(db);
    return { id, status, counts, problems, ...extra };
  };
  if (read.status === 'skipped') return finish('skipped', { reason: read.reason });

  const redact = redactor();
  const saveState = db.prepare(`
    INSERT INTO capture_state VALUES (?, ?, ?, ?, ?, ?, zeroblob(0), ?)
    ON CONFLICT(account_id, path) DO UPDATE SET size = excluded.size, mtime = excluded.mtime,
      file_identity = excluded.file_identity, offset = excluded.offset, partial = excluded.partial,
      line_count = excluded.line_count
  `);
  const segmentFor = db.prepare(`
    SELECT s.id, c.id AS conversation_id, c.project_id FROM conversation_segments s
    JOIN conversations c ON c.id = s.conversation_id WHERE s.provider_account_id = ? AND s.native_id = ?
  `);
  const insertConversation = db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)');
  const insertSegment = db.prepare('INSERT INTO conversation_segments VALUES (?, ?, ?, ?, NULL, ?, ?, NULL)');
  const insertMessage = db.prepare(`
    INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(segment_id, native_id) DO NOTHING
  `);
  const touchConversation = db.prepare('UPDATE conversations SET updated_at = max(updated_at, ?) WHERE id = ?');
  // A replayed message can grow (a turn captured mid-tool-call, then finished). Synced messages never
  // change after capture, so a changed message is stored as a new version (native id "<base>~<n>") and
  // the old version is deleted, which syncs as a tombstone for the old id.
  const versionsOf = db.prepare('SELECT id, native_id, content FROM messages WHERE segment_id = ? AND (native_id = ? OR native_id GLOB ?)');
  const removeMessage = [
    "DELETE FROM import_keys WHERE type = 'attachment' AND local_id IN (SELECT id FROM attachments WHERE message_id = ?)",
    'DELETE FROM attachments WHERE message_id = ?',
    "DELETE FROM import_keys WHERE type = 'message' AND local_id = ?",
    'UPDATE memory_entries SET source_message_id = NULL WHERE source_message_id = ?',
    'DELETE FROM messages WHERE id = ?'
  ].map(sql => db.prepare(sql));
  const version = nativeId => Number(/~(\d+)$/.exec(nativeId)?.[1] ?? 0);

  function importSession(session) {
    const { sessionId, messages } = session;
    const folder = typeof session.cwd === 'string' && path.isAbsolute(session.cwd) ? path.resolve(session.cwd) : null;
    const created = Number.isFinite(Date.parse(session.updatedAt)) ? new Date(session.updatedAt).toISOString() : started;
    const sourceKey = [account.provider, account.label, sessionId];
    const checkDeleted = hasTombstones(db);
    const sessionDeleted = checkDeleted && Boolean(deletedAtSource(db, 'conversations', ['session', ...sourceKey]) ||
      deletedAtSource(db, 'conversation_segments', ['segment', ...sourceKey]));
    let sessions = 0, added = 0;
    let segment = segmentFor.get(account.id, sessionId);
    if (segment) requireGrant(db, account.id, segment.project_id);
    messages.forEach((message, position) => {
      const base = `${sessionId}:${position}`;
      if (sessionDeleted) return;
      const content = redact(message.text);
      const current = segment ? versionsOf.all(segment.id, base, base + '~*')
        .sort((a, b) => version(b.native_id) - version(a.native_id))[0] : undefined;
      if (current?.content === content) return;
      // No live version: a tombstone for the first version means it was deleted here or on a synced
      // machine, and it stays deleted.
      if (!current && checkDeleted && deletedAtSource(db, 'messages', ['message', ...sourceKey, base, null])) return;
      const uuid = current ? `${base}~${version(current.native_id) + 1}` : base;
      if (!segment) {
        const projectId = mappings.find(mapping => folder && inside(mapping.folder, folder))?.project_id ?? null;
        requireGrant(db, account.id, projectId);
        segment = { id: randomUUID(), conversation_id: randomUUID(), project_id: projectId };
        insertConversation.run(segment.conversation_id, projectId, 'Gemini CLI session', created, created);
        insertSegment.run(segment.id, segment.conversation_id, account.id, sessionId, path.join(source, sessionId + '.db'), created);
        sessions++;
      }
      if (current) for (const statement of removeMessage) statement.run(current.id);
      const messageId = randomUUID();
      const { changes } = insertMessage.run(messageId, segment.id, uuid, position, message.role,
        content, null, created, null, null);
      if (changes) db.prepare('UPDATE history_revision SET capture_run = ? WHERE message_id = ?').run(id, messageId);
      if (changes) touchConversation.run(created, segment.conversation_id);
      added += changes;
    });
    if (!segment && !sessionDeleted) {
      requireGrant(db, account.id, mappings.find(mapping => folder && inside(mapping.folder, folder))?.project_id ?? null);
    }
    saveState.run(account.id, statePath(sessionId), messages.length, String(session.updatedAt ?? ''), 'acp',
      messages.length, messages.length);
    return { sessions, added };
  }

  for (const session of read.sessions) {
    stopSwitch.check();
    const valid = session && typeof session.sessionId === 'string' && sessionName.test(session.sessionId) &&
      Array.isArray(session.messages) && session.messages.every(message =>
        ['user', 'assistant'].includes(message?.role) && typeof message.text === 'string');
    if (!valid) {
      counts.skipped++;
      problems.push({ path: 'agy acp', code: 'invalid_session' });
      continue;
    }
    if (excludedBy(session.sessionId, exclude)) { counts.skipped++; continue; }
    try {
      const result = transaction(db, () => importSession(session));
      counts.file++;
      counts.conversation += result.sessions;
      counts.segment += result.sessions;
      counts.message += result.added;
    } catch (err) {
      counts.skipped++;
      problems.push({ path: statePath(session.sessionId), code: err.code || 'session_skipped', message: err.message });
    }
  }
  const status = read.status === 'failed' ? 'failed' : problems.length ? 'partial' : 'completed';
  return finish(status, read.reason && status !== 'completed' ? { reason: read.reason } : {});
}

module.exports = { captureGemini, readSessions };
