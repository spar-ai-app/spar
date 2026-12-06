#!/usr/bin/env node
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { AGENTS, GEMINI_CODE_REFUSAL } = require('../lib/agents');
const { validPlayer, isNamedPlayer, player, playerIds, playerUsageFallback, runPlayers } = require('../lib/players');
const openrouter = require('../lib/openrouter');
const anthropic = require('../lib/anthropic');
const anthropicBudget = require('../lib/anthropic-budget');
const { runCli, cliLaunch, agentEnv, geminiEnv, CODE_PLATFORMS, pinCli, pinnedFiles, inside, inWritable, writableConfigDirs, findRepoTop, managedClaudeSources } = require('../lib/run');
const { play, report } = require('../lib/match');
const { registerMatch, activeSummary } = require('../lib/active');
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
    spar doctor                             check both players are ready
    spar players budget anthropic           show the Claude API promo budget
    spar players overage <claude player> on|off   control paid extra usage
    spar players list                       show player IDs, sign-in status and usage
    spar players add <claude|codex> <profile>   set up a separate sign-in
    spar remote setup [--tailscale] [--all-projects]
                                            guide private remote connector setup
    spar remote watch                       watch remote connector activity
    spar hub sync init|join <shared-folder>  set up encrypted history sync
    spar hub sync pair <request-id>        approve a device in a terminal
    spar hub sync now|status|off|on|compact
    spar hub sync restore|rotate <shared-folder>
    spar hub init                           create the local continuity store

  ${c.bold('Options')}
    -f, --file <path>          give them a file to work with (repeatable)
    -l, --left <player>        who serves first (default: claude)
    -r, --right <player>       who returns (default: the other one of claude/codex)
                               claude, codex, gemini, claude@<profile>, codex@<profile>,
                               or anthropic:<model> or openrouter:<model>
                               (e.g. openrouter:google/gemini-2.5-pro, with OPENROUTER_API_KEY set)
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
        --recall               let both players read this folder's hub project: a short brief
                               up front, and read-only search where the CLI allows it
        --recall-project <p>   recall from the named hub project instead
    -s, --save                 print the local match history location
        --no-history           skip recording this match
        --allow-dirty          code match with uncommitted changes
        --use-api-keys         let chat matches use API keys from your shell
        --allow-managed-claude code match even though your organisation manages Claude Code
    -v, --version
    -h, --help

  ${c.bold('While they play')}
    ↵          send it to the other side
    any text   a note for the next turn (it beats everything else)
    d          done: keep the current answer

  Uses your own Claude and ChatGPT plans through the official Claude Code and
  Codex CLIs. OpenRouter players use your own key; you pay OpenRouter directly.
  Nothing goes anywhere else.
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
      case '--recall': o.recall = true; break;
      case '--recall-project': { const v = val(); if (!v.trim()) throw new Error('--recall-project needs a project name'); o.recall = true; o.recallProject = v; break; }
      case '-s': case '--save': o.save = true; break;
      case '--no-history': o.noHistory = true; break;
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
// What the prompts call you.
const USER = 'the user';

async function doctor() {
  const { probeStatus, geminiProbeNotice } = require('../lib/connector-recipes');
  ui.say();
  ui.say(`  ${activeSummary()}`);
  const win = process.platform === 'win32';
  const nodePath = file => {
    try { return fs.realpathSync(file).toLowerCase(); }
    catch { return path.resolve(file).toLowerCase(); }
  };
  if (win) ui.say(c.dim(`  Node for npm shims: ${process.version} (${process.execPath})`));
  let ok = true;
  for (const a of Object.values(AGENTS)) {
    let found;
    try { found = pinCli(a.bin); }
    catch (e) { if (!a.optional) ok = false; ui.say(`  ${a.optional ? c.dim('·') : c.red('✗')} ${a.name}: ${e.message}`); continue; }
    if (!found) { if (!a.optional) ok = false; ui.say(`  ${a.optional ? c.dim('·') : c.red('✗')} ${a.name}: not installed. ${c.dim(`Install: ${a.install}, then sign in: ${a.login}`)}`); continue; }
    if (win && path.extname(found).toLowerCase() === '.cmd' && cliLaunch(a.bin).prefix.length) {
      const sibling = path.join(path.dirname(found), 'node.exe');
      let isFile = false;
      try { isFile = fs.statSync(sibling).isFile(); } catch { /* missing or unreadable */ }
      if (isFile && nodePath(sibling) !== nodePath(process.execPath)) {
        ui.say(`  ${c.yellow('!')} ${a.name}: npm shim would use ${sibling}. spar uses ${process.execPath} instead.`);
      }
    }
    const [v, signed] = await Promise.all([runCli(a.bin, ['--version'], { env: a.id === 'gemini' ? geminiEnv() : agentEnv(), timeoutMs: 30000 }).catch(() => null), a.signedIn()]);
    const ver = (v && v.stdout.trim().split('\n')[0]) || 'installed';
    const probeVersion = v?.code === 0 ? v.stdout.trim().split(/\r?\n/)[0] : null;
    const lockdown = ['claude', 'gemini'].includes(a.id) ? probeStatus(a.id, probeVersion) : null;
    if (a.id === 'claude' && lockdown === 'stale_allowed') {
      ui.say('  · Claude version changed since its lockdown probe. Run spar runs probe claude.');
    }
    if (a.id === 'gemini' && process.platform !== 'win32' && probeVersion && ['stale', 'no_pass'].includes(lockdown)) {
      ui.say('  · ' + geminiProbeNotice(probeVersion));
    }
    if (signed === false) { if (!a.optional) ok = false; ui.say(`  ${a.optional ? c.dim('·') : c.red('✗')} ${a.name}: ${ver}, but not signed in. ${c.dim(`Run: ${a.login}`)}`); }
    else ui.say(`  ${c.green('✓')} ${a.name}: ${ver}${signed ? c.dim(' · signed in') : c.dim(` · sign-in unknown (sign in: ${a.login})`)}`);
  }
  const usage = require('../lib/usage').createUsage();
  let ids;
  try { ids = playerIds(); } catch { ids = Object.keys(AGENTS); }
  for (const id of ids) {
    let fallback;
    try { fallback = await playerUsageFallback(player(id)); } catch { /* Profile unavailable. */ }
    try { ui.say(`  · ${id} usage: ${usage.describe(id, fallback)}`); }
    catch (error) { ui.say(`  · ${id} usage unavailable: ${error.message}`); }
  }
  ui.say(`  ${anthropicBudget.status({ doctor: true })}`);
  ui.say(process.env.OPENROUTER_API_KEY ? `  ${c.green('✓')} OpenRouter: key found ${c.dim('(use --right openrouter:<model>)')}` : `  ${c.dim('·')} OpenRouter: optional. ${c.dim('Set OPENROUTER_API_KEY to play any model: https://openrouter.ai/settings/keys')}`);
  if (win) {
    try {
      const status = require('../lib/hub/autocapture').autocapture('status');
      if (status.missing_paths.length) {
        const missing = status.missing_paths.map(file => file.kind === 'node' ? 'Node' : 'spar').join(' and ');
        ui.say(`  · Orphaned history capture task (missing ${missing}). Run spar history autocapture off, then on to recreate it.`);
      }
    } catch (error) {
      ui.say(`  · Could not check the history capture task. ${error.message}`);
    }
  }
  ui.say();
  ui.say(ok ? `  Ready. Try: ${SPAR} "what should I name my dog?"` : '  Fix the line marked ✗, then play.');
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
  if (argv[0] === 'runs') {
    try { return await require('../lib/hub/run-owner').runOwner(argv.slice(1)); }
    catch (e) { console.error(e.message); return 2; }
  }
  if (argv[0] === 'mcp') {
    try { await require('../lib/hub/mcp').runMcp(argv.slice(1)); return 0; }
    catch (e) { console.error(e.message); return 2; }
  }
  if (['hub', 'account', 'project', 'grant', 'history', 'memory', 'checkpoint', 'resume'].includes(argv[0])) {
    try { return await require('../lib/hub/cli').runHub(argv); }
    catch (e) { ui.say(c.red(`  ${e.message}`)); return 2; }
  }
  let o;
  try { o = parseArgs(argv); } catch (e) { ui.say(c.red(`  ${e.message}`)); return 2; }
  if (o.help) { ui.say(HELP); return 0; }
  if (o.version) { console.log(pkg.version); return 0; }
  if (o.rest[0] === 'doctor') {
    if (o.code) { ui.say(c.red('  doctor checks your setup; run it without --code.')); return 2; }
    return doctor();
  }
  o.left ??= 'claude';
  o.right ??= /^claude(?:@|$)/.test(o.left) ? 'codex' : 'claude';
  const piped = !process.stdin.isTTY;
  let task = o.rest.join(' ').trim();
  if (!task && !piped && ui.TTY) task = ((await ui.ask(`  ${c.bold('What should they spar about?')} › `)) || '').trim();
  if (!task) { if (piped) await readStdin(); ui.say(HELP); return 2; }

  const ledger = o.noHistory ? null : require('../lib/hub/matches');
  const history = ledger?.startMatch(o, task, piped);
  let warnedHistoryACL = false;
  let warnedHistoryReplay = false;
  const persistHistory = history && (() => {
    const saved = ledger.recordMatch(history);
    if (saved.aclRefused && !warnedHistoryACL) {
      warnedHistoryACL = true;
      ui.say(c.red("  Couldn't verify a private Windows ACL for match history storage."));
    }
    if (saved.replayFailed && !warnedHistoryReplay) {
      warnedHistoryReplay = true;
      ui.say(c.dim("  Some pending match history couldn't be imported."));
    }
    return saved;
  });
  let repo = null;
  if (history || o.recall) {
    try { repo = findRepoTop(process.cwd()); } catch { /* The match preflight handles checkout errors. */ }
  }
  if (history && repo) history.git = { repo };
  let recall = null;
  if (o.recall) {
    // Decided before anything else touches the hub: a refused recall starts nothing, records nothing
    // and creates no hub. A match that does recall is filed under the project it read.
    try {
      recall = require('../lib/hub/recall').prepareRecall({
        selector: o.recallProject, repo, folder: repo || fs.realpathSync(process.cwd()), task, matchId: history?.id, code: o.code,
        players: (history || require('../lib/hub/matches').startMatch(o, task, piped)).players,
      });
    } catch (e) { ui.say(c.red(`  ${e.message}`)); return 2; }
    if (history) history.recall = { project: recall.project };
  }
  if (history) {
    const started = persistHistory();
    if (started.created) ui.say(c.dim(`  Created the local continuity hub at ${started.file}`));
  }
  let exitCode = 1;
  let interrupted = false;
  const finish = () => {
    if (!history || history.ended_at) return;
    try {
      history.ended_at = new Date().toISOString();
      history.duration_ms = Date.parse(history.ended_at) - Date.parse(history.started_at);
      history.exit_code = exitCode;
      history.outcome ||= {};
      history.outcome.score ||= { left: 0, right: 0 };
      history.outcome.ended_reason ||= interrupted ? 'interrupted' : 'preflight_refusal';
      history.outcome.refused ??= history.outcome.ended_reason === 'preflight_refusal';
      history.outcome.stopped ??= interrupted || history.outcome.refused;
      history.outcome.completed_turns ??= 0;
      history.outcome.stood ??= null;
      history.turn_limit ??= (o.auto || piped || !ui.TTY) ? 6 : null;
      if (interrupted) {
        const turn = history.turns.at(-1);
        const attempt = turn?.attempts.at(-1);
        if (attempt && !attempt.ended_at) {
          attempt.ended_at = turn.ended_at = history.ended_at;
          attempt.duration_ms = Date.parse(history.ended_at) - Date.parse(attempt.started_at);
          turn.duration_ms = Date.parse(history.ended_at) - Date.parse(turn.started_at);
          attempt.error = 'Interrupted';
          // What the turn's player looked up before the match was stopped still goes on the record.
          if (attempt.recall?.search && recall?.lookups) require('../lib/hub/recall').noteLookups(attempt, recall.lookups(turn.side));
          ledger.attemptProvenance(attempt, history.players.find(player => player.side === turn.side));
        }
      }
      const saved = persistHistory();
      if (saved.created) ui.say(c.dim(`  Created the local continuity hub at ${saved.file}`));
      if (saved.pending) ui.say(c.dim(`  Match history queued for import at ${saved.pending}`));
      else if (!saved.file && !warnedHistoryACL) ui.say(c.red("  Couldn't record or queue match history."));
      if (o.save && saved.file) ui.say(c.dim(`  Match history ${history.id} in ${saved.file}`));
    } catch { ui.say(c.red("  Couldn't record match history.")); }
  };
  const interrupt = code => {
    interrupted = true;
    exitCode = code;
    if (history?.outcome) Object.assign(history.outcome, { ended_reason: 'interrupted', stopped: true });
    finish();
    process.exit(code);
  };
  const sigint = () => interrupt(130);
  const sigterm = () => interrupt(143);
  const sighup = () => interrupt(129); // the terminal was closed
  const sigquit = () => interrupt(131); // Ctrl-\
  // Also with history off: the agent CLIs run in their own process group, so a signal from the
  // terminal never reaches them, and only this exit stops them.
  process.on('SIGINT', sigint);
  process.on('SIGTERM', sigterm);
  process.on('SIGHUP', sighup);
  if (process.platform !== 'win32') process.on('SIGQUIT', sigquit);
  try {
    exitCode = await runMatch(o, task, piped, history, persistHistory, recall);
    return exitCode;
  } catch (error) {
    if (history) Object.assign(history.outcome ||= {}, { ended_reason: 'error', error: error.message });
    throw error;
  } finally {
    process.off('SIGINT', sigint);
    process.off('SIGTERM', sigterm);
    process.off('SIGHUP', sighup);
    process.off('SIGQUIT', sigquit);
    finish();
    if (o.save && o.noHistory) ui.say(c.dim('  Match history skipped for this match.'));
  }
}

// What a recall match hands to play(): the quoted brief for each side's first prompt, the search
// server for the sides that can use one, and the record of both for the match ledger.
function recallForMatch(o, recall, sides, history) {
  const hub = require('../lib/hub/recall');
  const { recalledContext, recallSearch } = require('../lib/prompts');
  // Search goes only to a CLI spar can hold to this one project with flags its own --help lists. Today
  // that is Claude Code, in a chat match. Codex keeps a shell that can read any file and loads your own
  // Codex settings, so it gets the brief only, like Gemini and OpenRouter. In a code match the server
  // would run outside the agents' sandboxes.
  const canSearch = a => !o.code && !a.api && a.bin === 'claude';
  const block = recall.body ? recalledContext({ project: recall.project.name, text: recall.body, user: USER }) : '';
  const hint = recallSearch({ project: recall.project.name, user: USER, server: hub.SERVER });
  const search = {}, text = {}, logs = {}, seen = {};
  for (const side of ['left', 'right']) {
    const able = canSearch(sides[side]);
    logs[side] = able && history ? hub.callLog(side) : null;
    seen[side] = { bytes: 0 };
    search[side] = able ? recall.server(o[side], side, logs[side]) : null;
    text[side] = [block, able && hint].filter(Boolean).join('\n');
  }
  const none = { checkpoint_id: null, memory_ids: [], message_ids: [] };
  if (history) {
    history.recall = {
      project: recall.project,
      brief: block ? { text: block, chars: block.length, truncated: recall.truncated, ...recall.items } : null,
      search: { left: Boolean(search.left), right: Boolean(search.right) },
    };
  }
  const named = able => ['left', 'right'].filter(side => Boolean(search[side]) === able).map(side => sides[side].name);
  return {
    block, text, search,
    lookups: side => (logs[side] ? hub.readCalls(logs[side], seen[side]) : []),
    // Codex is left out of search on purpose, so the line says why.
    line: hub.recallLine({ project: recall.project.name, items: block ? recall.items : none, searching: named(true), briefOnly: named(false),
      codex: ['left', 'right'].some(side => !search[side] && sides[side].bin === 'codex'), code: o.code }),
  };
}

async function runMatch(o, task, piped, history, persistHistory, recall) {
  const refuse = (reason, code = 1) => {
    if (history) history.outcome = { ended_reason: 'preflight_refusal', refusal_reason: reason };
    return code;
  };
  if (o.code && [o.left, o.right].some(anthropic.isAnthropic)) {
    ui.say(c.red(`  ${anthropic.codeRefusal}`));
    return refuse('unsupported_code_player');
  }
  if (o.code && [o.left, o.right].includes('gemini')) {
    ui.say(c.red(`  ${GEMINI_CODE_REFUSAL}`));
    return refuse('gemini_code_unsupported');
  }
  if (o.code && o.keepKeys) {
    ui.say(c.red("  API keys aren't allowed in code matches. Run code matches on your plans."));
    return refuse('code_api_keys', 2);
  }
  // Code matches rely on each agent's OS sandbox; refuse where that hasn't been verified, before
  // checking players or running anything in the repo.
  if (o.code && !CODE_PLATFORMS.includes(process.platform)) { ui.say(c.red("  Code matches aren't supported on this platform yet.")); return refuse('unsupported_platform'); }
  if (o.keepKeys && [o.left, o.right].some(isNamedPlayer)) {
    ui.say(c.red('  --use-api-keys cannot be used with named player profiles. Run named players on your plans.'));
    return refuse('named_profile_api_keys', 2);
  }
  let L, R;
  try { L = player(o.left); R = player(o.right); }
  catch (e) { ui.say(c.red(`  ${e.message}`)); return refuse(e.message, 2); }

  const materials = [];
  for (const f of o.files) {
    try {
      const bytes = fs.readFileSync(f);
      materials.push({ name: path.basename(f), text: bytes.toString('utf8').slice(0, 200000) });
      if (history) {
        const artifact = require('../lib/hub/artifacts').fileArtifact(f, bytes);
        if (artifact) (history.artifacts ||= []).push(artifact);
      }
    }
    catch { ui.say(c.red(`  Can't read ${f}`)); return refuse(`Can't read attachment ${path.basename(f)}`, 2); }
  }
  if (piped) { const s = await readStdin(); if (s.trim()) materials.push({ name: 'piped input', text: s.slice(0, 200000) }); }

  const installed = new Map();
  for (const a of [L, R]) {
    if (a.id === 'anthropic') continue;
    if (a.api) {
      if (!process.env.OPENROUTER_API_KEY) { ui.say(c.red('  No OpenRouter key.') + c.dim(' Get one at https://openrouter.ai/settings/keys and set OPENROUTER_API_KEY.')); return refuse('openrouter_key_missing'); }
      if (o.code) { ui.say(c.red(`  ${a.name} can't edit files.`) + c.dim(' Code matches need Claude Code or Codex on both sides.')); return refuse('unsupported_code_player'); }
      if (!(await openrouter.knownModel(a.model))) { ui.say(c.red(`  OpenRouter has no model called ${a.model}.`) + c.dim(' See https://openrouter.ai/models')); return refuse('openrouter_model_unknown'); }
    } else {
      if (!installed.has(a.bin)) {
        // On Windows a CLI spar can't start without cmd.exe is refused here, before anything runs.
        try { installed.set(a.bin, pinCli(a.bin)); }
        catch (e) {
          if (!e?.unresolvable) throw e;
          ui.say(c.red(`  ${e.message}`));
          return refuse(`unresolvable_cli:${a.id}`);
        }
      }
      if (history) {
        const side = history.players[a === L ? 0 : 1];
        side.cli_path = installed.get(a.bin);
        try { side.cli_realpath = side.cli_path ? fs.realpathSync(side.cli_path) : null; }
        catch { side.cli_realpath = null; }
        if (a.configDir) side.config_dir = a.configDir;
      }
      if (!installed.get(a.bin)) { ui.say(c.red(`  ${a.name} isn't installed.`) + c.dim(` Install: ${a.install}, then sign in with: ${a.login}`)); return refuse(`missing_cli:${a.id}`); }
    }
  }
  let top = null;
  if (o.code) {
    // The repo first: nothing starts (not even a sign-in check) for a code match outside one.
    try { top = findRepoTop(process.cwd()); } catch { top = null; }
    if (history && top) history.git = { repo: top };
    if (!top) { ui.say(c.red('  Code matches need a git repository so every turn can be undone.\n  Run `git init && git add -A && git commit -m start` first.')); return refuse('missing_repo'); }
    // Every file a launch runs (the CLI and, for Node-script CLIs, node itself) must live where no
    // turn can rewrite it: not in the repo, not in a temp folder.
    for (const a of [L, R].filter(x => !x.api)) {
      for (const f of pinnedFiles(a.bin)) {
        if (inside(f, top)) { ui.say(c.red(`  The ${a.bin} on your PATH (${f}) is inside this repository. spar won't run it.`)); return refuse('cli_in_writable_location'); }
        if (inWritable(f, top)) { ui.say(c.red(`  The ${a.bin} on your PATH (${f}) is in a temp folder the agents can write to. spar won't run it.`)); return refuse('cli_in_writable_location'); }
      }
    }
    const badDirs = writableConfigDirs(top);
    if (badDirs.length) { ui.say(c.red(`  ${badDirs.join(', ')} points into this repo or a temp folder, where the agents could change your settings. Point it elsewhere for code matches.`)); return refuse('config_in_writable_location'); }
    const usageDir = path.join(fs.realpathSync(os.homedir()), '.spar');
    if (inWritable(path.join(usageDir, 'usage.json'), top)) {
      ui.say(c.red('  spar usage settings are in this repo or a temp folder. Move your home outside those folders for code matches.'));
      return refuse('usage_in_writable_location');
    }
    for (const a of [L, R]) {
      if (!a.configDir) continue;
      const real = fs.realpathSync(a.configDir);
      if ([a.configDir, real].some(dir => inWritable(path.join(dir, 'x'), top))) {
        ui.say(c.red(`  ${a.id} config is in this repo or a temp folder. Move your home outside those folders for code matches.`));
        return refuse('profile_in_writable_location');
      }
      a.configDir = real;
    }
    const managed = [...new Set([L, R].filter(a => a.bin === 'claude').flatMap(a => managedClaudeSources(a.configDir)))];
    if (managed.length && !o.allowManagedClaude) {
      ui.say(c.red("  Your organisation manages Claude Code on this computer, so spar can't confirm Claude's sandbox settings will be in force."));
      ui.say(c.dim(`  Found: ${managed.join(', ')}
  If you know the policy keeps the sandbox on with no network, pass --allow-managed-claude.`));
      return refuse('managed_claude_policy');
    }
  }
  if (history) {
    await Promise.all([L, R].map(async (agent, i) => {
      if (agent.api) return;
      const side = history.players[i];
      if (o.keepKeys && agent.id !== 'gemini' && (agent.bin === 'claude'
        ? process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN
        : process.env.OPENAI_API_KEY || process.env.CODEX_API_KEY)) side.sign_in = 'api_key';
      if (agent.configDir) side.config_dir = agent.configDir;
      const config = agent.configDir ? { [agent.bin === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME']: agent.configDir } : undefined;
      const result = await runCli(agent.bin, ['--version'], {
        cwd: o.code ? '/' : undefined, env: agent.id === 'gemini' ? geminiEnv() : agentEnv(false, top, config), timeoutMs: 3000,
      }).catch(() => null);
      if (result?.code === 0) side.cli_version = result.stdout.trim() || null;
    }));
  }
  // Signed out is the most common first-run problem: catch it before the match, not halfway through.
  // In code mode the checks run from "/", so nothing starts in the checkout or a temp folder.
  {
    const cli = [L, R].filter((a, i, all) => a.signedIn && (!o.keepKeys || a.id === 'gemini') && all.findIndex(b => b.id === a.id) === i);
    const signed = await Promise.all(cli.map(a => a.signedIn(o.keepKeys, o.code ? '/' : undefined, top, method => {
      for (const side of history?.players || []) if (side.id === a.id) side.sign_in = method;
    })));
    const out = cli.filter((a, i) => signed[i] === false);
    if (out.length) { for (const a of out) ui.say(c.red(`  ${a.name} isn't signed in.`) + c.dim(` Run: ${a.login}  (uses your ${a.bin === 'claude' ? 'Claude' : a.id === 'gemini' ? 'Google AI' : 'ChatGPT'} plan)`)); return refuse(`signed_out:${out.map(agent => agent.id).join(',')}`); }
  }
  if (L.name === R.name) R.name += ' 2';
  // Before spending anyone's money: what an OpenRouter turn will roughly cost.
  for (const a of [L, R].filter(x => x.id === 'openrouter')) {
    const est = await openrouter.estimateTurn(a.model);
    if (est != null) ui.say(c.dim(`  ${a.name} via OpenRouter, your key: about $${est < 0.01 ? est.toFixed(4) : est.toFixed(2)} a turn.`));
  }

  const live = recall && recallForMatch(o, recall, { left: L, right: R }, history);
  // An interrupted match still drains the lookups of the turn that was running.
  if (live) recall.lookups = live.lookups;
  const opts = {
    task, materials, left: o.left, right: o.right, leftAgent: L, rightAgent: R, code: o.code, web: o.web, webExplicit: o.webExplicit, turns: o.turns,
    interactive: !o.auto && !piped && ui.TTY && !!process.stdin.isTTY,
    models: o.models, efforts: o.efforts, keepKeys: o.keepKeys, allowDirty: o.allowDirty, allowManagedClaude: o.allowManagedClaude,
    user: USER, cwd: process.cwd(), spar: SPAR, history, persistHistory, noHistory: o.noHistory,
    recall: live,
  };
  if (history) history.turn_limit = opts.turns || (opts.interactive ? null : 6);
  let res, registration;
  try {
    registration = registerMatch([o.left, o.right], o.code ? top : null, { noHistory: o.noHistory });
    if (registration.warning) ui.say(registration.warning);
    res = await play(opts);
  } catch (e) {
    if (history) Object.assign(history.outcome ||= {}, {
      ended_reason: o.code && !history.git?.spar_branch ? 'preflight_refusal' : 'error', error: e.message,
    });
    ui.say(c.red(`  ${e.message.split('\n').join('\n  ')}`));
    return 1;
  } finally {
    registration?.release();
  }
  // A branch was made: always show how to keep or undo it, even if no turn finished.
  if (!res.turns && !res.gitInfo && ![L, R].some(a => a.id === 'anthropic' && a.spent > 0)) return 1;
  report(opts, res);
  if (!o.code && res.answer) {
    if (process.stdout.isTTY) ui.say(`  ${c.bold('FINAL ANSWER')}\n`);
    process.stdout.write(res.answer.trim() + '\n');
  }
  if (ui.TTY) ui.say(c.dim('\n  Want projects, your chat history and a proper app? https://spar-ai-app.github.io/spar/'));
  // A match spar stopped for safety (disallowed config, a branch switch, .git/hooks changed), or one
  // where no turn finished, exits with an error.
  return res.refused || !res.turns ? 1 : 0;
}

main().then(code => { process.exitCode = code; }, e => { console.error(e); process.exitCode = 1; });
