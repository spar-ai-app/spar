'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { openHub, addProject } = require('../lib/hub/store');

module.exports = function testSyncKeys(ok) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-sync-keys-'));
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const originalSpawn = cp.spawnSync;
  const players = require('../lib/players');
  const originalAcl = players.privateWindowsAcl;
  const systemRoot = process.env.SystemRoot;
  const moduleName = require.resolve('../lib/hub/sync-keystore');
  const originalModule = require.cache[moduleName];
  const keychain = fs.mkdirSync(path.join(temp, 'keychain'), { recursive: true });
  const item = device => path.join(keychain, device);
  const security = path.join(temp, 'security.js');
  fs.writeFileSync(security, String.raw`
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const path = require('node:path');
    const [keychain, command, ...args] = process.argv.slice(2);
    const item = device => path.join(keychain, device);
    if (command === '-i') {
      const match = /^add-generic-password -s spar-hub-sync-v1 -a ([a-f0-9]{32}) -w ([a-f0-9]{64})\n$/.exec(fs.readFileSync(0, 'utf8'));
      assert.ok(match, 'Expected the private Keychain input format.');
      fs.writeFileSync(item(match[1]), match[2]);
    } else {
      const device = args[3];
      assert.match(device, /^[a-f0-9]{32}$/);
      assert.deepEqual(args, ['-s', 'spar-hub-sync-v1', '-a', device, ...(command.startsWith('find') ? ['-w'] : [])]);
      if (command === 'find-generic-password') process.stdout.write(fs.readFileSync(item(device)));
      else {
        assert.equal(command, 'delete-generic-password');
        if (!fs.existsSync(item(device))) process.exitCode = 44;
        else if (fs.existsSync(item('refuse-' + device))) {
          process.stderr.write(fs.readFileSync(item(device)));
          process.exitCode = 1;
        } else fs.unlinkSync(item(device));
      }
    }
  `);
  let onlineOnly;
  let denial;
  try {
    cp.spawnSync = (file, args, options) => {
      if (file === '/usr/bin/security') {
        return originalSpawn(process.execPath, [security, keychain, ...args], options);
      }
      if (file === '/usr/bin/stat') {
        assert.deepEqual(args.slice(0, 2), ['-f', '%Xf']);
        return { status: 0, stdout: args[2] === onlineOnly ? '40000000' : '0' };
      }
      assert.equal(path.basename(file), 'powershell.exe');
      return { status: 0, stdout: 'protected:' + options.input };
    };
    players.privateWindowsAcl = () => {};
    process.env.SystemRoot = 'C:\\Windows';
    delete require.cache[moduleName];
    const { keystore } = require(moduleName);
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
    const keyFile = path.join(temp, 'online-only.key');
    const key = Buffer.alloc(32, 42);
    fs.writeFileSync(keyFile, key.toString('hex'), { mode: 0o600 });
    const { openSync: open, lstatSync: lstat, fstatSync: fstat } = fs;
    try {
      if (platform.value === 'win32') {
        // Simulate POSIX metadata while keeping the fixture on the host filesystem.
        const privateStat = stat => Object.defineProperties(stat, {
          uid: { value: 1, writable: true, configurable: true },
          mode: { value: fs.constants.S_IFREG | 0o600, writable: true, configurable: true }
        });
        process.getuid = () => 1;
        fs.lstatSync = (file, ...args) => {
          const stat = lstat(file, ...args);
          return file === keyFile ? privateStat(stat) : stat;
        };
        fs.fstatSync = (fd, ...args) => privateStat(fstat(fd, ...args));
      }
      onlineOnly = keyFile;
      fs.openSync = (file, flags, ...args) => {
        if (file === keyFile && flags !== 'wx') {
          assert.equal(flags, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
          if (denial) throw Object.assign(new Error('fixture online-only key'), { code: denial });
        }
        return open(file, flags, ...args);
      };
      const store = keystore(temp);
      const settings = { device: 'a'.repeat(32), key_file: keyFile };
      for (denial of ['EDEADLK', 'EPERM']) {
        assert.throws(() => store.get(settings), { code: 'dataless', errno: denial, downloadPending: true });
      }
      denial = undefined;
      assert.deepEqual(store.get(settings), key);
      const legacy = { device: 'b'.repeat(32), key_file: path.join(temp, 'never-written.key') };
      fs.writeFileSync(item(legacy.device), key.toString('hex'));
      assert.deepEqual(store.get(legacy), key);
      store.remove(legacy);
      assert.equal(fs.existsSync(item(legacy.device)), false);
      if (platform.value !== 'win32') {
        fs.chmodSync(keyFile, 0o644);
        assert.throws(() => store.get(settings), /private regular file/);
        fs.chmodSync(keyFile, 0o600);
      }
      store.remove(settings);
      assert.equal(fs.existsSync(keyFile), false);
      store.put(settings, key);
      assert.deepEqual(store.get(settings), key);
    } finally {
      fs.openSync = open;
      fs.lstatSync = lstat;
      fs.fstatSync = fstat;
      if (platform.value === 'win32') delete process.getuid;
      onlineOnly = undefined;
      Object.defineProperty(process, 'platform', platform);
    }
    ok('a macOS key file waits for download and retains private-file checks');

    for (const mode of ['darwin', 'win32', ...(platform.value === 'win32' ? [] : ['linux'])]) {
      const root = fs.mkdirSync(path.join(temp, mode), { recursive: true });
      const hub = path.join(root, 'hub');
      const keys = fs.mkdirSync(path.join(root, 'keys'), { recursive: true });
      const db = openHub(hub);
      const sync = require('../lib/hub/sync');
      Object.defineProperty(process, 'platform', { ...platform, value: mode });
      try {
        addProject(db, 'Willow Archive');
        addProject(db, 'Alder Archive');
        const store = keystore(hub);
        const setup = (name, options = {}) => {
          const folder = fs.mkdirSync(path.join(root, name), { recursive: true });
          const keyFile = mode === 'linux' ? path.join(keys, name + '.key') : undefined;
          sync.configure(db, folder, { keystore: store, keyFile, ...options });
          return sync.config(db);
        };
        const exists = ({ device, key_file }) => mode === 'darwin' ? fs.existsSync(item(device))
          : fs.existsSync(key_file ?? path.join(hub, 'sync-' + device + '.dpapi'));
        const tick = options => {
          // A simulated Keychain still publishes to the host's filesystem.
          if (platform.value === 'win32') Object.defineProperty(process, 'platform', platform);
          try { return sync.syncIfEnabled(db, store, options); }
          finally { Object.defineProperty(process, 'platform', { ...platform, value: mode }); }
        };
        const first = setup('willow');
        assert.equal(tick().waiting, undefined);
        if (mode === 'linux') {
          assert.throws(() => sync.configure(db, keys, {
            keystore: store, rotate: true, replace: true
          }), /contain a stored sync key file/);
          const original = fs.readFileSync(first.key_file);
          fs.writeFileSync(first.key_file, 'f'.repeat(64));
          assert.throws(() => store.remove({
            ...first, fingerprint: require(moduleName).fingerprint(Buffer.from(original.toString(), 'hex'))
          }), /key file changed/);
          fs.writeFileSync(first.key_file, original);
        }
        const keep = setup('alder', { rotate: true, replace: true, keepOldKey: true });
        assert.equal(tick().waiting, undefined);
        assert.ok(exists(first));
        const current = setup('birch', { rotate: true, replace: true });
        assert.ok(exists(keep), 'The old key stays until publication.');
        const visible = current.folder + '.offline';
        fs.renameSync(current.folder, visible);
        assert.equal(tick().waiting, 'shared folder unavailable');
        assert.ok(exists(keep));
        fs.renameSync(visible, current.folder);
        const originalLimit = sync.limits.changes;
        try {
          sync.limits.changes = 1;
          // An already expired budget allows one batch, regardless of how long it takes.
          assert.equal(tick({ deadline: -Infinity }).waiting, 'time budget reached');
          assert.equal(sync.config(db).seq, 1);
          assert.ok(exists(keep), 'A partial snapshot keeps the previous key.');
        } finally { sync.limits.changes = originalLimit; }
        if (mode === 'darwin') {
          fs.writeFileSync(item('refuse-' + keep.device), '');
          const message = tick().key_removal_errors[0];
          assert.match(message, new RegExp(keep.device));
          assert.ok(!message.includes(fs.readFileSync(item(keep.device), 'utf8')));
          assert.ok(exists(keep));
          fs.unlinkSync(item('refuse-' + keep.device));
        }
        assert.equal(tick().key_removal_errors, undefined);
        assert.equal(exists(keep), false);
        assert.ok(exists(first));
        assert.ok(exists(current));
        if (mode === 'win32') {
          const dpapi = path.join(hub, 'sync-' + current.device + '.dpapi');
          const saved = fs.readFileSync(dpapi);
          const cachedKey = store.get(current);
          fs.writeFileSync(dpapi, 'damaged');
          assert.throws(() => store.get(current), /Invalid stored sync key/);
          fs.rmSync(dpapi);
          assert.throws(() => store.get(current), /ENOENT/);
          fs.writeFileSync(dpapi, saved);
          assert.deepEqual(store.get(current), cachedKey);
        }
        // Exercise a hub that has an active identity from before selectors were tracked.
        db.prepare('DELETE FROM sync_settings WHERE key = ?').run('key:' + current.device);
        const oldBatch = path.join(sync.journal(first.folder, false), first.device, '1', '1.bin');
        const newBatch = path.join(sync.journal(current.folder, false), current.device, String(current.epoch), '1.bin');
        const oldBytes = fs.readFileSync(oldBatch);
        const newBytes = fs.readFileSync(newBatch);
        const legacyDpapi = path.join(hub, 'sync-' + 'a'.repeat(32) + '.dpapi');
        if (mode === 'win32') fs.writeFileSync(legacyDpapi, 'older protected key');
        if (mode === 'darwin') {
          fs.writeFileSync(item('refuse-' + first.device), '');
          const state = sync.leave(db, store);
          assert.equal(state.enabled, false);
          assert.match(state.key_removal_errors[0], /Keychain Access/);
          assert.equal(sync.config(db), undefined);
          assert.ok(exists(first));
          assert.equal(exists(current), false);
          fs.unlinkSync(item('refuse-' + first.device));
        }
        assert.deepEqual(sync.leave(db, store), { enabled: false });
        assert.deepEqual(sync.leave(db, store), { enabled: false });
        assert.equal(exists(first), false);
        assert.equal(exists(current), false);
        if (mode === 'win32') {
          assert.equal(fs.existsSync(legacyDpapi), false);
          assert.throws(() => store.get(current), /ENOENT/, 'DPAPI cache was cleared.');
        }
        assert.equal(db.prepare("SELECT name FROM projects WHERE name = 'Willow Archive'").get().name, 'Willow Archive');
        assert.deepEqual(fs.readFileSync(oldBatch), oldBytes);
        assert.deepEqual(fs.readFileSync(newBatch), newBytes);
        assert.throws(() => sync.setEnabled(db, true), /Initialize or join/);
        ok('sync leave and rotation clean up stored keys on ' + mode);
      } finally {
        Object.defineProperty(process, 'platform', platform);
        db.close();
      }
    }

    const sync = require('../lib/hub/sync');
    const { syncIfEnabled, compact } = sync;
    const previousHub = process.env.SPAR_HUB_DIR;
    process.env.SPAR_HUB_DIR = path.join(temp, 'codes');
    try {
      sync.compact = () => {};
      for (const [errors, status] of [[['A key was left behind.'], 2], [undefined, 0]]) {
        sync.syncIfEnabled = () => ({ key_removal_errors: errors });
        for (const command of ['now', 'compact']) {
          assert.equal(require('../lib/hub/cli').runHub(['hub', 'sync', command], () => {}), status, command);
        }
      }
    } finally {
      Object.assign(sync, { syncIfEnabled, compact });
      if (previousHub === undefined) delete process.env.SPAR_HUB_DIR;
      else process.env.SPAR_HUB_DIR = previousHub;
    }
    ok('sync now and compact exit 2 when a key could not be removed');

    const cli = (...args) => originalSpawn(process.execPath, [
      ...process.execArgv.filter(arg => arg === '--experimental-sqlite'),
      path.join(__dirname, '../bin/spar.js'), 'hub', 'sync', 'leave', ...args
    ], { encoding: 'utf8', env: { ...process.env, SPAR_HUB_DIR: path.join(temp, 'cli'), NO_COLOR: '1' } });
    const unconfirmed = cli();
    assert.equal(unconfirmed.status, 2);
    assert.match(unconfirmed.stdout + unconfirmed.stderr, /terminal or pass --yes/);
    assert.equal(fs.existsSync(path.join(temp, 'cli')), false);
    const confirmed = cli('--yes');
    assert.equal(confirmed.status, 0, confirmed.stdout + confirmed.stderr);
    assert.deepEqual(JSON.parse(confirmed.stdout), { enabled: false });
    ok('sync leave requires terminal confirmation or --yes');
  } finally {
    cp.spawnSync = originalSpawn;
    players.privateWindowsAcl = originalAcl;
    if (systemRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = systemRoot;
    if (originalModule) require.cache[moduleName] = originalModule;
    else delete require.cache[moduleName];
    fs.rmSync(temp, { recursive: true, force: true });
  }
};
