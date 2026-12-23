'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { addAccount, addProject, now, openHub, transaction, withPrivateUmask } = require('./store');
const { redactCredentials } = require('./redact');
const { IS_WIN, inWritable } = require('../run');
const { parseSelector, selectorProvider } = require('../api-keys');
const { version } = require('../../package.json');

const hash = value => createHash('sha256').update(value).digest('hex');

function destination(dir) {
  try { return fs.realpathSync(dir); }
  catch (error) {
    const parent = path.dirname(dir);
    if (error.code !== 'ENOENT' || parent === dir) return dir;
    return path.join(destination(parent), path.basename(dir));
  }
}

function matchPlayer(options, side, id = options[side]) {
  const bin = id.split('@')[0];
  const local = options.localAgents?.[id];
  const managed = selectorProvider(id);
  const api = managed ? id.split(':', 1)[0] : id.startsWith('openrouter:') ? 'openrouter' : null;
  return {
    side, id, provider: api || ( bin === 'gemini' ? 'google' : bin === 'claude' ? 'anthropic' : 'openai'),
    surface: api ? `${api}-api` : bin === 'gemini' ? 'antigravity-cli' : bin === 'claude' ? 'claude-code-cli' : 'codex-cli',
    profile: api ? null : id.split('@')[1] || null, cli_path: null, cli_version: null,
    config_dir: api || bin === 'gemini' || id.includes('@') ? null : bin === 'claude'
      ? process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')
      : process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
    requested_model: api ? ((managed && parseSelector(id)?.model) || id.slice(api.length + 1)) : options.models[side] || null,
    ...(local && { ...local.descriptor, requested_model: local.model }),
    reasoning_effort: options.efforts[side] || null,
    sign_in: api ? 'api_key' : 'unknown', // set once the CLI or the shell shows which
    api_keys_allowed: Boolean(api) || (bin !== 'gemini' && Boolean(options.keepKeys)),
  };
}

function startMatch(options, task, piped) {
  const sides = ['left', 'right', 'p3', 'p4'];
  const players = sides.flatMap((side, index) => {
    const id = options.players ? options.players[index] : options[side];
    return id == null ? [] : [matchPlayer(options, side, id)];
  });
  // Local-only needs every seated player to be local. One cloud player makes the match shareable.
  const localOnly = players.length > 0 && players.every(player => player.kind === 'local');
  return {
    id: randomUUID(), started_at: now(), spar_version: version,
    ...(options.localAgents && { local_only: localOnly }),
    ...(localOnly && { billing: 'local', cost_usd: 0 }),
    mode: options.code ? 'code' : 'chat', task,
    // spar plan's planner turn is recorded too, tagged so recall leaves it out.
    ...(options.kind === 'plan' ? { kind: 'plan' } : {}),
    files: options.files.map(file => path.basename(file)), piped_input: piped,
    web: localOnly ? false : options.web, turn_limit: options.turns || null,
    host: { os: os.type(), platform: process.platform, node_version: process.version, hostname_hash: hash(os.hostname()) },
    players,
    status: 'running', writer: { pid: process.pid, boot: bootTime() },
    turns: [],
  };
}

// Compare approximate boot times to avoid treating a recycled PID after reboot as live.
function bootTime() {
  try { return Date.now() - os.uptime() * 1000; }
  catch { return null; }
}

function writerAlive(record) {
  const pid = record.writer?.pid;
  if (record.status !== 'running' || record.host?.hostname_hash !== hash(os.hostname()) ||
      !Number.isSafeInteger(pid) || pid <= 0) return false;
  const boot = bootTime();
  if (boot !== null && record.writer.boot != null && Math.abs(record.writer.boot - boot) > 5000) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

function projectForRepo(db, repo) {
  if (!repo) return null;
  const matches = db.prepare(`
    SELECT DISTINCT project_id FROM (
      SELECT path AS folder, project_id FROM project_folders
      UNION ALL SELECT folder, project_id FROM capture_mappings
    ) WHERE folder = ?
  `).all(repo);
  return matches.length === 1 ? matches[0].project_id : null;
}

function unfiledProject(db) {
  const id = 'spar-matches';
  if (!db.prepare('SELECT id FROM projects WHERE id = ?').get(id)) {
    const byName = db.prepare('SELECT id FROM projects WHERE name = ?');
    const base = 'spar matches';
    let name = base;
    for (let suffix = 2; byName.get(name); suffix++) name = `${base} (${suffix})`;
    addProject(db, name, '', undefined, undefined, id);
  }
  return id;
}

function insertMatch(db, record, repo = record.git?.repo, queuedFile, inTransaction = false) {
  const write = () => {
    if (queuedFile && !fs.existsSync(queuedFile)) return;
    const saved = db.prepare(`
      SELECT json_extract(raw_json, '$.revision') AS revision, json_extract(raw_json, '$.status') AS status,
        json_extract(raw_json, '$.ended_at') AS ended_at,
        json_extract(raw_json, '$.connector_account') AS connector_account,
        raw_json -> '$.sync_origin' AS sync_origin
      FROM matches WHERE id = ?
    `).get(record.id);
    const q = require('./quarantine');
    // A new record is this process's own. A stored one keeps the proof it has and gains none.
    const own = !saved || q.ranHere(db, record.id);
    if (saved) {
      const canResume = saved.status === 'running' || (saved.status === 'interrupted' && saved.ended_at === null);
      const finalConnectorSave = saved.status === 'interrupted' && saved.connector_account &&
        saved.connector_account === record.connector_account && record.status === 'finished';
      if (!canResume && !finalConnectorSave) return;
      if (saved.revision >= record.revision) {
        if (!finalConnectorSave) return;
        record.revision = saved.revision + 1;
      }
    }
    const { turns, artifacts, ...header } = record;
    if (saved?.sync_origin != null) header.sync_origin = JSON.parse(saved.sync_origin);
    if (saved?.status === 'interrupted' && header.status === 'running') {
      header.status = 'interrupted';
      delete header.writer;
      header.outcome = { ...header.outcome, ended_reason: 'interrupted', stopped: true };
    }
    const unlaunched = turns.filter(turn => !turn.attempts.length);
    if (unlaunched.length) header.unlaunched_turns = unlaunched;
    const updated = record.ended_at || record.updated_at || record.started_at;
    if (!saved) {
      // A match that recalled from a project holds text from it, so it is filed there and nowhere else.
      const recalled = record.recall?.project?.id;
      if (recalled && !db.prepare('SELECT 1 FROM projects WHERE id = ?').get(recalled)) {
        throw new Error('The project this match recalled from is gone, so the match was not filed.');
      }
      if (recalled && record.connector_project != null && recalled !== record.connector_project) {
        throw new Error('The recalled project does not match the connector project, so the match was not filed.');
      }
      // Images from a local chat are filed under Chats, created here so a record that is never saved
      // creates nothing. Required here because runs.js requires this file.
      const chats = () => record.file_under_chats === true ? require('./runs').createChats(db) : null;
      const project = recalled ?? record.connector_project ?? chats() ?? projectForRepo(db, repo) ?? unfiledProject(db);
      db.prepare('INSERT INTO conversations (id, project_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run(record.id, project, record.task, record.started_at, updated);
      db.prepare('INSERT INTO matches (id, mode, raw_json) VALUES (?, ?, ?)')
        .run(record.id, record.mode, JSON.stringify(header));
      // The conversation is inserted before the match exists for the capture trigger.
      if (record.local_only) db.prepare("DELETE FROM sync_outbox WHERE entity = 'conversations' AND id = ?").run(record.id);
      for (const player of record.players) {
        const account = db.prepare('SELECT id FROM provider_accounts WHERE label = ?').get(player.id)?.id ||
          addAccount(db, player.provider, player.id, record.started_at);
        db.prepare(`INSERT INTO conversation_segments
          (id, conversation_id, provider_account_id, native_id, native_title, imported_from, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .run(randomUUID(), record.id, account, `spar-match:${record.id}:${player.side}`, record.task, 'spar-match', record.started_at);
      }
    } else {
      db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(updated, record.id);
      db.prepare('UPDATE matches SET raw_json = ? WHERE id = ?').run(JSON.stringify(header), record.id);
    }
    require('./artifacts').saveArtifacts(db, record, artifacts, own);
    const segments = new Map(db.prepare(`
      SELECT native_id, id FROM conversation_segments WHERE conversation_id = ? AND imported_from = 'spar-match'
    `).all(record.id).map(row => [row.native_id, row.id]));
    const existing = db.prepare('SELECT id, raw_json FROM messages WHERE segment_id = ? AND position = ? AND native_id IS NULL');
    const update = db.prepare('UPDATE messages SET raw_json = ? WHERE id = ?');
    const wasReleased = db.prepare("SELECT 1 FROM history_trust WHERE message_id = ? AND trust = 'released'");
    const message = db.prepare(`INSERT INTO messages
      (id, segment_id, position, role, content, model, created_at, raw_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    const insert = (...fields) => {
      const id = randomUUID();
      message.run(id, ...fields);
      require('./quarantine').markRun(db, id);
      if (record.local_only) require('./sync-data').markLocalMessage(db, id);
    };
    let position = 0;
    // Fast runs play round 1 at once, so a reply can arrive after a later turn's prompt is saved. Each
    // attempt there has fixed slots (a turn has at most two attempts), so a late reply never lands on
    // another turn's message. Relay and CLI matches keep their running positions.
    const fixedSlots = header.run_mode === 'fast';
    for (const turn of turns) {
      for (const [index, attempt] of turn.attempts.entries()) {
        if (fixedSlots) position = (turn.sequence - 1) * 4 + index * 2;
        const segment = segments.get(`spar-match:${record.id}:${turn.side}`);
        const model = attempt.provider?.model || null;
        const raw = index === 0 ? JSON.stringify(turn) : null;
        const prompt = existing.get(segment, position);
        if (!prompt) insert(segment, position, 'user', attempt.prompt, model, attempt.started_at, raw);
        else if (prompt.raw_json !== raw) {
          // The update revokes the release. Put back only a release the row already had: a paired
          // computer can plant a row at this slot while the match runs.
          const released = wasReleased.get(prompt.id);
          update.run(raw, prompt.id);
          if (released) require('./quarantine').markRun(db, prompt.id);
        }
        if (own && model) q.markModel(db, model);
        position++;
        if (attempt.reply != null) {
          if (!existing.get(segment, position)) {
            insert(segment, position, 'assistant', attempt.reply, model, attempt.ended_at, null);
          }
          position++;
        }
      }
    }
    // Last, so the proof covers the raw turns this save wrote.
    if (own) q.markMatch(db, record.id);
    return true;
  };
  // True once this revision, with its artifacts, is in the hub.
  return Boolean(inTransaction ? write() : transaction(db, write, false, 'match'));
}

function pendingDir() {
  const dir = path.join(os.homedir(), '.spar', 'history-pending');
  if (IS_WIN) require('../players').privateWindowsStorage(dir);
  else withPrivateUmask(() => fs.mkdirSync(dir, { recursive: true, mode: 0o700 }));
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
    throw new Error('Pending history needs a private directory.');
  }
  return dir;
}

function verifyPendingFile(file) {
  if (IS_WIN) require('./windows-file').checkWindowsFile(file, 'Pending history needs a private file.');
}

function replayPending(db, prefix, recovery) {
  let files;
  const dir = path.join(os.homedir(), '.spar', 'history-pending');
  try {
    fs.lstatSync(dir);
    pendingDir();
    files = fs.readdirSync(dir);
  } catch (error) {
    noteRecoveryFailure(recovery, error);
    return;
  }
  for (const name of files) {
    if (!name.startsWith(prefix) || !/^[a-f0-9-]+\.jsonl$/.test(name)) continue;
    const file = path.join(dir, name);
    try {
      verifyPendingFile(file);
      const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | fs.constants.O_NONBLOCK);
      let record;
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
          throw new Error('Pending history needs a private file.');
        }
        record = JSON.parse(fs.readFileSync(fd, 'utf8'));
      } finally { fs.closeSync(fd); }
      if (name !== `${prefix}${record.id}.jsonl`) throw new Error('Pending match ID mismatch.');
      if (writerAlive(record)) continue;
      insertMatch(db, redactCredentials(record), record.git?.repo, file);
      fs.unlinkSync(file);
    } catch (error) { noteRecoveryFailure(recovery, error); }
  }
}

function noteRecoveryFailure(recovery, error) {
  if (error.code === 'SPAR_PRIVATE_ACL') recovery.aclRefused = true;
  else if (error.code !== 'ENOENT') recovery.replayFailed = true;
}

function savePending(prefix, record) {
  const file = path.join(pendingDir(), `${prefix}${record.id}.jsonl`);
  try { verifyPendingFile(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const staging = file + '.' + randomUUID() + '.partial';
  const fd = fs.openSync(staging, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(record) + '\n');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(staging, file);
    if (process.platform !== 'win32') {
      const directory = fs.openSync(path.dirname(file), 'r');
      try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
    }
  } catch (error) {
    fs.rmSync(staging, { force: true });
    throw error;
  }
  return file;
}

// Recall's redaction of text that leaves the hub (see recall.js). Match records, imported history and
// captured sessions are redacted when stored, by ./redact. These helpers stay as recall uses them.
const credentialPatterns = [
  /\bspar_(?:access|refresh|code|csrf)_[a-f0-9]{48}\b/gi,
  /-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY)-----[\s\S]*?-----END \1-----/g,
  /\bBearer[ \t]+[a-z0-9._~+/-]{16,}(?:={1,2}(?![a-z0-9_~+/=-])|(?![a-z0-9._~+/=-]))/gi,
  /\b(?:gh[opsr]_[a-zA-Z0-9]{30,}|github_pat_[a-zA-Z0-9_]{30,})\b/g,
  /\bsk-[a-z0-9_-]{20,}(?![a-z0-9_-])/gi,
  /\bxox(?:[baprs]|[ec](?:-xox[baprs])?)-[a-zA-Z0-9-]{10,}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bAIza[a-zA-Z0-9_-]{35}(?![a-zA-Z0-9_-])/g,
  /\beyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]{8,}/g,
];
const credentialKey = /secret|password|passwd|token|api_?key|private_?key|access_?key|credential/i;
const headerKey = /^(authorization|cookie|set-cookie)$/i;
const headers = /^([ \t]*(?:Authorization|Cookie|Set-Cookie):[ \t]*)[^\r\n]+/gim;
const inlineAuthorization = /((["'])Authorization:[ \t]*)(?:\\[^\r\n]|(?!\2)[^\\\r\n])+\2/gi;
const quotedField = /((?:"([\w-]+)"|'([\w-]+)'|\b([\w-]+))\s*:\s*)(?:"((?:\\[^\r\n]|[^"\\\r\n])*)"|'((?:\\[^\r\n]|[^'\\\r\n])*)'|`((?:\\[^\r\n]|[^`\\\r\n])*)`)/g;
const assignment = /^([ \t]*(?:export[ \t]+)?([\w-]+)[ \t]*[=:][ \t]*)(?:(["'`])([^\r\n]*?)\3|([^\s"'`]+))(?=[ \t]*(?:#[^\r\n]*)?\r?$)/gim;

function looksLikeCredential(name, value) {
  const awsKey = /^(?:aws_)?secret_?access_?key$/i.test(name) && /^[a-z0-9/+]{40}$/i.test(value);
  const sessionToken = /session_?token/i.test(name) && /^[a-z0-9+][a-z0-9/+]{39,}={0,2}$/i.test(value);
  // Keep path and member expressions. AWS credentials and padded base64 can contain slashes.
  if (/^[a-z_$][\w$]*(?:\.[a-z_$][\w$]*)+$/i.test(value) ||
      (value.includes('/') && !awsKey && !sessionToken && !/^[a-z0-9+/]+={1,2}$/i.test(value))) return false;
  const opaque = /^[a-f0-9]{32,}$/i.test(value) ||
    (value.length >= 12 && /[a-z]/i.test(value) && /\d/.test(value)) ||
    (value.length >= 20 && /[a-z]/.test(value) && /[A-Z].*[A-Z].*[A-Z]/.test(value)) ||
    (value.length >= 8 && /[a-z]/i.test(value) && /\d/.test(value) && /[!%+@~^=-]/.test(value));
  return awsKey || (opaque && /^[a-z0-9_~.!%+@^/=-]+$/i.test(value));
}

function redactField(name, value) {
  const dockerCredential = /^(?:auth|identitytoken)$/.test(name) &&
    /^[a-z0-9+/_~.-]{12,}={0,2}$/i.test(value);
  return headerKey.test(name) || dockerCredential || (credentialKey.test(name) && looksLikeCredential(name, value));
}

function redactText(value, known) {
  let redacted = value.replace(headers, '$1[redacted]');
  redacted = redacted.replace(inlineAuthorization, '$1[redacted]$2');
  redacted = redacted.replace(quotedField, (match, prefix, doubleKey, singleKey, bareKey, double, single, template) => {
    const quote = double !== undefined ? '"' : single !== undefined ? "'" : '`';
    return redactField(doubleKey ?? singleKey ?? bareKey, double ?? single ?? template)
      ? prefix + quote + '[redacted]' + quote : match;
  });
  redacted = redacted.replace(assignment, (match, prefix, name, quote, quoted, bare) =>
    redactField(name, quoted ?? bare) ? prefix + (quote || '') + '[redacted]' + (quote || '') : match);
  // Consume each scheme candidate once, even when no credentials follow it.
  redacted = redacted.replace(/(\b[a-z][a-z0-9+.-]*)(?:(:\/\/)[^\s:/@?#<>"'`]+:[^\s/?#<>"'`]+@)?/gi,
    (match, scheme, separator) => separator ? scheme + separator + '[redacted]@' : match);
  for (const pattern of credentialPatterns) redacted = redacted.replace(pattern, '[redacted]');
  return known ? known(redacted) : redacted;
}

function redactJsonStrings(value, known) {
  // Work on decoded strings so a replacement cannot consume JSON delimiters or break an escape.
  return value.replace(/("(?:\\.|[^"\\])*")(?:(\s*:\s*)("(?:\\.|[^"\\])*")|(\s*:))?/g,
    (match, token, colon, field, keyOnly) => {
      if (keyOnly) return match;
      const original = JSON.parse(field ?? token);
      const redacted = field && redactField(JSON.parse(token), original) ? '[redacted]' : redactText(original, known);
      if (original === redacted) return match;
      return (field ? token + colon : '') + JSON.stringify(redacted);
    });
}

// Credential values this process can see in its environment.
function credentialValues() {
  return Object.entries(process.env)
    // Limits and flags such as MAX_OUTPUT_TOKENS=32000 match by name; replacing short or numeric
    // values would blank out timestamps and ordinary words across the whole record.
    .filter(([name, value]) => value && value.length >= 8 && !/^\d+$/.test(value) &&
      /(?:API_?KEY|PRIVATE_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTHORIZATION|CUSTOM_HEADERS)/i.test(name))
    .map(([, value]) => value).sort((a, b) => b.length - a.length);
}

function knownCredentials() {
  const values = credentialValues();
  if (!values.length) return null;
  const pattern = new RegExp(values.map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
  return text => text.replace(pattern, '[redacted]');
}

// The same best-effort redaction for text that leaves the hub through recall.
function redactor(redactFingerprints) {
  const local = knownCredentials();
  const known = redactFingerprints ? text => redactFingerprints(local ? local(text) : text) : local;
  return value => {
    const text = String(value);
    // Archived tool output is often JSON. Redact its decoded strings, as the match ledger does.
    try { JSON.parse(text); }
    catch { return redactText(text, known); }
    return redactJsonStrings(text, known);
  };
}

// A code-match turn can write the checkout and the temp folders, so spar keeps no hub there.
function writableByTurns(target, repo) {
  return inWritable(target, repo) || inWritable(path.join(destination(path.dirname(target)), path.basename(target)), repo);
}

function pendingMatchFile(db, id) {
  if (!/^[a-f0-9-]+$/.test(id)) return null;
  const file = db.prepare("SELECT file FROM pragma_database_list WHERE name = 'main'").get().file;
  const name = hash(destination(path.dirname(file))) + '-' + id + '.jsonl';
  return path.join(os.homedir(), '.spar', 'history-pending', name);
}

function hasPendingMatch(db, id) {
  const file = pendingMatchFile(db, id);
  return file !== null && fs.existsSync(file);
}

function removePendingStages(db, id) {
  const file = pendingMatchFile(db, id);
  if (file === null) return;
  const dir = path.dirname(file);
  let files;
  try { files = fs.readdirSync(dir); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  const name = path.basename(file);
  const stages = files.filter(staged => staged.startsWith(name + '.') && staged.endsWith('.partial'));
  if (!stages.length) return;
  pendingDir();
  for (const staged of stages) {
    try {
      const file = path.join(dir, staged);
      verifyPendingFile(file);
      fs.unlinkSync(file);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

function recoverMatches(db, dir, synthetic) {
  const resolved = path.resolve(dir);
  const canonical = destination(resolved);
  const recovery = {};
  if (!synthetic) {
    replayPending(db, hash(canonical) + '-', recovery);
    if (canonical !== resolved) replayPending(db, hash(resolved) + '-', recovery);
  }
  const running = db.prepare(`
    SELECT id, raw_json FROM matches WHERE json_extract(raw_json, '$.status') = 'running'
      AND json_extract(raw_json, '$.connector_account') IS NULL
  `).all();
  const legacy = db.prepare(`
    SELECT m.id, m.raw_json FROM matches m JOIN conversations c ON c.id = m.id WHERE c.project_id IS NULL
  `).all();
  if (running.length || legacy.length) transaction(db, () => {
    const fileMatch = db.prepare('UPDATE conversations SET project_id = ? WHERE id = ? AND project_id IS NULL');
    for (const row of legacy) {
      if (!db.prepare('SELECT id FROM conversations WHERE id = ? AND project_id IS NULL').get(row.id)) continue;
      const record = JSON.parse(row.raw_json);
      fileMatch.run(projectForRepo(db, record.git?.repo) ?? unfiledProject(db), row.id);
    }
    const update = db.prepare('UPDATE matches SET raw_json = ? WHERE id = ? AND raw_json = ?');
    for (const row of running) {
      const record = JSON.parse(row.raw_json);
      if (writerAlive(record)) continue;
      record.status = 'interrupted';
      delete record.writer;
      // The time the process died is unknown. updated_at is the last durable write.
      record.outcome = { ...record.outcome, ended_reason: 'interrupted', stopped: true };
      require('./quarantine').keepingProof(db, row.id, () => update.run(JSON.stringify(record), row.id, row.raw_json));
    }
  });
  // Connector runs whose run lease is dead or missing (a killed owner, or a final save that never
  // landed) are finished as interrupted. Required here because run-leases.js requires this file.
  const runLeases = require('./run-leases');
  try {
    if (runLeases.stale(db)) transaction(db, () => runLeases.reap(db, runLeases.leases(db)));
  } catch (error) {
    // Another process holds the write lock. The next hub open or run start reaps these runs.
    if ((error.errcode & 255) !== 5) throw error;
  }
  return recovery;
}

function saveMatch(db, record, inTransaction) {
  record.revision = (record.revision ?? 0) + 1;
  record.updated_at = now();
  // Inside a caller's transaction nothing is in the hub until that commits, and it can still roll back,
  // so the copies in memory are kept. The next save outside a transaction lets go of them.
  if (insertMatch(db, redactCredentials(record), undefined, undefined, inTransaction) && !inTransaction) releaseArtifacts(record);
}

// Once the hub holds an artifact, the copy in memory (up to 10 MB of base64, plus its text) is
// dropped, so later saves of the same match do not redact and serialize it again. The stored row is
// found again by its hash and path, and a pending snapshot written later needs no second copy.
function releaseArtifacts(record) {
  if (record.artifacts) record.artifacts = record.artifacts.map(({ bytes, text, ...kept }) => kept);
}

function recordMatch(record) {
  try {
    const dir = path.resolve(process.env.SPAR_HUB_DIR || path.join(os.homedir(), '.spar', 'hub'));
    const file = path.join(dir, 'spar.db');
    const repo = record.git?.repo;
    const unsafe = target => record.mode === 'code' && writableByTurns(target, repo);
    if (unsafe(file)) return {};
    record.revision = (record.revision ?? 0) + 1;
    record.updated_at = now();
    if (record.ended_at) {
      record.status = record.outcome?.ended_reason === 'interrupted' ? 'interrupted' : 'finished';
      delete record.writer;
    }
    const live = record;
    record = redactCredentials(record);

    try {
      let created = false;
      let recovery;
      const db = openHub(dir, {
        onInitialize: () => { created = true; },
        onMatchRecovery: result => { recovery = result; },
      });
      try {
        db.exec('PRAGMA synchronous = FULL');
        if (insertMatch(db, record, repo)) releaseArtifacts(live);
        return { file, created, ...recovery };
      } finally { db.close(); }
    } catch (error) {
      const aclRefused = error.code === 'SPAR_PRIVATE_ACL';
      try {
        const queue = path.join(os.homedir(), '.spar', 'history-pending');
        if (unsafe(path.join(queue, 'match.jsonl'))) return { aclRefused };
        const prefix = hash(destination(dir)) + '-';
        return { pending: savePending(prefix, record), aclRefused };
      } catch (pendingError) {
        return { aclRefused: aclRefused || pendingError.code === 'SPAR_PRIVATE_ACL' };
      }
    }
  } catch { return {}; }
}

function attemptProvenance(attempt, player) {
  const provider = attempt.provider ?? {};
  attempt.cli_path = player.cli_path;
  attempt.cli_realpath = player.cli_realpath ?? null;
  attempt.provenance = {};
  for (const [key, value] of Object.entries(attempt)) {
    if (key === 'provider' || key === 'provenance') continue;
    // A null resumed_session means spar started a fresh session, which it knows.
    attempt.provenance[key] = value == null && key !== 'resumed_session' ? 'unknown' :
      key === 'session' && [provider.session_id, provider.thread_id, provider.conversation_id].includes(value) ? 'provider_reported' : 'spar_observed';
  }
  for (const [key, value] of Object.entries({
    model: provider.model,
    usage: provider.usage ?? provider.model_usage ?? provider.token_count ?? provider.rollout_token_count,
    cost: provider.total_cost_usd ?? provider.usage?.cost,
    session_id: provider.session_id ?? provider.thread_id ?? provider.conversation_id
  })) {
    attempt.provenance[key] = value == null ? 'unknown' : 'provider_reported';
  }
}

function findMatch(db, runId, player = Boolean(process.env.SPAR_PLAYER)) {
  const { matchIdentity } = require('./sync-data');
  return db.prepare(`
    SELECT m.id, m.raw_json, c.project_id FROM matches m JOIN conversations c ON c.id = m.id
    WHERE m.id = coalesce((SELECT id FROM sync_versions WHERE entity = 'matches'
      AND identity = ? AND NOT deleted), ?)
      ${player ? 'AND ' + require('./quarantine').visibleTitle : ''}
  `).get(matchIdentity(runId), runId);
}

const runOrigin = origin => origin ? { ran_on: 'other device' } : {};
// Matches saved before records had a status were finished unless they were interrupted.
const statusOf = record => record.status ?? (record.outcome?.ended_reason === 'interrupted' ? 'interrupted' : 'finished');

// Raw attempts and unlaunched turns are a whole-match cache. Even a
// released prompt can contain a copy of an unreadable reply.
function matchReader(db, id, context, header) {
  const { player, account = null, remote = false, ownRun = false } = typeof context === 'boolean' ? { player: context } : context;
  const q = require('./quarantine');
  const sharedOnly = remote && !ownRun;
  const marker = q.marker(db, id, player ? account : undefined, sharedOnly);
  const condition = player ? q.readerMessage(sharedOnly, account != null) : '1';
  const params = player && account != null ? [account] : [];
  // Raw records are for the owner, and for matches that provably ran here and are fully released.
  const ran = !player || q.ranHere(db, id, header);
  const filtered = player && (marker.trust !== 'released' || !ran ||
    (remote && Boolean(db.prepare(`
      SELECT 1 FROM main.messages m JOIN conversation_segments s ON s.id = m.segment_id
      WHERE s.conversation_id = ? ${require('./search').withoutArtifacts} AND NOT (${condition})`).get(id, ...params))));
  // Cached totals in the record cover every turn, so they go only to a reader who can see every turn.
  const whole = !player || !filtered || (marker.trust === 'released' && !(remote && db.prepare(`
    SELECT 1 FROM main.messages m JOIN conversation_segments s ON s.id = m.segment_id
    WHERE s.conversation_id = ? ${require('./search').withoutArtifacts} AND NOT (${condition})`).get(id, ...params)));
  return { player, remote, ownRun, sharedOnly, marker, condition, params, filtered, ran, whole };
}

// The only values a rebuilt header passes on. Anything else in a record, such as free text from an
// import file or a paired computer, stays with the owner.
const known = {
  side: ['left', 'right', 'p3', 'p4'],
  mode: ['chat', 'code', 'image'],
  status: ['running', 'planned', 'finished', 'interrupted', 'completed', 'failed'],
  ended_reason: ['agreement', 'completed', 'error', 'guarded_stop', 'interrupted', 'limit', 'overage',
    'preflight_refusal', 'spec', 'stopped', 'weekly_cap', 'you'],
  error_code: ['api_budget_unavailable', 'deadline', 'guarded_stop', 'hub_write_failed', 'internal_error',
    'local_response', 'local_unreachable', 'lockdown_unverified', 'no_output_timeout', 'player_failed',
    'tool_lockdown', 'weekly_cap']
};
const only = (name, value) => known[name].includes(value) ? value : undefined;
// A player name or profile can be any words. A record from elsewhere shows only which provider it was.
function providerName(value) {
  if (typeof value !== 'string') return undefined;
  const base = value.split(/[:@]/)[0];
  return base === 'openrouter' || Object.hasOwn(require('../agents').AGENTS, base) ||
    require('../api-providers').providerIds.includes(base) ? base : undefined;
}
const modelName = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/.test(value) ? value : null;
const fileRows = "coalesce(m.native_id, '') NOT LIKE 'artifact:%'";
const plain = fields => Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
const count = value => Number.isSafeInteger(value) ? value : undefined;
const flag = value => typeof value === 'boolean' ? value : undefined;
function scores(value) {
  const found = plain(Object.fromEntries(known.side.map(side => [side, count(value?.[side])])));
  return Object.keys(found).length ? found : undefined;
}

// The header caches models and totals from the whole match, including held turns.
function archiveHeader(db, conversation, record, { filtered, condition, params, player = true, ran = false, whole = false, ownRun = false }) {
  const q = require('./quarantine');
  const { readerDates, readerModel } = q;
  const field = player ? readerModel : 'm.model';
  const source = `FROM conversation_segments s JOIN messages m ON m.segment_id = s.id
    WHERE s.conversation_id = ? AND s.native_id = ? AND ${condition} AND ${fileRows}`;
  const model = db.prepare(`SELECT ${field} AS model ${source} AND ${field} IS NOT NULL ORDER BY m.position DESC LIMIT 1`);
  if (!filtered) {
    return { ...record, players: record.players.map(player => player.reported_model != null ? player : { ...player,
      reported_model: model.get(conversation, `spar-match:${record.id}:${player.side}`, ...params)?.model ?? null }) };
  }
  const count = db.prepare(`SELECT count(*) AS n ${source} AND m.role = 'assistant'`);
  let completed = 0;
  const { validPlayer } = require('../players');
  const players = (Array.isArray(record.players) ? record.players : []).filter(entry => only('side', entry?.side))
    .map(entry => {
      const segment = `spar-match:${record.id}:${entry.side}`;
      // For a record from elsewhere, only a model name that a run on this computer has also reported.
      const named = modelName(model.get(conversation, segment, ...params)?.model);
      const reported_model = named !== null && (ran || q.ranModel(db, named)) ? named : null;
      completed += count.get(conversation, segment, ...params).n;
      // Sync refuses a match whose player has no ID, so an unknown name falls back to the side.
      const player = (ran ? validPlayer(entry.id) && entry.id : providerName(entry.id)) || entry.side;
      return plain({ side: entry.side, id: player, reported_model,
        requested_model: reported_model !== null && entry.requested_model === reported_model ? reported_model : undefined });
    });
  // Without their profile names two players of one provider would share an ID, so they are numbered.
  if (!ran) {
    const seen = new Map();
    for (const entry of players) {
      seen.set(entry.id, (seen.get(entry.id) ?? 0) + 1);
      if (seen.get(entry.id) > 1) entry.id += ' ' + seen.get(entry.id);
    }
  }

  // Released file saves count toward the run owner's clock, never the turn count.
  const { created_at, updated_at } = readerDates(db, conversation, ownRun ? condition : `(${condition}) AND ${fileRows}`, params);
  // A record from elsewhere has its task only as the title the owner released.
  const title = () => q.titleVisible(db, conversation)
    ? db.prepare('SELECT title FROM main.conversations WHERE id = ?').get(conversation).title : '';
  const branch = q.plainOutcome(record.branch_outcome);
  return plain({
    id: record.id, task: ran ? record.task : title(), mode: only('mode', record.mode), status: only('status', statusOf(record)),
    project_id: ran ? record.project_id : undefined, ...runOrigin(record.sync_origin),
    ...((record.connector_account || record.connector) && { connector: true }),
    ...(branch && { branch_outcome: branch }),
    ...((record.git?.spar_branch || record.has_spar_branch === true) && { has_spar_branch: true }),
    players, outcome: plain({ ended_reason: only('ended_reason', record.outcome?.ended_reason),
      error_code: only('error_code', record.outcome?.error_code), completed_turns: completed,
      ...(whole && { score: scores(record.outcome?.score), stood: only('side', record.outcome?.stood),
        refused: flag(record.outcome?.refused), stopped: flag(record.outcome?.stopped) }) }),
    started_at: created_at, updated_at, ended_at: updated_at
  });
}

function summary(db, row, context = true) {
  const raw = JSON.parse(row.raw_json);
  const reader = matchReader(db, row.id ?? raw.id, context, row.raw_json);
  const { marker } = reader;
  const record = archiveHeader(db, row.id ?? raw.id, raw, reader);
  if (reader.filtered) return { ...marker, ...record, project_id: row.project_id };
  const { id, started_at, task, mode, players, status, outcome, branch_outcome, connector_account, sync_origin } = record;
  return {
    ...marker,
    id, started_at, task, mode, ...runOrigin(sync_origin), project_id: row.project_id, status: statusOf({ status, outcome }), outcome, branch_outcome, ...(connector_account && { connector: true }),
    players: players.map(({ side, id: playerId, requested_model, reported_model }) => ({
      side, id: playerId, requested_model, reported_model
    }))
  };
}

function listMatches(db, player = Boolean(process.env.SPAR_PLAYER)) {
  return db.prepare(`
    SELECT m.id, m.raw_json, c.project_id FROM matches m JOIN conversations c ON c.id = m.id
    ${player ? 'WHERE ' + require('./quarantine').visibleTitle : ''}
    ORDER BY ${player ? require('./quarantine').latestDate() : 'c.created_at'} DESC, c.id
  `).all().map(row => summary(db, row, player));
}

// context has no default: a caller that writes the record back must read it as the owner, and no
// caller gets a view by accident.
function matchDetails(db, row, limit, offset, context) {
  if (context === undefined) throw new Error('matchDetails needs a reader context.');
  const player = typeof context === 'boolean' ? context : context.player;
  const quarantine = require('./quarantine');
  const id = row && (row.id ?? JSON.parse(row.raw_json).id);
  if (player ? !quarantine.titleVisible(db, id ?? null) : !row) throw new Error('Unknown match.');
  // A page of no rows would report more to come at the same offset, and a caller would never advance.
  if (limit === 0) throw new Error('Choose a page size of at least 1.');
  const { revision, writer, sync_origin, unlaunched_turns = [], ...raw } = JSON.parse(row.raw_json);
  const reader = matchReader(db, id, context, row.raw_json);
  const record = reader.filtered ? archiveHeader(db, id, raw, reader) : raw;
  Object.assign(record, reader.marker, quarantine.held(db, id, reader.remote));
  const hiddenFiles = reader.remote && (record.files?.length || record.artifact) &&
    db.prepare(`SELECT 1 FROM main.messages m JOIN conversation_segments s ON s.id = m.segment_id
      WHERE s.conversation_id = ? AND s.imported_from = 'spar-match' AND m.native_id LIKE 'artifact:%'`).get(id);
  if (player && (record.held_attachments || hiddenFiles)) {
    delete record.files;
    delete record.artifact;
  }
  // A file note from outside can carry anything. Players get all of one only if a run here wrote it.
  const note = file => {
    let full = {};
    try { full = JSON.parse(file.note) ?? {}; } catch {}
    const value = !player || (reader.ran && quarantine.wroteNote(db, file.id, file.note)) ? full : {
      name: file.name, ...(/^[a-f0-9]{64}$/.test(full.sha256) && { sha256: full.sha256 }),
      ...(Number.isSafeInteger(full.bytes) && { bytes: full.bytes })
    };
    return { ...value, ...(!file.released && { trust: 'quarantined' }) };
  };
  const artifacts = sync_origin || reader.remote ? [] : db.prepare(`SELECT a.id, a.name, a.note, NOT ${quarantine.heldAttachment()} AS released FROM attachments a
    LEFT JOIN attachment_trust t ON t.attachment_id = a.id JOIN messages m ON m.id = a.message_id
    JOIN conversation_segments s ON s.id = m.segment_id WHERE s.conversation_id = ? AND m.native_id LIKE 'artifact:%'
     AND a.kind = 'spar-file' ${player ? 'AND NOT ' + quarantine.heldAttachment() : ''}
    ORDER BY m.rowid`).all(id).map(note);
  if (artifacts.length) record.artifacts = artifacts;
  // A local raw turn duplicates replies in the prompt row. Rebuild mixed turns
  // from individually released messages just as for a synced archive.
  if (sync_origin || reader.filtered) {
    return archivedTurns(db, id, record, sync_origin, limit, offset, reader);
  }
  const turns = db.prepare(`
    SELECT raw_json FROM (
      SELECT m.raw_json, json_extract(m.raw_json, '$.sequence') AS sequence
      FROM messages m JOIN conversation_segments s ON s.id = m.segment_id
      WHERE s.conversation_id = ? AND s.imported_from = 'spar-match' AND m.raw_json IS NOT NULL
      UNION ALL
      SELECT value, json_extract(value, '$.sequence') FROM json_each(?)
    )
    ORDER BY sequence LIMIT ? OFFSET ?
  `).all(record.id, JSON.stringify(unlaunched_turns), limit < 0 ? -1 : limit + 1, offset);
  const total = db.prepare(`SELECT count(*) AS total FROM messages m JOIN conversation_segments s ON s.id = m.segment_id
    WHERE s.conversation_id = ? AND s.imported_from = 'spar-match' AND m.raw_json IS NOT NULL`).get(record.id).total +
    unlaunched_turns.length;
  // The page query asked for one row past the limit. Whether that row came back decides the page, so
  // a turn saved or removed between the two queries is never dropped or returned twice over.
  const hasMore = limit >= 0 && turns.length > limit;
  if (hasMore) turns.pop();
  const items = turns.map(({ raw_json }) => {
    const turn = JSON.parse(raw_json);
    const player = record.players.find(player => player.side === turn.side);
    for (const attempt of turn.attempts) {
      if (!attempt.provenance && player) attemptProvenance(attempt, player);
    }
    return turn;
  });
  return { ...record, status: statusOf(record),
    turns: items, total, has_more: hasMore,
    next_offset: hasMore ? offset + items.length : null };
}

// Sync carries the archived messages. Local attempt metadata is kept on the originating machine.
// Several prompts can share a position. A reply takes the earliest readable one, so it is listed once.
function archivedTurns(db, conversation, record, origin, limit, offset, { player, sharedOnly, condition, params }) {
  const replies = db.prepare(`
    SELECT s.native_id, m.content, m.created_at, coalesce(p.created_at, m.created_at) AS started_at
    FROM conversation_segments s JOIN messages m ON m.segment_id = s.id AND m.role = 'assistant'
      AND coalesce(m.native_id, '') NOT LIKE 'artifact:%'
    LEFT JOIN messages p ON p.id = (SELECT p.id FROM messages p
      WHERE p.segment_id = s.id AND p.position = m.position - 1 AND p.role = 'user'
        AND ${player ? require('./quarantine').readerMessage(sharedOnly, params.length > 0, 'p') : '1'}
      ORDER BY p.created_at, p.id LIMIT 1)
    WHERE s.conversation_id = ? AND ${condition}
    ORDER BY started_at, m.created_at, ${player ? 's.native_id, m.position' : 'm.position, s.native_id'}, m.id
  `).all(...params, conversation, ...params);
  const sides = new Map(record.players.map(player => [`spar-match:${record.id}:${player.side}`, player.side]));
  const turns = replies.filter(reply => sides.has(reply.native_id)).map((reply, index) => ({
    turn: index + 1, sequence: index + 1, side: sides.get(reply.native_id),
    attempts: [{ reply: reply.content, started_at: reply.started_at, ended_at: reply.created_at }]
  }));
  const items = turns.slice(offset, limit < 0 ? undefined : offset + limit);
  const hasMore = offset + items.length < turns.length;
  return { ...record, ...runOrigin(origin), turns: items, total: turns.length,
    has_more: hasMore, next_offset: hasMore ? offset + items.length : null };
}

function changeOutcome(db, row, outcome) {
  if (!['merged', 'discarded', 'kept'].includes(outcome)) throw new Error('Choose merged, discarded or kept.');
  if (!row) throw new Error('Unknown match.');
  const record = JSON.parse(row.raw_json);
  const hasBranch = record.git?.spar_branch || (record.sync_origin && record.has_spar_branch === true);
  if (record.mode !== 'code' || !hasBranch) throw new Error('This match has no code branch.');
  if (record.status === 'running') throw new Error('Wait for the match to finish.');
  if (hasPendingMatch(db, record.id)) throw new Error('Finish importing pending match history before recording an outcome.');
  record.updated_at = now();
  record.revision = (record.revision ?? 0) + 1;
  record.branch_outcome = { value: outcome, recorded_at: record.updated_at, source: 'owner' };
  require('./quarantine').keepingProof(db, row.id,
    () => db.prepare('UPDATE matches SET raw_json = ? WHERE id = ?').run(JSON.stringify(record), row.id));
  return { id: record.id, branch_outcome: record.branch_outcome };
}

module.exports = { saveMatch, redactCredentials, writerAlive, projectForRepo, writableByTurns, redactor, credentialValues, startMatch, matchPlayer, recordMatch, recoverMatches, hasPendingMatch, removePendingStages, attemptProvenance, summary, listMatches, findMatch, matchDetails, changeOutcome, statusOf, matchReader, archiveHeader };
