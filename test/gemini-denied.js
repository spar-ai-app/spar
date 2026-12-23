'use strict';
// One Gemini code match with the fake agy, on any platform: agy starts without sandbox-exec, as in
// gemini-launcher.js, so this checks spar's handling of a denied command, not the sandbox. Gemini serves
// through the real runGeminiCodeTurn; the other side is a stub. Prints the result as JSON on stdout.
// Usage: node test/gemini-denied.js <repo> <turns>, with FAKE_AGY_STATE and FAKE_AGY_DENY set.
// SPAR_TEST_MODEL, if set, is the model chosen for Gemini, as --left-model would be.
const path = require('node:path');
const { spawn } = require('node:child_process');

Object.defineProperty(process, 'platform', { value: 'darwin' });
const run = require('../lib/run');
run.pinCli('agy');
run.pinnedScript = () => false;   // the fake agy is a script
// Replaced before lib/agents loads, since it keeps its own reference to runCli.
run.runCli = (bin, args, options) => new Promise((resolve, reject) => {
  if (bin !== 'agy') { reject(new Error(`unexpected launch of ${bin}`)); return; }
  const child = spawn(process.execPath, [path.join(__dirname, 'fakes', 'agy.js'), ...args], {
    cwd: options.cwd || process.cwd(),
    env: { ...options.env, FAKE_AGY_STATE: process.env.FAKE_AGY_STATE, FAKE_AGY_DENY: process.env.FAKE_AGY_DENY || '' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', data => { stdout += data; options.onData?.(String(data)); });
  child.stderr.on('data', data => { stderr += data; });
  child.once('error', reject);
  child.once('close', code => resolve({ code, stdout, stderr }));
  child.stdin.end(options.input || '');
});

const { AGENTS, runGeminiCodeTurn } = require('../lib/agents');
const { play } = require('../lib/match');

const [repo, turns] = process.argv.slice(2);
const gemini = { ...AGENTS.gemini, bin: 'fake-agy', play: options => runGeminiCodeTurn({ ...options, login: 'agy' }) };
const stubPrompts = [];
const stub = {
  id: 'stub', name: 'Stub', bin: 'stub', color: 'green',
  async play({ prompt }) {
    stubPrompts.push(prompt);
    return { text: '- checked the change\nVERDICT: REVISE: one more fix', session: 'stub-session' };
  },
};
const history = { turns: [], players: [{ side: 'left' }, { side: 'right' }], outcome: {} };
// What each save held: the completed turn count and whether the first turn's commit was recorded yet.
const saves = [];
const persistHistory = saved => {
  saves.push({ completed: saved.outcome.completed_turns ?? null, committed: Boolean(saved.turns[0]?.commit) });
};

play({
  left: 'gemini', right: 'stub', leftAgent: gemini, rightAgent: stub,
  task: 'fix the build', user: 'Tester', materials: [], steer: '', code: true, cwd: repo,
  models: process.env.SPAR_TEST_MODEL ? { left: process.env.SPAR_TEST_MODEL } : {}, efforts: {}, keepKeys: false, web: false, webExplicit: false,
  turns: Number(turns), interactive: false, noHistory: true, history, persistHistory,
}).then(result => {
  process.stdout.write(JSON.stringify({ ended: result.ended, turns: result.turns, history, stubPrompts, saves }));
}).catch(error => { console.error(error); process.exitCode = 1; });
