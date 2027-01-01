'use strict';

const { createHash } = require('node:crypto');
const q = require('../hub/quarantine');
const { visibleLink } = require('../hub/continuity');
const { messageSource, sharedHistory } = require('../hub/search');

const exists = (db, table) => db.prepare("SELECT 1 FROM sqlite_schema WHERE name = ?").get(table);
const limit = 5000;
const unavailable = (message = require('../hub/search-process').changed) => Object.assign(new Error(message), { expose: true });
function budget(end) {
  if (performance.now() >= end) throw unavailable();
}

// Use the same views as the tools, including the private connection's selection.
function grants(db, account, options = {}, end = Infinity) {
  const hash = createHash('sha256').update(JSON.stringify(options));
  if (!options.runsOnly && !options.allowGlobalHistory && db.prepare(
    'SELECT 1 FROM main.access_grants WHERE provider_account_id = ? AND project_id IS NULL').get(account)) {
    hash.update('global grant disallowed');
  }
  let left = limit;
  function include(sql, ...params) {
    budget(end);
    const rows = db.prepare(sql + ' LIMIT ?').all(...params, left + 1);
    left -= rows.length;
    if (left < 0) throw unavailable();
    for (const row of rows.map(item => JSON.stringify(item)).sort()) hash.update(row);
    budget(end);
  }
  if (db.prepare("SELECT 1 FROM sqlite_temp_schema WHERE name = 'remote_selection'").get()) {
    include('SELECT project, checkpoint_write, all_projects FROM remote_selection');
  }
  include('SELECT project_id FROM access_grants WHERE provider_account_id = ?', account);
  if (exists(db, 'connector_permissions')) include(
    'SELECT scope, project_id FROM connector_permissions WHERE account_id = ?', account);
  if (exists(db, 'remote_checkpoint_grants')) include(
    'SELECT project_id FROM remote_checkpoint_grants WHERE account_id = ?', account);
  return hash.digest('hex');
}

// Only the child searches for witnesses. Keep their IDs and uses outside the masked tool result.
// The first chat date can be the original chat timestamp, even when the message timestamp differs.
function evidence(db, account) {
  const reader = process.env.SPAR_PLAYER ? null : account;
  const extra = { messages: [], memories: [], projects: [], attachments: [], chats: [], witnesses: [] };
  const witness = (id, use) => { if (id != null) extra.witnesses.push([id, use]); };
  const from = `FROM conversation_segments s CROSS JOIN messages m ON m.segment_id = s.id
    WHERE s.conversation_id = ? AND ${q.readerMessage(true)}`;
  const first = db.prepare(`SELECT m.id ${from} ORDER BY s.created_at, s.rowid, m.position, m.rowid LIMIT 1`);
  const latest = db.prepare(`SELECT m.id FROM conversation_segments s JOIN messages m ON m.id = (
    SELECT m.id FROM messages m WHERE m.segment_id = s.id AND ${q.readerMessage(true)}
    ORDER BY m.created_at DESC LIMIT 1)
    WHERE s.conversation_id = ? ORDER BY m.created_at DESC,
    ${q.segmentDate(q.readerMessage(true))} DESC, s.id DESC LIMIT 1`);
  const segment = db.prepare(`SELECT m.id FROM conversation_segments s JOIN messages m ON m.segment_id = s.id
    WHERE s.id = ? AND ${q.readerMessage(true)} ORDER BY m.created_at LIMIT 1`);
  function dates(row, activityOnly = false) {
    const id = row.conversation_id ?? row.id;
    if (!id) return;
    if (!activityOnly) witness(first.get(id, reader)?.id, 'created_at');
    witness(latest.get(reader, id, reader)?.id, activityOnly ? 'activity' : 'updated_at');
    for (const item of row.segments ?? []) witness(segment.get(item.id, reader)?.id, 'segment.created_at');
  }
  return { extra, witness, dates };
}

function capture(db, account, name, result, extra = {}, options) {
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
  // A title needs a readable row. Saved-only titles and empty matches have special rules,
  // so cover those chats as a whole when there is no released, shared witness.
  const title = db.prepare(`SELECT m.id FROM conversation_segments s CROSS JOIN messages m ON m.segment_id = s.id
    WHERE s.conversation_id = ? AND ${q.released} AND ${sharedHistory} LIMIT 1`);
  for (const id of new Set(ids.chats)) {
    const row = title.get(id);
    if (row) ids.witnesses.push([row.id, 'title']);
    else ids.scopes.push(id);
  }
  const check = { ids, grants: grants(db, account, options), digest: '' };
  const fits = () => Object.values(ids).reduce((n, list) => n + list.length, 0) <= limit &&
    Buffer.byteLength(JSON.stringify(check)) + 64 <= 256 * 1024;
  if (!fits()) {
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
  check.digest = digest(db, account, name, ids);
  return check;
}

function digest(db, account, name, ids, end = Infinity) {
  const reader = process.env.SPAR_PLAYER ? null : account;
  const hash = createHash('sha256');
  function check(keys, columns, source, ...params) {
    const unique = [...new Set(keys)];
    if (!unique.length) return;
    budget(end);
    const query = db.prepare(`SELECT ${columns} FROM json_each($ids) keys CROSS JOIN ${source} ORDER BY keys.key`);
    for (let i = 0; i < unique.length; i += 64) {
      budget(end);
      hash.update(JSON.stringify(query.all({ $ids: JSON.stringify(unique.slice(i, i + 64)) }, ...params)));
    }
  }
  check(ids.chats, `c.id, c.project_id, octet_length(c.title), c.created_at, octet_length(p.name)`,
    'conversations c ON c.id = keys.value LEFT JOIN projects p ON p.id = c.project_id');
  check(ids.segments, `s.id, s.conversation_id, octet_length(s.native_id), octet_length(s.native_title),
    s.provider_account_id, octet_length(s.imported_from), s.created_at`, 'conversation_segments s ON s.id = keys.value');
  if (ids.matches.length) check(ids.matches, `r.id, octet_length(r.raw_json), c.updated_at,
    ${exists(db, 'local_writes') ? "(SELECT digest FROM local_writes WHERE entity = 'match' AND id = r.id)" : 'NULL'} AS proof`,
    'matches r ON r.id = keys.value JOIN conversations c ON c.id = r.id');
  const fields = `m.id, rev.revision, m.created_at, s.id AS segment, octet_length(s.native_title),
    s.conversation_id, s.provider_account_id, octet_length(s.imported_from), ${q.readerMessage(true)} AS readable,
    h.trust, h.source, ${sharedHistory} AS shared`;
  const trust = 'LEFT JOIN history_trust h ON h.message_id = m.id';
  check([...ids.messages, ...ids.witnesses.map(([id]) => id)], `${fields}, c.project_id,
    ${visibleLink('m.parent_native_id', true, 'm.segment_id')} IS NOT NULL AS parent`,
    `messages m ON m.id = keys.value ${messageSource} ${trust}`, reader);

  // Cached match headers and raw prompts can depend on other turns. Stream a bounded
  // revision and trust fingerprint by chat, never a list of all their IDs over IPC.
  const scopes = new Set([...ids.matches, ...ids.scopes]);
  if (scopes.size) {
    // Both queries fetch at most the remaining budget plus one overflow row.
    const scan = (stmt, ...args) => stmt.iterate ? stmt.iterate(...args) : stmt.all(...args);
    const activity = exists(db, 'history_activity') ? 'INDEXED BY history_activity' : '';
    let left = 20000;
    const segments = db.prepare(`SELECT s.id, c.project_id FROM conversations c CROSS JOIN conversation_segments s
      ON s.conversation_id = c.id WHERE c.id = ? ORDER BY s.id LIMIT ?`);
    const rows = db.prepare(`SELECT ${fields} FROM conversation_segments s CROSS JOIN messages m ${activity}
      ON m.segment_id = s.id ${q.sourceRevision} ${trust} WHERE s.id = ? ORDER BY m.created_at, m.id LIMIT ?`);
    const count = () => {
      if (--left < 0) throw unavailable(require('../hub/search-process').tooLarge);
      budget(end);
    };
    for (const id of scopes) {
      budget(end);
      for (const segment of scan(segments, id, left + 1)) {
        count();
        hash.update(JSON.stringify(segment));
        const params = [reader, segment.id, left + 1];
        for (const row of scan(rows, ...params)) {
          count();
          hash.update(JSON.stringify(row));
        }
      }
    }
  }
  check(ids.memories, `e.id, e.scope, e.project_id, e.conversation_id, e.kind, e.status, octet_length(e.source),
    e.owner_account_id, octet_length(e.content), e.updated_at, e.source_message_id, e.supersedes_id, octet_length(p.name),
    s.conversation_id AS source_chat, ${sharedHistory} AS shared`,
    `memory_entries e ON e.id = keys.value LEFT JOIN projects p ON p.id = e.project_id
      LEFT JOIN messages m ON m.id = e.source_message_id
      LEFT JOIN conversation_segments s ON s.id = m.segment_id`);
  check(ids.projects, 'p.id, octet_length(p.name), p.updated_at' + (name === 'list_projects' ? '' : ', octet_length(p.instructions)'),
    'projects p ON p.id = keys.value');
  if (ids.checkpoints.length) {
    const trust = exists(db, 'checkpoint_trust') ? '(SELECT revision FROM checkpoint_trust WHERE id = k.id)' : 'NULL';
    check(ids.checkpoints, `k.id, k.project_id, k.conversation_id, k.created_at, k.created_by_account_id,
      octet_length(k.objective), octet_length(k.completed), octet_length(k.decisions), octet_length(k.facts),
      octet_length(k.open_issues), octet_length(k.next_actions), octet_length(k.files), octet_length(k.source_refs),
      ${q.externalCheckpoint} AS external, ${trust} AS revision`, 'checkpoints k ON k.id = keys.value');
  }
  check(ids.files, 'f.id, f.folder_id, octet_length(f.relative_path), f.sha256, f.kind, f.missing, d.project_id, octet_length(d.path)',
    'project_files f ON f.id = keys.value JOIN project_folders d ON d.id = f.folder_id');
  check(ids.attachments, `f.id, t.revision, ${q.heldAttachment()} AS held, ${sharedHistory} AS shared`,
    `attachments f ON f.id = keys.value LEFT JOIN attachment_trust t ON t.attachment_id = f.id
      JOIN messages m ON m.id = f.message_id JOIN conversation_segments s ON s.id = m.segment_id`);
  budget(end);
  return hash.digest('hex');
}

module.exports = { grants, evidence, capture, digest };
