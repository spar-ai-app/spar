'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-image-version-'));
const bin = path.join(home, 'bin');
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));
Object.assign(process.env, { HOME: home, USERPROFILE: home, CODEX_HOME: home, FAKE_STATE: home,
  SPAR_HUB_DIR: path.join(home, 'hub'), PATH: bin + path.delimiter + process.env.PATH });
fs.mkdirSync(bin);
const windows = process.platform === 'win32';
if (windows) fs.copyFileSync(path.join(__dirname, 'fakes/bin/codex.cmd'), path.join(bin, 'codex.cmd'));
const file = windows ? path.join(home, 'codex-cli.js') : path.join(bin, 'codex');
const fake = JSON.stringify(require.resolve('./fakes/codex-cli'));
const writeVersion = version => fs.writeFileSync(file, `#!/usr/bin/env node
process.env.FAKE_CODEX_VERSION = '${version}';
if (process.env.FAKE_CODEX_VERSION === '2.0') process.env.FAKE_IMAGE_MISSING_FEATURE = 'shell_tool';
require(${fake});
`, { mode: 0o755 });

async function check() {
  const { generateImage } = require('../lib/image');
  const { codex } = require('../lib/agents').AGENTS;
  const supported = codex.imageSupported;
  const versions = [];
  codex.imageSupported = function (options) {
    versions.push(options.version);
    return supported.call(this, options);
  };
  const image = () => generateImage({ player: 'codex', prompt: 'A blue circle' });
  writeVersion('1.0');
  // The first check passes the safety gate and stops at the empty sign-in folder.
  await assert.rejects(image(), { code: 'IMAGE_SIGN_IN' });
  const real = fs.realpathSync(file);
  const stat = fs.statSync;
  const before = stat(real, { bigint: true });
  fs.statSync = (name, options) => name === real && options?.bigint ? before : stat(name, options);
  try {
    writeVersion('2.0');
    assert.equal(stat(file, { bigint: true }).size, before.size);
    await assert.rejects(image(), error => {
      assert.deepEqual(versions, ['fake-codex 1.0', 'fake-codex 2.0']);
      return /Required image safety features are unavailable/.test(error.message);
    });
  } finally { fs.statSync = stat; }
}
check().catch(error => { console.error(error); process.exitCode = 1; });
