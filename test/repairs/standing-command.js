'use strict';
let sqlite; try { sqlite = require('node:sqlite'); } catch { sqlite = null; }
if (!sqlite) { console.log('skipped: this Node has no node:sqlite'); process.exit(0); }
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readlinePromises = require('node:readline/promises');

const savedEnv = { ...process.env };
const savedStdinDescriptor = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
const savedStderrDescriptor = Object.getOwnPropertyDescriptor(process.stderr, 'isTTY');
const savedCreateInterface = readlinePromises.createInterface;
let home;

function setTTY(value) {
  Object.defineProperty(process.stdin, 'isTTY', { value, configurable: true });
  Object.defineProperty(process.stderr, 'isTTY', { value, configurable: true });
}

function restoreTTY() {
  if (savedStdinDescriptor) Object.defineProperty(process.stdin, 'isTTY', savedStdinDescriptor);
  else delete process.stdin.isTTY;
  if (savedStderrDescriptor) Object.defineProperty(process.stderr, 'isTTY', savedStderrDescriptor);
  else delete process.stderr.isTTY;
}

async function main() {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-standing-'));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.SPAR_HUB_DIR = path.join(home, 'hub');
  for (const key of ['CLAUDECODE', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'GEMINI_CLI', 'SPAR_PLAYER']) delete process.env[key];

  const { runHub } = require('../../lib/hub/cli');
  const { openHub } = require('../../lib/hub/store');
  const standing = require('../../lib/hub/standing');

  async function runStanding(args, answer, options = {}) {
    const lines = [];
    const asked = [];
    if (options.env) for (const [key, value] of Object.entries(options.env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    setTTY(options.tty !== false);
    readlinePromises.createInterface = () => ({
      question: async text => { asked.push(text); return answer; },
      close() {},
    });
    try {
      await runHub(args, value => lines.push(String(value)));
      return { lines, asked };
    } finally {
      readlinePromises.createInterface = savedCreateInterface;
      if (options.env) for (const key of Object.keys(options.env)) delete process.env[key];
    }
  }

  async function rejects(args, answer, pattern, options) {
    await assert.rejects(() => runStanding(args, answer, options), pattern);
  }

  function standingValue(source) {
    const db = openHub();
    try {
      return standing.list(db).find(item => item.source === source).standing;
    } finally { db.close(); }
  }

  await rejects(['history', 'standing', 'on', 'claude-web'], 'enable claude-web', /Change release on arrival in an interactive terminal/, { tty: false });
  assert.equal(standingValue('claude-web'), false);
  await rejects(['history', 'standing', 'on', 'claude-web'], 'enable claude-web', /Run this in your own terminal/, { env: { CLAUDECODE: '1' } });
  await rejects(['history', 'standing', 'on', 'claude-web'], 'enable claude-web', /Only the owner can change release on arrival/, { env: { SPAR_PLAYER: 'claude' } });
  for (const bad of ['yes', 'enable', ' enable claude-web']) {
    await rejects(['history', 'standing', 'on', 'claude-web'], bad, /Nothing changed\./);
    assert.equal(standingValue('claude-web'), false);
  }
  for (const bad of ['export', 'sync', 'made-up']) {
    const lines = [];
    const asked = [];
    setTTY(true);
    readlinePromises.createInterface = () => ({
      question: async text => { asked.push(text); return 'enable ' + bad; },
      close() {},
    });
    try {
      await assert.rejects(() => runHub(['history', 'standing', 'on', bad], value => lines.push(String(value))), /Unknown history source/);
    } finally { readlinePromises.createInterface = savedCreateInterface; }
    assert.deepEqual(asked, []);
  }
  const enabled = await runStanding(['history', 'standing', 'on', 'claude-web'], 'enable claude-web');
  assert.equal(enabled.asked.length, 1);
  assert.match(enabled.asked[0], /Type enable claude-web to confirm/);
  assert.deepEqual(enabled.lines, ['New messages from claude-web are now released when they arrive.']);
  assert.equal(standingValue('claude-web'), true);
  const statusLines = [];
  await runHub(['history', 'status'], value => statusLines.push(String(value)));
  assert.ok(statusLines.some(line => line.includes('Release on arrival claude-web: on')));
  assert.ok(statusLines.some(line => line.includes('Release on arrival codex-capture: off')));
  const disabled = await runStanding(['history', 'standing', 'off', 'claude-web'], 'unexpected');
  assert.deepEqual(disabled.asked, []);
  assert.deepEqual(disabled.lines, ['New messages from claude-web are held again. Already released messages stay released.']);
  assert.equal(standingValue('claude-web'), false);
  await rejects(['history', 'standing', 'maybe', 'claude-web'], 'anything', /Use spar history standing on <source> or spar history standing off <source>\./);
}

main().then(() => {
  restoreTTY();
  process.env = savedEnv;
  if (home) fs.rmSync(home, { recursive: true, force: true });
}).catch(error => {
  restoreTTY();
  process.env = savedEnv;
  if (home) fs.rmSync(home, { recursive: true, force: true });
  process.exitCode = 1;
  console.error(error);
});
