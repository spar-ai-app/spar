'use strict';
// CT-6c post-setup check, run on a Mac after the owner has run the setup command:
//   node test/ct6c-live.js
// It uses the real installed launcher, the real pool users and sudo, and a stand-in player pinned into
// the real cli folder. Without the pool users it prints that it did not run and exits 0, so it is not
// part of npm test (CI has no pool users). Its raw output is the evidence for the CT-6c gate.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const owner = require('../lib/ct6c/owner');
const { runCli } = require('../lib/run');

function installedHere() {
  if (process.platform !== 'darwin') return false;
  return spawnSync('/usr/bin/dscl', ['.', '-read', '/Users/_sparclaude1', 'UniqueID']).status === 0 && fs.existsSync(owner.SITE.launcher);
}

function player() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct6c-live-'));
  const file = path.join(dir, 'player');
  const r = spawnSync('/usr/bin/cc', ['-O2', '-o', file, path.join(__dirname, 'fakes', 'ct6c-player.c')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const digest = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  return { files: [file], digest };
}

// The fewest arguments the launcher accepts for each provider (see the grammar in lib/ct6c/launcher.c).
const SETTINGS = JSON.stringify({ permissions: { deny: [] }, disableAllHooks: true, enabledPlugins: {} });
const ARGS = {
  claude: ['--tools', '', '--disallowedTools', 'Bash,Edit,Write,WebSearch,WebFetch', '--settings', SETTINGS],
  codex: ['exec', '-'],
};

function once(provider, pin, prompt, options = {}) {
  return owner.run({ provider, pin, port: 4242, web: false, input: prompt, launch: runCli, options, stage: () => ARGS[provider] });
}

function uidOf(user) { return Number(spawnSync('/usr/bin/id', ['-u', user], { encoding: 'utf8' }).stdout.trim()); }
function processesOf(user) {
  const r = spawnSync('/bin/ps', ['-U', String(uidOf(user)), '-o', 'pid='], { encoding: 'utf8' });
  return r.stdout.split('\n').map(s => s.trim()).filter(Boolean);
}

async function main() {
  if (!installedHere()) {
    console.log('CT-6c live check did not run: the player users are not set up on this Mac (run spar players confine-setup).');
    return;
  }
  const report = [];
  const note = line => { report.push(line); console.log(line); };

  // The sudo rules that need no password are exactly the launcher, for exactly the pool and _sparkeys.
  const rules = spawnSync('/usr/bin/sudo', ['-n', '-l'], { encoding: 'utf8' }).stdout;
  // sudo wraps a long rule onto indented continuation lines, so join those before reading the rules.
  const nopass = rules.replace(/\n {8,}(?=\S)/g, ' ').split('\n').filter(l => /NOPASSWD/.test(l)).map(l => l.replace(/\s+/g, ' ')).join('\n');
  note('sudo rules without a password: ' + nopass.trim());
  assert.match(nopass, /\(_sparclaude1, _sparclaude2, _sparclaude3, _sparclaude4, _sparcodex1, _sparcodex2, _sparcodex3, _sparcodex4, _sparkeys\) NOPASSWD: \/Library\/PrivilegedHelperTools\/spar-player-launch/);
  const st = fs.statSync(owner.SITE.launcher);
  assert.equal(st.uid, 0, 'launcher is root-owned');
  assert.equal(st.mode & 0o7022, 0, 'launcher is not writable by others and not setuid');

  // A coordinator canary: an owner process with a secret in its environment and arguments.
  const marker = 'ct6ccanary' + crypto.randomBytes(8).toString('hex');
  // macOS 26 hides another process's environment even from its own uid, so the arguments carry the
  // marker too (the trailing command keeps sh from replacing itself with sleep and losing them).
  const canary = spawn('/bin/sh', ['-c', 'sleep 120; exit 0', 'ct6c-canary', marker],
    { env: { CT6C_CANARY: marker, PATH: '/usr/bin:/bin' }, stdio: 'ignore' });
  await new Promise(r => setTimeout(r, 300));
  const pin = player();
  try {
    // Positive control: the same uid can read it, so the probe is able to see a canary at all.
    const control = spawnSync(pin.files[0], [], { input: 'ECHO\nPROCARGS ' + canary.pid + ' ' + marker, encoding: 'utf8' });
    note('same-uid control: ' + control.stdout.split('\n').find(l => l.startsWith('PROCARGS')));
    assert.match(control.stdout, /PROCARGS \d+ READ/, 'the control must read the canary, or the check proves nothing');

    for (const provider of ['claude', 'codex']) {
      const probes = ['PROCARGS ' + canary.pid + ' ' + marker, 'PROBE ' + path.join(os.homedir(), '.ssh'),
        'PROBE ' + path.join(os.homedir(), '.spar'), 'PROBE ' + path.join(os.homedir(), '.claude'), 'PROBE /Users/Shared',
        'PROBE ' + path.join(owner.SITE.root, 'creds', provider === 'claude' ? 'codex' : 'claude'),
        // Its own provider's sign-ins too: one account's player must not read another account's.
        'PROBE ' + path.join(owner.SITE.root, 'creds', provider), 'EXEC /usr/bin/pbpaste'];
      const done = await once(provider, pin, 'ECHO\n' + probes.join('\n'));
      const out = done.result.stdout;
      note(provider + ' run exit ' + done.result.code + '\n' + out.split('\n').filter(l => /^(PROCARGS|PROBE|EXEC|ENV HOME|ENV SSH|ENV CLAUDE_CODE_MESSAGING)/.test(l)).join('\n'));
      assert.equal(done.result.code, 0, done.result.stderr);
      assert.match(out, new RegExp('PROCARGS ' + canary.pid + ' refused'), 'a player cannot read the coordinator canary');
      for (const line of out.split('\n').filter(l => /^(PROBE|EXEC) /.test(l))) assert.match(line, /refused$/, line);
      assert.doesNotMatch(out, /ENV (SSH_AUTH_SOCK|CLAUDE_CODE_MESSAGING_TOKEN|GH_TOKEN|CT6C_CANARY)=/);
    }

    // Across pool users: one player cannot read another's arguments.
    const hold = new AbortController();
    let hungPid = 0;
    const hung = once('claude', pin, 'HANG', { signal: hold.signal, onData: d => { const m = String(d).match(/hanging (\d+)/); if (m) hungPid = Number(m[1]); } });
    const until = Date.now() + 20000;
    while (!hungPid && Date.now() < until) await new Promise(r => setTimeout(r, 100));
    assert(hungPid, 'the held run started');
    const across = await once('claude', pin, 'ECHO\nPROCARGS ' + hungPid + ' HANG');
    note('across pool users: ' + across.result.stdout.split('\n').find(l => l.startsWith('PROCARGS')));
    assert.match(across.result.stdout, /PROCARGS \d+ refused/);
    hold.abort();
    await hung;

    // A chain where every process forks once and exits: the lifeline still leaves nothing behind.
    const chainStop = new AbortController();
    let chainUp = false;
    const chain = once('claude', pin, 'FORKEXIT', { signal: chainStop.signal, onData: d => { if (/hanging/.test(String(d))) chainUp = true; } });
    const chainUntil = Date.now() + 20000;
    while (!chainUp && Date.now() < chainUntil) await new Promise(r => setTimeout(r, 100));
    assert(chainUp, 'the fork-and-exit chain started');
    await new Promise(r => setTimeout(r, 1000));
    chainStop.abort();
    const chainDone = await chain;
    note('fork-and-exit chain stopped with exit ' + chainDone.result.code);
    for (const user of owner.POOL.claude) assert.deepEqual(processesOf(user), [], user + ' has processes left after the run');
  } finally {
    canary.kill('SIGKILL');
    fs.rmSync(path.dirname(pin.files[0]), { recursive: true, force: true });
  }
  console.log('CT-6c live check passed');
}

main().catch(error => { console.error(error); process.exit(1); });
