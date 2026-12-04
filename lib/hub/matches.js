'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { addAccount, now, openHub, transaction, withPrivateUmask } = require('./store');
const { inside } = require('../run');
const { version } = require('../../package.json');

const hash = value => createHash('sha256').update(value).digest('hex');

function startMatch(options, task, piped) {
  return {
    id: randomUUID(), started_at: now(), spar_version: version,
    mode: options.code ? 'code' : 'chat', task,
    files: options.files.map(file => path.basename(file)), piped_input: piped,
    web: options.web, turn_limit: options.turns || null,
    host: { os: os.type(), platform: process.platform, node_version: process.version, hostname_hash: hash(os.hostname()) },
    players: ['left', 'right'].map(side => {
      const id = options[side];
      const bin = id.split('@')[0];
      const api = id.startsWith('openrouter:');
      return {
        side, id, provider: api ? 'openrouter' : bin === 'claude' ? 'anthropic' : 'openai',
        surface: api ? 'openrouter-api' : bin === 'claude' ? 'claude-code-cli' : 'codex-cli',
        profile: id.split('@')[1] || null, cli_path: null, cli_version: null,
        config_dir: api || id.includes('@') ? null : bin === 'claude'
          ? process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')
          : process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
        requested_model: api ? id.slice('openrouter:'.length) : options.models[side] || null,
        reasoning_effort: options.efforts[side] || null,
        sign_in: api ? 'api_key' : 'unknown', // set once the CLI or the shell shows which
        api_keys_allowed: api || Boolean(options.keepKeys),
      };
    }),
    turns: [],
  };
}

function insertMatch(db, record) {
  return transaction(db, () => {
    if (db.prepare('SELECT 1 FROM matches WHERE id = ?').get(record.id)) return;
    const { turns, ...header } = record;
    const unlaunched = turns.filter(turn => !turn.attempts.length);
    if (unlaunched.length) header.unlaunched_turns = unlaunched;
    db.prepare('INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run(record.id, record.task, record.started_at, record.ended_at);
    db.prepare('INSERT INTO matches (id, mode, raw_json) VALUES (?, ?, ?)')
      .run(record.id, record.mode, JSON.stringify(header));
    const segments = new Map();
    for (const player of record.players) {
      const account = db.prepare('SELECT id FROM provider_accounts WHERE label = ?').get(player.id)?.id || addAccount(db, player.provider, player.id, record.started_at);
      const segment = randomUUID();
      db.prepare(`INSERT INTO conversation_segments
        (id, conversation_id, provider_account_id, native_id, native_title, imported_from, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(segment, record.id, account, `spar-match:${record.id}:${player.side}`, record.task, 'spar-match', record.started_at);
      segments.set(player.side, segment);
    }
    const message = db.prepare(`INSERT INTO messages
      (id, segment_id, position, role, content, model, created_at, raw_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    let position = 0;
    for (const turn of turns) {
      for (const attempt of turn.attempts) {
        const segment = segments.get(turn.side);
        const model = attempt.provider?.model || null;
        // Keep the turn-level verdict and all attempt details on the initiating message.
        message.run(randomUUID(), segment, position++, 'user', attempt.prompt, model, attempt.started_at,
          attempt === turn.attempts[0] ? JSON.stringify(turn) : null);
        if (attempt.reply != null) {
          message.run(randomUUID(), segment, position++, 'assistant', attempt.reply, model, attempt.ended_at, null);
        }
      }
    }
  });
}

function pendingDir() {
  const dir = path.join(os.homedir(), '.spar', 'history-pending');
  withPrivateUmask(() => fs.mkdirSync(dir, { recursive: true, mode: 0o700 }));
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
    throw new Error('Pending history needs a private directory.');
  }
  return dir;
}

function replayPending(db, prefix) {
  let files;
  const dir = path.join(os.homedir(), '.spar', 'history-pending');
  try { files = fs.readdirSync(dir); }
  catch (error) { if (error.code === 'ENOENT') return false; return true; }
  let failed = false;
  try { pendingDir(); } catch { return true; }
  for (const name of files) {
    if (!name.startsWith(prefix) || !/^[a-f0-9-]+\.jsonl$/.test(name)) continue;
    const file = path.join(dir, name);
    try {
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
      insertMatch(db, record);
      fs.unlinkSync(file);
    } catch (error) { if (error.code !== 'ENOENT') failed = true; }
  }
  return failed;
}

function savePending(prefix, record) {
  const file = path.join(pendingDir(), `${prefix}${record.id}.jsonl`);
  const staging = file + '.partial';
  const fd = fs.openSync(staging, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(record) + '\n');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(staging, file);
  } catch (error) {
    fs.rmSync(staging, { force: true });
    throw error;
  }
  return file;
}

function redactCredentials(record) {
  const values = Object.entries(process.env)
    // Limits and flags such as MAX_OUTPUT_TOKENS=32000 match by name; replacing short or numeric
    // values would blank out timestamps and ordinary words across the whole record.
    .filter(([name, value]) => value && value.length >= 8 && !/^\d+$/.test(value) &&
      /(?:API_?KEY|PRIVATE_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTHORIZATION|CUSTOM_HEADERS)/i.test(name))
    .map(([, value]) => value).sort((a, b) => b.length - a.length);
  const known = values.length ? new RegExp(values.map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g') : null;
  const structural = new Set(['mode', 'side', 'point', 'verdict', 'provider', 'surface', 'sign_in', 'ended_reason']);
  return JSON.parse(JSON.stringify(record, (key, value) => {
    if (/^(?:api_key|authorization|access_token|refresh_token|oauth_token|password|secret|environment|env)$/i.test(key)) return undefined;
    if (typeof value !== 'string' || structural.has(key) || (key === 'id' && value === record.id)) return value;
    const redacted = known ? value.replace(known, '[redacted]') : value;
    return redacted.replace(/\b(?:sk-(?:ant-|or-|proj-)?[a-z0-9_-]{20,}|Bearer +[a-z0-9._~+/-]{16,}={0,2})\b/gi, '[redacted]');
  }));
}

function recordMatch(record) {
  const dir = path.resolve(process.env.SPAR_HUB_DIR || path.join(os.homedir(), '.spar', 'hub'));
  const file = path.join(dir, 'spar.db');
  const prefix = hash(dir) + '-';
  const repo = record.git?.repo;
  record = redactCredentials(record);
  try {
    if (repo && inside(file, repo)) throw new Error('The match hub is inside the checkout.');
    let created = false;
    const db = openHub(dir, { onInitialize: () => { created = true; } });
    try {
      insertMatch(db, record);
      return { file, created, replayFailed: replayPending(db, prefix) };
    } finally { db.close(); }
  } catch {
    try {
      if (repo && inside(path.join(os.homedir(), '.spar', 'history-pending', 'match.jsonl'), repo)) return {};
      return { pending: savePending(prefix, record) };
    } catch { return {}; }
  }
}

module.exports = { startMatch, recordMatch };
