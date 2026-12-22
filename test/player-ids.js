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
      assert.equal(warnings.length, Number(storage === 'wrong' || profiles === 'wrong'), label);
      for (const message of warnings) assert.ok(!message.includes(home), message);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  }
}

// A readable registry with loose permissions only blocks doctor if it has an account.
for (const [storage, profiles, mark] of [
  ['file', 'absent', '✗'],
  ['file link', 'absent', '✗'],
  ['folder link', 'absent', '✗'],
  ['private', 'file', '✗'],
  ['private', 'file link', '✗'],
  ['private', 'folder link', '✗'],
  ['unreadable', 'absent', '✗'],
  ['private', 'unreadable', '✗'],
  ['absent', 'absent', undefined],
  ['private', 'absent', undefined],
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
      assert.throws(() => fs.readdirSync(denied), { code: /^(EACCES|EPERM)$/ });
    }
    const env = { ...process.env, PATH: path.join(__dirname, 'fakes/bin') + path.delimiter + process.env.PATH,
      FAKE_STATE: home, NO_COLOR: '1', SPAR_MANAGED_PATHS: '' };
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
