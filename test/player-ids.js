'use strict';
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const players = require('../lib/players');
const windows = process.platform === 'win32';
const builtins = ['claude', 'gemini', 'codex'];
const named = [...builtins, 'codex@work'];
const refuse = 'refuse';

// 2b6aaa0b. A dash means the parent is missing, so the child cannot exist.
// .spar      profiles    empty/absent registry, with a registered profile
const table = [
  ['absent',  'absent',  builtins, '-'],
  ['absent',  'private', '-',      '-'],
  ['absent',  'wrong',   '-',      '-'],
  ['private', 'absent',  builtins, '-'],
  ['private', 'private', builtins, named],
  ['private', 'wrong',   refuse,   refuse],
  ['wrong',   'absent',  builtins, '-'],
  ['wrong',   'private', refuse,   refuse],
  ['wrong',   'wrong',   refuse,   refuse],
];

function folder(dir, state) {
  if (state === 'absent') return;
  if (windows) {
    players.privateWindowsStorage(dir);
    if (state === 'wrong') execFileSync('icacls', [dir, '/grant', '*S-1-1-0:(RX)']);
    players.clearWindowsAclCacheForTest();
  } else {
    fs.mkdirSync(dir);
    fs.chmodSync(dir, state === 'wrong' ? 0o777 : 0o700);
  }
}

for (const [storage, profiles, empty, registered] of table) {
  for (const [index, expected] of [empty, registered].entries()) {
    if (expected === '-') continue;
    const label = [storage, profiles, index ? 'registered' : 'empty'].join('/');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-ids-'));
    process.env.HOME = process.env.USERPROFILE = home;
    const root = path.join(home, '.spar');
    const dir = path.join(root, 'profiles');
    try {
      folder(root, storage);
      folder(dir, profiles);
      if (index) folder(path.join(dir, 'codex-work'), 'private');
      if (storage === 'wrong' && profiles === 'private' && index) {
        const image = spawnSync(process.execPath, [path.join(__dirname, '../bin/spar.js'), 'image', 'test', '--player', 'codex@work'], { encoding: 'utf8' });
        assert.match(image.stderr, /codex@work is unavailable/);
        assert.ok(!image.stderr.includes(home), image.stderr);
      }
      let result, error;
      try { result = players.playerIds(); }
      catch (e) { error = e; result = refuse; }
      assert.deepStrictEqual(result, expected, label);
      if (error) {
        assert.match(error.message, /must be private|must not be writable|private Windows ACL/);
        assert.ok(!error.message.includes(home), error.message);
      }
      const warnings = [];
      assert.deepStrictEqual(players.listedPlayerIds(message => warnings.push(message)), error ? builtins : expected);
      assert.equal(warnings.length, Number(expected === refuse), label);
      for (const message of warnings) assert.ok(!message.includes(home), message);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  }
}

// A denied first probe is conclusive even if a second probe would find no accounts.
for (const code of ['EACCES', 'EPERM']) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-denied-'));
  process.env.HOME = process.env.USERPROFILE = home;
  const dir = path.join(home, '.spar', 'profiles');
  const lstat = fs.lstatSync;
  const warnings = [];
  try {
    fs.lstatSync = (file, ...args) => {
      if (file === dir) {
        fs.lstatSync = lstat;
        throw Object.assign(new Error(code), { code });
      }
      return lstat(file, ...args);
    };
    const ids = players.listedPlayerIds(line => warnings.push(line), undefined, assert.fail);
    assert.deepStrictEqual(ids, builtins);
    assert.equal(warnings.length, 1);
  } finally {
    fs.lstatSync = lstat;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

// A readable registry with loose permissions only blocks doctor if it has an account.
for (const [storage, profiles, mark] of [
  ['file', 'absent', '✗'],
  ['file link', 'absent', '✗'],
  ['folder link', 'absent', undefined],
  ['folder link', 'private', '✗'],
  ['private', 'file', '✗'],
  ['private', 'file link', '✗'],
  ['private', 'folder link', '✗'],
  ['unreadable', 'absent', windows ? undefined : '✗'],
  ['private', 'unreadable', '✗'],
  ['absent', 'absent', undefined],
  ['private', 'absent', undefined],
  ['wrong', 'absent', undefined],
  ['wrong', 'private', '!'],
  ['private', 'empty', '!'],
  ['private', 'unrelated', '!'],
  ['private', 'account', '✗'],
]) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-doctor-'));
  process.env.HOME = process.env.USERPROFILE = home;
  const root = path.join(home, '.spar');
  const dir = path.join(root, 'profiles');
  const target = path.join(home, 'target');
  const denied = storage === 'unreadable' ? root : profiles === 'unreadable' ? dir : null;
  try {
    for (const [file, state] of [[root, storage], [dir, profiles]]) {
      if (state === 'file') fs.writeFileSync(file, '');
      else if (state === 'file link') {
        fs.writeFileSync(target, '');
        fs.symlinkSync(target, file, 'file');
      } else if (state === 'folder link') {
        fs.mkdirSync(target);
        fs.symlinkSync(target, file, 'junction');
      } else folder(file, ['absent', 'private'].includes(state) ? state : 'wrong');
    }
    if (profiles === 'unrelated') {
      fs.mkdirSync(path.join(dir, 'other'));
      fs.writeFileSync(path.join(dir, 'claude-work'), '');
    }
    if (profiles === 'account') fs.mkdirSync(path.join(dir, 'codex-work'));
    if (denied) {
      if (windows) execFileSync('icacls', [denied, '/deny', '*S-1-1-0:(RD)']);
      else fs.chmodSync(denied, 0);
      if (windows && denied === root) assert.throws(() => fs.lstatSync(dir), { code: 'ENOENT' });
      assert.throws(() => fs.readdirSync(denied), { code: /^(EACCES|EPERM)$/ });
    }
    const env = { ...process.env, PATH: path.join(__dirname, 'fakes/bin') + path.delimiter + process.env.PATH,
      FAKE_STATE: home, NO_COLOR: '1', SPAR_MANAGED_PATHS: '' };
    if (!windows && (storage === 'file' || (storage === 'private' && ['absent', 'account'].includes(profiles)))) {
      const injected = spawnSync(process.execPath, ['-e', `
        const fs = require('fs'), path = require('path');
        const { lstatSync, realpathSync } = fs;
        if (process.env.FAKE_FILE) {
          fs.lstatSync = (file, ...args) => {
            if (file === path.join(process.env.HOME, '.spar', 'profiles')) throw Object.assign(new Error(), { code: 'ENOENT' });
            return lstatSync(file, ...args);
          };
        } else {
          fs.realpathSync = (file, ...args) => {
            if (file === process.env.HOME) throw new Error('unknown home error');
            return realpathSync(file, ...args);
          };
        }
        require(process.argv[1]);
      `, path.join(__dirname, '../bin/spar.js'), 'doctor'], { env: { ...env, FAKE_FILE: storage === 'file' ? '1' : '' }, encoding: 'utf8' });
      const blocked = storage === 'file' || profiles === 'account';
      assert.equal(injected.status, Number(blocked), injected.stderr);
      assert.match(injected.stderr, blocked ? /^  ✗ .*(?:[.]spar|named player folders)/m : /^  ! .*named player folders/m, injected.stderr);
    }
    const doc = spawnSync(process.execPath, [path.join(__dirname, '../bin/spar.js'), 'doctor'], { env, encoding: 'utf8' });
    const diagnostic = doc.stderr.match(/^  ([!✗]) .*?(?:\.spar|Cannot check named player folders)/m);
    assert.deepStrictEqual([doc.status, diagnostic?.[1]], [mark === '✗' ? 1 : 0, mark], storage + '/' + profiles + '\n' + doc.stderr);
  } finally {
    if (denied) {
      if (windows) execFileSync('icacls', [denied, '/remove:d', '*S-1-1-0']);
      else fs.chmodSync(denied, 0o700);
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
}

// Without profiles each reader checks its own storage. A refused registry blocks all three.
if (!windows) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-list-'));
  try {
    const listing = spawnSync(process.execPath, ['-r', require.resolve('./fakes/local-cli'), '-e', `
      const fs = require('fs'), path = require('path');
      const root = path.join(process.env.HOME, '.spar');
      require('./lib/api-keys').add('local', 'pond', 'fixture-secret', {
        url: 'http://127.0.0.1:1/v1', model: 'pond', displayName: 'Pond', contextTokens: 4096,
      });
      const latest = { observedAt: Date.now(), read_at: new Date().toISOString(), windows: [{ name: 'primary', used: 42 }] };
      fs.writeFileSync(path.join(root, 'usage.json'), JSON.stringify({ codex: { latest } }), { mode: 0o600 });
      const match = require('./lib/active').registerMatch(['codex']);
      fs.chmodSync(root, 0o770);
      const { runPlayers } = require('./lib/players');
      runPlayers(['list'], console.error).then(async () => {
        fs.chmodSync(root, 0o700);
        await runPlayers(['list'], console.log);
        fs.mkdirSync(path.join(root, 'profiles'));
        fs.chmodSync(path.join(root, 'profiles'), 0o770);
        await runPlayers(['list'], line => console.error('refused ' + line));
      }).finally(() => match.release());
    `], { cwd: path.join(__dirname, '..'), encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home,
      FAKE_STATE: home, SPAR_TEST_DISABLE_API_KEYCHAIN: '1', PATH: path.join(__dirname, 'fakes/bin') + path.delimiter + process.env.PATH } });
    assert.equal(listing.status, 0, listing.stderr);
    assert.doesNotMatch(listing.stderr, /must not be writable/);
    assert.match(listing.stderr, /Active matches: unavailable/);
    assert.match(listing.stderr, /Cannot check local players/);
    assert.doesNotMatch(listing.stderr, /primary 42%|local:pond/);
    assert.doesNotMatch(listing.stdout, /must not be writable/);
    assert.match(listing.stderr, /^refused .*must be private.*chmod 700/m);
    assert.doesNotMatch(listing.stderr, /^refused .*(Active matches|primary 42%|local:pond|Cannot check local players)/m);
    assert.match(listing.stdout, /Active matches: 1 \(Codex\)/);
    assert.match(listing.stdout, /^codex .*usage primary 42% used/m);
    assert.match(listing.stdout, /^local:pond \| Pond /m);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}

for (const step of ['home', 'profiles', 'listing']) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-vanish-'));
  process.env.HOME = process.env.USERPROFILE = home;
  const root = path.join(home, '.spar');
  const dir = path.join(root, 'profiles');
  try {
    folder(root, 'private');
    folder(dir, 'private');
    for (const args of [['players', 'list'], ['doctor']]) {
      const result = spawnSync(process.execPath, ['-r', require.resolve('./fakes/vanishing-profiles'),
        path.join(__dirname, '../bin/spar.js'), ...args], { encoding: 'utf8', env: { ...process.env,
        SPAR_TEST_VANISH: step, FAKE_STATE: home, NO_COLOR: '1', SPAR_MANAGED_PATHS: '',
        PATH: path.join(__dirname, 'fakes/bin') + path.delimiter + process.env.PATH } });
      const label = args.join(' ') + '/' + step + '\n' + result.stderr;
      assert.match(result.stderr, /Cannot check named player folders/, label);
      assert.equal(result.status, Number(args[0] === 'doctor'), label);
      assert.match(result.stderr, /"failed":true/, label);
      if (args[0] === 'doctor') assert.match(result.stderr, /codex usage:/, label);
      else assert.match(result.stderr, /"failed":true,"reads":\[\]/, label);
    }
    // Force doctor to recheck a readable but insecure directory.
    fs.rmdirSync(dir);
    folder(dir, 'wrong');
    const restore = require('./fakes/vanishing-profiles')(step, true);
    const warnings = [];
    try { players.listedPlayerIds(message => warnings.push(message), undefined, assert.fail); }
    finally { assert.strictEqual(restore().failed, true); }
    assert.equal(warnings.length, 1);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}
