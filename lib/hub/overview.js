'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { openHubReadOnly, transaction } = require('./store');
const { maskValues } = require('./matches');
const { historyScope, sharedHistory, sharedMessage } = require('./search');
const { getProject, latestCheckpoint } = require('./continuity');
const q = require('./quarantine');
const { validPlayer } = require('../players');
const { readPrivateJson } = require('../websync-status');

const bytes = value => Buffer.byteLength(JSON.stringify(value));
const scan = (stmt, ...args) => stmt.iterate ? stmt.iterate(...args) : stmt.all(...args);
const safeId = id => /^[\w-]{1,80}$/.test(id) ? id : 'source.' + createHash('sha256').update(id).digest('hex').slice(0, 24);
const coverage = 'Other sources may exist that this app may not see.';
const incomplete = 'Coverage incomplete; freshness unknown. ' + coverage;
const count = (n, noun) => (n ?? 'unknown') + ' ' + noun + (n === 1 ? '' : 's');
const actions = {
  ok: 'No action needed.', late: 'Check the sync schedule.', paused: 'Resume web sync.',
  failed: 'Retry the last check.', waiting: 'Wait until the shared folder has brought the file.', off: 'Turn sync on.', unknown: 'Run a first check.'
};
const stamp = value => {
  if (!['number', 'string'].includes(typeof value)) return null;
  const date = new Date(typeof value === 'number' && value < 1e12 ? value * 1000 : value);
  return Number.isFinite(+date) ? date.toISOString() : null;
};
const unreadable = 'The state of the chat sync could not be read.';
function webAccounts() {
  const file = path.join(os.homedir(), '.spar', 'websync-state.json');
  const data = readPrivateJson(file);
  if (Array.isArray(data?.accounts)) return data.accounts.filter(a => typeof a?.label === 'string');
  try { fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return []; }
  return null;
}

// An import belongs to a file or export account. Capture runs name a root, not a chat.
function checks(db, sources, expired, owner) {
  const files = new Map();
  const roots = new Map();
  function index(map, key, source, file = key) {
    if (!map.has(key)) map.set(key, new Map());
    map.get(key).set(source, file);
  }
  for (const source of sources.values()) {
    for (const file of source.paths.keys()) if (file) index(files, file, source);
  }
  for (const row of scan(db.prepare('SELECT account_id, path FROM capture_state'))) {
    if (expired()) return false;
    const source = sources.get(row.account_id);
    if (!source || (!owner && !source.paths.has(row.path))) continue;
    source.capturePath ??= row.path;
    if (source.provider === 'gemini') index(roots, 'agy acp', source, row.path);
    else {
      let dir = path.dirname(row.path);
      while (dir !== path.dirname(dir)) {
        index(roots, dir, source, row.path);
        dir = path.dirname(dir);
      }
    }
  }
  const runs = db.prepare(`SELECT id, format, source_path, status, finished_at FROM import_runs
    WHERE status IN ('completed','failed','partial') ORDER BY started_at DESC, rowid DESC`);
  for (const run of scan(runs)) {
    if (expired()) return false;
    const record = (source, file = run.source_path) => {
      if (!source || source.last) return;
      if (!source.outcome) {
        source.outcome = run.status;
        source.outcomeRun = run.id;
        source.outcomePath = file;
      }
      if (run.status === 'completed') {
        source.last = stamp(run.finished_at);
        if (source.last) {
          source.lastPath = file;
          source.lastRun = run.id;
        }
      }
    };
    if (run.format.startsWith('export:')) {
      const source = sources.get(run.format.slice(7));
      if (owner || source?.paths.has(run.source_path)) record(source);
    } else {
      for (const [source, file] of files.get(run.source_path) ?? []) record(source, file);
      for (const [source, file] of roots.get(run.source_path) ?? []) if (run.format === source.provider) record(source, file);
    }
  }
  return true;
}

const webProvider = provider => provider.replace(/^(chatgpt|gemini|claude)-web$/, '$1');
const webKey = ({ provider, label }) => JSON.stringify([webProvider(provider), label]);
function sourceName({ provider, label }) {
  const safe = value => value && !/[@/\\\x00-\x1f\x7f-\x9f]/.test(value);
  const name = safe(provider) ? webProvider(provider).slice(0, 64) : 'account';
  return safe(label) ? name + ': ' + label.slice(0, 128) : name;
}

function savedGroup({ label, paths }, readCheck) {
  if (label.startsWith('spar_client_')) return 'chats saved by connected apps';
  if (!label.startsWith('capture-') && !label.startsWith('local:') && !validPlayer(label)) {
    if (!paths.has('spar-match')) return;
    readCheck?.witness(paths.get('spar-match'), 'source.path');
  }
  return 'spar matches and players';
}

function status(source, entry) {
  let last, state, code, interval;
  if (entry) {
    const error = entry.last_error_code ?? (entry.paused ? entry.paused_code : null);
    code = /^(?:HTTP_)?[45]\d\d$|^(?:RATE_LIMITED|CHALLENGE|SIGNIN_CHALLENGE)$/.test(error) ? String(error) : null;
    if (entry.paused) state = 'paused';
    else if (entry.enabled === false) state = 'off';
    else if (error || entry.last_error) state = 'failed';
    last = stamp((!state && entry.last_run_at) || entry.last_success_at || entry.last_successful_check);
    const seconds = entry.interval_seconds ?? entry.interval_minutes * 60;
    interval = seconds > 0 ? seconds * 1000 : 3600000;
  } else {
    if (source.capturePath != null) interval = 300000;
    last = source.last;
    if (source.outcome && source.outcome !== 'completed') {
      state = 'failed';
      code = 'import_' + source.outcome;
    }
  }
  state ??= !last ? 'unknown' : interval && Date.now() - Date.parse(last) > interval * 3 ? 'late' : 'ok';
  return { state, last_successful_check: last ?? null, last_error_code: code ?? null };
}

const releaseAction = 'The owner can release this history in a terminal: spar history release, spar history standing on.';

function gapCounts(db, filter, readable) {
  return db.prepare(`SELECT s.provider_account_id AS id, count(*) AS gaps FROM attachments f
    CROSS JOIN messages m ON m.id = f.message_id CROSS JOIN conversation_segments s ON s.id = m.segment_id
    CROSS JOIN conversations c ON c.id = s.conversation_id
    WHERE f.status IN ('missing','inaccessible') AND ${filter} AND ${readable}
    GROUP BY s.provider_account_id ORDER BY s.provider_account_id`);
}

// BEGIN is deferred. The first table read pins the SQLite snapshot.
function snapshot(db) {
  return db.prepare("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now') AS at FROM sqlite_schema LIMIT 1").get().at;
}

function webIndex(web = webAccounts()) {
  return web && new Map(web.filter(a => typeof a.provider === 'string').map(a => [webKey(a), a]));
}

function webStatus(accounts, source) {
  const entry = accounts?.get(webKey(source));
  return entry && status({}, entry);
}

function health(db, access, cursor = 0, project = null, web, summarize = false,
  deadline = performance.now() + access.limits.healthMs) {
  const as_of = access.as_of ?? snapshot(db);
  const { owner, remote, reader, readCheck } = access;
  const scope = readCheck ? historyScope(db, access.account, 'c.project_id') : access.scope;
  const expired = () => performance.now() >= deadline;
  const partial = [];
  const holdFields = owner ? ['held', 'held_since'] : ['held_back'];
  const sources = new Map();
  if (web === undefined && !expired()) web = webAccounts();
  const accounts = webIndex(web ?? null);
  if (readCheck) {
    readCheck.extra.sources = [];
    readCheck.extra.imports = [];
    // capture uses this map in the child only. Only account IDs cross the process boundary.
    readCheck.extra.web = accounts;
  }
  const filter = owner ? '1' : scope.sql + (project === null ? '' : ' AND c.project_id = ?');
  const params = owner ? [] : [...scope.params, ...(project === null ? [] : [project])];
  const readable = owner ? '1' : q.readerMessage(remote);
  const from = 'CROSS JOIN conversations c ON c.id = s.conversation_id';
  const args = owner ? [] : [...params, reader];

  // Keep one readable message as evidence for the remote delivery check.
  const witness = owner ? '1' : `(SELECT m.id FROM conversation_segments s
    ${from} CROSS JOIN messages m ON m.segment_id = s.id
    WHERE s.provider_account_id = a.id AND ${filter} AND ${readable} LIMIT 1)`;
  if (!expired()) {
    const rows = db.prepare(`SELECT a.id, a.provider, a.label, ${witness} AS message FROM provider_accounts a`);
    const paths = db.prepare(owner ? 'SELECT DISTINCT imported_from FROM conversation_segments WHERE provider_account_id = ?'
      : `SELECT s.imported_from, min((SELECT m.id FROM messages m WHERE m.segment_id = s.id AND ${readable} LIMIT 1)) AS proof
        FROM conversation_segments s ${from} WHERE s.provider_account_id = ? AND ${filter}
        GROUP BY s.imported_from HAVING proof IS NOT NULL`);
    for (const { id, provider, label, message } of scan(rows, ...args)) {
      if (expired()) break;
      if (message == null) continue;
      const files = new Map();
      for (const row of scan(paths, ...(owner ? [id] : [reader, id, ...params]))) {
        if (expired()) break;
        files.set(row.imported_from, row.proof);
      }
      if (!files.size) continue;
      readCheck?.extra.sources.push(id);
      const entry = accounts?.get(webKey({ provider, label }));
      sources.set(id, { id, message, provider, label, entry, latest: null, paths: files, gaps: 0, held: 0, attempts: 0 });
    }
  }
  if (expired()) {
    return { as_of, sources: null, overall: 'unknown', issues: null, gaps: null,
      coverage: incomplete, next_cursor: null, truncated: false, rows: [],
      partial: ['sources', 'issues', 'gaps', 'last_message_at', 'last_successful_check', ...holdFields] };
  }
  const imports = new Map();
  for (const source of sources.values()) {
    // Imports and sync preserve existing paths. A direct edit revokes trust and
    // changes the revision. Prove deciding paths so withdrawals force a retry.
    // Newly readable matches add information that can wait for the next snapshot.
    if (!web && /^(chatgpt|gemini|claude)-web$/.test(source.provider)) source.entry = {};
    if (!web && /^(chatgpt|gemini|claude)$/.test(source.provider)) {
      for (const [file, proof] of source.paths) {
        if (file !== source.provider + '-web' && !/(^|[/\\])websync\.jsonl$/.test(file)) continue;
        source.entry = {};
        readCheck?.witness(proof, 'source.path');
        break;
      }
    }
    if (source.entry) continue;
    source.group = savedGroup(source, readCheck);
    if (!source.group) imports.set(source.id, source);
  }
  const complete = !imports.size || (!expired() && checks(db, imports, expired, owner) && !expired());
  if (!complete) partial.push('last_successful_check');

  // Only the owner needs exact counts for the last two weeks.
  if (owner && sources.size && !expired()) {
    const held = db.prepare(`SELECT s.provider_account_id AS id, count(*) AS n,
      min(m.created_at) AS first, max(m.created_at) AS latest
      FROM conversation_segments s CROSS JOIN messages m ON m.segment_id = s.id AND m.created_at >= ?
      ${from} WHERE NOT ${q.released}
      GROUP BY s.provider_account_id`);
    for (const row of scan(held, new Date(Date.now() - 14 * 86400000).toISOString(), ...params)) {
      if (expired()) break;
      const source = sources.get(row.id);
      if (!source) continue;
      source.held = row.n;
      source.since = stamp(row.first);
      source.recent = Date.parse(stamp(row.latest)) > Date.now() - 86400000;
    }
  }
  const heldKnown = !owner || !expired();
  if (!heldKnown) partial.push('held', 'held_since');

  let gaps = null;
  function countGaps() {
    if (!expired()) {
      const missing = gapCounts(db, filter, readable);
      gaps = 0;
      for (const row of scan(missing, ...args)) {
        if (expired()) break;
        gaps += row.gaps;
        const source = sources.get(row.id);
        if (source) source.gaps = row.gaps;
      }
    }
    if (expired()) {
      gaps = null;
      partial.push('gaps');
    }
  }
  if (owner) countGaps();

  // A segment can contain both readable and newer restricted messages.
  // Keep walking until no remaining upper bound can improve either date.
  if (sources.size && !expired()) {
    // Inaccessible app saves must not consume the probe allowance either.
    const permitted = `(s.imported_from IS NOT 'spar-app' OR (${readable}))`;
    const boundFilter = owner ? '1' : remote ? `${permitted} AND ${sharedHistory}` : permitted;
    const segments = db.prepare(`SELECT s.id AS segment, s.provider_account_id AS id,
      (SELECT m.created_at FROM messages m WHERE m.segment_id = s.id AND ${boundFilter}
        ORDER BY m.created_at DESC LIMIT 1) AS bound
      FROM conversation_segments s ${from} WHERE ${filter} ORDER BY bound DESC, s.id`);
    const newest = condition => `SELECT m.id FROM conversation_segments s
      CROSS JOIN messages m ON m.segment_id = s.id WHERE s.id = ? AND ${condition}
      ORDER BY m.created_at DESC LIMIT 1`;
    // A private app save must itself be readable to participate in the comparison.
    const shared = remote ? sharedHistory : sharedMessage;
    const saved = `${shared} AND ${permitted}`;
    const dates = !owner && db.prepare(`SELECT r.id AS readableId, r.created_at AS readable,
      h.created_at AS saved FROM (SELECT 1)
      LEFT JOIN messages r ON r.id = (${newest(readable)})
      LEFT JOIN messages h ON h.id = (${newest(saved)})`);
    let remaining = sources.size;
    for (const { segment, id, bound } of scan(segments, ...(owner ? [] : [reader, ...params]))) {
      if (expired() || bound === null) break;
      const source = sources.get(id);
      if (!source || source.done) continue;
      if (owner) source.latest = bound;
      else {
        const needs = date => !date || date < bound;
        if (needs(source.latest) || needs(source.saved)) {
          if (source.attempts === 40) {
            if (needs(source.latest)) source.latest = null;
            if (needs(source.saved)) source.saved = null;
          } else {
            source.attempts++;
            const row = dates.get(segment, reader, segment, reader);
            if (row.readable && (!source.latest || row.readable > source.latest)) {
              source.latest = row.readable;
              source.readableId = row.readableId;
            }
            if (row.saved && (!source.saved || row.saved > source.saved)) source.saved = row.saved;
            if (needs(source.latest) || needs(source.saved)) continue;
          }
        }
      }
      source.done = true;
      if (!--remaining) break;
    }
  }
  const datesKnown = !expired();
  if (!datesKnown) partial.push('last_message_at', ...(owner ? [] : holdFields));
  const includePeers = owner && !summarize;
  const all = [];
  if (includePeers && !expired()) {
    const enabled = db.prepare('SELECT enabled FROM sync_config').get()?.enabled;
    for (const peer of db.prepare('SELECT device, last_apply, failures, gap, waiting FROM sync_peers').all()) {
      const last = stamp(peer.last_apply);
      // A file that the shared folder still has to bring is a wait, not a failure.
      const waiting = !peer.failures && peer.waiting;
      const failed = !waiting && (peer.failures || peer.gap != null);
      all.push({ id: safeId(peer.device), name: 'Peer ' + safeId(peer.device), ...(owner && { label: 'Peer ' + peer.device }), type: 'peer',
        state: !enabled ? 'off' : failed ? 'failed' : waiting ? 'waiting' : last ? 'ok' : 'unknown',
        last_successful_check: last, last_message_at: null, gaps: null,
        last_error_code: failed ? 'sync_failed' : null });
    }
  }
  if (includePeers && expired()) partial.push('sources');
  if (!owner && !summarize) countGaps();
  const groups = new Map();
  const undated = new Set();

  for (const source of sources.values()) {
    const { entry, group } = source;
    const last = datesKnown ? stamp(source.latest) : null;
    const saved = datesKnown ? stamp(source.saved) : null;
    const delayed = last && saved ? Date.parse(saved) - Date.parse(last) > 3600000 : null;
    if (last) readCheck?.witness(source.readableId, 'last_message_at');
    else readCheck?.witness(source.message, 'source');
    const attention = owner ? heldKnown && source.recent : delayed;
    if (group) {
      if (!groups.has(group)) {
        const row = { id: group.startsWith('spar') ? 'saved.players' : 'saved.apps', name: group,
          ...(owner && { label: group }), type: 'saved', state: 'ok', last_successful_check: null,
          last_error_code: null, last_message_at: null, gaps: 0,
          ...(owner ? { held: 0, held_since: null } : { held_back: false }) };
        groups.set(group, row);
        all.push(row);
      }
      const row = groups.get(group);
      row.gaps += source.gaps;
      if (owner) {
        row.held += source.held;
        if (source.since && (!row.held_since || source.since < row.held_since)) row.held_since = source.since;
      } else {
        if (!row.held_back && delayed !== false) row.held_back = delayed;
      }
      if (attention) row.state = 'attention';
      else if ((owner ? !datesKnown : delayed === null) && row.state === 'ok') row.state = 'unknown';
      if (!owner && !last) undated.add(row);
      if (!row.last_message_at || last > row.last_message_at) row.last_message_at = last;
      continue;
    }
    const check = status(complete ? source : {}, entry);
    if (readCheck && complete && !entry) {
      // The newest outcome can mask a failure, the last dated success can be older,
      // and an independent capture path can make that success late.
      for (const id of [source.outcomeRun, source.lastRun]) if (id != null) readCheck.extra.imports.push(id);
      const paths = new Set([source.outcomePath, source.lastPath]);
      if (check.state === 'late') paths.add(source.capturePath);
      for (const file of paths) if (file !== undefined) readCheck.witness(source.paths.get(file), 'source.path');
    }
    if ((owner ? !datesKnown : delayed === null) && check.state === 'ok') check.state = 'unknown';
    all.push({ id: safeId(source.id), name: sourceName(source), ...(owner && { label: source.label }),
      ...check, last_message_at: last, gaps: source.gaps,
      ...(owner ? { held: source.held, held_since: source.since ?? null } : { held_back: delayed }) });
  }
  for (const row of undated) row.last_message_at = null;
  all.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const issuesKnown = complete && (owner ? heldKnown && gaps !== null && !expired()
    : datesKnown && !partial.includes('sources'));
  if (!summarize && !issuesKnown) partial.push('issues');
  const issues = issuesKnown ? all.filter(row => row.state !== 'ok' || (owner ? row.gaps || row.held : row.held_back)).length : null;
  for (const row of all) {
    if (gaps === null) row.gaps = null;
    if (!heldKnown) row.held = row.held_since = null;
  }
  const warning = web ? '' : ' ' + unreadable;
  const report = { as_of, sources: partial.includes('sources') ? null : all.length,
    overall: issues ? 'attention' : !all.length || partial.length || !web ? 'unknown' : 'ok',
    issues, gaps, coverage: (owner ? 'All sources on this computer.' : coverage) + warning,
    next_cursor: null, truncated: false, partial, rows: [] };
  if (summarize) {
    if (expired() || !complete || !datesKnown) {
      report.coverage = incomplete;
      return report;
    }
    const dates = all.map(r => r.last_successful_check).filter(Boolean).sort();
    const parts = [count(all.filter(r => r.state === 'ok' && !r.held_back).length, 'source') + ' ok'];
    for (const state of ['late', 'paused', 'failed', 'attention']) {
      const names = all.filter(r => r.state === state).map(r => r.name);
      if (names.length) parts.push(state + ' ' + names.join(', '));
    }
    for (const state of ['unknown', 'off']) {
      const n = all.filter(r => r.state === state).length;
      if (n) parts.push(count(n, 'source') + ' ' + state);
    }
    parts.push('newest check ' + (dates.at(-1) ?? 'unknown'),
      'oldest check ' + (dates[0] ?? 'unknown'));
    report.coverage = parts.join(', ') + '. ' + coverage + warning;
    const delayed = all.filter(r => r.held_back).map(r => r.name);
    if (delayed.length) report.coverage += ' Some newer messages of ' + delayed.join(', ') + ' are not released to this app.';
    return report;
  }
  for (const row of all.slice(cursor)) {
    const action = row.type === 'saved' ? null : row.gaps && row.state === 'ok' ? 'Import missing files.' : actions[row.state];
    row.next_action = row.held || row.held_back
      ? (row.state !== 'ok' && action ? action + ' ' : '') + releaseAction : action;
    report.rows.push(row);
    if (!owner && (report.rows.length > 20 || bytes(report) > 8170)) {
      report.rows.pop();
      report.next_cursor = cursor + report.rows.length;
      report.truncated = true;
      break;
    }
  }
  return report;
}

// A later private append proves activity, but only the creating save can prove
// the title. A shared release works even when the chat has multiple pieces.
const savedTitle = `(${q.readerMessage(true)} AND (rev.message_id IS NULL OR
  (rev.capture_run = 'app' AND rev.revision GLOB 'app-title:*')) AND NOT ${q.incoming('messages', 'm.id')}
  AND NOT EXISTS (SELECT 1 FROM import_keys WHERE type = 'conversation' AND local_id = c.id)
  AND NOT EXISTS (SELECT 1 FROM conversation_segments sibling
    WHERE sibling.conversation_id = c.id AND sibling.id <> s.id)
  AND NOT EXISTS (SELECT 1 FROM messages other WHERE other.segment_id = s.id AND EXISTS (
    SELECT 1 FROM import_keys WHERE type = 'message' AND local_id = other.id)))`;
const releasedTitle = `(${q.released} AND ${sharedHistory})`;
const remoteTitle = `SELECT coalesce(
    (SELECT m.id FROM conversation_segments s CROSS JOIN messages m ON m.segment_id = s.id
      WHERE s.conversation_id = c.id AND ${releasedTitle} LIMIT 1),
    (SELECT m.id FROM conversation_segments s CROSS JOIN messages m ON m.segment_id = s.id
      ${q.sourceRevision} WHERE s.conversation_id = c.id
      AND ${savedTitle} LIMIT 1)) AS id,
  ${q.emptyLocalMatch} AS empty, c.title AS title FROM conversations c WHERE c.id = ?`;

function enterprise(db, access, { budget_tokens = 4000, project }) {
  const end = performance.now() + 18000;
  const as_of = snapshot(db);
  const { account, remote, limits, mask, conversationCandidates, conversationWalk } = access;
  const grant = column => historyScope(db, account, column);
  const projects = grant('p.id');
  const selected = project === undefined ? null : getProject(db, account, project, projects).id;
  if (selected !== null) access.readCheck?.extra.projects.push(selected);
  const budget = Math.min(budget_tokens, 8000) * 4;
  const result = { as_of, coverage: incomplete, partial: [], omitted: {}, memory: [], projects: [], recent: [] };
  const mark = name => { if (!result.partial.includes(name)) result.partial.push(name); };
  const cost = () => bytes(result);
  const duration = { coverage: limits.coverageMs ?? 10000, memory: limits.totalMs,
    projects: limits.projectsMs ?? 3000, recent: limits.recentMs ?? 3000 };
  function layer(name, share, work) {
    const deadline = Math.min(end, performance.now() + duration[name]);
    const check = () => {
      if (performance.now() < deadline) return;
      if (name === 'recent') {
        result.recent = [];
        delete result.omitted.chats;
      }
      throw new Error('Time limit');
    };
    const ceiling = budget * share - 48;
    const add = (item, total, proof) => {
      check();
      const list = result[name];
      if (list.length >= 100) { mark(name); return false; }
      // Budget against masked text, but recheck the original IDs of retained rows.
      const keep = more => {
        const ids = access.readCheck?.extra;
        if (ids) {
          if (proof?.id != null) access.readCheck.titles.set(item.conversation_id, proof.id);
          if (item.memory_id) ids.memories.push(item.memory_id);
          if (item.conversation_id) ids.chats.push(item.conversation_id);
          if (item.project_id) ids.projects.push(item.project_id);
          if (item.checkpoint) (ids.checkpoints ??= []).push(item.checkpoint.checkpoint_id);
        }
        return more;
      };
      const row = maskValues(mask, item);
      let cap = ceiling;
      if (name === 'memory') {
        // Reserve space for the next notes, including IDs and truncation flags.
        const used = cost();
        const target = Math.min(10, total, Math.floor(budget / (400 * 4)));
        const slots = Math.max(1, target - list.length);
        cap = used + Math.min(budget * share / 4, (ceiling - used) / slots);
      }
      list.push(row);
      if (cost() <= cap) return keep(true);
      mark(name);
      // Keep the reference even when a single long note would fill the layer.
      row.truncated = true;
      const note = row.checkpoint ?? row;
      const key = row.checkpoint ? 'objective' : name === 'memory' ? 'content' : 'title';
      if (row.checkpoint) {
        for (const field of ['next_actions', 'open_issues', 'decisions']) {
          while (note[field].length && cost() > cap) note[field].length = Math.floor(note[field].length / 2);
        }
      }
      if (note[key] && cost() > cap) {
        const text = note[key];
        note[key] = '...';
        const room = Math.max(0, cap - cost());
        note[key] = text.slice(0, room).replace(/[\uD800-\uDBFF]$/, '') + '...';
        while (note[key].length > 3 && cost() > cap) {
          note[key] = note[key].slice(0, Math.floor((note[key].length - 3) / 2)).replace(/[\uD800-\uDBFF]$/, '') + '...';
        }
      }
      if (cost() > cap) { list.pop(); return false; }
      return keep(name === 'memory');
    };
    try { check(); work(add, check, deadline); check(); } catch {
      if (name === 'coverage') result.coverage = incomplete;
      mark(name);
    }
  }
  layer('memory', 0.35, add => {
    const scope = grant('e.project_id');
    const rows = db.prepare(`SELECT count(*) OVER () AS total, e.id AS memory_id, e.project_id, e.kind, e.updated_at AS date, substr(e.content, 1, ?) AS content
      FROM memory_entries e WHERE ${scope.sql} AND e.status = 'verified'
      AND (e.scope <> 'agent' OR e.owner_account_id = ?)
      AND (? IS NULL OR e.project_id IS NULL OR e.project_id = ?)
      ORDER BY e.project_id IS NOT NULL, e.project_id, e.updated_at DESC, e.id`);
    let notes = 0;
    for (const { total, ...row } of scan(rows, Math.ceil(budget * 0.35 / 4) + 1, ...scope.params, account, selected, selected)) {
      notes = total;
      if (!add(row, total)) break;
    }
    result.omitted.notes = notes - result.memory.length;
  });
  const recentLimit = 20;
  // Keep exact totals for small histories without walking a large one to count it.
  const smallLimit = 2 * recentLimit;
  let candidates, walk;
  const byProject = new Map();
  function prepareChats(check) {
    if (candidates) return;
    walk = conversationWalk();
    candidates = conversationCandidates(selected);
    for (const row of candidates) {
      check();
      if (!byProject.has(row.project_id)) byProject.set(row.project_id, []);
      byProject.get(row.project_id).push(row);
    }
  }
  layer('projects', 0.8, (add, check) => {
    const rows = db.prepare(`SELECT count(*) OVER () AS total, p.id, p.name FROM projects p WHERE ${projects.sql}
      AND (? IS NULL OR p.id = ?) ORDER BY p.name`);
    prepareChats(check);
    let projectCount = 0;
    for (const { total, id, name } of scan(rows, ...projects.params, selected, selected)) {
      projectCount = total;
      check();
      const saved = latestCheckpoint(db, account, { project: { id }, excludeLocalOnly: remote });
      const checkpoint = saved && !saved.held ? {
        checkpoint_id: saved.id, label: 'working state, not proof', date: saved.created_at,
        author: saved.created_by_account_id, objective: saved.objective, decisions: saved.decisions,
        open_issues: saved.open_issues, next_actions: saved.next_actions
      } : null;
      const page = walk(byProject.get(id) ?? [], candidates.length <= smallLimit ? smallLimit : 1, check);
      const chats = page.walkedAll ? page.eligible : null;
      const last_activity = page.best[0]?.updated_at ?? null;
      const conversation_id = page.best[0]?.id ?? null;
      if (checkpoint && last_activity > checkpoint.date) checkpoint.notice = 'newer activity is not in this checkpoint';
      if (!add({ project_id: id, name, checkpoint, chats, last_activity, conversation_id })) break;
    }
    result.omitted.projects = projectCount - result.projects.length;
  });
  layer('recent', 1, (add, check) => {
    prepareChats(check);
    const page = walk(candidates, candidates.length <= smallLimit ? smallLimit : recentLimit, check);
    const title = db.prepare(remote ? remoteTitle : `SELECT ${q.displayTitle} AS title FROM conversations c WHERE c.id = ?`);
    for (const { id, updated_at } of page.best.slice(0, recentLimit)) {
      const proof = remote ? title.get(access.reader, id) : title.get(id);
      const shown = !remote || proof.id != null || proof.empty;
      if (!add({ conversation_id: id, date: updated_at, title: shown ? proof.title : 'Your saved chat (title held)' },
        undefined, proof)) break;
    }
    if (page.walkedAll) result.omitted.chats = page.eligible - result.recent.length;
  });
  layer('coverage', 0.1, (add, check, deadline) => {
    const report = health(db, { ...access, as_of }, 0, selected, webAccounts(), true, deadline);
    result.coverage = report.coverage;
    if (cost() > budget - 100) {
      result.coverage = incomplete;
      mark('coverage');
    }
    if (report.partial.length) mark('coverage');
  });
  if (cost() > budget) {
    mark('coverage');
    result.coverage = incomplete;
  }
  return result;
}

function brief() {
  if (process.env.SPAR_PLAYER) { console.error('Only the owner can inspect all sources.'); return 2; }
  const limits = { ...require('./mcp-tools').listLimits, healthMs: 30000 };
  const deadline = performance.now() + limits.healthMs;
  const web = webAccounts();
  let db, sync = 'unknown', remote = 'not connected';
  try {
    db = openHubReadOnly();
    const access = { owner: true, limits };
    const report = transaction(db, () => health(db, access, 0, null, web, false, deadline), true);
    sync = db.prepare('SELECT enabled FROM sync_config').get()?.enabled ? 'on' : 'off';
    console.log(`Health ${report.overall} at ${report.as_of}, ${count(report.issues, 'issue')}`);
    if (report.partial.length) console.log('Time limit reached. Unknown fields: ' + report.partial.join(', '));
    for (const r of report.rows) {
      const label = r.label.replace(/[\x00-\x1f\x7f-\x9f]/g, '');
      const short = date => date ? date.slice(0, 16).replace('T', ' ') + 'Z' : '?';
      console.log([label, r.state, r.type !== 'saved' && 'checked ' + short(r.last_successful_check), 'last message ' + short(r.last_message_at),
        'gaps ' + (r.gaps ?? '?'), r.type !== 'peer' && 'held ' + (r.held ?? '?') +
          (r.held_since ? ' since ' + short(r.held_since) : ''), r.last_error_code, r.next_action].filter(Boolean).join('  '));
    }
  } catch { console.log('Health unknown. Check the hub with spar doctor.'); }
  finally { db?.close(); }
  try {
    const state = require('../remote/state').storage().state();
    if (state.mode !== 'LOCAL') { process.kill(state.pid, 0); remote = state.mode; }
  } catch { remote = 'unknown'; }
  console.log(web ? 'Web sync pauses ' + web.filter(a => a.enabled !== false && a.paused).length : unreadable);
  console.log('Hub sync ' + sync);
  console.log('Remote connection ' + remote);
  return sync === 'unknown' ? 1 : 0;
}

module.exports = { health, enterprise, brief, webIndex, webStatus, releasedTitle, savedTitle };
