const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'gemwin-'));
const home = path.join(root, 'home');
fs.mkdirSync(home, { recursive: true });
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.SystemRoot = 'C:\\Windows';
Object.defineProperty(process, 'platform', { value: 'win32' });

const extra = new Map();
const noUser = new Set();
const foreign = new Set();
const username = os.userInfo().username;
const account = 'fixture\\' + username;
const SID = 'S-1-15-3-1024-132000074-4282653157-1538399343-3756252210-1772340707-3911835171-3004464742-3244162316';

function listing(p) {
  const entries = [];
  if (!noUser.has(p)) entries.push(account + ':(OI)(CI)(F)');
  entries.push('NT AUTHORITY\\SYSTEM:(OI)(CI)(F)');
  entries.push('BUILTIN\\Administrators:(OI)(CI)(F)');
  for (const e of extra.get(p) || []) entries.push(e);
  const lines = [p + ' ' + entries[0]];
  for (const e of entries.slice(1)) lines.push(' ' + e);
  lines.push('');
  lines.push('Successfully processed 1 files; Failed processing 0 files');
  return lines.join('\r\n') + '\r\n';
}

require('node:child_process').spawnSync = function spawnSyncMock(file, args, options) {
  const exe = path.win32.basename(String(file));
  args = args || [];
  options = options || {};
  if (exe === 'whoami.exe') {
    return { status: 0, stdout: 'fixture\\' + username + '\r\n', stderr: '' };
  }
  if (exe === 'icacls.exe') {
    if (args.length > 1) return { status: 0, stdout: '', stderr: '' };
    return { status: 0, stdout: listing(args[0]), stderr: '' };
  }
  if (exe === 'powershell.exe') {
    const entry = options.env && options.env.SPAR_ACL_ENTRY;
    if (entry !== undefined && (foreign.has(entry) || foreign.has('*'))) {
      return { status: 3, stdout: '', stderr: '' };
    }
    return { status: 0, stdout: '', stderr: '' };
  }
  return { status: 0, stdout: '', stderr: '' };
};

const { privateWindowsAcl, clearWindowsAclCacheForTest } = require('../../lib/players');
const { geminiDataDir, geminiPrivateDirectory } = require('../../lib/connector-gemini');

try {
  let counter = 0;
  function makeFolder() {
    const dir = path.join(root, 'dir-' + (++counter));
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }
  function reset() {
    clearWindowsAclCacheForTest();
    extra.clear();
    noUser.clear();
    foreign.clear();
  }
  function assertRefused(fn, reason) {
    let err;
    try {
      fn();
    } catch (e) {
      err = e;
    }
    assert.ok(err, 'expected refusal');
    assert.equal(err.code, 'SPAR_PRIVATE_ACL');
    if (reason !== undefined) assert.equal(err.aclReason, reason);
    return err;
  }

  // 1. Sandbox traverse entries pass with the option.
  for (const rights of ['S,X', 'X', 'S']) {
    reset();
    const dir = makeFolder();
    extra.set(dir, [SID + ':(' + rights + ')']);
    assert.doesNotThrow(() => privateWindowsAcl(dir, false, { allowSandboxTraverse: true }));
  }

  // 2. Without the option the same folder is refused with grant details.
  {
    reset();
    const dir = makeFolder();
    extra.set(dir, [SID + ':(S,X)']);
    const err = assertRefused(() => privateWindowsAcl(dir, false), 'other account has access');
    assert.deepEqual(err.grant, { name: SID, flags: '', permissions: 'S,X' });
  }

  // 3. Created folders are not skipped.
  {
    reset();
    const dir = makeFolder();
    extra.set(dir, [SID + ':(S,X)']);
    assertRefused(() => privateWindowsAcl(dir, true, { allowSandboxTraverse: true }));
  }

  // 4. Inherited / propagated flags refuse.
  for (const flag of ['(I)', '(OI)', '(CI)', '(IO)', '(NP)']) {
    reset();
    const dir = makeFolder();
    extra.set(dir, [SID + ':' + flag + '(S,X)']);
    assertRefused(() => privateWindowsAcl(dir, false, { allowSandboxTraverse: true }));
  }

  // 5. Rights other than only S and X refuse.
  for (const rights of ['R', 'RX', 'W', 'M', 'F', 'S,X,RA', 'S,X,RD', 'GR', 'GE']) {
    reset();
    const dir = makeFolder();
    extra.set(dir, [SID + ':(' + rights + ')']);
    assertRefused(() => privateWindowsAcl(dir, false, { allowSandboxTraverse: true }));
  }

  // 6. Non-matching names refuse.
  const badNames = [
    'S-1-15-2-1',
    'S-1-15-3-1',
    SID.slice(0, SID.lastIndexOf('-')),
    SID + '-1',
    '*' + SID,
    SID.toLowerCase(),
    'PC\\' + SID,
    'Everyone',
    'BUILTIN\\Users',
  ];
  for (const name of badNames) {
    reset();
    const dir = makeFolder();
    extra.set(dir, [name + ':(S,X)']);
    assertRefused(() => privateWindowsAcl(dir, false, { allowSandboxTraverse: true }));
  }

  // 7. File and symlink paths refuse.
  {
    reset();
    const file = path.join(root, 'file-' + (++counter));
    fs.writeFileSync(file, 'x');
    extra.set(file, [SID + ':(S,X)']);
    assertRefused(() => privateWindowsAcl(file, false, { allowSandboxTraverse: true }));
  }
  {
    reset();
    const target = makeFolder();
    const link = path.join(root, 'link-' + (++counter));
    try {
      fs.symlinkSync(target, link, 'junction');
    } catch (e) {
      if (e && e.code === 'EPERM') {
        // Skip only this case.
      } else {
        throw e;
      }
    }
    if (fs.existsSync(link)) {
      extra.set(link, [SID + ':(S,X)']);
      assertRefused(() => privateWindowsAcl(link, false, { allowSandboxTraverse: true }));
    }
  }

  // 8. Skipped entry never counts as the user's own entry.
  {
    reset();
    const dir = makeFolder();
    noUser.add(dir);
    extra.set(dir, [SID + ':(S,X)']);
    assertRefused(() => privateWindowsAcl(dir, false, { allowSandboxTraverse: true }), 'current user has no access');
  }

  // 9. Foreign owner refuses even with trustedOwner and the option.
  {
    reset();
    const dir = makeFolder();
    extra.set(dir, [SID + ':(S,X)']);
    foreign.add('*');
    foreign.add(account);
    foreign.add(SID);
    foreign.add('NT AUTHORITY\\SYSTEM');
    foreign.add('BUILTIN\\Administrators');
    foreign.add(account + ':(OI)(CI)(F)');
    foreign.add(SID + ':(S,X)');
    assertRefused(() => privateWindowsAcl(dir, false, { allowSandboxTraverse: true, trustedOwner: true }));
  }

  // 10. Cache direction.
  {
    reset();
    const dir = makeFolder();
    extra.set(dir, [SID + ':(S,X)']);
    assert.doesNotThrow(() => privateWindowsAcl(dir, false, { allowSandboxTraverse: true }));
    assertRefused(() => privateWindowsAcl(dir, false), 'other account has access');
  }
  {
    clearWindowsAclCacheForTest();
    const dir = makeFolder();
    assert.doesNotThrow(() => privateWindowsAcl(dir, false));
    extra.set(dir, [SID + ':(S,X)']);
    // Strict pass was cached before the entry appeared in this fixture
    // variant; use a fresh folder for the strict-then-option direction
    // as specified (strict pass, then call with the option passes).
    clearWindowsAclCacheForTest();
    const dir2 = makeFolder();
    assert.doesNotThrow(() => privateWindowsAcl(dir2, false));
    assert.doesNotThrow(() => privateWindowsAcl(dir2, false, { allowSandboxTraverse: true }));
  }

  // 11. Gemini entry points.
  {
    reset();
    const spar = path.join(home, '.spar');
    fs.mkdirSync(spar, { recursive: true });
    extra.set(spar, [SID + ':(S,X)']);
    assert.equal(geminiDataDir(), spar);

    clearWindowsAclCacheForTest();
    extra.clear();
    noUser.clear();
    const folder = makeFolder();
    extra.set(folder, [SID + ':(S,X)']);
    assert.throws(() => geminiPrivateDirectory(folder));
    clearWindowsAclCacheForTest();
    assert.doesNotThrow(() => geminiPrivateDirectory(folder, { sandboxParent: true }));
  }

  console.log('gemini-windows-sandbox ok');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
