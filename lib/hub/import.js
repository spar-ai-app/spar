'use strict';

const fs = require('node:fs');
const { createHash, randomUUID } = require('node:crypto');
const { addAccount, addProject, grant, now, requireGrant, timestamp, transaction } = require('./store');
const { checkpointFields } = require('./continuity');

function field(record, key, fallback) {
  const value = record[key] === undefined ? fallback : record[key];
  if (typeof value !== 'string') throw new Error(`${key} must be a string.`);
  return value;
}

function optional(record, key) {
  return record[key] == null ? null : field(record, key);
}

function identity(record, key) {
  const value = field(record, key);
  if (!value.trim()) throw new Error(`${key} must not be empty.`);
  return value;
}

function importCanonical(db, file, accountId = null, preserveIds = false) {
  const databaseFile = db.prepare("SELECT file FROM pragma_database_list WHERE name = 'main'").get().file;
  if (databaseFile) {
    const source = fs.statSync(file);
    const target = fs.statSync(databaseFile);
    if (source.dev === target.dev && source.ino === target.ino) throw new Error('Choose a JSON Lines file outside the hub database.');
  }
  const bytes = fs.readFileSync(file);
  const id = randomUUID();
  const started = now();
  const counts = Object.fromEntries(['account', 'project', 'conversation', 'segment', 'message', 'attachment', 'memory', 'checkpoint', 'grant'].map(type => [type, 0]));
  const problems = [];
  db.prepare("INSERT INTO import_runs VALUES (?, 'canonical', ?, ?, ?, NULL, 'running', '{}', '[]')")
    .run(id, file, createHash('sha256').update(bytes).digest('hex'), started);

  const lookup = db.prepare('SELECT local_id FROM import_keys WHERE type = ? AND source_id = ?');
  const remember = db.prepare('INSERT INTO import_keys VALUES (?, ?, ?)');
  const conversation = db.prepare('SELECT * FROM conversations WHERE id = ?');
  const conversationForSegment = db.prepare(`
    SELECT c.* FROM conversations c JOIN conversation_segments s ON s.conversation_id = c.id WHERE s.id = ?
  `);
  const conversationForMessage = db.prepare(`
    SELECT c.* FROM conversations c JOIN conversation_segments s ON s.conversation_id = c.id
    JOIN messages m ON m.segment_id = s.id WHERE m.id = ?
  `);

  function ref(record, key, type, nullable = false) {
    if (nullable && record[key] == null) return null;
    const result = lookup.get(type, identity(record, key));
    if (!result) throw new Error(`Unknown ${key} reference.`);
    return result.local_id;
  }

  function check(projectId) {
    if (accountId !== null) requireGrant(db, accountId, projectId);
  }

  let activeConversation;
  function checkConversation(row) {
    if (!row || row.id !== activeConversation) throw new Error('Record must follow its conversation record.');
    check(row.project_id);
  }

  function insert(record, localId, existing, pendingProblems, line) {
    const created = timestamp(field(record, 'created_at', started));
    switch (record.type) {
      case 'account': {
        const label = identity(record, 'label');
        const provider = identity(record, 'provider');
        const prior = db.prepare('SELECT * FROM provider_accounts WHERE label = ?').get(label);
        if (prior && prior.provider !== provider) throw new Error('Account label belongs to a different provider.');
        return prior?.id || addAccount(db, provider, label, created, localId);
      }
      case 'project': {
        const name = identity(record, 'name');
        if (name === 'global') throw new Error('Choose a project name other than global.');
        const prior = db.prepare('SELECT id FROM projects WHERE name = ?').get(name);
        if (prior) {
          check(prior.id);
          return prior.id;
        }
        const projectId = addProject(db, name, field(record, 'instructions', ''), created,
          timestamp(field(record, 'updated_at', created)), localId);
        if (accountId !== null) grant(db, accountId, projectId);
        return projectId;
      }
      case 'conversation': {
        const projectId = ref(record, 'project_id', 'project', true);
        check(projectId);
        if (existing) {
          if (conversation.get(localId).project_id !== projectId) throw new Error('Conversation ID belongs to a different project.');
          return localId;
        }
        db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)').run(localId, projectId,
          field(record, 'title', ''), created, timestamp(field(record, 'updated_at', created)));
        return localId;
      }
      case 'segment': {
        const conversationId = ref(record, 'conversation_id', 'conversation');
        checkConversation(conversation.get(conversationId));
        const ownerId = ref(record, 'provider_account_id', 'account');
        const nativeId = identity(record, 'native_id');
        const prior = db.prepare('SELECT * FROM conversation_segments WHERE provider_account_id = ? AND native_id = ?')
          .get(ownerId, nativeId);
        if (prior && prior.conversation_id !== conversationId) throw new Error('Native conversation is already linked elsewhere.');
        const leaf = optional(record, 'current_leaf_native_id');
        if (prior) {
          if (record.current_leaf_native_id !== undefined) db.prepare(
            'UPDATE conversation_segments SET current_leaf_native_id = ? WHERE id = ?'
          ).run(leaf, prior.id);
          return prior.id;
        }
        if (existing) throw new Error('Segment ID has different provenance.');
        db.prepare('INSERT INTO conversation_segments VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(localId, conversationId, ownerId, nativeId, optional(record, 'native_title'),
            record.imported_from === undefined ? file : optional(record, 'imported_from'), created, leaf);
        return localId;
      }
      case 'message': {
        const segmentId = ref(record, 'segment_id', 'segment');
        const parent = conversationForSegment.get(segmentId);
        checkConversation(parent);
        const nativeId = optional(record, 'native_id');
        if (!Number.isSafeInteger(record.position) || record.position < 0) throw new Error('Invalid message position.');
        const prior = nativeId === null
          ? db.prepare('SELECT id FROM messages WHERE segment_id = ? AND native_id IS NULL AND position = ?').get(segmentId, record.position)
          : db.prepare('SELECT id FROM messages WHERE segment_id = ? AND native_id = ?').get(segmentId, nativeId);
        const parentNativeId = optional(record, 'parent_native_id');
        if (prior) {
          if (record.parent_native_id !== undefined) db.prepare(
            'UPDATE messages SET parent_native_id = ? WHERE id = ?'
          ).run(parentNativeId, prior.id);
          return prior.id;
        }
        if (existing) throw new Error('Message ID has different provenance.');
        const raw = optional(record, 'raw_json');
        if (raw !== null) JSON.parse(raw);
        if (record.raw !== undefined) throw new Error('Use raw_json with the original JSON encoded as a string.');
        db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(localId, segmentId,
          nativeId, record.position, identity(record, 'role'), field(record, 'content'),
          optional(record, 'model'), created, raw, parentNativeId);
        db.prepare('UPDATE conversations SET updated_at = max(updated_at, ?) WHERE id = ?').run(created, parent.id);
        return localId;
      }
      case 'attachment': {
        const messageId = ref(record, 'message_id', 'message');
        checkConversation(conversationForMessage.get(messageId));
        if (existing && !db.prepare('SELECT 1 FROM attachments WHERE id = ? AND message_id = ?').get(localId, messageId)) {
          throw new Error('Attachment ID belongs to a different message.');
        }
        let status = field(record, 'status', 'missing');
        if (!['present', 'missing', 'inaccessible'].includes(status)) throw new Error('Invalid attachment status.');
        const encoded = optional(record, 'content_base64');
        const content = encoded === null ? null : Buffer.from(encoded, 'base64');
        if (content !== null && content.toString('base64') !== encoded) throw new Error('Invalid attachment base64.');
        if (status === 'present' && content === null) status = 'missing';
        if (content !== null) status = 'present';
        if (!existing) db.prepare("INSERT INTO attachments VALUES (?, ?, ?, ?, ?, ?, CASE WHEN ? = '' THEN zeroblob(0) ELSE ? END)").run(localId, messageId,
          identity(record, 'name'), field(record, 'kind', 'file'), status, optional(record, 'note'), encoded, content);
        const stored = db.prepare('SELECT status FROM attachments WHERE id = ?').get(localId);
        if (stored.status !== 'present') pendingProblems.push({ line, code: 'attachment_' + stored.status, id: localId });
        return localId;
      }
      case 'memory': {
        const scope = identity(record, 'scope');
        const conversationId = ref(record, 'conversation_id', 'conversation', true);
        const projectId = ref(record, 'project_id', 'project', true);
        const ownerId = ref(record, 'provider_account_id', 'account', scope !== 'agent');
        const sourceId = ref(record, 'source_message_id', 'message', true);
        const supersedesId = ref(record, 'supersedes_id', 'memory', true);
        if ((scope === 'global' && (projectId || conversationId || ownerId)) ||
            (scope === 'project' && (!projectId || conversationId || ownerId)) ||
            (scope === 'conversation' && (ownerId || (!conversationId && !preserveIds))) ||
            (conversationId && conversation.get(conversationId).project_id !== projectId)) {
          throw new Error('Memory scope does not match its references.');
        }
        if (conversationId && accountId !== null) checkConversation(conversation.get(conversationId));
        check(projectId);
        if (scope === 'agent' && accountId !== null && ownerId !== accountId) throw new Error('Access denied for agent memory.');
        if (sourceId && conversationForMessage.get(sourceId).project_id !== projectId) {
          throw new Error('Memory source belongs to a different project.');
        }
        if (supersedesId && !db.prepare(`
          SELECT 1 FROM memory_entries WHERE id = ? AND scope = ? AND project_id IS ?
            AND conversation_id IS ? AND owner_account_id IS ?
        `).get(supersedesId, scope, projectId, conversationId, ownerId)) {
          throw new Error('Superseded memory belongs to a different scope.');
        }
        if (existing && !db.prepare(`
          SELECT 1 FROM memory_entries WHERE id = ? AND scope = ? AND project_id IS ?
            AND conversation_id IS ? AND owner_account_id IS ?
        `).get(localId, scope, projectId, conversationId, ownerId)) {
          throw new Error('Memory ID belongs to a different scope.');
        }
        if (!existing) db.prepare('INSERT INTO memory_entries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(localId, scope, projectId, conversationId, identity(record, 'kind'), identity(record, 'status'),
            field(record, 'content'), optional(record, 'source'), sourceId, supersedesId, created,
            timestamp(field(record, 'updated_at', created)), ownerId);
        return localId;
      }
      case 'checkpoint': {
        if (accountId !== null) throw new Error('Checkpoint restore requires local owner import.');
        const projectId = ref(record, 'project_id', 'project');
        const conversationId = ref(record, 'conversation_id', 'conversation', true);
        const creator = ref(record, 'created_by_account_id', 'account');
        if (conversationId && conversation.get(conversationId).project_id !== projectId) {
          throw new Error('Checkpoint conversation belongs to a different project.');
        }
        const values = checkpointFields.map(key => {
          const value = record[key] ?? [];
          if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) {
            throw new Error(`${key} must be a list of strings.`);
          }
          return JSON.stringify(value);
        });
        if (!existing) db.prepare('INSERT INTO checkpoints VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(localId, conversationId, projectId, identity(record, 'objective'), ...values, creator, created);
        return localId;
      }
      case 'grant': {
        if (accountId !== null) throw new Error('Grant restore requires local owner import.');
        const result = db.prepare('INSERT INTO access_grants VALUES (?, ?, ?) ON CONFLICT DO NOTHING')
          .run(ref(record, 'provider_account_id', 'account'), ref(record, 'project_id', 'project', true), created);
        if (result.changes) pendingGrants++;
        return localId;
      }
    }
  }

  let pending = [];
  let inConversation = false;
  let line = 0;
  let status = 'completed';
  const tables = { account: 'provider_accounts', project: 'projects', conversation: 'conversations',
    segment: 'conversation_segments', message: 'messages', attachment: 'attachments', memory: 'memory_entries', checkpoint: 'checkpoints' };
  let pendingGrants;
  function commit() {
    if (!pending.length) return;
    activeConversation = undefined;
    pendingGrants = 0;
    const added = [];
    const pendingProblems = [];
    transaction(db, () => {
      for (const work of pending) {
        const { record } = work;
        line = work.line;
        const key = identity(record, 'id');
        const existing = lookup.get(record.type, key);
        const candidate = existing?.local_id ?? (preserveIds ? key : randomUUID());
        const alreadyStored = preserveIds && record.type !== 'grant' &&
          db.prepare(`SELECT 1 FROM ${tables[record.type]} WHERE id = ?`).get(candidate);
        const localId = insert(record, candidate, existing, pendingProblems, line);
        if (existing && localId !== candidate) throw new Error('Source ID already maps to a different record.');
        if (record.type === 'conversation') activeConversation = localId;
        if (!existing && record.type !== 'grant') {
          remember.run(record.type, key, localId);
          if (localId === candidate && !alreadyStored) added.push(record.type);
        }
      }
    });
    for (const type of added) counts[type]++;
    counts.grant += pendingGrants;
    problems.push(...pendingProblems);
    pending = [];
  }
  try {
    for (const [index, text] of bytes.toString('utf8').split(/\r?\n/).entries()) {
      if (!text.trim()) {
        commit();
        inConversation = false;
        continue;
      }
      line = index + 1;
      const record = JSON.parse(text);
      if (!record || typeof record.type !== 'string' || !Object.hasOwn(counts, record.type)) throw new Error('Unknown canonical record type.');
      if (['account', 'project', 'conversation'].includes(record.type)) {
        commit();
        inConversation = record.type === 'conversation';
      }
      pending.push({ record, line: index + 1 });
      if (!inConversation) commit();
    }
    commit();
  } catch (err) {
    status = 'failed';
    // Parser and SQLite errors can quote input values. Keep the report free of those values.
    const message = err instanceof SyntaxError ? 'Invalid JSON.' :
      err.code?.startsWith('ERR_SQLITE') ? 'Record violates a database constraint.' : err.message;
    problems.push({ line, code: 'invalid_record', message });
  }
  db.prepare('UPDATE import_runs SET finished_at = ?, status = ?, counts = ?, problems = ? WHERE id = ?')
    .run(now(), status, JSON.stringify(counts), JSON.stringify(problems), id);
  return { id, status, counts, problems };
}

module.exports = { importCanonical };
