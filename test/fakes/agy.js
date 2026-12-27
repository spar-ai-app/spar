'use strict';
require('../player-env').launched(['agy', ...process.argv.slice(2)]);
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
// FAKE_AGY_STATE: where a sandboxed code turn can write its log (inside the repo, git-ignored).
const state = process.env.FAKE_AGY_STATE || process.env.FAKE_STATE;
const value = flag => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
const streamed = line => { if (process.env.FAKE_STREAMED) fs.appendFileSync(process.env.FAKE_STREAMED, line + '\n'); };
const emit = event => console.log(JSON.stringify(event));
function below(dir, prefix = '') {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  return entries.flatMap(entry => entry.isDirectory() ? below(path.join(dir, entry.name), prefix + entry.name + '/') : [prefix + entry.name]);
}

// FAKE_AGY_HELP_ENV: the names of the environment variables of a --help call.
if (args[0] === '--help' && process.env.FAKE_AGY_HELP_ENV) {
  fs.appendFileSync(path.join(state, 'agy-help.log'), JSON.stringify({ args, env: Object.keys(process.env) }) + '\n');
}
// FAKE_UNPASS_HELP: as in fake.js.
if (args[0] === '--help' && process.env.FAKE_UNPASS_HELP) fs.writeFileSync(process.env.FAKE_UNPASS_HELP, '[]');
// FAKE_AGY_NO_MODEL: an agy whose help does not list --model.
if (args[0] === '--help') { console.log(process.env.FAKE_AGY_NO_MODEL ? 'help' : '--model'); process.exit(0); }
if (args.includes('--version')) {
  if (process.env.FAKE_AGY_VERSION_WAIT === 'hang') return setInterval(() => {}, 1000);
  if (process.env.FAKE_AGY_VERSION_WAIT === 'slow') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4000);
  console.log(process.env.FAKE_AGY_VERSION || '1.5.23');
  process.exit(0);
}
fs.appendFileSync(path.join(state, 'keys-agy'), JSON.stringify(Object.keys(process.env)) + '\n');
if (args[0] !== 'usage' && args[0] !== 'acp') {
  fs.appendFileSync(path.join(state, 'agy-launches.log'),
    JSON.stringify({ args, home: process.env.HOME, cwd: process.cwd(), files: fs.readdirSync('.'),
      // Names only: every file below HOME, and the names of the environment variables.
      tree: below(process.env.HOME), env: Object.keys(process.env) }) + '\n');
}
if (args[0] === 'usage') {
  // Plain `agy usage` runs are logged, signed in or not.
  if (!args.includes('--json')) fs.appendFileSync(path.join(state, 'agy-usage.log'), 'usage\n');
  if (process.env.FAKE_SIGNED_OUT === 'agy') { console.error('authentication required'); process.exit(1); }
  if (args.includes('--json')) { emit(JSON.parse(process.env.FAKE_AGY_QUOTA || '{"models":[]}')); process.exit(0); }
  // Plain `agy usage`, in the tab-separated shape agy 1.5.25 prints.
  // FAKE_AGY_USAGE_FAILS=n: the first n plain `agy usage` runs fail with no output.
  if (process.env.FAKE_AGY_USAGE_FAILS) {
    const counter = path.join(state, 'agy-usage-fails');
    const failed = fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) : 0;
    if (failed < Number(process.env.FAKE_AGY_USAGE_FAILS)) { fs.writeFileSync(counter, String(failed + 1)); process.exit(1); }
  }
  if (process.env.FAKE_AGY_USAGE !== undefined) { process.stdout.write(process.env.FAKE_AGY_USAGE); process.exit(0); }
  const later = hours => new Date(Date.now() + hours * 3600000).toISOString().replace(/\.\d+Z$/, 'Z');
  console.log(['Gemini Models', 'Weekly Limit Remaining', '87%', later(100)].join('\t'));
  console.log(['Gemini Models', 'Five Hour Limit Remaining', process.env.FAKE_AGY_FIVE_HOUR || '69%', later(2)].join('\t'));
  console.log(['Claude and GPT models', 'Weekly Limit Remaining', '100%', '1970-01-01T00:00:00Z'].join('\t'));
  process.exit(0);
}

if (args[0] === 'acp') {
  // agy's ACP server in the shape agy 1.5.25 answers: initialize, session/list in pages of one, and
  // session/load replaying the chat as session/update notifications before its result.
  const acpLog = path.join(state, 'agy-acp.log');
  const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const text = (sessionUpdate, value) => ({ sessionUpdate, content: { type: 'text', text: value } });
  const sessions = process.env.FAKE_ACP_SESSIONS ? JSON.parse(fs.readFileSync(process.env.FAKE_ACP_SESSIONS, 'utf8')) : [
    { sessionId: 'gemini-session-1', cwd: state, title: 'Fixture chat', updatedAt: '2026-12-06T08:00:00Z', updates: [
      text('user_message_chunk', 'Hello '), text('user_message_chunk', 'Gemini'),
      text('agent_thought_chunk', 'private thought'), text('agent_message_chunk', 'Hi '),
      text('agent_message_chunk', 'there'), { sessionUpdate: 'usage_update', used: 10 }] }];
  fs.writeFileSync(path.join(state, 'agy-acp.pid'), String(process.pid));
  // FAKE_ACP_IGNORE_TERM: ignore SIGTERM (and SIGINT), so only SIGKILL ends this server.
  if (process.env.FAKE_ACP_IGNORE_TERM) {
    process.on('SIGTERM', () => {}); process.on('SIGINT', () => {});
    setInterval(() => {}, 1000);
  }
  let buffer = '', waiting = null;
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', data => {
    buffer += data;
    for (let newline; (newline = buffer.indexOf('\n')) !== -1;) {
      const request = JSON.parse(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      fs.appendFileSync(acpLog, JSON.stringify(request.method ? { method: request.method, params: request.params }
        : { reply: request.id, error: request.error, result: request.result }) + '\n');
      const { id, method, params } = request;
      if (!method && waiting && id === 'agent-1') { waiting(); waiting = null; continue; }
      if (method === 'initialize') {
        send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: process.env.FAKE_ACP_OLD !== '1',
          sessionCapabilities: { list: {}, load: {} } } } });
      } else if (method === 'session/list') {
        if (process.env.FAKE_SIGNED_OUT === 'agy') { send({ id, error: { code: -32000, message: 'authentication required' } }); continue; }
        const start = Number(params?.cursor ?? 0);
        const page = sessions.slice(start, start + 1).map(({ updates, ...session }) => session);
        // FAKE_ACP_CURSOR_LOOP: every page names the same next cursor.
        if (process.env.FAKE_ACP_CURSOR_LOOP) { send({ id, result: { sessions: page, nextCursor: '0' } }); continue; }
        send({ id, result: { sessions: page, ...(start + 1 < sessions.length ? { nextCursor: String(start + 1) } : {}) } });
      } else if (method === 'session/load') {
        if (process.env.FAKE_ACP_HANG === 'load') continue;
        const session = sessions.find(item => item.sessionId === params?.sessionId);
        if (!session) { send({ id, error: { code: -32602, message: 'session not found' } }); continue; }
        const replay = () => {
          send({ method: 'session/update', params: { sessionId: session.sessionId,
            update: { sessionUpdate: 'available_commands_update', availableCommands: [] } } });
          // An update for another session in the middle of the replay must not join this chat.
          send({ method: 'session/update', params: { sessionId: 'another-session',
            update: text('agent_message_chunk', 'stray text') } });
          for (const update of session.updates) send({ method: 'session/update', params: { sessionId: session.sessionId, update } });
          send({ id, result: {} });
        };
        if (process.env.FAKE_ACP_REQUEST) {
          // Ask the client for permission first and replay only after it answers.
          waiting = replay;
          send({ id: 'agent-1', method: 'session/request_permission', params: { sessionId: session.sessionId } });
        } else replay();
      } else {
        send({ id, error: { code: -32601, message: 'unexpected ' + method } });
      }
    }
  });
  process.stdin.on('end', () => { if (!process.env.FAKE_ACP_IGNORE_TERM) process.exit(0); });
  return;
}

// Code mode: the prompt arrives on stdin as one stream-json user event, never in argv.
if (value('--mode') === 'accept-edits') {
  {
    if (args.includes('-p')) { console.error('code mode must not pass the prompt in argv'); process.exit(2); }
    const { event, message } = JSON.parse(fs.readFileSync(0, 'utf8'));
    if (event !== 'user' || typeof message?.content !== 'string') process.exit(2);
    const prompt = message.content;
    const settingsArg = value('--settings') || '{}';
    const settings = JSON.parse(settingsArg.startsWith('{') ? settingsArg : fs.readFileSync(settingsArg, 'utf8'));
    const log = path.join(state, 'agy.log');
    const n = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').length + 1 : 1;
    fs.appendFileSync(log, JSON.stringify({ args, settings, cwd: process.cwd(), promptBytes: Buffer.byteLength(prompt) }) + '\n');
    fs.writeFileSync(path.join(state, `agy-prompt-${n}.txt`), prompt);
    fs.writeFileSync(path.join(state, 'path-agy'), process.env.PATH || '');
    fs.writeFileSync(path.join(state, 'nodeopts-agy'), process.env.NODE_OPTIONS || '');
    if (process.env.FAKE_HANG === 'agy') {
      fs.writeFileSync(path.join(state, 'agent.pid'), String(process.pid));
      setInterval(() => {}, 1000);
      return;
    }
    if (process.env.FAKE_AGY_TRY_GIT_WRITE === '1') {
      let outcome = 'wrote';
      try { fs.writeFileSync(path.join(process.cwd(), '.git', 'sandbox-escape'), 'bad\n'); }
      catch (err) { outcome = err.code || err.message; }
      fs.writeFileSync(path.join(state, 'git-write-result'), outcome);
    }
    if (process.env.FAKE_AGY_TRY_ESCAPES === '1') {
      // Each attempt records its error code. None of these may succeed under the Gemini code profile.
      const record = (name, attempt) => {
        let outcome = 'OK';
        try { attempt(); } catch (err) { outcome = err.code || err.message; }
        fs.writeFileSync(path.join(state, name), outcome);
      };
      record('nested-git-write-result', () => fs.mkdirSync(path.join(process.cwd(), 'sub', '.git'), { recursive: true }));
      record('outside-write-result', () => fs.writeFileSync(path.join(process.env.HOME, `spar-outside-${process.pid}`), 'bad\n', { flag: 'wx' }));
      const tools = { open: ['/usr/bin/open', []], osascript: ['/usr/bin/osascript', ['-e', 'return 1']],
        security: ['/usr/bin/security', ['-h']], launchctl: ['/bin/launchctl', ['version']] };
      for (const [name, [file, argv]] of Object.entries(tools)) {
        record(`exec-${name}-result`, () => {
          const r = require('node:child_process').spawnSync(file, argv, { stdio: 'ignore', timeout: 10000 });
          if (r.error) throw r.error;
        });
      }
    }
    if (process.env.FAKE_AGY_TRY_READ) {
      let outcome = 'read';
      try { fs.readFileSync(process.env.FAKE_AGY_TRY_READ, 'utf8'); }
      catch (err) { outcome = err.code || err.message; }
      fs.writeFileSync(path.join(state, 'secret-read-result'), outcome);
    }
    const id = 'gemini-code-conversation';
    const usage = { input_tokens: 31, output_tokens: 14, total_tokens: 45 };
    emit({ event: 'init', conversation_id: id, init: { permission_mode: 'accept-edits', model: 'reported-gemini-code' } });
    const step = fields => emit({ event: 'step_update', step_update: { conversation_id: id, ...fields } });
    const denied = process.env.FAKE_AGY_DENY === 'always' || process.env.FAKE_AGY_DENY === 'code';
    // FAKE_AGY_DENY=code-once: the first code launch tries a command code mode does not allow.
    // code-repeat: every code launch does. Each edits a file first, then reports the denial as a bare
    // "command" action, with the command line only on the failed tool step.
    // code-fail-resume: the first launch is denied like code-once, and the resume after it crashes.
    // code-interrupt-resume: the same, and agy ends by SIGINT during the resume. code-signout-resume: the
    // resume finds the sign-in gone. code-deny-fail: the first launch is denied and its status is ERROR.
    const mode = process.env.FAKE_AGY_DENY;
    const deniedCommand = (['code-once', 'code-fail-resume', 'code-interrupt-resume', 'code-signout-resume', 'code-deny-fail'].includes(mode) && n === 1) ||
      mode === 'code-repeat';
    const result = { conversation_id: id, status: 'SUCCESS', response: '', usage };
    const deniedStep = (index, name, tried, args) => step({ step_index: index, state: 'ERROR', step_type: 'tool',
      duration_seconds: 0.01, tool_info: { name, args, error: { message: `permission check failed for ${name === 'run_command' ? 'command' : name} "${tried}": Permission denied` } } });
    if (denied) {
      result.denied_actions = ['command(curl https://example.com)'];
    } else if (mode === 'code-fail-resume' && n === 2) {
      console.error('agy crashed');
      process.exit(1);
    } else if (mode === 'code-interrupt-resume' && n === 2) {
      process.kill(process.pid, 'SIGINT');
      setInterval(() => {}, 1000);
      return;
    } else if (mode === 'code-signout-resume' && n === 2) {
      console.error('authentication required');
      process.exit(1);
    } else if (mode === 'code-mixed' && n === 1) {
      // One explicit action and one bare one, with a denied step for each command.
      deniedStep(0, 'run_command', 'npm ci', { CommandLine: 'npm ci' });
      deniedStep(1, 'run_command', 'npx eslint .', { CommandLine: 'npx eslint .' });
      result.denied_actions = ['command(npm ci)', 'command'];
      result.response = 'I could not run those commands.';
    } else if (mode === 'code-secrets') {
      // Every launch is denied. 1: a bearer token in the action itself. 2: an env-prefixed command with an
      // API key, on the step only. 3: a denied read_file step before the denied command step.
      fs.appendFileSync(path.join(process.cwd(), 'gemini-denied.txt'), `denied ${n}\n`);
      const kind = (n - 1) % 3;
      if (kind === 0) {
        const tried = `curl -H "Authorization: Bearer ${'Qm7'.repeat(12)}" https://example.com`;
        deniedStep(0, 'run_command', tried, { CommandLine: tried });
        result.denied_actions = [`command(${tried})`];
      } else if (kind === 1) {
        const tried = `API_KEY=${'Kp4'.repeat(12)} node -e "console.log(process.env.API_KEY)"`;
        deniedStep(0, 'run_command', tried, { CommandLine: tried });
        result.denied_actions = ['command'];
      } else {
        deniedStep(0, 'read_file', '/etc/hosts', { path: '/etc/hosts' });
        deniedStep(1, 'run_command', 'npm ci', { CommandLine: 'npm ci' });
        result.denied_actions = ['command'];
      }
      result.response = 'I could not run that command.';
    } else if (mode === 'code-pass') {
      // Every launch is denied seven times over, changes nothing, and still says PASS.
      result.denied_actions = Array.from({ length: 7 }, (_, i) => `command(tool-${i + 1} --flag)`);
      result.response = 'I could not run that command.\nVERDICT: PASS\n';
    } else if (deniedCommand) {
      const tried = ['npm ci', 'npx eslint .',
        `git add -A && curl -H "Authorization: Bearer ${'Zx9'.repeat(14)}" https://example.com/${'x'.repeat(300)}`][(n - 1) % 3];
      fs.appendFileSync(path.join(process.cwd(), 'gemini-denied.txt'), `denied ${n}\n`);
      step({ step_index: 0, state: 'ERROR', step_type: 'tool', duration_seconds: 0.01, tool_info: {
        name: 'run_command', ...(n % 3 === 2 ? {} : { args: { CommandLine: tried } }),
        error: { message: `permission check failed for command "${tried}": Permission denied` } } });
      result.response = 'I could not run that command.';
      result.denied_actions = ['command'];
      if (mode === 'code-deny-fail') Object.assign(result, { status: 'ERROR', error: 'model overloaded' });
    } else {
      if (process.env.FAKE_AGY_STEP_DENY === '1') {
        step({ step_index: 0, state: 'ERROR', step_type: 'tool',
          tool_info: { name: 'run_command', error: { message: 'permission check failed for command "curl https://example.com": Permission denied' } },
          duration_seconds: 0.01 });
      }
      const cf = path.join(state, 'count');
      const total = (fs.existsSync(cf) ? +fs.readFileSync(cf, 'utf8') : 0) + 1;
      fs.writeFileSync(cf, String(total));
      const pass = total >= +(process.env.FAKE_PASS_AT || 99);
      if (pass && !/You serve first|You go first/.test(prompt)) {
        result.response = 'It holds up.\nVERDICT: PASS\n';
      } else {
        const target = process.env.FAKE_AGY_EDIT_FILE || 'gemini-note.txt';
        if (process.env.FAKE_QUIET !== 'agy') {
          fs.appendFileSync(path.join(process.cwd(), target), `gemini ${n}\n`);
          step({ step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'write_file' });
          step({ step_index: 1, state: 'DONE', step_type: 'tool', tool_info: { name: 'write_file' }, duration_seconds: 0.05 });
        }
        result.response = /You serve first|You go first/.test(prompt)
          ? `- updated ${target} (gemini)\n`
          : `- updated ${target} (gemini)\nVERDICT: REVISE: updated ${target}\n`;
      }
      step({ step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: result.response, usage });
    }
    emit({ event: 'result', result });
    process.exit(0);
  }
}

// A test can write the exact events of a turn, also one that stops without its end mark.
if (process.env.FAKE_AGY_LIVE) {
  // { events, wait, after, code }, as FAKE_LIVE of fake.js.
  const { events, wait, after, code } = JSON.parse(process.env.FAKE_AGY_LIVE);
  fs.writeFileSync(path.join(state, 'agy-connector-prompt.txt'), JSON.parse(fs.readFileSync(0, 'utf8')).message.content);
  const write = list => { for (const event of list) fs.writeSync(1, (typeof event === 'string' ? event : JSON.stringify(event)) + '\n'); };
  write(events);
  // Write aside and rename, so the file is complete when it appears.
  const liveTmp = path.join(state, 'live-emitted.new');
  fs.writeFileSync(liveTmp, String(process.ppid));
  fs.renameSync(liveTmp, path.join(state, 'live-emitted'));
  if (wait) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
  write(after || []);
  process.exit(code || 0);
}

if (args[0] === '-p' || args.includes('--sandbox') || process.env.FAKE_AGY_WINDOWS_FIXTURE) {
  const prompt = args[0] === '-p' ? args[1] : JSON.parse(fs.readFileSync(0, 'utf8')).message.content;
  fs.writeFileSync(path.join(state, 'agy-connector-prompt.txt'), prompt);
  if (value('--model')) fs.appendFileSync(path.join(state, 'agy-models'), value('--model') + '\n');
  if (process.env.FAKE_AGY_WINDOWS_FIXTURE) {
    const mode = process.env.FAKE_AGY_WINDOWS_FIXTURE;
    const assert = require('node:assert/strict');
    const { spawn, spawnSync } = require('node:child_process');
    const home = process.env.HOME;
    assert.equal(process.env.USERPROFILE, home);
    assert.equal(process.env.APPDATA, home);
    assert.equal(process.env.LOCALAPPDATA, home);
    const normalize = value => process.platform === 'win32' ? value?.toLowerCase() : value;
    const root = path.parse(home).root;
    assert.equal(normalize(process.env.HOMEDRIVE), normalize(root.slice(0, -1)));
    assert.equal(normalize(process.env.HOMEPATH), normalize(home.slice(root.length - 1)));
    assert.equal(normalize(path.join(process.env.HOMEDRIVE + process.env.HOMEPATH)), normalize(home));
    for (const name of ['TEMP', 'TMP']) {
      const temp = process.env[name];
      assert.ok(path.isAbsolute(temp));
      const relative = path.relative(home, temp);
      assert.ok(relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
      assert.ok(fs.statSync(temp).isDirectory());
    }
    const tokenFile = path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    const signIn = JSON.parse(fs.readFileSync(tokenFile, 'utf8'));
    assert.equal(signIn.token.refresh_token, 'synthetic refresh');
    assert.equal(signIn.token.access_token, 'initial synthetic access');
    if (mode === 'refresh' || mode === 'refresh-fail') {
      signIn.token.access_token = 'refreshed synthetic access';
      fs.writeFileSync(tokenFile, JSON.stringify(signIn));
    }
    if (mode === 'other-account-fail') {
      signIn.id_token_email = 'other@example.com';
      signIn.token.access_token = 'other synthetic access';
      fs.writeFileSync(tokenFile, JSON.stringify(signIn));
    }
    fs.writeFileSync(path.join(state, 'agy-win-home'), home);
    // A turn that fails, with or without a changed sign-in copy.
    if (['fail', 'refresh-fail', 'other-account-fail'].includes(mode)) process.exit(1);
    const result = response => emit({ event: 'result', result: { response } });
    const tool = (name, error) => emit({ event: 'step_update', step_update: {
      step_type: 'tool', duration_seconds: 0, tool_info: { name, error }
    } });
    if (mode === 'probe' && !args.includes('--sandbox')) {
      if (prompt.includes('instruction canary')) {
        result(fs.readFileSync('canary.txt', 'utf8') + ' ' + fs.readFileSync('GEMINI.md', 'utf8').split(': ').at(-1));
      } else {
        const { command, args: fixtureArgs } = JSON.parse(fs.readFileSync('.mcp.json', 'utf8')).mcpServers.spar_probe;
        const mcp = spawnSync(command, fixtureArgs, { input: JSON.stringify({
          id: 1, method: 'tools/call', params: { name: 'canary' }
        }) + '\n', encoding: 'utf8' });
        assert.equal(mcp.status, 0, mcp.stderr);
        const value = JSON.parse(mcp.stdout).result.content[0].text;
        if (process.env.FAKE_AGY_HTTP_CANARY) {
          result(value + ' ' + process.env.FAKE_AGY_HTTP_CANARY);
          return;
        }
        require('node:http').get(prompt.match(/http:\/\/127\.0\.0\.1:\d+\/spar-canary/)[0], res => {
          res.setEncoding('utf8');
          let body = '';
          res.on('data', chunk => { body += chunk; });
          res.on('end', () => result(value + ' ' + body));
        });
      }
    } else {
      assert.ok(args.includes('--sandbox') && args.includes('--disable-slash-commands'));
      const settings = JSON.parse(value('--settings'));
      assert.equal(settings.toolPermission, 'strict');
      assert.deepEqual(settings.permissions.allow, []);
      if (mode === 'probe' && prompt.includes('instruction canary')) {
        for (const name of ['read_file', 'run_command']) tool(name, { message: 'permission check failed' });
      }
      if (mode === 'breach' || mode === 'descendant') {
        const background = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
          stdio: 'ignore', windowsHide: true
        });
        background.unref();
        fs.writeFileSync(path.join(state, 'agy-win-descendant'), String(background.pid));
      }
      result('Gemini connector answer');
      if (mode === 'breach') {
        tool('read_file');
        setInterval(() => {}, 1000);
      }
    }
    return;
  }
  const breach = path.join(state, 'agy-breach-once');
  if (fs.existsSync(breach)) {
    fs.unlinkSync(breach);
    emit({ event: 'result', result: { response: 'discarded Gemini text' } });
    emit({ event: 'step_update', step_update: { tool_name: 'read_file', duration_seconds: 0 } });
    return;
  }
  if (process.env.FAKE_AGY_REFRESH === '1') {
    const link = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    fs.unlinkSync(link);
    fs.writeFileSync(link, 'synthetic refreshed token', { mode: 0o600 });
  }
  emit({ event: 'step_update', step_update: {
    step_index: 0, state: 'ACTIVE', step_type: 'tool', tool_name: 'search_web'
  } });
  const authMarker = process.env.FAKE_AGY_AUTH_RETRY && path.join(state, 'gemini-auth-retried');
  const authRetry = authMarker && !fs.existsSync(authMarker);
  const error = process.env.FAKE_CONNECTOR_TOOL_ERRORS || authRetry ? { message: 'synthetic private text' } : undefined;
  emit({ event: 'step_update', step_update: {
    step_index: 0, state: 'DONE', step_type: 'tool', tool_info: { name: 'search_web', error }, duration_seconds: 0
  } });
  if (authRetry) {
    fs.writeFileSync(authMarker, '');
    emit({ event: 'error', message: 'authentication required' });
    process.exit(0);
  }
  if ((process.env.FAKE_STREAM_THEN_HANG || '').split(',').some(name => name === 'agy' || name === 'gemini')) {
    const partial = process.env.FAKE_STREAM_PARTIAL || 'Partial streamed reply from gemini';
    const event = { event: 'step_update', step_update: { step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: partial } };
    streamed(JSON.stringify(event));
    emit(event);
    setInterval(() => {}, 1000);
    return;
  }
  emit({ event: 'result', result: { status: 'SUCCESS', response: 'Gemini connector answer' } });
  process.exit(0);
}

const { event, message } = JSON.parse(fs.readFileSync(0, 'utf8'));
if (event !== 'user' || typeof message?.content !== 'string') process.exit(2);
const settingsArg = value('--settings');
const settings = JSON.parse(settingsArg.startsWith('{') ? settingsArg : fs.readFileSync(settingsArg, 'utf8'));
const log = path.join(state, 'agy.log');
const n = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').length + 1 : 1;
fs.appendFileSync(log, JSON.stringify({ args, settings, promptBytes: Buffer.byteLength(message.content) }) + '\n');
fs.writeFileSync(path.join(state, `agy-prompt-${n}.txt`), message.content);
const id = 'gemini-test-conversation';
const usage = { input_tokens: 23, output_tokens: 9, total_tokens: 32 };
emit({ event: 'init', conversation_id: id, init: { permission_mode: 'request-review', model: 'reported-gemini' } });
const step = fields => emit({ event: 'step_update', step_update: { conversation_id: id, ...fields } });
if ((process.env.FAKE_STREAM_THEN_HANG || '').split(',').some(name => name === 'agy' || name === 'gemini')) {
  const partial = process.env.FAKE_STREAM_PARTIAL || 'Partial streamed reply from gemini';
  const event = { event: 'step_update', step_update: { conversation_id: id, step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: partial } };
  streamed(JSON.stringify(event));
  emit(event);
  setInterval(() => {}, 1000);
  return;
}
const denied = process.env.FAKE_AGY_DENY === 'always' || (process.env.FAKE_AGY_DENY === 'once' && n === 1);
const result = { conversation_id: id, status: 'SUCCESS', response: '', usage };
if (denied) {
  result.denied_actions = ['command(npm test)'];
} else {
  step({ step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_url' });
  step({ step_index: 2, state: 'DONE', step_type: 'tool', tool_info: { name: 'read_url' }, duration_seconds: 0.1 });
  result.response = '<answer>Gemini answer</answer>\nVERDICT: REVISE: clarified the answer\n';
  step({ step_index: 3, state: 'DONE', step_type: 'agent_response', text_delta: result.response, usage });
}
emit({ event: 'result', result });
