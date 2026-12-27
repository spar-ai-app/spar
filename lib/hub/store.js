'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { IS_WIN } = require('../run');

const chatsId = 'spar-chats';
const now = () => new Date().toISOString();
// Providers of accounts that live on this computer: chat connections (ChatGPT chats use 'chatgpt'),
// capture accounts, the player accounts spar adds itself and planned players. Any other provider,
// including 'remote' and a name spar does not know, is treated as remote: no Chats history and no
// runs everywhere.
const localProviders = new Set(['local', 'claude', 'claude-code', 'chatgpt', 'codex', 'gemini', 'anthropic', 'openai', 'google', 'openrouter', 'grok', 'xai', 'cursor']);
const isLocalProvider = provider => localProviders.has(provider);

const schema = `
CREATE TABLE provider_accounts (
  id TEXT PRIMARY KEY, provider TEXT NOT NULL, label TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL
);
CREATE TABLE projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, instructions TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE conversations (
  id TEXT PRIMARY KEY, project_id TEXT REFERENCES projects(id), title TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE conversation_segments (
  id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id),
  provider_account_id TEXT NOT NULL REFERENCES provider_accounts(id),
  native_id TEXT NOT NULL, native_title TEXT, imported_from TEXT, created_at TEXT NOT NULL,
  UNIQUE(provider_account_id, native_id)
);
CREATE TABLE messages (
  id TEXT PRIMARY KEY, segment_id TEXT NOT NULL REFERENCES conversation_segments(id),
  native_id TEXT, position INTEGER NOT NULL CHECK(position >= 0), role TEXT NOT NULL,
  content TEXT NOT NULL, model TEXT, created_at TEXT NOT NULL, raw_json TEXT,
  UNIQUE(segment_id, native_id)
);
CREATE UNIQUE INDEX message_position ON messages(segment_id, position) WHERE native_id IS NULL;
CREATE TABLE attachments (
  id TEXT PRIMARY KEY, message_id TEXT NOT NULL REFERENCES messages(id), name TEXT NOT NULL,
  kind TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('present','missing','inaccessible')), note TEXT, content BLOB
);
CREATE TABLE memory_entries (
  id TEXT PRIMARY KEY, scope TEXT NOT NULL CHECK(scope IN ('global','project','conversation','agent')),
  project_id TEXT REFERENCES projects(id), conversation_id TEXT REFERENCES conversations(id),
  kind TEXT NOT NULL CHECK(kind IN ('fact','preference','decision','observation','working')),
  status TEXT NOT NULL CHECK(status IN ('verified','pending','rejected')), content TEXT NOT NULL,
  source TEXT, source_message_id TEXT REFERENCES messages(id), supersedes_id TEXT REFERENCES memory_entries(id),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  owner_account_id TEXT REFERENCES provider_accounts(id)
);
CREATE TABLE checkpoints (
  id TEXT PRIMARY KEY, conversation_id TEXT REFERENCES conversations(id), project_id TEXT NOT NULL REFERENCES projects(id),
  objective TEXT NOT NULL, completed TEXT NOT NULL, decisions TEXT NOT NULL, facts TEXT NOT NULL,
  open_issues TEXT NOT NULL, next_actions TEXT NOT NULL, files TEXT NOT NULL, source_refs TEXT NOT NULL,
  created_by_account_id TEXT NOT NULL REFERENCES provider_accounts(id), created_at TEXT NOT NULL
);
CREATE TABLE import_runs (
  id TEXT PRIMARY KEY, format TEXT NOT NULL, source_path TEXT NOT NULL, source_sha256 TEXT NOT NULL,
  started_at TEXT NOT NULL, finished_at TEXT, status TEXT NOT NULL, counts TEXT NOT NULL, problems TEXT NOT NULL
);
CREATE TABLE access_grants (
  provider_account_id TEXT NOT NULL REFERENCES provider_accounts(id),
  project_id TEXT REFERENCES projects(id), granted_at TEXT NOT NULL,
  UNIQUE(provider_account_id, project_id)
);
CREATE UNIQUE INDEX global_grant ON access_grants(provider_account_id) WHERE project_id IS NULL;
CREATE TABLE import_keys (
  type TEXT NOT NULL, source_id TEXT NOT NULL, local_id TEXT NOT NULL,
  PRIMARY KEY(type, source_id)
);
CREATE INDEX conversations_project ON conversations(project_id);
CREATE INDEX checkpoints_project ON checkpoints(project_id, conversation_id, created_at);
`;

// What to tell when the transaction under way on a hub is over: the end of a piece of upgrade work.
const pieceEnds = new WeakMap();

function transaction(db, work, readOnly = false) {
  db.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE');
  try {
    if (!readOnly) checkVersion(currentVersion(db));
    const result = work();
    // The last step of every write, when the source of each new message is known.
    if (!readOnly) require('./standing').settle(db);
    db.exec('COMMIT');
    return result;
  } catch (err) {
    // Keep the original cause even if SQLite already rolled the transaction back.
    try {
      db.exec('ROLLBACK');
    } catch { /* no transaction left to roll back */ }
    throw err;
  } finally {
    pieceEnds.get(db)?.();
  }
}

function plainSqlite() {
  let DatabaseSync;
  try {
    // Node prints an "experimental" warning the first time SQLite loads; hide only that one.
    const emitWarning = process.emitWarning;
    process.emitWarning = function (w, ...rest) {
      if (/SQLite is an experimental feature/.test(String(w && w.message ? w.message : w))) return;
      return emitWarning.call(process, w, ...rest);
    };
    try { ({ DatabaseSync } = require('node:sqlite')); } finally { process.emitWarning = emitWarning; }
  } catch (err) {
    if (err.code !== 'ERR_UNKNOWN_BUILTIN_MODULE') throw err;
    return null;
  }
  // The hub registers SQL functions (sync hashes, search ranking). Node added them in 22.13, which is
  // also the first Node 22 release with SQLite enabled by default. The hub needs more: see sqlite().
  if (typeof DatabaseSync?.prototype?.function !== 'function') return null;
  return DatabaseSync;
}

// Some Node releases, 22.13.0 for one, have SQLite without full-text search. Ask SQLite itself: a
// Linux distribution can also build Node with its own SQLite, so the version does not tell.
let fullText;
function hasFullText(DatabaseSync) {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE VIRTUAL TABLE probe USING fts5(body)');
    return true;
  } catch (error) {
    if (/no such module: fts5/i.test(error.message)) return false;
    throw error;
  } finally { db.close(); }
}

// For the hub. A database without full-text search uses plainSqlite.
function sqlite() {
  const DatabaseSync = plainSqlite();
  if (!DatabaseSync) return null;
  fullText ??= hasFullText(DatabaseSync);
  return fullText ? DatabaseSync : null;
}

const nodeRequired = `The hub needs SQLite with full-text search (FTS5), which Node ${process.versions.node} here does not have. Install Node 22.24 or later in the 22 line, or Node 24 or later, from https://nodejs.org.`;

function withPrivateUmask(work) {
  const mask = process.umask(0o077);
  try {
    return work();
  } finally {
    process.umask(mask);
  }
}

function privateSidecars(file, readOnly = false) {
  const invalid = 'Hub sidecar must be a regular file with one link.';
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = file + suffix;
    try {
      if (IS_WIN) {
        require('./windows-file').checkWindowsFile(sidecar, invalid);
        continue;
      }
      // Zero links can mean a concurrent close or a live file. Only ENOENT proves removal.
      let stat = fs.lstatSync(sidecar);
      for (let look = 1; stat.nlink === 0 && look < 3; look++) stat = fs.lstatSync(sidecar);
      if (!stat.isFile() || stat.nlink !== 1) throw new Error(invalid);
      // Closing an extra descriptor for the SHM can release SQLite's POSIX locks.
      if (readOnly) {
        if (stat.mode & 0o077) throw new Error('Hub sidecar files must have private permissions (0600). Run: spar hub status');
      } else if ((stat.mode & 0o777) !== 0o600) fs.chmodSync(sidecar, 0o600);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
}

const schemaVersion = 12;
const restarting = 'spar was updated. This connector is restarting; try again in a moment.';

function checkVersion(version) {
  if (version > schemaVersion) throw Object.assign(new Error(restarting), { code: 'SPAR_HUB_NEWER' });
}

// A request can wait for a player across a migration. Check inside the write itself, even for
// prepared statements outside a transaction. TEMP triggers belong only to this connection.
function guardWrites(db) {
  const newer = () => currentVersion(db) > schemaVersion;
  transaction(db, () => {
    checkVersion(currentVersion(db));
    const tables = db.prepare(`SELECT name FROM pragma_table_list
      WHERE schema = 'main' AND type = 'table' AND name NOT GLOB 'sqlite_*'`).all();
    for (const { name } of tables) {
      const table = name.replaceAll('"', '""');
      for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
        const trigger = '"spar_guard_' + event + '_' + table + '"';
        db.exec(`DROP TRIGGER IF EXISTS temp.${trigger};
          CREATE TEMP TRIGGER ${trigger} BEFORE ${event} ON main."${table}"
          WHEN (SELECT max(version) FROM migrations) > ${schemaVersion}
          BEGIN SELECT RAISE(ABORT, '${restarting}'); END`);
      }
    }
  }, true);
  return newer;
}

function currentVersion(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'migrations'").get()) return null;
  return db.prepare('SELECT max(version) AS version FROM migrations').get().version;
}

// A complete private copy of the hub, named <database>.<label>-<UTC time>.bak. Used before a migration
// (label pre-v<version>) and before `spar hub redact` (label pre-redact).
function backupDatabase(DatabaseSync, file, label) {
  // Write to a private staging file first, and give it the recovery name only once VACUUM INTO has finished,
  // so an interrupted backup never looks like a valid one.
  const staging = `${file}.${label}-${process.pid}-${Date.now()}.partial`;
  fs.closeSync(fs.openSync(staging, 'wx', 0o600));
  try {
    // VACUUM INTO needs a separate connection while the caller holds the write lock.
    const source = new DatabaseSync(file, { readOnly: true });
    try {
      source.prepare('VACUUM INTO ?').run(path.resolve(staging));
    } finally {
      source.close();
    }
    let time = Date.now();
    while (true) {
      const backup = `${file}.${label}-${new Date(time++).toISOString().replaceAll(':', '-')}.bak`;
      try {
        fs.linkSync(staging, backup);
        fs.unlinkSync(staging);
        return backup;
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
      }
    }
  } catch (err) {
    fs.rmSync(staging, { force: true });
    throw err;
  }
}

// Opens, is at this version and passes SQLite's quick check.
function wholeCopy(DatabaseSync, file, version) {
  if (!fs.lstatSync(file).isFile()) return false;
  const copy = new DatabaseSync(file, { readOnly: true });
  try {
    return currentVersion(copy) === version && copy.prepare('PRAGMA quick_check').get().quick_check === 'ok';
  } finally {
    copy.close();
  }
}

// After another automatic try of an upgrade failed, the copy it just made goes only when a whole copy
// that an earlier try of the same series made is there. since is when the first try started. In any doubt
// the new copy stays. Returns the copy to name in the error.
function copyToKeep(DatabaseSync, db, file, version, made, since) {
  try {
    if (currentVersion(db) !== version) return made; // not rolled back to where this copy was taken
    const prefix = path.basename(file) + '.pre-v' + version + '-';
    for (const name of fs.readdirSync(path.dirname(file))) {
      if (!name.startsWith(prefix) || !name.endsWith('.bak') || name === path.basename(made)) continue;
      const time = name.slice(prefix.length, -4).replace(/T(\d\d)-(\d\d)-/, 'T$1:$2:');
      const other = path.join(path.dirname(file), name);
      try {
        if (!(Date.parse(time) >= since) || !wholeCopy(DatabaseSync, other, version)) continue;
      } catch { continue; }
      fs.rmSync(made, { force: true });
      return other;
    }
  } catch { /* A refused delete, say. The upgrade's own error is what matters. */ }
  return made;
}

const defaultHubDir = () => path.join(os.homedir(), '.spar', 'hub');

// True when dir is the default hub folder itself. Its real path must equal the plain default path, so a
// symlinked ~/.spar or hub folder that leads somewhere else never counts.
function isDefaultHubDir(dir, defaultDir = defaultHubDir()) {
  let real;
  try { real = fs.realpathSync(dir); }
  catch { return false; }
  return path.resolve(dir) === path.resolve(defaultDir) && real === path.resolve(defaultDir);
}

// True when file is spar.db in the default hub folder and neither the folder nor the file is a symlink
// that leads somewhere else, such as a synced folder.
function isDefaultHubFile(file, defaultDir = defaultHubDir()) {
  if (path.basename(file) !== 'spar.db' || !isDefaultHubDir(path.dirname(file), defaultDir)) return false;
  let real;
  try { real = fs.realpathSync(file); }
  catch { return false; }
  return real === path.join(path.resolve(defaultDir), 'spar.db');
}

// Local metadata only. Older clients still change sync_config on this same schema.
function installLocalDevices(db, readOnly = false) {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='local_sync_devices'").get()) return;
  const hasKeys = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='sync_settings'").get();
  const known = 'SELECT device FROM sync_config' + (hasKeys ? `
    UNION SELECT substr(key, 5) FROM sync_settings WHERE key GLOB 'key:*'
      AND json_extract(value, '$.folder') IS NOT NULL AND key = 'key:' || json_extract(value, '$.device')` : '');
  if (readOnly) {
    db.exec(`PRAGMA query_only = OFF;
      CREATE TEMP VIEW local_sync_devices AS ${known};
      PRAGMA query_only = ON`);
    return;
  }
  transaction(db, () => db.exec(`
    CREATE TABLE IF NOT EXISTS local_sync_devices (device TEXT PRIMARY KEY);
    INSERT OR IGNORE INTO local_sync_devices ${known};
    CREATE TRIGGER IF NOT EXISTS remember_sync_device AFTER INSERT ON sync_config BEGIN
      INSERT OR IGNORE INTO local_sync_devices VALUES (new.device);
    END;
    CREATE TRIGGER IF NOT EXISTS retain_sync_device BEFORE DELETE ON sync_config BEGIN
      INSERT OR IGNORE INTO local_sync_devices VALUES (old.device);
    END;`));
}

function tuneHubReads(db, dir) {
  // Map database pages on macOS so broad FTS hits don't require a read syscall for each row. A mapped
  // file that another program truncates (a cloud or network folder) crashes the process instead of
  // raising an error, so mapping is used only for the default folder and only while sync is off.
  // Sync settings live in sync_config (see sync-data.js); a row there means sync is set up.
  if (process.platform !== 'darwin' || !isDefaultHubFile(path.join(dir, 'spar.db'))) return;
  const syncTable = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'sync_config'").get();
  if (syncTable && db.prepare('SELECT 1 FROM sync_config LIMIT 1').get()) return;
  db.exec('PRAGMA mmap_size = 2147418112');
}

const updating = 'spar is updating its data in another process. Try again in a moment.';

// Another spar holds the write lock while it upgrades the hub. A command waits for it, as for running
// runs. A connector asks for short waits (wait false) and tries again by itself.
function whenFree(work, wait) {
  const deadline = Date.now() + 120_000;
  let announced = false;
  while (true) {
    try { return work(); }
    catch (err) {
      if ((err.errcode & 255) !== 5) throw err;
      if (!wait || Date.now() >= deadline) {
        // The code stays, so callers that retry a busy hub still do.
        err.message = updating;
        throw err;
      }
      if (!announced) process.stderr.write('Warning: spar is waiting for another spar process to finish updating its data.\n');
      announced = true;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}

// The time one command may spend waiting for a locked hub, over all its writes together. Work between two
// waits does not count, so a long import still has it all.
let shared;
function oneWait(work, total = 120_000) {
  if (shared) return work();
  shared = { left: total, announced: false };
  try { return work(); }
  finally { shared = undefined; }
}

// SQLite gives up on a locked hub after busy_timeout. A command the owner waits for tries again until
// total ms were spent waiting, and names the lock. Inside oneWait that time is shared. work must change
// nothing when it fails with SQLITE_BUSY.
function whenUnlocked(work, total = 120_000, dir = process.env.SPAR_HUB_DIR || path.join(os.homedir(), '.spar', 'hub')) {
  const wait = shared ?? { left: total, announced: false };
  while (true) {
    const started = performance.now();
    try { return work(); }
    catch (err) {
      if ((err.errcode & 255) !== 5) throw err;
      const file = path.join(dir, 'spar.db');
      wait.left -= performance.now() - started;
      if (wait.left <= 0) {
        err.message = `The hub database is still locked. Another spar process holds the lock on ${file}. Try again when it ends.`;
        throw err;
      }
      if (!wait.announced) process.stderr.write(`Warning: spar is waiting for the hub database lock on ${file}, which another spar process holds, such as a history capture or a sync.\n`);
      wait.announced = true;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      wait.left -= 100;
    }
  }
}

// onUpgrade(true) is called just before each piece of upgrade work on a hub that already exists (the
// migration, an index build, a one-time pass), and onUpgrade(false) when that piece is over, also when it
// failed. The work blocks the process. retrySince is for an automatic further try of an upgrade that
// failed: the time the first try started (see copyToKeep).
function openHub(dir = process.env.SPAR_HUB_DIR || path.join(os.homedir(), '.spar', 'hub'), { synthetic = false, onInitialize, onMatchRecovery, busyTimeout = 5000, recover = true, onUpgrade, retrySince } = {}) {
  return withPrivateUmask(() => openDatabase(dir, synthetic, onInitialize, onMatchRecovery, busyTimeout, recover, onUpgrade, retrySince));
}

function openDatabase(dir, synthetic, onInitialize, onMatchRecovery, busyTimeout, recover, onUpgrade, retrySince) {
  if (!synthetic) {
    let marker;
    try { marker = fs.lstatSync(path.join(dir, 'synthetic.json')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (marker) throw new Error('Local commands cannot open the synthetic remote hub.');
  }
  const DatabaseSync = sqlite();
  if (!DatabaseSync) throw new Error(nodeRequired);
  if (IS_WIN) require('../players').privateWindowsStorage(dir);
  else fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const directory = fs.lstatSync(dir);
  if (!directory.isDirectory()) throw new Error('Hub directory must be a directory.');
  if (process.platform !== 'win32' && (directory.mode & 0o077)) {
    throw new Error('Hub directory must have private permissions (0700).');
  }
  const file = path.join(dir, 'spar.db');
  let existing = false;
  try {
    fs.closeSync(fs.openSync(file, 'wx', 0o600));
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    existing = true;
  }
  const database = fs.lstatSync(file);
  if (!database.isFile() || database.nlink !== 1) throw new Error('Hub database must be a regular file with one link.');
  if (process.platform !== 'win32' && (database.mode & 0o077)) {
    throw new Error('Hub database must have private permissions (0600).');
  }
  if (IS_WIN && existing) require('../players').privateWindowsAcl(file);
  privateSidecars(file);
  const db = new DatabaseSync(file);
  db.function('spar_sync_hash', { deterministic: true }, value => value == null ? null : require('./sync-data').hash(value));
  try {
    db.exec(`PRAGMA foreign_keys = ON; PRAGMA busy_timeout = ${busyTimeout}; PRAGMA secure_delete = ON;`);
    checkVersion(currentVersion(db));
    // Changing journal mode can return BUSY without invoking SQLite's busy handler.
    const deadline = Date.now() + busyTimeout;
    const wait = new Int32Array(new SharedArrayBuffer(4));
    while (true) {
      try {
        if (db.prepare('PRAGMA journal_mode = WAL').get().journal_mode !== 'wal') {
          throw new Error('Could not enable WAL for the hub.');
        }
        break;
      } catch (err) {
        if ((err.errcode & 255) !== 5 || Date.now() >= deadline) throw err;
        Atomics.wait(wait, 0, 0, 20);
      }
    }
    db.exec('PRAGMA synchronous = NORMAL');
    tuneHubReads(db, dir);
    const patient = busyTimeout >= 5000;
    let from;
    let backup;
    let found = null; // the version of a hub that was there already
    let underway = false;
    const upgrading = () => {
      if (found === null || underway) return;
      underway = true;
      onUpgrade?.(true);
    };
    const upgraded = () => {
      if (!underway) return;
      underway = false;
      onUpgrade?.(false);
    };
    pieceEnds.set(db, upgraded);
    try {
      from = found = currentVersion(db);
      const migrationDeadline = Date.now() + 120_000;
      let announced = false;
      while (from !== schemaVersion) {
        const running = whenFree(() => transaction(db, () => {
          from = currentVersion(db);
          if (from === schemaVersion) return;
          if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'connector_run_leases'").get()) {
            const { live } = require('./run-leases');
            const count = db.prepare("SELECT writer, heartbeat FROM connector_run_leases WHERE resource = 'run'").all().filter(live).length;
            if (count) return count;
          }
          upgrading();
          // The additive v12 upgrade only needs space for local run IDs, indexes and the WAL.
          if (from === 11) {
            const { bavail, bsize } = fs.statfsSync(dir);
            if (bavail * bsize < 32 * 1024 * 1024) throw new Error('Hub upgrade needs 32 MiB of free space.');
          } else if (from !== null) backup = backupDatabase(DatabaseSync, file, 'pre-v' + from);
          db.exec('CREATE TABLE IF NOT EXISTS migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
          migrate(db, from);
        }), patient);
        if (!running) break;
        // Leave the write lock free for heartbeats and the final save.
        if (!announced) {
          process.stderr.write(`spar is waiting for ${running} running run${running === 1 ? '' : 's'} to finish before updating its data.\n`);
          announced = true;
        }
        if (Date.now() >= migrationDeadline) throw new Error('Runs are still active. Try again when they finish.');
        Atomics.wait(wait, 0, 0, 250);
      }
    } catch (err) {
      if (backup) {
        // One more full copy with each automatic try would fill the disk.
        let kept = backup;
        if (retrySince !== undefined) {
          upgrading(); // comparing the copies reads each of them whole
          try { kept = copyToKeep(DatabaseSync, db, file, from, backup, retrySince); }
          finally { upgraded(); }
        }
        throw new Error(`Hub migration failed. The database was left at version ${from}. Backup: ${kept}.`, { cause: err });
      }
      throw err;
    }
    // Every step here writes only what is missing, so a step that found the hub busy runs again.
    whenFree(() => {
      installLocalDevices(db);
      require('./sync-data').refreshMatchCapture(db);
      if (db.prepare("SELECT count(*) n FROM sqlite_schema WHERE type = 'index' AND name IN ('import_local','history_activity','segments_by_conversation','messages_readable')").get().n < 4) {
        try {
          transaction(db, () => {
            upgrading();
            require('./quarantine').installIndex(db);
          });
        } catch (err) {
          // These optional indexes can wait for the next writable open on SQLITE_BUSY, or on a disk too
          // full (SQLITE_FULL) to hold them.
          if (![5, 13].includes(err.errcode & 255)) throw err;
        }
      }
      require('./sync-files').install(db, upgrading);
      require('./quarantine').install(db, upgrading);
      require('./standing').install(db, upgrading);
      require('./standing').recover(db);
    }, patient);
    guardWrites(db);
    if (!IS_WIN) privateSidecars(file);
    db.exec('PRAGMA synchronous = FULL');
    const recovery = recover ? require('./matches').recoverMatches(db, dir, synthetic) : {};
    db.exec('PRAGMA synchronous = NORMAL');
    if (from === null) onInitialize?.();
    onMatchRecovery?.(recovery);
    if (recover) require('./quarantine').tellHidden(db);
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

// For recall: read an existing hub and change nothing. No folder or database is created, no schema
// upgrade or match recovery runs, and SQLite refuses every write to the hub on this connection.
// busyTimeout: how long SQLite itself waits. A caller with its own retry and deadline passes 0.
function openHubReadOnly(dir = process.env.SPAR_HUB_DIR || path.join(os.homedir(), '.spar', 'hub'), { busyTimeout = 5000, synthetic = false } = {}) {
  const DatabaseSync = sqlite();
  if (!DatabaseSync) throw new Error(nodeRequired);
  const missing = () => new Error('No continuity hub here yet. Create one with: spar hub init');
  const file = path.join(dir, 'spar.db');
  let directory, database, marker;
  try {
    directory = fs.lstatSync(dir);
    database = fs.lstatSync(file);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw missing();
    throw error;
  }
  try { marker = fs.lstatSync(path.join(dir, 'synthetic.json')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (marker && !synthetic) throw new Error('Local commands cannot open the synthetic remote hub.');
  if (!directory.isDirectory()) throw new Error('Hub directory must be a directory.');
  if (!database.isFile() || database.nlink !== 1) throw new Error('Hub database must be a regular file with one link.');
  if (IS_WIN) {
    const { privateWindowsAcl } = require('../players');
    privateWindowsAcl(dir);
    privateWindowsAcl(file);
  } else if ((directory.mode & 0o077) || (database.mode & 0o077)) {
    throw new Error('The hub directory and database must have private permissions (0700 and 0600).');
  }
  privateSidecars(file, true);
  // SQLite may create the WAL sidecars to read a WAL database; they stay private.
  return withPrivateUmask(() => {
    const db = new DatabaseSync(file, { readOnly: true });
    db.function('spar_sync_hash', { deterministic: true }, value => value == null ? null : require('./sync-data').hash(value));
    try {
      // The query-only switch makes SQLite refuse every write on this connection, as a second guard
      // beside readOnly.
      // Temporary tables stay in memory, so a search needs no temporary folder with room to write in.
      db.exec(`PRAGMA busy_timeout = ${busyTimeout}; PRAGMA temp_store = MEMORY; PRAGMA query_only = ON`);
      tuneHubReads(db, dir);
      if (db.prepare('PRAGMA query_only').get().query_only !== 1) throw new Error('The hub could not be opened read-only.');
      const version = currentVersion(db);
      if (version === null) throw missing();
      checkVersion(version);
      if (version < schemaVersion || !db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'attachment_trust'").get()) {
        throw new Error('The hub needs an upgrade before it can be read. Run: spar hub status');
      }
      installLocalDevices(db, true);
      // Before the upgrade no app piece has a row, so app chats stay hidden. Nothing is written.
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'saved_by'").get()) {
        db.exec(`PRAGMA query_only = OFF;
          CREATE TEMP VIEW saved_by AS SELECT NULL AS segment_id, NULL AS account_id WHERE 0;
          PRAGMA query_only = ON`);
      }
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  });
}

function migrate(db, version) {
  if (version === null) {
    db.exec(schema);
    for (const table of ['messages', 'memory_entries']) {
      db.exec(`
        CREATE VIRTUAL TABLE ${table}_fts USING fts5(content, content='${table}');
        CREATE TRIGGER ${table}_insert AFTER INSERT ON ${table} BEGIN
          INSERT INTO ${table}_fts(rowid, content) VALUES (new.rowid, new.content);
        END;
        CREATE TRIGGER ${table}_delete AFTER DELETE ON ${table} BEGIN
          INSERT INTO ${table}_fts(${table}_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
        END;
        CREATE TRIGGER ${table}_update AFTER UPDATE OF content ON ${table} BEGIN
          INSERT INTO ${table}_fts(${table}_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
          INSERT INTO ${table}_fts(rowid, content) VALUES (new.rowid, new.content);
        END;
      `);
    }
    db.prepare('INSERT INTO migrations VALUES (1, ?)').run(now());
  }
  if (version < 2) {
    db.exec(`
      CREATE TABLE capture_state (
        account_id TEXT NOT NULL REFERENCES provider_accounts(id), path TEXT NOT NULL,
        size INTEGER NOT NULL, mtime TEXT NOT NULL, file_identity TEXT NOT NULL,
        offset INTEGER NOT NULL, partial BLOB NOT NULL, line_count INTEGER NOT NULL,
        PRIMARY KEY(account_id, path)
      );
      CREATE TABLE capture_mappings (
        account_id TEXT NOT NULL REFERENCES provider_accounts(id), folder TEXT NOT NULL,
        project_id TEXT NOT NULL REFERENCES projects(id), PRIMARY KEY(account_id, folder)
      );
    `);
    db.prepare('INSERT INTO migrations VALUES (2, ?)').run(now());
  }
  if (version < 3) {
    db.exec(`
      ALTER TABLE messages ADD COLUMN parent_native_id TEXT;
      ALTER TABLE conversation_segments ADD COLUMN current_leaf_native_id TEXT;
      UPDATE messages SET parent_native_id = json_extract(raw_json, '$.parentUuid')
      WHERE CASE WHEN json_valid(raw_json) THEN json_type(raw_json, '$.parentUuid') END = 'text' AND EXISTS (
        SELECT 1 FROM conversation_segments s JOIN provider_accounts a ON a.id = s.provider_account_id
        WHERE s.id = messages.segment_id AND a.provider = 'claude-code'
          AND s.native_id = json_extract(messages.raw_json, '$.sessionId')
          AND messages.native_id = json_extract(messages.raw_json, '$.uuid')
      );
      -- Claude Code sessions stay without a current leaf: they are logs, and /compact restarts parent chains.
    `);
    db.prepare('INSERT INTO migrations VALUES (3, ?)').run(now());
  }
  if (version < 4) {
    db.exec(`
      CREATE TABLE project_folders (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
        path TEXT NOT NULL, UNIQUE(project_id, path)
      );
      CREATE TABLE project_files (
        id INTEGER PRIMARY KEY, folder_id TEXT NOT NULL REFERENCES project_folders(id) ON DELETE CASCADE,
        relative_path TEXT NOT NULL, size INTEGER NOT NULL, mtime TEXT NOT NULL,
        sha256 TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('text', 'binary')),
        scanned_at TEXT NOT NULL, missing INTEGER NOT NULL DEFAULT 0 CHECK(missing IN (0, 1)),
        UNIQUE(folder_id, relative_path)
      );
      -- Contentless: the index holds tokens only, never a copy of file text.
      CREATE VIRTUAL TABLE project_files_fts USING fts5(relative_path, body, content='', contentless_delete=1);
      CREATE TRIGGER project_files_delete AFTER DELETE ON project_files BEGIN
        DELETE FROM project_files_fts WHERE rowid = old.id;
      END;
    `);
    db.prepare('INSERT INTO migrations VALUES (4, ?)').run(now());
  }
  if (version < 5) {
    db.exec(`
      CREATE TABLE matches (
        id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
        mode TEXT NOT NULL CHECK(mode IN ('chat', 'code')),
        raw_json TEXT NOT NULL
      );
    `);
    db.prepare('INSERT INTO migrations VALUES (5, ?)').run(now());
  }
  if (version < 6) {
    require('./sync-data').migrateSync(db);
    db.prepare('INSERT INTO migrations VALUES (6, ?)').run(now());
  }
  if (version < 7) {
    const data = require('./sync-data');
    if (!db.prepare("SELECT name FROM pragma_table_info('sync_config') WHERE name = 'group_id'").get()) {
      // The pre-release pairing code carried the group key. Require a fresh
      // identity and journal, keeping all local history and grants.
      for (const table of Object.keys(data.tables)) {
        for (const event of ['INSERT', 'UPDATE', 'DELETE']) db.exec(`DROP TRIGGER IF EXISTS sync_${table}_${event}`);
        db.exec(`DROP VIEW IF EXISTS sync_identity_${table}`);
      }
      db.exec('DROP TABLE sync_config; DROP TABLE sync_outbox; DROP TABLE sync_versions; DROP TABLE sync_peers;');
      data.migrateSync(db);
    }
    db.prepare('INSERT INTO migrations VALUES (7, ?)').run(now());
  }
  if (version < 8) {
    // Earlier steps may already have run the current schema (an upgrade from version 4 does), so each
    // object is created only if it is missing.
    db.exec(`
      CREATE TABLE IF NOT EXISTS aliases (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, other_name TEXT NOT NULL,
        name_key TEXT NOT NULL, other_key TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending', 'verified')),
        proposed_by TEXT, UNIQUE(name_key, other_key)
      );
      CREATE INDEX IF NOT EXISTS aliases_other_key ON aliases(other_key);
      CREATE VIRTUAL TABLE IF NOT EXISTS messages_vocab USING fts5vocab(messages_fts, 'row');
      CREATE VIRTUAL TABLE IF NOT EXISTS memory_entries_vocab USING fts5vocab(memory_entries_fts, 'row');
    `);
    db.prepare('INSERT INTO migrations VALUES (8, ?)').run(now());
  }
  if (version < 9) {
    db.exec(`
      CREATE INDEX IF NOT EXISTS conversation_segments_account_source
        ON conversation_segments(provider_account_id, imported_from);
      CREATE INDEX IF NOT EXISTS messages_segment_created
        ON messages(segment_id, created_at);
      CREATE INDEX IF NOT EXISTS import_runs_format_status
        ON import_runs(format, status, finished_at);
    `);
    db.prepare('INSERT INTO migrations VALUES (9, ?)').run(now());
  }
  if (version < 10) {
    db.exec('CREATE INDEX IF NOT EXISTS attachments_message ON attachments(message_id)');
    db.prepare('INSERT INTO migrations VALUES (10, ?)').run(now());
  }
  if (version < 11) {
    require('./sync-data').installMatchCapture(db);
    db.prepare('INSERT INTO migrations VALUES (11, ?)').run(now());
  }
  if (version < 12) {
    require('./quarantine').migrate(db);
    db.prepare('INSERT INTO migrations VALUES (12, ?)').run(now());
  }
}

const noAccount = label => new Error(`No account called "${label}". Add it first: spar account add <provider> "${label}"`);

function accountByLabel(db, label) {
  const account = db.prepare('SELECT * FROM provider_accounts WHERE label = ?').get(label);
  if (!account) throw noAccount(label);
  return account;
}

function projectByName(db, name) {
  const project = db.prepare('SELECT * FROM projects WHERE name = ?').get(name);
  if (!project) throw refusal('Unknown project.');
  return project;
}

function addAccount(db, provider, label, createdAt = now(), id = randomUUID()) {
  const insert = db.prepare('INSERT INTO provider_accounts VALUES (?, ?, ?, ?)');
  // A private bridge can record player accounts, but its grants are a read-only view.
  const scoped = db.prepare("SELECT 1 FROM sqlite_temp_schema WHERE type = 'view' AND name = 'access_grants'").get();
  if (!isLocalProvider(provider) || scoped) {
    insert.run(id, provider, label, createdAt);
    return id;
  }
  db.exec('SAVEPOINT add_account');
  try {
    insert.run(id, provider, label, createdAt);
    db.prepare('INSERT INTO access_grants SELECT ?, id, ? FROM projects WHERE id = ?').run(id, now(), chatsId);
    db.exec('RELEASE add_account');
    return id;
  } catch (error) {
    db.exec('ROLLBACK TO add_account; RELEASE add_account');
    throw error;
  }
}

function addProject(db, name, instructions = '', createdAt = now(), updatedAt = createdAt, id = randomUUID()) {
  db.prepare('INSERT INTO projects VALUES (?, ?, ?, ?, ?)').run(id, name, instructions, createdAt, updatedAt);
  return id;
}

// A plain refusal: the caller asked for something it may not have or named it wrong. The mark tells it
// apart from a fault where the text itself is not shown.
const refusal = message => Object.assign(new Error(message), { refusal: true });
const ambiguousProject = 'Several projects match; use the project id.';

function matchGrantedProject(statement, selector, ...grants) {
  if (typeof selector !== 'string') return undefined;
  const name = selector.toLowerCase();
  const rows = statement.iterate ? statement.iterate(...grants) : statement.all(...grants);
  let match;
  let ambiguous = false;
  for (const row of rows) {
    if (row.id === selector) return row;
    if (row.name.toLowerCase() !== name) continue;
    if (match) ambiguous = true;
    match = row;
  }
  if (ambiguous) throw Object.assign(new Error(ambiguousProject), { expose: true });
  return match;
}

// Finds the project a person typed in a command. id is the value of --project-id and takes an ID only.
// A plain value is a name or an ID, and is refused when it is the name of one project and the ID of another.
// anyCase also finds a name typed in other letter case. optional returns undefined for a plain value that
// finds no single project, for callers with their own answer.
function typedProject(db, value, id, { anyCase = false, optional = false, accountId } = {}) {
  // The recall server may list only projects granted to its account.
  const scope = accountId === undefined ? '' :
    ' AND id IN (SELECT project_id FROM main.access_grants WHERE provider_account_id = ?)';
  const params = accountId === undefined ? [] : [accountId];
  const byId = db.prepare('SELECT id, name FROM projects WHERE id = ?' + scope);
  if (id !== undefined) {
    if (value !== undefined) throw new Error('Use a project name or --project-id, not both.');
    const project = byId.get(id, ...params);
    if (!project) throw refusal('Unknown project ID.');
    return project;
  }
  const other = byId.get(value, ...params);
  const named = anyCase
    ? db.prepare('SELECT id, name FROM projects WHERE 1' + scope).all(...params).filter(row => row.name.toLowerCase() === value.toLowerCase())
    : db.prepare('SELECT id, name FROM projects WHERE name = ?' + scope).all(value, ...params);
  const twin = other && named.find(row => row.id !== other.id);
  if (twin) {
    const mask = require('./matches').redactor();
    const [first, second] = [twin, other].map(project => `"${mask(project.name)}" (--project-id "${project.id}")`);
    throw new Error(`Two projects match: ${first} has that name and ${second} has that ID. Run the command again with one of these --project-id options instead of the plain value.`);
  }
  if (other) return other;
  if (named.length === 1) return named[0];
  if (optional) return undefined;
  throw refusal(named.length ? ambiguousProject : 'Unknown project.');
}

function grant(db, accountId, projectId) {
  db.prepare('INSERT INTO access_grants VALUES (?, ?, ?) ON CONFLICT DO NOTHING').run(accountId, projectId, now());
}

function requireGrant(db, accountId, projectId) {
  if (!db.prepare('SELECT 1 FROM access_grants WHERE provider_account_id = ? AND project_id IS ?').get(accountId, projectId)) {
    const who = db.prepare('SELECT label FROM provider_accounts WHERE id = ?').get(accountId);
    const label = who ? who.label : 'this account';
    const project = projectId ? db.prepare('SELECT name FROM projects WHERE id = ?').get(projectId) : null;
    // The command names the project by ID. Its name is only a label, masked like other saved text. A tool
    // masks the whole error too, which can hide the rest of a line, so the name comes after the command.
    throw refusal(projectId
      ? `Access denied. Run: spar grant "${label}" --project-id "${projectId}"\n"${label}" has no grant for project "${project ? require('./matches').redactor()(project.name) : projectId}".`
      : `Access denied: history without a project needs a global grant for "${label}". Run: spar grant "${label}" global`);
  }
}

function timestamp(value) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) throw new Error('Invalid date or timestamp.');
  return new Date(value).toISOString();
}

function checkRecallVersion(db) {
  if (currentVersion(db) !== schemaVersion) throw new Error('Hub schema changed. Please restart spar before recalling history.');
}

module.exports = { refusal, guardWrites, restarting, updating, currentVersion, schemaVersion, checkRecallVersion, chatsId, localProviders, isLocalProvider, withPrivateUmask, plainSqlite, sqlite, nodeRequired, isDefaultHubDir, isDefaultHubFile, openHub, openHubReadOnly, whenUnlocked, oneWait, backupDatabase, transaction, now, addAccount, addProject, accountByLabel, noAccount, projectByName, typedProject, grant, requireGrant, timestamp, matchGrantedProject, ambiguousProject };
