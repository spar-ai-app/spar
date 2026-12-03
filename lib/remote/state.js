'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { stripVTControlCharacters } = require('node:util');
const { randomUUID } = require('node:crypto');
const { openHub, transaction, now, addAccount, addProject, grant } = require('../hub/store');
const { createCheckpoint } = require('../hub/continuity');

const missing = work => {
  try { return work(); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
};

function resolveLocation(file) {
  if (missing(() => fs.lstatSync(file))) return fs.realpathSync(file);
  return path.join(resolveLocation(path.dirname(file)), path.basename(file));
}

function overlaps(a, b) {
  // Conservatively treat case variants as aliases, including on case-insensitive volumes.
  const contains = (dir, file) => {
    const relative = path.relative(dir.toLowerCase(), file.toLowerCase());
    return !relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
  };
  if (contains(a, b) || contains(b, a)) return true;

  // Compare existing ancestors by identity as well, for filesystem aliases.
  const sameAncestor = (dir, file) => {
    const stat = missing(() => fs.statSync(dir, { bigint: true }));
    if (!stat) return false;
    for (;;) {
      const ancestor = missing(() => fs.statSync(file, { bigint: true }));
      if (ancestor && stat.dev === ancestor.dev && stat.ino === ancestor.ino) return true;
      const parent = path.dirname(file);
      if (parent === file) return false;
      file = parent;
    }
  };
  return sameAncestor(a, b) || sameAncestor(b, a);
}

function privateFile(file, options) {
  const stat = fs.lstatSync(file, options);
  if (!stat.isFile() || Number(stat.nlink) !== 1 || (process.platform !== 'win32' && (Number(stat.mode) & 0o077))) {
    throw new Error('Remote storage needs private regular files.');
  }
  return stat;
}

function read(file) {
  return missing(() => {
    privateFile(file);
    const raw = fs.readFileSync(file, 'utf8');
    try { return JSON.parse(raw); }
    catch { throw new Error('Remote storage contains invalid JSON.'); }
  });
}

function save(file, data) {
  const temp = file + '.' + randomUUID();
  fs.writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  try { fs.renameSync(temp, file); }
  finally { missing(() => fs.unlinkSync(temp)); }
}

const portNumber = n => Number.isInteger(n) && n >= 0 && n <= 65535;
const clientId = id => typeof id === 'string' && /^spar_client_[a-f0-9]{48}$/.test(id);
// Escape (never drop) invisible and control characters, so two different client strings can never look the same.
// Long values are cut with a visible marker.
const displayClientString = (value, limit) => {
  const escaped = String(value).replace(/[\p{C}\p{Zl}\p{Zp}\\]/gu, ch =>
    ch === '\\' ? '\\\\' : '\\u{' + ch.codePointAt(0).toString(16) + '}');
  return escaped.length > limit ? escaped.slice(0, limit) + '...(cut)' : escaped;
};
const clientName = name => typeof name === 'string' && name.length <= 100 &&
  Boolean(stripVTControlCharacters(name).replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ''));
const date = value => typeof value === 'string' && Number.isFinite(Date.parse(value));

function validRedirect(uri) {
  if (typeof uri !== 'string' || uri.length > 2048 || /[#\s\\]/.test(uri)) return false;
  try {
    const url = new URL(uri);
    return /^[a-z0-9_.:[\]-]+$/i.test(url.host) && !url.username && !url.password && (url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)));
  } catch { return false; }
}

function storage() {
  const base = path.join(os.homedir(), '.spar');
  const root = path.join(base, 'remote');
  const realRoots = [path.join(base, 'hub'), process.env.SPAR_HUB_DIR].filter(Boolean);
  const candidate = path.resolve(process.env.SPAR_REMOTE_SYNTHETIC_DIR || path.join(base, 'remote-synthetic'));
  const configFile = path.join(root, 'config.json');
  const stateFile = path.join(root, 'state.json');
  const pendingFile = path.join(root, 'pending.json');
  const auditFile = path.join(root, 'audit.jsonl');

  function checkRoot(create = false) {
    if (realRoots.some(real => overlaps(resolveLocation(root), resolveLocation(path.resolve(real))))) {
      throw new Error('Remote configuration must be separate from the real hub.');
    }
    if (create) fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const stat = missing(() => fs.lstatSync(root));
    if (stat && (!stat.isDirectory() || (process.platform !== 'win32' && (Number(stat.mode) & 0o077)))) {
      throw new Error('Remote directory must be private (0700).');
    }
  }

  function config({ allowMissing = false } = {}) {
    checkRoot();
    const data = read(configFile);
    if (data === undefined && allowMissing) return { port: 8787, clients: [] };
    if (!data || data.version !== 1 || !portNumber(data.port) || !data.port ||
        data.default_mode !== 'LOCAL' || data.private_enabled !== false ||
        !Array.isArray(data.clients) || data.clients.length > 100 ||
        new Set(data.clients.map(client => client?.id)).size !== data.clients.length ||
        !data.clients.every(client => clientId(client?.id) && clientName(client.name) &&
          date(client.created) && (client.last_used === null || date(client.last_used)) &&
          typeof client.approved === 'boolean' && typeof client.revoked === 'boolean' &&
          Array.isArray(client.redirects) && client.redirects.length >= 1 && client.redirects.length <= 5 &&
          client.redirects.every(validRedirect))) {
      throw new Error('Remote configuration is missing or invalid. Run spar remote init to initialize it.');
    }
    return data;
  }

  function lock(work, name = 'operation') {
    checkRoot();
    const file = path.join(root, name + '.lock');
    try { fs.mkdirSync(file, { mode: 0o700 }); }
    catch (error) {
      if (error.code === 'EEXIST') {
        throw Object.assign(new Error('Another remote operation is in progress.'), { code: 'REMOTE_BUSY' });
      }
      throw error;
    }
    try { return work(); }
    finally { fs.rmdirSync(file); }
  }

  function init() {
    checkRoot(true);
    lock(() => {
      if (missing(() => fs.lstatSync(configFile))) return config();
      save(configFile, { version: 1, port: 8787, default_mode: 'LOCAL', private_enabled: false, clients: [] });
    });
  }

  function syntheticLocation() {
    checkRoot();
    const dir = resolveLocation(candidate);
    if ([root, ...realRoots].some(other => overlaps(dir, resolveLocation(path.resolve(other))))) {
      throw new Error('The synthetic hub must be separate from the real hub and remote configuration.');
    }
    return dir;
  }

  function syntheticIdentity(dir) {
    if (syntheticLocation() !== dir) throw new Error('The synthetic hub location changed.');
    const directory = fs.lstatSync(dir);
    if (!directory.isDirectory() || (process.platform !== 'win32' && (directory.mode & 0o077))) {
      throw new Error('Synthetic hub directory must be private (0700).');
    }
    const file = path.join(dir, 'spar.db');
    for (const suffix of ['-wal', '-shm', '-journal']) missing(() => privateFile(file + suffix));
    const stat = privateFile(file, { bigint: true });
    return { dev: String(stat.dev), ino: String(stat.ino) };
  }

  function checkSynthetic(dir, identity) {
    const actual = syntheticIdentity(dir);
    if (actual.dev !== identity.dev || actual.ino !== identity.ino) {
      throw new Error('The synthetic hub database changed.');
    }
  }

  function openSynthetic(dir, create = false) {
    if (syntheticLocation() !== dir) throw new Error('The synthetic hub location changed.');
    const marker = path.join(dir, 'synthetic.json');
    let identity = read(marker);
    if (!identity) {
      if (!create || (missing(() => fs.readdirSync(dir)) || []).length) {
        throw new Error('Choose an empty synthetic hub directory.');
      }
      const db = openHub(dir, { synthetic: true });
      try {
        seed(db);
        identity = syntheticIdentity(dir);
        save(marker, identity);
        return { db, identity };
      } catch (error) {
        db.close();
        throw error;
      }
    }
    checkSynthetic(dir, identity);
    const db = openHub(dir, { synthetic: true });
    try {
      const legacy = "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'remote_write_grants'";
      if (db.prepare(legacy).get()) transaction(db, () => {
        if (db.prepare(legacy).get()) db.exec('ALTER TABLE remote_write_grants RENAME TO remote_checkpoint_grants');
      });
      return { db, identity };
    } catch (error) {
      db.close();
      throw error;
    }
  }

  function state() {
    checkRoot();
    const data = read(stateFile);
    if (data === undefined) return { mode: 'LOCAL' };
    if (!data || !['LOCAL', 'SYNTHETIC'].includes(data.mode) ||
        !Number.isSafeInteger(data.pid) || data.pid <= 1 ||
        typeof data.run !== 'string' || !portNumber(data.port) || typeof data.dir !== 'string') {
      throw new Error('Remote activation state is invalid.');
    }
    return data;
  }

  function pending(run, time) {
    checkRoot();
    const data = read(pendingFile);
    return data && data.run === run ? data.requests.filter(request => request.expires > time) : [];
  }

  function audit(entry) {
    missing(() => privateFile(auditFile));
    fs.appendFileSync(auditFile, JSON.stringify({ time: now(), ...entry }) + '\n', { mode: 0o600 });
  }

  return {
    init, lock, config, state, audit, pending,
    savePending: (run, requests) => save(pendingFile, { run, requests }), syntheticLocation, openSynthetic, checkSynthetic,
    saveConfig: data => save(configFile, data),
    saveState: data => save(stateFile, data),
    clearState: () => {
      missing(() => fs.unlinkSync(pendingFile));
      missing(() => fs.unlinkSync(stateFile));
    }
  };
}

function seed(db) {
  transaction(db, () => {
    db.exec(`CREATE TABLE remote_checkpoint_grants (
      account_id TEXT NOT NULL REFERENCES provider_accounts(id),
      project_id TEXT NOT NULL REFERENCES projects(id), PRIMARY KEY(account_id, project_id)
    )`);
    const account = addAccount(db, 'synthetic', 'Synthetic fixture');
    const created = now();
    for (const [key, theme] of [['orchard', 'Moon Orchard'], ['harbor', 'Cloud Harbor']]) {
      const project = 'fake-' + key;
      const conversation = project + '-chat';
      const segment = project + '-segment';
      addProject(db, 'Fake ' + theme, 'Fictional project for connector testing.', created, created, project);
      grant(db, account, project);
      db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)')
        .run(conversation, project, 'Fictional ' + theme + ' conversation', created, created);
      db.prepare(`INSERT INTO conversation_segments
        (id, conversation_id, provider_account_id, native_id, created_at) VALUES (?, ?, ?, ?, ?)`)
        .run(segment, conversation, account, conversation, created);
      db.prepare(`INSERT INTO messages (id, segment_id, position, role, content, created_at)
        VALUES (?, ?, 0, 'user', ?, ?)`).run(project + '-message', segment, 'Fictional message about ' + theme, created);
      db.prepare(`INSERT INTO memory_entries (id, scope, project_id, kind, status, content, created_at, updated_at)
        VALUES (?, 'project', ?, 'fact', 'verified', ?, ?, ?)`)
        .run(project + '-memory', project, 'Fictional memory about ' + theme, created, created);
    }
  });
  const account = db.prepare("SELECT id FROM provider_accounts WHERE label = 'Synthetic fixture'").get().id;
  for (const project of ['fake-orchard', 'fake-harbor']) {
    createCheckpoint(db, account, { project, objective: 'Continue the fictional planning exercise.' });
  }
}

module.exports = { storage, portNumber, validRedirect, clientName, displayClientString };
