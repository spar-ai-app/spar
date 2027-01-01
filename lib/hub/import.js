'use strict';

const fs = require('node:fs');
const { createHash, randomUUID } = require('node:crypto');
const { addAccount, addProject, grant, now, requireGrant, timestamp, whenUnlocked, oneWait } = require('./store');
const { checkpointFields } = require('./continuity');
const { redactor, redactBytes } = require('./redact');
const { readRecords, saveChunks, redactWindowChars } = require('./import-payload');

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

function importCanonical(db, file, accountId = null, preserveIds = false, { chunkSize = 64 * 1024, maxProblems = 1000 } = {}) {
  if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0) throw new Error('Invalid import chunk size.');
  if (!Number.isSafeInteger(maxProblems) || maxProblems <= 0) throw new Error('Invalid import problem limit.');
  const fd = fs.openSync(file, 'r');
  try {
    const databaseFile = db.prepare("SELECT file FROM pragma_database_list WHERE name = 'main'").get().file;
    if (databaseFile) {
      // bigint: Windows file IDs can be above 2^53, where a number rounds neighbouring files into one.
      const source = fs.fstatSync(fd, { bigint: true });
      const target = fs.statSync(databaseFile, { bigint: true });
      if (source.dev === target.dev && source.ino === target.ino) throw new Error('Choose a JSON Lines file outside the hub database.');
    }
    return oneWait(() => importRecords(db, file, fd, accountId, preserveIds, Buffer.allocUnsafe(chunkSize), maxProblems));
  } finally {
    fs.closeSync(fd);
  }
}

function importInboxCanonical(db, fd, inbox) {
  return importRecords(db, inbox.source, fd, null, false, Buffer.allocUnsafe(64 * 1024), 1000, inbox);
}

function importRecords(db, file, fd, accountId, preserveIds, buffer, maxProblems, inbox) {
  const hash = createHash('sha256');
  const id = randomUUID();
  const started = now();
  // Credentials are replaced before the insert, so they never reach a table or the search index.
  // IDs, native IDs, labels, names and paths identify records and stay as they are.
  const redact = redactor();
  const clean = value => value === null ? null : redact(value);
  const counts = Object.fromEntries(['account', 'project', 'conversation', 'segment', 'message', 'attachment', 'memory', 'checkpoint', 'grant'].map(type => [type, 0]));
  // Keep the first problems in detail and count the rest, so memory stays bounded on huge imports.
  const problems = [];
  let omittedProblems = 0;
  const addProblem = problem => {
    if (problems.length < maxProblems) problems.push(problem);
    else omittedProblems++;
  };
  if (inbox?.problems) {
    for (const problem of inbox.problems) addProblem(problem);
  }
  // The caller of an inbox import holds the write lock already.
  const write = inbox ? work => work() : whenUnlocked;
  write(() => db.prepare("INSERT INTO import_runs VALUES (?, ?, ?, ?, ?, NULL, 'running', '{}', '[]')")
    .run(id, inbox ? 'export:' + inbox.accountId : 'canonical', file, '', started));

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

  const nativeSegment = db.prepare('SELECT * FROM conversation_segments WHERE provider_account_id = ? AND native_id = ?');
  const hasSegments = db.prepare('SELECT 1 FROM conversation_segments LIMIT 1');
  let lookaheadBuffer;

  function findNativeSegment(key, nextOffset) {
    if (!hasSegments.get()) return null;
    lookaheadBuffer ??= Buffer.allocUnsafe(buffer.length);
    let position = nextOffset;
    // A block can contain large messages before a later segment. Read ahead without retaining them.
    const read = () => {
      const size = fs.readSync(fd, lookaheadBuffer, 0, lookaheadBuffer.length, position);
      position += size;
      return lookaheadBuffer.subarray(0, size);
    };
    try {
      for (const { record } of readRecords(read, nextOffset, true)) {
        if (!record || !Object.hasOwn(counts, record.type) || ['account', 'project', 'conversation'].includes(record.type)) break;
        if (record.type !== 'segment' || record.conversation_id !== key) continue;
        const ownerId = ref(record, 'provider_account_id', 'account');
        const prior = nativeSegment.get(ownerId, identity(record, 'native_id'));
        if (prior) return prior;
      }
    } catch (error) {
      // The main reader reports malformed records at their original line.
      if (error.syscall === 'read' || error.code?.startsWith('ERR_SQLITE')) throw error;
    }
    return null;
  }

  function check(projectId) {
    if (accountId !== null) requireGrant(db, accountId, projectId);
  }

  let activeConversation;
  function checkConversation(row) {
    if (!row || row.id !== activeConversation) throw new Error('Record must follow its conversation record.');
    check(row.project_id);
  }

  function insert(record, payload, localId, existing, pendingProblems, line) {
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
        const projectId = addProject(db, name, redact(field(record, 'instructions', '')), created,
          timestamp(field(record, 'updated_at', created)), localId);
        if (accountId !== null) grant(db, accountId, projectId);
        return projectId;
      }
      case 'conversation': {
        const projectId = inbox
          ? (existing ? conversation.get(localId).project_id : null)
          : ref(record, 'project_id', 'project', true);
        check(projectId);
        if (existing) {
          if (conversation.get(localId).project_id !== projectId) throw new Error('Conversation ID belongs to a different project.');
          return localId;
        }
        db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)').run(localId, projectId,
          redact(field(record, 'title', '')), created, timestamp(field(record, 'updated_at', created)));
        if (preserveIds && record.match != null) {
          const { mode, raw_json } = record.match;
          if (typeof raw_json !== 'string' || JSON.parse(raw_json)?.id !== localId) throw new Error('Invalid match metadata.');
          // A match keeps its own ID inside its record. Everything else in the record is redacted.
          db.prepare('INSERT INTO matches (id, mode, raw_json) VALUES (?, ?, ?)')
            .run(localId, mode, redact(raw_json, { id: localId }));
        }
        return localId;
      }
      case 'segment': {
        const conversationId = ref(record, 'conversation_id', 'conversation');
        checkConversation(conversation.get(conversationId));
        const ownerId = inbox?.accountId ?? ref(record, 'provider_account_id', 'account');
        const nativeId = identity(record, 'native_id');
        const prior = nativeSegment.get(ownerId, nativeId);
        if (prior && prior.conversation_id !== conversationId) throw new Error('Native conversation is already linked elsewhere.');
        const leaf = optional(record, 'current_leaf_native_id');
        if (prior) {
          if (record.current_leaf_native_id !== undefined) db.prepare(
            'UPDATE conversation_segments SET current_leaf_native_id = ? WHERE id = ? AND current_leaf_native_id IS NOT ?'
          ).run(leaf, prior.id, leaf);
          return prior.id;
        }
        if (existing) throw new Error('Segment ID has different provenance.');
        db.prepare('INSERT INTO conversation_segments VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(localId, conversationId, ownerId, nativeId, clean(optional(record, 'native_title')),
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
            'UPDATE messages SET parent_native_id = ? WHERE id = ? AND parent_native_id IS NOT ?'
          ).run(parentNativeId, prior.id, parentNativeId);
          return prior.id;
        }
        if (existing) throw new Error('Message ID has different provenance.');
        const raw = optional(record, 'raw_json');
        if (raw !== null) JSON.parse(raw);
        if (record.raw !== undefined) throw new Error('Use raw_json with the original JSON encoded as a string.');
        db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(localId, segmentId,
          nativeId, record.position, identity(record, 'role'), redact(field(record, 'content')),
          optional(record, 'model'), created, clean(raw), parentNativeId);
        db.prepare('UPDATE conversations SET updated_at = max(updated_at, ?) WHERE id = ?').run(created, parent.id);
        return localId;
      }
      case 'attachment': {
        const messageId = ref(record, 'message_id', 'message');
        checkConversation(conversationForMessage.get(messageId));
        const prior = existing && db.prepare('SELECT status, kind FROM attachments WHERE id = ? AND message_id = ?').get(localId, messageId);
        if (existing && !prior) {
          throw new Error('Attachment ID belongs to a different message.');
        }
        let status = field(record, 'status', 'missing');
        if (!['present', 'missing', 'inaccessible'].includes(status)) throw new Error('Invalid attachment status.');
        optional(record, 'content_base64');
        if (payload?.error) throw new Error('Invalid attachment base64.');
        const kind = field(record, 'kind', 'file');
        const note = optional(record, 'note');
        let artifact;
        if (kind === 'spar-file') {
          artifact = JSON.parse(note ?? '{}');
          if (!artifact || !/^[a-f0-9]{64}$/.test(artifact.sha256) || !Number.isSafeInteger(artifact.size) ||
              artifact.size < 0 || typeof artifact.name !== 'string' || typeof artifact.path !== 'string' ||
              (payload && (payload.size !== artifact.size || payload.sha256 !== artifact.sha256))) {
            throw new Error('Invalid spar file metadata or checksum.');
          }
        }
        if (status === 'present' && !payload && !artifact) status = 'missing';
        if (payload) status = 'present';
        const retry = prior && prior.status !== 'present' && prior.kind !== 'spar-file' && !artifact;
        if (retry && prior.status === 'missing' && status === 'inaccessible') {
          db.prepare("UPDATE attachments SET status = 'inaccessible' WHERE id = ?").run(localId);
        }
        if (!existing || (retry && payload)) {
          const text = payload?.fd !== undefined && payload.isText();
          // Text larger than one redaction window is redacted and stored window by window.
          const streamedText = text && payload.size > redactWindowChars;
          const chunked = payload?.fd !== undefined && (!text || streamedText);
          const content = payload && !chunked ? payload.buffer() : null;
          // A spar file copy must match its checksum. Text whose bytes change is omitted.
          const redacted = content === null ? null : redactBytes(redact, content);
          const inline = artifact ? null : redacted;
          if (existing) {
            db.prepare(`UPDATE attachments SET status = 'present',
              content = CASE WHEN ? THEN zeroblob(0) ELSE ? END WHERE id = ?`)
              .run(Number(inline?.length === 0), inline, localId);
            pendingFills++;
          } else db.prepare(`INSERT INTO attachments VALUES (?, ?, ?, ?, ?, ?,
            CASE WHEN ? THEN zeroblob(0) ELSE ? END)`).run(localId, messageId,
            identity(record, 'name'), kind, status, clean(note), Number(inline?.length === 0), inline);
          if (chunked) {
            const result = { changed: false };
            saveChunks(db, localId, streamedText ? payload.redactedChunks(redact, result) : payload.chunks());
            // A spar file copy whose text holds a credential is not stored, as for smaller copies.
            if (artifact && result.changed) db.prepare('DELETE FROM attachment_chunks WHERE attachment_id = ?').run(localId);
          } else if (artifact && content !== null && redacted === content) {
            require('./artifacts').saveBlob(db, messageId, artifact.sha256, content);
          }
        }
        const stored = db.prepare('SELECT status FROM attachments WHERE id = ?').get(localId);
        if (stored.status !== 'present') pendingProblems.add({ line, code: 'attachment_' + stored.status, id: localId });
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
            redact(field(record, 'content')), clean(optional(record, 'source')), sourceId, supersedesId, created,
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
          // File paths and source references identify things and stay as they are.
          return JSON.stringify(key === 'source_refs' || key === 'files' ? value : value.map(item => redact(item)));
        });
        if (!existing) db.prepare('INSERT INTO checkpoints VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(localId, conversationId, projectId, redact(identity(record, 'objective')), ...values, creator, created);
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

  let inConversation = false;
  let line = 1;
  let status = 'completed';
  let acceptedInboxConversations = 0;
  let rejectedInboxConversations = 0;
  const tables = { account: 'provider_accounts', project: 'projects', conversation: 'conversations',
    segment: 'conversation_segments', message: 'messages', attachment: 'attachments', memory: 'memory_entries', checkpoint: 'checkpoints' };
  const standing = require('./standing');
  let websyncAfter;
  let pendingGrants;
  let pendingFills;
  let filled = 0;
  let added;
  let pendingProblems;
  let insertError;
  let expectedSegment;

  // The inbox caller holds the drop transaction until it rechecks ownership.
  // Savepoints still let it reject a single malformed conversation.
  function rollback() {
    if (!inbox) db.exec('ROLLBACK');
    else {
      db.exec('ROLLBACK TO inbox_conversation');
      db.exec('RELEASE inbox_conversation');
    }
  }

  function commit() {
    if (!added) return;
    if (insertError) {
      const err = insertError.error;
      if (inbox && !(err.code?.startsWith('ERR_SQLITE') && (err.errcode & 255) !== 19)) {
        rollback();
        const message = err instanceof SyntaxError ? 'Invalid JSON.' :
          err.code?.startsWith('ERR_SQLITE') ? 'Record violates a database constraint.' : err.message;
        addProblem({ line: insertError.line, code: 'skipped_conversation', message });
        rejectedInboxConversations++;
        added = null;
        insertError = null;
        return;
      }
      line = insertError.line;
      throw err;
    }
    if (expectedSegment) throw new Error('Conversation identity changed while reading the import.');
    if (!inbox) standing.settle(db, { websyncAfter });
    write(() => db.exec(inbox ? 'RELEASE inbox_conversation' : 'COMMIT'));
    if (inbox && inConversation) acceptedInboxConversations++;
    for (const type of Object.keys(added)) counts[type] += added[type];
    counts.grant += pendingGrants;
    filled += pendingFills;
    for (const problem of pendingProblems.kept) addProblem(problem);
    omittedProblems += pendingProblems.omitted;
    added = null;
  }

  function consume(record, payload, nextOffset) {
    if (record === undefined) {
      commit();
      inConversation = false;
      return;
    }
    if (!record || typeof record.type !== 'string' || !Object.hasOwn(counts, record.type)) throw new Error('Unknown canonical record type.');
    if (['account', 'project', 'conversation'].includes(record.type)) {
      commit();
      inConversation = record.type === 'conversation';
    }
    if (!added) {
      // Between conversations another spar can take the write lock. The import waits for it.
      write(() => db.exec(inbox ? 'SAVEPOINT inbox_conversation' : 'BEGIN IMMEDIATE'));
      websyncAfter = !inbox && standing.fromWebsync(file, fd) ? standing.watermark(db) : null;
      activeConversation = undefined;
      expectedSegment = undefined;
      pendingGrants = 0;
      pendingFills = 0;
      added = {};
      // Details are capped within a conversation too, so one huge conversation cannot grow memory.
      pendingProblems = {
        kept: [], omitted: 0,
        add(problem) {
          if (problems.length + this.kept.length < maxProblems) this.kept.push(problem);
          else this.omitted++;
        },
      };
    }
    if (!insertError) {
      try {
        const key = identity(record, 'id');
        let existing = lookup.get(record.type, key);
        const priorExport = inbox && record.type === 'conversation' && db.prepare(
          'SELECT conversation_id AS local_id FROM conversation_segments WHERE provider_account_id = ? AND native_id = ?'
        ).get(inbox.accountId, identity(record, 'native_id'));
        if (priorExport && !existing) {
          remember.run(record.type, key, priorExport.local_id);
          existing = priorExport;
        }
        const syncedTypes = { conversation: 'conversations', memory: 'memory_entries', checkpoint: 'checkpoints' };
        if (Object.hasOwn(syncedTypes, record.type)) {
          const sync = require('./sync-data');
          const table = syncedTypes[record.type];
          const source = [record.type, key];
          if (sync.deletedAtSource(db, table, source)) throw new Error('This record was deleted from synced history.');
          const synced = !existing && sync.versionFor(db, table, source);
          if (synced) {
            remember.run(record.type, key, synced.id);
            existing = { local_id: synced.id };
          }
        }
        if (!inbox && !existing && record.type === 'conversation') {
          const prior = findNativeSegment(key, nextOffset);
          if (prior) {
            if (preserveIds && key !== prior.conversation_id && conversation.get(key)) {
              throw new Error('Source ID already maps to a different record.');
            }
            existing = { local_id: prior.conversation_id };
            remember.run(record.type, key, existing.local_id);
            expectedSegment = prior.id;
          }
        }
        const candidate = existing?.local_id ?? (preserveIds ? key : randomUUID());
        const alreadyStored = preserveIds && record.type !== 'grant' &&
          db.prepare(`SELECT 1 FROM ${tables[record.type]} WHERE id = ?`).get(candidate);
        const localId = insert(record, payload, candidate, existing, pendingProblems, line);
        if (existing && localId !== candidate) throw new Error('Source ID already maps to a different record.');
        if (record.type === 'segment' && localId === expectedSegment) expectedSegment = undefined;
        if (record.type === 'message' && record.local_only === true) require('./sync-data').markLocalMessage(db, localId);
        if (record.type === 'conversation') activeConversation = localId;
        if (!existing && record.type !== 'grant') {
          remember.run(record.type, key, localId);
          if (localId === candidate && !alreadyStored) added[record.type] = (added[record.type] || 0) + 1;
        }
      } catch (error) {
        // Parsing the entire conversation used to precede reporting an insertion error.
        insertError = { line, error };
      }
    }
    if (!inConversation) commit();
  }

  let checksumComplete = true;
  let offset = 0;
  function readChunk() {
    const size = fs.readSync(fd, buffer, 0, buffer.length, inbox ? offset : null);
    offset += size;
    const chunk = buffer.subarray(0, size);
    hash.update(chunk);
    return chunk;
  }

  try {
    for (const { record, payload, nextOffset } of readRecords(readChunk)) {
      consume(record, payload, nextOffset);
      line++;
    }
    commit();
  } catch (err) {
    status = 'failed';
    try {
      if (added) rollback();
    } catch { /* checked below */ }
    // Standalone imports keep their failure receipt outside the conversation transaction.
    if (!inbox && db.isTransaction) db.exec('ROLLBACK');
    if (inbox && (err.syscall === 'read' || (err.code?.startsWith('ERR_SQLITE') && (err.errcode & 255) !== 19))) {
      db.prepare("UPDATE import_runs SET finished_at = ?, status = 'failed' WHERE id = ?").run(now(), id);
      throw err;
    }
    // Parser and SQLite errors can quote input values. Keep the report free of those values.
    // A locked hub (SQLITE_BUSY) quotes no input and is not a fault of the record.
    const message = err instanceof SyntaxError ? 'Invalid JSON.' :
      err.code?.startsWith('ERR_SQLITE') && (err.errcode & 255) !== 5 ? 'Record violates a database constraint.' : err.message;
    if (problems.length >= maxProblems) {
      problems.pop();
      omittedProblems++;
    }
    problems.push({ line, code: 'invalid_record', message });
    // A failed import still records the checksum of the entire source when it can be read.
    try {
      if (err.syscall !== 'read') while (readChunk().length) { /* drain */ }
      else checksumComplete = false;
    } catch {
      checksumComplete = false;
    }
  }
  if (rejectedInboxConversations && !acceptedInboxConversations) status = 'failed';
  if (omittedProblems) problems.push({ code: 'more_problems', count: omittedProblems });
  counts.attachments_filled = filled;
  const checksum = checksumComplete ? hash.digest('hex') : 'incomplete';
  try {
    write(() => db.prepare('UPDATE import_runs SET finished_at = ?, status = ?, counts = ?, problems = ?, source_sha256 = ? WHERE id = ?')
      .run(now(), status, JSON.stringify(counts), JSON.stringify(problems), checksum, id));
  } catch (err) {
    // The conversations are saved or refused by now. The report still reaches the owner without its receipt.
    if (inbox || (err.errcode & 255) !== 5) throw err;
    problems.push({ code: 'receipt_not_saved', message: err.message });
  }
  return { id, status, counts, problems };
}

module.exports = { importCanonical, importInboxCanonical };
