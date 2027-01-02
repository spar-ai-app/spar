#!/usr/bin/env node
'use strict';
const stopSwitch = require('../lib/stop');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { AGENTS, agyContention, agyHolder, waitForGemini, geminiCodeRefusal, geminiCodePreflight, geminiCodeExtraDeny, GEMINI_AGENTAPI, ensureAgentapi, sweepGeminiTurns } = require('../lib/agents');
const { otherWorkingPlayers, profileAccount, keyAccount, checkProfiles, seatAccount, seatName, seatNames, subscriptionChoice, validPlayer, isNamedPlayer, player, playerIds, listedPlayerIds, skippedPlayer, playerUsageFallback, runPlayers } = require('../lib/players');
const openrouter = require('../lib/openrouter');
const anthropicBudget = require('../lib/anthropic-budget');
const apiKeys = require('../lib/api-keys');
const { runCli, cliLaunch, cliVersion, which, agentEnv, geminiEnv, CODE_PLATFORMS, pinCli, pinnedFiles, inside, inWritable, writableConfigDirs, findRepoTop, managedClaudeSources, WRITABLE_WAY_OUT, terminalReason } = require('../lib/run');
const { probeStatus } = require('../lib/connector-recipes');
const { placesOf } = require('../lib/secret-check');
const { play, report, matchSchedule } = require('../lib/match');
const { registerMatch, activeSummary } = require('../lib/active');
const { watchStart, readInput } = require('../lib/waiting');
const { soloExit, soloCause, failureCause, historyProblem } = require('../lib/solo-result');
const { accept, setPlayer, setModel, active, finish } = require('../lib/solo-json-turn');
const ui = require('../lib/ui');
const { json } = require('../lib/clean');
const { c } = ui;
const pkg = require('../package.json');

function listPlayers(args) {
  if (args.length === 2 && args[0] === 'list' && args[1] === '--json') return runPlayers(args, text => process.stdout.write(text + '\n'));
  if (!args[0] || args[0] === 'list') ui.say(stopSwitch.message(stopSwitch.state()));
  return runPlayers(args, ui.say);
}

function hubCommand(args, name) {
  return require('../lib/hub/cli').runHub([name, ...args]);
}

const runs = args => require('../lib/hub/run-owner').runOwner(args);
// Use read for fixed arguments that only show information. Omit it for a hint only.
// The command can still create or update spar's own local data.
const commands = new Map(Object.entries({
  stop: { run: args => stopSwitch.command(args), error: 1 },
  demo: { run: runDemo, match: true },
  image: { run: args => require('../lib/image').runImage(args), match: true, error: 1 },
  plan: { run: args => runPlan(args), match: true },
  budget: { run: args => require('../lib/ledger-cli').runBudget(args, line => console.log(require('../lib/clean').clean(line))) },
  usage: { run: () => listPlayers(['list']), alone: true, read: [] },
  players: { run: listPlayers, read: ['list'] },
  keys: { run: args => runPlayers(args[0] === 'budget' ? args : ['keys', ...args], ui.say), read: ['list'] },
  remote: { run: args => require('../lib/remote/cli').runRemote(args), plain: true },
  sync: { run: args => require('../lib/websync-status').runSync(args), plain: true, read: ['help'] },
  status: { run: () => runs(['status']), alone: true, plain: true, read: [] },
  runs: { run: runs, plain: true, read: ['status'] },
  mcp: { run: args => require('../lib/hub/mcp-front').runFront(args), plain: true },
  mailbox: { run: args => require('../lib/hub/mailbox-cli').runMailbox(args), plain: true },
  hub: { run: hubCommand, read: ['status'] },
  account: { run: hubCommand, read: ['list'] },
  project: { run: hubCommand },
  grant: { run: hubCommand },
  history: { run: hubCommand, read: ['matches'] },
  memory: { run: hubCommand },
  alias: { run: hubCommand, read: ['list'] },
  checkpoint: { run: hubCommand },
  resume: { run: hubCommand },
  doctor: { run: doctor, parsed: true },
}));

const HELP = `
  ${c.bold('spar')} · have AI models check each other's work

  ${c.bold('Usage')}
    spar -- player list                     ask about words that look like a command
    spar "your question or task"            ask anything; they rally, you steer
    spar --code "fix the failing test"      they take turns editing this repo
    cat notes.md | spar "tighten this"      pipe in material
    spar --right openrouter:google/gemini-2.5-pro "..."   any model, your OpenRouter key
    spar image "<prompt>" [--out <file>] [--player codex] [--force]
    spar stop [--reason "reason"]            stop current and new matches
    spar stop --clear                       type resume in a terminal to restart
    spar doctor --brief                     check chat coverage and sync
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
    spar keys remove <provider> <alias> [--yes]
    spar keys budget <provider>[@alias] [--amount <usd> --expires <date>]
    spar players weekly-cap <1-100>         set the Claude subscription stop percentage
    spar players limit grok [off|capped]   show expiry or confirm for 30 days
    spar players credits grok [none|promotional|purchased|both]
                                          show or record Cursor credits, apart from the plan
    spar players signin grok              sign in Grok (via Cursor), in its own keychain (macOS)
    spar players overage <claude player> on [--amount <usd>]|off   allow paid extra usage
                                            up to an amount in total (default $5)
    spar players overage <claude player> clear   forget a used-up plan limit that Claude has reset early
    spar usage                             show player usage and reading ages
    spar players list                       show player IDs, sign-in status and usage
    spar players list --json                the same as one JSON object, for other programs
    spar players add <claude|codex> <profile>   set up a separate sign-in
    spar players confine-setup              print the one admin command for confined player users (macOS)
    spar players confine-signin <claude|codex>[@account]  store a sign-in for confined players
    spar remote setup [--tailscale] [--all-projects]
                                            guide private remote connector setup
    spar remote watch                       watch remote connector activity
    spar status                             show connector run guard trips and how long runs are kept
    spar runs guards                        view or change connector run guards
    spar runs keep <days>|forever [--yes]   remove connector runs that ended longer ago (default forever)
                                            not possible while hub sync with another computer is set up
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
    spar history show <id>                 read messages and see which files are held
    spar history status                    show held messages and attachments
    spar history release <id> | --source <source> | --account=<account> [--yes]
      Add --messages-only to keep attachments and checkpoints held.
    spar history release --checkpoint=<id>  release one checkpoint
    spar hub init                           create the local continuity store
    spar mailbox role add <scope> <role> --new-key-file <path>|--account <label>
                                            give a project chat a mailbox role
    spar mailbox publish|list|ack|status    pass small messages between project chats, see docs/HUB.md
    spar account attachments-missing <label> [--limit N] [--after ID] --json
    spar account remove <label>             remove an unused hub account
    spar account list                       list hub account metadata as JSON

  Short questions that look like command typos need confirmation.
  Press y to run a suggestion that only shows information.
  Like the command itself, it can create or update spar's own local data.
  Without a prompt, spar stops with exit code 2.
  To ask a question, put -- before the first word, after any flags.
  For example, spar --web -- player list asks about "player list".
  An exact command handles everything after it. In spar plan -- today,
  plan rejects -- as an unknown option.

  ${c.bold('Commands')}
    ${Array.from(commands.keys()).join(' ').match(/.{1,68}(?= |$)/g).map(line => line.trim()).join('\n    ')}

  ${c.bold('Options')}
        --                     before the first word, take the rest literally
        --quiet                skip only the command typo prompt
    -f, --file <path>          give them a file to work with (repeatable)
        --players a,b          choose both sides, e.g. claude:<model>,codex:<model>
                               use codex@work:<model> for a profile
                               two different models of one account can play a chat match
                               use agy:<model> for a Gemini API catalog name on subscription
    -l, --left <player>        who serves first (default: claude)
    -r, --right <player>       who returns (default: the other one of claude/codex)
                               claude, codex, gemini, grok[:model] (macOS), claude@<profile>, codex@<profile>,
                               or anthropic:<model>[@alias], gemini:<model>[@alias], openai:<model>[@alias], or openrouter:<model>
                               (e.g. openrouter:google/gemini-2.5-pro, with OPENROUTER_API_KEY set)
        --no-wait-for-busy     refuse a busy Gemini instead of waiting up to 30 minutes
        --key <provider>=<alias>  choose a key for unqualified managed API players
        --swap                 ChatGPT serves, Claude returns
        --code                 code match in the current git repo
        --write-scope <globs>  limit edits to repo paths, e.g. "src/**,*.md"
        --test-command <cmd>   a test command Claude may run in a code match, e.g.
                               "python3 -m unittest" (found by itself in most projects).
                               Repeat it for more lines. Each is allowed exactly as written,
                               flags included, and they replace what spar found
    -a, --auto                 no pauses: play until someone concedes
    -t, --turns <n>            stop after n turns (default with --auto: 6)
        --no-web               no web search except Gemini, which may still search
        --no-tools             conversation only: no file, shell, connector or SPAR tools (not with
                               --code). Gemini may still search the web. A player spar cannot
                               hold to this, Grok among them, is refused (exit code ${soloExit.unavailable} with --solo)
        --web                  allow web search in a code match (off by default)
        --left-model <m>       e.g. opus, sonnet, haiku, or a GPT model
        --right-model <m>
        --left-effort <e>      low · medium · high · xhigh · max
        --right-effort <e>
                               a local code writer uses medium, one step up for its second try
        --recall               let both players read this folder's hub project: a short brief
                               up front, and read-only search where the CLI allows it
        --recall-project <p>   recall from the named hub project instead
        --project-id <id>      recall from the hub project with this ID
    -s, --save                 print the local match history location
        --no-history           skip recording this match
                               with --solo: the player keeps no copy either, or spar refuses
        --no-anim             static status line without motion
        --allow-dirty          code match with uncommitted changes
        --keep-keys            code match on the sign-in each CLI saved (shell API keys are never used)
        --use-api-keys         chat match may use API keys from your shell, which can cost money
        --allow-managed-claude code match even though your organisation manages Claude Code
        --solo <player[:model]>  one player, one turn, nobody checks the answer
                               exit code 0 only with a complete answer
        --stream               with --solo: print the answer as it comes
        --json                 Write one JSON result for --solo (not with --stream).
    -v, --version              also: spar version
    -h, --help                 also: spar help

  ${c.bold('Exit codes of --solo')}
    0          the answer is complete, as far as the player reports it
    2          the command was wrong, a file could not be read, or piped input
               never ended; nothing was sent
    ${soloExit.limit}         a limit was reached
    ${soloExit.sign_in}         a sign-in or a key is needed
    ${soloExit.unavailable}         the player or model is unknown or not available
    ${soloExit.cut_off}         the answer was cut off; the text on stdout is not complete
    ${soloExit.history}         --no-history cannot be kept for this player; nothing was sent
    ${soloExit.other}          everything else

  ${c.bold('While they play')}
    ↵          send it to the other side
    any text   a note for the next turn (it beats everything else)
    d          done: keep the current answer

  Uses your own Claude, ChatGPT and Gemini plans through the official Claude
  Code, Codex and Antigravity CLIs. Claude API players use your own key under a
  local budget cap. OpenRouter players use your own key and bill through
  OpenRouter.
`;

// A local player's name, bare or from before a rename, becomes its current id here too.
const codexAlias = id => {
  const astra = /astra/i.test(id) && require('../lib/hub/run-players').astraPlayer(id);
  if (astra) return astra;
  const mapped = ['openai', 'chatgpt', 'gpt'].includes(id) ? 'codex' : id;
  return mapped === null || Object.hasOwn(AGENTS, mapped) ? mapped : apiKeys.currentLocal(mapped);
};

// Flags that need a second player, more turns or a code match. Each gets its own plain error.
const SOLO_CONFLICTS = [['--left', '-l'], ['--right', '-r'], ['--players'], ['--swap'], ['--auto', '-a'], ['--code'],
  ['--right-model'], ['--right-effort']];

// --solo: one named player answers once. used: the flags as they were typed.
function checkSolo(o, used) {
  if (o.json && o.solo === undefined) throw new Error('--json needs --solo <player>.');
  if (o.json && o.stream) throw new Error('--json cannot be used with --stream.');
  if (o.stream && o.solo === undefined) throw new Error('--stream needs --solo <player>.');
  if (o.solo === undefined) return;
  for (const names of SOLO_CONFLICTS) {
    if (names.some(name => used.has(name))) throw new Error(`--solo plays one player alone, so it cannot be used with ${names[0]}.`);
  }
  if (o.turns > 1) throw new Error('--solo plays one turn, so it cannot be used with --turns above 1.');
  if (!o.solo.trim() || o.solo.includes(',')) throw new Error('--solo needs the name of one player.');
  Object.assign(o, { alone: true, left: o.solo.trim(), turns: 1, solo: true });
}

function parseArgs(argv, onValid) {
  const o = { named: {}, files: [], left: null, right: null, web: null, webExplicit: false, code: false, auto: false, turns: 0, save: false, models: {}, efforts: {}, rest: [] };
  const used = new Set();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    used.add(a);
    const val = () => { const v = argv[++i]; if (v === undefined) throw new Error(`${a} needs a value`); return v; };
    switch (a) {
      case '--quiet': o.noTypoPrompt = true; break;
      case '-h': case '--help': o.help = true; break;
      case '-v': case '--version': o.version = true; break;
      case '-f': case '--file': o.files.push(val()); break;
      case '--players': {
        // PowerShell can split an unquoted pair into two arguments.
        let pair = argv[++i] || '';
        const next = argv[i + 1];
        if ((!pair.includes(',') || pair.endsWith(',')) && next && !next.startsWith('-')) {
          pair += (pair.endsWith(',') ? '' : ',') + argv[++i];
        }
        const ids = pair.split(',').map(id => id.trim());
        if (ids.length !== 2 || ids.some(id => !id || id.startsWith('-'))) {
          throw new Error('--players needs two players separated by a comma. Try --players "a,b".');
        }
        [o.left, o.right] = ids;
        o.named = { left: true, right: true };
        break;
      }
      case '-l': case '--left': o.left = val(); o.named.left = true; break;
      case '-r': case '--right': o.right = val(); o.named.right = true; break;
      case '--swap': o.left = 'codex'; o.right = 'claude'; o.named = {}; break;
      case '--wait-for-busy': o.waitForBusy = true; break;
      case '--no-wait-for-busy': o.waitForBusy = false; break;
      case '--code': o.code = true; break;
      case '--write-scope': o.writeScope = val(); break;
      case '--test-command': (o.testCommand ??= []).push(val()); break;
      case '--solo':
        if (o.solo !== undefined) throw new Error('Use --solo once.');
        o.solo = val();
        break;
      case '--stream': o.stream = true; break;
      case '--json': o.json = true; break;
      case '-a': case '--auto': o.auto = true; break;
      case '-t': case '--turns': { const v = val(); o.turns = parseInt(v, 10); if (!(o.turns >= 1) || String(o.turns) !== v.trim()) throw new Error(`--turns needs a whole number of 1 or more, not "${v}"`); break; }
      case '--no-web': o.web = false; break;
      case '--no-tools': o.noTools = true; break;
      case '--web': o.web = true; o.webExplicit = true; break;
      case '--left-model': o.models.left = val(); break;
      case '--right-model': o.models.right = val(); break;
      case '--left-effort': o.efforts.left = val(); break;
      case '--right-effort': o.efforts.right = val(); break;
      case '--recall': o.recall = true; break;
      case '--recall-project': { const v = val(); if (!v.trim()) throw new Error('--recall-project needs a project name'); o.recall = true; o.recallProject = v; break; }
      case '--project-id': { const v = val(); if (!v.trim()) throw new Error('--project-id needs a project ID'); o.recall = true; o.recallProjectId = v; break; }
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
      case '--keep-keys': o.keepCliKeys = true; break;
      case '--use-api-keys': o.keepKeys = true; break;
      case '--allow-managed-claude': o.allowManagedClaude = true; break;
      default:
        if (a === '--' && !o.rest.length) {
          o.literal = true;
          o.rest.push(...argv.slice(i + 1));
          i = argv.length;
          break;
        }
        if (a.startsWith('-') && a.length > 1) throw new Error(`Unknown option ${a}. See ${SPAR} --help`);
        o.rest.push(a);
    }
  }
  checkSolo(o, used);
  if (o.writeScope !== undefined) {
    if (!o.code) throw new Error('--write-scope requires --code.');
    require('../lib/write-scope').writeScope(o.writeScope);
  }
  if (o.testCommand !== undefined) {
    if (!o.code) throw new Error('--test-command requires --code.');
    require('../lib/test-command').parseTestCommands(o.testCommand);
  }
  if (o.keepCliKeys && !o.code && !o.keepKeys) {
    throw new Error('--keep-keys is for code matches. To let a chat match use API keys from your shell, which can cost money, pass --use-api-keys.');
  }
  o.noWeb = o.web === false;
  if (o.noTools) {
    const clash = o.code ? '--code' : o.webExplicit ? '--web' : o.keepKeys ? '--use-api-keys' : null;
    if (clash) throw new Error(`--no-tools is conversation only, so it cannot be used with ${clash}.`);
  }
  if (o.web === null) o.web = !o.code;   // web is off by default in code matches
  onValid?.(o);
  for (const side of ['left', 'right']) {
    const flag = o.alone ? 'solo' : side;
    const { id, model } = subscriptionChoice(codexAlias(o[side]));
    o[side] = id;
    if (model) {
      if (o.models[side] && o.models[side] !== model) throw new Error(`Choose one model for --${flag}.`);
      o.models[side] = model;
    }
    if (id === 'grok' && process.platform !== 'darwin') throw Object.assign(new Error(require('../lib/grok').refusal), o.alone && { unknownPlayer: true });
    if (o[side] !== null && !validPlayer(o[side])) {
      throw Object.assign(new Error(`Invalid --${flag} player ID. See ${SPAR} players list.`), o.alone && { unknownPlayer: true });
    }
  }
  return o;
}

// The options of a valid --solo --json call as it was typed ("fable" is not replaced yet), or null.
function typedJson(argv) {
  let typed = null;
  // checkSolo() has put the name in o.left and set o.solo to true. The loop after this changes o.left.
  try { parseArgs(argv, o => { typed = { options: o, asked: o.left }; }); } catch { /* A player that is not found comes after the check. */ }
  const o = typed?.options;
  return o?.json && o.alone && !o.help && !o.version ? typed : null;
}

const unfinished = 'The text on stdout is not complete.';

// How you ran spar, so hints show a command that works for you.
const SPAR = /[\\/]_npx[\\/]/.test(__dirname) ? 'npx github:spar-ai-app/spar' : 'spar';
// What the prompts call you.
const USER = 'the user';

// Reads what is recorded on this computer. Cursor itself only starts inside its sandbox, in a turn.
function grokDoctor(say) {
  const grok = require('../lib/grok');
  if (!grok.present() && !which('cursor-agent')) return;
  const refusal = grok.connectorRefusal();
  say(refusal ? `${c.dim('·')} ${grok.name}: not ready. ${refusal}`
    : `${c.green('✓')} ${grok.name}: installed, signed in and probed for this version. ${c.dim('spar checks the sign-in itself at the next turn.')}`);
  if (process.platform !== 'darwin') return;
  say('· ' + grok.limitStatus());
  say('· ' + grok.billingNotice());
  say('· ' + grok.sharedNotice);
}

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
    const renewing = a.bin === 'claude' ? require('../lib/claude-renewing') : null;
    let renewal = renewing?.state(a);
    const [v, signed] = renewal?.waiting
      ? [null, true]
      : await Promise.all([runCli(a.bin, ['--version'], { env: a.id === 'gemini' ? geminiEnv() : agentEnv(), timeoutMs: 30000, info: true }).catch(() => null), a.signedIn()]);
    renewal = renewing?.state(a);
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
    else ui.say(`  ${c.green('✓')} ${a.name}: ${ver}${signed ? c.dim(` · ${renewal?.renewing || renewal?.waiting ? renewing.listText : 'signed in'}`) : c.dim(` · sign-in unknown (sign in: ${a.login})`)}`);
    if (a.id === 'gemini') ui.say(`  · Gemini ${require('../lib/connector-gemini').geminiConnectorSignIn()}`);
  }
  const usage = require('../lib/usage').createUsage();
  const warn = message => { ok = false; ui.say(`  ${c.red('✗')} ${message}`); };
  const ids = listedPlayerIds(warn, undefined, message => ui.say(`  ${c.yellow('!')} ${message}`));
  for (const id of ids) {
    let fallback;
    try { fallback = await playerUsageFallback(player(id)); }
    catch (error) { warn(error.profileMessage || `Cannot check ${id} on this computer.`); continue; }
    try { ui.say(`  · ${id} usage: ${usage.describe(id, fallback)}`); }
    catch (error) { ui.say(`  · ${id} usage unavailable: ${error.message}`); }
  }
  try { grokDoctor(line => ui.say('  ' + line)); }
  catch (error) { ui.say('  · ' + error.message); }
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
  const hub = require('../lib/hub/store');
  if (!process.env.SPAR_PLAYER) {
    if (!hub.sqlite()) ui.say(`  · ${hub.nodeRequired}`);
    else {
      try {
        const db = hub.openHubReadOnly();
        try {
          require('../lib/hub/quarantine').status(db, line => ui.say('  ' + line));
        } finally { db.close(); }
      } catch (error) {
        if (!error.message.startsWith('No continuity hub')) ui.say('  Could not count history. ' + error.message);
      }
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

// Whether a turn in this repo could change the program of a player or the profile folder it reads.
const repoCanChange = (agent, top) => pinnedFiles(agent.bin).some(file => inWritable(file, top)) ||
  Boolean(agent.configDir && inWritable(fs.realpathSync(agent.configDir), top));

// Each Claude subscription account after its sign-in check, for the plain name "fable".
// top: the repo of a code match, so no program or config folder a turn can write is used.
// only: check these accounts instead of every one. noTools: an account that cannot be held to --no-tools has no room.
async function fableStates(top, only, noTools) {
  const rules = require('../lib/hub/subscription-fable');
  let known;
  try { known = playerIds(); } catch { known = Object.keys(AGENTS); }
  const usage = require('../lib/usage').createUsage();
  const states = [];
  for (const id of rules.claudeIds(known).filter(id => !only || only.includes(id))) {
    let signed = null, problem;
    try {
      const agent = player(id);
      if (!pinCli(agent.bin, top)) problem = 'Claude Code is not installed';
      else if (top && repoCanChange(agent, top)) {
        problem = "its claude program or config folder is in this repo or a temp folder, so spar won't run it";
      } else if (!(problem = noTools && require('../lib/connector-recipes').noToolsRefusal(agent))) {
        let method;
        signed = await agent.signedIn(false, top ? '/' : os.homedir(), top, value => { method = value; });
        if (method === 'api_key') signed = false;
        problem = usage.refusal(id);
      }
    } catch (error) { problem = error.message; }
    states.push(rules.state(usage, id, signed, problem));
  }
  return states;
}

// The terminal takes the plain name "fable" wherever it takes a player: it becomes the subscription
// account with room, or a refusal. It never becomes the paid player. pair: --players takes two arguments
// here, as in parseArgs. tried: accounts whose check has failed already, with the reason.
// Returns the arguments and fable: the accounts named by a plain name, the one spar chose, and who is next.
async function expandFable(args, { pair = false, tried = new Map() } = {}) {
  const rules = require('../lib/hub/subscription-fable');
  const flags = new Set(['-l', '--left', '-r', '--right', '--solo', '--planner', '--players', '--prefer']);
  const spots = [];
  for (let i = 0; i < args.length && args[i] !== '--'; i++) {
    if (!flags.has(args[i])) continue;
    const flag = args[i];
    spots.push([flag, ++i]);
    // PowerShell can split an unquoted --players pair into two arguments.
    if (pair && flag === '--players' && (!args[i]?.includes(',') || args[i].endsWith(',')) && args[i + 1] && !args[i + 1].startsWith('-')) spots.push([flag, ++i]);
  }
  const split = value => (value ?? '').split(',').map(item => /^(\s*(?:[^=]*=)?)(.*)$/s.exec(item));
  const named = spots.flatMap(([flag, i]) => split(args[i]).map(([, , name]) => ({ flag, name: name.trim() })));
  if (!named.some(item => rules.isName(item.name))) return { args };
  const end = args.indexOf('--');
  const options = args.slice(0, end < 0 ? args.length : end);
  const replaced = open => {
    const expanded = [...args];
    for (const [, i] of spots) {
      expanded[i] = split(args[i]).map(([whole, prefix, name]) =>
        rules.isName(name) ? prefix + rules.choiceName(rules.accountOf(name) ?? open) : whole).join(',');
    }
    return expanded;
  };
  // Help and the version need no account, so nothing is checked.
  if (['-h', '--help', '-v', '--version'].some(flag => options.includes(flag))) return { args: replaced('claude') };
  if (args.includes('--use-api-keys')) {
    return { refusal: 'With --use-api-keys "fable" would bill an API key. Name the model in full, or drop --use-api-keys.' };
  }
  const asks = flag => named.some(item => item.flag === flag && rules.isName(item.name));
  // A preference only matches a seat with a named model, which --players gives.
  if (asks('--prefer') && !asks('--players')) return { refusal: '--prefer can name "fable" only when --players does too. Add fable to --players.' };
  stopSwitch.check();
  let top;
  if (options.includes('--code')) {
    // The same preconditions as replaceCappedClaude: when one fails, nothing is started.
    const unchecked = why => ({ refusal: `"fable" was not checked and nothing was started: ${why}` });
    if (!CODE_PLATFORMS.includes(process.platform)) return unchecked('code matches are not supported on this platform.');
    try { top = findRepoTop(process.cwd()); } catch { top = null; }
    if (!top) return unchecked('a code match needs a git repository.');
    if (writableConfigDirs(top).length || inWritable(path.join(os.homedir(), '.spar', 'usage.json'), top)) {
      return unchecked('your home or a config folder is in this repo or a temp folder.');
    }
  }
  const fixed = [...new Set(named.map(item => rules.accountOf(item.name)).filter(Boolean))];
  const open = named.some(item => rules.isOpen(item.name));
  const states = rules.failed(await fableStates(top, open ? undefined : fixed, options.includes('--no-tools')), tried);
  for (const account of fixed) {
    if (!states.find(item => item.id === account)?.room) return { refusal: rules.accountRefusal(states, account) };
  }
  let chosen, others = [];
  if (open) {
    // An account that is seated without a model, or with Fable itself, is only the last choice.
    const taken = named.filter(item => item.flag !== '--prefer' && !rules.isOpen(item.name))
      .map(item => rules.accountOf(item.name) ? { id: rules.accountOf(item.name) } : subscriptionChoice(item.name))
      .filter(item => !item.model || item.model === rules.model).map(item => item.id);
    [chosen, ...others] = rules.ranked(states, taken);
    if (!chosen) return { refusal: rules.refusal(states) };
  }
  const flagged = (...names) => spots.some(([flag]) => names.includes(flag));
  // A --right fable alone must not meet the default Claude player on the left.
  return { args: replaced(chosen), fable: { chosen, others, fixed, states, tried }, rightOnly: flagged('-r', '--right') && !flagged('-l', '--left', '--players') &&
    named.some(item => ['-r', '--right'].includes(item.flag) && rules.isName(item.name)) };
}

// Whether a seat is one that a plain "fable" named.
const fableSeat = (fable, id, model) => Boolean(fable && model === require('../lib/hub/subscription-fable').model &&
  [fable.chosen, ...fable.fixed].includes(id));

// Whether a failed model check says that an account a plain "fable" uses cannot play it now. A broken
// lockdown stops everything, and a busy hub says nothing about the account.
function fableFailed(fable, id, model, error) {
  return Boolean(fableSeat(fable, id, model) &&
    !error.lockdown && (error.overage || (error.modelRefusal && error.runFailure !== 'hub_write_failed')));
}

// Gives the seat of a plain "fable" to the next account with room before anything is played. Returns its
// player, or nothing when no account is left.
function moveFable(o, agent, checks) {
  const { fable } = o;
  const sides = ['left', 'right'];
  const index = checks.both.indexOf(agent);
  while (fable.others.length) {
    const id = fable.others.shift();
    const seats = sides.map((side, seat) => ({ id: seat === index ? id : o[side], model: o.models[side] }));
    let next;
    try {
      if (!o.solo && checkProfiles(seats, { debate: !o.code }).error) throw new Error('already has a seat in this match');
      next = player(id);
    } catch (error) {
      fable.tried.set(id, error.message);
      continue;
    }
    ui.say(`  ${agent.id} could not play Fable. ${id} plays it instead, on your Claude subscription.`);
    fable.chosen = id;
    checks.both[index] = next;
    checks.used[index] = seats[index];
    // A stop for paid extra usage was about the account that is left.
    checks.meters = require('../lib/usage').createUsage({ memoryOnly: o.noHistory });
    if (o.solo) {
      o.left = o.right = id;
      o.players = [id];
    } else o[sides[index]] = id;
    if (checks.history) {
      const names = o.solo ? [id, id] : seatNames(seats);
      for (const [seat, entry] of checks.history.players.entries()) {
        const at = sides.indexOf(entry.side);
        if (at === index) checks.history.players[seat] = require('../lib/hub/matches').matchPlayer(o, entry.side, names[at]);
        else if (names[at] === seatName(seats[at])) entry.id = names[at];
      }
      // Saved before the first turn, so the seat's messages are filed under the account that plays.
      checks.persistHistory();
    }
    return next;
  }
}

// The last word when the checks of the accounts a plain "fable" may use have failed.
function fableRefusal(fable, id) {
  const rules = require('../lib/hub/subscription-fable');
  const states = rules.failed(fable.states, fable.tried);
  return id === fable.chosen ? rules.refusal(states) : rules.accountRefusal(states, id);
}

// Fable is a suggestion only. Terminal playerIds() lists CLIs and their profiles.
function suggestFable(notices, task, web, shortfall) {
  const { fable, fableFit } = require('../lib/hub/player-fit');
  if (!shortfall && !fableFit(task).score) return;
  const roster = require('../lib/hub/run-players');
  if (!roster.budgetStatus(fable, web).ok) return;
  notices.push(skippedPlayer(fable, `paid API player; name it to use it (about $${roster.turnCost(fable, web)} per turn)`));
}

// spar plan: one cheap planner chat turn drafts the pieces, plain code picks a player for each. Nothing else runs.
// Everything but the plan goes to stderr, so with --json stdout is only the JSON.
// Exit codes: 0 a full plan; 3 a plan with an unassigned piece or a one-piece fallback (JSON ok: false);
// 2 bad arguments; 1 the planner couldn't run; 128+ stopped by a signal.
const PLAN_USAGE = `${SPAR} plan "<task>" [--code] [--no-web] [--planner <player>] [--players a,b,c] [--prefer type=player] [--use-api-keys] [--no-anim] [--json]`;
// tried: the accounts that a plain "fable" already lost to a failed check, with the reason.
async function runPlan(typed, tried) {
  let args = typed;
  const plan = require('../lib/plan');
  const rules = require('../lib/roster');
  const o = { json: false, code: false, noWeb: false, planner: null, players: null, prefer: [], keepKeys: false, noAnim: false, rest: [] };
  const expanded = await expandFable(args, { tried });
  if (expanded.refusal) { ui.say(c.red('  ' + expanded.refusal)); return 1; }
  args = expanded.args;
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
  o.planner = codexAlias(o.planner);
  if (o.players) o.players = o.players.map(codexAlias);
  if (o.players?.some(id => id.startsWith('local:'))) task = apiKeys.localRedactor()(task);
  const choices = new Map();
  // An account named with two different models holds a seat per model, called by its seat name. Two IDs can
  // be one account: the default one with its folder set to a profile, or every profile on an environment key.
  const picks = (o.players ?? []).map(subscriptionChoice);
  const accountKey = ({ id }) => (o.keepKeys && keyAccount(id)) || profileAccount(id);
  const seated = new Map(), aliases = new Map();
  for (const key of new Set(picks.map(accountKey))) {
    const group = picks.filter(pick => accountKey(pick) === key);
    if (group.length < 2) continue;
    // Bare aliases select one candidate. Keep the explicit model when there is one.
    const named = group.filter(pick => pick.model);
    if ((group.length === 2 && named.length === 1) ||
        (!named.length && new Set(group.map(pick => pick.id)).size === group.length)) {
      for (const pick of group) aliases.set(pick.id, (named[0] ?? group[0]).id);
      continue;
    }
    const { error } = checkProfiles(group, { keepKeys: o.keepKeys, debate: true });
    if (error) { ui.say(c.red('  ' + error)); return 1; }
    if (named.length > 1) for (const { id } of group) seated.set(id, group[0].id);
  }
  function account(selector) {
    const { id, model } = subscriptionChoice(selector);
    if (model && seated.has(id)) {
      const name = seatName({ id, model });
      choices.set(name, model);
      return name;
    }
    if (model) {
      if (choices.has(id) && choices.get(id) !== model) throw new Error(`Choose one model for ${id}.`);
      choices.set(id, model);
    }
    return id;
  }
  o.planner = account(o.planner);
  if (o.players) o.players = o.players.map(account);
  const grok = require('../lib/grok');
  const isGrok = id => id !== null && seatAccount(id) === 'grok';
  const withGrok = [o.planner, ...(o.players ?? [])].some(isGrok);
  if (withGrok && process.platform !== 'darwin') throw new Error(grok.refusal);
  if (withGrok && o.noWeb) throw new Error(grok.noWeb);
  if (o.planner !== null && !validPlayer(seatAccount(o.planner))) throw new Error(`Invalid --planner player ID. See ${SPAR} players list.`);
  if (o.planner !== null && !plan.eligible(o.planner, 'plan')) throw new Error(`${o.planner} can't plan. Use a Claude, Codex, Gemini or Grok player.`);
  // Code pieces run only on subscriptions (as in code matches), so a --code plan on API keys could assign nothing.
  if (o.code && o.keepKeys) throw new Error("--use-api-keys can't be used with --code: code pieces run only on your plans. Drop one of them.");
  if (o.players && !o.players.length) throw new Error('--players needs at least one player ID.');
  for (const id of o.players ?? []) if (!validPlayer(seatAccount(id))) throw new Error(`Invalid player ID ${id} in --players. See ${SPAR} players list.`);

  if (aliases.size) o.players = [...new Set(o.players.map(id => aliases.get(id) ?? id))];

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
  // top: the repo of a --code plan. As in a code match, no program or config folder a turn can write is used.
  let top = null;
  if (o.code) {
    try { top = findRepoTop(process.cwd()); } catch { /* no repo to guard against */ }
  }
  const store = require('../lib/usage').createUsage();
  const usage = {};
  const localWarnings = [];
  const check = async id => {
    // Usage, limits and sign-in belong to the account, whatever the seat's model.
    const base = seatAccount(id);
    if (base === 'grok') {
      // The same checks as before a chat turn. They start nothing.
      const problem = grok.connectorRefusal();
      if (problem) return { problem: problem.replace(/\.$/, '') };
      usage[id] = plan.usageFor(store, base);
      return { descriptor: { id, account: base, model: choices.get(id), kind: base, api: false, billing: 'unknown', optIn: Boolean(o.players?.includes(id)) } };
    }
    let a;
    try { a = player(base); } catch (e) { return { problem: e.message }; }
    if (a.kind === 'local') {
      try { await a.probe(); } catch (error) { return { problem: error.message }; }
      usage[id] = {};
      const forecast = a.estimate(rules.promptBytes(task));
      if (forecast) localWarnings.push(forecast.warning);
      return { descriptor: { ...a.descriptor, name: a.name, optIn: true } };
    }
    // With the environment key kept, every Claude or Codex profile counts as that CLI's key account.
    let account = a.api ? undefined : (o.keepKeys && keyAccount(id)) || profileAccount(id);
    if (a.api) {
      if (a.id === 'openrouter' && !process.env.OPENROUTER_API_KEY?.trim()) return { problem: 'no OpenRouter key' };
      const config = apiKeys.selectorProvider(id);
      if (config) {
        try {
          const { provider, alias } = apiKeys.parseSelector(id);
          const key = apiKeys.resolveConfigured(provider, alias);
          if (key) account = provider + '@' + key.id;
          if (!config.player.hasKey(undefined, key ?? undefined)) return { problem: `no ${config.keyName} key` };
        } catch (error) { return { problem: error.message }; }
      }
    } else {
      let found = null;
      try { found = pinCli(a.bin, top); } catch { /* treated as not installed */ }
      if (!found) return { problem: 'not installed' };
      if (top && (writableConfigDirs(top).length || repoCanChange(a, top))) {
        return { problem: `its ${a.bin} program or config folder is in this repo or a temp folder, so spar won't run it` };
      }
      const held = a.bin === 'agy' && agyContention();
      if (held) return { problem: held.message };
      if (a.signedIn && await a.signedIn(false, top ? '/' : os.homedir(), top) === false) return { problem: 'not signed in' };
    }
    let fallback;
    try { fallback = await playerUsageFallback(a, store, undefined, top); } catch { /* usage unknown */ }
    usage[id] = plan.usageFor(store, base, fallback);
    // Paid: an API player, a CLI on API keys in this run (Gemini never uses them), or a Claude player
    // that may bill extra usage (paid overage turned on) or runs under a managed (organisation) policy.
    let overage = false, managed = false;
    if (a.bin === 'claude') {
      try { overage = store.entry(base)?.allow_overage === true; } catch { overage = true; /* unreadable: assume it may bill overage */ }
      try { managed = managedClaudeSources(a.configDir).length > 0; } catch { managed = true; }
    }
    const paid = Boolean(a.api) || (o.keepKeys && a.id !== 'gemini') || overage || managed;
    return { descriptor: { id, account, model: choices.get(id), kind: plan.kindOf(id), api: Boolean(a.api), paidPlanner: overage || managed, billing: paid ? 'paid' : 'subscription', optIn: Boolean(o.players?.includes(id)) } };
  };
  // A plain "fable" whose account fails a check: nothing is planned yet, so the plan starts again with the
  // next account. With none left, or for a name that fixes its account, the plan is refused.
  const ofFable = id => fableSeat(expanded.fable, seatAccount(id), choices.get(id));
  const loseFable = (id, why) => {
    const { fable } = expanded;
    const base = seatAccount(id);
    fable.tried.set(base, why);
    if (base === fable.chosen && fable.others.length) {
      ui.say(`  ${base} could not play Fable: ${ui.clean(why).replace(/[.\s]+$/, '')}. Trying the next Claude account.`);
      return runPlan(typed, fable.tried);
    }
    ui.say(c.red('  ' + fableRefusal(fable, base)));
    return 1;
  };
  const available = [];
  const considered = [];
  for (const id of [...new Set(o.players ?? playerIds())]) {
    // Without --players an account found under two names is listed once, under the name --planner uses if any.
    const twin = other => other !== id && accountKey({ id: other }) === accountKey({ id });
    if (!o.players && ((o.planner && twin(o.planner)) || available.some(p => twin(p.id)))) continue;
    const { descriptor, problem } = await check(id);
    const lost = o.players && ofFable(id) && (problem || usage[id]?.blocked);
    if (lost) return loseFable(id, lost);
    if (problem) {
      if (!o.players) considered.push(skippedPlayer(id, problem));
      if (o.players || o.json) ui.say(c.dim(`  Skipping ${id}: ${problem}.`));
      continue;
    }
    available.push(descriptor);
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

  // Without a named model spar cannot tell whether the account plays the avoided one, so the seat stays out.
  const unsure = new Set();
  for (const { type, player: pattern, from } of directives) {
    if (type !== 'avoid') continue;
    for (const p of available.filter(p => plan.avoids(pattern, p) && !plan.matchesPattern(pattern, p))) {
      unsure.add(`  ${from} avoids ${pattern}, and the default model of ${p.id} is not known, so ${p.id} gets no piece. To use it, name a model in --players, like ${p.id}:<model>.`);
    }
  }
  for (const line of unsure) ui.say(c.yellow(line));
  const locals = available.filter(p => p.kind === 'local' && p.optIn);
  const localOnly = Boolean(o.players?.length && o.players.every(id => id.startsWith('local:')));
  if (localOnly && o.planner) throw new Error('A local-only plan cannot use a cloud planner.');
  if (localOnly && !locals.length) return 1;
  if (locals.length) {
    for (const p of locals) ui.say('  ' + p.id + ' via local_openai | local | $0 | ' + p.runs_on);
  }
  // Planner: --planner (checked like any candidate), else the least used signed-in subscription player that can plan.
  const avoided = p => directives.some(d => d.type === 'avoid' && plan.avoids(d.player, p));
  // A Claude planner without a named model plays haiku, so a directive about claude:haiku covers that turn.
  const plannerModel = id => choices.get(id) ?? (plan.kindOf(id) === 'claude' ? 'haiku' : undefined);
  // The model a seat really plays, where spar knows it. checked: the seats that had a model check.
  const reported = new Map(), checked = new Set();
  const plannerSeat = id => ({ id, account: accountKey({ id }), model: plannerModel(id), reported: reported.get(id) });
  // Grok's model name is asked for before a directive with a model is applied to it, so until then only a
  // directive that certainly means it keeps it from planning.
  const avoidedPlanner = p => isGrok(p.id) && !checked.has(p.id)
    ? directives.some(d => d.type === 'avoid' && plan.matchesPattern(d.player, p)) : avoided(p);
  const refuseAvoided = id => {
    if (ofFable(id) && seatAccount(id) === expanded.fable.chosen && expanded.fable.others.length) return loseFable(id, 'avoided by a directive');
    const named = directives.some(d => d.type === 'avoid' && plan.matchesPattern(d.player, plannerSeat(id)));
    const hint = named ? '' : ` Its default model is not known. Name one, like ${id}:<model>.`;
    ui.say(c.red(`  ${id} couldn't plan this task: avoided by a directive.${hint}`));
    return 1;
  };
  const refusePlanner = async (id, why) => {
    if (ofFable(id)) return loseFable(id, why);
    const alternatives = usage[id]?.blocked && store.weekly(seatAccount(id))
      ? await workingPlayers(store, top) : '';
    ui.say(c.red(`  ${id} couldn't plan this task: ${ui.clean(why)}.${alternatives}`));
    return 1;
  };
  // A model check can learn of a limit, so the Claude limits are read again after each one.
  const refreshClaude = () => {
    for (const id of Object.keys(usage)) {
      const base = seatAccount(id);
      if (/^claude(?:@|$)/.test(base)) usage[id] = plan.usageFor(store, base);
    }
  };
  let told = false;
  const pickPlanner = () => {
    // The planner drops API keys, but overage and managed policies can still charge for the turn.
    const able = available
      .filter(p => !p.api && (!p.paidPlanner || p.optIn) && !usage[p.id].blocked && !avoidedPlanner(plannerSeat(p.id)))
      .filter(p => plan.eligible({ ...p, billing: 'subscription' }, 'plan'))
      .map((p, i) => ({ ...plannerSeat(p.id), i, used: usage[p.id].used ?? plan.USED_UNKNOWN }));
    const rule = directives.filter(d => d.type === 'plan').at(-1);
    const named = rule ? able.filter(p => plan.matchesPattern(rule.player, p)) : [];
    if (rule && !named.length && !told) {
      ui.say(c.dim(`  ${rule.from} asked for ${rule.player} to plan, not available.`));
      told = true;
    }
    // Naming Grok for pieces is not asking it to plan. It does when nobody else named can.
    const late = p => Number(isGrok(p.id));
    return (named.length ? named : able).sort((a, b) => late(a) - late(b) || a.used - b.used || a.i - b.i)[0]?.id ?? null;
  };
  let planner = o.planner;
  if (planner) {
    if (avoidedPlanner(plannerSeat(planner))) return refuseAvoided(planner);
    const { problem } = available.some(p => p.id === planner) ? {} : await check(planner);
    const why = problem || (usage[planner]?.blocked && `out of usage (${usage[planner].blocked})`);
    if (why) return refusePlanner(planner, why);
  }
  const checkSeat = async (id, model) => {
    const base = seatAccount(id);
    if (base === 'grok') {
      // Its turn checks the model itself. Asked here only for the name, before a directive is applied to it.
      checked.add(id);
      reported.set(id, (await grok.prepare(model)).model);
      return;
    }
    ui.say(c.dim(`  ${base} model ${model}. The model check uses your plan and may cost more.`));
    checked.add(id);
    const controller = new AbortController();
    const unwatch = stopSwitch.watch(error => controller.abort(error));
    try { reported.set(id, await require('../lib/connector-recipes').checkModel(player(base), model, { usage: store, top, signal: controller.signal, say: text => ui.say(c.dim(`  ${text}`)) }) ?? model); }
    catch (error) { stopSwitch.check(); throw error; }
    finally { unwatch(); }
    stopSwitch.check();
  };
  // Only the planner plays now, so only its model is checked. A match checks the models of its own players
  // when it starts. Claude reads from the environment which model a short name such as opus stands for, so
  // that much is known here without a check.
  for (const [id, model] of choices) {
    const target = plan.kindOf(id) === 'claude' && process.env[`ANTHROPIC_DEFAULT_${model.toUpperCase()}_MODEL`];
    if (target && available.some(p => p.id === id)) reported.set(id, target);
  }
  if (!o.planner) planner = pickPlanner();
  // Settings can also point the planner at an avoided model. Haiku, which spar picks for a Claude planner
  // without a named model, is checked only when a directive avoids a Claude model.
  const avoidsClaudeModel = directives.some(d => d.type === 'avoid' && /^claude[^:]*:/.test(d.player));
  const avoidsGrokModel = directives.some(d => d.type === 'avoid' && /^grok:/.test(d.player));
  while (planner) {
    const needed = isGrok(planner) ? avoidsGrokModel : choices.has(planner) || (avoidsClaudeModel && plan.kindOf(planner) === 'claude');
    if (!checked.has(planner) && needed) {
      try { await checkSeat(planner, plannerModel(planner)); }
      catch (error) {
        if (!fableFailed(expanded.fable, seatAccount(planner), plannerModel(planner), error)) throw error;
        ui.say(c.red(`  ${error.message}`));
        return loseFable(planner, error.message);
      }
      refreshClaude();
    }
    const off = avoidedPlanner(plannerSeat(planner)), limit = usage[planner].blocked;
    if (!off && !limit) break;
    if (o.planner) return off ? refuseAvoided(planner) : refusePlanner(planner, `out of usage (${limit})`);
    // A plain "fable" that --players names moves to its next account, as when its first check finds the limit.
    if (!off && o.players && ofFable(planner)) return loseFable(planner, `out of usage (${limit})`);
    planner = pickPlanner();
  }
  // Settings can point two names at one model, so the models spar knows of are compared too.
  if (seated.size) {
    const used = [...choices].filter(([id]) => o.players.includes(id) && seated.has(seatAccount(id)) && available.some(p => p.id === id));
    const { error } = checkProfiles(used.map(([id, model]) => ({ id: seatAccount(id), model: reported.get(id) ?? model })), { keepKeys: o.keepKeys, debate: true });
    if (error) { ui.say(c.red('  ' + error)); return 1; }
  }
  // A haiku check for planning only is not the model of the seat's pieces, unless it hit an avoided model.
  for (const seat of available) if (choices.has(seat.id) || avoided(plannerSeat(seat.id))) seat.reported = reported.get(seat.id);
  // A fallback without a cloud planner must not assign the task to local players alone.
  if (!o.players && planner) await addAutomaticLocals();
  // Only the planner receives the task now. Piece assignments are proposals.
  const candidate = available.find(p => p.kind === 'local');
  const privacy = rules.privacyNotice(task, planner ? [planner] : [], {
    seated: candidate && { alias: candidate.id.slice('local:'.length) }, skipped,
  });
  if (privacy) ui.say('  ' + privacy);
  // The player behind a seat, shown under its seat name when two seats share the account.
  const seatPlayer = id => {
    const base = seatAccount(id);
    const agent = base === 'grok' ? unusedSeat(base) : player(base);
    return base === id ? agent : { ...agent, name: id };
  };
  if (!withGrok && directives.some(d => d.type !== 'avoid' && plan.matchesPattern(d.player, 'grok'))) ui.say(c.dim('  ' + grok.planNotice));
  if (available.some(p => p.kind === 'grok') || (planner && isGrok(planner))) ui.say('  ' + grok.runNotice);
  let pieces = null, problem = null;
  if (localOnly) pieces = plan.fallbackPieces(task, o.code);
  else if (!planner) problem = 'no signed-in chat player is available to plan';
  else {
    let reply = null, status, seatLost;
    // A cheap turn: Claude on haiku; Codex and Gemini on low effort (no model names are guessed).
    const kind = plan.kindOf(planner);
    const pool = available.filter(p => !avoided(p));
    // In a chat the owner's own words are not judged, but SPAR.md is a file of the folder.
    if (isGrok(planner) && spar.context) {
      require('../lib/secret-check').refuseSecrets(grok.name, [{ name: 'SPAR.md', text: spar.context, file: true }], 'choose another planner');
      ui.say('  ' + grok.contextNotice);
    }
    ui.say(c.dim(`  Asking ${planner} to split the task.`));
    let stopPlan = null;
    let roster = null;
    if (ui.TTY) {
      let plannerAgent;
      try { plannerAgent = seatPlayer(planner); } catch { plannerAgent = { id: planner, name: planner, color: 'orange' }; }
      roster = (pool.length ? pool : available).slice(0, 6).map(p => {
        let info;
        try { info = seatPlayer(p.id); } catch { info = { id: p.id, name: p.id, color: 'blue' }; }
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
      files: [], left: seatAccount(planner), right: seatAccount(planner), web: false, webExplicit: false, code: false, auto: true, turns: 1, save: false,
      models: plannerModel(planner) ? { left: plannerModel(planner) } : {}, efforts: ['claude', 'grok'].includes(kind) ? {} : { left: 'low' }, rest: [], quiet: true,
      noAnim: o.noAnim,
      onTurnStart: agent => { setBusy(planner); stopPlan?.step(`${agent.name}: splitting task`); },
      onStep: (step, agent) => { stopPlan?.step(`${agent.name}: ${step}`); },
      onText: (current, agent) => { stopPlan?.step(`${agent.name}: writing (${ui.words(current)} words)`); },
      onTurnEnd: () => { setBusy(null); },
      // Recorded like every chat, tagged as a plan turn so recall leaves it out. No recall brief or
      // recall tools for the planner either: it splits the task, it does not read the hub.
      kind: 'plan', recall: false, recallProject: null,
      // The planner is a chat turn, but its checks keep the guards of the --code plan.
      guardTop: top,
      // Its account can still fail a check before the turn.
      onSeatLost: why => { seatLost = why; },
      capture: res => { reply = res.log[0]?.text ?? null; },
    };
    try {
      status = await matchWithHistory(m, plan.plannerTask(task, { code: o.code, roster: plan.rosterLines(pool, { code: o.code, web: !o.noWeb }), context: spar.context, byPiece: plan.hasGrok(pool) }), false);
    } catch (e) { ui.say(c.red(`  ${e.message}`)); status = 1; }
    finally { stopPlan?.(); }
    // Stopped (Ctrl-C and the like): no plan, same exit status.
    if (status >= 128) return status;
    if (reply === null && seatLost && ofFable(planner)) return loseFable(planner, seatLost);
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
  // A model check or the planner itself may have used the remaining headroom.
  refreshClaude();
  const planned = plan.assign(pieces, available, usage, { directives, code: o.code, web, local: policy });
  const byPiece = plan.hasGrok(available);
  for (const p of planned) {
    for (const r of p.refused) ui.say(c.yellow(`  Piece ${p.id}: ${r.from} asked for ${r.player}, refused: ${r.reason}.`));
  }
  const assigned = new Set(planned.map(piece => piece.player));
  const code = o.code || planned.some(piece => piece.type === 'code');
  // A local player spar picked on its own is disclosed like a named one: where it runs, cost and what it takes.
  const picked = available.filter(p => p.kind === 'local' && !p.optIn && assigned.has(p.id));
  const disclosed = [...locals, ...picked];
  for (const p of picked) ui.say('  ' + p.id + ' via local_openai | local | $0 | ' + p.runs_on);
  const otherPlayers = available.some(p => usage[p.id].blocked && store.weekly(seatAccount(p.id))) ? await workingPlayers(store, top) : '';
  const notices = available.filter(p => !assigned.has(p.id)).map(p => {
    const skip = reason => skippedPlayer(p.id, reason, p.kind === 'local' ? p.name : undefined);
    if (avoided(p)) return skip('avoided by a directive');
    if (usage[p.id].blocked) {
      const reason = store.weekly(seatAccount(p.id));
      return skip(reason ? reason + otherPlayers : 'usage limit reached');
    }
    const matching = planned.filter(piece => plan.eligible(p, piece.type, { code, web: plan.needsWeb(piece, web, byPiece) }));
    if (!matching.length && p.kind === 'local' && planned.some(piece => piece.type === 'research' && plan.needsWeb(piece, web, byPiece))) return skip(rules.reasons.web);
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
  if (!web && [planner, ...assigned].some(id => plan.kindOf(id) === 'gemini')) {
    notices.push(require('../lib/connector-recipes').geminiWebWarning);
  }
  if ([planner, ...assigned].some(id => id && isGrok(id))) notices.push(grok.runNotice, grok.billingNotice());
  if (free && !policy.prefer) for (const p of picked) notices.push(rules.pickNotice(p.name, 'free'));
  if (privacy && o.json) notices.push(privacy);
  const ok = !problem && planned.every(p => p.player);
  // Two models of one account draw on the same limits, so the account is listed once. seat_accounts says
  // which usage entry belongs to a seat.
  // Use the first account name in the group even when the default points to a named profile.
  const accountUsage = {}, seatAccounts = {};
  for (const [id, info] of Object.entries(usage)) {
    const base = seatAccount(id);
    const account = seated.get(base) ?? base;
    if (id !== account) seatAccounts[id] = account;
    const previous = accountUsage[account];
    if (!previous || info.blocked || (!previous.blocked && (info.used ?? -1) > (previous.used ?? -1))) accountUsage[account] = info;
  }
  if (o.json) {
    process.stdout.write(json({ version: plan.VERSION, ok, task, planner, fallback: problem, plan_only: true,
      ...(disclosed.length && { local_only: localOnly, web, disclosures: disclosed.map(item => ({ ...item, local_only: localOnly, web: false })) }),
      players: available.map(p => p.id), ...(choices.size && { models: Object.fromEntries(choices) }), directives, usage: accountUsage, ...(Object.keys(seatAccounts).length && { seat_accounts: seatAccounts }), ...(notices.length && { notices }),
      pieces: planned.map(p => ({ id: p.id, title: p.title, type: p.type, size: p.size, brief: p.brief, depends: p.depends, ...(byPiece && p.type === 'research' && { web: plan.needsWeb(p, web, true) }),
        player: p.player, source: p.source, billing: p.billing, mode: p.mode, cost_estimate: p.cost_estimate,
        score: p.score, score_breakdown: p.score_breakdown, runners_up: p.runners_up, proposed: p.proposed,
        refused: p.refused, reason: p.reason })) }, 2) + '\n');
  } else {
    for (const [id, model] of choices) console.log(ui.clean(`${id} model ${model}`));
    for (const line of plan.formatPlan(planned, byPiece ? web : undefined)) console.log(ui.clean(line));
    for (const line of notices) console.log(ui.clean(line));
    console.log('Plan only. Nothing was run.');
  }
  return ok ? 0 : 3;
}

async function readStdin(o) {
  o.preparing?.step('waiting for piped input to end (standard input is open)');
  const text = await readInput(process.stdin);
  o.preparing?.step('checking the players');
  return text;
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
    ui.say(`  ${c.bold('SPAR')} ${c.dim(`${demoSep} animation demo (Ctrl-C to stop)`)}`);
    drv.say();
    for (const d of demos) {
      if (aborted) break;
      ui.say(`  ${c.dim(d.title)}`);
      await d.run(drv, wait);
    }
    drv.say();
    return aborted ? 130 : 0;
  } finally {
    process.off('SIGINT', onSigint);
  }
}

function prepareGeminiLauncher() {
  // A foreign or broken launcher is repaired here. With no agy on PATH, a regular launcher file is left
  // alone (it may start an agy this shell can't see). A folder always requires manual recovery. Turn
  // scratch folders a force-killed spar left behind are removed too.
  try { sweepGeminiTurns(); }
  catch (error) { if (!error.agyBusy) process.stderr.write(`  spar could not remove old Gemini turn folders: ${ui.clean(error.message)}\n`); }
  try {
    const startLauncher = process.platform === 'win32' ? null : fs.lstatSync(path.join(os.homedir(), GEMINI_AGENTAPI), { throwIfNoEntry: false });
    const startAgy = startLauncher ? which('agy') : null;
    if (startLauncher && (startAgy || !startLauncher.isFile())) {
      const note = ensureAgentapi({ agy: startAgy, waitMs: 0 });
      if (note) process.stderr.write(`  ${ui.clean(note)}\n`);
    }
  } catch (error) {
    if (!error.agyBusy) process.stderr.write(`  spar could not check agy's launcher: ${ui.clean(error.message)}\n`);
  }
}

// Adjacent swapped letters count as one edit. Inputs are bounded before this runs.
function distance(a, b) {
  const rows = [Array.from({ length: b.length + 1 }, (_, i) => i)];
  for (let i = 1; i <= a.length; i++) {
    const row = rows[i] = [i];
    const prev = rows[i - 1];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + Number(a[i - 1] !== b[j - 1]));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        row[j] = Math.min(row[j], rows[i - 2][j - 2] + 1);
      }
    }
  }
  return rows[a.length][b.length];
}

const features = new Map([['websync', 'sync'], ['connector', 'status'], ['daywalker', 'status']]);

// Command words of other programs. Alone they are a mistake here, not a question.
const foreignCommands = new Set(['login', 'logout', 'signin', 'signout', 'setup', 'init', 'install', 'uninstall',
  'update', 'upgrade', 'config', 'settings', 'list', 'ls', 'models', 'commands', 'start', 'restart', 'quit', 'exit', 'whoami']);

function suggestion(words) {
  if (!words.length || words.length > 3 || !words.every(word => /^[a-zA-Z0-9-]{1,32}$/.test(word))) return;
  const first = words[0].toLowerCase();
  if (features.has(first)) return features.get(first);
  const limit = first.length <= 5 ? 1 : 2;
  let best = limit + 1;
  let nearest;
  for (const name of commands.keys()) {
    const edits = distance(first, name);
    if (edits < best) {
      nearest = name;
      best = edits;
    }
  }
  return nearest;
}

async function confirmCommand(name, o) {
  // Never copy arbitrary trailing arguments into a hint or a corrected command.
  const { read } = commands.get(name);
  const command = [name, ...(read || [])];
  const first = o.rest[0];
  const hint = `${first} is not a spar command. Did you mean \`spar ${command.join(' ')}\`?`;
  if (!process.stdin.isTTY || !process.stderr.isTTY || o.auto || o.noTypoPrompt) {
    const example = read?.length && o.rest[1] === read[0] ? first + ' ' + read[0] : first;
    ui.say(`${hint} To ask instead, start with spar -- ${example}`);
    return 2;
  }
  const yes = read ? '[y] run it, ' : '';
  const answer = await ui.ask(`${hint} ${yes}[q] ask the players this as a question, [n] stop `);
  if (answer === 'q') return;
  if (answer === 'y' && read) return runCommand(name, read);
  return 2;
}

async function runCommand(name, args) {
  const command = commands.get(name);
  try { return (await command.run(args, name)) ?? 0; }
  catch (e) {
    if (command.plain || command.error) console.error(ui.clean(e.message));
    else ui.say(c.red(`  ${e.message}`));
    return command.error || 2;
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const [name, ...args] = argv;
  if (name === 'doctor' && args.length === 1 && args[0] === '--brief') return require('../lib/hub/overview').brief();
  if (name === 'stop') return runCommand(name, args);
  const command = commands.get(name);
  const capture = name === 'history' && (args[0] === 'capture' ||
    (args[0] === 'autocapture' && ['tick', 'on'].includes(args[1])));
  if (capture || command?.match) stopSwitch.check();
  if (!stopSwitch.state()) prepareGeminiLauncher();
  if (command && !command.parsed && (!command.alone || !args.length)) {
    return runCommand(name, args);
  }
  const expanded = await expandFable(argv, { pair: true });
  const typed = typedJson(argv);
  if (expanded.refusal) {
    if (typed) accept(typed.options, typed.asked);
    ui.say(c.red(`  ${expanded.refusal}`));
    return argv.includes('--solo') ? soloExit.unavailable : 2;
  }
  let o;
  try { o = parseArgs(expanded.args); } catch (e) {
    if (typed && e.unknownPlayer) accept(typed.options, typed.asked);
    ui.say(c.red(`  ${e.message}`));
    return e.unknownPlayer ? soloExit.unavailable : 2;
  }
  o.fable = expanded.fable;
  // With -- or --solo the words are the question.
  const words = o.literal || o.alone ? [] : o.rest.map(word => word.toLowerCase());
  const only = words.length === 1 ? words[0] : null;
  if (o.help || only === 'help' || (words.length === 2 && words[0] === 'help' && commands.has(words[1]))) { ui.say(HELP); return 0; }
  if (o.version || only === 'version') { console.log(pkg.version); return 0; }
  if (o.json) accept(o, typed.asked);
  // With --solo the whole text is the question, also when it looks like a command.
  if (!o.literal && !o.alone) {
    const parsed = commands.get(o.rest[0]);
    if (parsed?.parsed) {
      if (o.code) { ui.say(c.red('  doctor checks your setup; run it without --code.')); return 2; }
      ui.say(stopSwitch.message(stopSwitch.state()));
      return parsed.run();
    }
    const near = suggestion(o.rest);
    if (near) {
      const result = await confirmCommand(near, o);
      if (result !== undefined) return result;
    } else if (foreignCommands.has(only)) {
      ui.say(`${o.rest[0]} is not a spar command. See ${SPAR} --help. To ask instead, start with spar -- ${o.rest[0]}`);
      return 2;
    }
  }
  stopSwitch.check();
  const named = { left: o.left !== null, right: o.right !== null };
  o.left ??= expanded.rightOnly ? 'codex' : 'claude';
  if (o.alone || (o.left.startsWith('local:') && o.turns === 1 && !o.right)) {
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
    for (const [provider, alias] of o.keyOverrides) if (![o.left, o.right].some(id => apiKeys.parseSelector(id)?.provider === provider)) { ui.say(c.red(`  --key ${provider}=${alias} is not used: no ${provider}:<model> player is in this match.`)); return 2; }
    for (const side of ['left', 'right']) o[side] = apiKeys.applyKeyOverride(o[side], o.keyOverrides);
    if (o.solo) o.players = [o.left];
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
  o.preparing = watchStart(line => ui.say(c.dim('  ' + line)));
  if (!task) { if (piped) await readStdin(o); ui.say(HELP); return 2; }
  // One check suffices because autoSeats is chat-only and code replacements never include local players.
  const { localCodeRefusal } = require('../lib/roster');
  const initialRefusal = localCodeRefusal(o);
  if (initialRefusal) { ui.say(initialRefusal); return 1; }
  // With no player named, spar --auto may seat a local player under the roster rules.
  const automatic = o.auto && !named.left && !named.right;
  o.rosterNotices = [];
  const skipped = automatic && !o.code ? await autoSeats(o, task, piped) : undefined;
  if (!o.solo && !(o.code && o.keepKeys) && !grokWithNoTools(o)) {
    const refusal = await replaceCappedClaude(o, o.named, task, piped);
    if (refusal) { ui.say(c.red('  ' + refusal)); return 1; }
  }
  // Every seated player counts, so one cloud player anywhere keeps the match from being local-only.
  const seated = (o.players ?? ['left', 'right', 'p3', 'p4'].map(side => o[side])).filter(id => typeof id === 'string');
  if (automatic) {
    const usage = require('../lib/usage').createUsage();
    const ids = listedPlayerIds(message => o.rosterNotices.push(message));
    for (const id of ids) {
      if (seated.includes(id)) continue;
      const weekly = usage.weekly(id);
      if (weekly) {
        if (!o.rosterNotices.some(line => line.startsWith(weekly))) {
          o.rosterNotices.push(weekly + ' Playing: ' + seated.join(', ') + '.');
        }
        continue;
      }
      const reason = usage.refusal(id) ? 'usage limit reached' : o.omitted?.get(id) ?? `roster limit ${seated.length}`;
      o.rosterNotices.push(skippedPlayer(id, reason));
    }
    if (!o.code) suggestFable(o.rosterNotices, task, Boolean(o.web && o.webExplicit), seated.length < 2);
  }
  // checkProfiles covers subscriptions. An API or local player is one model, so its ID says it all.
  if (!o.code && !o.solo && o.left === o.right && !Object.hasOwn(AGENTS, o.left) && !isNamedPlayer(o.left)) {
    ui.say(c.red('  The same model on both sides. Pick another model, account or provider.'));
    return 1;
  }
  if (seated.some(id => id.startsWith('local:'))) {
    try {
      o.clean = apiKeys.localRedactor();
      task = o.clean(task);
      o.localAgents = {};
      const sender = { client: o.code ? 'code' : 'chat' };
      const { playing } = seatPlan(o);
      const starters = playing.map(index => [o.left, o.right][index]);
      for (const id of new Set(seated)) {
        if (!id.startsWith('local:')) continue;
        if (!starters.includes(id) || grokWithNoTools(o)) {
          o.localAgents[id] = unusedLocal(id, sender);
          continue;
        }
        let agent;
        try { agent = player(id, sender); } catch (error) { throw Object.assign(error, { unknownPlayer: true, keyProblem: false }); }
        // A code match outside a repository is refused before anything is asked, the local player too.
        if (!o.code || (CODE_PLATFORMS.includes(process.platform) && findRepoTop(process.cwd()))) await agent.probe();
        o.localAgents[id] = agent;
      }
      if (seated.every(id => o.localAgents[id]?.kind === 'local')) {
        o.web = o.webExplicit = false;
        const skipped = skippedAlwaysPlayer();
        if (skipped) o.rosterNotices.push(skipped);
      }
    } catch (error) { ui.say(error.message); return o.alone ? soloExit[soloCause(error)] : 1; }
  }
  const local = seated.find(id => id.startsWith('local:'));
  const privacy = require('../lib/roster').privacyNotice(task, seated.filter(id => !id.startsWith('local:')),
    { seated: local && { alias: local.slice('local:'.length) }, skipped });
  if (privacy) o.rosterNotices.push(privacy);
  return matchWithHistory(o, task, piped);
}

// Which seats play, from the player IDs alone, so nothing about an unused player is looked up.
// See matchSchedule in lib/match.js.
function seatPlan(o) {
  return matchSchedule(o, [o.left, o.right].map(id => ({
    id, kind: id.startsWith('local:') ? 'local' : undefined, autoPicked: id === o.autoLocal, proposesCode: id === 'grok',
  })));
}

// --no-tools with Grok in a seat that speaks. checkSeats refuses it, so nothing is looked at before that.
const grokWithNoTools = o => Boolean(o.noTools) && seatPlan(o).playing.some(index => [o.left, o.right][index] === 'grok');

// A seat that gets no turn. Its program, sign-in, key, model and profile folder are never looked at.
function unusedSeat(id) {
  if (id === 'grok') return { id, name: require('../lib/grok').name, bin: 'cursor-agent', color: 'blue', proposesCode: true };
  if (Object.hasOwn(AGENTS, id)) return { ...AGENTS[id] };
  if (isNamedPlayer(id)) {
    const [provider, profile] = id.split('@');
    // The folder path stays, so a sandbox that hides the other accounts still hides this one.
    return { ...AGENTS[provider], id, profile, name: id, configDir: path.join(os.homedir(), '.spar', 'profiles', `${provider}-${profile}`) };
  }
  return { id, name: id, color: 'blue', api: true };
}

// A local player that does not play now. Its server is not asked for anything.
function unusedLocal(id, sender) {
  try { return player(id, sender); }
  catch {
    return { ...unusedSeat(id), kind: 'local', missing: true, descriptor: { id, kind: 'local', billing: 'local', cost_usd: 0 } };
  }
}

// only: check these players instead of every known one.
async function signedPlayers(usage, top, keepKeys = false, namedGemini = false, only = null, preparing) {
  const available = [], automatic = [], signedOut = new Map();
  let known;
  try { known = only ?? playerIds(); } catch { known = Object.keys(AGENTS); }
  for (const id of known) {
    // A named seat gets its proof decision after replacement. Never offer an unchecked substitute.
    if (id === 'gemini' && (agyContention() || (!namedGemini && top && probeStatus('gemini-code', null) === 'no_pass'))) continue;
    try {
      const agent = player(id);
      if (!pinCli(agent.bin, top)) continue;
      if (top && (pinnedFiles(agent.bin).some(file => inWritable(file, top)) ||
          (agent.configDir && inWritable(fs.realpathSync(agent.configDir), top)))) continue;
      let method;
      preparing?.step('checking ' + agent.name);
      const signed = await agent.signedIn(keepKeys, top ? '/' : os.homedir(), top, value => { method = value; });
      if (signed === false) signedOut.set(id, agent);
      if (signed !== true || usage.refusal(id)) continue;
      available.push(id);
      if (namedGemini && id === 'gemini') continue;
      if (method === 'api_key' || usage.overage(id) || (keepKeys && isNamedPlayer(id))) continue;
      if (keepKeys && agent.bin === 'codex' && (process.env.OPENAI_API_KEY || process.env.CODEX_API_KEY)) continue;
      automatic.push(id);
    } catch { /* A missing profile cannot play. */ }
  }
  preparing?.step('checking the players');
  return { available, automatic, signedOut };
}

async function workingPlayers(usage, top, available, keepKeys = false) {
  const ids = available ?? (await signedPlayers(usage, top, keepKeys)).available;
  const all = [...ids, ...await otherWorkingPlayers()];
  return all.length ? ' Available now: ' + all.join(', ') + '.' : ' No other player is available.';
}

async function replaceCappedClaude(o, named, task, piped) {
  const sides = ['left', 'right'];
  const { idle } = seatPlan(o);
  if (!sides.some((side, index) => !idle.includes(index) && !named[side] && o[side] === 'claude')) return;
  const usage = require('../lib/usage').createUsage();
  if (!usage.hasWeeklyCap()) return;
  let top;
  if (o.code) {
    if (!CODE_PLATFORMS.includes(process.platform)) return;
    try { top = findRepoTop(process.cwd()); } catch { return; }
    if (!top || writableConfigDirs(top).length || inWritable(path.join(os.homedir(), '.spar', 'usage.json'), top)) return;
  }
  const namedGemini = o.code && sides.some(side => named[side] && o[side] === 'gemini');
  // The sign-in check tells which account Claude uses now. Others are looked at only to replace it.
  await signedPlayers(usage, top, o.keepKeys, false, ['claude'], o.preparing);
  const reason = usage.weekly('claude');
  if (!reason) return;
  const { available, automatic: ready, signedOut } = await signedPlayers(usage, top, o.keepKeys, namedGemini, null, o.preparing);
  const alternatives = () => workingPlayers(usage, top, available);
  if (idle.length) {
    // One turn: only the first player plays, so only that one is replaced. The other side is not
    // checked. It only has to stay a different account.
    const [unused] = idle.map(index => sides[index]);
    const first = sides.find(side => side !== unused);
    const next = ready.find(id => !named[unused] || !checkProfiles([id, o[unused]]).error);
    if (next) {
      if (checkProfiles([next, o[unused]]).error) o[unused] = o[first];
      o[first] = next;
      o.rosterNotices.push(reason + ' Playing: ' + next + '.');
      return;
    }
  }
  const kept = [];
  for (const side of sides) {
    const id = o[side];
    if (!named[side]) {
      if (ready.includes(id)) kept.push(side);
      continue;
    }
    // parseArgs has checked the platform and mode. Only prepare can check a named Grok seat.
    if (id === 'grok') {
      kept.push(side);
      continue;
    }
    if (usage.weekly(id)) return usage.weekly(id) + await alternatives();
    const roster = require('../lib/hub/run-players');
    const usable = roster.isBudgetPlayer(id) ? !o.code && roster.budgetStatus(id).ok
      : id.startsWith('openrouter:') ? !o.code && process.env.OPENROUTER_API_KEY?.trim() : available.includes(id);
    if (!usable) {
      const agent = signedOut.get(id);
      const problem = agent ? `${agent.name} isn't signed in. Run: ${agent.login}.` : usage.refusal(id) || id + ' is unavailable.';
      return reason + ' ' + problem + await alternatives();
    }
    kept.push(side);
  }
  const seated = kept.map(side => o[side]);
  for (const side of sides.filter(side => !kept.includes(side))) {
    const next = ready.find(id => !seated.includes(id) && !checkProfiles([...seated, id]).error);
    if (!next) continue;
    o[side] = next;
    kept.push(side);
    seated.push(next);
  }
  if (!o.code && kept.length < 2 && !o.omitted) {
    await autoSeats(o, task, piped, seated);
    if (o.autoLocal) seated.push(o.autoLocal);
  }
  if (!seated.length) return reason + await alternatives();
  // With one turn Grok may sit idle. It is never moved up to speak with no tools.
  if (o.noTools && seated.length === 1 && seated[0] === 'grok') return reason + await alternatives();
  if (seated.length === 1 && !o.solo) {
    if (o.code) return reason + ' Code needs a writer and a different reviewer.' + await alternatives();
    for (const settings of [o.models, o.efforts]) {
      settings.left = settings[kept[0]];
      delete settings.right;
    }
    o.solo = true;
    o.players = seated;
    o.left = o.right = seated[0];
    o.turns = 1;
  }
  o.rosterNotices.push(reason + ' Playing: ' + seated.join(', ') + '.');
}

// Roster rules for a terminal match with no player named (lib/roster.js). The default pair is Claude and
// Codex. A local player whose key has auto-pick on takes a seat only for a private, local or offline
// request, when one of the two is capped, unavailable or signed out, or when the request asks for a free
// player. It never replaces both healthy players. Every local player that was considered and not seated gets
// a plain "skipped:" line, and a private request that goes to cloud players says so.
async function autoSeats(o, task, piped, remaining) {
  const rules = require('../lib/roster');
  let inventory = [];
  try { inventory = apiKeys.inventory('local'); } catch { return; }
  if (!inventory.length) return;
  // The prompt as it will be sent: the task, attached files and piped input.
  const texts = [task];
  for (const file of o.files) {
    try { texts.push(fs.readFileSync(file, 'utf8')); } catch { /* reported when the match starts */ }
  }
  if (piped) texts.push(o.stdinText ??= await readStdin(o));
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
  const down = async id => {
    try {
      const cloud = player(id);
      if (!pinCli(cloud.bin)) return 'not installed';
      if (await cloud.signedIn(o.keepKeys, os.homedir()) === false) return 'not signed in';
      return usage.refusal(id) ? 'usage limit reached' : null;
    } catch { return 'unavailable'; }
  };
  const pair = [o.left, o.right];
  let outs = [];
  if (!remaining && o.turns === 1) {
    // One turn: the second player is only looked at when the first one cannot play.
    outs = [await down(pair[0]), null];
    if (outs[0]) outs[1] = await down(pair[1]);
  } else if (!remaining) outs = await Promise.all(pair.map(down));
  if (!remaining) o.omitted = new Map(pair.map((id, index) => [id, outs[index]]));
  const healthy = remaining ?? pair.filter((_, index) => !outs[index]);
  const shortfall = healthy.length < 2;
  // A free request seats the local player beside the first healthy player, as a gap does. A match has two seats.
  const free = rules.freeRequest(task);
  const prefer = rules.privateRequest(task) || (!free && o.web === false && shortfall);
  const reason = !prefer && !shortfall && !free ? rules.reasons.available
    : !healthy.length && !remaining && !usage.weekly('claude') ? 'no other player is available'
      : healthy.length > 1 && open.agent.busy() ? rules.reasons.busy : null;
  if (reason) {
    say(open, reason);
    return { ...open, reason };
  }
  o.autoLocal = open.agent.id;
  if (!healthy.length) {
    o.solo = true;
    o.players = [open.agent.id];
    o.left = o.right = open.agent.id;
    o.turns = 1;
  } else if (remaining) {
    o[o.left === healthy[0] ? 'right' : 'left'] = open.agent.id;
  } else {
    [o.left, o.right] = prefer ? [open.agent.id, healthy[0]] : [healthy[0], open.agent.id];
  }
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
  stopSwitch.check();
  // Only the terminal's own matches read it; chat apps, phone and web are always a person.
  const slot = require('../lib/local-slot'); slot.setQueueClass(slot.classFrom(process.env.SPAR_QUEUE_CLASS, text => { ui.say(c.yellow('  ! ' + text)); }));
  const ledger = o.noHistory ? null : require('../lib/hub/matches');
  const history = ledger?.startMatch(o, task, piped);
  // The first save creates the segments, even for a pair about to be refused.
  if (history && o.kind !== 'plan' && history.players.length === 2 && history.players[0].id === history.players[1].id) {
    history.players.pop();
  }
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
      recall = await require('../lib/hub/recall').prepareRecallLimited({
        selector: o.recallProject, projectId: o.recallProjectId, repo, folder: repo || fs.realpathSync(process.cwd()), task, matchId: history?.id, code: o.code,
        players: (history || require('../lib/hub/matches').startMatch(o, task, piped)).players,
      });
    } catch (e) { ui.say(c.red(`  ${e.message}`)); return 2; }
    if (o.clean && recall.body) recall.body = o.clean(recall.body);
    if (recall.skipped) ui.say(c.dim(`  ${recall.skipped}`));
    if (recall.dropped) ui.say(c.dim(`  ${require('../lib/hub/recall').droppedNotice}`));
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
          if (o.answer?.text()) attempt.reply = o.answer.text();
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
  const hangup = require('../lib/hangup');
  const interrupt = (code, stopped) => {
    const endedAt = Date.now();
    interrupted = true;
    exitCode = code;
    if (history) Object.assign(history.outcome ||= {}, { ended_reason: stopped ? 'stopped' : 'interrupted', stopped: true });
    if (stopped) {
      require('../lib/run').killRunning();
      if (history && stopped.brief) history.outcome.error = stopped.brief;
      console.error(ui.clean(stopped.message));
    } else if (!o.quiet) ui.say(`  Interrupted after ${Math.round((endedAt - startedAt) / 1000)}s`);
    try {
      for (const text of require('../lib/local-player').lineWaits()) {
        const lastTurn = history?.turns?.at(-1);
        if (lastTurn) {
          lastTurn.warnings ??= [];
          lastTurn.warnings.push(text);
        }
        if (!o.quiet) ui.say(c.yellow(`  ⚠ ${ui.clean(text)}`));
      }
    } catch { /* The record comes first. */ }
    // A stopped player alone keeps its newest text. Without --stream none of it is printed yet.
    const newest = o.answer?.held();
    if (newest) o.answer.finish(newest, true);
    const text = o.answer?.text();
    if (text && !o.stream && !active() && !process.stdout.destroyed && !process.stdout.errored) writeWhole(forTerminal(text) + '\n');
    if (text) ui.say(`  ${unfinished}`);
    finish(endedAt);
    hangup.exit(code);
  };
  // Nobody reads the answer any more, so the player is stopped. The listener stays until the process
  // ends, because a write can still fail after the turn.
  let unwatchOutput;
  if (o.alone) {
    const closed = () => {
      if (!interrupted) interrupt(1, new Error('The output was closed, so the player was stopped.'));
    };
    process.stdout.on('error', closed);
    unwatchOutput = require('../lib/output-watch').watchOutput(closed, { warn: line => ui.say(c.dim('  ' + line)) });
  }
  if (o.code) o.codeTurn = {};
  const cleanupFailed = ({ message, brief }) => {
    const left = '\nFiles outside the allowed paths may have been left.';
    // The names are for the terminal only. History and the hub get the count.
    interrupt(1, Object.assign(new Error(message + left), brief && { brief: brief + left }));
  };
  // A scoped stop keeps the CLI alive until rollback finishes. The terminal
  // can disappear at any point, including while the spinner is winding down.
  // Node opens TTYs lazily. Opening a hung-up terminal can block even the cleanup timer.
  const stopOutputs = o.writeScope ? [process.stdout, process.stderr] : [];
  function guardStopOutput() {
    const onError = error => {
      if (!['EIO', 'EPIPE', 'ENXIO', 'ERR_STREAM_DESTROYED'].includes(error?.code)) throw error;
    };
    for (const stream of stopOutputs) {
      stream.on('error', onError);
      const write = stream.write;
      stream.write = function (...args) {
        try { return write.apply(this, args); }
        catch (error) { onError(error); return false; }
      };
    }
  }
  const requestStop = (code, error) => {
    const turn = o.codeTurn;
    if (turn?.stopped && o.writeScope) {
      console.error('spar is putting back files outside the allowed paths. Please wait.');
      return;
    }
    if (turn?.active && o.writeScope) {
      guardStopOutput();
      turn.exitCode = code;
      turn.stopped = error || Object.assign(new Error('Interrupted'), { code: 'SPAR_STOPPED' });
      console.error('spar is putting back files outside the allowed paths.');
      turn.cleanupUntil = Date.now() + 10000;
      turn.timer = setTimeout(() => {
        require('../lib/run').killTree(turn.git, true);
        cleanupFailed(new Error('Cleanup timed out after 10 seconds.'));
      }, 10000);
      turn.deadline?.abort();
      return;
    }
    // Without a scope there is no rollback, but the guard still has to check the turn.
    if (!error && (turn?.active || turn?.exitCode)) {
      if (turn.exitCode) {
        console.error('spar is checking what the turn changed. Please wait.');
        return;
      }
      turn.exitCode = code;
      turn.stopped = Object.assign(new Error('Interrupted'), { code: 'SPAR_STOPPED' });
      turn.timer = setTimeout(() => {
        // Only the Windows job can prove that the player's processes ended. Without that the stop has failed.
        const unproven = turn.cleanupError?.processCleanup || (turn.job && !turn.job.proven);
        interrupt(unproven ? 1 : code, new Error('spar could not finish checking the stopped turn within 10 seconds. ' +
          (unproven ? 'A process of the player may still be running. ' + (turn.job?.reason ? turn.job.reason + '. ' : '') : '') +
          'Look at the commits on its branch before you merge or push it.'));
      }, 10000);
      // Also stops a player that was about to start and is not in the list of running ones yet.
      turn.deadline?.abort();
      require('../lib/run').killRunning();
      return;
    }
    if (!error) return interrupt(code);
    if (!o.codeTurn?.active) return interrupt(1, error);
    // Let play await the player's close and finish guarded Git cleanup before exiting.
    o.codeTurn.stopped = error;
    // While Claude renews its sign-in no program runs, so the wait itself is ended.
    o.codeTurn.renewalStop?.abort(error);
    require('../lib/run').killRunning();
  };
  if (o.writeScope) o.codeTurn.requestStop = error => requestStop(1, error);
  const finishStop = () => {
    if (o.codeTurn?.exitCode) {
      const turn = o.codeTurn;
      clearTimeout(turn.timer);
      if (turn.cleanupError) turn.cleanupError.message = terminalReason(turn.cleanupError);
      if (turn.cleanupError?.protectedFiles || turn.cleanupError?.unfinished) {
        const error = turn.cleanupError;
        if (o.writeScope) error.message += '\nspar did not put back files outside the allowed paths, so that nothing of yours is lost.';
        return interrupt(turn.exitCode, error);
      }
      if (turn.cleanupError && !o.writeScope) return interrupt(turn.cleanupError.processCleanup ? 1 : turn.exitCode, turn.cleanupError);
      if (turn.cleanupError) cleanupFailed(turn.cleanupError);
      interrupt(turn.exitCode, turn.exitCode === 1 ? turn.stopped : null);
    }
  };
  const unwatch = stopSwitch.watch(error => requestStop(1, error));
  const sigint = () => requestStop(130);
  const sigterm = () => requestStop(143);
  const sighup = () => {
    hangup.closeTerminal();
    requestStop(129);
  };
  const sigquit = () => interrupt(131); // Ctrl-\
  // Also with history off: the agent CLIs run in their own process group, so a signal from the
  // terminal never reaches them, and only this exit stops them.
  process.on('SIGINT', sigint);
  process.on('SIGTERM', sigterm);
  process.on('SIGHUP', sighup);
  if (o.code && process.platform === 'win32') process.on('SIGBREAK', sigint);
  if (process.platform !== 'win32') process.on('SIGQUIT', sigquit);
  try {
    exitCode = await runMatch(o, task, piped, history, persistHistory, recall);
    finishStop();
    stopSwitch.check();
    return exitCode;
  } catch (error) {
    if (o.codeTurn?.exitCode && error !== o.codeTurn.stopped) {
      if (history) (history.outcome ||= {}).error = error.brief ?? error.message;
      // The stream's write method may itself be what failed.
      try { hangup.report(ui.clean(error.brief ?? error.message)); } catch { /* Terminal gone. */ }
    }
    finishStop();
    if (error.code === 'SPAR_STOPPED') interrupt(1, error);
    if (history) Object.assign(history.outcome ||= {}, { ended_reason: 'error', error: error.brief ?? error.message });
    throw error;
  } finally {
    unwatch();
    unwatchOutput?.();
    process.off('SIGINT', sigint);
    process.off('SIGTERM', sigterm);
    process.off('SIGHUP', sighup);
    process.off('SIGBREAK', sigint);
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
  const canSearch = a => !o.code && !o.noTools && !a.api && a.bin === 'claude';
  const block = recall.body ? recalledContext({ project: recall.project.name, text: recall.body, user: USER }) : '';
  const hint = recallSearch({ project: recall.project.name, user: USER, server: hub.SERVER });
  const search = {}, text = {}, logs = {}, seen = {};
  const used = o.alone ? ['left'] : ['left', 'right'];
  for (const side of used) {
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
  const named = able => used.filter(side => Boolean(search[side]) === able).map(side => sides[side].name);
  return {
    block, text, search,
    masked: Boolean(block) && recall.masked,
    lookups: side => (logs[side] ? hub.readCalls(logs[side], seen[side]) : []),
    // Codex is left out of search on purpose, so the line says why.
    line: hub.recallLine({ project: recall.project.name, items: block ? recall.items : none, searching: named(true), briefOnly: named(false),
      codex: used.some(side => !search[side] && sides[side].bin === 'codex'), code: o.code }),
  };
}

function isText(bytes) {
  if (bytes.includes(0)) return false;
  try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); return true; }
  catch { return false; }
}

async function runMatch(o, task, piped, history, persistHistory, recall) {
  const refuse = (reason, code = 1, cause = soloCause(reason)) => {
    o.preparing?.stop();
    if (o.alone && cause !== 'other') code = soloExit[cause];
    if (o.omitted && [...o.omitted.values()].every(Boolean) && /^(missing_cli|signed_out):/.test(reason)) {
      ui.say('  Cannot start an automatic match because no other player is available.');
    }
    if (history) history.outcome = { ended_reason: 'preflight_refusal', refusal_reason: reason };
    return code;
  };
  const choices = ['left', 'right'].map(side => ({ id: o[side], model: o.models[side] }));
  // spar plan's planner turn puts one player on both sides, and only it plays.
  const debate = !o.code && !o.solo && o.kind !== 'plan';
  const refuseTwin = error => {
    ui.say(c.red('  ' + error));
    return refuse('same_account');
  };
  // Seats that get no turn are left alone from here on. The report says they were not checked.
  const ids = [o.left, o.right];
  const { playing, standby, idle } = seatPlan(o);
  const playingIds = playing.map(index => ids[index]);
  // This one covers both seats: a writer never reviews itself.
  if (o.code || debate) {
    const { error, shared } = checkProfiles(choices, { keepKeys: o.keepKeys, debate });
    if (error) return refuseTwin(error);
    if (shared) (o.rosterNotices ??= []).push(shared);
  }
  if (o.code) {
    const config = playingIds.map(apiKeys.selectorProvider).find(provider => provider && provider.billing !== 'local');
    if (config) {
      ui.say(c.red(`  ${config.player.codeRefusal}`));
      return refuse('unsupported_code_player');
    }
  }
  if (o.code && [o.left, o.right].includes('grok')) {
    // The seat decides: first it proposes a diff, second it reviews what the other player wrote.
    const writes = o.left === 'grok';
    const fits = writes ? o.writeScope && /^(?:claude|codex)(?:@|$)/.test(o.right) : /^(?:(?:claude|codex)(?:@|$)|gemini$|local:)/.test(o.left);
    if (!fits || o.turns === 1) {
      ui.say(c.red('  ' + require('../lib/grok')[writes ? 'codeRefusal' : 'reviewRefusal']));
      return refuse('grok_code_setup', 2);
    }
  }
  if (o.code && o.keepKeys) {
    ui.say(c.red("  API keys aren't allowed in code matches. Run code matches on your plans."));
    return refuse('code_api_keys', 2);
  }
  // Code matches rely on each agent's OS sandbox; refuse where that hasn't been verified, before
  // checking players or running anything in the repo.
  if (o.code && !CODE_PLATFORMS.includes(process.platform)) { ui.say(c.red("  Code matches aren't supported on this platform yet.")); return refuse('unsupported_platform'); }
  if (o.keepKeys && ids.some((id, index) => !idle.includes(index) && isNamedPlayer(id))) {
    ui.say(c.red('  --use-api-keys cannot be used with named player profiles. Run named players on your plans.'));
    return refuse('named_profile_api_keys', 2);
  }
  let L, R;
  try {
    const seat = index => {
      const id = ids[index];
      if (o.localAgents?.[id]) return { ...o.localAgents[id], autoPicked: id === o.autoLocal };
      // Grok gets the rest of its seat in checkSeats, after the checks that need no Cursor.
      if (idle.includes(index) || id === 'grok') return unusedSeat(id);
      if (!standby.includes(index)) {
        try { return player(id); }
        catch (error) {
          // checkSeats gives the seat of a plain "fable" to the next account.
          if (!fableSeat(o.fable, id, o.models[index ? 'right' : 'left'])) throw error;
          return { ...unusedSeat(id), gone: error.message };
        }
      }
      // A missing profile only matters if this seat has to step in. It is looked up again then.
      try { return player(id); } catch { return { ...unusedSeat(id), missing: true }; }
    };
    L = seat(0);
    R = seat(1);
  }
  catch (e) { ui.say(c.red(`  ${e.message}`)); return refuse(e.message, 2, 'unavailable'); }
  // A code match's repo, found once and before anything starts or waits: no CLI, sign-in check or lookup
  // runs for a code match outside one.
  const starters = playing.map(index => [L, R][index]);
  let top = o.guardTop ?? null;
  if (o.code) {
    // A seat that can never edit files is named first. A local player only drafts, so it is not one.
    const remote = starters.find(a => a.kind !== 'local' && a.api && !apiKeys.getProvider(a.id));
    if (remote) {
      if (!process.env.OPENROUTER_API_KEY) { ui.say(c.red('  No OpenRouter key.') + c.dim(' Get one at https://openrouter.ai/settings/keys and set OPENROUTER_API_KEY.')); return refuse('openrouter_key_missing'); }
      ui.say(c.red(`  ${remote.name} can't edit files.`) + c.dim(' Code matches need Claude Code, Codex or Gemini on both sides.'));
      return refuse('unsupported_code_player');
    }
    try { top = findRepoTop(process.cwd()); } catch { top = null; }
    if (history && top) history.git = { repo: top };
    if (!top) { ui.say(c.red('  Code matches need a git repository so every turn can be undone.\n  Run `git init && git add -A && git commit -m start` first.')); return refuse('missing_repo'); }
  }
  const held = grokWithNoTools(o) ? null : await waitForSeats(o, starters);
  if (held) return refuse(held.reason);
  const interactive = !o.auto && !piped && !o.alone && ui.TTY && !!process.stdin.isTTY;
  if (o.code && playingIds.includes('gemini') && probeStatus('gemini-code', null) === 'no_pass') {
    ui.say(c.red(`  ${geminiCodeRefusal(null)}`));
    return refuse('gemini_code_unverified');
  }
  const materials = [];
  for (const f of o.files) {
    try {
      const bytes = fs.readFileSync(f);
      // With no tools a file reaches a player only as text in its prompt. These are the bytes that are sent.
      if (o.noTools && !isText(bytes)) {
        ui.say(c.red(`  --no-tools sends files as text, and ${path.basename(f)} is not a text file. Attach a text file or drop --no-tools.`));
        return refuse('no_tools_file', 2);
      }
      materials.push({ name: path.basename(f), text: bytes.toString('utf8'), places: placesOf(f) });
      if (history) {
        const artifact = require('../lib/hub/artifacts').fileArtifact(f, bytes);
        if (artifact?.text && o.clean) artifact.text = o.clean(artifact.text);
        if (artifact) (history.artifacts ||= []).push(artifact);
      }
    }
    catch { ui.say(c.red(`  Can't read ${f}`)); return refuse(`Can't read attachment ${path.basename(f)}`, 2); }
  }
  if (piped) {
    let s;
    try { s = o.stdinText ?? await readStdin(o); }
    catch (error) {
      if (!['INPUT_TIMEOUT', 'INPUT_ERROR'].includes(error.code)) throw error;
      ui.say(c.red(`  ${error.message}`));
      return refuse(error.code.toLowerCase(), 2);
    }
    if (s.trim()) materials.push({ name: 'piped input', text: s });
  }
  o.preparing?.step('checking the players');
  const bytes = require('../lib/roster').promptBytes(task, ...materials.map(material => material.text), recall?.body);
  // used: the models the CLIs reported, compared when both seats play. An idle seat never stops a match.
  // The model check reads usage too. The match goes on with the same readings, saved or not.
  const meters = require('../lib/usage').createUsage({ memoryOnly: o.noHistory });
  const checks = { top, bytes, history, persistHistory, meters, both: [L, R], used: choices.map(choice => ({ ...choice })), debate: debate && !idle.length };
  const problem = await checkSeats(o, starters, checks);
  if (problem) return refuse(problem.reason, problem.code, problem.cause);
  // A plain "fable" can have moved to another account during the checks.
  [L, R] = checks.both;
  setPlayer(L.id);
  for (const [i, side] of ['left', 'right'].entries()) choices[i].id = o[side];
  // A seat that only steps in for a lost player passes the same checks right before its first turn.
  const checkPlayer = async agent => {
    const preparing = watchStart(line => ui.say(c.dim('  ' + line)));
    preparing.step('checking ' + agent.name);
    try {
      try {
        if (agent.missing) Object.assign(agent, player(agent.id), { missing: false });
        if (agent.kind === 'local') await agent.probe();
      } catch (error) {
        ui.say(c.red(`  ${error.message}`));
        return error.message;
      }
      return (await waitForSeats({ ...o, preparing }, [agent]) ?? await checkSeats(o, [agent], checks))?.reason;
    } finally { preparing.stop(); }
  };
  // Two models of one account carry the model in their names, in the match and in history.
  if (!o.solo && seatNames(choices).every((name, i) => name !== choices[i].id)) {
    for (const [i, agent] of [L, R].entries()) agent.name += ` (${choices[i].model})`;
  }
  if (!o.solo && L.name === R.name) R.name += ' 2';

  // Preflight took a while: the brief is checked once more right before the players get it.
  if (recall?.recheck?.()) ui.say(c.dim(`  ${require('../lib/hub/recall').droppedNotice}`));
  const live = recall && recallForMatch(o, recall, { left: L, right: R }, history);
  // An interrupted match still drains the lookups of the turn that was running.
  if (live) recall.lookups = live.lookups;
  if (o.alone) o.answer = require('../lib/solo-stream').soloAnswer(o.stream && (text => process.stdout.write(forTerminal(text))));
  const opts = {
    noTools: o.noTools, task, materials, hasFiles: o.files.length > 0, left: o.left, right: o.right, leftAgent: L, rightAgent: R, code: o.code, web: o.web, webExplicit: o.webExplicit, turns: o.turns,
    interactive,
    models: o.models, efforts: o.efforts, keepKeys: o.keepKeys, allowDirty: o.allowDirty, writeScope: o.writeScope, testCommand: o.testCommand, allowManagedClaude: o.allowManagedClaude,
    user: USER, cwd: process.cwd(), spar: SPAR, history, persistHistory, noHistory: o.noHistory, usage: checks.meters,
    rosterNotices: o.rosterNotices, alternatives: o.alone ? undefined : usage => workingPlayers(usage, top, undefined, o.keepKeys),
    solo: o.solo, kind: o.kind, answer: o.answer, stream: o.stream, checkPlayer, clean: o.clean, recall: live, quiet: Boolean(o.quiet), noAnim: Boolean(o.noAnim),
    codeTurn: o.codeTurn, onStep: o.onStep, onText: o.onText, onTurnStart: o.onTurnStart, onTurnEnd: o.onTurnEnd,
    preparing: o.preparing,
  };
  if (history) history.turn_limit = opts.turns || (opts.interactive ? null : 6);
  let res, registration;
  try {
    registration = registerMatch(o.players ?? [o.left, o.right], o.code ? top : null, { noHistory: o.noHistory });
    if (registration.warning) ui.say(ui.clean(registration.warning));
    // On Windows every code turn runs in a job, which launchCli starts when it finds the turn here.
    if (o.writeScope || (o.code && process.platform === 'win32')) {
      res = await require('../lib/run').scopedTurn.run(o.codeTurn, () => play(opts));
    } else res = await play(opts);
    setModel(res.reportedModel ?? null);
  } catch (e) {
    if (e.code === 'SPAR_STOPPED') throw e;
    if (history) Object.assign(history.outcome ||= {}, {
      ended_reason: o.code && !history.git?.spar_branch ? 'preflight_refusal' : 'error', error: e.brief ?? e.message,
    });
    ui.say(c.red(`  ${ui.clean(terminalReason(e)).split('\n').join('\n  ')}`));
    if (o.stream && o.answer.text()) ui.say(c.red(`  ${unfinished}`));
    // A wrong level is a wrong command: nothing was sent.
    return o.alone ? (e.code === 'bad_effort' ? 2 : soloExit[failureCause(e, o.answer.text())]) : 1;
  } finally {
    o.preparing?.stop();
    registration?.release();
  }
  // spar plan reads the turn itself and prints its own output.
  if (o.capture) { o.capture(res); return res.turns ? 0 : 1; }
  if (o.alone) return finishSolo(o, L, res, history);
  // A branch was made: always show how to keep or undo it, even if no turn finished.
  if (!res.turns && !res.gitInfo && ![L, R].some(a => a.api && apiKeys.getProvider(a.id) && a.spent > 0)) return 1;
  if (!o.solo) report(opts, res);
  if (!o.code && res.answer) {
    if (process.stdout.isTTY) ui.say(`  ${c.bold('FINAL ANSWER')}\n`);
    process.stdout.write(forTerminal(res.answer.trim()) + '\n');
  }
  const { matchEntries } = require('../lib/redaction-note');
  sayRedactions(matchEntries(res.log, o.code ? undefined : res.answer));
  if (ui.TTY) ui.say(c.dim('\n  Want projects, your chat history and a proper app? https://spar-ai-app.github.io/spar/'));
  // A match spar stopped for safety (disallowed config, a branch switch, .git/hooks changed), or one
  // where no turn finished, exits with an error.
  return res.refused || !res.turns || ((o.localAgents || o.noTools) && res.ended === 'error') ? 1 : 0;
}

// Writes to stdout before the process is ended. A full pipe can be non-blocking (Linux), and what a stream
// still holds is lost at the end. A reader that takes nothing for 5 seconds ends the wait.
function writeWhole(text) {
  const bytes = Buffer.from(text), pause = new Int32Array(new SharedArrayBuffer(4));
  let at = 0;
  for (let last = Date.now(); at < bytes.length && Date.now() - last < 5000;) {
    try { at += require('fs').writeSync(1, bytes, at); last = Date.now(); }
    catch (error) {
      if (error.code !== 'EAGAIN') return; // nobody reads any more
      Atomics.wait(pause, 0, 0, 20);
    }
  }
}

// A terminal gets the filtered answer, tabs kept. A file or a pipe gets it exactly.
const forTerminal = text => (process.stdout.isTTY ? require('../lib/clean').controls(text) : text);

// Warn on stderr when a shown answer contains the redaction marker.
function sayRedactions(entries) {
  const { redactions, redactionLine } = require('../lib/redaction-note');
  for (const entry of redactions(entries)) ui.say(c.dim(`  ${redactionLine(entry)}`));
}

// The end of a spar --solo turn. Exit code 0 needs a complete answer. Notices go to stderr only.
function finishSolo(o, agent, res, history) {
  // The newline that ends a stream is part of the saved answer too.
  const attempt = history?.turns.at(-1)?.attempts.at(-1);
  if (o.stream && res.answer && attempt) attempt.reply = res.answer + '\n';
  const text = o.answer.text();
  if (res.answer || (text && !o.stream)) {
    if (!active()) process.stdout.write((o.stream ? '' : forTerminal(text)) + '\n');
    sayRedactions([{ turn: 1, player: agent.name, text }]);
  }
  if (res.turns && res.answer && !res.incomplete) return 0;
  if (text) {
    if (!res.answer && process.stdout.isTTY) ui.say();
    ui.say(c.red(`  ${unfinished}`));
  } else ui.say(c.red(`  ${agent.name} gave no answer.`));
  return soloExit[res.cause ?? 'other'];
}

// Gemini runs one program at a time. Waits until it is free, or says why not.
async function waitForSeats(o, list) {
  if (!list.some(agent => agent.id === 'gemini')) return;
  const progress = note => {
    ui.say(`  ${note}. ${agyHolder()}`.trimEnd());
    o.preparing?.step(note, true);
  };
  try { await waitForGemini({ progress, ...(o.waitForBusy === false && { timeout: 0 }) }); }
  catch (error) {
    if (!error.agyBusy) throw error;
    ui.say(`  ${error.message} ${agyHolder()}`.trimEnd());
    return { reason: 'busy' };
  }
  o.preparing?.step('checking the players');
}

// Everything a player has to pass before its first turn. It runs before the start for every seat that
// plays, and right before the first turn for a seat that only steps in, so both get the same checks.
// Says what is wrong and returns { reason, code }, or nothing when all is well.
async function checkSeats(o, list, checks) {
  const { top, bytes, history, meters, both, used, debate } = checks;
  const refuse = (reason, code = 1, cause) => ({ reason, code, cause });
  const sideOf = agent => (agent === both[0] ? 'left' : 'right');
  const recordOf = agent => history.players.find(entry => entry.side === sideOf(agent));
  const geminiPlays = o.code && list.some(agent => agent.id === 'gemini');
  let cursorSeat; // in a code match: the Cursor files that were checked, so exactly those start
  const grokRefusal = error => {
    ui.say(c.red(`  ${error.message}`));
    const cause = soloCause(error);
    return refuse(error.message, 2, cause === 'other' ? 'unavailable' : cause);
  };
  // Cursor's own install only: someone else's account on this computer must not be able to change it.
  const openRefusal = files => {
    for (const f of files) {
      const { uid, mode } = fs.statSync(f);
      if (uid === process.getuid() && !(mode & 0o022)) continue;
      ui.say(c.red(`  The installed Cursor (${f}) ${uid === process.getuid() ? 'can be changed by other users of this computer' : 'does not belong to you'}. spar won't run it in a code match. Reinstall cursor-agent for your own account.`));
      return refuse('cli_in_writable_location');
    }
  };
  // Grok cannot be held to no tools. It is refused before any other seat is looked at, whatever the order.
  if (o.noTools && list.some(agent => agent.id === 'grok')) {
    ui.say(c.red(`  ${require('../lib/connector-recipes').noToolsRefusal({ id: 'grok' })}`));
    return refuse('no_tools_unavailable', 1, 'unavailable');
  }

  // The end of a check that agent failed. The seat of a plain "fable" goes to the next account with room,
  // which passes every check itself with the seats in rest. Anyone else is refused, and so is a named account.
  const refuseSeat = (agent, why, refusal, rest = list) => {
    o.onSeatLost?.(why);
    if (!fableSeat(o.fable, agent.id, o.models[sideOf(agent)])) return refusal;
    o.fable.tried.set(agent.id, why);
    const next = agent.id === o.fable.chosen && moveFable(o, agent, checks);
    if (next) return checkSeats(o, rest.map(seat => (seat === agent ? next : seat)), checks);
    ui.say(c.red('  ' + fableRefusal(o.fable, agent.id)));
    return refusal;
  };
  const gone = list.find(agent => agent.gone);
  if (gone) {
    ui.say(c.red(`  ${gone.gone}`));
    return refuseSeat(gone, gone.gone, refuse(gone.gone, 2, 'unavailable'));
  }
  // A local player is never sent a prompt past its context window: refused here, with the reason, before
  // anything starts. (A player spar picked on its own was already checked with the same estimate.)
  {
    const rules = require('../lib/roster');
    for (const a of list.filter(seat => seat.kind === 'local')) {
      const over = rules.overContext(a, bytes);
      if (over) { ui.say(c.red('  ' + rules.oversized(a, over))); return refuse('context_too_large'); }
    }
  }

  // --no-tools: every seat is held to it or refused, before anything is sent to it.
  // Returns the end of the check when a seat cannot be.
  const unlockable = seats => {
    if (!o.noTools) return;
    for (const a of seats) {
      const why = require('../lib/connector-recipes').noToolsRefusal(a);
      if (why) { ui.say(c.red(`  ${why}`)); return refuseSeat(a, why, refuse('no_tools_unavailable', 1, 'unavailable')); }
    }
  };
  const apiHeld = unlockable(list.filter(a => a.api));
  if (apiHeld) return apiHeld;
  const installed = new Map();
  for (const a of list) {
    if (a.id === 'grok' || a.kind === 'local' || (a.api && apiKeys.getProvider(a.id))) continue;
    if (a.api) {
      if (!process.env.OPENROUTER_API_KEY) { ui.say(c.red('  No OpenRouter key.') + c.dim(' Get one at https://openrouter.ai/settings/keys and set OPENROUTER_API_KEY.')); return refuse('openrouter_key_missing'); }
      let known;
      try { known = await openrouter.knownModel(a.model); }
      catch (e) { ui.say(c.red(`  ${e.message}`)); return refuse('openrouter_preflight_failed'); }
      if (!known) { ui.say(c.red(`  OpenRouter has no model called ${a.model}.`) + c.dim(' See https://openrouter.ai/models')); return refuse('openrouter_model_unknown'); }
    } else {
      if (!installed.has(a.bin)) {
        // On Windows a CLI spar can't start without cmd.exe is refused here, before anything runs.
        try { installed.set(a.bin, pinCli(a.bin, top)); }
        catch (e) {
          if (!e?.unresolvable) throw e;
          ui.say(c.red(`  ${e.message}`));
          return refuse(e.writable ? 'cli_in_writable_location' : `unresolvable_cli:${a.id}`);
        }
      }
      if (history) {
        const side = recordOf(a);
        side.cli_path = installed.get(a.bin);
        try { side.cli_realpath = side.cli_path ? fs.realpathSync(side.cli_path) : null; }
        catch { side.cli_realpath = null; }
        if (a.configDir) side.config_dir = a.configDir;
      }
      const planted = !installed.get(a.bin) && top && which(a.bin);
      if (planted) { ui.say(c.red(`  The ${a.bin} at ${planted} is in a folder the agents can write to. spar won't run it. ${WRITABLE_WAY_OUT}`)); return refuse('cli_in_writable_location'); }
      if (!installed.get(a.bin)) { ui.say(c.red(`  ${a.name} isn't installed.`) + c.dim(` Install: ${a.install}, then sign in with: ${a.login}`)); return refuse(`missing_cli:${a.id}`); }
    }
  }
  const cliHeld = unlockable(list.filter(a => !a.api));
  if (cliHeld) return cliHeld;
  // Gemini alone with no history runs in its private home. Asked before the sign-in, which that home needs.
  const privateGemini = Boolean(o.alone && o.noHistory && !o.noTools && !o.code && list[0]?.bin === 'agy');
  if (privateGemini) {
    // This launch is a connector turn, which takes fewer effort levels than a terminal turn of agy.
    const effort = o.efforts[sideOf(list[0])];
    if (effort !== undefined && !['low', 'medium', 'high'].includes(effort)) {
      ui.say(c.red(`  ${list[0].name} takes effort low, medium or high with --no-history, not "${ui.clean(effort)}". Nothing was sent.`));
      return refuse('bad_effort', 2);
    }
    let busy = false;
    const kept = await historyProblem(list[0], { onBusy: () => { busy = true; } });
    if (kept) { ui.say(c.red(`  ${kept}`)); return refuse(busy ? 'busy' : 'history_not_off'); }
  }
  if (o.code) {
    // Every file a launch runs (the CLI and, for Node-script CLIs, node itself) must live where no
    // turn can rewrite it: not in the repo, not in a temp folder.
    const launchRefusal = (bin, files) => {
      for (const f of files) {
        if (inside(f, top)) { ui.say(c.red(`  The ${bin} on your PATH (${f}) is inside this repository. spar won't run it.`)); return refuse('cli_in_writable_location'); }
        if (inWritable(f, top)) { ui.say(c.red(`  The ${bin} on your PATH (${f}) is in a temp folder the agents can write to. spar won't run it.`)); return refuse('cli_in_writable_location'); }
      }
    };
    for (const a of list.filter(x => !x.api && x.id !== 'grok')) {
      const refused = launchRefusal(a.bin, pinnedFiles(a.bin));
      if (refused) return refused;
    }
    // Asking Cursor for its models already starts it, so its own files are checked first.
    if (!o.noWeb && list.some(a => a.id === 'grok')) {
      try { cursorSeat = list.find(a => a.id === 'grok').seat ?? require('../lib/grok').locate(); }
      catch (error) { return grokRefusal(error); }
      const { install } = cursorSeat;
      const files = require('../lib/grok').launchFiles(cursorSeat);
      const versions = path.dirname(install);
      const refused = launchRefusal('cursor-agent', files) ?? openRefusal([path.dirname(versions), versions, install, ...files]);
      if (refused) return refused;
    }
    const badDirs = writableConfigDirs(top);
    if (badDirs.length) { ui.say(c.red(`  ${badDirs.join(', ')} points into this repo or a temp folder, where the agents could change your settings. Point it elsewhere for code matches.`)); return refuse('config_in_writable_location'); }
    const usageDir = path.join(fs.realpathSync(os.homedir()), '.spar');
    if (inWritable(path.join(usageDir, 'usage.json'), top)) {
      ui.say(c.red('  spar usage settings are in this repo or a temp folder. Move your home outside those folders for code matches.'));
      return refuse('usage_in_writable_location');
    }
    for (const a of list) {
      if (!a.configDir) continue;
      const real = fs.realpathSync(a.configDir);
      if ([a.configDir, real].some(dir => inWritable(path.join(dir, 'x'), top))) {
        ui.say(c.red(`  ${a.id} config is in this repo or a temp folder. Move your home outside those folders for code matches.`));
        return refuseSeat(a, 'its config is in this repo or a temp folder', refuse('profile_in_writable_location'));
      }
      a.configDir = real;
    }
    if (geminiPlays) {
      let agyVersion;
      // The call is synchronous, so no timer can speak during it.
      ui.say(c.dim('  Checking the installed Gemini program (up to 20 seconds).'));
      try { agyVersion = cliVersion('agy', { throwIfBusy: true, throwIfTimeout: true, top }); }
      catch (error) {
        ui.say(c.red(`  ${error.message}`));
        return refuse(error.code === 'ETIMEDOUT' ? 'gemini_code_unverified' : 'agy_busy');
      }
      const refusal = geminiCodeRefusal(agyVersion);
      if (refusal) {
        ui.say(c.red(`  ${refusal}`));
        return refuse(agyVersion ? 'gemini_code_stale_probe' : 'gemini_code_unverified');
      }
      // A repo inside a folder the Gemini sandbox denies, or an agy inside a folder a turn can write.
      const where = geminiCodePreflight(top, { extraDeny: geminiCodeExtraDeny(both) });
      if (where) { ui.say(c.red(`  ${where}`)); return refuse('gemini_code_location'); }
    }
    const ruled = list.filter(a => a.bin === 'claude' && managedClaudeSources(a.configDir).length);
    const managed = [...new Set(ruled.flatMap(a => managedClaudeSources(a.configDir)))];
    if (managed.length && !o.allowManagedClaude) {
      ui.say(c.red("  Your organisation manages Claude Code on this computer, so spar can't confirm Claude's sandbox settings will be in force."));
      ui.say(c.dim(`  Found: ${managed.join(', ')}
  If you know the policy keeps the sandbox on with no network, pass --allow-managed-claude.`));
      return refuseSeat(ruled[0], 'your organisation manages Claude Code for it', refuse('managed_claude_policy'));
    }
  }
  if (history) {
    await Promise.all(list.map(async agent => {
      if (agent.api || agent.id === 'grok') return;
      const side = recordOf(agent);
      if (o.keepKeys && agent.id !== 'gemini' && (agent.bin === 'claude'
        ? process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN
        : process.env.OPENAI_API_KEY || process.env.CODEX_API_KEY)) side.sign_in = 'api_key';
      if (agent.configDir) side.config_dir = agent.configDir;
      const config = agent.configDir ? { [agent.bin === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME']: agent.configDir } : undefined;
      const result = await runCli(agent.bin, ['--version'], {
        cwd: top ? '/' : undefined, env: agent.id === 'gemini' ? geminiEnv(false, top) : agentEnv(false, top, config), timeoutMs: 3000, info: true,
      }).catch(() => null);
      if (result?.code === 0) side.cli_version = result.stdout.trim() || null;
    }));
  }
  // Signed out is the most common first-run problem: catch it before the match, not halfway through.
  // In code mode the checks run from "/", so nothing starts in the checkout or a temp folder.
  {
    const readings = o.keepKeys && require('../lib/usage').createUsage();
    const checkBilling = readings && (readings.hasWeeklyCap() || readings.hasPaidBlock());
    const cli = list.filter((a, i, all) => a.signedIn && (!o.keepKeys || a.id === 'gemini' || (checkBilling && a.bin === 'claude')) && all.findIndex(b => b.id === a.id) === i);
    const controller = new AbortController();
    const unwatch = stopSwitch.watch(error => controller.abort(error));
    let looked;
    try {
      looked = await Promise.all(cli.map(async a => {
        try {
          let used;
          const result = await a.signedIn(o.keepKeys, top ? '/' : undefined, top, method => {
            used = method;
            for (const seat of history?.players || []) if (o[seat.side] === a.id) seat.sign_in = method;
          }, o.noTools || privateGemini, ...(a.bin === 'claude' ? [controller.signal, { renewal: { say: text => ui.say(c.dim(`  ${text}`)), signal: controller.signal } }] : []));
          // As when the account was chosen: a plain "fable" never bills an API key.
          return { a, result: used === 'api_key' && fableSeat(o.fable, a.id, o.models[sideOf(a)]) ? false : result };
        } catch (error) {
          return { a, error };
        }
      }));
    } finally {
      unwatch();
    }
    stopSwitch.check();
    const renewingCheck = looked.find(item => item.error?.runFailure === 'sign_in_renewing');
    if (renewingCheck) {
      ui.say(c.red(`  ${renewingCheck.error.message}`));
      const refusal = refuse('sign_in_renewing', 1, soloCause('sign_in_renewing'));
      return fableSeat(o.fable, renewingCheck.a.id, o.models[sideOf(renewingCheck.a)]) ? refuseSeat(renewingCheck.a, renewingCheck.error.message, refusal) : refusal;
    }
    const failedCheck = looked.find(item => item.error);
    if (failedCheck) throw failedCheck.error;
    const signed = looked.map(item => item.result);
    const out = cli.filter((a, i) => signed[i] === false && (!o.keepKeys || a.id === 'gemini'));
    if (out.length) { for (const a of out) ui.say(c.red(`  ${a.name} isn't signed in.`) + c.dim(` Run: ${(o.noTools || privateGemini) && a.id === 'gemini' ? require('../lib/connector-gemini').geminiSignIn(path.join(os.homedir(), '.spar', 'gemini-home')) : a.login}  (uses your ${a.bin === 'claude' ? 'Claude' : a.id === 'gemini' ? 'Google AI' : 'ChatGPT'} plan)`)); }
    const signedOut = refuse(`signed_out:${out.map(agent => agent.id).join(',')}`);
    // With another player signed out too, another account for one seat would not start the match.
    if (out.length) return out.length > 1 ? signedOut : refuseSeat(out[0], 'not signed in with a subscription', signedOut);
  }
  const overLimit = async (agent, rest) => {
    const limit = meters.limit(agent.id);
    if (!limit) return;
    // Alone, no other player is checked, not even to suggest one.
    ui.say(c.red('  ' + limit.message + (limit.code === 'weekly_cap' && !o.alone ? await workingPlayers(meters, top, undefined, o.keepKeys) : '')));
    return { end: await refuseSeat(agent, limit.message, refuse(limit.code), rest) };
  };
  for (const agent of list) {
    const over = await overLimit(agent);
    if (over) return over.end;
  }
  // Before the model check, which is the first thing that sends anything to the player.
  if (o.noHistory && (o.alone || o.noTools) && !privateGemini) {
    for (const agent of o.alone ? [list[0]] : list) {
      const kept = await historyProblem(agent, { noTools: o.noTools });
      if (kept) { ui.say(c.red(`  ${kept}`)); return refuse('history_not_off'); }
    }
  }
  // The other seats are fine, so Cursor may start now: it is asked for its version and its models.
  for (const agent of list) {
    // A second pass, after a plain "fable" moved, keeps the Grok seat that the first one prepared.
    if (agent.id !== 'grok' || agent.seat) continue;
    const side = sideOf(agent);
    try {
      const { name: _name, ...seat } = await require('../lib/grok').prepare(o.models[side], { web: !o.noWeb, seat: cursorSeat });
      Object.assign(agent, seat); // the name stays: it can carry the model or a number
      used[both.indexOf(agent)].model = o.models[side] = seat.model;
      if (history) Object.assign(recordOf(agent), {
        requested_model: seat.model, cli_path: seat.seat.found, cli_realpath: seat.command, ...seat.details,
      });
    } catch (error) { return grokRefusal(error); }
  }
  // The seats before this one have passed. Only the estimate of an OpenRouter seat, below, is still to come.
  const openSeats = agent => list.filter((seat, i) => i >= list.indexOf(agent) || seat.id === 'openrouter');
  for (const agent of list) {
    const model = o.models[sideOf(agent)];
    if (!model || agent.id === 'grok' || agent.api || agent.kind === 'local' || o.kind === 'plan') continue;
    ui.say(c.dim(`  ${agent.id} model ${model}. The check and match use your ${o.keepKeys && agent.bin !== 'agy' ? 'API key' : 'plan'} and may cost more.`));
    const controller = new AbortController();
    const unwatch = stopSwitch.watch(error => controller.abort(error));
    try {
      used[both.indexOf(agent)].model = await require('../lib/connector-recipes').checkModel(agent, model, {
        connector: Boolean(o.noTools || privateGemini), top: o.code ? top : null, keepKeys: o.keepKeys, usage: meters,
        noHistory: (o.alone || o.noTools) && o.noHistory, noTools: o.noTools,
        signal: controller.signal,
        say: text => ui.say(c.dim(`  ${text}`)),
        beforeAgain: () => {
          stopSwitch.check();
          if (meters.stopped) throw Object.assign(new Error(meters.stopped), { overage: true, code: 'paid_overage' });
          const limit = meters.limit(agent.id);
          if (limit) throw Object.assign(new Error(limit.message), { runFailure: limit.code, overLimit: true });
        },
      }) ?? model;
    } catch (error) {
      stopSwitch.check();
      if (error.overLimit) {
        const over = await overLimit(agent, openSeats(agent));
        if (over) return over.end;
      }
      ui.say(c.red(`  ${error.message}`));
      // A used up limit, a missing sign-in or a busy hub says nothing about the model.
      const refusal = refuse('model_unavailable', 1, error.modelRefusal && !error.runFailure ? 'unavailable' : soloCause(error.runFailure ?? error));
      return fableFailed(o.fable, agent.id, model, error) ? refuseSeat(agent, error.message, refusal, openSeats(agent)) : refusal;
    } finally {
      unwatch();
    }
    stopSwitch.check();
    // The check can be the first reading of this account, and the match stops at its limit before the first turn.
    const over = fableSeat(o.fable, agent.id, model) && await overLimit(agent, openSeats(agent));
    if (over) return over.end;
  }
  // Settings can point two aliases at one model, so the models the CLI reported are compared too.
  if (debate) {
    const { error } = checkProfiles(used, { keepKeys: o.keepKeys, debate });
    if (error) { ui.say(c.red('  ' + error)); return refuse('same_account'); }
  }
  // Before spending anyone's money: what an OpenRouter turn will roughly cost.
  for (const a of list.filter(x => x.id === 'openrouter')) {
    const web = Boolean(o.web && o.webExplicit);
    let est;
    try {
      est = await openrouter.preflight(a.model, { web });
    } catch (error) {
      ui.say(c.red(`  ${error.message}`));
      return refuse('openrouter_preflight_failed', 1, soloCause(error));
    }
    ui.say(c.dim(`  ${a.name} via OpenRouter: likely ${openrouter.dollars(est.likely)}, est. max ${openrouter.dollars(est.maximum)} per turn ${web ? 'with web search' : 'at 4k input tokens'}.`));
  }
}

const settle = code => { process.exitCode = code; finish(code, line => process.stdout.write(line)); };
main().then(settle, e => {
  const input = e.code === 'INPUT_TIMEOUT' || e.code === 'INPUT_ERROR';
  console.error(ui.clean(input || e.code === 'SPAR_STOPPED' ? e.message : require('node:util').inspect(e)));
  settle(input ? 2 : 1);
});
