'use strict';
// --solo fable --json with a missing -f file refuses before the player is seated. Runs alone: node test/repairs/a2d-solo-json-early-refusal.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { recipes } = require('../../lib/connector-recipes');
const privateFolder = require('../private-folder');
if (process.platform === 'win32') { console.log('skip: no fake CLIs on Windows'); process.exit(0); }
const BIN = path.join(__dirname, '..', '..', 'bin', 'spar.js');
let bad = 0;
function oneCase() {
  const label = 'managed first account';
  let home, temp;
  try {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-a2d-home-'));
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-a2d-'));
    const state = fs.mkdtempSync(path.join(temp, 'state-'));
    const env = {};
    for (const key of Object.keys(process.env)) if (!key.startsWith('GIT_')) env[key] = process.env[key];
    for (const key of ['SPAR_STREAM', 'SPAR_PLAYER', 'SPAR_LEDGER_DIR']) delete env[key];
    Object.assign(env, {
      HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, 'codex'),
      CLAUDE_CONFIG_DIR: path.join(home, 'claude'), SPAR_HUB_DIR: path.join(home, 'hub'),
      SPAR_ERROR_LOG: path.join(temp, 'mcp-errors.log'),
      FAKE_CLAUDE_AUTH_METHOD: 'claude.ai', SPAR_TEST_DISABLE_AUTO_PROBE: '1',
      SPAR_MANAGED_PATHS: path.join(temp, 'no-policy'),
      SPAR_TEST_DISABLE_API_KEYCHAIN: '1', NO_COLOR: '1', FAKE_PASS_AT: '99',
      PATH: path.join(__dirname, '..', 'fakes', 'bin') + path.delimiter + (process.env.PATH || ''),
      FAKE_STATE: state, FAKE_CLAUDE_ORG: 'work-lake', FAKE_SECOND_ORG: 'home-lake',
    });
    fs.mkdirSync(path.join(home, 'codex'), { recursive: true });
    privateFolder(path.join(home, '.spar'));
    privateFolder(path.join(home, '.spar', 'profiles'));
    privateFolder(path.join(home, '.spar', 'profiles', 'claude-second'));
    fs.mkdirSync(path.join(home, 'claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.spar', 'lockdown-probes.json'), JSON.stringify([{ provider: 'claude', platform: process.platform, recipe: recipes.claude.id, version: 'fake-claude 1.0', passed: true, web_off: true, web_on: true }]));
    const remoteSettings = path.join(home, 'claude', 'remote-settings.json');
    fs.writeFileSync(remoteSettings, '{"sandbox":false}');
    assert.ok(fs.existsSync(remoteSettings), label + ': remote-settings.json is there before the run');
    assert.ok(!fs.existsSync(path.join(state, 'nope.txt')), label + ': nope.txt is not in the state folder before the run');
    const result = spawnSync(process.execPath, [BIN, '--solo', 'fable', '--no-tools', '-f', 'nope.txt', '--no-history', '--json', 'Q'],
      { cwd: state, input: '', encoding: 'utf8', timeout: 40000, env });
    try {
      assert.equal(result.status, 2, label + ': status');
      assert.equal(result.signal, null, label + ': signal');
      assert.equal(result.stdout, JSON.stringify({ answer: '', player: 'fable', model: null, complete: false, cause: 'other' }) + '\n', label + ': stdout');
      assert.ok(String(result.stderr || '').includes("Can't read nope.txt"), label + ': stderr');
      let text;
      try { text = fs.readFileSync(path.join(state, 'configs.log'), 'utf8'); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        text = null;
      }
      if (text !== null) {
        const lines = text.split('\n');
        if (lines.length && lines[lines.length - 1] === '') lines.pop();
        for (const line of lines) {
          let entry;
          try { entry = JSON.parse(line); }
          catch (error) { throw new Error(label + ': malformed configs.log line: ' + JSON.stringify(line)); }
          if (!Array.isArray(entry) || entry.length !== 3) {
            throw new Error(label + ': malformed configs.log entry: ' + JSON.stringify(entry));
          }
          if (entry[1] === 'play') throw new Error(label + ': turn started, configs.log has a play line');
        }
      }
    } catch (error) {
      throw new Error(error.message + '\nstdout: ' + JSON.stringify(result.stdout) + '\nstatus: ' + result.status + '\nsignal: ' + JSON.stringify(result.signal) + '\nstderr: ' + JSON.stringify(result.stderr));
    }
  } catch (error) {
    bad++;
    console.error(error);
  } finally {
    for (const dir of [home, temp]) {
      if (!dir) continue;
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
      catch (error) { bad++; console.error('removal failed for ' + dir + ': ' + error.message); }
    }
  }
}
oneCase();
process.exitCode = bad ? 1 : 0;
