'use strict';

const { createHash } = require('node:crypto');
const q = require('../hub/quarantine');
const { releasedTitle, savedTitle, webIndex, webStatus } = require('../hub/overview');
const { visibleLink } = require('../hub/continuity');
const { messageSource, sharedHistory } = require('../hub/search');

function* exists(db, table) {
  const row = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = ?").get(table);
  yield;
  return row;
}

// Child capture, admission and locked delivery consume every step synchronously.
function finish(steps) {
  let step;
  do { step = steps.next(); } while (!step.done);
  return step.value;
}

const limit = 5000;
const overview = name => name === 'health' || name === 'enterprise_context';
const unavailable = (message = require('../hub/search-process').changed) => Object.assign(new Error(message), { expose: true });
function budget(end) {
  if (performance.now() >= end) throw unavailable(require('../hub/search-process').readTimedOut);
}

// One attempt on one connection. Cache programs only, never their rows or a snapshot.
function statements(db) {
  const cache = new Map();
  return {
    prepare(sql) {
      if (!cache.has(sql)) cache.set(sql, db.prepare(sql));
      return cache.get(sql);
    }
  };
}

// Use the same views as the tools, including the private connection's selection.
function grants(...args) {
  return finish(grantSteps(...args));
}

function* grantSteps(db, account, options = {}, end = Infinity) {
  const hash = createHash('sha256').update(JSON.stringify(options));
  if (!options.runsOnly && !options.allowGlobalHistory && db.prepare(
    'SELECT 1 FROM main.access_grants WHERE provider_account_id = ? AND project_id IS NULL').get(account)) {
    hash.update('global grant disallowed');
  }
  yield;
  let left = limit;
  function* include(sql, ...params) {
    budget(end);
    const rows = db.prepare(sql + ' LIMIT ?').all(...params, left + 1);
    yield;
    left -= rows.length;
    if (left < 0) throw unavailable();
    for (const row of rows.map(item => JSON.stringify(item)).sort()) hash.update(row);
    budget(end);
  }
  const selection = db.prepare("SELECT 1 FROM sqlite_temp_schema WHERE name = 'remote_selection'").get();
  yield;
  if (selection) {
    yield* include('SELECT project, checkpoint_write, all_projects FROM remote_selection');
  }
  yield* include('SELECT project_id FROM access_grants WHERE provider_account_id = ?', account);
  if (yield* exists(db, 'connector_permissions')) yield* include(
    'SELECT scope, project_id FROM connector_permissions WHERE account_id = ?', account);
  if (yield* exists(db, 'remote_checkpoint_grants')) yield* include(
    'SELECT project_id FROM remote_checkpoint_grants WHERE account_id = ?', account);
  return hash.digest('hex');
}

// Only the child searches for witnesses. Keep their IDs and uses outside the masked tool result.
// The first chat date can be the original chat timestamp, even when the message timestamp differs.
function evidence(db, account) {
  const reader = process.env.SPAR_PLAYER ? null : account;
  const extra = { messages: [], memories: [], projects: [], attachments: [], chats: [], witnesses: [] };
  const titles = new Map();
  const witness = (id, use) => { if (id != null) extra.witnesses.push([id, use]); };
  const from = `FROM conversation_segments s CROSS JOIN messages m ON m.segment_id = s.id
    WHERE s.conversation_id = ? AND ${q.readerMessage(true)}`;
  const first = db.prepare(`SELECT m.id ${from} ORDER BY s.created_at, s.rowid, m.position, m.rowid LIMIT 1`);
  const titleSegment = db.prepare('SELECT segment_id FROM messages WHERE id = ?');
  const latest = db.prepare(`SELECT m.id, ${releasedTitle} AS released FROM conversation_segments s JOIN messages m ON m.id = (
    SELECT m.id FROM messages m WHERE m.segment_id = s.id AND ${q.readerMessage(true)}
    ORDER BY m.created_at DESC LIMIT 1)
    WHERE s.conversation_id = ? ORDER BY m.created_at DESC,
    ${q.segmentDate(q.readerMessage(true))} DESC, s.id DESC LIMIT 1`);
  const segment = db.prepare(`SELECT m.id FROM conversation_segments s JOIN messages m ON m.segment_id = s.id
    WHERE s.id = ? AND ${q.readerMessage(true)} ORDER BY m.created_at LIMIT 1`);
  function dates(row, mode = 'full') {
    const id = row.conversation_id ?? row.id;
    if (!id) return;
    if (mode === 'full') witness(first.get(id, reader)?.id, 'created_at');
    const activity = latest.get(reader, id, reader);
    witness(activity?.id, mode === 'full' ? 'updated_at' : 'activity');
    if (mode === 'overview') {
      if (!activity) (extra.matches ??= []).push(id);
      else if (titles.has(id)) {
        // Prefer the activity itself so an unrelated older release can disappear.
        const proof = activity.released ? activity.id : titles.get(id);
        if (!activity.released) {
          const row = titleSegment.get(proof);
          if (!row) throw unavailable();
          (extra.segments ??= []).push(row.segment_id);
        }
        witness(proof, 'title');
      }
    }
    for (const item of row.segments ?? []) witness(segment.get(item.id, reader)?.id, 'segment.created_at');
  }
  return { extra, witness, dates, titles };
}

function capture(db, account, name, result, { web, ...extra } = {}, options) {
  const ids = { chats: [], messages: [], memories: [], projects: [], checkpoints: [], files: [],
    attachments: [], matches: [], segments: [], witnesses: [], scopes: [], ...extra };
  const chat = row => {
    ids.chats.push(row.id);
    if (row.match) ids.matches.push(row.id);
    for (const segment of row.segments ?? []) {
      ids.segments.push(segment.id);
      if (segment.current_leaf_native_id != null) {
        const leaf = db.prepare('SELECT id FROM messages WHERE segment_id = ? AND native_id = ?')
          .get(segment.id, segment.current_leaf_native_id);
        if (leaf) ids.messages.push(leaf.id);
      }
    }
  };
  const checkpoint = row => {
    if (!row?.id) return;
    ids.checkpoints.push(row.id);
    if (row.conversation_id) ids.chats.push(row.conversation_id);
    for (const id of row.source_refs ?? []) {
      ids.chats.push(id);
      ids.messages.push(id);
    }
  };
  for (const row of result?.items ?? (result ? [result] : [])) {
    if (row.message_id) ids.messages.push(row.message_id);
    if (row.source_message_id) ids.messages.push(row.source_message_id);
    if (row.conversation_id) ids.chats.push(row.conversation_id);
    if (row.file_id != null) ids.files.push(row.file_id);
    switch (name) {
      case 'list_conversations': case 'get_conversation': chat(row); break;
      case 'get_project': case 'list_projects': ids.projects.push(row.id); break;
      case 'get_memory': case 'search_memory': ids.memories.push(row.memory_id ?? row.id); break;
      case 'get_checkpoint': checkpoint(row); break;
      case 'get_working_state': checkpoint(row.checkpoint); break;
      case 'resume_context':
        for (const item of row.candidates ?? []) ids.chats.push(item.conversation_id);
        if (row.checkpoint?.id) ids.checkpoints.push(row.checkpoint.id);
        break;
    }
  }
  if (overview(name) && (ids.messages.length || ids.files.length || ids.attachments.length || ids.scopes.length)) {
    throw unavailable();
  }
  if (!overview(name) && ids.chats.length) {
    // Other tools can cover a whole chat if a single released message cannot prove the title.
    const title = db.prepare(`SELECT m.id FROM conversation_segments s CROSS JOIN messages m ON m.segment_id = s.id
      WHERE s.conversation_id = ? AND ${q.released} AND ${sharedHistory} LIMIT 1`);
    for (const id of new Set(ids.chats)) {
      const row = title.get(id);
      if (row) ids.witnesses.push([row.id, 'title']);
      else ids.scopes.push(id);
    }
  }
  const check = { ids, grants: grants(db, account, options), digest: '' };
  // Reserve one SHA-256 hex string and, for web status, a separator and a second hash.
  const digestBytes = 64 + (overview(name) && ids.sources?.length ? 1 + 64 : 0);
  const fits = () => Object.values(ids).reduce((n, list) => n + list.length, 0) <= limit &&
    Buffer.byteLength(JSON.stringify(check)) + digestBytes <= 256 * 1024;
  if (!fits()) {
    if (overview(name)) throw unavailable();
    const source = db.prepare('SELECT s.conversation_id FROM messages m JOIN conversation_segments s ON s.id = m.segment_id WHERE m.id = ?');
    const scopes = new Set([...ids.scopes, ...ids.chats]);
    for (const id of [...ids.messages, ...ids.witnesses.map(([key]) => key)]) {
      const row = source.get(id);
      if (!row) throw unavailable();
      scopes.add(row.conversation_id);
    }
    ids.scopes = [...scopes];
    ids.messages = [];
    ids.witnesses = [];
    if (!fits()) throw unavailable();
  }
  check.digest = digest(db, account, name, ids, Infinity, web);
  return check;
}

function digest(...args) {
  return finish(digestSteps(...args));
}

function* digestSteps(db, account, name, ids, end = Infinity, web) {
  const reader = process.env.SPAR_PLAYER ? null : account;
  const hash = createHash('sha256');
  function* check(keys, columns, source, ...params) {
    const unique = [...new Set(keys)];
    if (!unique.length) return;
    budget(end);
    const query = db.prepare(`SELECT ${columns} FROM json_each($ids) keys CROSS JOIN ${source} ORDER BY keys.key`);
    for (let i = 0; i < unique.length; i += 64) {
      budget(end);
      hash.update(JSON.stringify(query.all({ $ids: JSON.stringify(unique.slice(i, i + 64)) }, ...params)));
      yield;
    }
  }
  if (overview(name)) {
    // Only keyed facts here. Aggregate contributors and the message behind a
    // held flag can change without invalidating the snapshot.
    yield* check([account], 'a.id, a.provider, a.label, a.created_at', 'provider_accounts a ON a.id = keys.value');
    // A web-only change can be retried. SQLite evidence must still match first.
    let webSuffix = '';
    if (ids.sources?.length) {
      const accounts = web === undefined ? webIndex() : web;
      yield;
      const sync = createHash('sha256').update(accounts ? 'available' : 'unreadable');
      const source = db.prepare('SELECT id, provider, label, created_at FROM provider_accounts WHERE id = ?');
      for (const id of ids.sources) {
        budget(end);
        const row = source.get(id);
        yield;
        hash.update(JSON.stringify(row ?? null));
        sync.update(JSON.stringify([id, row && webStatus(accounts, row)]));
      }
      webSuffix = '.' + sync.digest('hex');
    }
    yield* check(ids.imports ?? [], 'r.id, r.format, r.source_path, r.status, r.started_at, r.finished_at',
      'import_runs r ON r.id = keys.value');
    // A capture path can connect an import root to a source or set its freshness interval.
    const paths = ids.witnesses.filter(([, use]) => use === 'source.path').map(([id]) => id);
    yield* check(paths, 'm.id, t.account_id, t.path',
      `messages m ON m.id = keys.value CROSS JOIN conversation_segments s ON s.id = m.segment_id
       CROSS JOIN capture_state t ON t.account_id = s.provider_account_id AND t.path = s.imported_from`);
    yield* check(ids.witnesses.map(([id]) => id), `m.id, rev.revision, rev.capture_run, m.created_at, s.id AS segment, s.conversation_id,
      s.provider_account_id, s.imported_from, c.project_id, ${q.readerMessage(true)} AS readable,
      h.trust, h.source`, `messages m ON m.id = keys.value ${messageSource}
      LEFT JOIN history_trust h ON h.message_id = m.id`, reader);
    const titles = ids.witnesses.filter(([, use]) => use === 'title').map(([id]) => id);
    if (titles.length) {
      // A repeatable denial is never evidence. Only private saves need the segment checks.
      const title = db.prepare(`SELECT m.id, CASE WHEN ${releasedTitle} THEN 'released'
        WHEN ${savedTitle} THEN 'saved' END AS proof FROM messages m ${messageSource} WHERE m.id = ?`);
      for (const id of new Set(titles)) {
        budget(end);
        const row = title.get(reader, id);
        yield;
        if (!row?.proof) throw unavailable();
        hash.update(JSON.stringify(row));
      }
    }
    yield* check(ids.chats, `c.id, c.project_id, c.title, c.created_at,
      EXISTS (SELECT 1 FROM import_keys WHERE type = 'conversation' AND local_id = c.id) AS imported`,
      'conversations c ON c.id = keys.value');
    // A saved title is private once a second segment joins its conversation.
    yield* check(ids.segments, `s.id, EXISTS (SELECT 1 FROM conversation_segments sibling INDEXED BY segments_by_conversation
      WHERE sibling.conversation_id = s.conversation_id AND sibling.id <> s.id) AS sibling`,
      'conversation_segments s ON s.id = keys.value');
    yield* check(ids.matches, `r.id, json_extract(r.raw_json, '$.sync_origin') AS origin,
      json_extract(r.raw_json, '$.local_only') AS private,
      EXISTS (SELECT 1 FROM conversation_segments s INDEXED BY segments_by_conversation
        CROSS JOIN messages m ON m.segment_id = s.id WHERE s.conversation_id = r.id) AS populated`,
      'matches r ON r.id = keys.value');
    yield* check(ids.projects, 'p.id, p.name', 'projects p ON p.id = keys.value');
    // The largest overview can read at most 35% of 8000 tokens for a note.
    yield* check(ids.memories, `e.id, e.scope, e.project_id, e.conversation_id, e.kind, e.status,
      e.owner_account_id, substr(e.content, 1, 2801) AS content, e.updated_at`, 'memory_entries e ON e.id = keys.value');
    if (ids.checkpoints.length) {
      const trust = (yield* exists(db, 'checkpoint_trust')) ? '(SELECT revision FROM checkpoint_trust WHERE id = k.id)' : 'NULL';
      yield* check(ids.checkpoints, `k.*, ${q.externalCheckpoint} AS external, ${trust} AS revision`,
        'checkpoints k ON k.id = keys.value');
    }
    budget(end);
    return hash.digest('hex') + webSuffix;
  }
  yield* check(ids.chats, `c.id, c.project_id, octet_length(c.title), c.created_at, octet_length(p.name)`,
    'conversations c ON c.id = keys.value LEFT JOIN projects p ON p.id = c.project_id');
  yield* check(ids.segments, `s.id, s.conversation_id, octet_length(s.native_id), octet_length(s.native_title),
    s.provider_account_id, octet_length(s.imported_from), s.created_at`, 'conversation_segments s ON s.id = keys.value');
  if (ids.matches.length) yield* check(ids.matches, `r.id, octet_length(r.raw_json), c.updated_at,
    ${(yield* exists(db, 'local_writes')) ? "(SELECT digest FROM local_writes WHERE entity = 'match' AND id = r.id)" : 'NULL'} AS proof`,
    'matches r ON r.id = keys.value JOIN conversations c ON c.id = r.id');
  const fields = `m.id, rev.revision, m.created_at, s.id AS segment, octet_length(s.native_title),
    s.conversation_id, s.provider_account_id, octet_length(s.imported_from), ${q.readerMessage(true)} AS readable,
    h.trust, h.source, ${sharedHistory} AS shared`;
  const trust = 'LEFT JOIN history_trust h ON h.message_id = m.id';
  yield* check([...ids.messages, ...ids.witnesses.map(([id]) => id)], `${fields}, c.project_id,
    ${visibleLink('m.parent_native_id', true, 'm.segment_id')} IS NOT NULL AS parent`,
    `messages m ON m.id = keys.value ${messageSource} ${trust}`, reader);

  // Cached match headers and raw prompts can depend on other turns. Stream a bounded
  // revision and trust fingerprint by chat, never a list of all their IDs over IPC.
  const scopes = new Set([...ids.matches, ...ids.scopes]);
  if (scopes.size) {
    // Both queries fetch at most the remaining budget plus one overflow row.
    const scan = (stmt, ...args) => stmt.iterate ? stmt.iterate(...args) : stmt.all(...args);
    const activity = (yield* exists(db, 'history_activity')) ? 'INDEXED BY history_activity' : '';
    let left = 20000;
    const segments = db.prepare(`SELECT s.id, c.project_id FROM conversations c CROSS JOIN conversation_segments s
      ON s.conversation_id = c.id WHERE c.id = ? ORDER BY s.id LIMIT ?`);
    yield;
    const rows = db.prepare(`SELECT ${fields} FROM conversation_segments s CROSS JOIN messages m ${activity}
      ON m.segment_id = s.id ${q.sourceRevision} ${trust} WHERE s.id = ? ORDER BY m.created_at, m.id LIMIT ?`);
    yield;
    const count = () => {
      if (--left < 0) throw unavailable(require('../hub/search-process').tooLarge);
      budget(end);
    };
    for (const id of scopes) {
      budget(end);
      // Finish the outer cursor before yielding. An iterator would pin a WAL snapshot.
      const batch = segments.all(id, left + 1);
      yield;
      for (const segment of batch) {
        count();
        hash.update(JSON.stringify(segment));
        const params = [reader, segment.id, left + 1];
        for (const row of scan(rows, ...params)) {
          count();
          hash.update(JSON.stringify(row));
        }
        yield;
      }
    }
  }
  yield* check(ids.memories, `e.id, e.scope, e.project_id, e.conversation_id, e.kind, e.status, octet_length(e.source),
    e.owner_account_id, octet_length(e.content), e.updated_at, e.source_message_id, e.supersedes_id, octet_length(p.name),
    s.conversation_id AS source_chat, ${sharedHistory} AS shared`,
    `memory_entries e ON e.id = keys.value LEFT JOIN projects p ON p.id = e.project_id
      LEFT JOIN messages m ON m.id = e.source_message_id
      LEFT JOIN conversation_segments s ON s.id = m.segment_id`);
  yield* check(ids.projects, 'p.id, octet_length(p.name), p.updated_at' + (name === 'list_projects' ? '' : ', octet_length(p.instructions)'),
    'projects p ON p.id = keys.value');
  if (ids.checkpoints.length) {
    const trust = (yield* exists(db, 'checkpoint_trust')) ? '(SELECT revision FROM checkpoint_trust WHERE id = k.id)' : 'NULL';
    yield* check(ids.checkpoints, `k.id, k.project_id, k.conversation_id, k.created_at, k.created_by_account_id,
      octet_length(k.objective), octet_length(k.completed), octet_length(k.decisions), octet_length(k.facts),
      octet_length(k.open_issues), octet_length(k.next_actions), octet_length(k.files), octet_length(k.source_refs),
      ${q.externalCheckpoint} AS external, ${trust} AS revision`, 'checkpoints k ON k.id = keys.value');
  }
  yield* check(ids.files, 'f.id, f.folder_id, octet_length(f.relative_path), f.sha256, f.kind, f.missing, d.project_id, octet_length(d.path)',
    'project_files f ON f.id = keys.value JOIN project_folders d ON d.id = f.folder_id');
  yield* check(ids.attachments, `f.id, t.revision, ${q.heldAttachment()} AS held, ${sharedHistory} AS shared`,
    `attachments f ON f.id = keys.value LEFT JOIN attachment_trust t ON t.attachment_id = f.id
      JOIN messages m ON m.id = f.message_id JOIN conversation_segments s ON s.id = m.segment_id`);
  budget(end);
  return hash.digest('hex');
}

module.exports = { statements, finish, grants, grantSteps, evidence, capture, digest, digestSteps };
