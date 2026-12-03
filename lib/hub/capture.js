'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { now, projectByName, requireGrant, transaction } = require('./store');

function inside(folder, target) {
  const relative = path.relative(folder, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function readDelta(file, state) {
  const before = fs.lstatSync(file, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || fs.realpathSync(file) !== file) {
    throw new Error('Unsafe session path.');
  }
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(file, O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0));
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.dev !== before.dev || stat.ino !== before.ino ||
        fs.realpathSync(file) !== file) {
      throw new Error('Session path changed while opening.');
    }
    const size = Number(stat.size);
    const mtime = String(stat.mtimeNs);
    const identity = [stat.dev, stat.ino, stat.birthtimeNs].join(':');
    if (state?.file_identity !== identity || size < state.size ||
        (size === state.size && mtime !== state.mtime)) state = undefined;
    const start = state?.size ?? 0;
    const bytes = Buffer.alloc(size - start);
    let read = 0;
    while (read < bytes.length) {
      const length = fs.readSync(fd, bytes, read, bytes.length - read, start + read);
      if (!length) throw new Error('Session shrank while reading.');
      read += length;
    }
    const after = fs.fstatSync(fd, { bigint: true });
    if (after.size < stat.size || (after.size === stat.size && after.mtimeNs !== stat.mtimeNs)) {
      throw new Error('Session changed while reading.');
    }
    return {
      size, mtime, identity,
      offset: state?.offset ?? 0, lineCount: state?.line_count ?? 0,
      bytes: state?.partial.length ? Buffer.concat([state.partial, bytes]) : bytes
    };
  } finally {
    fs.closeSync(fd);
  }
}

function captureClaudeCode(db, account, options) {
  if (account.provider !== 'claude-code') throw new Error('Capture requires a claude-code account.');
  const source = path.resolve(options['config-dir'] ?? (process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')), 'projects');
  const mappings = transaction(db, () => {
    const save = db.prepare(`
      INSERT INTO capture_mappings VALUES (?, ?, ?)
      ON CONFLICT(account_id, folder) DO UPDATE SET project_id = excluded.project_id
    `);
    for (const mapping of options.map ?? []) {
      const separator = mapping.indexOf('=');
      if (separator <= 0 || !mapping.slice(separator + 1).trim()) throw new Error('Use --map <folder>=<project>.');
      const folder = path.resolve(mapping.slice(0, separator));
      const project = projectByName(db, mapping.slice(separator + 1));
      requireGrant(db, account.id, project.id);
      save.run(account.id, folder, project.id);
    }
    return db.prepare('SELECT folder, project_id FROM capture_mappings WHERE account_id = ? ORDER BY length(folder) DESC')
      .all(account.id);
  });

  const id = randomUUID();
  const started = now();
  const counts = { file: 0, skipped: 0, conversation: 0, segment: 0, message: 0 };
  const problems = [];
  const stateFor = db.prepare('SELECT * FROM capture_state WHERE account_id = ? AND path = ?');
  const saveState = db.prepare(`
    INSERT INTO capture_state VALUES (?, ?, ?, ?, ?, ?, coalesce(?, zeroblob(0)), ?)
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

  function importFile(file) {
    const delta = readDelta(file, stateFor.get(account.id, file));
    const events = [];
    const folders = new Map();
    let end = 0;
    for (let newline; (newline = delta.bytes.indexOf(10, end)) !== -1;) {
      const raw = delta.bytes.toString('utf8', end, newline).replace(/\r$/, '');
      const position = delta.lineCount++;
      end = newline + 1;
      if (!raw.trim()) continue;
      let event;
      try {
        event = JSON.parse(raw);
        if (!event || typeof event !== 'object' || Array.isArray(event)) throw new Error('Expected an event object.');
      } catch {
        problems.push({ path: file, line: position + 1, code: 'invalid_event' });
        continue;
      }
      if (typeof event.sessionId !== 'string' || !event.sessionId) {
        if (event.uuid) problems.push({ path: file, line: position + 1, code: 'missing_session_id' });
        continue;
      }
      if (typeof event.cwd === 'string' && path.isAbsolute(event.cwd) && !folders.has(event.sessionId)) {
        folders.set(event.sessionId, path.resolve(event.cwd));
      }
      if (typeof event.uuid === 'string' && event.uuid) events.push({ event, position, raw });
    }

    let sessions = 0;
    let messages = 0;
    for (const { event, position, raw } of events) {
      const created = typeof event.timestamp === 'string' && Number.isFinite(Date.parse(event.timestamp))
        ? new Date(event.timestamp).toISOString() : started;
      let segment = segmentFor.get(account.id, event.sessionId);
      if (!segment) {
        const folder = folders.get(event.sessionId);
        const projectId = mappings.find(mapping => folder && inside(mapping.folder, folder))?.project_id ?? null;
        requireGrant(db, account.id, projectId);
        segment = { id: randomUUID(), conversation_id: randomUUID(), project_id: projectId };
        insertConversation.run(segment.conversation_id, projectId, 'Claude Code session', created, created);
        insertSegment.run(segment.id, segment.conversation_id, account.id, event.sessionId, file, created);
        sessions++;
      } else {
        requireGrant(db, account.id, segment.project_id);
      }
      const message = event.message;
      const content = typeof message?.content === 'string' ? message.content :
        Array.isArray(message?.content) ? message.content
          .filter(block => block?.type === 'text' && typeof block.text === 'string')
          .map(block => block.text).join('\n') : '';
      const role = typeof message?.role === 'string' ? message.role : 'unknown';
      const model = typeof message?.model === 'string' ? message.model : null;
      const { changes } = insertMessage.run(randomUUID(), segment.id, event.uuid, position, role, content, model, created, raw,
        typeof event.parentUuid === 'string' ? event.parentUuid : null);
      if (changes) touchConversation.run(created, segment.conversation_id);
      // Claude Code sessions are append-only logs: no current leaf, because /compact restarts parentUuid chains.
      messages += changes;
    }
    saveState.run(account.id, file, delta.size, delta.mtime, delta.identity,
      delta.offset + end, delta.bytes.subarray(end), delta.lineCount);
    return { sessions, messages };
  }

  function entries(directory) {
    try {
      if (!fs.lstatSync(directory).isDirectory() || fs.realpathSync(directory) !== directory) {
        throw new Error('Unsafe session directory.');
      }
      return fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch (err) {
      problems.push({ path: directory, code: err.code || 'directory_unreadable' });
      return [];
    }
  }

  let root = source;
  try {
    // Resolve the configured parent so an alias to the config directory is usable.
    root = path.join(fs.realpathSync(path.dirname(source)), 'projects');
  } catch {
    // Report missing or unreadable directories through entries().
  }
  for (const folder of entries(root)) {
    if (!folder.isDirectory()) continue;
    const directory = path.join(root, folder.name);
    for (const entry of entries(directory)) {
      if (!entry.name.endsWith('.jsonl') || /^(?:\.|.*(?:credential|secret|settings|token))/i.test(entry.name)) continue;
      const file = path.join(directory, entry.name);
      const relative = folder.name + '/' + entry.name;
      if ((options.exclude ?? []).some(glob => path.posix.matchesGlob(relative, glob) ||
          path.posix.matchesGlob(entry.name, glob))) {
        counts.skipped++;
        continue;
      }
      try {
        const result = transaction(db, () => importFile(file));
        counts.file++;
        counts.conversation += result.sessions;
        counts.segment += result.sessions;
        counts.message += result.messages;
      } catch (err) {
        counts.skipped++;
        problems.push({ path: file, code: err.code || 'file_skipped', message: err.message });
      }
    }
  }
  const status = problems.length ? 'partial' : 'completed';
  db.prepare('INSERT INTO import_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, 'claude-code', root, '', started, now(), status, JSON.stringify(counts), JSON.stringify(problems));
  return { id, status, counts, problems };
}

module.exports = { captureClaudeCode };
