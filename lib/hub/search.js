'use strict';

const { timestamp } = require('./store');

const messageSource = `
  JOIN conversation_segments s ON s.id = m.segment_id
  JOIN provider_accounts a ON a.id = s.provider_account_id
  JOIN conversations c ON c.id = s.conversation_id
`;

const sharedMessage = 'NOT EXISTS (SELECT 1 FROM local_only_messages l WHERE l.message_id = m.id)';

// spar plan's planner turns are recorded with kind 'plan'. Recall leaves them out.
const notPlanTurn = `NOT EXISTS (SELECT 1 FROM matches pm WHERE pm.id = c.id
  AND CASE WHEN json_valid(pm.raw_json) THEN json_extract(pm.raw_json, '$.kind') END = 'plan')`;

const provenance = `
  a.provider, a.label AS account_label, a.id AS account_id, s.id AS segment_id,
  s.native_id AS native_conversation_id, s.native_title, s.imported_from,
  m.native_id AS native_message_id, m.created_at AS message_timestamp
`;

// Text copied from attached and match files is for the owner's own search. Remote connections read
// the same conversations without it.
const withoutArtifacts = `AND (s.imported_from IS NOT 'spar-match' OR coalesce(m.native_id, '') NOT LIKE 'artifact:%')`;

function filters(options, table) {
  const where = [];
  const params = [];
  for (const [column, key, op, convert] of [
    ['p.name', 'project', '='], ['a.provider', 'provider', '='],
    ['a.label', 'account', '='], ['a.id', 'accountId', '='],
    [table + '.created_at', 'since', '>=', timestamp], [table + '.created_at', 'until', '<=', timestamp]
  ]) {
    if (options[key] === undefined) continue;
    where.push(`${column} ${op} ?`);
    params.push(convert ? convert(options[key]) : options[key]);
  }
  const limit = options.limit ?? 10;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Limit must be a positive integer.');
  return { where: where.length ? ' AND ' + where.join(' AND ') : '', params, limit: Math.min(limit, 100), offset: options.offset ?? 0 };
}

function match(db, sql, query, params, count) {
  if (typeof query !== 'string' || !query.trim()) throw new Error('Enter a search query.');
  try {
    if (count) {
      const selection = sql.slice(0, sql.lastIndexOf('ORDER BY rank'));
      return db.prepare(`SELECT count(*) AS total FROM (${selection})`).get(query, ...params.slice(0, -2)).total;
    }
    return db.prepare(sql).all(query, ...params);
  } catch (err) {
    if (err.code?.startsWith('ERR_SQLITE')) throw new Error('Invalid FTS5 search query.');
    throw err;
  }
}

function searchMessages(db, askingAccountId, query, options = {}) {
  const { where, params, limit, offset } = filters(options, 'm');
  const attachments = options.includeAttachments === false ? null : db.prepare('SELECT id, name, kind, status, note FROM attachments WHERE message_id = ? ORDER BY rowid');
  const rows = match(db, `
    SELECT m.id AS message_id, m.created_at, m.model, c.id AS conversation_id, c.title AS conversation,
      p.name AS project, ${provenance}, snippet(messages_fts, 0, '', '', '', 24) AS excerpt
    FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid
    ${messageSource}
    LEFT JOIN projects p ON p.id = c.project_id
    WHERE messages_fts MATCH ? AND EXISTS (
      SELECT 1 FROM access_grants g WHERE g.provider_account_id = ? AND g.project_id IS c.project_id
    ) ${where} ${options.artifacts === false ? withoutArtifacts : ''} ${options.excludeLocalOnly ? 'AND ' + sharedMessage : ''}
    ${options.excludePlans ? 'AND ' + notPlanTurn : ''}
    ORDER BY rank, m.created_at DESC, m.id LIMIT ? OFFSET ?
  `, query, [askingAccountId, ...params, limit, offset], options.count);
  if (options.count) return rows;
  return rows.map(row => ({
    ...row,
    ...(row.imported_from === 'spar-match' ? { match_id: row.conversation_id } : {}),
    ...(attachments ? { attachments: attachments.all(row.message_id) } : {})
  }));
}

function searchMemory(db, askingAccountId, query, options = {}) {
  const { where, params, limit, offset } = filters(options, 'e');
  return match(db, `
    SELECT e.id AS memory_id, e.scope, e.kind, e.status, e.source, e.source_message_id, e.created_at,
      e.conversation_id, c.title AS conversation, p.name AS project, ${provenance},
      snippet(memory_entries_fts, 0, '', '', '', 24) AS excerpt
    FROM memory_entries_fts JOIN memory_entries e ON e.rowid = memory_entries_fts.rowid
    LEFT JOIN projects p ON p.id = e.project_id
    LEFT JOIN conversations c ON c.id = e.conversation_id
    LEFT JOIN messages m ON m.id = e.source_message_id
    LEFT JOIN conversation_segments s ON s.id = m.segment_id
    LEFT JOIN provider_accounts a ON a.id = coalesce(s.provider_account_id, e.owner_account_id)
    WHERE memory_entries_fts MATCH ? AND (? = 0 OR e.status = 'verified') AND (e.scope <> 'agent' OR e.owner_account_id = ?) AND EXISTS (
      SELECT 1 FROM access_grants g WHERE g.provider_account_id = ? AND g.project_id IS e.project_id
    ) ${where}
    ORDER BY rank, e.created_at DESC, e.id LIMIT ? OFFSET ?
  `, query, [Number(options.verifiedOnly ?? false), askingAccountId, askingAccountId, ...params, limit, offset], options.count);
}

module.exports = { searchMessages, searchMemory, messageSource, provenance, withoutArtifacts, sharedMessage, notPlanTurn };
