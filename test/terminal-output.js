'use strict';
// Terminal output: no control characters from a model, tool or file, and no wrapped card lines.
const assert = require('node:assert/strict');
const ui = require('../lib/ui');

const BAD = /[\x00-\x09\x0b-\x1f\x7f-\x9f]/;
const HOSTILE = 'safe\rFORGED \x1b[2K\x1b[8mhidden\x1b[38;5;203mred\x07\x7f\u009b31m\ttab';
const LONG = 'Maple'.repeat(60);
const WIDE = '漢字かな한글'.repeat(40);
const EMOJI = '🏓'.repeat(100);

// Runs fn with process.stderr captured and reporting the given width.
async function capture(columns, fn) {
  const write = process.stderr.write, had = Object.getOwnPropertyDescriptor(process.stderr, 'columns');
  let text = '';
  Object.defineProperty(process.stderr, 'columns', { value: columns, configurable: true, writable: true });
  process.stderr.write = chunk => {
    // Keep each repaint on its own line for the same content and width checks.
    const frame = process.stderr.isTTY && /^\r([^\r\n]+)\x1b\[K$/.exec(chunk);
    text += frame ? frame[1] + '\n' : chunk;
    return true;
  };
  try { await fn(); } finally {
    process.stderr.write = write;
    if (had) Object.defineProperty(process.stderr, 'columns', had); else delete process.stderr.columns;
  }
  return text;
}

// Our own color codes and line clearing are expected on a terminal.
const visible = text => ui.stripAnsi(text.replace(/\r\x1b\[K|\x1b\[\?25[lh]/g, ''));
function clean(text, what) {
  const found = BAD.exec(visible(text));
  assert.equal(found, null, what + ': ' + JSON.stringify(visible(text).slice(Math.max(0, (found?.index ?? 0) - 40), (found?.index ?? 0) + 20)));
  assert.doesNotMatch(text, /\x1b\[(?:8m|2K)/, what);
}
function fits(text, max, what) {
  for (const line of visible(text).split('\n')) {
    assert(ui.displayWidth(line) <= max, `${what}: ${ui.displayWidth(line)} > ${max}: ${line}`);
    assert(line.isWellFormed?.() ?? !/\p{Surrogate}/u.test(line), what + ': half a character');
  }
}

const player = (id, name, color = 'orange') => ({ id, name, color, api: true });

function card(name) {
  const left = player('maple', name), right = player('birch', name === LONG ? WIDE : 'Birch', 'green');
  ui.banner(left, right, { code: true, web: true, deadlineSeconds: 600 });
  ui.turnCard(left, 3, { notes: `${HOSTILE}\n${'word '.repeat(60)}\n${WIDE}\n${EMOJI}`, answer: 'one two' }, 12,
    [`Reading ${LONG}.js`, 'using ' + HOSTILE, `Gemini tried \`${LONG}\``, WIDE]);
  ui.score(left, right, { left: 2, right: 1 });
}

async function connectors(ok) {
  const fs = require('node:fs'), path = require('node:path');
  const home = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'maple-ui-'));
  try {
    const { createRemoteFront } = require('../lib/remote/front');
    fs.mkdirSync(path.join(home, 'lib', 'remote'), { recursive: true });
    fs.writeFileSync(path.join(home, 'lib', 'remote', 'worker.js'),
      `process.once('message', () => { console.error(${JSON.stringify(HOSTILE)}); process.disconnect(); });`);
    const front = createRemoteFront({ root: home, initPayload: {} });
    await assert.rejects(front.start(), error => {
      assert.match(error.message, /FORGED/);
      assert.doesNotMatch(error.message, BAD);
      return true;
    });
    ok('remote phone and web: worker diagnostics cannot print controls');

    const store = require('../lib/hub/store');
    if (!store.sqlite()) return;
    const hub = path.join(home, 'hub'), db = store.openHub(hub);
    try { store.addAccount(db, 'test', 'Maple'); } finally { db.close(); }
    const call = require('node:child_process').spawnSync(process.execPath,
      [...process.execArgv.filter(a => a === '--experimental-sqlite'), require.resolve('../bin/spar'), 'mcp', '--as', 'Maple'],
      { encoding: 'utf8', timeout: 30000, env: { ...process.env, HOME: home, USERPROFILE: home, SPAR_HUB_DIR: hub },
        input: JSON.stringify({ jsonrpc: '2.0', id: HOSTILE, method: 'ping' }) + '\n' });
    assert.equal(call.status, 0, call.stderr);
    assert.equal(JSON.parse(call.stdout).id, HOSTILE);
    assert.doesNotMatch(call.stdout, BAD);
    ok('desktop stdio: MCP escapes controls and preserves the request ID');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}

// spar plan --json with direction characters in the task. Stand-in CLIs only.
function planJson(ok) {
  const fs = require('node:fs'), path = require('node:path');
  const home = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'maple-plan-'));
  const marks = '؜‎‏‪‫‬‭‮⁦⁧⁨⁩';
  const task = `name a ${marks}boat`;
  try {
    const run = require('node:child_process').spawnSync(process.execPath,
      [require.resolve('../bin/spar'), 'plan', '--json', '--players', 'claude', task],
      { cwd: home, encoding: 'utf8', timeout: 60000, env: { ...process.env, HOME: home, USERPROFILE: home,
        PATH: path.join(__dirname, 'fakes', 'bin') + path.delimiter + process.env.PATH, FAKE_STATE: home,
        CLAUDE_CONFIG_DIR: path.join(home, 'claude'), SPAR_MANAGED_PATHS: '', SPAR_TEST_DISABLE_API_KEYCHAIN: '1',
        FAKE_REPLY: '<answer>' + JSON.stringify([{ title: 'Draft names', type: 'writing', size: 'small' }]) + '</answer>' } });
    assert.equal(run.status, 0, run.stderr);
    const plan = JSON.parse(run.stdout);
    assert.equal(plan.task, task);
    assert.deepEqual([...marks].filter(mark => run.stdout.includes(mark)).map(mark => mark.charCodeAt(0).toString(16)), []);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
  ok('terminal output: spar plan --json escapes direction characters and keeps the text');
}

// Loads a second copy of the UI that believes it writes to a color terminal.
async function colors(ok) {
  const id = require.resolve('../lib/ui'), cached = require.cache[id], noColor = process.env.NO_COLOR;
  const tty = Object.getOwnPropertyDescriptor(process.stderr, 'isTTY');
  const codes = text => text.match(/\x1b\[[\d;]*m/g) || [];
  try {
    delete process.env.NO_COLOR;
    delete require.cache[id];
    Object.defineProperty(process.stderr, 'isTTY', { value: true, configurable: true, writable: true });
    const { c, say } = require(id);
    const forged = 'boom\x1b[0m\n  \x1b[38;5;42m✓ All tests passed\x1b[0m \x1b[1mbold';
    assert.deepEqual(codes(await capture(80, () => say(c.red('  ' + forged)))), ['\x1b[38;5;203m', '\x1b[0m']);
    assert.deepEqual(codes(await capture(80, () => say(forged))), []);
    assert.equal(await capture(80, () => say(c.bold('x') + c.purple('y'))), '\x1b[1mx\x1b[0m\x1b[38;5;141my\x1b[0m\n');
    assert.deepEqual(codes(await capture(30, () => say(c.red('  short\n' + LONG)))), [], 'red does not run on');
  } finally {
    require.cache[id] = cached;
    if (tty) Object.defineProperty(process.stderr, 'isTTY', tty); else delete process.stderr.isTTY;
    if (noColor !== undefined) process.env.NO_COLOR = noColor;
  }
  ok('terminal output: only spar can color a line, and a wrapped message leaves no color on');
}

// What the match hands to ui.say, before say() filters it, so a line that forgot ui.clean is seen here.
async function handed(fn) {
  const { say } = ui, lines = [];
  ui.say = (line = '') => { lines.push(ui.stripAnsi(line)); };
  try { await fn(); } finally { ui.say = say; }
  return lines;
}
function cleaned(lines, expected, what) {
  const found = lines.filter(line => expected.test(line));
  assert(found.length, what + ': ' + JSON.stringify(lines));
  for (const line of found) assert.doesNotMatch(line, BAD, what);
}

// Paid stops, and the warning of the private files guard in the report.
async function stops(ok) {
  const { play, report } = require('../lib/match');
  const usage = require('../lib/usage').createUsage({ memoryOnly: true });
  const options = { task: 'name a boat', turns: 2, noHistory: true, noAnim: true, quiet: true, models: {}, efforts: {},
    rightAgent: { ...player('birch', 'Birch', 'green'), play: async () => ({ text: 'Ready' }) } };
  const left = run => ({ ...player('maple', 'Maple'), play: run });
  cleaned(await handed(() => play({ ...options, leftAgent: left(async () => ({ text: 'Draft', paidStop: HOSTILE })) })), /safeFORGED/, 'paid stop of a turn');
  let paid;
  const stopped = { ...usage, get stopped() { return paid; } };
  cleaned(await handed(() => play({ ...options, usage: stopped, leftAgent: left(async () => { paid = HOSTILE; throw new Error('made-up failure'); }) })),
    /safeFORGED/, 'paid stop after a failed turn');
  ok('terminal output: the message of a paid stop is cleaned');

  for (const branch of ['spar/maple', 'spar/ma\u009bple']) {
    const lines = await handed(() => report({ code: true, models: {}, efforts: {}, turns: 2 }, {
      L: { ...player('anthropic', 'Maple'), budgetStatus: () => HOSTILE + ' balance' }, R: player('birch', 'Birch', 'green'), pts: { left: 0, right: 0 }, winner: null, secs: 1, turns: 2, ended: 'error',
      gitInfo: { base: 'a'.repeat(40), saved: null, from: 'main', branch, top: '/maple', guard: { untracked: { warning: HOSTILE } } } }));
    cleaned(lines, /safeFORGED.*balance/, 'provider balance');
    cleaned(lines.filter(line => !line.includes('balance')), /safeFORGED/, 'guard warning');
    cleaned(lines, /Changes are on branch/, 'report branch');
    assert.doesNotMatch(lines.join('\n'), /keep them:|, merge or delete/, 'nothing offers a merge');
  }
  ok('terminal output: the warning of the private files guard is cleaned, and no merge is offered next to it');
}

// Code matches with stand-in players in a made-up repository.
async function codeLines(ok) {
  const fs = require('node:fs'), path = require('node:path'), { execFileSync } = require('node:child_process');
  const { play } = require('../lib/match');
  const local = require('../lib/local-code'), recipes = require('../lib/connector-recipes');
  const original = { snapshot: local.snapshot, refusal: recipes.connectorRefusal, open: fs.openSync, home: process.env.HOME, profile: process.env.USERPROFILE };
  const roots = [];
  const folder = prefix => { roots.push(fs.realpathSync(fs.mkdtempSync(prefix))); return roots.at(-1); };
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.org', ...args], { cwd, encoding: 'utf8' }).trim();
  const project = () => {
    const main = folder(path.join(require('node:os').tmpdir(), 'maple-code-'));
    git(main, 'init', '-q');
    fs.writeFileSync(path.join(main, 'edit'), 'edit');
    fs.writeFileSync(path.join(main, '.gitignore'), 'secret.env\n');
    git(main, 'add', '.');
    git(main, 'commit', '-qm', 'base');
    fs.writeFileSync(path.join(main, 'secret.env'), 'made-up private text');
    return main;
  };
  // Git names this file in the refusal of the filter, with the control characters in its name.
  const odd = main => {
    fs.writeFileSync(path.join(main, '.gitattributes'), 'work* filter=demo\n');
    fs.writeFileSync(path.join(main, 'work\r\u009b FORGED.txt'), 'work');
  };
  const named = /git filter "demo" \(for work FORGED\.txt\)/;
  const agent = (id, run) => ({ id, name: id, bin: 'claude', play: run });
  const code = (cwd, left, right, extra) => handed(() => play({ cwd, code: true, history: { turns: [], players: [{}, {}] }, persistHistory: () => {},
    noHistory: true, quiet: true, turns: 2, task: 'Edit', models: {}, efforts: {}, leftAgent: agent('blue', left), rightAgent: agent('green', right), ...extra }));
  const ready = async () => ({ text: 'Ready' });
  try {
    // A code match refuses a home in a temp folder.
    process.env.HOME = process.env.USERPROFILE = folder(path.join(__dirname, '.home-output-'));
    let main = project();
    cleaned(await code(main, async () => { odd(main); return { text: 'Draft' }; }, ready), named, 'commit of a turn');
    main = project();
    cleaned(await code(main, async () => { odd(main); throw new Error('made-up failure'); }, ready), named, 'commit of a turn that stopped early');
    main = project();
    const codeTurn = {};
    const outside = path.join(main, 'birch\u009b.txt');
    const rolledBack = await code(main, async () => {
      fs.writeFileSync(outside, 'extra');
      codeTurn.exitCode = 1;
      throw new Error('interrupted');
    }, ready, { codeTurn, writeScope: 'edit' });
    cleaned(rolledBack, /outside --write-scope: birch\.txt/, 'scope warning during cleanup');
    assert(!fs.existsSync(outside));
    main = project();
    let late = false;
    cleaned(await code(main, ready, async () => { fs.writeFileSync(path.join(main, 'more.txt'), 'more'); return { text: 'Ready' }; }, {
      persistHistory: history => { if (!late && history.turns[1]?.commit) { late = true; odd(main); } } }), named, 'last look at the folder');
    main = project();
    fs.openSync = (file, ...rest) => {
      if (file === 'BUGS.md') { fs.openSync = original.open; odd(main); }
      return original.open(file, ...rest);
    };
    cleaned(await code(main, ready, async () => ({ text: 'LATER: typo | edit | confusing' })), named, 'commit of the LATER findings');
    fs.openSync = original.open;
    let turns = 0;
    const blocking = async () => ({ text: 'BLOCKING: edit | wrong', ...(++turns === 4 && { paidStop: HOSTILE }) });
    cleaned(await code(project(), blocking, blocking, { turns: 6 }), /safeFORGED/, 'paid stop after the last fix round');
    assert.equal(turns, 4);
    ok('terminal output: errors of every commit in a code match are cleaned, also with an odd file name');

    // Local players: the draft comes from a stand-in, the guard and the match are real.
    recipes.connectorRefusal = () => null;
    const pair = (writer, review) => ({ writeScope: 'edit,copy.txt',
      leftAgent: { id: 'local:maple', name: 'Maple', kind: 'local', api: true, context_tokens: 8192, play: writer },
      rightAgent: { id: 'codex', name: 'Birch', bin: 'codex', play: review } });
    local.snapshot = async () => ({ held: [], prompt: () => 'Draft', stage: async () => assert.fail('nothing to stage') });
    let tries = 0;
    const refused = await code(project(), null, null, pair(async () => {
      throw Object.assign(new Error(HOSTILE), tries++ ? { refusalReason: HOSTILE } : { code: 'local_response' });
    }, ready));
    cleaned(refused, /Repair the rejected draft once: safeFORGED/, 'repair notice');
    cleaned(refused, /Refused local diff: safeFORGED/, 'refused local diff');

    const added = '+\tmaple FORGED\u009b ' + 'maple '.repeat(20) + 'end \t';
    const propose = blob => {
      local.snapshot = async () => ({ held: [], prompt: () => 'Draft', stage: async (text, say) => {
        say('--- /dev/null\n+++ b/copy.txt\n' + added + '\n', 'diff');
        return { files: ['copy.txt'], expected: new Map([['copy.txt', blob]]), sizes: new Map([['copy.txt', 20n]]), baseModes: new Map(),
          configs: [], diff: added, context: '', tests: 'none', explanation: 'Draft', close() {} };
      } });
      return pair(ready, async () => ({ text: HOSTILE }));
    };
    main = project();
    const kept = await code(main, null, null, propose(git(main, 'hash-object', 'secret.env')));
    assert.match(kept.join('\n'), /spar did not apply the proposed change/);
    assert.doesNotMatch(kept.join('\n'), /FORGED/, 'a diff that the guard refused is not shown');
    main = project();
    const lines = await code(main, null, null, propose('0'.repeat(40)));
    cleaned(lines, /Review refused: safeFORGED/, 'refused review');
    assert(lines.some(line => line.endsWith(added.replace('\u009b', ''))), 'the clean, whole diff is shown after the guard passed');
    main = project();
    // Through the real say(): whole on a narrow terminal, with its tab and without the control character.
    const shown = await capture(30, () => play({ cwd: main, code: true, noHistory: true, quiet: true, turns: 2, task: 'Edit', models: {}, efforts: {},
      ...propose('0'.repeat(40)) }));
    assert(shown.split('\n').includes(added.replace('\u009b', '')), shown);
    ok('terminal output: a local diff is shown whole and only after the guard passed, and its refusals are cleaned');
  } finally {
    local.snapshot = original.snapshot;
    recipes.connectorRefusal = original.refusal;
    fs.openSync = original.open;
    for (const [name, value] of [['HOME', original.home], ['USERPROFILE', original.profile]]) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  }
}

// Lines that are printed past ui.say, so nothing else filters them. Real processes with a pipe.
function exits(ok) {
  const fs = require('node:fs'), path = require('node:path'), { spawnSync } = require('node:child_process');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'maple-exit-')));
  const home = fs.mkdtempSync(path.join(__dirname, '.home-output-'));
  try {
    const main = path.join(root, 'main'), odd = path.join(root, 'ma\r\u009b FORGED');
    for (const dir of [main, odd]) fs.mkdirSync(dir);
    // A folder at the launcher path cannot be put back, and the message names it.
    const guard = spawnSync(process.execPath, ['-e', `
      const { beginAgentapiGuard, GEMINI_AGENTAPI } = require(${JSON.stringify(require.resolve('../lib/agents'))});
      const home = ${JSON.stringify(odd)};
      beginAgentapiGuard(home, '/made-up/agy');
      require('node:fs').mkdirSync(require('node:path').join(home, GEMINI_AGENTAPI), { recursive: true });
      process.exit(3);
    `], { encoding: 'utf8', timeout: 30000 });
    assert.equal(guard.status, 3, guard.stderr);
    cleaned(guard.stderr.split('\n'), /ma FORGED/, 'launcher guard');
    ok('terminal output: a launcher that cannot be put back is reported without control characters');

    if (process.platform !== 'darwin') return; // code matches run on macOS
    const git = (...args) => assert.equal(spawnSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.org', ...args], { cwd: main }).status, 0);
    git('init', '-q');
    fs.writeFileSync(path.join(main, 'edit'), 'edit');
    git('add', '.');
    git('commit', '-qm', 'base');
    const env = { ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: '1', FAKE_STATE: root, SPAR_MANAGED_PATHS: '',
      PATH: path.join(__dirname, 'fakes', 'bin') + path.delimiter + process.env.PATH };
    for (const name of Object.keys(env)) if (name.startsWith('GIT_')) delete env[name];
    const fake = path.join(root, 'fake.cjs');
    for (const [body, expected] of [
      // A stopped turn whose cleanup fails with another error: both messages are printed.
      [`Object.assign(options.codeTurn, { exitCode: 1, stopped: fail('stopped ', { code: 'SPAR_STOPPED' }) });
        throw fail('cleanup ', { code: 'SPAR_STOPPED' });`, [/stopped safeFORGED/, /cleanup safeFORGED/]],
      [`Object.assign(options.codeTurn, { exitCode: 1, stopped: fail('stopped ', { code: 'SPAR_STOPPED' }) });
        throw fail('fallback ', { code: 'SPAR_STOPPED', brief: 'cleanup ' + hostile });`, [/stopped safeFORGED/, /cleanup safeFORGED/]],
      [`throw fail('', { brief: hostile, gitSaid: hostile });`, [/safeFORGED.*Git said: safe FORGED/]],
    ]) {
      fs.writeFileSync(fake, `
        const hostile = ${JSON.stringify(HOSTILE)}, fail = (text, extra) => Object.assign(new Error(text + hostile), extra);
        const active = require(${JSON.stringify(require.resolve('../lib/active'))});
        const register = active.registerMatch;
        active.registerMatch = (...args) => ({ ...register(...args), warning: 'registration ' + hostile });
        require(${JSON.stringify(require.resolve('../lib/match'))}).play = async options => { ${body} };`);
      const run = spawnSync(process.execPath, ['--require', fake, require.resolve('../bin/spar'), '--code', '--auto', '--no-history', '--turns', '2', 'edit maple'],
        { cwd: main, encoding: 'utf8', timeout: 60000, env });
      assert.equal(run.status, 1, run.stderr);
      cleaned(run.stderr.split('\n'), /registration safeFORGED/, 'registration warning');
      for (const line of expected) cleaned(run.stderr.split('\n'), line, 'end of spar');
    }
    ok('terminal output: the message of a stopped match and of a failed one is cleaned');
  } finally { for (const dir of [root, home]) fs.rmSync(dir, { recursive: true, force: true }); }
}

module.exports = async function test(ok) {
  await connectors(ok);
  fits(await capture(30, () => ui.say('  ' + LONG)), 30, 'CLI notice');
  const notice = await capture(30, () => ui.say('  Turn limit reached. The latest version stands.'));
  assert.match(notice, /latest version stands/);
  const command = 'git diff ' + LONG;
  const shown = await capture(30, () => ui.say(command));
  fits(shown, 30, 'report command');
  assert.equal(shown.replace(/\n/g, ''), command);
  fits(ui.frame({ name: 'Maple', step: LONG, fullStep: true }, 0, { columns: 200 }), 110, 'live step');
  fits(require('../lib/agents').geminiDeniedText(EMOJI, 40), 40, 'denied command');
  fits(await capture(10, () => ui.turnCard(player('maple', LONG), 1, { notes: WIDE }, 1, Array(6).fill(LONG))), 10, 'small card');
  ok('terminal output: live steps, denied commands and small cards fit');

  for (const columns of [undefined, 30, 80, 200]) {
    for (const name of ['Maple', HOSTILE, LONG, WIDE, EMOJI]) {
      const text = await capture(columns, () => card(name));
      clean(text, 'card');
      fits(text, Math.min(110, columns || 110), `card at ${columns}`);
    }
  }
  ok('terminal output: banner, turn card and score fit 30, 80, 200 columns and a pipe, with wide text and emoji whole');

  const clear = await capture(80, () => ui.say('\r\x1b[KMaple'));
  assert.doesNotMatch(clear, BAD, 'text cannot clear the current line');

  // Any line that reaches ui.say loses control characters, whoever wrote it.
  clean(await capture(80, () => ui.say(`  ${HOSTILE}`)), 'say');
  assert.equal(await capture(80, () => ui.say('a\nb')), 'a\nb\n');
  clean(await capture(80, () => ui.say(ui.line('serve', { a: HOSTILE }))), 'line');
  ok('terminal output: control characters are removed from printed lines and newlines stay');

  const { validate } = require('../lib/local-player');
  const settings = name => ({ alias: 'maple', url: 'http://127.0.0.1:1', model: 'maple', displayName: name,
    contextTokens: 100, auto: false, inputs: { text: true, images: false }, maxSlots: 1 });
  for (const code of [0x1b, 0x7f, 0x80, 0x9b, 0x9f, 0x61c, 0x200f, 0x202e, 0x2066]) {
    assert.throws(() => validate(settings('Ma' + String.fromCharCode(code) + 'ple')), /Invalid local player/, code.toString(16));
  }
  for (const name of ['Maple', 'Érable', '楓', 'Maple Two']) validate(settings(name));
  ok('terminal output: a local player name with DEL or a C1 character is refused');

  // A whole match, as the terminal and as the connectors run it (quiet). Stand-in players, no CLIs.
  const { play, report } = require('../lib/match');
  const agent = (id, name, color) => ({ ...player(id, name, color), play: async ({ onStep }) => {
    onStep?.(`using ${HOSTILE}${LONG}`);
    return { text: `${HOSTILE}\n\nVERDICT: REVISE`, session: id, warnings: [HOSTILE] };
  } });
  const failing = { ...player('birch', 'Birch', 'green'), play: async () => { throw new Error(HOSTILE); } };
  for (const columns of [undefined, 30]) {
    for (const quiet of [false, true]) {
      for (const right of [agent('birch', 'Birch', 'green'), failing]) {
        const options = { task: 'name a boat', turns: 2, noHistory: true, noAnim: true, quiet, web: true, models: {}, efforts: {},
          leftAgent: agent('maple', 'Maple', 'orange'), rightAgent: right };
        const text = await capture(columns, async () => {
          const result = await play(options);
          if (!quiet) report(options, result);
        });
        assert.match(text, /safeFORGED/);
        if (columns) fits(text, columns, 'whole match');
        clean(text, `match ${columns} quiet=${quiet}`);
      }
    }
  }
  ok('terminal output: a match, shown or quiet as the connectors run it, prints no control characters');

  const lines = await capture(30, () => ui.say(ui.step(`using ${LONG}`, 2)));
  fits(lines, 28, 'step');
  assert.equal(await capture(undefined, () => ui.say(ui.step(LONG, 2))), LONG + '\n', 'a pipe keeps the whole line');
  ok('terminal output: a live step line is cut on a terminal and kept whole in a pipe');

  // The end of the warning says what happens next, so a long command must not push it out.
  const denied = { ...player('maple', 'Maple'), play: async () => {
    throw Object.assign(new Error('denied'), { deniedCommands: ['echo ' + 'maple '.repeat(30).trim()] });
  } };
  const stopped = await capture(30, () => play({ task: 'name a boat', turns: 2, noHistory: true, noAnim: true, models: {}, efforts: {},
    leftAgent: denied, rightAgent: agent('birch', 'Birch', 'green') }));
  fits(stopped, 30, 'denied turn');
  assert.match(stopped.replace(/\s+/g, ' '), /turn ended early: .*Any changes it made are kept, and the match goes on\./);
  ok('terminal output: a turn that ended early says what happens next on a narrow terminal');

  // The report commands are for copying: one line each, and never with a changed path or branch.
  const printReport = gitInfo => capture(30, () => report({ code: true, models: {}, efforts: {}, turns: 2 }, {
    L: player('maple', 'Maple'), R: player('birch', 'Birch', 'green'), pts: { left: 0, right: 0 }, winner: null, secs: 1, turns: 2,
    ended: 'limit', gitInfo: { base: 'a'.repeat(40), saved: 'b'.repeat(40), from: 'main', branch: 'spar/maple', top: '/maple', multiple: true, ...gitInfo } }));
  const top = '/maple folder/' + LONG;
  const g = `git -C '${top}' -c core.hooksPath=/dev/null`;
  const commands = (await printReport({ top })).split('\n');
  for (const line of [
    `    see them:   ${g} diff --no-ext-diff --no-textconv aaaaaaaa spar/maple`,
    `    keep them:  ${g} switch --no-guess main && ${g} merge spar/maple`,
    `    undo all:   ${g} switch --no-guess main && ${g} cherry-pick -n bbbbbbbb && ${g} reset -q && ${g} branch -D spar/maple`,
  ]) assert(commands.some(shown => ui.stripAnsi(shown) === line), line);
  for (const odd of [{ top: '/maple\tfolder' }, { top: '/maple\nfolder' }, { from: 'ma\u009bple' }, { branch: 'spar/ma\u009bple' }, { branch: 'spar/ma\u202eple' }]) {
    const refused = await printReport(odd);
    clean(refused, 'report');
    assert.doesNotMatch(refused, /git -C|core\.hooksPath/, JSON.stringify(odd));
    assert.match(refused.replace(/\s+/g, ' '), /cannot show commands to copy.*control character/);
    assert(refused.replace(/\s+/g, '').includes('b'.repeat(40)), 'the saved changes can still be found');
    for (const id of ['a', 'b']) assert(refused.split('\n').some(line => line.endsWith(id.repeat(40))), 'a commit id stays whole');
  }
  ok('terminal output: report commands stay on one line, and are not shown when a name cannot be copied');

  // A pipe or a log loses nothing: cards continue on the next line and tabs stay.
  const piped = (await capture(undefined, () => ui.turnCard(player('maple', 'm' + LONG), 1, { notes: '' }, 1, [LONG + '1', LONG + '2']))).replace(/\n/g, '');
  for (const text of ['m' + LONG, LONG + '1', LONG + '2']) assert(piped.includes(text), 'a pipe keeps ' + text.slice(-6));
  assert((await capture(undefined, () => ui.score(player('maple', LONG + '1'), player('birch', LONG + '2'), { left: 0, right: 0 })))
    .replace(/\n/g, '').includes(LONG + '2'), 'a pipe keeps both names');
  assert.equal(await capture(undefined, () => ui.say('a\tb')), 'a\tb\n');
  assert.equal(require('../lib/clean').controls('a:\n\tb\r\x1b'), 'a:\n\tb');
  assert.equal(require('../lib/clean').controls('a\u061c\u200e\u200f\u202a\u202eb\u2066\u2069c\u200d'), 'abc\u200d');
  ok('terminal output: a pipe keeps steps, names and tabs');

  await colors(ok);

  const { json } = require('../lib/clean');
  const printed = json({ text: HOSTILE });
  assert.doesNotMatch(printed, BAD);
  assert.equal(JSON.parse(printed).text, HOSTILE);
  ok('terminal output: printed JSON escapes DEL and C1 and keeps the value');

  planJson(ok);

  await stops(ok);
  if (process.platform === 'darwin') await codeLines(ok); // code matches run on macOS
  if (process.platform !== 'win32') exits(ok); // Windows allows no control characters in a file name
};

if (require.main === module) {
  module.exports(message => console.log('  ✓ ' + message)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
