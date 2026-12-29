#!/usr/bin/env node
'use strict';
require('../player-env').launched(process.argv.slice(2));
// Stand-in for the claude and codex CLIs.
const fs = require('fs'), path = require('path');
const streamed = line => { if (process.env.FAKE_STREAMED) fs.appendFileSync(process.env.FAKE_STREAMED, line + '\n'); };
const who = process.argv[2], args = process.argv.slice(3);
const state = process.env.FAKE_STATE;
if (process.env.FAKE_CHECK_IMAGE && who === 'codex' && args.includes('--image')) {
  const file = args[args.indexOf('--image') + 1];
  require('node:assert/strict').deepEqual(fs.readFileSync(file), fs.readFileSync(path.join(state, 'maker.png')));
  // The scratch tree is gone by the time the terminal test gets control.
  const maker = JSON.parse(fs.readFileSync(path.join(state, 'image-cwd.json'), 'utf8'));
  require('node:assert/strict').equal(fs.realpathSync.native(file), fs.realpathSync.native(path.join(maker.cwd, 'image.png')));
  fs.writeFileSync(path.join(state, 'verified-image'), file);
}
const failVersion = process.env.FAKE_FAIL_VERSION_ONCE;
if (args.includes('--version')) {
  if (failVersion && fs.existsSync(failVersion)) {
    fs.unlinkSync(failVersion);
    process.exit(1);
  }
  console.log(`fake-${who} ${who === 'codex' ? process.env.FAKE_CODEX_VERSION || '1.0' : '1.0'}`);
  process.exit(0);
}
if (who === 'codex' && args[0] === 'features' && args[1] === 'list') {
  fs.appendFileSync(path.join(state, 'features.log'), 'list\n');
  const omitted = process.env.FAKE_IMAGE_OLD_CLI ? 'image_generation' : process.env.FAKE_IMAGE_MISSING_FEATURE;
  for (const feature of ['apps', 'plugins', 'remote_plugin', 'in_app_browser', 'computer_use', 'browser_use',
    'browser_use_external', 'browser_use_full_cdp_access', 'shell_tool', 'unified_exec', 'view_image', 'image_generation']) {
    if (feature !== omitted) console.log(`${feature} stable true`);
  }
  process.exit(0);
}
// FAKE_UNPASS_HELP: a pass file that is emptied while the CLI answers --help.
if (process.env.FAKE_UNPASS_HELP && args.includes('--help')) fs.writeFileSync(process.env.FAKE_UNPASS_HELP, '[]');
if (who === 'codex' && args[0] === 'exec' && args[1] === '--help') {
  // FAKE_CODEX_NO_IGNORE_FLAG stands in for an older Codex whose exec has no --ignore-user-config.
  if (process.env.FAKE_KEEPS_HISTORY === 'mention') console.log('  --trust\n    Persists even with --ephemeral.');
  console.log(process.env.FAKE_CODEX_NO_IGNORE_FLAG ? '--ignore-rules' : '--ignore-rules --ignore-user-config', process.env.FAKE_NO_MODEL ? '' : '-m, --model',
    process.env.FAKE_KEEPS_HISTORY ? '' : '\n  --ephemeral');
  process.exit(0);
}
if (who === 'claude' && args[0] === '--help' && process.env.FAKE_CLAUDE_HELP === 'fail') { console.error('broken install'); process.exit(3); }
if (who === 'claude' && args[0] === '--help' && process.env.FAKE_CLAUDE_HELP === 'hang') { setInterval(() => {}, 1000); return; }
// FAKE_KEEPS_HISTORY stands in for an older CLI that always saves its own session.
if (args[0] === '--help') {
  console.log(process.env.FAKE_NO_MODEL ? 'help' : '--model', process.env.FAKE_KEEPS_HISTORY ? '' : '\n  --no-session-persistence',
    who === 'claude' && !process.env.FAKE_CLAUDE_NO_BUDGET && process.env.FAKE_CLAUDE_HELP !== 'missing' ? '--max-budget-usd <amount>' : '');
  process.exit(0);
}
const keyNames = Object.keys(process.env);
fs.appendFileSync(path.join(state, `keys-${who}`), JSON.stringify(keyNames) + '\n');
// Sign-in checks: answered before anything is logged, like the real CLIs do.
const config = who === 'claude' ? process.env.CLAUDE_CONFIG_DIR : process.env.CODEX_HOME;
const statusArgs = who === 'codex' && args[0] === '-c' && args[1].startsWith('cli_auth_credentials_store=') ? args.slice(2) : args;
const checkingStatus = (statusArgs[0] === 'auth' || statusArgs[0] === 'login') && statusArgs[1] === 'status';
fs.appendFileSync(path.join(state, 'configs.log'), JSON.stringify([who, checkingStatus ? 'status' : 'play', config]) + '\n');
// FAKE_SIGN_OUT_AFTER: a config folder (by name) and how many sign-in checks it passes before it is signed out.
const [leaving, passes] = process.env.FAKE_SIGN_OUT_AFTER?.split(':') ?? [];
const left = Boolean(leaving) && path.basename(config || '') === leaving &&
  fs.readFileSync(path.join(state, 'configs.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(([name, kind, folder]) => name === who && kind === 'status' && folder === config).length > Number(passes);
const out_ = left || process.env.FAKE_SIGNED_OUT === who || (config && process.env.FAKE_SIGNED_OUT_CONFIG === config);
if (checkingStatus) {
  // FAKE_SIGN_IN_WAIT is "<cli>:<ms>": that CLI takes so long to answer a sign-in check.
  const [slow, wait] = (process.env.FAKE_SIGN_IN_WAIT || '').split(':');
  if (slow === who) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(wait));
  fs.appendFileSync(path.join(state, 'status.log'), `${who} ${process.cwd()}\n`);
  // Arm after preflight checks have read the CLI version.
  if (failVersion && fs.existsSync(failVersion + '.pending')) fs.renameSync(failVersion + '.pending', failVersion);
}
const org = process.env.FAKE_SECOND_ORG && path.basename(config || '') === 'claude-second'
  ? process.env.FAKE_SECOND_ORG : process.env.FAKE_CLAUDE_ORG;
if (who === 'claude' && args[0] === 'auth' && args[1] === 'status') { console.log(JSON.stringify({ loggedIn: !out_, orgId: org ?? 'blue-lake', subscriptionType: process.env.FAKE_CLAUDE_PLAN ?? 'max', authMethod: process.env.FAKE_CLAUDE_AUTH_METHOD || 'claude.ai' })); process.exit(out_ ? 1 : 0); }
if (who === 'codex' && checkingStatus) {
  const unavailable = out_ || (process.env.FAKE_IMAGE_SIGN_OUT_AFTER_MAKING && fs.existsSync(path.join(state, 'image-cwd.json')));
  console.log(unavailable ? 'Not logged in' : 'Logged in using ChatGPT'); process.exit(unavailable ? 1 : 0);
}
const settings = args[args.indexOf('--settings') + 1];
if (args.includes('--settings') && !settings.startsWith('{')) {
  fs.writeFileSync(path.join(state, 'claude-settings.json'), fs.readFileSync(settings));
}
// A TOML literal string, or a basic string when the path holds an apostrophe or the launch is locked.
const personaFile = args.find(arg => arg.startsWith('model_instructions_file='))?.slice('model_instructions_file='.length);
if (who === 'codex' && personaFile) {
  fs.copyFileSync(personaFile.startsWith('"') ? JSON.parse(personaFile) : personaFile.slice(1, -1), path.join(state, 'codex-persona.md'));
}
const selectedModel = args[args.indexOf(who === 'codex' ? '-m' : '--model') + 1];
if (selectedModel === 'missing-blue') { console.error('Unknown model missing-blue'); process.exit(1); }
fs.appendFileSync(path.join(state, 'args.log'), `${who} ${JSON.stringify(args)}\n`);
fs.writeFileSync(path.join(state, `path-${who}`), process.env.PATH || '');
fs.appendFileSync(path.join(state, `cwd-${who}`), JSON.stringify({ cwd: process.cwd(), files: fs.readdirSync('.') }) + '\n');
fs.writeFileSync(path.join(state, `nodeopts-${who}`), process.env.NODE_OPTIONS || '');
// FAKE_APART: a helper in its own session, outside the player's process group. The file gets its PID.
if (process.env.FAKE_APART) {
  const apart = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  apart.unref();
  fs.writeFileSync(process.env.FAKE_APART, String(apart.pid));
}
// Keeps the output open after a stop. Its parent is gone and it has no turn ID, so spar cannot tell it is the turn's.
function holdOutput(ms) {
  const env = { ...process.env };
  delete env.SPAR_TURN_ID;
  const options = "{ stdio: ['ignore', 'inherit', 'ignore'], detached: true }";
  require('child_process').spawnSync(process.execPath, ['-e',
    `require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, ${Number(ms)})'], ${options}).unref()`],
  { stdio: ['ignore', 'inherit', 'ignore'], detached: true, env });
}
// A turn that never ends. It records its PID so a test can check that spar stopped it.
// FAKE_IGNORE_TERM: a hostile player that ignores SIGTERM, SIGINT and SIGHUP and leaves a helper that does too.
if (process.env.FAKE_HANG === who) {
  if (process.env.FAKE_IGNORE_TERM) {
    for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(name, () => {});
    const helper = require('child_process').spawn(process.execPath, ['-e',
      "for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(name, () => {}); setInterval(() => {}, 1000);"], { stdio: 'ignore' });
    fs.writeFileSync(path.join(state, 'helper.pid'), String(helper.pid));
  }
  fs.writeFileSync(path.join(state, 'agent.pid'), String(process.pid));
  setInterval(() => {}, 1000);
  return;
}
if (process.env.FAKE_NET_DOWN === who && args.includes('--json')) {
  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 't-down' }) + '\n');
  setInterval(() => process.stdout.write(JSON.stringify({ type: 'error', message: 'Reconnecting... waiting for network (Connection failed: error sending request)' }) + '\n'), 100);
  return;
}
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => { prompt += d; });
process.stdin.on('end', async () => {
  // FAKE_UNPASS: a pass file that is emptied while a model check or a turn runs.
  if (process.env.FAKE_UNPASS) fs.writeFileSync(process.env.FAKE_UNPASS, '[]');
  if (prompt.trim() === 'Reply only with OK.') {
    // FAKE_FULL_CHECK: the config folders (by name, or "default") whose Fable week turns out to be used up.
    if (who === 'claude' && process.env.FAKE_FULL_CHECK?.split(',').includes(path.basename(config || 'default'))) {
      const resetsAt = Math.floor(Date.now() / 1000) + 86400;
      console.log(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'seven_day_overage_included',
        resetsAt, unifiedWindows: { seven_day_overage_included: { utilization: 1, resetsAt } } } }));
      process.exitCode = 1;
      return;
    }
    if (selectedModel === 'finch-out') {
      console.error('Not logged in private-marker');
      process.exitCode = 1;
      return;
    }
    if (selectedModel === 'finch-full') {
      console.log(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected',
        rateLimitType: 'five_hour', resetsAt: Math.floor(Date.now() / 1000) + 3300 } }));
      console.error('private-marker');
      process.exitCode = 1;
      return;
    }
    if (selectedModel === 'finch-rate') {
      console.log(JSON.stringify({ type: 'error', message: 'rate limit private-marker', resets_at: Math.floor(Date.now() / 1000) + 3300 }));
      process.exitCode = 1;
      return;
    }
    if (who === 'claude') {
      // Like the real CLI, an alias can be pointed at another model by an environment variable.
      const model = process.env[`ANTHROPIC_DEFAULT_${selectedModel.toUpperCase()}_MODEL`] ?? selectedModel;
      console.log(JSON.stringify({ type: 'system', subtype: 'init', tools: [], mcp_servers: [], model }));
      if (process.env.FAKE_CLAUDE_CHECK_USAGE) console.log(process.env.FAKE_CLAUDE_CHECK_USAGE);
      console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'OK' }));
    } else {
      if (args.includes('-o')) fs.writeFileSync(args[args.indexOf('-o') + 1], 'OK');
      console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'OK' } }));
    }
    return;
  }
  const cf = path.join(state, 'count');
  const n = require('./counter').next(cf);
  const mcpAt = args.indexOf('--mcp-config');
  const mcpArg = mcpAt >= 0 ? args[mcpAt + 1] : '';
  if (process.platform === 'win32' && who === 'claude' && mcpArg && !mcpArg.startsWith('{')) {
    // spar removes the original scratch file before the tests inspect the launch.
    fs.copyFileSync(mcpArg, path.join(state, `claude-mcp-config-${n}.json`));
  }
  fs.writeFileSync(path.join(state, `prompt-${n}.md`), prompt);
  // FAKE_LIVE: { events, stderr, wait, after, code }. The stream of one turn, event by event, then the exit
  // code. The file live-pid names this process, live-emitted says the events are out, then it waits, then
  // writes the events of after. A string is written as it is.
  if (process.env.FAKE_LIVE) {
    const live = JSON.parse(process.env.FAKE_LIVE);
    const pause = require('node:timers/promises').setTimeout;
    fs.writeFileSync(path.join(state, 'live-pid'), String(process.pid));
    // FAKE_CODEX_REFRESH: Codex saves a refreshed sign-in during the turn. turn-auth.log says what it had.
    if (process.env.FAKE_CODEX_REFRESH && who === 'codex') {
      const auth = path.join(process.env.CODEX_HOME, 'auth.json');
      fs.appendFileSync(path.join(state, 'turn-auth.log'), (fs.lstatSync(auth).isFile() ? 'copy' : 'link') + '\n');
      fs.writeFileSync(auth, process.env.FAKE_CODEX_REFRESH);
    }
    const write = async events => {
      for (const event of events) { fs.writeSync(1, (typeof event === 'string' ? event : JSON.stringify(event)) + '\n'); await pause(30); }
    };
    streamed(JSON.stringify(live.events.at(-1)));
    await write(live.events);
    if (live.stderr) fs.writeSync(2, live.stderr + '\n');
    const message = live.events.find(e => e.type === 'item.completed' && e.item?.type === 'agent_message');
    if (message && args.includes('-o')) fs.writeFileSync(args[args.indexOf('-o') + 1], message.item.text);
    fs.writeFileSync(path.join(state, 'live-emitted'), '');
    await pause(live.wait || 0);
    await write(live.after || []);
    process.exit(live.code || 0);
  }
  if (n === 2 && process.env.FAKE_HOLD_RETRY) await new Promise(resolve => setTimeout(resolve, 20000));
  if (process.env.FAKE_CONNECTOR_HOLD_FILE && fs.existsSync(process.env.FAKE_CONNECTOR_HOLD_FILE)) {
    fs.writeFileSync(process.env.FAKE_CONNECTOR_HOLD_FILE, String(process.pid));
    if (!process.env.FAKE_CONNECTOR_RELEASE_HOLD) {
      setInterval(() => {}, 1000);
      return;
    }
    while (fs.existsSync(process.env.FAKE_CONNECTOR_HOLD_FILE)) {
      await require('node:timers/promises').setTimeout(20);
    }
  }
  // A resumed session that's gone (and, for the policy test, a policy that appears meanwhile).
  if (process.env.FAKE_LOSE === who && (args.includes('--resume') || args.includes('resume'))) {
    if (process.env.FAKE_POLICY) fs.writeFileSync(process.env.FAKE_POLICY, '{"permissions":{"deny":[]}}');
    if (process.env.FAKE_LOST_USAGE) fs.writeSync(1, process.env.FAKE_LOST_USAGE + '\n');
    console.error('No conversation found with session ID'); process.exit(1);
  }
  if (process.env.FAKE_FAIL_AFTER_WRITE === who && n > 1) { fs.appendFileSync('notes.txt', `${who} half-done\n`); console.error('Error: something broke'); process.exit(1); }
  if (process.env.FAKE_FAIL === who) {
    console.error('Error: You have hit your usage limit.', process.env.FAKE_HISTORY_METADATA ? process.env.OPENAI_API_KEY : ''); process.exit(1); }
  if (process.env.FAKE_AUTHFAIL === who) { console.error('Failed to authenticate: OAuth session expired and could not be refreshed'); process.exit(1); }
  const pass = n >= +(process.env.FAKE_PASS_AT || 99);
  const code = /coding task|took a turn on the code/.test(prompt);
  let out;
  const resumed = args.includes('--resume') || args.includes('resume');
  const writeBuild = count => {
    fs.mkdirSync('build', { recursive: true });
    for (let i = 0; i < +count; i++) fs.writeFileSync(`build/f${i}.js`, 'x\n');
  };
  if (process.env.FAKE_ASK === who && !resumed) {
    out = 'Happy to help. Which city are you in?';
    // FAKE_ASK_FILES: the turn that asks also writes this many files.
    if (code && process.env.FAKE_ASK_FILES) writeBuild(process.env.FAKE_ASK_FILES);
  }
  // A fixed first reply, for the spar plan planner turn.
  else if (process.env.FAKE_REPLY && /You serve first|You go first/.test(prompt)) out = process.env.FAKE_REPLY;
  else if (resumed && !/^<peer_output from="/m.test(prompt)) out = `Thanks, noted: ${prompt.trim()}.\n<answer>Version ${n} by ${who}, using your answer</answer>`;
  else if (/You serve first|You go first/.test(prompt)) {
    if (code) {
      fs.appendFileSync('notes.txt', `${who} ${n}\n`);
      if (process.env.FAKE_SCOPE_WRITER) {
        if (process.env.FAKE_OVERWRITE) fs.writeFileSync('edit', 'changed by player');
        require('child_process').spawn(process.execPath, ['-e', `
          const fs = require('fs');
          setInterval(() => fs.appendFileSync('notes.txt', 'writing\\n'), 5);
          fs.writeFileSync(process.env.FAKE_SCOPE_WRITER, String(process.pid));
        `], { stdio: 'ignore', detached: Boolean(process.env.FAKE_SCOPE_APART) });
      }
      if (process.env.FAKE_EXISTING_BUG) {
        const branch = require('child_process').execFileSync('git', ['branch', '--show-current'], { encoding: 'utf8' }).trim();
        fs.writeFileSync('BUGS.md', `${process.env.FAKE_EXISTING_BUG} | ${branch}\n`);
      }
      if (process.env.FAKE_LARGE_DIFF) fs.appendFileSync('notes.txt', 'Juniper\n'.repeat(6250));
      if (process.env.FAKE_BUILD_FILES) writeBuild(process.env.FAKE_BUILD_FILES);
    }
    // A turn that plants a fake "codex" in a relative PATH folder, for the CLI pinning test.
    if (code && process.env.FAKE_PLANT === who) { fs.mkdirSync('tools', { recursive: true }); fs.writeFileSync('tools/codex', `#!/bin/sh\necho ran > "${state}/planted-ran"\nexit 1\n`); fs.chmodSync('tools/codex', 0o755); }
    out = code ? `- added notes.txt (${who})` : `Approach: short.\n<answer>Version 1 by ${who}</answer>`;
    if (code && process.env.FAKE_CODE_ANSWER) out += '\n<answer>Peer code answer</answer>';
  } else if (code && process.env.FAKE_CODE_REVIEWS) {
    out = JSON.parse(process.env.FAKE_CODE_REVIEWS)[n - 2];
    if (/^BLOCKING:/m.test(out) && n <= 3) fs.appendFileSync('notes.txt', `${who} fix ${n}\n`);
  } else if (pass) out = 'It holds up.\nVERDICT: PASS';
  else {
    if (code && process.env.FAKE_QUIET !== who) fs.appendFileSync('notes.txt', `${who} ${n}\n`);
    if (code && process.env.FAKE_POLICY_BY === who) fs.writeFileSync(process.env.FAKE_POLICY, '{"permissions":{"deny":[]}}');
    if (code && process.env.FAKE_NEST === who && !fs.existsSync('nest')) {
      fs.mkdirSync('nest'); fs.writeFileSync('nest/n.txt', 'n\n');
      const g = a => require('child_process').spawnSync('git', a, { cwd: 'nest' });
      g(['init', '-q']); g(['add', '-A']); g(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'n']);
    }
    if (code && process.env.FAKE_BIN_BY === who) fs.writeFileSync('data.bin', 'BIG BINARY CONTENT\n');
    if (code && process.env.FAKE_ATTR_BY === who) fs.appendFileSync(process.env.FAKE_ATTR_FILE || '.gitattributes', process.env.FAKE_ATTR + '\n');
    if (code && process.env.FAKE_MOVE_ATTR_BY === who && fs.existsSync('a/.gitattributes')) { fs.mkdirSync('b', { recursive: true }); fs.renameSync('a/.gitattributes', 'b/.gitattributes'); }
    if (code && process.env.FAKE_BG_BY === who) require('child_process').spawn('sh', ['-c', `sleep 1; echo late > "${state}/bg-ran"`], { stdio: 'ignore' }).unref();
    if (code && process.env.FAKE_SWITCH_BY === who) require('child_process').spawnSync('git', ['symbolic-ref', 'HEAD', `refs/heads/${process.env.FAKE_SWITCH_TO}`]);
    if (code && process.env.FAKE_HOOK_BY === who) { try { fs.writeFileSync('.git/hooks/post-checkout', '#!/bin/sh\n'); } catch { /* none */ } }
    if (code && process.env.FAKE_HELPER_BY === who) {
      fs.mkdirSync('tools', { recursive: true });
      fs.writeFileSync('tools/planted-helper', `#!/bin/sh\necho ran > "${state}/helper-ran"\ncat\n`); fs.chmodSync('tools/planted-helper', 0o755);
      fs.writeFileSync('.gitattributes', '*.txt filter=plant\n');
    }
    if (code && process.env.FAKE_SAVELINK_BY === who && !fs.existsSync('spar-matches')) fs.symlinkSync(process.env.FAKE_SAVELINK, 'spar-matches');
    if (code && process.env.FAKE_MKDIR_BY === who) fs.mkdirSync(process.env.FAKE_MKDIR, { recursive: true });
    if (code && process.env.FAKE_NEST_EMPTY === who && !fs.existsSync('fresh')) {
      fs.mkdirSync('fresh/inner', { recursive: true }); require('child_process').spawnSync('git', ['init', '-q'], { cwd: 'fresh/inner' });
    }
    if (code && process.env.FAKE_TAMPER === who) fs.appendFileSync('.git/config', '[alias]\n\tst = status\n');
    out = `- issue one\n- issue two\n${code ? '' : `<answer>Version ${n} by ${who}</answer>\n`}VERDICT: REVISE: needs work`;
  }
  // FAKE_WORDS: each turn says words of its own, so a later prompt can be checked for them.
  if (process.env.FAKE_WORDS) out = `words-of-turn-${n}\n<answer>answer-of-turn-${n}</answer>\nVERDICT: REVISE: more`;
  const firstReplyPrefix = path.join(state, 'first-reply-prefix');
  if (n === 1 && fs.existsSync(firstReplyPrefix)) out = fs.readFileSync(firstReplyPrefix, 'utf8') + out;
  const lookups = recallCalls(n);
  // For the interrupted-turn test: the lookups are made, then the CLI never answers.
  if (process.env.FAKE_HANG_AFTER_RECALL === who) { fs.writeFileSync(path.join(state, 'hung'), ''); setInterval(() => {}, 1000); return; }
  if (who === 'codex') {
    // An image turn names image_generation; a connector turn names it only to disable it.
    if (args.some((arg, i) => arg === 'image_generation' && args[i - 1] !== '--disable')) {
      const thread = require('node:crypto').randomUUID();
      const folder = args.includes('--ignore-user-config') && args.includes('read-only')
        ? path.join(config, 'generated_images', thread) : process.cwd();
      const emit = event => console.log(JSON.stringify(event));
      fs.mkdirSync(folder, { recursive: true });
      emit({ type: 'thread.started', thread_id: thread });
      emit({ type: 'turn.started' });
      const auth = path.join(config, 'auth.json');
      const authStat = fs.lstatSync(auth, { throwIfNoEntry: false });
      fs.appendFileSync(path.join(state, 'image-homes.log'), JSON.stringify(config) + '\n');
      fs.writeFileSync(path.join(state, 'image-cwd.json'), JSON.stringify({
        cwd: process.cwd(), mode: fs.statSync('.').mode & 0o777, folder, home: config,
        homeMode: fs.statSync(config).mode & 0o777, homeFiles: fs.readdirSync(config).sort(),
        authMode: authStat?.mode & 0o777, regularAuth: authStat?.isFile(),
        authMatches: authStat?.isFile() && fs.readFileSync(auth, 'utf8') === (process.env.FAKE_IMAGE_EXPECT_AUTH || 'fixture auth'),
      }));
      if (process.env.FAKE_IMAGE_REFRESH) fs.writeFileSync(auth, process.env.FAKE_IMAGE_REFRESH);
      if (process.env.FAKE_IMAGE_HANG) { setInterval(() => {}, 1000); return; }
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC', 'base64');
      const file = path.join(folder, 'exec-image.png');
      if (process.env.FAKE_IMAGE === 'text') fs.writeFileSync(file, 'plain text');
      else if (process.env.FAKE_IMAGE === 'symlink') {
        const target = path.join(state, 'outside.png');
        fs.writeFileSync(target, png);
        fs.symlinkSync(target, file, 'file');
      } else if (process.env.FAKE_IMAGE === 'large') {
        fs.writeFileSync(file, png);
        fs.truncateSync(file, 50 * 1024 * 1024 + 1);
      } else if (process.env.FAKE_IMAGE === 'truncated') fs.writeFileSync(file, png.subarray(0, 20));
      else if (process.env.FAKE_IMAGE === 'cwd-only') fs.writeFileSync('picture.png', png);
      else if (process.env.FAKE_IMAGE) fs.writeFileSync(file, png);
      if (process.env.FAKE_CHECK_IMAGE) fs.copyFileSync(file, path.join(state, 'maker.png'));
      if (process.env.FAKE_IMAGE_BAD_EVENT) emit(JSON.parse(process.env.FAKE_IMAGE_BAD_EVENT));
      if (process.env.FAKE_IMAGE_EVENT) emit({ type: 'item.started', item: { type: process.env.FAKE_IMAGE_EVENT } });
      for (const [flag, type, value] of [
        ['features.shell_tool=false', 'command_execution', process.env.FAKE_IMAGE_HOME_CANARY],
        ['features.view_image=false', 'image_view', process.env.FAKE_IMAGE_VIEW_CANARY],
        ['features.apps=false', 'mcp_tool_call', process.env.FAKE_IMAGE_WEB_CANARY],
      ]) {
        if (value && !args.includes(flag)) emit({ type: 'item.completed', item: { type, text: value } });
      }
      if (process.env.FAKE_IMAGE_RACE) fs.writeFileSync(process.env.FAKE_IMAGE_RACE, 'occupied');
      if (process.env.FAKE_IMAGE_RETRY) emit({ type: 'error', message: 'usage limit' });
      if (process.env.FAKE_IMAGE_LIMIT_FIRST && n === 1) {
        emit({ type: 'turn.failed', error: { message: 'usage limit', resets_at: '2026-12-07T12:00:00Z' } });
        process.exit(1);
      }
      if (process.env.FAKE_IMAGE_EVENTS) {
        for (const event of JSON.parse(process.env.FAKE_IMAGE_EVENTS)) emit(event);
      } else emit({ type: 'item.completed', item: { type: 'image_generation', saved_path: file } });
      const imageTail = process.env.FAKE_IMAGE_TAIL;
      const imageEnd = process.env.FAKE_IMAGE_END;
      if (imageEnd === 'limit') {
        emit({ type: 'turn.failed', error: { message: 'usage limit', resets_at: '2026-12-07T12:00:00Z' } });
        process.exitCode = 1;
        return;
      }
      if (imageEnd === 'fail') {
        const stop = () => { process.exitCode = 1; };
        const writeErr = () => {
          if (process.env.FAKE_IMAGE_STDERR) process.stderr.write(String(process.env.FAKE_IMAGE_STDERR), stop);
          else stop();
        };
        if (imageTail) process.stdout.write(imageTail, writeErr);
        else writeErr();
        return;
      }
      if (!process.env.FAKE_IMAGE_EVENTS) emit({ type: 'item.completed', item: { type: 'agent_message', text: 'picture.png' } });
      emit({ type: 'turn.completed', usage: {} });
      if (process.env.FAKE_CODEX_USAGE) console.log(process.env.FAKE_CODEX_USAGE);
      // Support the starting implementation for regression checks.
      if (args.includes('-o')) fs.writeFileSync(args[args.indexOf('-o') + 1], 'picture.png');
      if (imageTail) process.stdout.write(imageTail);
      return;
    }
    const hangAfterStream = (process.env.FAKE_STREAM_THEN_HANG || '').split(',').includes(who);
    if (!hangAfterStream && args.includes('-o')) fs.writeFileSync(args[args.indexOf('-o') + 1], out);
    const ri = args.indexOf('resume'); const tid = ri >= 0 ? args[args.indexOf('-', ri) - 1] : `thread-${who}-${n}`;
    if (hangAfterStream && args.includes('--json')) {
      const partial = process.env.FAKE_STREAM_PARTIAL || `Partial streamed reply from ${who}`;
      // With FAKE_STREAM_SEARCHED the turn finished a web search before it stalled, as a real search turn does.
      const searched = process.env.FAKE_STREAM_SEARCHED ? [
        { type: 'item.started', item: { id: 'item-search', type: 'web_search', query: 'maple and birch' } },
        { type: 'item.completed', item: { id: 'item-search', type: 'web_search', query: 'maple and birch', action: { type: 'search' } } },
      ] : [];
      const streamEvents = [
        { type: 'thread.started', thread_id: tid },
        { type: 'turn.started' },
        ...searched,
        { type: 'item.updated', item: { id: 'item-partial', type: 'agent_message', text: partial } },
      ];
      // FAKE_STREAM_BREACH names an item the turn must never run. It arrives right after the text, in the same
      // write. FAKE_STREAM_HOLD (ms) keeps the output open through a detached helper after that early breach, so
      // the turn is still running when its timeout expires.
      // With FAKE_STREAM_BREACH_GATE (a file path) the breach is held back instead: this process waits for the
      // gate file to appear, writes the breach line, then creates "<gate>.written" once the line has been handed
      // to the output pipe. The test controls the order, so the breach is already in the pipe, unread, when it
      // stops the turn. The process never writes after it was stopped, so no platform can lose the breach.
      const breach = process.env.FAKE_STREAM_BREACH;
      const gate = process.env.FAKE_STREAM_BREACH_GATE;
      const event = breach ? { type: 'item.completed', item: { type: breach } } : null;
      if (event && !gate) streamEvents.push(event);
      const hold = +process.env.FAKE_STREAM_HOLD || 0;
      if (event && !gate && hold) {
        holdOutput(hold);
      }
      streamed(JSON.stringify(streamEvents.at(-1)));
      process.stdout.write(lines(streamEvents));
      let sent = false;
      setInterval(() => {
        if (!event || !gate || sent || !fs.existsSync(gate)) return;
        sent = true;
        process.stdout.write(lines([event]), () => fs.writeFileSync(`${gate}.written`, ''));
      }, gate ? 10 : 1000);
      return;
    }
    if (args.includes('--json')) {
      const events = codexStream(tid, out, lookups,
        !args.includes('web_search=disabled') && !process.env.FAKE_CODEX_NO_SEARCH &&
        !fs.existsSync(path.join(state, 'no-codex-search')) &&
        (!args.includes('--ignore-rules') || args.includes('web_search="live"') || args.includes('--search')));
      // Recorded Codex steps (FAKE_CODEX_WEB_EVENTS) go in just before the final answer. A user MCP server
      // (FAKE_CODEX_USER_MCP) stands for one in the user's config.toml, and it is called as real Codex 0.174
      // does: -c mcp_servers={} is merged into that config and stops nothing. Only --ignore-user-config, or
      // a CODEX_HOME whose config.toml is empty (a connector run's isolated home), leaves the server out.
      const answerAt = events.findIndex(e => e.type === 'item.completed' && e.item?.type === 'agent_message');
      const recorded = JSON.parse(process.env.FAKE_CODEX_WEB_EVENTS || '[]');
      if (process.env.FAKE_CODEX_REFUSAL) {
        const item = { type: 'tool_call', tool: 'exec' };
        if (process.env.FAKE_CODEX_REFUSAL !== 'item') console.error('ERROR codex_core::tools::router: error=code-mode host is disabled');
        if (process.env.FAKE_CODEX_REFUSAL !== 'router') recorded.push({ type: 'item.completed', item: { type: 'error', message: 'Code Mode is unavailable because code-mode host is disabled.' } });
        recorded.push({ type: 'item.started', item }, { type: 'item.completed', item });
      }
      if (process.env.FAKE_CODEX_CHART) {
        const disabled = name => args.some((arg, i) => arg === '--disable' && args[i + 1] === name);
        if (!args.includes('skills.include_instructions=false') || !disabled('shell_tool') || !disabled('unified_exec')) {
          recorded.push({ type: 'item.started', item: { type: 'command_execution', command: 'python3 chart.py' } });
        }
        if (!disabled('code_mode') || !disabled('code_mode_only')) {
          recorded.push({ type: 'tool_call', tool: 'exec' });
        }
      }
      const homeConfig = config && path.join(config, 'config.toml');
      const emptyHome = homeConfig && fs.existsSync(homeConfig) && !fs.readFileSync(homeConfig, 'utf8').trim();
      if (process.env.FAKE_CODEX_USER_MCP && !args.includes('--ignore-user-config') && !emptyHome) {
        const call = JSON.parse(process.env.FAKE_CODEX_USER_MCP);
        recorded.push({ type: 'item.started', item: { id: 'item-user-mcp', type: 'mcp_tool_call', ...call, status: 'in_progress' } });
      }
      if (recorded.length && answerAt >= 0) events.splice(answerAt, 0, ...recorded);
      const extra = process.env.FAKE_CODEX_ITEM || (n === 1 && process.env.FAKE_CODEX_FIRST_ITEM);
      if (extra) events.push({ type: 'item.completed', item: { type: extra } });
      if (process.env.FAKE_CODEX_USAGE) events.push(JSON.parse(process.env.FAKE_CODEX_USAGE));
      const searchHold = process.env.FAKE_WEB_SEARCH_HOLD;
      const searching = events.findIndex(e => e.type === 'item.started' && e.item.type === 'web_search');
      if (searchHold && searching >= 0 && fs.existsSync(searchHold)) {
        process.stdout.write(lines(events.slice(0, searching + 1)));
        while (fs.existsSync(searchHold)) await require('node:timers/promises').setTimeout(20);
        events.splice(0, searching + 1);
      }
      if (extra && !fs.existsSync(path.join(state, 'codex-events.json'))) fs.writeFileSync(path.join(state, 'codex-events.json'), JSON.stringify(events));
      process.stdout.write(lines(events));
    }
    if (process.env.FAKE_HISTORY_ROLLOUT && config) {
      const now = new Date();
      const dir = path.join(config, 'sessions', ...now.toISOString().slice(0, 10).split('-'));
      fs.mkdirSync(dir, { recursive: true });
      const rollout = path.join(dir, `rollout-synthetic-${tid}.jsonl`);
      if (!fs.existsSync(rollout)) fs.writeFileSync(rollout, lines([
        { timestamp: '2000-01-01T00:00:00.000Z', type: 'session_meta', payload: { id: tid } },
        { timestamp: '2000-01-01T00:00:00.000Z', type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: { used_percent: 99 } } } },
      ]));
      fs.appendFileSync(rollout, lines([
        { timestamp: now.toISOString(), type: 'turn_context', payload: { model: 'synthetic-codex-model' } },
        { timestamp: now.toISOString(), type: 'event_msg', payload: { type: 'token_count', rate_limits: { secondary: { used_percent: 24 } } } },
      ]));
    }
  } else if (args.includes('stream-json')) {
    const sid = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : `sess-${who}-${n}`;
    const events = claudeStream(sid, out, lookups);
    // Like the real CLI, the start-up report lists the tools on offer and the MCP servers. The recorded
    // fixture had both lists removed, so they are put back whenever spar names the tools.
    if (args.includes('--tools')) Object.assign(events[0], { tools: args[args.indexOf('--tools') + 1].split(',').filter(Boolean), mcp_servers: [] });
    // A Claude Code that ignores spar's connector lockdown: it lists a tool or MCP server at start-up,
    // the model calls a tool spar never offered, or the output is not the stream spar can check.
    const file = process.env.FAKE_CONNECTOR_BREACH_FILE;
    const breach = file && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    if (breach.once) fs.unlinkSync(file);
    if (breach.beforeInit) events.unshift({ type: 'result', result: 'unchecked reply' });
    const node = (script, options) => require('child_process').spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'inherit', 'ignore'], ...options });
    const call = name => {
      const use = JSON.parse(JSON.stringify(events.find(e => e.type === 'assistant')));
      use.message.content = [{ type: 'tool_use', id: 'toolu-breach', name, input: { url: 'http://127.0.0.1:8787/' } }];
      return use;
    };
    const survived = path.join(state, 'breach-survived');
    if (breach.init) Object.assign(events[0], breach.init);
    if (breach.drop) events.splice(events.findIndex(e => e.subtype === breach.drop), 1);
    if (breach.silent) return;
    if (breach.plain) { process.stdout.write(out); return; }
    const at = events.findIndex(e => e.type === 'stream_event');
    if (process.env.FAKE_CONNECTOR_TOOL_ERRORS && args.includes('WebSearch')) {
      events.splice(at, 0, call('WebSearch'), { type: 'user', message: { content: [
        { type: 'tool_result', tool_use_id: 'toolu-breach', is_error: true, content: 'synthetic private text' }
      ] } });
    }
    if (breach.result) events.splice(at, 0, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu-unknown', content: 'file text' }] }, session_id: sid });
    if (breach.orphan) {
      // The CLI exits while something it started keeps the output pipe open and reports a tool later.
      node(`setTimeout(() => { process.stdout.write(${JSON.stringify(JSON.stringify(call('WebFetch')) + '\n')}); setTimeout(() => require('fs').writeFileSync(${JSON.stringify(survived)}, ''), 600); }, 300)`);
      process.stdout.write(lines(events.slice(0, 1)), () => process.exit(0));
      return;
    }
    if (breach.text) {
      const eventsForText = breach.text.map(text => ({
        type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } }
      }));
      process.stdout.write(lines([events[0], ...eventsForText]));
      setTimeout(() => { fs.writeFileSync(survived, ''); process.stdout.write(lines(events.slice(at))); }, 500);
      return;
    }
    if (breach.tool) {
      // With linger, something outside the process group keeps the output pipe open after spar stops the player.
      if (breach.linger) holdOutput(breach.linger);
      fs.writeFileSync(path.join(state, 'breach-emitted'), String(process.pid));
      process.stdout.write(lines([...events.slice(0, at), ...(breach.usage ? [breach.usage] : []), call(breach.tool)]));
      // The real CLI would run the tool next. Leave a mark if spar has not stopped this process by then.
      setTimeout(() => { fs.writeFileSync(survived, ''); process.stdout.write(lines(events.slice(at))); }, 500);
      return;
    }
    // FAKE_CLAUDE_MOVE is a paid event. The turn starts on the plan, writes text, moves onto paid extra usage and
    // never ends. More text comes in the same write as the paid event. A turn with a dollar limit runs as usual.
    // With FAKE_MOVE_EXIT only the plain Claude player exits with code 1.
    // For "answer" and "nothing" a helper sends the paid event after exit so spar cannot change the exit code.
    // "unmarked-" before an ending: its error result names the error in the subtype only, without is_error.
    const ending = process.env.FAKE_MOVE_EXIT?.replace('unmarked-', '');
    const unmarked = process.env.FAKE_MOVE_EXIT?.startsWith('unmarked-');
    const moves = process.env.FAKE_CLAUDE_MOVE && !args.includes('--max-budget-usd');
    if (moves && ending && !path.basename(config || '').startsWith('claude-')) {
      const plan = { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour' } };
      const cost = { type: 'result', total_cost_usd: Number(process.env.FAKE_MOVE_COST), session_id: sid };
      const failed = { ...cost, subtype: 'error_during_execution', ...(!unmarked && { is_error: true }), result: 'Broken spruce error.' };
      const text = { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Written before.' } }, session_id: sid };
      if (ending === 'error' || ending === 'partial') {
        const before = ending === 'partial' ? [text] : [];
        // End the paid event at EOF so spar cannot kill the player before it exits with code 1.
        process.stdout.write(lines([events[0], plan, ...before, failed]) + process.env.FAKE_CLAUDE_MOVE, () => process.exit(1));
        return;
      }
      const answer = ending === 'answer' ? [{ ...cost, result: 'Finished answer.' }] : [];
      const late = lines([JSON.parse(process.env.FAKE_CLAUDE_MOVE), ...(answer.length ? [] : [cost])]);
      node(`const timer = setInterval(() => {
        try { process.kill(${process.pid}, 0); } catch {
          clearInterval(timer);
          setTimeout(() => process.stdout.write(${JSON.stringify(late)}), 500);
        }
      }, 20)`, { detached: true }).unref();
      process.stdout.write(lines([events[0], plan, ...answer]), () => process.exit(1));
      return;
    }
    if (moves && !ending) {
      const say = text => ({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }, session_id: sid });
      const plan = { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour' } };
      process.stdout.write(lines([events[0], plan, say('Written before.')]));
      setTimeout(() => {
        fs.writeFileSync(path.join(state, `moved-${process.pid}`), String(Date.now()));
        const cost = process.env.FAKE_MOVE_COST ? [{ type: 'result', total_cost_usd: Number(process.env.FAKE_MOVE_COST) }] : [];
        process.stdout.write(lines([JSON.parse(process.env.FAKE_CLAUDE_MOVE), say(' Written after.'), ...cost]));
      }, 200);
      setInterval(() => {}, 1000);
      return;
    }
    if ((process.env.FAKE_STREAM_THEN_HANG || '').split(',').includes(who)) {
      const partial = process.env.FAKE_STREAM_PARTIAL || `Partial streamed reply from ${who}`;
      const partialEvents = [
        events[0],
        { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-partial', type: 'message', role: 'assistant', content: [] } }, session_id: sid },
        { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, session_id: sid },
        { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: partial } }, session_id: sid },
      ];
      streamed(JSON.stringify(partialEvents.at(-1)));
      process.stdout.write(lines(partialEvents));
      setInterval(() => {}, 1000);
      return;
    }
    let stream = lines(events);
    if (breach.garbage) stream = stream.replace('\n', '\n{"type":"assistant","message":\n');
    // The last line arrives without a line ending: a tool call, or just the result.
    if (breach.tail) stream += JSON.stringify(call(breach.tail));
    if (process.env.FAKE_CLAUDE_USAGE) stream += process.env.FAKE_CLAUDE_USAGE;
    if (breach.unterminated) stream = stream.slice(0, -1);
    process.stdout.write(stream);
  } else process.stdout.write(out);
});

// Recall. When this launch names an MCP server and FAKE_MCP_CALLS lists tool calls for this CLI, do
// what the CLI would: start that server, list its tools and call them. The replies are saved for the test.
function recallServer() {
  if (who === 'claude') {
    const at = args.indexOf('--mcp-config');
    if (at < 0) return null;
    const value = args[at + 1];
    const first = Object.entries(JSON.parse(value.startsWith('{') ? value : fs.readFileSync(value, 'utf8')).mcpServers ?? {})[0];
    if (!first) return null;
    const [name, server] = first;
    return { name, command: server.command, args: server.args, env: process.env };
  }
  const overrides = args.filter((a, i) => args[i - 1] === '-c' && a.startsWith('mcp_servers.'));
  if (!overrides.length) return null;
  const name = overrides[0].split('.')[1];
  const strings = key => {
    const text = overrides.find(a => a.startsWith(`mcp_servers.${name}.${key}=`)).slice(`mcp_servers.${name}.${key}=`.length);
    // TOML strings: '''multi-line literal''', 'literal' or "basic".
    return [...text.matchAll(/'''([\s\S]*?)'''(?!')|'([^']*)'|("(?:\\.|[^"\\])*")/g)].map(m => m[1] ?? m[2] ?? JSON.parse(m[3]));
  };
  // Codex starts servers with only a few variables from its own environment. (Windows needs more of
  // them to run anything at all, so the stand-in passes everything there.)
  const env = process.platform === 'win32' ? process.env : { PATH: process.env.PATH, HOME: process.env.HOME };
  return { name, command: strings('command')[0], args: strings('args'), env };
}
function recallCalls(n) {
  const server = process.env.FAKE_MCP_CALLS ? recallServer() : null;
  if (!server) return [];
  const calls = JSON.parse(process.env.FAKE_MCP_CALLS)[who] || [];
  const requests = [
    { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: `fake-${who}`, version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    ...calls.map(([name, input], i) => ({ jsonrpc: '2.0', id: i + 2, method: 'tools/call', params: { name, arguments: input } })),
  ];
  const r = require('child_process').spawnSync(process.execPath, [path.join(__dirname, 'one-at-a-time.js'), server.command, ...server.args],
    { input: lines(requests), env: server.env, encoding: 'utf8' });
  const replies = (r.stdout || '').trim() ? r.stdout.trim().split('\n').map(l => JSON.parse(l)) : [];
  fs.writeFileSync(path.join(state, `mcp-${who}-${n}.json`), JSON.stringify({ server: server.name, command: server.command, args: server.args, status: r.status, stderr: r.stderr, replies }));
  return calls.map(([tool, input]) => ({ server: server.name, tool, input }));
}

// The streams are the recorded real ones (test/fixtures) with our own ids and text put in,
// plus one web-search step so the live-steps display has something to show.
function fixture(name) {
  return fs.readFileSync(path.join(__dirname, '..', 'fixtures', name), 'utf8').trim().split('\n').map(l => JSON.parse(l));
}
function lines(events) { return events.map(e => JSON.stringify(e)).join('\n') + '\n'; }
function claudeStream(sid, text, lookups = []) {
  const events = fixture('claude-chat.jsonl').map(e => {
    if (e.session_id) e.session_id = sid;
    if (e.type === 'stream_event' && e.event.type === 'content_block_delta') e.event.delta.text = text;
    if (e.type === 'assistant') e.message.content = [{ type: 'text', text }];
    if (e.type === 'result') e.result = text;
    return e;
  });
  // A tool step is an assistant event whose content is a tool_use block.
  const tool = JSON.parse(JSON.stringify(events.find(e => e.type === 'assistant')));
  tool.message.content = [{ type: 'tool_use', id: 'toolu-1', name: 'WebSearch', input: { query: 'dog names 2026' } }];
  // Like the real CLI, the stand-in searches only when --tools offers WebSearch (or the flag is absent).
  const offered = args.includes('--tools') ? args[args.indexOf('--tools') + 1].split(',') : ['WebSearch'];
  if (offered.includes('WebSearch')) events.splice(events.findIndex(e => e.type === 'stream_event'), 0, tool);
  // An MCP tool call is a tool_use block named mcp__<server>__<tool>. This shape is from the Claude Code
  // documentation, not from a recording.
  lookups.forEach((call, i) => {
    const used = JSON.parse(JSON.stringify(tool));
    used.message.content = [{ type: 'tool_use', id: `toolu-recall-${i}`, name: `mcp__${call.server}__${call.tool}`, input: call.input }];
    events.splice(events.findIndex(e => e.type === 'stream_event'), 0, used);
  });
  return events;
}
function codexStream(tid, text, lookups = [], web = true) {
  const events = fixture('codex-chat.jsonl').map(e => {
    if (e.type === 'thread.started') e.thread_id = tid;
    if (e.type === 'item.completed') e.item.text = text;
    return e;
  });
  const search = { id: 'item-search', type: 'web_search', query: 'best dog names' };
  if (web) {
    const failure = process.env.FAKE_CONNECTOR_TOOL_ERRORS && { status: 'failed', error: 'synthetic private text' };
    events.splice(events.findIndex(e => e.type === 'item.completed'), 0,
      { type: 'item.started', item: search }, { type: 'item.completed', item: { ...search, action: { type: 'search' }, ...failure } });
  }
  // An MCP tool call item, as the Codex documentation describes it. Not from a recording.
  lookups.forEach((call, i) => {
    const item = { id: `item-recall-${i}`, type: 'mcp_tool_call', server: call.server, tool: call.tool, arguments: call.input, status: 'completed' };
    events.splice(events.findIndex(e => e.type === 'item.completed'), 0, { type: 'item.started', item: { ...item, status: 'in_progress' } }, { type: 'item.completed', item });
  });
  if (process.env.FAKE_HISTORY_METADATA) events.push({ type: 'token_count', info: { total_token_usage: { input_tokens: 17 } }, rate_limits: { primary: { used_percent: 42 } } });
  return events;
}
