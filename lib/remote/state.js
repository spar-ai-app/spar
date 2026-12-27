'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { stripVTControlCharacters } = require('node:util');
const { randomUUID, createHash } = require('node:crypto');
const { openHub, transaction, now, addAccount, addProject, grant } = require('../hub/store');
const { createCheckpoint } = require('../hub/continuity');

const remoteApps = { Gemini: ['google'], ChatGPT: [], Claude: ['anthropic/claudeai', 'claude-code'] };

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

function privateFile(file, options, looks = 3) {
  let stat = fs.lstatSync(file, options);
  for (let look = 1; Number(stat.nlink) === 0 && look < looks; look++) stat = fs.lstatSync(file, options);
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
const clientAuthMethods = Object.freeze(['none', 'client_secret_basic', 'client_secret_post']);
const clientAuthMethod = client => client?.token_endpoint_auth_method ?? 'none';

function validClientAuth(client) {
  const method = client.token_endpoint_auth_method;
  if (method === undefined || method === 'none') return client.client_secret_hash === undefined;
  return clientAuthMethods.includes(method) && typeof client.client_secret_hash === 'string' &&
    /^[a-f0-9]{64}$/.test(client.client_secret_hash);
}

const date = value => typeof value === 'string' && Number.isFinite(Date.parse(value));

const maxRedirectUris = 10;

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
  const setupFile = path.join(root, 'private-setup.json');
  const privateClients = path.join(root, 'private-clients.json');
  const runsClients = path.join(root, 'runs-clients.json');
  // Private connector sign-ins: refresh token digests only, never raw tokens.
  const privateTokens = path.join(root, 'private-tokens.json');
  const tunnelFile = path.join(root, 'cloudflared.yml');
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

  function validClients(clients) {
    return Array.isArray(clients) && clients.length <= 100 &&
      new Set(clients.map(client => client?.id)).size === clients.length &&
      clients.every(client => clientId(client?.id) && clientName(client.name) && validClientAuth(client) &&
        date(client.created) && (client.last_used === null || date(client.last_used)) &&
        (client.images === undefined || typeof client.images === 'boolean') &&
        (client.tools_seen === undefined || (typeof client.tools_seen === 'string' && /^[a-f0-9]{16,64}$/.test(client.tools_seen))) &&
        (client.tools_seen_at === undefined || date(client.tools_seen_at)) &&
        (client.initializedApp === undefined || typeof client.initializedApp === 'string' && Object.hasOwn(remoteApps, client.initializedApp)) &&
        (client.image_usage === undefined || (client.image_usage &&
          typeof client.image_usage.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(client.image_usage.day) &&
          Number.isSafeInteger(client.image_usage.count) && client.image_usage.count >= 0)) &&
        typeof client.approved === 'boolean' && typeof client.revoked === 'boolean' &&
        Array.isArray(client.redirects) && client.redirects.length >= 1 && client.redirects.length <= maxRedirectUris &&
        client.redirects.every(validRedirect));
  }

  function config({ allowMissing = false, mode } = {}) {
    checkRoot();
    const data = read(configFile);
    if (data === undefined && allowMissing) return { port: 8787, clients: [] };
    if (!data || data.version !== 1 || !portNumber(data.port) || !data.port ||
        data.default_mode !== 'LOCAL' || data.private_enabled !== false ||
        !validClients(data.clients)) {
      throw new Error('Remote configuration is missing or invalid. Run spar remote init to initialize it.');
    }
    if (mode === 'PRIVATE' || mode === 'RUNS') {
      const clients = read(mode === 'RUNS' ? runsClients : privateClients) ?? [];
      if (!validClients(clients)) throw new Error('Private remote registrations are invalid.');
      return { ...data, clients };
    }
    return data;
  }

  // Where a PID means something: this computer and, on Linux, this PID namespace, which a
  // container does not share.
  function pidScope() {
    let namespace = '';
    try { namespace = fs.readlinkSync('/proc/self/ns/pid'); } catch { /* not Linux, or no /proc */ }
    return [os.hostname(), process.platform, namespace].join(' ');
  }

  // A lock is a folder with a record of its owner: the PID, where that PID means something, and
  // a token made for this one acquisition. The holder is the process whose record is in it.
  function lockOwner(file) {
    try {
      const record = JSON.parse(fs.readFileSync(path.join(file, 'owner'), 'utf8'));
      if (Number.isSafeInteger(record?.pid) && record.pid > 0 && typeof record.host === 'string' &&
          typeof record.token === 'string') return record;
    } catch { /* missing, unreadable or half written: no holder spar can name */ }
  }

  // Clears a lock only when its record names a process on this computer that has ended. Every
  // other lock stays, because its holder may be alive: no record (age proves nothing), another
  // computer, a PID that is running or cannot be checked. Returns '' once the lock is cleared,
  // or what to tell the owner about a lock that stays.
  function clearEnded(file) {
    const byHand = ' If no spar remote command is running, delete that folder and retry.';
    const record = lockOwner(file);
    if (!record) return ' The lock ' + file + ' does not say which process holds it, so spar leaves it in place.' + byHand;
    if (record.host !== pidScope()) {
      return ' The lock ' + file + ' was taken on another computer or in a container, where spar cannot check its holder.' + byHand;
    }
    try {
      process.kill(record.pid, 0);
      return ' Process ' + record.pid + ' holds the lock ' + file + '. If that process is not spar, delete that folder and retry.';
    } catch (error) {
      if (error.code !== 'ESRCH') return ' The lock ' + file + ' belongs to process ' + record.pid + ', which spar cannot check.' + byHand;
    }
    const ended = ' The holder of the lock ' + file + ' has ended, but spar could not clear it';
    // One process clears at a time.
    const clearing = file + '.clearing';
    try { fs.mkdirSync(clearing, { mode: 0o700 }); }
    catch { return ended + ' while ' + clearing + ' exists.' + byHand.replace('that folder', 'both folders'); }
    try {
      // Look again right before removing anything: the lock may have changed hands since its
      // record was read, and the new holder is alive.
      if (lockOwner(file)?.token !== record.token) return '';
      // Moved aside in one step, record and all: a removal that fails part-way must never leave
      // the lock folder in place without its record, which nothing could clear again.
      fs.renameSync(file, path.join(clearing, 'stale'));
      return '';
    } catch (error) {
      return ended + ' (' + error.code + ').' + byHand;
    } finally { fs.rmSync(clearing, { recursive: true, force: true, maxRetries: 5, retryDelay: 10 }); }
  }

  function acquire(name) {
    checkRoot();
    const file = path.join(root, name + '.lock');
    const busy = detail => Object.assign(new Error('Another remote operation is in progress.' + detail), { code: 'REMOTE_BUSY' });
    const take = () => {
      try { fs.mkdirSync(file, { mode: 0o700 }); return true; }
      catch (error) { if (error.code === 'EEXIST') return false; throw error; }
    };
    if (!take()) {
      const detail = clearEnded(file);
      if (!take()) throw busy(detail);
    }
    const owner = path.join(file, 'owner');
    const token = randomUUID();
    let fd;
    // Exclusive, so this never signs over the record of another holder. That can only be there
    // if the folder was removed and taken again since the line above.
    try { fd = fs.openSync(owner, 'wx', 0o600); }
    catch (error) {
      if (error.code === 'EEXIST' || error.code === 'ENOENT') throw busy('');
      try { fs.rmdirSync(file); } catch { /* not empty, so not this process's to remove */ }
      throw error;
    }
    try {
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, host: pidScope(), token }));
      fs.closeSync(fd);
    } catch (error) {
      try { fs.closeSync(fd); } catch { /* already closed */ }
      fs.rmSync(file, { recursive: true, force: true });
      throw error;
    }
    // Releases only this acquisition. A folder that now holds another record belongs to its owner.
    return () => {
      if (lockOwner(file)?.token !== token) return;
      // Moved aside first, for the same reason as in clearEnded, then removed.
      let gone = file + '.released.' + token;
      try { fs.renameSync(file, gone); } catch { gone = file; }
      fs.rmSync(gone, { recursive: true, force: true, maxRetries: 5, retryDelay: 10 });
    };
  }

  function lock(work, name = 'operation') {
    const release = acquire(name);
    try { return work(); }
    finally { release(); }
  }

  async function lockAsync(work, name) {
    const release = acquire(name);
    try { return await work(); }
    finally { release(); }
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
    const stat = privateFile(file, { bigint: true }, 1);
    return { dev: String(stat.dev), ino: String(stat.ino) };
  }

  function checkSynthetic(dir, identity) {
    const actual = syntheticIdentity(dir);
    if (actual.dev !== identity.dev || actual.ino !== identity.ino) {
      throw new Error('The synthetic hub database changed.');
    }
  }

  function openSynthetic(dir, create = false, hubOptions = {}) {
    if (syntheticLocation() !== dir) throw new Error('The synthetic hub location changed.');
    const marker = path.join(dir, 'synthetic.json');
    let identity = read(marker);
    if (!identity) {
      if (!create || (missing(() => fs.readdirSync(dir)) || []).length) {
        throw new Error('Choose an empty synthetic hub directory.');
      }
      const db = openHub(dir, { ...hubOptions, synthetic: true });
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
    const db = openHub(dir, { ...hubOptions, synthetic: true });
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
    if (!data || !['LOCAL', 'SYNTHETIC', 'PRIVATE', 'RUNS'].includes(data.mode) ||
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

  function realLocation() {
    checkRoot();
    const dir = resolveLocation(path.resolve(realRoots.at(-1)));
    if (overlaps(dir, resolveLocation(root)) || overlaps(dir, syntheticLocation())) {
      throw new Error('Private hub storage must be separate from synthetic and remote configuration.');
    }
    return dir;
  }

  function realIdentity(dir) {
    if (realLocation() !== dir) throw new Error('The private hub location changed.');
    if (missing(() => fs.lstatSync(path.join(dir, 'synthetic.json')))) throw new Error('Choose the real hub.');
    const stat = privateFile(path.join(dir, 'spar.db'), { bigint: true }, 1);
    return { dev: String(stat.dev), ino: String(stat.ino) };
  }

  function openPrivate(dir, project, checkpointWrite, scoped = false, allProjects = false, hubOptions = {}) {
    const identity = realIdentity(dir);
    const db = openHub(dir, { ...hubOptions, busyTimeout: 250 });
    try {
      require('../hub/runs').initialize(db);
      if (!allProjects && !db.prepare('SELECT 1 FROM projects WHERE id = ?').get(project)) {
        throw new Error('The selected project is missing. Reset and run spar remote setup.');
      }
      db.exec(`CREATE TABLE IF NOT EXISTS remote_checkpoint_grants (
        account_id TEXT NOT NULL REFERENCES provider_accounts(id),
        project_id TEXT NOT NULL REFERENCES projects(id), PRIMARY KEY(account_id, project_id)
      )`);
      if (scoped) {
        // Apply the owner's selection before continuity queries check client grants.
        db.exec(`CREATE TEMP TABLE remote_selection (project TEXT, checkpoint_write INTEGER, all_projects INTEGER);
          CREATE TEMP VIEW access_grants AS SELECT g.* FROM main.access_grants g
            JOIN remote_selection s ON s.all_projects = 1 OR s.project = g.project_id;
          CREATE TEMP VIEW connector_permissions AS SELECT g.* FROM main.connector_permissions g
            JOIN remote_selection s ON s.all_projects = 1 OR s.project = g.project_id;
          CREATE TEMP VIEW remote_checkpoint_grants AS SELECT g.* FROM main.remote_checkpoint_grants g
            JOIN remote_selection s ON (s.all_projects = 1 OR s.project = g.project_id) AND s.checkpoint_write = 1;`);
        db.prepare('INSERT INTO remote_selection VALUES (?, ?, ?)').run(project ?? null, Number(checkpointWrite), Number(allProjects));
      }
      return { db, identity };
    } catch (error) {
      db.close();
      throw error;
    }
  }

  function auditReader() {
    let identity;
    let offset = 0;
    return () => {
      checkRoot();
      // bigint keeps neighbouring Windows file IDs apart.
      const stat = missing(() => privateFile(auditFile, { bigint: true }));
      if (!stat) { identity = ''; return []; }
      const current = stat.dev + ':' + stat.ino, length = Number(stat.size);
      if (identity === undefined) offset = length;
      else if (current !== identity || offset > length) offset = 0;
      identity = current;
      const size = Math.min(length - offset, 64 * 1024);
      if (size <= 0) return [];
      const fd = fs.openSync(auditFile, 'r');
      const bytes = Buffer.alloc(size);
      try {
        const count = fs.readSync(fd, bytes, 0, size, offset);
        const end = bytes.lastIndexOf(10, count - 1);
        if (end < 0) {
          if (size === 64 * 1024) offset += count;
          return [];
        }
        offset += end + 1;
        return bytes.subarray(0, end).toString('utf8').split('\n').flatMap(line => {
          try { return [JSON.parse(line)]; } catch { return []; }
        });
      } finally { fs.closeSync(fd); }
    };
  }

  return {
    init, lock, lockAsync, config, state, audit, pending, auditReader, realLocation, realIdentity, openPrivate,
    setup: () => { checkRoot(); return read(setupFile); },
    saveSetup: data => save(setupFile, data),
    tunnelFile,
    readTunnel: () => missing(() => { privateFile(tunnelFile); return fs.readFileSync(tunnelFile, 'utf8'); }),
    // Remember a fingerprint of the cloudflared config SPAR wrote, so reset never deletes a file it did not create.
    writeTunnel: data => {
      save(tunnelFile, data);
      const setup = read(setupFile) || {};
      save(setupFile, { ...setup, tunnelSha256: createHash('sha256').update(fs.readFileSync(tunnelFile)).digest('hex') });
    },
    resetSetup: () => {
      const setup = missing(() => read(setupFile));
      const current = missing(() => fs.readFileSync(tunnelFile));
      if (current !== undefined) {
        const owned = setup && setup.tunnelSha256 === createHash('sha256').update(current).digest('hex');
        if (owned) fs.unlinkSync(tunnelFile);
        else console.log('Left ' + require('../clean').clean(tunnelFile) + ' in place: SPAR did not write its current contents.');
      }
      missing(() => fs.unlinkSync(setupFile));
      missing(() => fs.unlinkSync(privateClients));
      missing(() => fs.unlinkSync(privateTokens));
      // Approved quick-tunnel connections are remote setup too. Their project grants stay in the hub
      // until the owner removes them with spar runs ungrant, but no client can use them again.
      missing(() => fs.unlinkSync(runsClients));
    },
    hasRunsClients: () => { checkRoot(); return missing(() => fs.lstatSync(runsClients)) !== undefined; },
    savePending: (run, requests) => save(pendingFile, { run, requests }), syntheticLocation, openSynthetic, checkSynthetic,
    saveConfig: (data, mode) => mode === 'RUNS' ? save(runsClients, data.clients) : mode === 'PRIVATE' ? save(privateClients, data.clients) : save(configFile, data),
    saveState: data => save(stateFile, data),
    tokens: () => { checkRoot(); return read(privateTokens); },
    saveTokens: data => { checkRoot(); save(privateTokens, data); },
    // Deletes every saved sign-in of one client. Only for use while no bridge runs: a running bridge is the
    // only writer of this file and drops a revoked client's sign-ins itself.
    removeTokens: id => {
      checkRoot();
      const data = read(privateTokens);
      if (!Array.isArray(data?.families)) return;
      const families = data.families.filter(family => family?.client_id !== id);
      if (families.length !== data.families.length) save(privateTokens, { ...data, families });
    },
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

module.exports = { remoteApps, storage, portNumber, maxRedirectUris, validRedirect, clientName, displayClientString, clientAuthMethods, clientAuthMethod };
