'use strict';
// The built-in players. Each one is the provider's own official CLI, signed in with your own plan.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { randomBytes } = require('node:crypto');
const { codexTelemetry } = require('./codex-telemetry');
const { IS_WIN, runCli, agentEnv, geminiEnv, killTree, withoutHubDir } = require('./run');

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

// Connector runs: an app outside this computer chose the prompt, so the player gets no way to read
// local files, call MCP servers or fetch a URL. Every flag here is in `claude --help`: no settings
// sources, no MCP servers, no skills or commands, and no built-in tools ("" for none). With web on,
// the one tool is WebSearch, which sends a query to Anthropic and never opens an address the caller
// names. WebFetch is never offered: it would let the caller read loopback and LAN services.
const CLAUDE_CONNECTOR_DENIED = ['Bash', 'Read', 'Glob', 'Grep', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'mcp__*'];
function claudeConnectorArgs(web) {
  return ['--setting-sources', '', '--strict-mcp-config', '--disable-slash-commands', '--tools', web ? 'WebSearch' : '',
    '--disallowedTools', CLAUDE_CONNECTOR_DENIED.join(','), ...(web ? ['--allowedTools', 'WebSearch'] : [])];
}
// The flags are checked again against what Claude Code itself reports in the turn, and the check fails
// closed. Before anything but a system event, Claude Code must report its tools and MCP servers at
// start-up, each as a list. Every tool the model then calls must be on the allowed list, and every
// tool result must answer one of those calls. The returned function reads one event and names what
// broke the rule, or returns null. Its reported() says whether a valid start-up report has arrived.
function claudeConnectorCheck(web) {
  const allowed = name => web && (name === 'WebSearch' || name === 'web_search');
  const calls = new Set();
  let reported = false;
  const check = e => {
    if (e.type === 'system' && e.subtype === 'init') {
      if (!Array.isArray(e.tools) || !Array.isArray(e.mcp_servers)) return 'a start-up report without its lists of tools and MCP servers';
      for (const name of e.tools) if (!allowed(name)) return `the ${short(name, 40)} tool`;
      if (e.mcp_servers.length) return 'an MCP server';
      reported = true;
      return null;
    }
    if (e.type === 'system') return null;
    if (!reported) return 'output before its start-up report of tools and MCP servers';
    // Assistant and user messages carry whole blocks. A partial message announces each block as it starts.
    const blocks = Array.isArray(e.message?.content) ? e.message.content
      : e.type === 'stream_event' && e.event?.type === 'content_block_start' ? [e.event.content_block] : [];
    for (const b of blocks) {
      if (!b) continue;
      if (/tool_use$/.test(b.type)) {
        if (!allowed(b.name)) return `the ${short(b.name, 40)} tool`;
        if (typeof b.id === 'string') calls.add(b.id);
      } else if (/tool_result$/.test(b.type) && !(typeof b.tool_use_id === 'string' && calls.has(b.tool_use_id))) {
        return 'a tool result with no allowed tool call behind it';
      }
    }
    return null;
  };
  check.reported = () => reported;
  return check;
}
// Reasons spar refuses to start a player from a connector.
const CONNECTOR_REFUSALS = {
  claude: 'Claude is unavailable for connector runs on Windows. spar cannot yet stop every process a player starts there.',
  codex: 'ChatGPT (Codex) is unavailable for connector runs. spar could not verify that Codex blocks local file reads, MCP servers and URL fetching when an app starts the turn.',
  gemini: 'Gemini is unavailable for connector runs. spar could not verify that Antigravity blocks local file reads, MCP servers and URL fetching when an app starts the turn.',
};
const connectorRefusal = id => {
  const provider = String(id).split('@')[0];
  if (provider === 'claude' && process.platform !== 'win32') return null;
  return Object.hasOwn(CONNECTOR_REFUSALS, provider) ? CONNECTOR_REFUSALS[provider] : null;
};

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
  return chunk => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      let read = false;
      if (l.startsWith('{')) { try { onJson(JSON.parse(l)); read = true; } catch { /* partial */ } }
      if (!read && l && onUnread) onUnread();
    }
  };
}

// Outside code matches, each side gets the brief of its own chat app, so it answers, formats, searches
// and asks questions the way it does there (Claude Code and Codex are coding agents by default).
const PERSONA = {
  claude: 'You are Claude, an AI assistant made by Anthropic, chatting with the user the way you would in the Claude app. Answer naturally, use Markdown where it helps, search the web when current facts matter and cite what you used. If the request is ambiguous and the answer depends on details only the user knows, ask them first. The user is also asking ChatGPT and will share its replies: judge them on their merits.',
  codex: 'You are ChatGPT, a helpful assistant made by OpenAI, chatting with the user the way you would in the ChatGPT app. Answer naturally, use Markdown where it helps, search the web when current facts matter and cite what you used. If the request is ambiguous and the answer depends on details only the user knows, ask them first. The user is also asking Claude and will share its replies: judge them on their merits.',
};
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
  // The Windows launcher passes arguments through cmd.exe and rejects embedded double quotes.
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

function personaFile() {
  const f = path.join(scratchDir(), 'persona-chatgpt.md');
  if (!fs.existsSync(f)) fs.writeFileSync(f, PERSONA.codex, { flag: 'wx', mode: 0o600 });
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

const AGENTS = {
  claude: {
    id: 'claude', name: 'Claude', bin: 'claude', install: 'npm i -g @anthropic-ai/claude-code', login: 'claude  (then /login)',
    color: 'orange',
    async play({ prompt, cwd, root, code, web, model, effort, keepKeys, onStep, onText, resume, provenance, connector, signal, recall, recalling }) {
      const refusal = connector && connectorRefusal('claude');
      if (refusal) throw new Error(refusal);
      const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--permission-prompts', 'none'];
      if (resume) args.push('--resume', resume);
      else if (!code) {
        args.push('--system-prompt', PERSONA.claude);
        if (provenance) provenance.system_prompt = PERSONA.claude;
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
        args.push('--settings', claudeChatSettings());
        const webTools = web ? ['WebSearch', 'WebFetch'] : [];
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
        } else args.push('--allowedTools', ['Read', 'Glob', 'Grep', ...webTools].join(','));
      }
      let result = '', live = '', session = null, child = null, breach = null;
      const seen = new Set();
      const check = connector ? claudeConnectorCheck(web) : null;
      // The first breach stops the player's whole process group. Nothing after it is read.
      const stop = what => { if (!breach) { breach = what; killTree(child); } };
      const lockdown = () => Object.assign(new Error(`Claude Code reported ${breach}, which spar does not allow in connector runs. The turn was stopped and its reply discarded.`), { lockdown: true });
      const parse = lines(e => {
        if (breach) return;
        const broke = check && check(e);
        if (broke) { stop(broke); return; }
        if (e.session_id) session = e.session_id;
        if (provenance) {
          if (e.session_id) provenance.session_id = e.session_id;
          const reported = e.type === 'assistant' ? e.message?.model : e.type === 'system' && e.subtype === 'init' ? e.model : null;
          if (typeof reported === 'string') provenance.model = reported;
          if (e.type === 'assistant' && Array.isArray(e.message?.content)) {
            const blocks = e.message.content.filter(block => block.type === 'text' && typeof block.text === 'string');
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
        if (e.type === 'assistant' && e.message && Array.isArray(e.message.content)) for (const b of e.message.content) if (b.type === 'tool_use' && !seen.has(b.id)) { seen.add(b.id); if (onStep) onStep(claudeStep(b)); live = ''; }
        if (e.type === 'result' && typeof e.result === 'string') result = e.result;
      }, check ? () => stop('output spar could not read') : undefined);
      let r;
      try {
        r = await runCli('claude', args, { input: prompt, cwd: connector ? scratchDir() : cwd, signal, guarded: connector, env: playEnv(agentEnv(keepKeys, code ? root : null, this.configDir ? { CLAUDE_CONFIG_DIR: this.configDir } : undefined, connector), recalling), onChild: c => { child = c; }, onData: parse });
      } catch (error) {
        // A breach is reported as a breach even if the stopped player then timed out or failed.
        if (breach) throw lockdown();
        throw error;
      }
      // The last line can arrive without a line ending, so it is read like every other line. A turn
      // that ended on its own without a valid start-up report could not be checked, which is a breach.
      // A turn spar itself stopped (a cancel, a pause, the time limit) may be cut off mid-line and before
      // that report, so only what it did report counts, unless it had already ended cleanly on its own.
      child = null;   // the process and its group have ended, so a breach found now has nothing left to stop
      if (check && (!signal?.aborted || r.code === 0)) {
        parse('\n');
        if (!check.reported()) stop('no start-up list of its tools and MCP servers');
      }
      // Nothing from a turn that broke the rule is kept: no reply, no partial text.
      if (breach) throw lockdown();
      // A stop that lands just as the player exits cleanly still ends the turn: no reply is returned.
      if (check && signal?.aborted) throw new Error('The turn was stopped before it finished.');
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
      const r = await runCli('agy', ['usage', '--json'], { cwd: cwd ?? os.homedir(), env: geminiEnv(connector), signal, guarded: connector, timeoutMs: 20000 }).catch(() => null);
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
    async play({ prompt, code, web, model, effort, resume, provenance, onStep, onText, connector, signal, recalling }) {
      if (code) throw new Error(GEMINI_CODE_REFUSAL);
      if (connector) throw new Error(CONNECTOR_REFUSALS.gemini);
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
    async play({ prompt, cwd, root, code, web, model, effort, keepKeys, onStep, resume, provenance, matchStartedAt, connector, signal, recalling }) {
      // A read-only Codex sandbox can still read the whole disk, and the feature switches that would
      // remove its tools are config keys spar cannot check against `codex --help`.
      if (connector) throw new Error(CONNECTOR_REFUSALS.codex);
      const out = path.join(scratchDir(), `reply-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
      const args = codexAuthArgs(this.codexAuthStore);
      // Code matches: never ask for approval, web off unless --web, and none of your Codex config.
      // --ignore-user-config also drops saved project trust, so the repo's own .codex/config.toml
      // is never loaded (a -c projects.<root>.trust_level override did not stop that in Codex 0.171).
      if (code) args.push('-c', 'approval_policy=never', '-c', `web_search="${web ? 'live' : 'disabled'}"`);
      // Chat matches: apps, plugins, browsers and computer use stay off either way (through apps Codex reached the
      // ChatGPT apps web tool with web_search disabled, and they reach the owner's connectors). Code mode follows the
      // web setting, because this Codex reaches its own web search through code mode (tools.web__run).
      else args.push(...(web ? ['--search'] : ['-c', 'web_search=disabled', '-c', 'features.code_mode_host=false']),
        ...CODEX_CHAT_FEATURES_OFF.flatMap(f => ['-c', `features.${f}=false`]));
      const sandbox = code ? 'workspace-write' : 'read-only';
      if (resume) args.push('exec', 'resume', '--json', '--skip-git-repo-check', ...(code ? ['--ignore-user-config'] : []), '-o', out, '-c', `sandbox_mode=${sandbox}`);
      else args.push('exec', '--json', '--skip-git-repo-check', ...(code ? ['--ignore-user-config'] : []), '-o', out, '--sandbox', sandbox);
      if (code) args.push('-c', 'sandbox_workspace_write.network_access=false', '-c', 'sandbox_workspace_write.writable_roots=[]');
      else {
        args.push('-c', `model_instructions_file='${personaFile()}'`);
        if (provenance) provenance.system_prompt = PERSONA.codex;
        // No recall server here. In a chat match Codex keeps a shell that can read any file and loads your
        // own Codex settings, so spar cannot hold it to one project. It gets the brief in its prompt only.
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
      let child = null, troubleSince = 0, stalled = false;
      try {
        const r = await runCli('codex', args, { input: prompt, cwd, signal, env: playEnv(agentEnv(keepKeys, code ? root : null, this.configDir ? { CODEX_HOME: this.configDir } : undefined), recalling), onChild: c => { child = c; }, onData: lines(e => {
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
            if (e.type === 'item.completed' && e.item?.type === 'agent_message' && typeof e.item.text === 'string') {
              (provenance.assistant_messages ||= []).push(e.item.text);
              provenance.reply = e.item.text;
            }
          }
          if (e.type === 'error' && e.message) {
            if (onStep) onStep(/waiting for network|connection failed|error sending request/i.test(e.message) ? 'waiting for the network' : 'reconnecting to OpenAI');
            if (!troubleSince) troubleSince = Date.now();
            else if (Date.now() - troubleSince > STALL && !stalled) { stalled = true; killTree(child); }
            return;
          }
          troubleSince = 0;
          const st = codexStep(e); if (st && onStep) onStep(st);
        }) });
        if (stalled) throw new Error(`ChatGPT (Codex) couldn't reach OpenAI and kept reconnecting for ${Math.round(STALL / 1000)} seconds. Check your internet connection (or VPN / proxy), then try again.`);
        let text = '';
        try { text = fs.readFileSync(out, 'utf8'); } catch { /* none */ }
        if (r.code !== 0 || !text.trim()) {
          if (provenance && text) provenance.reply = text;
          const err = new Error(tidyError(this.profile ? this.id : 'ChatGPT (Codex)', r, this.login));
          if (resume) err.lostSession = true;
          throw err;
        }
        return { text: text.trim(), session, rawText: text };
      } finally {
        fs.rmSync(out, { force: true });
        if (provenance && session) {
          await codexTelemetry(this.configDir || process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
            session, matchStartedAt ?? started, started, Date.now(), provenance);
        }
      }
    },
    async signedIn(keepKeys, cwd, top, onMethod, connector, signal) {
      const r = await runCli('codex', [...codexAuthArgs(this.codexAuthStore), 'login', 'status'], { cwd, env: agentEnv(keepKeys, top, this.configDir ? { CODEX_HOME: this.configDir } : undefined, connector), signal, guarded: connector, timeoutMs: 20000 }).catch(() => null);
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

function tidyError(who, r, login) {
  const msg = (r.stderr || r.stdout || '').trim().split('\n').filter(Boolean).slice(-6).join('\n');
  if (/usage limit|rate limit|quota/i.test(msg)) return `${who} hit your plan's usage limit. Try again later, or swap in the other side.\n${msg}`;
  if (/log ?in|auth|unauthori[sz]ed|sign in|session expired/i.test(msg)) {
    return `${who}'s sign-in on this computer has expired or is missing. Run: ${login}, then try again.\n${msg}`;
  }
  return `${who} stopped with an error (exit ${r.code}).\n${msg}`;
}

module.exports = { AGENTS, PERSONA, TEST_COMMANDS, claudeCodeSettings, GEMINI_CODE_REFUSAL, CONNECTOR_REFUSALS, connectorRefusal, claudeConnectorArgs };
