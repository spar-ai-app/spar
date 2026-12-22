'use strict';
// A connector run with a Claude API budget player, in a child process with a throwaway home and the
// fake CLIs on PATH. The Claude API is an injected fetch inside the child; no socket is opened.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

module.exports = (ok, selection = false) => {
  if (!selection && !process.getuid) return; // The legacy fixture needs POSIX ownership and modes.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-budget-run-'));
  try {
    const env = { ...process.env, SPAR_TEST_DISABLE_API_KEYCHAIN: '1', HOME: root, USERPROFILE: root, SPAR_HUB_DIR: path.join(root, 'hub'), FAKE_STATE: root,
      CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'), NO_COLOR: '1',
      PATH: path.join(__dirname, 'fakes', 'bin') + path.delimiter + process.env.PATH };
    for (const name of ['SPAR_TEST_ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY']) delete env[name];
    if (selection) env.SPAR_TEST_CONNECTOR_KEY_SELECTION = '1';
    const flags = process.execArgv.filter(arg => arg === '--experimental-sqlite');
    const fixture = path.join(__dirname, 'fakes', 'budget-connector-run.js');
    const started = Date.now();
    const run = extra => spawnSync(process.execPath, [...flags, '--require', require.resolve('./fakes/connector-notification'),
      fixture], { env: { ...env, ...extra }, encoding: 'utf8', timeout: 180000 });
    const result = run();
    assert.equal(result.status, 0, result.stderr || String(result.error));
    const lines = result.stdout.trim().split(/\r?\n/);
    assert.equal(lines.length, selection ? 1 : 7, result.stdout);
    if (selection) {
      ok('Connector key selection fixture', ` took ${Date.now() - started} ms`);
      const aclHome = path.join(root, 'acl-counts');
      fs.mkdirSync(aclHome);
      const checks = run({ HOME: aclHome, USERPROFILE: aclHome, SPAR_HUB_DIR: path.join(aclHome, 'hub'),
        SPAR_TEST_CONNECTOR_ACL_COUNTS: '1' });
      assert.equal(checks.status, 0, checks.stderr || String(checks.error));
      ok(checks.stdout.trim());
    }
    for (const line of lines) ok(line);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};
