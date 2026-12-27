'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.join(__dirname, '..', '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
const repo = path.join(tmp, 'repo');
fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
const preload = path.join(tmp, 'preload.js');
fs.writeFileSync(preload, `
Object.defineProperty(process, 'platform', { value: process.env.TEST_PLATFORM });
const mod = require(process.env.LOCAL_PLAYER_MODULE);
mod.makePlayer = () => ({
  id: 'local:test', name: 'Test', kind: 'local', api: true,
  busy: () => false,
  probe: async () => { require('node:fs').appendFileSync(process.env.PROBE_FILE, 'probe\\n'); },
});
`);
function run(platform, args) {
  const home = fs.mkdtempSync(path.join(tmp, 'home-'));
  const probeFile = path.join(tmp, 'probe-' + platform + '-' + Math.random().toString(36).slice(2) + '.txt');
  const r = spawnSync(process.execPath, ['-r', preload, path.join(root, 'bin', 'spar.js'), ...args], {
    cwd: repo, encoding: 'utf8', stdin: 'ignore', timeout: 15000,
    env: { ...process.env, HOME: home, USERPROFILE: home, PATH: path.join(root, 'test', 'fakes', 'bin') + path.delimiter + (process.env.PATH || ''), TEST_PLATFORM: platform, PROBE_FILE: probeFile, LOCAL_PLAYER_MODULE: path.join(root, 'lib', 'local-player.js') },
  });
  return { ...r, probed: fs.existsSync(probeFile) && fs.readFileSync(probeFile, 'utf8').length > 0 };
}
const args = ['--code', '--write-scope', 'src/**', '--turns', '2', '--left', 'local:test', '--right', 'claude', 'fix x'];
for (const platform of ['linux', 'win32']) {
  const r = run(platform, args);
  assert.equal(r.status, 1, platform + ': ' + r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /Code matches aren't supported on this platform yet\./);
  assert.equal(r.probed, false, platform + ' must not probe');
}
const darwin = run('darwin', args);
assert.equal(darwin.probed, true, 'darwin probe must still run');
const helpHome = fs.mkdtempSync(path.join(tmp, 'home-'));
const help = spawnSync(process.execPath, [path.join(root, 'bin', 'spar.js'), '--help'], { encoding: 'utf8', stdin: 'ignore', timeout: 15000, env: { ...process.env, HOME: helpHome, USERPROFILE: helpHome } });
assert.equal(help.status, 0);
assert.ok((help.stdout + help.stderr).length > 0);
