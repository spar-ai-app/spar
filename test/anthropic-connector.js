'use strict';
// A connector run with a Claude API budget player, in a child process with a throwaway home and the
// fake CLIs on PATH. The Claude API is an injected fetch inside the child; no socket is opened.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

module.exports = ok => {
  if (!process.getuid) return; // The budget file needs POSIX ownership and modes.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-budget-run-'));
  try {
    const env = { ...process.env, HOME: root, USERPROFILE: root, SPAR_HUB_DIR: path.join(root, 'hub'), FAKE_STATE: root,
      CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'), NO_COLOR: '1',
      PATH: path.join(__dirname, 'fakes', 'bin') + path.delimiter + process.env.PATH };
    for (const name of ['SPAR_TEST_ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY']) delete env[name];
    const flags = process.execArgv.filter(arg => arg === '--experimental-sqlite');
    const result = spawnSync(process.execPath, [...flags, '--require', require.resolve('./fakes/connector-notification'),
      path.join(__dirname, 'fakes', 'budget-connector-run.js')], { env, encoding: 'utf8', timeout: 60000 });
    assert.equal(result.status, 0, result.stderr || String(result.error));
    const lines = result.stdout.trim().split('\n');
    assert.equal(lines.length, 6, result.stdout);
    for (const line of lines) ok(line);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};
