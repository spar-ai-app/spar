#!/usr/bin/env node
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { AGENTS } = require('../lib/agents');
const { validPlayer, player, preferredPlayers, runPlayers } = require('../lib/players');
const openrouter = require('../lib/openrouter');
const { which, runCli, agentEnv, CODE_PLATFORMS, pinCli, pinnedFiles, inside, inWritable, writableConfigDirs, findRepoTop, managedClaudeSources } = require('../lib/run');
const { play, report, save } = require('../lib/match');
const ui = require('../lib/ui');
const { c } = ui;
const pkg = require('../package.json');

const HELP = `
  ${c.bold('spar')} · make Claude and ChatGPT argue until the answer is right

  ${c.bold('Usage')}
    spar "your question or task"            ask anything; they rally, you steer
    spar --code "fix the failing test"      they take turns editing this repo
    cat notes.md | spar "tighten this"      pipe in material
    spar --right openrouter:google/gemini-2.5-pro "..."   any model, your OpenRouter key
    spar doctor                             check your player setup
    spar players list                       show available player IDs and sign-in status
    spar remote init                        configure the synthetic remote connector
    spar hub init                           create the local continuity store

  ${c.bold('Options')}
    -f, --file <path>          give them a file to work with (repeatable)
    -l, --left <player>        who serves first (default: claude)
    -r, --right <player>       who returns (default: the other one of claude/codex)
                               claude, codex, gemini, claude@<profile>, codex@<profile>,
                               or openrouter:<model>
                               (e.g. openrouter:google/gemini-2.5-pro, with OPENROUTER_API_KEY set)
        --project <name>       use saved player preferences
        --swap                 ChatGPT serves, Claude returns
        --code                 code match in the current git repo
    -a, --auto                 no pauses: play until someone concedes
    -t, --turns <n>            stop after n turns (default with --auto: 6)
        --no-web               no web search
        --web                  allow web search in a code match (off by default)
        --left-model <m>       e.g. opus, sonnet, haiku, or a GPT model
        --right-model <m>
        --left-effort <e>      low · medium · high · xhigh · max
        --right-effort <e>
    -s, --save                 keep a match report in ./spar-matches
        --allow-dirty          code match with uncommitted changes
        --use-api-keys         let chat matches use API keys from your shell
        --allow-managed-claude code match even though your organisation manages Claude Code
    -v, --version
    -h, --help

  ${c.bold('While they play')}
    ↵          send it to the other side
    any text   a note for the next turn (it beats everything else)
    d          done: keep the current answer

  Claude, Codex and Gemini use the official CLIs and your sign-in.
  OpenRouter players use your own key.
`;

function parseArgs(argv) {
  const o = { files: [], left: null, right: null, web: null, webExplicit: false, code: false, auto: false, turns: 0, save: false, models: {}, efforts: {}, rest: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { const v = argv[++i]; if (v === undefined) throw new Error(`${a} needs a value`); return v; };
    switch (a) {
      case '-h': case '--help': o.help = true; break;
      case '-v': case '--version': o.version = true; break;
      case '-f': case '--file': o.files.push(val()); break;
      case '-l': case '--left': o.left = val(); break;
      case '-r': case '--right': o.right = val(); break;
      case '--project': o.project = val(); break;
      case '--swap': o.left = 'codex'; o.right = 'claude'; break;
      case '--code': o.code = true; break;
      case '-a': case '--auto': o.auto = true; break;
      case '-t': case '--turns': { const v = val(); o.turns = parseInt(v, 10); if (!(o.turns >= 1) || String(o.turns) !== v.trim()) throw new Error(`--turns needs a whole number of 1 or more, not "${v}"`); break; }
      case '--no-web': o.web = false; break;
      case '--web': o.web = true; o.webExplicit = true; break;
      case '--left-model': o.models.left = val(); break;
      case '--right-model': o.models.right = val(); break;
      case '--left-effort': o.efforts.left = val(); break;
      case '--right-effort': o.efforts.right = val(); break;
      case '-s': case '--save': o.save = true; break;
      case '--allow-dirty': o.allowDirty = true; break;
      case '--use-api-keys': o.keepKeys = true; break;
      case '--allow-managed-claude': o.allowManagedClaude = true; break;
      default:
        if (a.startsWith('-') && a.length > 1) throw new Error(`Unknown option ${a}. See ${SPAR} --help`);
        o.rest.push(a);
    }
  }
  if (o.web === null) o.web = !o.code;   // web is off by default in code matches
  for (const side of ['left', 'right']) {
    if (o[side] !== null && !validPlayer(o[side])) throw new Error(`Invalid --${side} player ID. See ${SPAR} players list.`);
  }
  return o;
}

// How you ran spar, so hints show a command that works for you.
const SPAR = /[\\/]_npx[\\/]/.test(__dirname) ? 'npx spar-ai' : 'spar';

async function doctor() {
  ui.say();
  let ok = true;
  for (const a of Object.values(AGENTS)) {
    if (!which(a.bin)) { if (a.id !== 'gemini') ok = false; ui.say(`  ${c.red('✗')} ${a.name}: not installed. ${c.dim(`Install: ${a.install}, then sign in: ${a.login}`)}`); continue; }
    const [v, signed] = await Promise.all([runCli(a.bin, ['--version'], { env: agentEnv(), timeoutMs: 30000 }).catch(() => null), a.signedIn?.()]);
    const ver = (v && v.stdout.trim().split('\n')[0]) || 'installed';
    if (signed === false) { ok = false; ui.say(`  ${c.red('✗')} ${a.name}: ${ver}, but not signed in. ${c.dim(`Run: ${a.login}`)}`); }
    else ui.say(`  ${c.green('✓')} ${a.name}: ${ver}${signed ? c.dim(' · signed in') : c.dim(` (sign in: ${a.login})`)}`);
  }
  ui.say(process.env.OPENROUTER_API_KEY ? `  ${c.green('✓')} OpenRouter: key found ${c.dim('(use --right openrouter:<model>)')}` : `  ${c.dim('·')} OpenRouter: optional. ${c.dim('Set OPENROUTER_API_KEY to play any model: https://openrouter.ai/settings/keys')}`);
  ui.say();
  ui.say(ok ? `  Ready. Try: ${SPAR} "what should I name my dog?"` : '  Fix your player setup, then play.');
  ui.say();
  return ok ? 0 : 1;
}

function readStdin() {
  return new Promise(resolve => {
    let s = ''; process.stdin.setEncoding('utf8');
    process.stdin.on('data', d => { s += d; }); process.stdin.on('end', () => resolve(s));
  });
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv[0] === 'players') {
    try { return await runPlayers(argv.slice(1), ui.say); }
    catch (e) { ui.say(c.red(`  ${e.message}`)); return 2; }
  }
  if (argv[0] === 'remote') {
    try { return await require('../lib/remote/cli').runRemote(argv.slice(1)); }
    catch (e) { console.error(e.message); return 2; }
  }
  if (argv[0] === 'mcp') {
    try { await require('../lib/hub/mcp').runMcp(argv.slice(1)); return 0; }
    catch (e) { console.error(e.message); return 2; }
  }
  if (['hub', 'account', 'project', 'grant', 'history', 'memory', 'checkpoint', 'resume'].includes(argv[0])) {
    try { return require('../lib/hub/cli').runHub(argv); }
    catch (e) { ui.say(c.red(`  ${e.message}`)); return 2; }
  }
  let o;
  try { o = parseArgs(argv); } catch (e) { ui.say(c.red(`  ${e.message}`)); return 2; }
  if (o.help) { ui.say(HELP); return 0; }
  if (o.version) { console.log(pkg.version); return 0; }
  if (o.code && o.keepKeys) {
    ui.say(c.red("  API keys aren't allowed in code matches. Run code matches on your plans."));
    return 2;
  }
  if (o.rest[0] === 'doctor') {
    if (o.code) { ui.say(c.red('  doctor checks your setup; run it without --code.')); return 2; }
    return doctor();
  }
  const routed = o.project !== undefined && !o.left && !o.right;
  let L, R;
  try {
    if (routed) [o.left, o.right] = preferredPlayers(o.project);
    o.left ||= 'claude';
    o.right ||= /^claude(?:@|$)/.test(o.left) ? 'codex' : 'claude';
    if (o.code && [o.left, o.right].includes('gemini')) {
      ui.say(c.red('  gemini is unavailable in code matches. It needs its own sandbox review first.'));
      return 1;
    }
  // Code matches rely on each agent's OS sandbox; refuse where that hasn't been verified, before
  // checking players or running anything in the repo.
    if (o.code && !CODE_PLATFORMS.includes(process.platform)) { ui.say(c.red("  Code matches aren't supported on this platform yet.")); return 1; }
    L = player(o.left); R = player(o.right);
  } catch (e) { ui.say(c.red(`  ${e.message}`)); return 2; }

  const materials = [];
  for (const f of o.files) {
    try { materials.push({ name: path.basename(f), text: fs.readFileSync(f, 'utf8').slice(0, 200000) }); }
    catch { ui.say(c.red(`  Can't read ${f}`)); return 2; }
  }
  const piped = !process.stdin.isTTY;
  if (piped) { const s = await readStdin(); if (s.trim()) materials.push({ name: 'piped input', text: s.slice(0, 200000) }); }

  let task = o.rest.join(' ').trim();
  if (!task && !piped && ui.TTY) task = ((await ui.ask(`  ${c.bold('What should they spar about?')} › `)) || '').trim();
  if (!task) { ui.say(HELP); return 2; }

  const installed = new Map();
  for (const a of [L, R]) {
    if (a.api) {
      if (!process.env.OPENROUTER_API_KEY) { ui.say(c.red(routed ? `  ${a.id} is unavailable. No OpenRouter key.` : '  No OpenRouter key.') + c.dim(' Get one at https://openrouter.ai/settings/keys and set OPENROUTER_API_KEY.')); return 1; }
      if (o.code) { ui.say(c.red(`  ${a.name} can't edit files.`) + c.dim(' Code matches need Claude Code or Codex on both sides.')); return 1; }
      if (!(await openrouter.knownModel(a.model))) { ui.say(c.red(`  OpenRouter has no model called ${a.model}.`) + c.dim(' See https://openrouter.ai/models')); return 1; }
    } else {
      if (!installed.has(a.bin)) installed.set(a.bin, pinCli(a.bin));
      if (!installed.get(a.bin)) { ui.say(c.red(`  ${a.name} isn't installed.`) + c.dim(` Install: ${a.install}, then sign in with: ${a.login}`)); return 1; }
    }
  }
  let top = null;
  if (o.code) {
    // The repo first: nothing starts (not even a sign-in check) for a code match outside one.
    try { top = findRepoTop(process.cwd()); } catch { top = null; }
    if (!top) { ui.say(c.red('  Code matches need a git repository so every turn can be undone.\n  Run `git init && git add -A && git commit -m start` first.')); return 1; }
    // Every file a launch runs (the CLI and, for Node-script CLIs, node itself) must live where no
    // turn can rewrite it: not in the repo, not in a temp folder.
    for (const a of [L, R].filter(x => !x.api)) {
      for (const f of pinnedFiles(a.bin)) {
        if (inside(f, top)) { ui.say(c.red(`  The ${a.bin} on your PATH (${f}) is inside this repository. spar won't run it.`)); return 1; }
        if (inWritable(f, top)) { ui.say(c.red(`  The ${a.bin} on your PATH (${f}) is in a temp folder the agents can write to. spar won't run it.`)); return 1; }
      }
    }
    const badDirs = writableConfigDirs(top);
    if (badDirs.length) { ui.say(c.red(`  ${badDirs.join(', ')} points into this repo or a temp folder, where the agents could change your settings. Point it elsewhere for code matches.`)); return 1; }
    for (const a of [L, R]) {
      if (a.configDir && inWritable(path.join(fs.realpathSync(a.configDir), 'x'), top)) {
        ui.say(c.red(`  ${a.id} config is in this repo or a temp folder. Move your home outside those folders for code matches.`));
        return 1;
      }
    }
    const managed = [...new Set([L, R].filter(a => a.bin === 'claude').flatMap(a => managedClaudeSources(a.configDir)))];
    if (managed.length && !o.allowManagedClaude) {
      ui.say(c.red("  Your organisation manages Claude Code on this computer, so spar can't confirm Claude's sandbox settings will be in force."));
      ui.say(c.dim(`  Found: ${managed.join(', ')}
  If you know the policy keeps the sandbox on with no network, pass --allow-managed-claude.`));
      return 1;
    }
  }
  // Signed out is the most common first-run problem: catch it before the match, not halfway through.
  // In code mode the checks run from "/", so nothing starts in the checkout or a temp folder.
  if (!o.keepKeys) {
    const cli = [L, R].filter((a, i, all) => a.signedIn && all.findIndex(b => b.id === a.id) === i);
    const signed = await Promise.all(cli.map(a => a.signedIn(undefined, o.code ? '/' : undefined, top)));
    const out = cli.filter((a, i) => signed[i] === false);
    if (out.length) { for (const a of out) ui.say(c.red(`  ${a.name} isn't signed in.`) + c.dim(` Run: ${a.login}  (uses your ${a.bin === 'claude' ? 'Claude' : 'ChatGPT'} plan)`)); return 1; }
  }
  if (L.name === R.name) R.name += ' 2';
  // Before spending anyone's money: what an OpenRouter turn will roughly cost.
  for (const a of [L, R].filter(x => x.api)) {
    const est = await openrouter.estimateTurn(a.model);
    if (est != null) ui.say(c.dim(`  ${a.name} via OpenRouter, your key: about $${est < 0.01 ? est.toFixed(4) : est.toFixed(2)} a turn.`));
  }

  const opts = {
    task, materials, left: o.left, right: o.right, leftAgent: L, rightAgent: R, code: o.code, web: o.web, webExplicit: o.webExplicit, turns: o.turns,
    interactive: !o.auto && !piped && ui.TTY && !!process.stdin.isTTY,
    models: o.models, efforts: o.efforts, keepKeys: o.keepKeys, allowDirty: o.allowDirty, allowManagedClaude: o.allowManagedClaude,
    user: 'the user', cwd: process.cwd(),
  };
  let res;
  try { res = await play(opts); } catch (e) { ui.say(c.red(`  ${e.message.split('\n').join('\n  ')}`)); return 1; }
  // A branch was made: always show how to keep or undo it, even if no turn finished.
  if (!res.turns && !res.gitInfo) return 1;
  report(opts, res);
  if (o.save) {
    try { ui.say(c.dim(`  Saved: ${path.relative(process.cwd(), save(opts, res))}`)); }
    catch (e) { ui.say(c.red(`  Couldn't save the match report: ${e.message}`)); }
  }
  if (!o.code && res.answer) {
    if (process.stdout.isTTY) ui.say(`  ${c.bold('FINAL ANSWER')}\n`);
    process.stdout.write(res.answer.trim() + '\n');
  }
  if (ui.TTY) ui.say(c.dim('\n  Want projects, your chat history and a proper app? https://spar-ai-app.github.io/spar/'));
  // A match spar stopped for safety (disallowed config, a branch switch, .git/hooks changed), or one
  // where no turn finished, exits with an error.
  return res.refused || !res.turns || (routed && res.ended === 'error') ? 1 : 0;
}

main().then(code => { process.exitCode = code; }, e => { console.error(e); process.exitCode = 1; });
