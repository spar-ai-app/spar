'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

module.exports = function fakeWindows() {
  require('../../lib/run').IS_WIN = true;
  os.userInfo = () => ({ username: 'Test User' });
  os.homedir = () => process.env.HOME;
  const account = 'TEST' + String.fromCharCode(92) + 'Test User';
  const acls = new Map();
  const setAcl = (dir, acl) => {
    const before = fs.statSync(dir, { bigint: true }).ctimeNs;
    acls.set(dir, acl);
    // NTFS updates the directory change time when its ACL changes.
    const child = fs.mkdtempSync(path.join(dir, 'acl-change-'));
    fs.rmdirSync(child);
    if (fs.statSync(dir, { bigint: true }).ctimeNs === before) {
      require('../../lib/players').clearWindowsAclCacheForTest();
    }
  };
  const state = { account, acls, setAcl, checks: [] };
  const summary = '\r\n\r\nSuccessfully processed 1 files; Failed processing 0 files\r\n';
  const { spawnSync } = require('child_process');
  require('child_process').spawnSync = (file, args, options) => {
    if (!file.endsWith('whoami.exe') && !file.endsWith('icacls.exe')) return spawnSync(file, args, options);
    assert.equal(options.shell, false);
    if (file.endsWith('whoami.exe')) return { status: 0, stdout: account + '\r\n', stderr: '' };
    assert.ok(file.endsWith('icacls.exe'));
    const [dir, ...flags] = args;
    if (!flags.length) state.checks.push(dir);
    if (flags.length && state.failGrant) return { status: 5, stdout: '', stderr: 'Access is denied.' };
    if (flags.length) {
      assert.deepEqual(flags, ['/inheritance:r', '/grant:r', account + ':(OI)(CI)F',
        '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F']);
      assert.equal(acls.has(dir), false);
      setAcl(dir, ' ' + account + ':(OI)(CI)(F)' +
        '\r\n    *S-1-5-18:(OI)(CI)(F)\r\n    S-1-5-32-544:(OI)(CI)(F)');
    }
    return { status: 0, stdout: dir + acls.get(dir) + summary, stderr: '' };
  };
  return state;
};

async function main() {
  const windows = process.argv[2] === 'win32';
  const home = os.homedir();
  assert.equal(home, process.env.FAKE_STATE);
  const spar = path.join(home, '.spar');
  assert.ok(!fs.existsSync(spar));
  const profiles = path.join(spar, 'profiles');
  const dir = path.join(profiles, 'codex-work');
  let fake;
  if (windows && process.platform !== 'win32') {
    process.env.SystemRoot = 'C:/Windows';
    process.env.USERPROFILE = 'C:/Users/Test User';
    fake = module.exports();
  }
  const { runPlayers } = require('../../lib/players');
  if (fake) {
    fs.mkdirSync(spar, { mode: 0o700 });
    fake.setAcl(spar, ' ' + fake.account + ':(F)\r\n    NT AUTHORITY\\Authenticated Users:(I)(RX)');
    const lines = [];
    await runPlayers(['list'], line => lines.push(line));
    assert.match(lines.join('\n'), /^Active matches: 0$/m);
    assert.ok(!fake.checks.includes(spar), fake.checks.join('\n'));
    fake.acls.delete(spar);
    fs.rmSync(spar, { recursive: true });
  }
  await runPlayers(['add', 'codex', 'work'], () => {});
  const { openHub, addAccount, addProject, grant } = require('../../lib/hub/store');
  const { initialize, runScope } = require('../../lib/hub/runs');
  const { createTools } = require('../../lib/hub/mcp-tools');
  const { callTool } = require('../../lib/hub/mcp');
  const { recipes } = require('../../lib/connector-recipes');
  const probe = { provider: 'codex', platform: process.platform, recipe: recipes.codex.id, version: 'fake-codex 1.0', passed: true };
  fs.writeFileSync(path.join(spar, 'lockdown-probes.json'), JSON.stringify([probe]), { mode: 0o600 });
  const db = openHub();
  const project = addProject(db, 'Profiles', '');
  const account = addAccount(db, 'test', 'Caller');
  grant(db, account, project);
  initialize(db);
  db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, project, runScope);
  const tools = createTools(db, { id: account }, { connector: { stops: new Set() } });
  async function call(name, args) {
    const result = await callTool(tools, { name, arguments: { project, ...args } }, 'masked');
    const text = result.content[0].text;
    assert.ok(!text.includes(home) && !text.includes(path.basename(home)), text);
    assert.doesNotMatch(text, /Test User|secret|at Object/);
    assert.equal(Boolean(result.isError), name === 'spar_consult', text);
    return text;
  }
  async function check(pattern, player = 'codex@work') {
    const text = await call('spar_consult', { player, question: 'Check this' });
    assert.match(text, pattern);
    if (player === 'codex@missing') assert.match(text, /owner can add it with spar players add/i);
    else assert.doesNotMatch(text, /not set up on this computer|add it|spar players add/i);
  }
  async function listing(pattern) {
    const { items } = JSON.parse(await call('spar_list_players', { limit: 100 }));
    const item = items.find(entry => entry.id === 'codex@work');
    assert.equal(item.available, false);
    assert.equal(item.busy, false);
    assert.match(item.reason, pattern);
  }
  try {
    if (!windows) {
      require('../../lib/api-key-store').newRef = () => 'file';
      require('../../lib/api-keys').add('local', 'pond', 'fixture-secret', {
        url: 'http://127.0.0.1:1/v1', model: 'pond', displayName: 'Pond', contextTokens: 4096,
      });
      // Move the registry while Pond's first health probe is pending.
      const pending = call('spar_list_players', { limit: 100 });
      const probe = require('../../lib/players').player('local:pond').reachable(false);
      assert.equal(probe.ok, undefined);
      const moved = path.join(home, 'moved');
      fs.renameSync(profiles, moved);
      try {
        const result = JSON.parse(await pending);
        assert.ok(result.items.some(item => item.id === 'codex@work'));
      } finally { fs.renameSync(moved, profiles); }
    }
    for (const step of ['home', 'profiles', 'listing']) {
      const restore = require('./vanishing-profiles')(step);
      let result;
      try { result = JSON.parse(await call('spar_list_players', { limit: 100 })); }
      finally { assert.equal(restore().failed, true, step); }
      assert.match(result.warning, /Cannot check named player folders/);
      const ids = result.items.map(item => item.id);
      for (const id of ['claude', 'gemini', 'codex']) assert.ok(ids.includes(id));
      assert.ok(!ids.includes('codex@work'));
    }
    if (!windows) {
      fs.chmodSync(profiles, 0o750);
      let result, codex;
      for (let attempt = 0; attempt < 50; attempt++) {
        result = JSON.parse(await call('spar_list_players', { limit: 100 }));
        codex = result.items.find(item => item.id === 'codex');
        if (!codex.available || codex.signed_in !== null) break;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      const plan = JSON.parse(await call('spar_plan_run', { task: 'Check', players: ['codex'], turns: 1 }));
      assert.deepEqual(plan.turn_order, ['codex']);
      assert.equal(codex.available, true);
      assert.equal(codex.signed_in, true);
      assert.ok(codex.usage);
      assert.equal(result.active_matches, 0);
      assert.ok(result.key_inventory.anthropic);
      assert.ok(result.items.some(item => item.id === 'local:pond'));
      assert.match(result.warning, /0750.*chmod 700/);
      assert.ok(!result.items.some(item => item.id === 'codex@work'));
      fs.chmodSync(profiles, 0o700);
    }
    await check(/not set up on this computer/, 'codex@missing');
    const lstat = fs.lstatSync;
    fs.lstatSync = (file, ...args) => {
      if (file === dir) throw new Error('secret ' + dir);
      return lstat(file, ...args);
    };
    try { await check(/Cannot check codex@work on this computer/); }
    finally { fs.lstatSync = lstat; }
    if (windows) {
      const grantAccess = (folder, right) => {
        if (fake) fake.setAcl(folder, fake.acls.get(folder) + "\r\n    App's Group:(" + right + ')');
        else require('node:child_process').execFileSync(path.join(process.env.SystemRoot, 'System32', 'icacls.exe'),
          [folder, '/grant:r', '*S-1-1-0:' + right]);
      };
      const localName = fake ? "App's Group" : require('node:child_process').execFileSync(
        path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        ['-NoProfile', '-NonInteractive', '-Command', '[Console]::OutputEncoding = [Text.Encoding]::UTF8; ' +
          "([System.Security.Principal.SecurityIdentifier]'S-1-1-0').Translate([System.Security.Principal.NTAccount]).Value"],
        { encoding: 'utf8' }).trim();
      const quoted = localName.replace(/['‘’‚‛]/g, '$&$&').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const repair = kind => new RegExp('private Windows ACL.*%USERPROFILE%.*[.]spar.*' + kind +
        " access.*icacls.*[$]env:USERPROFILE.*[.]spar.* /remove:g '" + (fake ? quoted : '(?:' + quoted + '|[*]S-1-1-0)') + "'", 'i');
      if (fake) {
        const original = fake.acls.get(dir);
        fake.setAcl(dir, original + '\r\n    S-1-1-0:(I)(RX)');
        await check(/read and execute.*inheritance:d.*remove:g '[*]S-1-1-0'/);
        fake.setAcl(dir, original);
      }
      grantAccess(dir, 'R');
      await listing(repair('read'));
      await check(repair('read'));
      const original = fake?.acls.get(spar);
      for (const [right, kind] of [['R', 'read'], ['W', 'write']]) {
        if (fake) fake.setAcl(spar, original);
        grantAccess(spar, right);
        await check(repair(kind));
        const output = [];
        const reads = [];
        fs.lstatSync = (file, ...args) => {
          if (String(file).startsWith(spar + path.sep)) reads.push(file);
          return lstat(file, ...args);
        };
        try { await runPlayers(['list'], line => output.push(line)); }
        finally { fs.lstatSync = lstat; }
        assert.match(output[0], repair(kind));
        assert.equal(output.filter(line => line.includes('/remove:g')).length, 1);
        for (const id of ['claude', 'codex', 'gemini']) assert.ok(output.some(line => line.startsWith(id + ' |')));
        assert.ok(!output.some(line => line.includes('@work')));
        assert.deepEqual(reads, [profiles]);
      }
      if (fake) {
        fake.setAcl(spar, undefined);
        await check(/private Windows ACL.*%USERPROFILE%.*[.]spar.*Check the folder permissions/);
      }
    } else {
      fs.chmodSync(dir, 0o750);
      await listing(/0750.*chmod 700 ~\/\.spar\/profiles\/codex-work/);
      for (const mode of [0o750, 0o720]) {
        fs.chmodSync(profiles, mode);
        await check(new RegExp('0' + mode.toString(8) + '.*chmod 700 ~/[.]spar/profiles'));
      }
    }
  } finally { db.close(); }
}

if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
