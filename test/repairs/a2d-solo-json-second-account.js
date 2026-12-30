'use strict';
// --solo fable --json passes over a first Claude account with managed settings. Runs alone: node test/repairs/a2d-solo-json-second-account.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { recipes } = require('../../lib/connector-recipes');
const privateFolder = require('../private-folder');
if (process.platform === 'win32') { console.log('skip: no fake CLIs on Windows'); process.exit(0); }
const BIN = path.join(__dirname, '..', '..', 'bin', 'spar.js');
const claudeInit = () => ({ type: 'system', subtype: 'init', session_id: 's1', tools: [], mcp_servers: [], model: 'opus' });
const claudeText = t => ({ type: 'assistant', session_id: 's1', message: { role: 'assistant', model: 'opus', content: [{ type: 'text', text: t }] } });
const claudeGood = t => ({ type: 'result', subtype: 'success', is_error: false, session_id: 's1', result: t });
let bad = 0;
function verify(result, state, expectedPlayer, expectedPlayDir, label) {
  try {
    assert.equal(result.status, 0, label + ': status');
    assert.equal(result.stdout, JSON.stringify({ answer: 'OK', player: expectedPlayer, model: 'opus', complete: true, cause: null }) + '\n', label + ': stdout');
    let text;
    try { text = fs.readFileSync(path.join(state, 'configs.log'), 'utf8'); }
    catch (error) { throw new Error(label + ': cannot read configs.log: ' + error.message); }
    const entries = text.split('\n').filter(line => line !== '').map(line => JSON.parse(line));
    for (const entry of entries) {
      if (!Array.isArray(entry) || entry.length !== 3 || typeof entry[0] !== 'string' ||
        (entry[1] !== 'status' && entry[1] !== 'play') || typeof entry[2] !== 'string') {
        throw new Error(label + ': malformed configs.log entry: ' + JSON.stringify(entry));
      }
    }
    const plays = entries.filter(entry => entry[1] === 'play');
    assert.equal(plays.length, 2, label + ': expected exactly two play lines');
    for (const entry of plays) assert.equal(entry[2], expectedPlayDir, label + ': play folder');
  } catch (error) {
    throw new Error(error.message + '\nstdout: ' + JSON.stringify(result.stdout) + '\nstatus: ' + result.status + '\nstderr: ' + result.stderr);
  }
}
function oneCase(managed) {
  const label = managed ? 'managed first account' : 'control, no managed settings';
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
      FAKE_LIVE: JSON.stringify({ events: [claudeInit(), claudeText('OK'), claudeGood('OK')] }),
    });
    fs.mkdirSync(path.join(home, 'codex'), { recursive: true });
    privateFolder(path.join(home, '.spar'));
    privateFolder(path.join(home, '.spar', 'profiles'));
    privateFolder(path.join(home, '.spar', 'profiles', 'claude-second'));
    fs.mkdirSync(path.join(home, 'claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.spar', 'lockdown-probes.json'), JSON.stringify([{ provider: 'claude', platform: process.platform, recipe: recipes.claude.id, version: 'fake-claude 1.0', passed: true, web_off: true, web_on: true }]));
    const remoteSettings = path.join(home, 'claude', 'remote-settings.json');
    if (managed) {
      fs.writeFileSync(remoteSettings, '{"sandbox":false}');
      assert.ok(fs.existsSync(remoteSettings), label + ': remote-settings.json is there before the run');
    } else {
      assert.ok(!fs.existsSync(remoteSettings), label + ': no remote-settings.json');
    }
    const result = spawnSync(process.execPath, [BIN, '--solo', 'fable', '--no-tools', '--no-history', '--json', 'Q'],
      { cwd: state, input: '', encoding: 'utf8', timeout: 40000, env });
    verify(result, state, managed ? 'claude@second' : 'claude',
      managed ? path.join(home, '.spar', 'profiles', 'claude-second') : path.join(home, 'claude'), label);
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
oneCase(true);
oneCase(false);
process.exitCode = bad ? 1 : 0;
