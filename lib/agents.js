'use strict';
// The built-in players. Each one is the provider's own official CLI, signed in with your own plan.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { randomBytes } = require('node:crypto');
const { codexTelemetry } = require('./codex-telemetry');
const { IS_WIN, runCli, agentEnv, geminiEnv, killTree, withoutHubDir } = require('./run');

const { recipes, claudeConnectorPrompt, claudeTextGuard, claudeConnectorArgs, claudeConnectorCheck, connectorRefusal } = require('./connector-recipes');

const { hasValidGeminiToken } = require('./connector-gemini');

const TEST_COMMANDS = ['Bash(npm test:*)', 'Bash(pnpm test:*)', 'Bash(yarn test:*)', 'Bash(pytest:*)', 'Bash(python -m pytest:*)',
  'Bash(cargo test:*)', 'Bash(go test:*)', 'Bash(git status:*)', 'Bash(git diff:*)', 'Bash(git log:*)'];

function claudeCredentialDenies() {
  const credentials = ['.spar/profiles', '.claude/.credentials.json', '.codex/auth.json'].flatMap(rel => {
    const suffixes = rel === '.spar/profiles' ? ['', '/**'] : [''];
    const spelled = path.join(os.homedir(), rel);
    // Also deny the resolved path: spar launches profiles by it, and a ~ rule doesn't name it when HOME
    // or a folder under it is a symlink.
    let real = spelled;
    try { real = fs.realpathSync(spelled); }
    catch { try { real = path.join(fs.realpathSync(os.homedir()), rel); } catch { /* spelled only */ } }
    const paths = [`~/${rel}`];
    // Claude Code writes a Windows drive path in rules as //c/..., without the colon.
    if (real !== spelled) paths.push(`//${real.split(path.sep).join('/').replace(/^([a-z]):/i, (_, d) => d.toLowerCase()).replace(/^\/+/, '')}`);
    return paths.flatMap(file => suffixes.map(suffix => file + suffix));
  });
  return ['Read', 'Glob', 'Grep', 'Write', 'Edit'].flatMap(tool => credentials.map(file => `${tool}(${file})`));
}

// Claude Code settings for code matches: Bash runs in Claude Code's OS sandbox with no network and no
// way to run unsandboxed, and the file tools can't write inside .git. root is the real repo path.
function claudeCodeSettings(root) {
  const r = String(root).replace(/^\/+/, '');
  const deny = [`Edit(//${r}/.git)`, `Edit(//${r}/.git/**)`, ...claudeCredentialDenies()];
  return JSON.stringify({
    permissions: { deny },
    sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: false, excludedCommands: [], network: { allowedDomains: [] } },
  });
}

function codexAuthArgs(store) {
  return store ? ['-c', `cli_auth_credentials_store=${store}`] : [];
}

const short = (x, n = 60) => { x = String(x || '').replace(/\s+/g, ' ').trim(); return x.length > n ? x.slice(0, n - 1) + '…' : x; };
const base = f => String(f || '').split(/[\\/]/).pop();
// What each agent is doing right now, in the words its own app would use.
const recallStep = input => (typeof input?.query === 'string' ? `searching the project archive for ${short(input.query, 40)}` : 'reading the project archive');
function claudeStep(b) {
  const i = b.input || {};
  if (String(b.name).startsWith('mcp__spar_recall__')) return recallStep(i);
  return ({ WebSearch: `searching the web for ${short(i.query, 40)}`, WebFetch: `reading ${short(i.url, 40)}`, Read: `reading ${base(i.file_path)}`, Edit: `editing ${base(i.file_path)}`,
    Write: `writing ${base(i.file_path)}`, Bash: `running ${short(i.command, 40)}`, Grep: 'searching files', Glob: 'looking through files', TodoWrite: 'making a plan' })[b.name] || `using ${b.name}`;
}
function codexStep(e) {
  const it = e.item || {};
  if (e.type !== 'item.started') return null;
  if (it.type === 'command_execution') return `running ${short(it.command, 40)}`;
  if (it.type === 'web_search') return `searching the web for ${short(it.query, 40)}`;
  if (it.type === 'file_change') return 'editing files';
  if (it.type === 'reasoning') return 'thinking';
  return null;
}
// onUnread, when given, is told about every line that is not a JSON event the handler could read.
function lines(onJson, onUnread) {
  let buf = '';
  const parse = chunk => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!l) continue;
      try {
        const event = l.startsWith('{') ? JSON.parse(l) : null;
        if (event && (!onUnread || typeof event.type === 'string')) {
          onJson(event);
          continue;
        }
      } catch { /* unreadable */ }
      onUnread?.();
    }
  };
  parse.hasTail = () => buf.length > 0;
  return parse;
}

// Outside code matches, each side gets the brief of its own chat app, so it answers, formats, searches
// and asks questions the way it does there (Claude Code and Codex are coding agents by default).
const PERSONA = {
  claude: 'You are Claude, an AI assistant made by Anthropic, chatting with the user the way you would in the Claude app. Answer naturally, use Markdown where it helps, search the web when current facts matter and cite what you used. If the request is ambiguous and the answer depends on details only the user knows, ask them first. The user is also asking ChatGPT and will share its replies: judge them on their merits.',
  codex: 'You are ChatGPT, a helpful assistant made by OpenAI, chatting with the user the way you would in the ChatGPT app. Answer naturally, use Markdown where it helps, search the web when current facts matter and cite what you used. If the request is ambiguous and the answer depends on details only the user knows, ask them first. The user is also asking Claude and will share its replies: judge them on their merits.',
};
function chatPersona(bin, web) {
  const persona = PERSONA[bin];
  return web ? persona : persona?.replace(', search the web when current facts matter and cite what you used.',
    '. You have no web access in this match, so say when an answer may be out of date.');
}

// spar's own scratch files live in a fresh private folder made for this run (random name, mode 0700),
// created with exclusive-create, so a symlink planted in the temp folder by an earlier code match can
// never be followed to overwrite one of your files.
let scratch = null;
function scratchDir() {
  if (scratch) return scratch;
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-'));
  fs.chmodSync(scratch, 0o700);
  process.on('exit', () => { try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* gone */ } });
  return scratch;
}
function claudeChatSettings() {
  const settings = JSON.stringify({ permissions: { deny: claudeCredentialDenies() } });
  if (!IS_WIN) return settings;
  // On Windows the settings go in a private file. Launches there no longer use cmd.exe, but a file
  // keeps the command line short and the same as earlier releases.
  const file = path.join(scratchDir(), 'claude-chat-settings.json');
  if (!fs.existsSync(file)) fs.writeFileSync(file, settings, { flag: 'wx', mode: 0o600 });
  return file;
}

// Recall adds one MCP server to a chat launch: spar's own, read-only and held to one project. It is
// named on the command line for that launch only, so nothing is saved to your CLI's configuration.
function claudeMcpConfig(recall) {
  const config = JSON.stringify({ mcpServers: { [recall.server]: { command: recall.command, args: recall.args } } });
  if (!IS_WIN) return config;
  const file = path.join(scratchDir(), `claude-recall-${recall.key}-${process.pid}-${randomBytes(8).toString('hex')}.json`);
  fs.writeFileSync(file, config, { flag: 'wx', mode: 0o600 });
  require('./players').privateWindowsAcl(file);
  return file;
}
// With recall search on, Claude Code gets none of the built-in tools that read files or run commands,
// so its only way to the hub is spar's server. Named here as a second layer under --tools.
const RECALL_DENIED_TOOLS = ['Bash', 'Read', 'Glob', 'Grep', 'Edit', 'Write', 'LS', 'MultiEdit',
  'NotebookRead', 'NotebookEdit', 'Agent', 'Task', 'Skill', 'SlashCommand', 'LSP', 'PowerShell', 'Monitor',
  'REPL', 'EnterWorktree', 'ExitWorktree', 'ListMcpResourcesTool', 'ReadMcpResourceTool', 'WebFetch'];
// In a recall match no player launch is told where the hub is.
const playEnv = (env, recalling) => (recalling ? withoutHubDir(env) : env);

function personaFile(web, persona) {
  const f = path.join(scratchDir(), web ? 'persona-chatgpt.md' : 'persona-chatgpt-offline.md');
  if (!fs.existsSync(f)) fs.writeFileSync(f, persona, { flag: 'wx', mode: 0o600 });
  return f;
}

const GEMINI_CODE_REFUSAL = 'Gemini is available for chat only. spar could not verify that Antigravity blocks .git writes, network access and reads of other accounts’ credential files in code matches.';
function geminiChatSettings(web) {
  // Explicit denies take precedence over saved grants. The command allowlist is empty.
  const deny = ['command(*)', 'read_file(*)', 'write_file(*)', 'mcp(*)', 'execute_url(*)', 'download_url(*)'];
  if (!web) deny.push('read_url(*)');
  const settings = JSON.stringify({
    allowNonWorkspaceAccess: false, toolPermission: 'strict', permissions: { allow: [], deny },
  });
  if (!IS_WIN) return settings;
  const file = path.join(scratchDir(), `gemini-chat-settings-${web ? 'web' : 'offline'}.json`);
  if (!fs.existsSync(file)) fs.writeFileSync(file, settings, { flag: 'wx', mode: 0o600 });
  return file;
}

const geminiSignedOut = /authentication required|not authenticated|not logged in|not signed in|please sign in/i;
const geminiSession = id => typeof id === 'string' && /^[a-z0-9_-]{1,128}$/i.test(id);
const geminiDeniedAction = action => {
  const label = typeof action === 'string' ? action :
    action?.command || [action?.action, action?.target].filter(Boolean).join(' ') || JSON.stringify(action);
  return short(String(label).replace(/[\x00-\x1f\x7f-\x9f]/g, ' '), 160);
};

// Codex features a chat match never needs (names checked with `codex features list`, codex-cli 0.173).
const CODEX_CHAT_FEATURES_OFF = ['apps', 'plugins', 'remote_plugin', 'in_app_browser', 'computer_use',
  'browser_use', 'browser_use_external', 'browser_use_full_cdp_access'];

const CODEX_IMAGE_FEATURES_OFF = [...CODEX_CHAT_FEATURES_OFF, 'shell_tool', 'unified_exec', 'view_image'];
const imageSupport = new Map();

function readImageAuth(file) {
  try {
    if (!fs.lstatSync(file).isFile()) throw new Error();
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    try {
      if (!fs.fstatSync(fd).isFile()) throw new Error();
      return fs.readFileSync(fd);
    } finally { fs.closeSync(fd); }
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error('Image generation requires a readable Codex auth.json file.');
  }
}

function saveImageAuth(file, copy, original) {
  const updated = readImageAuth(copy);
  if (!updated || updated.equals(original)) return;
  const stage = path.join(path.dirname(file), `.spar-auth-${randomBytes(16).toString('hex')}`);
  const fd = fs.openSync(stage, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, updated); }
    finally { fs.closeSync(fd); }
    // Keep a newer sign-in or a sign-out made while Codex was running.
    if (readImageAuth(file)?.equals(original)) fs.renameSync(stage, file);
  } finally { fs.rmSync(stage, { force: true }); }
}

function playWithConnectorRecipe(agent, options) {
  const refusal = connectorRefusal(agent.id);
  if (refusal) throw new Error(refusal);
  return recipes[agent.id.split('@')[0]].play(agent, options);
}

const AGENTS = {
  claude: {
    id: 'claude', name: 'Claude', bin: 'claude', install: 'npm i -g @anthropic-ai/claude-code', login: 'claude  (then /login)',
    color: 'orange',
    async play({ prompt, cwd, root, code, web, model, effort, keepKeys, onStep, onText, resume, provenance, connector, signal, recall, recalling, onLockdownIgnored, usage }) {
      const refusal = connector && connectorRefusal('claude');
      if (refusal) throw new Error(refusal);
      const args = [...recipes.claude.streamArgs];
      if (resume) args.push('--resume', resume);
      else if (!code) {
        const persona = chatPersona('claude', web);
        args.push('--system-prompt', persona);
        if (provenance) provenance.system_prompt = persona;
      }
      if (model) args.push('--model', model);
      if (effort) args.push('--effort', effort);
      if (connector) args.push(...claudeConnectorArgs(web));
      else if (code) {
        if (!root) throw new Error('Code matches need the repository path.');
        const webTool = web ? ['WebSearch'] : [];
        // No settings sources at all: your user, project and local settings could otherwise add sandbox
        // exclusions, writable paths or network domains. Sign-in isn't a setting, so it still works.
        args.push('--setting-sources', '', '--strict-mcp-config', '--permission-mode', 'acceptEdits',
          '--tools', ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash', ...webTool].join(','),
          '--disallowedTools', 'WebFetch,mcp__*', '--settings', claudeCodeSettings(root),
          '--allowedTools', ['Read', 'Glob', 'Grep', 'Edit', 'Write', ...TEST_COMMANDS, ...webTool].join(','));
      } else {
        args.push('--permission-mode', 'dontAsk', '--settings', claudeChatSettings());
        const webTools = web ? ['WebSearch'] : [];
        if (recall) {
          // Recall search, chat matches only. This launch is held to spar's own server: none of your Claude
          // settings (they could allow Bash or add hooks), no MCP server but spar's, and no built-in tool that
          // reads files or runs commands, so the hub's files cannot be read around the server. Every flag is
          // spelled as claude --help prints it.
          const search = web ? ['WebSearch'] : [];
          const denied = web ? RECALL_DENIED_TOOLS : [...RECALL_DENIED_TOOLS, 'WebSearch'];
          args.push('--setting-sources', '', '--mcp-config', claudeMcpConfig(recall), '--strict-mcp-config',
            '--tools', search.join(','), '--disallowedTools', denied.join(','),
            '--allowedTools', [...recall.tools.map(tool => `mcp__${recall.server}__${tool}`), ...search].join(','));
        } else {
          const tools = ['Read', 'Glob', 'Grep', ...webTools].join(',');
          args.push('--setting-sources', '', '--strict-mcp-config', '--tools', tools, '--allowedTools', tools);
        }
      }
      let result = '', live = '', session = null, child = null, breach = null;
      const seen = new Set();
      const ignored = kind => onLockdownIgnored?.(kind);
      const check = connector ? claudeConnectorCheck(web, ignored) : null;
      const guard = connector ? claudeTextGuard() : null;
      let guardedStop = false;
      if (connector) prompt = claudeConnectorPrompt(prompt, web);
      // The first breach stops the player's whole process group. Nothing after it is read.
      const stop = what => { if (!breach) { breach = what; killTree(child); } };
      const lockdown = () => Object.assign(new Error(`Claude Code reported ${breach}, which spar does not allow in connector runs. The turn was stopped and its reply discarded.`), { lockdown: true });
      const parse = lines(e => {
        if (breach || guardedStop) return;
        const verdict = check?.(e);
        if (verdict?.breach) { stop(verdict.breach); return; }
        if (guard?.(e)) { guardedStop = true; killTree(child); return; }
        if (verdict?.skip || (check && !check.reported())) return;
        if (e.session_id) session = e.session_id;
        if (provenance) {
          if (e.session_id) provenance.session_id = e.session_id;
          const reported = e.type === 'assistant' ? e.message?.model : e.type === 'system' && e.subtype === 'init' ? e.model : null;
          if (typeof reported === 'string') provenance.model = reported;
          if (e.type === 'assistant' && Array.isArray(e.message?.content)) {
            const blocks = e.message.content.filter(block => block?.type === 'text' && typeof block.text === 'string');
            if (blocks.length) (provenance.assistant_messages ||= []).push(blocks.map(block => block.text).join(''));
          }
          if (e.type === 'result') {
            provenance.usage = e.usage;
            provenance.model_usage = e.modelUsage;
            provenance.total_cost_usd = e.total_cost_usd;
            if (typeof e.model === 'string') provenance.model = e.model;
            if (typeof e.result === 'string') provenance.reply = e.result;
          }
        }
        if (e.type === 'stream_event' && e.event && e.event.type === 'content_block_delta' && e.event.delta) {
          if (e.event.delta.type === 'text_delta') { live += e.event.delta.text; if (onText) onText(live); }
          if (e.event.delta.type === 'thinking_delta' && onStep) onStep('thinking');
        }
        if (e.type === 'assistant' && e.message && Array.isArray(e.message.content)) for (const b of e.message.content) if (b?.type === 'tool_use' && !seen.has(b.id)) { seen.add(b.id); if (onStep) onStep(claudeStep(b)); live = ''; }
        if (e.type === 'result' && typeof e.result === 'string') result = e.result;
      }, check ? () => ignored('unreadable_line') : undefined);
      let r;
      try {
        r = await runCli('claude', args, { playerId: this.id, usage, input: prompt, cwd: connector ? scratchDir() : cwd, signal, guarded: connector, env: playEnv(agentEnv(keepKeys, code ? root : null, this.configDir ? { CLAUDE_CONFIG_DIR: this.configDir } : undefined, connector), recalling), onChild: c => { child = c; }, onData: parse });
      } catch (error) {
        // A breach is reported as a breach even if the stopped player then timed out or failed.
        if (breach) throw lockdown();
        throw error;
      }
      if (breach) throw lockdown();
      if (guardedStop) throw Object.assign(new Error('player produced no answer'), { guardedStop: true });
      if (check && parse.hasTail()) ignored('unterminated_line');
      if (check && signal?.aborted) throw new Error('The turn was stopped before it finished.');
      if (check && !check.reported()) {
        throw Object.assign(new Error('Claude Code did not report its starting tools and MCP servers.'), { lockdownUnverified: true });
      }
      // A connector reply comes only from events that passed the check, never from raw output.
      const text = result.trim() || (check || r.stdout.trim().startsWith('{') ? live.trim() : r.stdout.trim());
      if (r.code !== 0 || !text) {
        const err = new Error(tidyError(this.profile ? this.id : 'Claude', r, this.profile ? this.login : 'claude auth login'));
        if (resume && /no conversation|not found|session/i.test(r.stderr + r.stdout)) err.lostSession = true;
        if (provenance && !provenance.reply && live) provenance.reply = live;
        throw err;
      }
      return { text, session, rawText: result.trim() ? result : live.trim() ? live : r.stdout };
    },
    // true / false, or null when we can't tell (an older Claude Code, or API keys in use).
    async reviewImage({ prompt, bytes, mime, cwd, signal, launch, usage }) {
      const args = ['-p', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json',
        '--setting-sources', '', '--strict-mcp-config', '--tools', ''];
      const input = JSON.stringify({ type: 'user', message: { role: 'user', content: [
        { type: 'text', text: prompt },
        { type: 'image', source: { type: 'base64', media_type: mime, data: bytes.toString('base64') } },
      ] }, parent_tool_use_id: null, session_id: '' }) + '\n';
      let result;
      const r = await runCli(this.bin, args, { launch, cwd, signal, usage, playerId: this.id, input,
        env: agentEnv(false, null, this.configDir ? { CLAUDE_CONFIG_DIR: this.configDir } : undefined, true),
        onData: lines(event => { if (event.type === 'result' && !event.is_error) result = event; }),
      });
      if (r.code !== 0 || !result?.result) throw new Error(`${this.id} could not review the image.`);
      return { rawText: result.result, session: result.session_id };
    },
    async signedIn(keepKeys, cwd, top, onMethod, connector, signal) {
      const r = await runCli('claude', ['auth', 'status'], { cwd, env: agentEnv(keepKeys, top, this.configDir ? { CLAUDE_CONFIG_DIR: this.configDir } : undefined, connector), signal, guarded: connector, timeoutMs: 20000 }).catch(() => null);
      if (!r) return null;
      try {
        const j = JSON.parse(r.stdout);
        if (onMethod && j.loggedIn && typeof j.authMethod === 'string') {
          if (/api.?key/i.test(j.authMethod)) onMethod('api_key');
          else if (/claude\.ai|oauth|subscription/i.test(j.authMethod)) onMethod('subscription');
        }
        if (typeof j.loggedIn === 'boolean') return j.loggedIn;
      } catch { /* not JSON */ }
      if (/not logged in|not signed in/i.test(r.stdout + r.stderr)) return false;
      return null;
    },
  },
  gemini: {
    id: 'gemini', name: 'Gemini', bin: 'agy', optional: true,
    install: 'https://antigravity.google/docs/cli/tutorial/', login: 'agy (sign in to Google AI)', color: 'blue',
    preparePrompt(prompt, web) {
      const webRule = web ? '' : ' Do not search the web.';
      return 'Answer as Gemini in a chat. No terminal commands are allowed.' + webRule +
        ' Answer using the information already provided if a tool is unavailable.\n\n' + prompt;
    },
    async signedIn(_keepKeys, cwd, _top, onMethod, connector, signal) {
      if (connector) {
        signal?.throwIfAborted();
        if (!hasValidGeminiToken()) return false;
        onMethod?.('subscription');
        return true;
      }
      const r = await runCli('agy', ['usage', '--json'], { cwd: cwd ?? os.homedir(), env: geminiEnv(), signal, timeoutMs: 20000 }).catch(() => null);
      if (!r) return null;
      if (geminiSignedOut.test(r.stdout + r.stderr)) return false;
      if (r.code !== 0) return null;
      try {
        const quota = JSON.parse(r.stdout);
        if (!quota || typeof quota !== 'object' || quota.error || quota.status === 'ERROR') return null;
        if (onMethod) onMethod('subscription');
        return true;
      } catch { return null; }
    },
    async play(options) {
      const { prompt, code, web, model, effort, resume, provenance, onStep, onText, connector, signal, recalling } = options;
      if (code) throw new Error(GEMINI_CODE_REFUSAL);
      if (connector) return playWithConnectorRecipe(this, options);
      const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--mode', 'plan',
        '--print-timeout', '29m', '--disable-slash-commands', '--settings', geminiChatSettings(web)];
      if (model) args.push('--model', model);
      if (effort) args.push('--effort', effort);
      if (geminiSession(resume)) args.push('--conversation', resume);
      const input = JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n';
      let session = null, result, live = '';
      const steps = new Map();
      const parse = lines(e => {
        const payload = e[e.event];
        if (!payload || !['init', 'step_update', 'result'].includes(e.event)) return;
        const id = payload.conversation_id || e.conversation_id;
        if (geminiSession(id)) {
          session = id;
          if (provenance) provenance.conversation_id = id;
        }
        if (provenance && typeof payload.model === 'string') provenance.model = payload.model;
        if (e.event === 'result') result = payload;
        if (e.event !== 'step_update') return;
        if (payload.step_type === 'agent_response' && typeof payload.text_delta === 'string') {
          live += payload.text_delta;
          onText?.(live);
        }
        if (payload.step_type === 'tool') {
          const name = short(payload.tool_info?.name || payload.tool_name || 'tool');
          if (!steps.has(payload.step_index)) onStep?.(`using ${name}`);
          steps.set(payload.step_index, { step_index: payload.step_index, name, state: payload.state,
            duration_seconds: payload.duration_seconds });
        }
      });
      // Keep project-local Antigravity customizations out of chat launches.
      const r = await runCli('agy', args, { cwd: scratchDir(), input, signal, env: playEnv(geminiEnv(), recalling), onData: parse });
      parse('\n');
      if (provenance) {
        provenance.usage = result?.usage;
        provenance.tool_steps = [...steps.values()];
        if (typeof result?.response === 'string') provenance.reply = result.response;
      }
      const denied = result?.denied_actions;
      if (Array.isArray(denied) && denied.length) {
        const actions = denied.map(geminiDeniedAction);
        if (provenance) provenance.denied_actions = actions;
        throw Object.assign(new Error(`Gemini action denied: ${actions.join(', ')}.`), { deniedSession: session || resume });
      }
      const rawText = typeof result?.response === 'string' ? result.response : '';
      if (r.code !== 0 || result?.status !== 'SUCCESS' || result.finished_reason || !rawText.trim()) {
        const details = result?.error || result?.finished_reason;
        const err = new Error(tidyError('Gemini (Antigravity)', {
          ...r, stdout: typeof details === 'string' ? details : '', stderr: r.stderr,
        }, this.login));
        if (resume && /conversation .{1,170} not found/i.test([details, r.stderr].join(' '))) err.lostSession = true;
        throw err;
      }
      return { text: rawText.trim(), rawText, session: session || resume || null };
    },
  },
  codex: {
    id: 'codex', name: 'ChatGPT', bin: 'codex', install: 'npm i -g @openai/codex', login: 'codex login',
    color: 'green',
    async imageSupported({ launch, version, cwd, signal, env }) {
      if (!version) return false;
      const key = JSON.stringify([launch.command, launch.prefix, version]);
      if (imageSupport.has(key)) return imageSupport.get(key);
      const probe = async args => runCli(this.bin, args, { launch, env, cwd, signal, timeoutMs: 5000 }).catch(() => null);
      const features = await probe(['features', 'list']);
      if (features?.code !== 0) return false;
      const names = new Set(features.stdout.split(/\r?\n/).map(line => line.trim().split(/\s+/)[0]));
      const help = await probe(['exec', '--help']);
      if (help?.code !== 0) return false;
      const supported = [...CODEX_IMAGE_FEATURES_OFF, 'image_generation'].every(name => names.has(name)) &&
        /--ignore-user-config\b/.test(help.stdout);
      imageSupport.set(key, supported);
      return supported;
    },
    async generateImage(options) {
      const home = this.configDir || Object.entries(process.env).find(([key]) =>
        (IS_WIN ? key.toUpperCase() : key) === 'CODEX_HOME')?.[1] || path.join(os.homedir(), '.codex');
      const auth = path.resolve(home, 'auth.json');
      const isolated = fs.mkdtempSync(path.join(path.dirname(options.cwd), 'codex-home-'));
      try {
        fs.chmodSync(isolated, 0o700);
        const env = agentEnv(false, null, { CODEX_HOME: isolated }, true);
        if (!await this.imageSupported({ ...options, env })) {
          options.signal?.throwIfAborted();
          throw new Error(`Update ${this.id}'s CLI to use image generation. Required image safety features are unavailable.`);
        }
        const original = readImageAuth(auth);
        if (!original) throw Object.assign(new Error(`${this.id} needs a file-backed Codex subscription sign-in to generate images.`), { code: 'IMAGE_SIGN_IN' });
        const copy = path.join(isolated, 'auth.json');
        fs.writeFileSync(copy, original, { mode: 0o600, flag: 'wx' });
        try {
          let method;
          const signed = await this.signedIn(false, options.cwd, undefined, value => { method = value; }, true,
            options.signal, { env, launch: options.launch, store: 'file' });
          options.signal?.throwIfAborted();
          if (signed !== true || method !== 'subscription') {
            throw Object.assign(new Error(`${this.id} is not signed in with a subscription. Run ${this.login}.`), { code: 'IMAGE_SIGN_IN' });
          }
          const result = await this.runTurn({ ...options, imageEnv: env }, true);
          return options.collect(result);
        } finally { saveImageAuth(auth, copy, original); }
      } finally { fs.rmSync(isolated, { recursive: true, force: true }); }
    },
    reviewImage(options) {
      return this.runTurn(options);
    },
    play(options) {
      return this.runTurn(options);
    },
    async runTurn(options, image = false) {
      const { prompt, cwd, root, code, web, model, effort, keepKeys, onStep, resume, provenance, matchStartedAt, launch, attachment, connector, signal, recalling, usage } = options;
      if (connector) return playWithConnectorRecipe(this, options);
      const out = path.join(scratchDir(), `reply-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
      const args = codexAuthArgs(image ? 'file' : this.codexAuthStore);
      // Code matches: never ask for approval, web off unless --web, and none of your Codex config.
      // --ignore-user-config also drops saved project trust, so the repo's own .codex/config.toml
      // is never loaded (a -c projects.<root>.trust_level override did not stop that in Codex 0.171).
      // The image tool uses code_mode_host. Keep the host enabled and disable its other tools.
      if (image) {
        args.push('exec', '--json', '--skip-git-repo-check', '--ignore-user-config',
          '--disable', 'hooks', '-s', 'read-only', '-c', 'approval_policy=never', '-c', 'web_search=disabled',
          ...CODEX_IMAGE_FEATURES_OFF.flatMap(f => ['-c', `features.${f}=false`]),
          '--enable', 'image_generation');
      } else {
        if (code) args.push('-c', 'approval_policy=never', '-c', `web_search="${web ? 'live' : 'disabled'}"`);
        else args.push(...(web ? ['--search'] : ['-c', 'web_search=disabled', '-c', 'features.code_mode_host=false']),
          ...CODEX_CHAT_FEATURES_OFF.flatMap(f => ['-c', `features.${f}=false`]));
        const sandbox = code ? 'workspace-write' : 'read-only';
        args.push('exec', ...(resume ? ['resume'] : []), '--json', '--skip-git-repo-check',
          ...(code ? ['--ignore-user-config'] : []), '-o', out, ...(resume ? ['-c', `sandbox_mode=${sandbox}`] : ['--sandbox', sandbox]));
        if (code) args.push('-c', 'sandbox_workspace_write.network_access=false', '-c', 'sandbox_workspace_write.writable_roots=[]');
        else {
          const persona = chatPersona('codex', web);
          args.push('-c', `model_instructions_file='${personaFile(web, persona)}'`);
          if (provenance) provenance.system_prompt = persona;
        }
        // A flag ends the attachment argument before the stdin marker.
        if (attachment) args.push('--image', attachment, '--ignore-user-config', '--ignore-rules', '--disable', 'hooks');
      }
      if (model) args.push('-m', model);
      if (effort) args.push('-c', `model_reasoning_effort=${effort}`);
      if (resume) args.push(resume);
      args.push('-');
      const started = Date.now();
      let session = resume || null;
      // Codex retries quietly when it can't reach OpenAI. Show that, and give up with a clear message
      // instead of looking frozen.
      const STALL = +process.env.SPAR_STALL_MS || 120000;
      let child = null, troubleSince = 0, stalled = false, limitError = null;
      let rejected = false, failed = false, completed = false, imageText = '';
      const env = image ? options.imageEnv : playEnv(agentEnv(keepKeys, code ? root : null,
        this.configDir ? { CODEX_HOME: this.configDir } : undefined, Boolean(attachment)), recalling);
      const parse = lines(e => {
        if (image) {
          // The gate never trusts an event it can't read: null, a bare value or a non-string type.
          if (e === null || typeof e !== 'object' || typeof e.type !== 'string') { rejected = true; return; }
          if (e.type === 'thread.started') {
            if (session || typeof e.thread_id !== 'string' ||
                !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(e.thread_id)) rejected = true;
            else options.imageThread(path.join(env.CODEX_HOME, 'generated_images', e.thread_id));
          }
          if (e.type === 'turn.failed') failed = true;
          if (e.type === 'turn.completed') completed = true;
          const itemEvent = e.type.startsWith('item.');
          if (!itemEvent && !['thread.started', 'turn.started', 'turn.completed', 'turn.failed', 'error', 'token_count'].includes(e.type)) {
            rejected = true;
          }
          if (itemEvent || Object.hasOwn(e, 'item')) {
            const item = e.item;
            if (!['agent_message', 'reasoning', 'image_generation', 'image_generation_call'].includes(item?.type)) rejected = true;
            if (e.type === 'item.completed' && item?.type === 'agent_message' && typeof item.text === 'string') {
              imageText = item.text;
            }
          }
        }
        if (e.type === 'thread.started' && e.thread_id) session = e.thread_id;
        if (provenance) {
          if (e.type === 'thread.started' && e.thread_id) provenance.thread_id = e.thread_id;
          if (e.type === 'thread.started' || e.type === 'turn.started' || e.type === 'turn.completed') {
            if (typeof e.model === 'string') provenance.model = e.model;
            if (e.type === 'turn.completed') provenance.usage = e.usage;
          }
          const count = e.type === 'event_msg' && e.payload?.type === 'token_count' ? e.payload : e;
          if (count.type === 'token_count') {
            (provenance.token_count ||= []).push({ info: count.info, rate_limits: count.rate_limits, usage: count.usage });
          }
          if (!image && e.type === 'item.completed' && e.item?.type === 'agent_message' && typeof e.item.text === 'string') {
            (provenance.assistant_messages ||= []).push(e.item.text);
            provenance.reply = e.item.text;
          }
        }
        if (image && (e.type === 'error' || e.type === 'turn.failed')) {
          limitError ||= imageLimit(this.id, e.error ?? e);
        }
        if (e.type === 'error' && e.message) {
          if (onStep) onStep(/waiting for network|connection failed|error sending request/i.test(e.message) ? 'waiting for the network' : 'reconnecting to OpenAI');
          if (!troubleSince) troubleSince = Date.now();
          else if (Date.now() - troubleSince > STALL && !stalled) { stalled = true; killTree(child); }
          return;
        }
        troubleSince = 0;
        const st = codexStep(e); if (st && onStep) onStep(st);
      }, image ? () => { rejected = true; } : undefined);
      try {
        const r = await runCli('codex', args, { launch, playerId: this.id, usage, resume, input: prompt, cwd, signal,
          env, onChild: c => { child = c; }, onData: parse });
        if (image && (rejected || parse.hasTail())) throw new Error('The image turn reported unexpected activity. The image was discarded.');
        if (stalled) throw new Error(`ChatGPT (Codex) couldn't reach OpenAI and kept reconnecting for ${Math.round(STALL / 1000)} seconds. Check your internet connection (or VPN / proxy), then try again.`);
        let text = imageText;
        if (!image) try { text = fs.readFileSync(out, 'utf8'); } catch { /* none */ }
        if (image && (r.code !== 0 || failed)) {
          const limited = limitError ?? imageLimit(this.id, { message: r.stderr });
          if (limited) throw limited;
          if (/unknown (?:flag|option|feature)|unexpected argument|unrecognized (?:option|feature)/i.test(r.stderr)) {
            throw new Error(`Update ${this.id}'s CLI to use image generation.`);
          }
        }
        if (r.code !== 0 || (image ? failed || !session || !completed : !text.trim())) {
          if (!image && provenance && text) provenance.reply = text;
          const err = new Error(tidyError(image || this.profile ? this.id : 'ChatGPT (Codex)', r, this.login));
          if (resume) err.lostSession = true;
          throw err;
        }
        return { text: text.trim(), session, rawText: text, ...(image && { limitError }) };
      } finally {
        if (!image) fs.rmSync(out, { force: true });
        if (provenance && session && (!image || !rejected)) {
          await codexTelemetry((image && env.CODEX_HOME) || this.configDir || process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
            session, matchStartedAt ?? started, started, Date.now(), provenance);
        }
      }
    },
    async signedIn(keepKeys, cwd, top, onMethod, connector, signal, { env, launch, store = this.codexAuthStore } = {}) {
      const r = await runCli('codex', [...codexAuthArgs(store), 'login', 'status'], {
        cwd, env: env ?? agentEnv(keepKeys, top, this.configDir ? { CODEX_HOME: this.configDir } : undefined, connector),
        launch, signal, guarded: connector, timeoutMs: 20000
      }).catch(() => null);
      if (!r) return null;
      const said = r.stdout + r.stderr;
      if (/not logged in|not signed in/i.test(said)) return false;
      if (r.code === 0 && /logged in/i.test(said)) {
        if (onMethod && /using (an? )?api key/i.test(said)) onMethod('api_key');
        else if (onMethod && /using chatgpt/i.test(said)) onMethod('subscription');
        return true;
      }
      return null;
    },
  },
};

function imageLimit(id, detail) {
  const message = detail.message ?? '';
  const usage = /usage[ _-]limit|insufficient[_ ]quota|quota (?:exceeded|exhausted)/i.test(message + ' ' + (detail.code ?? ''));
  const rate = /rate[ _-]limit/i.test(message + ' ' + (detail.code ?? ''));
  if (!usage && !rate) return null;
  const resetAt = detail.resets_at ?? detail.reset_at ?? message.match(/\d{4}-\d{2}-\d{2}T[\d:.+-]+Z?/)?.[0] ?? null;
  return Object.assign(new Error(`${id} hit a ${usage ? 'usage' : 'rate'} limit. ${resetAt ? `Resets at ${resetAt}.` : 'Try again later.'}`),
    { code: usage ? 'USAGE_LIMIT' : 'RATE_LIMIT', playerId: id, resetAt });
}

function tidyError(who, r, login) {
  const msg = (r.stderr || r.stdout || '').trim().split('\n').filter(Boolean).slice(-6).join('\n');
  if (/usage limit|rate limit|quota/i.test(msg)) return `${who} hit your plan's usage limit. Try again later, or swap in the other side.\n${msg}`;
  if (/log ?in|auth|unauthori[sz]ed|sign in|session expired/i.test(msg)) {
    return `${who}'s sign-in on this computer has expired or is missing. Run: ${login}, then try again.\n${msg}`;
  }
  return `${who} stopped with an error (exit ${r.code}).\n${msg}`;
}

module.exports = { AGENTS, PERSONA, chatPersona, TEST_COMMANDS, claudeCodeSettings, GEMINI_CODE_REFUSAL, connectorRefusal, claudeConnectorArgs };
