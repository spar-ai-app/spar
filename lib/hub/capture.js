'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { now, typedProject, requireGrant, transaction } = require('./store');
const { redactor } = require('./redact');
const { deletedAtSource, hasTombstones } = require('./sync-data');

function inside(folder, target) {
  const relative = path.relative(folder, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function readDelta(file, state, codex) {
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
    // Start at the end of the last complete line. An unfinished last line is read again from the file,
    // so its bytes never rest in the hub before they can be redacted.
    const start = state?.offset ?? 0;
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
    let context;
    if (codex && state?.partial?.length) {
      // Codex deltas also need metadata and turn state from earlier complete lines. That context is
      // the first saved line. Hubs written before 0.1.4 stored the unfinished line after it.
      const saved = Buffer.from(state.partial);
      const separator = saved.indexOf(10);
      context = JSON.parse(saved.toString('utf8', 0, separator === -1 ? saved.length : separator));
    }
    return { mtime, identity, context, offset: start, lineCount: state?.line_count ?? 0, bytes };
  } finally {
    fs.closeSync(fd);
  }
}

const rolloutName = /^rollout-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.jsonl$/i;
const codexText = new Set(['input_text', 'output_text', 'text']);
const codexContext = /^\s*(?:# AGENTS\.md instructions(?: for |\s+<INSTRUCTIONS>)|<(?:environment_context|user_instructions|system-reminder|developer_instructions|permissions instructions|collaboration_mode|skills_instructions|repo_instructions|skill|recommended_plugins|turn_aborted|subagent_notification|user_shell_command)[\s>])/i;
const codexCalls = new Map([
  ['function_call', null], ['custom_tool_call', null], ['tool_search_call', 'tool_search'],
  ['local_shell_call', 'local_shell'], ['web_search_call', 'web_search'],
  ['image_generation_call', 'image_generation']
]);
const codexOutputs = new Set(['function_call_output', 'custom_tool_call_output', 'tool_search_output']);
const codexIgnored = new Set([
  'event_msg', 'world_state', 'token_usage_record', 'compacted', 'fork_snapshot'
]);

function codexMessage(event, position, context) {
  const { type, payload, ordinal } = event;
  if (typeof type !== 'string' || !payload || typeof payload !== 'object' || Array.isArray(payload) ||
      (ordinal !== undefined && (!Number.isSafeInteger(ordinal) || ordinal < 0))) {
    return { problem: 'invalid_event' };
  }
  if (type === 'session_meta') {
    // The first record names the session. Forked rollouts can copy the parent's metadata after it.
    if (context.sessionId) return {};
    const { id, cwd, model } = payload;
    if (typeof id !== 'string' || !id || typeof cwd !== 'string' || !path.isAbsolute(cwd)) {
      // Do not advance a cursor for a rollout whose session cannot be identified.
      throw new Error('Invalid Codex session metadata.');
    }
    context.sessionId = id;
    context.cwd = path.resolve(cwd);
    if (typeof model === 'string') context.model ??= model;
    return {};
  }
  if (type === 'turn_context') {
    if (typeof payload.model === 'string') context.model = payload.model;
    return {};
  }
  if (codexIgnored.has(type)) return {};
  if (type !== 'response_item') return { problem: 'unsupported_event' };

  let role, content;
  let omitRaw = false;
  if (payload.type === 'message') {
    role = payload.role;
    if (role === 'developer' || role === 'system') return {};
    if (!['user', 'assistant'].includes(role) || !Array.isArray(payload.content)) {
      return { problem: 'invalid_message' };
    }
    const texts = payload.content.filter(part => codexText.has(part?.type) && typeof part.text === 'string')
      .map(part => part.text);
    // Injected context stays out of searchable text. A record holding nothing else is skipped.
    const kept = role === 'user' ? texts.filter(text => !codexContext.test(text)) : texts;
    if (texts.length && !kept.length) return {};
    omitRaw = kept.length !== texts.length;
    content = kept.join('\n');
  } else if (codexCalls.has(payload.type) || codexOutputs.has(payload.type)) {
    const output = codexOutputs.has(payload.type);
    const callId = typeof payload.call_id === 'string' ? payload.call_id : null;
    const name = typeof payload.name === 'string' && /^[\w.:-]{1,128}$/.test(payload.name)
      ? payload.name : codexCalls.get(payload.type);
    const tool = name ?? (callId && Object.hasOwn(context.tools, callId) ? context.tools[callId] : null);
    if (callId && output) delete context.tools[callId];
    if (callId && !output && tool) Object.defineProperty(context.tools, callId, {
      value: tool, configurable: true, enumerable: true
    });
    role = output ? 'tool' : 'assistant';
    const label = output ? 'Tool output' : 'Tool call';
    content = tool ? `[${label}: ${tool}]` : `[${label}]`;
  } else {
    return ['reasoning', 'compaction', 'context_compaction', 'ghost_snapshot', 'other', 'additional_tools'].includes(payload.type)
      ? {} : { problem: 'unsupported_response_item' };
  }
  if (!context.sessionId) throw new Error('Codex session metadata must precede messages.');
  const sequence = ordinal ?? `line-${position + 1}`;
  return {
    omitRaw,
    event: {
      sessionId: context.sessionId, uuid: `${context.sessionId}:${sequence}`, timestamp: event.timestamp,
      message: { role, content, model: context.model }
    }
  };
}

// Saves any --map folder=project options and returns the account's folder mappings, longest first.
// With --project-id there is one --map, and it holds the folder only.
function captureMappings(db, account, options) {
  const projectId = options['project-id'];
  if (projectId !== undefined && (options.map?.length !== 1 || !options.map[0].trim() || options.map[0].includes('='))) {
    throw new Error('Use one --map <folder> with --project-id <id>.');
  }
  return transaction(db, () => {
    const save = db.prepare(`
      INSERT INTO capture_mappings VALUES (?, ?, ?)
      ON CONFLICT(account_id, folder) DO UPDATE SET project_id = excluded.project_id
    `);
    for (const mapping of options.map ?? []) {
      const separator = projectId === undefined ? mapping.indexOf('=') : mapping.length;
      const typed = projectId === undefined ? mapping.slice(separator + 1) : undefined;
      if (separator <= 0 || typed?.trim() === '') throw new Error('Use --map <folder>=<project>.');
      const folder = path.resolve(mapping.slice(0, separator));
      const project = typedProject(db, typed, projectId);
      requireGrant(db, account.id, project.id);
      save.run(account.id, folder, project.id);
    }
    return db.prepare('SELECT folder, project_id FROM capture_mappings WHERE account_id = ? ORDER BY length(folder) DESC')
      .all(account.id);
  }, false, 'capture');
}

function capture(db, account, options, provider) {
  const stopSwitch = require('../stop');
  stopSwitch.check();
  if (account.provider !== provider) throw new Error(`Capture requires a ${provider} account.`);
  const codex = provider === 'codex';
  const subdirectory = codex ? 'sessions' : 'projects';
  const defaultConfig = codex ? process.env.CODEX_HOME || path.join(os.homedir(), '.codex') :
    process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const source = path.resolve(options['config-dir'] ?? defaultConfig, subdirectory);
  const mappings = captureMappings(db, account, options);

  const id = randomUUID();
  const started = now();
  const counts = { file: 0, skipped: 0, conversation: 0, segment: 0, message: 0 };
  const problems = [];
  // Credentials are replaced before the insert, so they never reach a table or the search index.
  const redact = redactor();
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
    const delta = readDelta(file, stateFor.get(account.id, file), codex);
    const context = delta.context ?? { tools: {} };
    const events = [];
    const folders = new Map();
    let end = 0;
    for (let newline; (newline = delta.bytes.indexOf(10, end)) !== -1;) {
      let raw = delta.bytes.toString('utf8', end, newline).replace(/\r$/, '');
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
      if (codex) {
        const result = codexMessage(event, position, context);
        if (result.problem) problems.push({ path: file, line: position + 1, code: result.problem });
        if (!result.event) continue;
        event = result.event;
        if (result.omitRaw) raw = null;
        folders.set(event.sessionId, context.cwd);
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
    // Runs inside this file's transaction, so a hub without deletion markers skips every check.
    const checkDeleted = hasTombstones(db);
    const deletedSessions = new Map();
    for (const { event, position, raw } of events) {
      const created = typeof event.timestamp === 'string' && Number.isFinite(Date.parse(event.timestamp))
        ? new Date(event.timestamp).toISOString() : started;
      if (checkDeleted) {
        const source = [account.provider, account.label, event.sessionId];
        let deleted = deletedSessions.get(event.sessionId);
        if (deleted === undefined) {
          deleted = Boolean(deletedAtSource(db, 'conversations', ['session', ...source]) ||
            deletedAtSource(db, 'conversation_segments', ['segment', ...source]));
          deletedSessions.set(event.sessionId, deleted);
        }
        if (deleted || deletedAtSource(db, 'messages', ['message', ...source, event.uuid ?? null, event.uuid == null ? position : null])) continue;
      }
      let segment = segmentFor.get(account.id, event.sessionId);
      if (!segment) {
        const folder = folders.get(event.sessionId);
        const projectId = mappings.find(mapping => folder && inside(mapping.folder, folder))?.project_id ?? null;
        requireGrant(db, account.id, projectId);
        segment = { id: randomUUID(), conversation_id: randomUUID(), project_id: projectId };
        insertConversation.run(segment.conversation_id, projectId, codex ? 'Codex session' : 'Claude Code session', created, created);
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
      const messageId = randomUUID();
      const { changes } = insertMessage.run(messageId, segment.id, event.uuid, position, role, redact(content), model,
        created, raw === null ? null : redact(raw), typeof event.parentUuid === 'string' ? event.parentUuid : null);
      if (changes) db.prepare('UPDATE history_revision SET capture_run = ? WHERE message_id = ?').run(id, messageId);
      if (changes) touchConversation.run(created, segment.conversation_id);
      // Claude Code sessions are append-only logs: no current leaf, because /compact restarts parentUuid chains.
      messages += changes;
    }
    if (codex && context.sessionId && !events.length) {
      const segment = segmentFor.get(account.id, context.sessionId);
      const projectId = segment ? segment.project_id :
        mappings.find(mapping => inside(mapping.folder, context.cwd))?.project_id ?? null;
      requireGrant(db, account.id, projectId);
    }
    // Only the Codex session context is saved with the cursor, never bytes of an unfinished line.
    // Older readers resume from size. Both columns must point to the last complete line.
    const cursor = delta.offset + end;
    saveState.run(account.id, file, cursor, delta.mtime, delta.identity,
      cursor, codex ? Buffer.from(JSON.stringify(context) + '\n') : null, delta.lineCount);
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
    root = path.join(fs.realpathSync(path.dirname(source)), subdirectory);
  } catch {
    // Report missing or unreadable directories through entries().
  }
  function visit(directory, parts, levels) {
    const [level, ...remaining] = levels;
    for (const entry of entries(directory)) {
      const file = path.join(directory, entry.name);
      if (level) {
        if (entry.isDirectory() && level.test(entry.name)) visit(file, [...parts, entry.name], remaining);
        continue;
      }
      if (codex ? !rolloutName.test(entry.name) :
        !entry.name.endsWith('.jsonl') || /^(?:\.|.*(?:credential|secret|settings|token))/i.test(entry.name)) continue;
      stopSwitch.check();
      const relative = [...parts, entry.name].join('/');
      if ((options.exclude ?? []).some(glob => path.posix.matchesGlob(relative, glob) ||
          path.posix.matchesGlob(entry.name, glob))) {
        counts.skipped++;
        continue;
      }
      try {
        const result = transaction(db, () => importFile(file), false, 'capture');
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
  visit(root, [], codex ? [/^\d{4}$/, /^\d{2}$/, /^\d{2}$/] : [/./]);
  const status = problems.length ? 'partial' : 'completed';
  db.prepare('INSERT INTO import_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, provider, root, '', started, now(), status, JSON.stringify(counts), JSON.stringify(problems));
  require('./standing').recover(db);
  return { id, status, counts, problems };
}

module.exports = {
  inside, captureMappings,
  captureGemini: (...args) => require('./capture-gemini').captureGemini(...args),
  captureClaudeCode: (db, account, options) => capture(db, account, options, 'claude-code'),
  captureCodex: (db, account, options) => capture(db, account, options, 'codex')
};
