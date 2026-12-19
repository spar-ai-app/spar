#!/usr/bin/env node
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { AGENTS, agyContention, waitForGemini, geminiCodeRefusal, geminiCodePreflight, geminiCodeExtraDeny, GEMINI_AGENTAPI, ensureAgentapi, sweepGeminiTurns } = require('../lib/agents');
const { subscriptionChoice, validPlayer, isNamedPlayer, player, playerIds, skippedPlayer, playerUsageFallback, runPlayers } = require('../lib/players');
const openrouter = require('../lib/openrouter');
const anthropicBudget = require('../lib/anthropic-budget');
const apiKeys = require('../lib/api-keys');
const { runCli, cliLaunch, cliVersion, which, agentEnv, geminiEnv, CODE_PLATFORMS, pinCli, pinnedFiles, inside, inWritable, writableConfigDirs, findRepoTop, managedClaudeSources } = require('../lib/run');
const { probeStatus } = require('../lib/connector-recipes');
const { play, report } = require('../lib/match');
const { registerMatch, activeSummary } = require('../lib/active');
const ui = require('../lib/ui');
const { c } = ui;
const pkg = require('../package.json');

const HELP = `
  ${c.bold('spar')} · have AI models check each other's work

  ${c.bold('Usage')}
    spar "your question or task"            ask anything; they rally, you steer
    spar --code "fix the failing test"      they take turns editing this repo
    cat notes.md | spar "tighten this"      pipe in material
    spar --right openrouter:google/gemini-2.5-pro "..."   any model, your OpenRouter key
    spar image "<prompt>" [--out <file>] [--player codex] [--force]
    spar doctor                             check which players are ready
    spar plan "<task>" [--code] [--no-web] [--planner <player>] [--players a,b,c]
              [--prefer type=player] [--use-api-keys] [--json]
                                            split a task into pieces and pick a player
                                            for each (plan only, nothing is run)
    API key providers: ${apiKeys.providerIds.join(', ')}
    spar keys add local <alias> --url <base-url> [--model <id>] [--max-minutes N] [--max-think-minutes M] [--from-file PATH | --stdin]
    spar keys set local@<alias> --max-minutes N   (1 to 120, default 15)
    spar keys set local@<alias> --max-think-minutes M   (1 to the turn limit)
    spar keys list [<provider>]      show aliases and budgets
    spar keys add <provider> <alias> [--from-file PATH | --stdin]
    spar keys rename <provider> <alias> <new-alias>
    spar keys default <provider> <alias>
    spar keys auto <provider>@<alias> on|off   (local: let spar pick it, e.g. spar keys auto local@qwen on)
    spar keys remove <provider> <alias>
    spar keys budget <provider>[@alias] [--amount <usd>] [--expires <date>] [--source free|paid]
    spar players overage <claude player> on|off   control paid extra usage
    spar usage                             show player usage and reading ages
    spar players list                       show player IDs, sign-in status and usage
    spar players add <claude|codex> <profile>   set up a separate sign-in
    spar remote setup [--tailscale] [--all-projects]
                                            guide private remote connector setup
    spar remote watch                       watch remote connector activity
    spar runs always-player <id>|off   set a connector always-player (default off)
    spar hub sync init|join <shared-folder>  set up encrypted history sync
    spar hub sync pair <request-id>        approve a device in a terminal
    spar hub sync now|status|off|on|compact
    spar hub sync leave [--yes]            remove this device and its keys
    spar hub sync restore <shared-folder>
    spar hub sync rotate <new-shared-folder> [--keep-old-key]
    spar sync signin <provider> [<label>]   sign a paused spar-app chat sync in again
    spar sync resume <label>                resume a paused spar-app chat sync
    spar sync notify                        post a notification for a newly paused chat sync
    spar hub init                           create the local continuity store
    spar account attachments-missing <label> [--limit N] [--after ID] --json
    spar account remove <label>             remove an unused hub account
    spar account list                       list hub account metadata as JSON

  ${c.bold('Options')}
    -f, --file <path>          give them a file to work with (repeatable)
        --players a,b          choose both sides, e.g. claude:<model>,codex:<model>
                               use codex@work:<model> for a profile
                               use agy:<model> for a Gemini API catalog name on subscription
    -l, --left <player>        who serves first (default: claude)
    -r, --right <player>       who returns (default: the other one of claude/codex)
                               claude, codex, gemini, claude@<profile>, codex@<profile>,
                               or anthropic:<model>[@alias], gemini:<model>[@alias], openai:<model>[@alias], or openrouter:<model>
                               (e.g. openrouter:google/gemini-2.5-pro, with OPENROUTER_API_KEY set)
        --no-wait-for-busy     refuse a busy Gemini instead of waiting up to 30 minutes
        --key <provider>=<alias>  choose a key for unqualified managed API players
        --swap                 ChatGPT serves, Claude returns
        --code                 code match in the current git repo
        --write-scope <globs>  limit edits to repo paths, e.g. "src/**,*.md"
    -a, --auto                 no pauses: play until someone concedes
    -t, --turns <n>            stop after n turns (default with --auto: 6)
        --no-web               no web search except Gemini, which may still search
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
        --no-anim              static status line without motion
        --allow-dirty          code match with uncommitted changes
        --use-api-keys         let chat matches use API keys from your shell
        --allow-managed-claude code match even though your organisation manages Claude Code
    -v, --version
    -h, --help

  ${c.bold('While they play')}
    ↵          send it to the other side
    any text   a note for the next turn (it beats everything else)
    d          done: keep the current answer

  Uses your own Claude, ChatGPT and Gemini plans through the official Claude
  Code, Codex and Antigravity CLIs. Claude API players use your own key under a
  local budget cap. OpenRouter players use your own key and bill through
  OpenRouter.
`;

const codexAlias = id => ['openai', 'chatgpt', 'gpt'].includes(id) ? 'codex' : id;

function parseArgs(argv) {
  const o = { files: [], left: null, right: null, web: null, webExplicit: false, code: false, auto: false, turns: 0, save: false, models: {}, efforts: {}, rest: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { const v = argv[++i]; if (v === undefined) throw new Error(`${a} needs a value`); return v; };
    switch (a) {
      case '-h': case '--help': o.help = true; break;
      case '-v': case '--version': o.version = true; break;
      case '-f': case '--file': o.files.push(val()); break;
      case '--players': {
        const ids = val().split(',').map(id => id.trim());
        if (ids.length !== 2 || ids.some(id => !id)) throw new Error('--players needs two players separated by a comma.');
        [o.left, o.right] = ids;
        break;
      }
      case '-l': case '--left': o.left = val(); break;
      case '-r': case '--right': o.right = val(); break;
      case '--swap': o.left = 'codex'; o.right = 'claude'; break;
      case '--wait-for-busy': o.waitForBusy = true; break;
      case '--no-wait-for-busy': o.waitForBusy = false; break;
      case '--code': o.code = true; break;
      case '--write-scope': o.writeScope = val(); break;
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
      case '--no-anim': o.noAnim = true; break;
      case '--allow-dirty': o.allowDirty = true; break;
      case '--key': {
        const value = val();
        const equals = value.indexOf('=');
        const provider = value.slice(0, equals);
        const alias = value.slice(equals + 1);
        o.keyOverrides ??= new Map();
        if (equals < 1 || !apiKeys.budgetProviderIds.includes(provider) || o.keyOverrides.has(provider) || !apiKeys.validAlias(alias)) {
          throw new Error(`Use ${apiKeys.orList(apiKeys.budgetProviderIds.map(id => '--key ' + id + '=<alias>'))} once per match.`);
        }
        o.keyOverrides.set(provider, alias);
        break;
      }
      case '--use-api-keys': o.keepKeys = true; break;
      case '--allow-managed-claude': o.allowManagedClaude = true; break;
      default:
        if (a.startsWith('-') && a.length > 1) throw new Error(`Unknown option ${a}. See ${SPAR} --help`);
        o.rest.push(a);
    }
  }
  if (o.writeScope !== undefined) {
    if (!o.code) throw new Error('--write-scope requires --code.');
    require('../lib/write-scope').writeScope(o.writeScope);
  }
  if (o.web === null) o.web = !o.code;   // web is off by default in code matches
  for (const side of ['left', 'right']) {
    const { id, model } = subscriptionChoice(codexAlias(o[side]));
    o[side] = id;
    if (model) {
      if (o.models[side] && o.models[side] !== model) throw new Error(`Choose one model for --${side}.`);
      o.models[side] = model;
    }
    if (o[side] !== null && !validPlayer(o[side])) throw new Error(`Invalid --${side} player ID. See ${SPAR} players list.`);
  }
  return o;
}

// How you ran spar, so hints show a command that works for you.
const SPAR = /[\\/]_npx[\\/]/.test(__dirname) ? 'npx github:spar-ai-app/spar' : 'spar';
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
    const held = a.bin === 'agy' && agyContention();
    if (held) { ui.say('  ' + held.message); continue; }
    // Gemini code turns can write agy's launcher, which agy runs outside the sandbox: repair it if wrong.
    if (a.id === 'gemini' && process.platform === 'darwin') {
      try {
        const note = ensureAgentapi({ agy: found });
        if (note) ui.say(`  ${c.yellow('!')} ${note}`);
      } catch (e) {
        ui.say(`  ${c.yellow('!')} Gemini: ${e.agyBusy ? e.message : `spar could not check agy's launcher: ${e.message}`}`);
        continue;
      }
    }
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
    if (a.id === 'gemini' && process.platform === 'darwin' && probeVersion && ['stale', 'no_pass'].includes(probeStatus('gemini-code', probeVersion))) {
      ui.say('  · ' + geminiCodeRefusal(probeVersion));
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
  try { await require('../lib/players').listLocal(line => ui.say('  ' + line)); }
  catch (error) { ui.say('  ' + error.message); }
  for (const id of apiKeys.budgetProviderIds) {
    const paths = apiKeys.getProvider(id).legacy?.paths();
    if (paths) ui.say(`  ${anthropicBudget.status({ doctor: true, paths })}`);
    try { require('../lib/api-key-cli').list(id, line => ui.say('  ' + line)); }
    catch (error) { ui.say('  ' + error.message); }
  }
  for (const notice of require('../lib/websync-status').websyncNotices({ limit: Infinity })) ui.say(`  ${c.yellow('!')} ${notice}`);
  ui.say(process.env.OPENROUTER_API_KEY ? `  ${c.green('✓')} OpenRouter: key found ${c.dim('(use --right openrouter:<model>)')}` : `  ${c.dim('·')} OpenRouter: optional. ${c.dim('Set OPENROUTER_API_KEY to play any model: https://openrouter.ai/settings/keys')}`);
  {
    // Hub database errors that chat connections (spar mcp) hit in the past week.
    const { recentErrors, describeRecent, shownPath } = require('../lib/hub/mcp-errors');
    const recent = describeRecent(recentErrors());
    if (recent.length) {
      ui.say(`  ${c.yellow('!')} Recent spar connection errors ${c.dim(`(details in ${shownPath})`)}:`);
      for (const line of recent) ui.say(`      ${line}`);
    }
  }
  const { download_warning: syncWarning } = require('../lib/hub/sync').onlineOnlyJournals();
  if (syncWarning) ui.say(`  ${c.yellow('!')} Hub sync: ${syncWarning}`);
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

// Fable is a suggestion only. Terminal playerIds() lists CLIs and their profiles.
function suggestFable(notices, task, web, shortfall) {
  const { fable, fableFit } = require('../lib/hub/player-fit');
  if (!shortfall && !fableFit(task).score) return;
  const status = require('../lib/hub/run-players').budgetStatus(fable, web);
  if (!status.ok || status.source === 'free') return;
  const { provider, model } = apiKeys.parseSelector(fable);
  const cost = apiKeys.getProvider(provider).player.reservationFor(model, 0, web);
  const dollars = (cost / anthropicBudget.scale).toFixed(2);
  notices.push(skippedPlayer(fable, `paid API player; name it to use it (about $${dollars} per turn)`));
}

// spar plan: one cheap planner chat turn drafts the pieces, plain code picks a player for each. Nothing else runs.
// Everything but the plan goes to stderr, so with --json stdout is only the JSON.
// Exit codes: 0 a full plan; 3 a plan with an unassigned piece or a one-piece fallback (JSON ok: false);
// 2 bad arguments; 1 the planner couldn't run; 128+ stopped by a signal.
const PLAN_USAGE = `${SPAR} plan "<task>" [--code] [--no-web] [--planner <player>] [--players a,b,c] [--prefer type=player] [--use-api-keys] [--no-anim] [--json]`;
async function runPlan(args) {
  const plan = require('../lib/plan');
  const rules = require('../lib/roster');
  const o = { json: false, code: false, noWeb: false, planner: null, players: null, prefer: [], keepKeys: false, noAnim: false, rest: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const val = () => { const v = args[++i]; if (v === undefined) throw new Error(`${a} needs a value`); return v; };
    if (a === '--json') o.json = true;
    else if (a === '--code') o.code = true;
    else if (a === '--no-web') o.noWeb = true;
    else if (a === '--use-api-keys') o.keepKeys = true;
    else if (a === '--no-anim') o.noAnim = true;
    else if (a === '--planner') o.planner = val();
    else if (a === '--players') o.players = val().split(',').map(id => id.trim()).filter(Boolean);
    else if (a === '--prefer') o.prefer.push(plan.parsePrefer(val()));
    else if (a.startsWith('-') && a.length > 1) throw new Error(`Unknown option ${a}. Use ${PLAN_USAGE}`);
    else o.rest.push(a);
  }
  let task = o.rest.join(' ').trim();
  if (!task) throw new Error(`Give a task: ${SPAR} plan "<task>"`);
  if (o.players?.some(id => id.startsWith('local:'))) task = apiKeys.localRedactor()(task);
  o.planner = codexAlias(o.planner);
  if (o.players) o.players = o.players.map(codexAlias);
  const choices = new Map();
  function account(selector) {
    const { id, model } = subscriptionChoice(selector);
    if (model) {
      if (choices.has(id) && choices.get(id) !== model) throw new Error(`Choose one model for ${id}.`);
      choices.set(id, model);
    }
    return id;
  }
  o.planner = account(o.planner);
  if (o.players) o.players = o.players.map(account);
  if (o.planner !== null && !validPlayer(o.planner)) throw new Error(`Invalid --planner player ID. See ${SPAR} players list.`);
  if (o.planner !== null && !plan.eligible(o.planner, 'plan')) throw new Error(`${o.planner} can't plan. Use a Claude, Codex or Gemini player.`);
  // Code pieces run only on subscriptions (as in code matches), so a --code plan on API keys could assign nothing.
  if (o.code && o.keepKeys) throw new Error("--use-api-keys can't be used with --code: code pieces run only on your plans. Drop one of them.");
  if (o.players && !o.players.length) throw new Error('--players needs at least one player ID.');
  for (const id of o.players ?? []) if (!validPlayer(id)) throw new Error(`Invalid player ID ${id} in --players. See ${SPAR} players list.`);

  // Project directives: SPAR.md in this folder. They apply to this plan only and change no setting.
  let spar = { directives: [], context: '', problems: [] };
  let sparText = null;
  try { sparText = fs.readFileSync(path.join(process.cwd(), 'SPAR.md'), 'utf8'); } catch { /* no SPAR.md */ }
  if (sparText !== null) {
    spar = plan.parseSparFile(sparText);
    for (const problem of spar.problems) ui.say(c.yellow(`  SPAR.md: skipped ${problem}`));
  }
  // --prefer comes last, so for the same type it beats SPAR.md.
  const directives = [...spar.directives, ...o.prefer];

  // Same checks for every candidate and for an explicit --planner: installed and signed in (CLI
  // players), or with their key set (API players), and usage known or unknown, blocked or not.
  const store = require('../lib/usage').createUsage();
  const usage = {};
  const localWarnings = [];
  const check = async id => {
    let a;
    try { a = player(id); } catch (e) { return { problem: e.message }; }
    if (a.kind === 'local') {
      try { await a.probe(); } catch (error) { return { problem: error.message }; }
      usage[id] = {};
      const forecast = a.estimate(rules.promptBytes(task));
      if (forecast) localWarnings.push(forecast.warning);
      return { descriptor: { ...a.descriptor, name: a.name, optIn: true } };
    }
    if (a.api) {
      if (a.id === 'openrouter' && !process.env.OPENROUTER_API_KEY?.trim()) return { problem: 'no OpenRouter key' };
      const config = apiKeys.selectorProvider(id);
      if (config) {
        try {
          const { provider, alias } = apiKeys.parseSelector(id);
          const key = apiKeys.resolveConfigured(provider, alias);
          if (!config.player.hasKey(undefined, key ?? undefined)) return { problem: `no ${config.keyName} key` };
        } catch (error) { return { problem: error.message }; }
      }
    } else {
      let found = null;
      try { found = pinCli(a.bin); } catch { /* treated as not installed */ }
      if (!found) return { problem: 'not installed' };
      const held = a.bin === 'agy' && agyContention();
      if (held) return { problem: held.message };
      if (a.signedIn && await a.signedIn(false, os.homedir()) === false) return { problem: 'not signed in' };
    }
    let fallback;
    try { fallback = await playerUsageFallback(a, store); } catch { /* usage unknown */ }
    usage[id] = plan.usageFor(store, id, fallback);
    // Paid: an API player, a CLI on API keys in this run (Gemini never uses them), or a Claude player
    // that may bill extra usage (paid overage turned on) or runs under a managed (organisation) policy.
    let overage = false, managed = false;
    if (a.bin === 'claude') {
      try { overage = store.entry(id)?.allow_overage === true; } catch { overage = true; /* unreadable: assume it may bill overage */ }
      try { managed = managedClaudeSources(a.configDir).length > 0; } catch { managed = true; }
    }
    const paid = Boolean(a.api) || (o.keepKeys && a.id !== 'gemini') || overage || managed;
    return { descriptor: { id, kind: plan.kindOf(id), api: Boolean(a.api), paidPlanner: overage || managed, billing: paid ? 'paid' : 'subscription', optIn: Boolean(o.players?.includes(id)) } };
  };
  const available = [];
  const considered = [];
  for (const id of [...new Set(o.players ?? playerIds())]) {
    const { descriptor, problem } = await check(id);
    if (problem) {
      if (!o.players) considered.push(skippedPlayer(id, problem));
      if (o.players || o.json) ui.say(c.dim(`  Skipping ${id}: ${problem}.`));
      continue;
    }
    available.push(descriptor);
  }
  if (!o.players && !o.code) {
    for (const { id } of require('../lib/hub/run-players').freePlayers(!o.noWeb, task, considered)) {
      considered.push(skippedPlayer(id, 'free credit cannot be pinned in a plan'));
    }
  }
  // Local players spar may pick on its own (roster rules, lib/roster.js): only when no players were named.
  // A subscription player that is capped, unavailable or signed out lets a local player stand in, and a
  // private, local or offline request puts local players first.
  const cloud = () => available.filter(p => p.kind !== 'local');
  // A gap is fewer healthy subscription players than a run needs. A provider that is not set up or signed
  // in is no gap while two others are healthy.
  const shortfall = rules.hasGap(cloud().filter(p => !usage[p.id]?.blocked).length);
  const free = rules.freeRequest(task);
  const policy = { prefer: rules.privateRequest(task) || (!free && o.noWeb && shortfall), fill: shortfall || free };
  let skipped;
  async function addAutomaticLocals() {
    const bytes = rules.promptBytes(task);
    const idle = cloud().filter(p => !usage[p.id]?.blocked).length >= 2;
    let inventory = [];
    try { inventory = apiKeys.inventory('local'); } catch { /* no local keys readable: nothing to consider */ }
    const verdicts = await Promise.all(inventory.map(async ({ alias, default: primary }) => {
      let agent;
      try { agent = player('local:' + alias); } catch { return null; }
      let reason = await rules.verdict(agent, { code: o.code, images: rules.wantsImage(task), bytes });
      if (!reason && idle && agent.busy()) reason = rules.reasons.busy;
      return { agent, alias, name: agent.name, default: primary, reason };
    }));
    skipped = rules.leftOut(verdicts.filter(Boolean));
    for (const { agent, reason } of verdicts.filter(Boolean)) {
      const needed = policy.prefer || policy.fill;
      if (reason || !needed) { considered.push(rules.skipNotice(agent.id, reason ?? rules.reasons.available, agent.name)); continue; }
      usage[agent.id] = {};
      available.push({ ...agent.descriptor, name: agent.name, optIn: false, auto: true });
    }
  }

  const locals = available.filter(p => p.kind === 'local' && p.optIn);
  const localOnly = Boolean(o.players?.length && o.players.every(id => id.startsWith('local:')));
  if (localOnly && o.planner) throw new Error('A local-only plan cannot use a cloud planner.');
  if (localOnly && !locals.length) return 1;
  if (locals.length) {
    for (const p of locals) ui.say('  ' + p.id + ' via local_openai | local | $0 | ' + p.runs_on);
  }
  // Planner: --planner (checked like any candidate), else the least used signed-in subscription player that can plan.
  let planner = o.planner;
  if (planner) {
    const { problem } = available.some(p => p.id === planner) ? {} : await check(planner);
    const why = problem || (usage[planner]?.blocked && `out of usage (${usage[planner].blocked})`);
    if (why) { ui.say(c.red(`  ${planner} couldn't plan this task: ${why}.`)); return 1; }
  } else {
    // The planner drops API keys, but overage and managed policies can still charge for the turn.
    const avoided = id => directives.some(d => d.type === 'avoid' && plan.matchesPattern(d.player, id));
    const able = available
      .filter(p => !p.api && (!p.paidPlanner || p.optIn) && !usage[p.id].blocked && !avoided(p.id))
      .filter(p => plan.eligible({ ...p, billing: 'subscription' }, 'plan'))
      .map((p, i) => ({ id: p.id, i, used: usage[p.id].used ?? plan.USED_UNKNOWN }));
    const rule = directives.filter(d => d.type === 'plan').at(-1);
    const named = rule ? able.filter(p => plan.matchesPattern(rule.player, p.id)) : [];
    if (rule && !named.length) ui.say(c.dim(`  ${rule.from} asked for ${rule.player} to plan, not available.`));
    planner = (named.length ? named : able).sort((a, b) => a.used - b.used || a.i - b.i)[0]?.id ?? null;
  }
  // A fallback without a cloud planner must not assign the task to local players alone.
  if (!o.players && planner) await addAutomaticLocals();
  // Only the planner receives the task now. Piece assignments are proposals.
  const candidate = available.find(p => p.kind === 'local');
  const privacy = rules.privacyNotice(task, planner ? [planner] : [], {
    seated: candidate && { alias: candidate.id.slice('local:'.length) }, skipped,
  });
  if (privacy) ui.say('  ' + privacy);
  for (const [id, model] of choices) {
    if (id !== planner && !available.some(p => p.id === id)) continue;
    ui.say(c.dim(`  ${id} model ${model}. The model check uses your plan and may cost more.`));
    await require('../lib/connector-recipes').checkModel(player(id), model);
  }
  let pieces = null, problem = null;
  if (localOnly) pieces = plan.fallbackPieces(task, o.code);
  else if (!planner) problem = 'no signed-in chat player is available to plan';
  else {
    let reply = null, status;
    // A cheap turn: Claude on haiku; Codex and Gemini on low effort (no model names are guessed).
    const kind = plan.kindOf(planner);
    const pool = available.filter(p => !directives.some(d => d.type === 'avoid' && plan.matchesPattern(d.player, p.id)));
    ui.say(c.dim(`  Asking ${planner} to split the task.`));
    let stopPlan = null;
    let roster = null;
    if (ui.TTY) {
      let plannerAgent;
      try { plannerAgent = player(planner); } catch { plannerAgent = { id: planner, name: planner, color: 'orange' }; }
      roster = (pool.length ? pool : available).slice(0, 6).map(p => {
        let info;
        try { info = player(p.id); } catch { info = { id: p.id, name: p.id, color: 'blue' }; }
        return { id: p.id, name: info.name, color: info.color || 'blue', state: 'idle' };
      });
      if (!roster.some(p => p.id === planner)) {
        roster.unshift({ id: planner, name: plannerAgent.name, color: plannerAgent.color || 'orange', state: 'idle' });
        roster = roster.slice(0, 6);
      }
      stopPlan = ui.rally(plannerAgent, true, {
        mode: 'plan',
        players: roster,
        step: `${plannerAgent.name}: preparing`,
        noAnim: o.noAnim,
      });
    }
    const setBusy = activeId => {
      if (!stopPlan || !roster) return;
      stopPlan.players(roster.map(p => ({ ...p, state: p.id === activeId ? 'busy' : 'idle' })));
    };
    const m = {
      files: [], left: planner, right: planner, web: false, webExplicit: false, code: false, auto: true, turns: 1, save: false,
      models: choices.has(planner) ? { left: choices.get(planner) } : kind === 'claude' ? { left: 'haiku' } : {}, efforts: kind === 'claude' ? {} : { left: 'low' }, rest: [], quiet: true,
      noAnim: o.noAnim,
      onTurnStart: agent => { setBusy(agent.id); stopPlan?.step(`${agent.name}: splitting task`); },
      onStep: (step, agent) => { stopPlan?.step(`${agent.name}: ${step}`); },
      onText: (current, agent) => { stopPlan?.step(`${agent.name}: writing (${ui.words(current)} words)`); },
      onTurnEnd: () => { setBusy(null); },
      // Recorded like every chat, tagged as a plan turn so recall leaves it out. No recall brief or
      // recall tools for the planner either: it splits the task, it does not read the hub.
      kind: 'plan', recall: false, recallProject: null,
      capture: res => { reply = res.log[0]?.text ?? null; },
    };
    try {
      status = await matchWithHistory(m, plan.plannerTask(task, { code: o.code, roster: plan.rosterLines(pool, { code: o.code }), context: spar.context }), false);
    } catch (e) { ui.say(c.red(`  ${e.message}`)); status = 1; }
    finally { stopPlan?.(); }
    // Stopped (Ctrl-C and the like): no plan, same exit status.
    if (status >= 128) return status;
    // The planner couldn't run (not installed, signed out, refused, failed): say so, no silent fallback.
    if (reply === null) {
      ui.say(c.red(`  ${planner} couldn't plan this task.`) + (o.planner ? '' : c.dim(' Pick another with --planner.')));
      return status || 1;
    }
    try { pieces = plan.parsePieces(reply); } catch (e) { problem = e.message; }
  }
  if (!pieces) {
    ui.say(c.yellow(`  Couldn't use a planned split (${problem}). Using one piece for the whole task.`));
    pieces = plan.fallbackPieces(task, o.code);
  }
  const web = !localOnly && !o.noWeb;
  const planned = plan.assign(pieces, available, usage, { directives, code: o.code, web, local: policy });
  for (const p of planned) {
    for (const r of p.refused) ui.say(c.yellow(`  Piece ${p.id}: ${r.from} asked for ${r.player}, refused: ${r.reason}.`));
  }
  const assigned = new Set(planned.map(piece => piece.player));
  const code = o.code || planned.some(piece => piece.type === 'code');
  // A local player spar picked on its own is disclosed like a named one: where it runs, cost and what it takes.
  const picked = available.filter(p => p.kind === 'local' && !p.optIn && assigned.has(p.id));
  const disclosed = [...locals, ...picked];
  for (const p of picked) ui.say('  ' + p.id + ' via local_openai | local | $0 | ' + p.runs_on);
  const notices = available.filter(p => !assigned.has(p.id)).map(p => {
    const avoided = directives.some(d => d.type === 'avoid' && plan.matchesPattern(d.player, p.id));
    const skip = reason => skippedPlayer(p.id, reason, p.kind === 'local' ? p.name : undefined);
    if (avoided) return skip('avoided by a directive');
    if (usage[p.id].blocked) return skip('usage limit reached');
    const matching = planned.filter(piece => plan.eligible(p, piece.type, { code, web }));
    if (!matching.length && p.kind === 'local' && web && planned.some(piece => piece.type === 'research')) return skip(rules.reasons.web);
    if (!matching.length && p.kind === 'local' && planned.some(piece => piece.type === 'image')) return skip(rules.reasons.images);
    if (!matching.length) return skip('no matching capability');
    if (p.billing === 'paid' && !p.optIn) return skip('paid player, not opted in');
    if (matching.some(piece => piece.source === 'directive')) return skip('a directive chose another player');
    if (matching.some(piece => piece.source === 'players')) return skip('the planner proposed another player');
    return skip('another player ranked higher');
  });
  if (localOnly) {
    notices.push(rules.localOnlyNotice(locals));
    const skipped = skippedAlwaysPlayer();
    if (skipped) notices.push(skipped);
  }
  notices.push(...considered, ...localWarnings);
  if (!o.players && !code) suggestFable(notices, task, web, shortfall);
  if (!web && [planner, ...assigned].some(id => id?.split('@')[0] === 'gemini')) {
    notices.push(require('../lib/connector-recipes').geminiWebWarning);
  }
  if (free && !policy.prefer) for (const p of picked) notices.push(rules.pickNotice(p.name, 'free'));
  if (privacy && o.json) notices.push(privacy);
  const ok = !problem && planned.every(p => p.player);
  if (o.json) {
    process.stdout.write(JSON.stringify({ version: plan.VERSION, ok, task, planner, fallback: problem, plan_only: true,
      ...(disclosed.length && { local_only: localOnly, web, disclosures: disclosed.map(item => ({ ...item, local_only: localOnly, web: false })) }),
      players: available.map(p => p.id), ...(choices.size && { models: Object.fromEntries(choices) }), directives, usage, ...(notices.length && { notices }),
      pieces: planned.map(p => ({ id: p.id, title: p.title, type: p.type, size: p.size, brief: p.brief, depends: p.depends,
        player: p.player, source: p.source, billing: p.billing, mode: p.mode, cost_estimate: p.cost_estimate,
        score: p.score, score_breakdown: p.score_breakdown, runners_up: p.runners_up, proposed: p.proposed,
        refused: p.refused, reason: p.reason })) }, null, 2) + '\n');
  } else {
    for (const [id, model] of choices) console.log(`${id} model ${model}`);
    for (const line of plan.formatPlan(planned)) console.log(line);
    for (const line of notices) console.log(line);
    console.log('Plan only. Nothing was run.');
  }
  return ok ? 0 : 3;
}

function readStdin() {
  return new Promise(resolve => {
    let s = ''; process.stdin.setEncoding('utf8');
    process.stdin.on('data', d => { s += d; }); process.stdin.on('end', () => resolve(s));
  });
}

async function runDemo(args) {
  const what = args[0];
  if (what !== 'animations') {
    throw new Error(`Usage: ${SPAR} demo animations [--tier braille|blocks|ascii] [--theme dark|light] [--no-anim] [--seconds <n>]`);
  }
  const o = { tier: null, theme: null, noAnim: false, seconds: 3 };
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    const val = () => { const v = args[++i]; if (v === undefined) throw new Error(`${a} needs a value`); return v; };
    if (a === '--tier') o.tier = val();
    else if (a === '--theme') o.theme = val();
    else if (a === '--no-anim') o.noAnim = true;
    else if (a === '--seconds') {
      const n = Number(val());
      if (!Number.isFinite(n) || n <= 0 || n > 30) throw new Error('--seconds must be a number between 0 and 30');
      o.seconds = n;
    } else if (a === '-h' || a === '--help') {
      ui.say(`  Usage: ${SPAR} demo animations [--tier braille|blocks|ascii] [--theme dark|light] [--no-anim] [--seconds <n>]`);
      return 0;
    } else {
      throw new Error(`Unknown option ${a}. Use ${SPAR} demo animations`);
    }
  }
  if (o.tier && !['braille', 'blocks', 'ascii'].includes(o.tier)) throw new Error('--tier must be braille, blocks or ascii');
  if (o.theme && !['dark', 'light'].includes(o.theme)) throw new Error('--theme must be dark or light');

  const env = { ...process.env };
  if (o.tier) env.SPAR_GLYPHS = o.tier;
  if (o.theme) env.SPAR_THEME = o.theme;

  const claude = { id: 'claude', name: 'Claude', color: 'orange' };
  const chatgpt = { id: 'codex', name: 'ChatGPT', color: 'green' };
  const gemini = { id: 'gemini', name: 'Gemini', color: 'blue' };
  const router = { id: 'openrouter', name: 'OpenRouter', color: 'purple' };

  const demos = [
    { title: '1. Serve (thinking and writing)', run: async (drv, wait) => {
      const stop = drv.rally(claude, true, { mode: 'serve', step: 'Thinking', noAnim: o.noAnim });
      try {
        await wait(o.seconds * 500);
        stop.text('One two three four five six seven eight nine ten eleven twelve');
        await wait(o.seconds * 500);
      } finally { stop(); }
    } },
    { title: '2. Return (reviewing)', run: async (drv, wait) => {
      const stop = drv.rally(chatgpt, false, { mode: 'return', ballColor: claude.color, step: 'Reviewing changes', noAnim: o.noAnim });
      try { await wait(o.seconds * 1000); } finally { stop(); }
    } },
    { title: '3. Drill (tool use: command out, then reading files in)', run: async (drv, wait) => {
      const stop = drv.rally(claude, true, { mode: 'tool', toolDir: 'out', step: 'Running npm test', noAnim: o.noAnim });
      try {
        await wait(o.seconds * 500);
        stop.mode('tool', { dir: 'in' });
        stop.step('Reading lib/ui.js');
        await wait(o.seconds * 500);
      } finally { stop(); }
    } },
    { title: '4. Timeout (rate limit countdown)', run: async (drv, wait) => {
      const stop = drv.rally(claude, true, { mode: 'limit', limitDurationMs: Math.max(4000, o.seconds * 1500), noAnim: o.noAnim });
      try { await wait(o.seconds * 1000); } finally { stop(); }
    } },
    { title: '5. Develop (image generation)', run: async (drv, wait) => {
      const stop = drv.rally(chatgpt, true, { mode: 'image', step: 'Generating image', noAnim: o.noAnim });
      try { await wait(Math.max(o.seconds * 1000, 4200)); } finally { stop(); }
    } },
    { title: '6. Doubles (plan with 4 players)', run: async (drv, wait) => {
      const players = [
        { ...claude, state: 'busy' },
        { ...chatgpt, state: 'busy' },
        { ...gemini, state: 'busy' },
        { ...router, state: 'idle' },
      ];
      const stop = drv.rally(claude, true, { mode: 'plan', players, step: 'Gemini: reading files', noAnim: o.noAnim });
      try { await wait(o.seconds * 1000); } finally { stop(); }
    } },
    { title: '7. Point and Game flourishes', run: async (drv, wait) => {
      await drv.flourish('point', { scorer: chatgpt, scorerSide: 'right', left: claude, right: chatgpt, pts: { left: 1, right: 2 }, noAnim: o.noAnim });
      await wait(300);
      await drv.flourish('game', { scorer: claude, scorerSide: 'left', left: claude, right: chatgpt, pts: { left: 2, right: 2 }, noAnim: o.noAnim });
    } },
  ];

  if (!ui.TTY) {
    for (const d of demos) ui.say(`  ${d.title}`);
    return 0;
  }

  const drv = ui.createRally({ out: process.stderr, env });
  let aborted = false;
  let cancelWait = null;
  const onSigint = () => {
    aborted = true;
    cancelWait?.();
  };
  process.on('SIGINT', onSigint);
  const wait = ms => new Promise(resolve => {
    if (aborted) { resolve(); return; }
    const t = setTimeout(() => { cancelWait = null; resolve(); }, ms);
    cancelWait = () => { clearTimeout(t); cancelWait = null; resolve(); };
  });
  try {
    drv.say();
    const demoSep = drv.detectCaps(o.noAnim).tier === 'ascii' ? '-' : '·';
    drv.say(`  ${c.bold('SPAR')} ${c.dim(`${demoSep} animation demo (Ctrl-C to stop)`)}`);
    drv.say();
    for (const d of demos) {
      if (aborted) break;
      drv.say(`  ${c.dim(d.title)}`);
      await d.run(drv, wait);
    }
    drv.say();
    return aborted ? 130 : 0;
  } finally {
    process.off('SIGINT', onSigint);
  }
}

async function main() {
  // A foreign or broken launcher is repaired here. With no agy on PATH, a regular launcher file is left
  // alone (it may start an agy this shell can't see). A folder always requires manual recovery. Turn
  // scratch folders a force-killed spar left behind are removed too.
  try { sweepGeminiTurns(); }
  catch (error) { if (!error.agyBusy) process.stderr.write(`  spar could not remove old Gemini turn folders: ${error.message}\n`); }
  try {
    const startLauncher = process.platform === 'win32' ? null : fs.lstatSync(path.join(os.homedir(), GEMINI_AGENTAPI), { throwIfNoEntry: false });
    const startAgy = startLauncher ? which('agy') : null;
    if (startLauncher && (startAgy || !startLauncher.isFile())) {
      const note = ensureAgentapi({ agy: startAgy, waitMs: 0 });
      if (note) process.stderr.write(`  ${note}\n`);
    }
  } catch (error) {
    if (!error.agyBusy) process.stderr.write(`  spar could not check agy's launcher: ${error.message}\n`);
  }
  const argv = process.argv.slice(2);
  if (argv[0] === 'demo') {
    try { return await runDemo(argv.slice(1)); }
    catch (e) { ui.say(c.red(`  ${e.message}`)); return 2; }
  }
  if (argv[0] === 'image') {
    try { return await require('../lib/image').runImage(argv.slice(1)); }
    catch (e) { console.error(e.message); return 1; }
  }
  if (argv[0] === 'plan') {
    try { return await runPlan(argv.slice(1)); }
    catch (e) { ui.say(c.red(`  ${e.message}`)); return 2; }
  }
  if (argv[0] === 'budget') {
    try { return await require('../lib/ledger-cli').runBudget(argv.slice(1), line => console.log(line)); }
    catch (e) { ui.say(c.red(`  ${e.message}`)); return 2; }
  }
  if (argv.length === 1 && argv[0] === 'usage') argv.splice(0, 1, 'players', 'list');
  if (argv[0] === 'players' || argv[0] === 'keys') {
    try { return await runPlayers(argv[0] === 'keys' && argv[1] !== 'budget' ? argv : argv.slice(1), ui.say); }
    catch (e) { ui.say(c.red(`  ${e.message}`)); return 2; }
  }
  if (argv[0] === 'remote') {
    try { return await require('../lib/remote/cli').runRemote(argv.slice(1)); }
    catch (e) { console.error(e.message); return 2; }
  }
  if (argv[0] === 'sync') {
    try { return require('../lib/websync-status').runSync(argv.slice(1)); }
    catch (e) { console.error(e.message); return 2; }
  }
  if (argv[0] === 'runs') {
    try { return await require('../lib/hub/run-owner').runOwner(argv.slice(1)); }
    catch (e) { console.error(e.message); return 2; }
  }
  if (argv[0] === 'mcp') {
    try { return (await require('../lib/hub/mcp-front').runFront(argv.slice(1))) ?? 0; }
    catch (e) { console.error(e.message); return 2; }
  }
  if (['hub', 'account', 'project', 'grant', 'history', 'memory', 'alias', 'checkpoint', 'resume'].includes(argv[0])) {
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
  const named = { left: o.left !== null, right: o.right !== null };
  o.left ??= 'claude';
  if (o.left.startsWith('local:') && o.turns === 1 && !o.right) {
    o.solo = true;
    o.players = [o.left];
    o.right = o.left;
  }
  // A local player is never paired with a cloud player by default, because that would send its
  // conversation to the cloud without being asked.
  const missing = o.left.startsWith('local:') && !named.right ? '--right' : o.right?.startsWith('local:') && !named.left ? '--left' : null;
  // A code match with a local player gets its own refusal further down.
  if (!o.solo && !o.code && missing) {
    ui.say(c.red(`  Name the other player with ${missing}. A local player is not paired with a cloud player on its own. ` +
      'Name another local player to keep the match on your machine.'));
    return 2;
  }
  o.right ??= /^claude(?:@|$)/.test(o.left) ? 'codex' : 'claude';
  if (o.keyOverrides) {
    for (const side of ['left', 'right']) o[side] = apiKeys.applyKeyOverride(o[side], o.keyOverrides);
  }
  // Managed API players authenticate in process. Keep their shell credentials out of companion CLIs.
  for (const id of [o.left, o.right]) {
    const credentials = apiKeys.selectorProvider(id)?.shellCredentials;
    if (!credentials) continue;
    for (const name of Object.keys(process.env)) {
      if (credentials.test(name)) delete process.env[name];
    }
  }
  const piped = !process.stdin.isTTY;
  let task = o.rest.join(' ').trim();
  if (!task && !piped && ui.TTY) task = ((await ui.ask(`  ${c.bold('What should they spar about?')} › `)) || '').trim();
  if (!task) { if (piped) await readStdin(); ui.say(HELP); return 2; }
  // With no player named, spar --auto may seat a local player under the roster rules.
  const automatic = o.auto && !o.solo && !named.left && !named.right;
  o.rosterNotices = [];
  const skipped = automatic && !o.code ? await autoSeats(o, task, piped) : undefined;
  if (automatic && !o.code && !o.autoLocal && !o.players && !o.keepKeys) {
    await fillFreeSeat(o, task);
  }
  const defaults = ['left', 'right'].filter(side => o.auto && !named[side] && !o.solo);
  o.defaultSides = defaults;
  const usage = defaults.length && require('../lib/usage').createUsage();
  let ids;
  if (defaults.length) {
    try { ids = playerIds(); } catch { ids = Object.keys(AGENTS); }
    if (!await replacePaidSeats(o, ids, usage, defaults)) return 1;
  }
  // Every seated player counts, so one cloud player anywhere keeps the match from being local-only.
  const seated = (o.players ?? ['left', 'right', 'p3', 'p4'].map(side => o[side])).filter(id => typeof id === 'string');
  if (automatic) {
    for (const id of ids) {
      if (seated.includes(id)) continue;
      const reason = o.omitted?.get(id) ?? (usage.refusal(id) ? 'usage limit reached' : `roster limit ${seated.length}`);
      o.rosterNotices.push(skippedPlayer(id, reason));
    }
    if (!o.code) suggestFable(o.rosterNotices, task, Boolean(o.web && o.webExplicit), seated.length < 2);
  }
  if (seated.some(id => id.startsWith('local:'))) {
    try {
      if (o.code) throw new Error(require('../lib/local-player').codeRefusal);
      o.clean = apiKeys.localRedactor();
      task = o.clean(task);
      o.localAgents = {};
      for (const id of new Set(seated)) {
        if (!id.startsWith('local:')) continue;
        const agent = player(id);
        await agent.probe();
        o.localAgents[id] = agent;
      }
      if (seated.every(id => o.localAgents[id]?.kind === 'local')) {
        o.web = o.webExplicit = false;
        const skipped = skippedAlwaysPlayer();
        if (skipped) o.rosterNotices.push(skipped);
      }
    } catch (error) { ui.say(error.message); return 1; }
  }
  const local = seated.find(id => id.startsWith('local:'));
  const privacy = require('../lib/roster').privacyNotice(task, seated.filter(id => !id.startsWith('local:')),
    { seated: local && { alias: local.slice('local:'.length) }, skipped });
  if (privacy) o.rosterNotices.push(privacy);
  return matchWithHistory(o, task, piped);
}

async function replacePaidSeats(o, ids, usage, defaults) {
  const pair = defaults.map(side => o[side]);
  let top;
  if (o.code) {
    // Leave ordinary preflight refusals to runMatch. Never probe an unsafe CLI for routing.
    if (o.keepKeys || !CODE_PLATFORMS.includes(process.platform) || !pair.some(id => usage.entry(id).latest?.paid)) return true;
    try { top = findRepoTop(process.cwd()); } catch { return true; }
    if (!top) return true;
    o.pinned = new Map();
  }
  const check = id => cliProblem(id, usage, top, o);
  // A saved paid reading only applies after sign-in identifies the current account.
  for (const id of pair) {
    if (usage.entry(id).latest?.paid && !o.omitted?.has(id)) await check(id);
  }
  const paid = pair.filter(id => usage.overage(id));
  if (!paid.length) return true;

  o.omitted ??= new Map();
  for (const id of paid) o.omitted.set(id, 'on paid extra usage');
  const fixed = defaults.length === 1 ? o[defaults[0] === 'left' ? 'right' : 'left'] : null;
  const vendor = id => {
    const provider = apiKeys.parseSelector(id)?.provider ?? id.split('@')[0];
    return ({ claude: 'anthropic', codex: 'openai', gemini: 'google' })[provider] ?? provider;
  };
  const vendors = new Set(fixed ? [vendor(fixed)] : []);
  const picked = [];
  for (const id of new Set([...pair, ...usage.rank(ids)])) {
    if (paid.includes(id) || vendors.has(vendor(id))) continue;
    const cli = Object.hasOwn(AGENTS, id) || isNamedPlayer(id);
    if (!cli && (o.code || (id !== o.freePlayer?.id && id !== o.autoLocal))) continue;
    const reason = cli && await check(id);
    if (reason) { o.omitted.set(id, reason); continue; }
    vendors.add(vendor(id));
    picked.push(id);
    if (picked.length === defaults.length) {
      defaults.forEach((side, i) => { o[side] = picked[i]; });
      if (fixed) o.rosterNotices.push(skippedPlayer(paid[0], o.omitted.get(paid[0])));
      return true;
    }
  }
  ui.say(c.red('  Cannot start an automatic match because no other player is available.'));
  for (const [id, reason] of o.omitted) if (reason) ui.say(skippedPlayer(id, reason));
  return false;
}

async function cliProblem(id, usage, top, o) {
  try {
    const agent = player(id);
    if (top) {
      if (id === 'gemini' && probeStatus('gemini-code', null) === 'no_pass') return 'code mode unverified';
      if (!o.pinned.has(agent.bin)) o.pinned.set(agent.bin, pinCli(agent.bin));
      if (!o.pinned.get(agent.bin)) return 'not installed';
      if (codeProblem(top, [agent], o, () => {})) return 'unavailable for code matches';
    } else if (!pinCli(agent.bin)) return 'not installed';
    if (await agent.signedIn(false, top ? '/' : os.homedir(), top) === false) return 'not signed in';
  } catch { return 'unavailable'; }
  if (usage.overage(id)) return 'on paid extra usage';
  return usage.refusal(id) ? 'usage limit reached' : null;
}

// Until Change 2, a managed free key can fill a gap in the default pair.
// Keep a selected key pinned even if the default changes during the match.
async function fillFreeSeat(o, task) {
  const choices = require('../lib/hub/run-players').freePlayers(Boolean(o.web && o.webExplicit), task, o.rosterNotices);
  if (!choices.length) return;
  const usage = require('../lib/usage').createUsage();
  o.omitted ??= new Map();
  for (const side of ['left', 'right']) {
    const id = o[side];
    const peer = o[side === 'left' ? 'right' : 'left'];
    const vendor = peer === 'codex' ? 'openai' : 'anthropic';
    const why = o.omitted.get(id) || await cliProblem(id, usage);
    if (!why) continue;
    o.omitted.set(id, why);
    const choice = choices.find(({ id, key }) => {
      const { provider } = apiKeys.parseSelector(id);
      return provider !== vendor && (!o.keyOverrides?.has(provider) || o.keyOverrides.get(provider) === key.alias);
    });
    if (!choice) continue;
    const { provider, model, alias } = apiKeys.parseSelector(choice.id);
    const config = apiKeys.getProvider(provider);
    for (const name of Object.keys(process.env)) if (config.shellCredentials.test(name)) delete process.env[name];
    o[side] = choice.id;
    o.freePlayer = { id: choice.id, agent: config.player.makePlayer(model, { alias, key: choice.key }) };
    break;
  }
}

// Roster rules for a terminal match with no player named (lib/roster.js). The default pair is Claude and
// Codex. A local player whose key has auto-pick on takes a seat only for a private, local or offline
// request, when one of the two is capped, unavailable or signed out, or when the request asks for a free
// player. It never replaces both healthy players. Every local player that was considered and not seated gets
// a plain "skipped:" line, and a private request that goes to cloud players says so.
async function autoSeats(o, task, piped) {
  const rules = require('../lib/roster');
  let inventory = [];
  try { inventory = apiKeys.inventory('local'); } catch { return; }
  if (!inventory.length) return;
  // The prompt as it will be sent: the task, attached files and piped input.
  const texts = [task];
  for (const file of o.files) {
    try { texts.push(fs.readFileSync(file, 'utf8')); } catch { /* reported when the match starts */ }
  }
  if (piped) texts.push(o.stdinText = await readStdin());
  const bytes = rules.promptBytes(...texts);
  const entries = (await Promise.all(inventory.map(async ({ alias, default: primary }) => {
    let agent;
    try { agent = player('local:' + alias); } catch { return null; }
    return { agent, alias, name: agent.name, default: primary, reason: await rules.verdict(agent, { code: false, images: rules.wantsImage(task, o.files), bytes }) };
  }))).filter(Boolean);
  const [open, ...rest] = entries.filter(entry => !entry.reason);
  const say = ({ agent }, reason) => o.rosterNotices.push(rules.skipNotice(agent.id, reason, agent.name));
  for (const entry of entries.filter(entry => entry.reason)) say(entry, entry.reason);
  for (const entry of rest) say(entry, 'provider already represented');
  if (!open) return rules.leftOut(entries);
  const usage = require('../lib/usage').createUsage();
  const pair = [o.left, o.right];
  const outs = await Promise.all(pair.map(id => cliProblem(id, usage)));
  o.omitted = new Map(pair.map((id, index) => [id, outs[index]]));
  const healthy = pair.filter((_, index) => !outs[index]);
  const shortfall = healthy.length < 2;
  // A free request seats the local player beside the first healthy player, as a gap does. A match has two seats.
  const free = rules.freeRequest(task);
  const prefer = rules.privateRequest(task) || (!free && o.web === false && shortfall);
  const reason = !prefer && !shortfall && !free ? rules.reasons.available
    : !healthy.length ? 'no other player is available'
      : healthy.length > 1 && open.agent.busy() ? rules.reasons.busy : null;
  if (reason) {
    say(open, reason);
    return { ...open, reason };
  }
  o.autoLocal = open.agent.id;
  [o.left, o.right] = prefer ? [open.agent.id, healthy[0]] : [healthy[0], open.agent.id];
  o.rosterNotices.push(rules.pickNotice(open.agent.name, rules.pickKind({ prefer, free })));
}

function skippedAlwaysPlayer() {
  let db;
  try {
    db = require('../lib/hub/store').openHubReadOnly();
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'connector_run_settings'").get()) return;
    const always = require('../lib/hub/run-players').alwaysPlayer(db);
    if (always !== 'off' && !always.startsWith('local:')) {
      return require('../lib/roster').skippedCloud(always);
    }
  } catch { /* A terminal match needs no connector setup or SQLite. */ }
  finally { db?.close(); }
}

// A match with its history record and signal handling. spar plan runs its one planner turn through here too.
async function matchWithHistory(o, task, piped) {
  const ledger = o.noHistory ? null : require('../lib/hub/matches');
  const history = ledger?.startMatch(o, task, piped);
  const startedAt = history ? Date.parse(history.started_at) : Date.now();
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
    if (o.clean && recall.body) recall.body = o.clean(recall.body);
    if (history) history.recall = { project: recall.project };
  }
  if (history) {
    const started = persistHistory();
    if (started.created) ui.say(c.dim(`  Created the local continuity hub at ${started.file}`));
  }
  let exitCode = 1;
  let interrupted = false;
  const finish = (endedAt = Date.now()) => {
    if (!history || history.ended_at) return;
    try {
      history.ended_at = new Date(endedAt).toISOString();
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
    const endedAt = Date.now();
    interrupted = true;
    exitCode = code;
    if (history?.outcome) Object.assign(history.outcome, { ended_reason: 'interrupted', stopped: true });
    if (!o.quiet) ui.say(`  Interrupted after ${Math.round((endedAt - startedAt) / 1000)}s`);
    finish(endedAt);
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

function codeProblem(top, agents, o, say) {
  // Every file a launch runs (the CLI and, for Node-script CLIs, node itself) must live where no
  // turn can rewrite it: not in the repo, not in a temp folder.
  for (const a of agents.filter(x => !x.api)) {
    for (const f of pinnedFiles(a.bin)) {
      if (inside(f, top)) { say(c.red(`  The ${a.bin} on your PATH (${f}) is inside this repository. spar won't run it.`)); return 'cli_in_writable_location'; }
      if (inWritable(f, top)) { say(c.red(`  The ${a.bin} on your PATH (${f}) is in a temp folder the agents can write to. spar won't run it.`)); return 'cli_in_writable_location'; }
    }
  }
  const badDirs = writableConfigDirs(top);
  if (badDirs.length) { say(c.red(`  ${badDirs.join(', ')} points into this repo or a temp folder, where the agents could change your settings. Point it elsewhere for code matches.`)); return 'config_in_writable_location'; }
  const usageDir = path.join(fs.realpathSync(os.homedir()), '.spar');
  if (inWritable(path.join(usageDir, 'usage.json'), top)) {
    say(c.red('  spar usage settings are in this repo or a temp folder. Move your home outside those folders for code matches.'));
    return 'usage_in_writable_location';
  }
  for (const a of agents) {
    if (!a.configDir) continue;
    const real = fs.realpathSync(a.configDir);
    if ([a.configDir, real].some(dir => inWritable(path.join(dir, 'x'), top))) {
      say(c.red(`  ${a.id} config is in this repo or a temp folder. Move your home outside those folders for code matches.`));
      return 'profile_in_writable_location';
    }
    a.configDir = real;
  }
  if (agents.some(a => a.id === 'gemini')) {
    let agyVersion;
    try { agyVersion = cliVersion('agy', { throwIfBusy: true }); }
    catch (error) { say(c.red(`  ${error.message}`)); return 'agy_busy'; }
    const refusal = geminiCodeRefusal(agyVersion);
    if (refusal) {
      say(c.red(`  ${refusal}`));
      return agyVersion ? 'gemini_code_stale_probe' : 'gemini_code_unverified';
    }
    // A repo inside a folder the Gemini sandbox denies, or an agy inside a folder a turn can write.
    const where = geminiCodePreflight(top, { extraDeny: geminiCodeExtraDeny(agents) });
    if (where) { say(c.red(`  ${where}`)); return 'gemini_code_location'; }
  }
  const managed = [...new Set(agents.filter(a => a.bin === 'claude').flatMap(a => managedClaudeSources(a.configDir)))];
  if (managed.length && !o.allowManagedClaude) {
    say(c.red("  Your organisation manages Claude Code on this computer, so spar can't confirm Claude's sandbox settings will be in force."));
    say(c.dim(`  Found: ${managed.join(', ')}
  If you know the policy keeps the sandbox on with no network, pass --allow-managed-claude.`));
    return 'managed_claude_policy';
  }
}

async function runMatch(o, task, piped, history, persistHistory, recall) {
  const refuse = (reason, code = 1) => {
    if (o.omitted && [...o.omitted.values()].every(Boolean) && /^(missing_cli|signed_out):/.test(reason)) {
      ui.say('  Cannot start an automatic match because no other player is available.');
    }
    if (history) history.outcome = { ended_reason: 'preflight_refusal', refusal_reason: reason };
    return code;
  };
  if (o.code) {
    const config = apiKeys.selectorProvider(o.left) ?? apiKeys.selectorProvider(o.right);
    if (config) {
      ui.say(c.red(`  ${config.player.codeRefusal}`));
      return refuse('unsupported_code_player');
    }
  }
  if (o.code && o.keepKeys) {
    ui.say(c.red("  API keys aren't allowed in code matches. Run code matches on your plans."));
    return refuse('code_api_keys', 2);
  }
  // Code matches rely on each agent's OS sandbox; refuse where that hasn't been verified, before
  // checking players or running anything in the repo.
  if (o.code && !CODE_PLATFORMS.includes(process.platform)) { ui.say(c.red("  Code matches aren't supported on this platform yet.")); return refuse('unsupported_platform'); }
  if ([o.left, o.right].includes('gemini')) {
    try { await waitForGemini({ progress: note => ui.say('  ' + note), ...(o.waitForBusy === false && { timeout: 0 }) }); }
    catch (error) {
      if (!error.agyBusy) throw error;
      ui.say('  ' + error.message);
      return refuse('busy');
    }
  }
  if (o.code && [o.left, o.right].includes('gemini') && probeStatus('gemini-code', null) === 'no_pass') {
    ui.say(c.red(`  ${geminiCodeRefusal(null)}`));
    return refuse('gemini_code_unverified');
  }
  if (o.keepKeys && [o.left, o.right].some(isNamedPlayer)) {
    ui.say(c.red('  --use-api-keys cannot be used with named player profiles. Run named players on your plans.'));
    return refuse('named_profile_api_keys', 2);
  }
  let L, R;
  try {
    const agent = id => o.freePlayer?.id === id ? o.freePlayer.agent : o.localAgents?.[id] ? { ...o.localAgents[id], autoPicked: id === o.autoLocal } : player(id);
    L = agent(o.left);
    R = agent(o.right);
  }
  catch (e) { ui.say(c.red(`  ${e.message}`)); return refuse(e.message, 2); }

  const materials = [];
  for (const f of o.files) {
    try {
      const bytes = fs.readFileSync(f);
      materials.push({ name: path.basename(f), text: bytes.toString('utf8') });
      if (history) {
        const artifact = require('../lib/hub/artifacts').fileArtifact(f, bytes);
        if (artifact?.text && o.clean) artifact.text = o.clean(artifact.text);
        if (artifact) (history.artifacts ||= []).push(artifact);
      }
    }
    catch { ui.say(c.red(`  Can't read ${f}`)); return refuse(`Can't read attachment ${path.basename(f)}`, 2); }
  }
  if (piped) { const s = o.stdinText ?? await readStdin(); if (s.trim()) materials.push({ name: 'piped input', text: s }); }
  // A local player is never sent a prompt past its context window: refused here, with the reason, before
  // anything starts. (A player spar picked on its own was already checked with the same estimate.)
  {
    const rules = require('../lib/roster');
    const bytes = rules.promptBytes(task, ...materials.map(material => material.text), recall?.body);
    for (const a of [L, R].filter(seat => seat.kind === 'local')) {
      const over = rules.overContext(a, bytes);
      if (over) { ui.say(c.red('  ' + rules.oversized(a, over))); return refuse('context_too_large'); }
    }
  }

  const installed = o.pinned ?? new Map();
  for (const a of [L, R]) {
    if (a.kind === 'local' || (a.api && apiKeys.getProvider(a.id))) continue;
    if (a.api) {
      if (!process.env.OPENROUTER_API_KEY) { ui.say(c.red('  No OpenRouter key.') + c.dim(' Get one at https://openrouter.ai/settings/keys and set OPENROUTER_API_KEY.')); return refuse('openrouter_key_missing'); }
      if (o.code) { ui.say(c.red(`  ${a.name} can't edit files.`) + c.dim(' Code matches need Claude Code, Codex or Gemini on both sides.')); return refuse('unsupported_code_player'); }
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
    const problem = codeProblem(top, [L, R], o, ui.say);
    if (problem) return refuse(problem);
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
        cwd: o.code ? '/' : undefined, env: agent.id === 'gemini' ? geminiEnv(false, top) : agentEnv(false, top, config), timeoutMs: 3000,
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
  // Recheck automatic seats in case the account changed during preflight.
  if (o.defaultSides?.length) {
    const usage = require('../lib/usage').createUsage();
    const paid = o.defaultSides.map(side => o[side]).find(id => usage.overage(id));
    if (paid) {
      ui.say(skippedPlayer(paid, 'on paid extra usage'));
      return refuse('paid_overage');
    }
  }
  for (const [side, agent] of [['left', L], ['right', R]]) {
    const model = o.models[side];
    if (!model || agent.api || agent.kind === 'local' || o.kind === 'plan') continue;
    ui.say(c.dim(`  ${agent.id} model ${model}. The check and match use your ${o.keepKeys && agent.bin !== 'agy' ? 'API key' : 'plan'} and may cost more.`));
    try { await require('../lib/connector-recipes').checkModel(agent, model, { top: o.code ? top : null, keepKeys: o.keepKeys }); }
    catch (error) { ui.say(c.red(`  ${error.message}`)); return refuse('model_unavailable'); }
  }
  if (!o.solo && L.name === R.name) R.name += ' 2';
  // Before spending anyone's money: what an OpenRouter turn will roughly cost.
  for (const a of [L, R].filter(x => x.id === 'openrouter')) {
    const web = Boolean(o.web && o.webExplicit);
    let est;
    try {
      est = await openrouter.preflight(a.model, { web });
    } catch (error) {
      ui.say(c.red(`  ${error.message}`));
      return refuse('openrouter_preflight_failed');
    }
    ui.say(c.dim(`  ${a.name} via OpenRouter: likely ${openrouter.dollars(est.likely)}, est. max ${openrouter.dollars(est.maximum)} per turn ${web ? 'with web search' : 'at 4k input tokens'}.`));
  }

  const live = recall && recallForMatch(o, recall, { left: L, right: R }, history);
  // An interrupted match still drains the lookups of the turn that was running.
  if (live) recall.lookups = live.lookups;
  const opts = {
    task, materials, left: o.left, right: o.right, leftAgent: L, rightAgent: R, code: o.code, web: o.web, webExplicit: o.webExplicit, turns: o.turns,
    interactive: !o.auto && !piped && ui.TTY && !!process.stdin.isTTY,
    models: o.models, efforts: o.efforts, keepKeys: o.keepKeys, allowDirty: o.allowDirty, writeScope: o.writeScope, allowManagedClaude: o.allowManagedClaude,
    user: USER, cwd: process.cwd(), spar: SPAR, history, persistHistory, noHistory: o.noHistory,
    rosterNotices: o.rosterNotices,
    solo: o.solo, clean: o.clean, recall: live, quiet: Boolean(o.quiet), noAnim: Boolean(o.noAnim),
    onStep: o.onStep, onText: o.onText, onTurnStart: o.onTurnStart, onTurnEnd: o.onTurnEnd,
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
  // spar plan reads the turn itself and prints its own output.
  if (o.capture) { o.capture(res); return res.turns ? 0 : 1; }
  // A branch was made: always show how to keep or undo it, even if no turn finished.
  if (!res.turns && !res.gitInfo && ![L, R].some(a => a.api && apiKeys.getProvider(a.id) && a.spent > 0)) return 1;
  if (!o.solo) report(opts, res);
  if (!o.code && res.answer) {
    if (process.stdout.isTTY) ui.say(`  ${c.bold('FINAL ANSWER')}\n`);
    process.stdout.write(res.answer.trim() + '\n');
  }
  if (ui.TTY) ui.say(c.dim('\n  Want projects, your chat history and a proper app? https://spar-ai-app.github.io/spar/'));
  // A match spar stopped for safety (disallowed config, a branch switch, .git/hooks changed), or one
  // where no turn finished, exits with an error.
  return res.refused || !res.turns || (o.localAgents && res.ended === 'error') ? 1 : 0;
}

main().then(code => { process.exitCode = code; }, e => { console.error(e); process.exitCode = 1; });
