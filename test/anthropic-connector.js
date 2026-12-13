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
    // Windows checks the key store ACL with PowerShell once per provider on every connector call, so the
    // selection fixture took about 172 s there with two providers. Allow 360 s until that check is cached
    // (BUGS.md, Windows ACL perf).
    const result = spawnSync(process.execPath, [...flags, '--require', require.resolve('./fakes/connector-notification'),
      path.join(__dirname, 'fakes', 'budget-connector-run.js')], { env, encoding: 'utf8', timeout: 360000 });
    assert.equal(result.status, 0, result.stderr || String(result.error));
    const lines = result.stdout.trim().split(/\r?\n/);
    assert.equal(lines.length, selection ? 1 : 7, result.stdout);
    for (const line of lines) ok(line);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};
