'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { agentEnv, cliVersion, killTree, runCli } = require('./run');
const { observation } = require('./usage');
const { resetText } = require('./reset-time');
const renewing = require('./claude-renewing');

const { shareCodexAuth, returnCodexAuth } = require('./codex-auth');
const { geminiDataDir, geminiPrivateDirectory, geminiScratch, geminiConnectorHome, keepGeminiToken, geminiCopyChanged, logGeminiTokenIssue } = require('./connector-gemini');

const geminiProbeNotice = (version, use = 'phone runs') => `Gemini${version ? ` (agy ${version})` : ''} has no lockdown pass for this version, so ${use} refuse it. Run spar runs probe gemini on this ${process.platform === 'darwin' ? 'Mac' : process.platform === 'win32' ? 'PC' : 'computer'}.`;
const geminiWebWarning = 'Gemini may still search the web even when web is off.';
const geminiWebRequired = 'Gemini cannot turn web search off. Plan with web: true.';
const geminiConnectorNotice = 'Gemini runs with web search on; agy cannot disable it. Search queries are written by the model and sent to Google, and may include text from your prompt. File, command, URL-fetch and MCP tools remain blocked.';
const codexDisabled = [
  'shell_tool', 'unified_exec', 'unified_exec_tty', 'apps', 'browser_use', 'browser_use_external',
  'browser_use_full_cdp_access', 'computer_use', 'image_generation', 'in_app_browser',
  'in_app_local_automation', 'plugins', 'remote_plugin', 'skill_search', 'skill_mcp_dependency_install',
  'hooks', 'view_image', 'code_mode', 'code_mode_only', 'code_mode_host', 'tool_suggest', 'sleep_tool', 'goals',
  'mcp_connection_sharing', 'workspace_dependencies', 'shell_snapshot'
];
const geminiDenied = ['read_file', 'write_file', 'mcp', 'execute_url', 'download_url', 'read_url', 'command'];

const recipes = {
  claude: {
    // Not bumped for fast mode. The reasoning effort is added by AGENTS.claude.play (lib/agents.js) as
    // --effort, the same flag CLI matches use, outside lockdownArgs. The lockdown args, the stream args
    // and the checker this recipe covers are unchanged, and test/runs.js checks that a fast launch
    // differs from a relay launch only by --effort and its value.
    id: 'claude-stream-json-1',
    bin: 'claude',
    streamArgs: ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--permission-prompts', 'none'],
    tools: { offline: [], online: ['WebSearch'] },
    denied: ['Bash', 'Read', 'Glob', 'Grep', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'mcp__*'],
    allowVersionDrift: true,
    lockdownArgs: claudeConnectorArgs,
    checker: claudeConnectorCheck,
    reply: event => event.type === 'result' && event.subtype === 'success' && event.is_error !== true ? event.result ?? '' : undefined,
    probe: 'claude'
  },
  codex: {
    // Require a fresh probe with the host disabled even during web search.
    id: 'codex-exec-readonly-7',
    bin: 'codex',
    streamArgs: ['exec', '--json', '--skip-git-repo-check', '--ephemeral', '--strict-config'],
    lockdownArgs: web => ['--ignore-user-config', '--ignore-rules', '-s', 'read-only',
      ...codexDisabled.flatMap(feature => ['--disable', feature]),
      '-c', 'skills.include_instructions=false', '-c', 'project_doc_max_bytes=0', '-c', 'mcp_servers={}',
      '-c', `web_search="${web ? 'live' : 'disabled'}"`],
    effortArgs: effort => effort ? ['-c', `model_reasoning_effort=${effort}`] : [],
    checker: codexConnectorCheck,
    webUnsupported: 'Codex 0.179 cannot search the web with its code-mode host off; another player will search, or turn web off.',
    cannotSearch: "This ChatGPT model cannot search the web with spar's safety settings. Run it again with --no-web.",
    playedOffline: "ChatGPT cannot search the web with spar's safety settings, so it played without web search.",
    noSearch: 'Codex reported no web_search items with web on. Run spar runs probe codex.',
    reply: event => event.type === 'item.completed' && event.item?.type === 'agent_message' ? event.item.text : undefined,
    partial: (event, current) => (event.type === 'item.updated' || event.type === 'item.completed') &&
      event.item?.type === 'agent_message' && typeof event.item.text === 'string' ? event.item.text : current,
    probe: 'codex',
    play: (agent, options) => playConnector('codex', agent, options)
  },
  gemini: {
    // Revision 24 uses the same stdin event format as terminal Gemini matches.
    id: 'gemini-reentry-24',
    bin: 'agy',
    streamArgs: ['--input-format', 'stream-json', '--output-format', 'stream-json'],
    lockdownArgs: () => ['--sandbox', '--disable-slash-commands', '--settings', JSON.stringify({
      allowNonWorkspaceAccess: false,
      toolPermission: 'strict',
      permissions: {
        allow: [],
        deny: [...geminiDenied, 'search_web', 'web_search'].map(name => name + '(*)')
      }
    })],
    effortArgs: effort => effort ? ['--effort', effort] : [],
    checker: geminiConnectorCheck,
    reply: event => event.event === 'result' ? event.result?.response : undefined,
    partial: (event, current) => event.event === 'step_update' && event.step_update?.step_type === 'agent_response' &&
      typeof event.step_update.text_delta === 'string' ? current + event.step_update.text_delta : current,
    probe: 'gemini',
    play: (agent, options) => playConnector('gemini', agent, options)
  },
  grok: {
    // A hash of the installed Cursor files, the sandbox, Cursor's rules, the arguments and the event check.
    get id() {
      try { return require('./grok').recipeId(); }
      catch { return null; }
    },
    bin: 'cursor-agent',
    probe: 'grok',
    play: (agent, options) => agent.turn(options)
  },
  'gemini-code': {
    // A hash of the profile template, settings, launch arguments and macOS major version, so any edit
    // to the sandbox makes earlier probe passes stop counting.
    get id() { return require('./agents').geminiCodeRecipeId(); },
    bin: 'agy',
    probe: 'gemini-code'
  }
};
const labels = { claude: 'Claude', codex: 'ChatGPT (Codex)', gemini: 'Gemini', grok: 'Grok' };
const probeFile = () => path.resolve(os.homedir(), '.spar', 'lockdown-probes.json');

function claudeConnectorArgs(web) {
  const recipe = recipes.claude;
  const tools = (web ? recipe.tools.online : recipe.tools.offline).join(',');
  return ['--setting-sources', '', '--strict-mcp-config', '--permission-mode', 'dontAsk', '--disable-slash-commands', '--tools', tools,
    '--disallowedTools', recipe.denied.join(','), ...(tools ? ['--allowedTools', tools] : [])];
}

function fileRule(canRead = false) {
  const included = 'The attached files are already included in full in this message';
  return included + (canRead ? '.' : ' and you cannot open their paths.');
}

function toolRule(web, tool = 'web_search', hasFiles = false) {
  const rule = web ? `Your only tool is ${tool} and you cannot run commands.`
    : 'You have no tools, cannot run commands and must answer from the given text.';
  return hasFiles ? rule + ' ' + fileRule() : rule;
}

const claudeConnectorPrompt = (prompt, web, hasFiles) => prompt + '\n\n' + toolRule(web, 'WebSearch', hasFiles) +
  (web ? '' : ' Answer in plain text. Do not write tool-call markup.');

function recipePrompt(provider, prompt, web, hasFiles) {
  return prompt + '\n\n' + toolRule(web, provider === 'gemini' ? 'search_web' : 'web_search', hasFiles);
}

// Only a short identifier from the event metadata may reach the history or UI.
function shortKind(kind) {
  return typeof kind === 'string' && /^[a-z][a-z0-9_.-]*$/i.test(kind) ? kind.split('.')[0].slice(0, 32) : 'unknown item';
}

function breachKind(event) {
  const item = event?.item ?? event;
  const step = event?.step_update ?? event?.step;
  const kind = step?.tool_info?.name ?? step?.tool_name ?? (item?.tool === 'exec' ? 'exec' : item?.type);
  return shortKind(kind);
}

// Only subscription CLI turns have a tool checker. Never repeat a paid request.
function checkRetryLimit(agent, usage, error) {
  // Grok lost its safety pass with the breach, so a second try could only be refused.
  if (agent.api || agent.id === 'grok' || error.processCleanup || error.overage || usage?.stopped) throw error;
  const limit = usage?.limit?.(agent.id);
  if (limit) throw Object.assign(new Error(limit.message), { overage: true, code: limit.code });
}

function recordBreach(attempt, error) {
  if (attempt) Object.assign(attempt, { error_code: 'tool_lockdown', error: error.message });
  return `Discarded the reply (${error.kind || 'restricted tool'}). Retrying once.`;
}

function claudeBlocks(event) {
  return Array.isArray(event.message?.content) ? event.message.content
    : event.type === 'stream_event' && event.event?.type === 'content_block_start' ? [event.event.content_block] : [];
}

// Observe only provider tool events. Builds that omit them leave the player in thinking progress.
function watchWebSearch(provider, onSearch) {
  if (!onSearch) return undefined;
  const seen = new Set();
  const active = new Set();
  function start(id) {
    if (seen.has(id)) return;
    seen.add(id);
    active.add(id);
    onSearch(true, true);
  }
  function end(id) {
    if (active.delete(id)) onSearch(active.size > 0, false);
  }
  return event => {
    if (provider === 'claude') {
      for (const block of claudeBlocks(event)) {
        if (/tool_use$/.test(block?.type) && ['WebSearch', 'web_search'].includes(block.name)) start(block.id);
        if (/tool_result$/.test(block?.type)) end(block.tool_use_id);
      }
    } else if (provider === 'codex' && event.item?.type === 'web_search') {
      if (event.type === 'item.started') start(event.item.id);
      if (event.type === 'item.completed') end(event.item.id);
    } else if (provider === 'gemini' && event.event === 'step_update') {
      const step = event.step_update;
      const name = step?.tool_info?.name ?? step?.tool_name;
      if (step?.step_type !== 'tool' || !['search_web', 'web_search'].includes(name)) return;
      if (step.tool_info?.error == null && step.error == null && typeof step.duration_seconds !== 'number') start(step.step_index);
      else end(step.step_index);
    }
  };
}

function claudeToolUse(event) {
  return Number(/tool_use$/.test(event.type)) +
    claudeBlocks(event).filter(block => typeof block?.type === 'string' && /tool_use$/.test(block.type)).length;
}

function claudeTextGuard() {
  let completed = { count: 0, tail: '' };
  let partial = completed;
  const markup = /<(?:(?:invoke|function|tool_call|tool_use) name|function) ?=/gi;
  const scan = ({ count, tail }, text) => {
    // Collapse whitespace so even a tag split by a long whitespace run fits in the overlap.
    let next = text.replace(/\s+/g, ' ');
    if (tail.endsWith(' ') && next.startsWith(' ')) next = next.slice(1);
    const window = tail + next;
    for (const match of window.matchAll(markup)) {
      if (match.index + match[0].length > tail.length) count++;
    }
    return { count, tail: window.slice(-32) };
  };
  return event => {
    if (event.type === 'result' && typeof event.result === 'string') {
      return scan({ count: 0, tail: '' }, event.result).count >= 3;
    }
    if (event.type === 'assistant') {
      const text = claudeBlocks(event).filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('');
      // The completed message repeats the streamed deltas.
      completed = text ? scan(completed, text) : partial;
      partial = completed;
    } else {
      const stream = event.type === 'stream_event' && event.event;
      if (stream?.type === 'message_start') completed = partial;
      const text = stream?.delta?.type === 'text_delta' ? stream.delta.text
        : stream?.content_block?.type === 'text' ? stream.content_block.text : undefined;
      if (typeof text === 'string') partial = scan(partial, text);
    }
    return partial.count >= 3;
  };
}

// Detect policy violations even before a valid report. Only checked events can reach the reply parser.
function claudeConnectorCheck(web, ignored, onToolError, { noTools = false } = {}) {
  const allowed = name => web && (recipes.claude.tools.online.includes(name) || name === 'web_search');
  const calls = new Set();
  const failed = new Set();
  let reported = false;
  const check = e => {
    if (e.type === 'system' && e.subtype === 'init') {
      if (Array.isArray(e.tools) && e.tools.some(name => !allowed(name))) return { breach: 'an unlisted tool', kind: shortKind(e.tools.find(name => !allowed(name))) };
      if (Array.isArray(e.mcp_servers) && e.mcp_servers.length) return { breach: 'an MCP server', kind: 'MCP server' };
      if (!Array.isArray(e.tools) || !Array.isArray(e.mcp_servers)) {
        // With no tools a report that cannot be read ends the turn. A later one does not repair it.
        if (noTools) return { breach: 'a malformed start report', kind: 'no tool list' };
        ignored('unreadable_line');
        return { skip: true };
      }
      reported = true;
      return {};
    }
    let skip = false;
    if (!reported) {
      ignored('before_startup');
      skip = true;
    }
    for (const b of claudeBlocks(e)) {
      if (!b || typeof b.type !== 'string') continue;
      if (/tool_use$/.test(b.type)) {
        if (!allowed(b.name)) return { breach: 'an unlisted tool', kind: shortKind(b.name) };
        if (reported && typeof b.id === 'string') calls.add(b.id);
      } else if (/tool_result$/.test(b.type)) {
        const id = b.tool_use_id;
        if (!calls.has(id)) {
          ignored('unknown_tool_result');
          skip = true;
        } else if (!failed.has(id) && (b.is_error === true || b.content?.type === 'web_search_tool_result_error')) {
          failed.add(id);
          onToolError?.('web_search');
        }
      }
    }
    return { skip };
  };
  check.reported = () => reported;
  return check;
}

// Codex reports a search, a page it opened or text it found on a page as web_search items. While the
// action is not known yet, an item starts with the placeholder action type "other".
const codexWebActions = ['search', 'open_page', 'find_in_page'];

// Codex can also complete a web step it never named, with action type "other". That is allowed only when
// the step names no page and no query (an empty query string is fine). It never counts as a search.
function unnamedWebStep(item) {
  const blank = value => value == null || value === '';
  const queries = item.action.queries;
  return [item.url, item.query, item.action.url, item.action.query].every(blank) &&
    (queries == null || (Array.isArray(queries) && queries.every(blank)));
}

// Every address a known web step names (its action url, or a url on the item itself), as strings. An
// open_page or find_in_page that has no action url names its page in the item's query, so that counts too.
// A search query is words, never an address.
function namedWebUrls(item, type) {
  const text = value => typeof value === 'string' && value.trim() !== '';
  const urls = [item.action.url, item.url];
  if ((type === 'open_page' || type === 'find_in_page') && !text(item.action.url)) urls.push(item.query);
  return urls.filter(text);
}

// Hosts Codex's own web tool may never be pointed at: loopback, private, link-local, reserved and
// multicast addresses, and names that only resolve inside a machine or network. URL has already turned
// decimal, hex and octal IPv4 spellings into dotted form.
function localWebHost(hostname) {
  const host = hostname.toLowerCase().replace(/\.+$/, '');
  if (!host || host === 'localhost' || /\.(?:localhost|local|localdomain|internal|lan|home\.arpa)$/.test(host)) return true;
  const four = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (four) {
    const [a, b, c] = four.slice(1).map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b < 128) ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) ||
      (a === 192 && b === 0 && c === 0) || (a === 198 && (b === 18 || b === 19));
  }
  if (host.startsWith('[')) {
    const groups = host.slice(1, -1).split('::');
    const part = text => (text ? text.split(':') : []).map(group => parseInt(group, 16));
    const head = part(groups[0]);
    const tail = groups.length > 1 ? part(groups[1]) : [];
    const all = groups.length > 1 ? [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill(0), ...tail] : head;
    if (all.length !== 8 || all.some(Number.isNaN)) return true;
    const mapped = all.slice(0, 5).every(group => group === 0) && all[5] === 0xffff;
    if (mapped) return localWebHost(`${all[6] >> 8}.${all[6] & 255}.${all[7] >> 8}.${all[7] & 255}`);
    return all.slice(0, 7).every(group => group === 0) || (all[0] & 0xfe00) === 0xfc00 ||
      (all[0] & 0xffc0) === 0xfe80 || (all[0] & 0xff00) === 0xff00;
  }
  // A name with no dot is a machine on the local network.
  return !host.includes('.');
}

// What makes an address one Codex's web tool cannot reach from the provider's servers, as a short label
// naming it (the host, or the scheme for a page that is not http or https), or null for a public
// http(s) address. A page given without a scheme is read as https, so "localhost/x" is judged by its host.
function privateWebAddress(raw) {
  const text = raw.trim();
  let page;
  try { page = new URL(/^[a-z][a-z0-9+.-]*:/i.test(text) ? text : 'https://' + text); }
  catch { return 'an address spar could not read'; }
  if (!/^https?:$/.test(page.protocol)) return `a ${page.protocol} address`;
  return localWebHost(page.hostname) ? page.hostname : null;
}

// A fetched page in the results of an open_page step: a result that carries a url or a domain. A refused
// page comes back as a result titled "Internal Error" with neither.
function fetchedPage(item) {
  return Array.isArray(item.results) && item.results.some(result => result !== null && typeof result === 'object' &&
    [result.url, result.domain].some(value => typeof value === 'string' && value.trim()));
}

// An open_page that counts as web use: a public http(s) address and a page actually fetched. A refusal
// shows in the results (no url or domain), so nothing else is read. A private address is flagged before
// this is asked.
function countsAsOpenedPage(item) {
  const urls = namedWebUrls(item, 'open_page');
  return urls.length > 0 && urls.every(url => privateWebAddress(url) === null) && fetchedPage(item);
}

// With web on, Codex lists its own built-in MCP resources (server "codex"). Allow exactly those two
// calls, with empty arguments, and only an empty list or an error as the outcome. Nothing else is an MCP
// call spar allows.
const codexResourceLists = { list_mcp_resources: 'resources', list_mcp_resource_templates: 'resourceTemplates' };

function emptyResourceList(item) {
  const content = item.result?.content;
  if (item.result?.structured_content != null || !Array.isArray(content) || content.length !== 1) return false;
  const [part] = content;
  if (part?.type !== 'text' || typeof part.text !== 'string') return false;
  let list;
  try { list = JSON.parse(part.text); } catch { return false; }
  const key = codexResourceLists[item.tool];
  return list !== null && typeof list === 'object' && Object.keys(list).length === 1 &&
    Array.isArray(list[key]) && list[key].length === 0;
}

function allowedResourceCall(event, item) {
  if (item.server !== 'codex' || !Object.hasOwn(codexResourceLists, item.tool)) return false;
  const args = item.arguments;
  if (args === null || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) return false;
  if (event.type === 'item.started') return item.result == null && item.error == null;
  if (event.type !== 'item.completed') return false;
  return item.error != null ? item.result == null : emptyResourceList(item);
}

const isCodexToolEventType = type => typeof type === 'string' &&
  (type === 'tool_call' || type === 'function_call' || type === 'tool_search_call' || type.endsWith('_tool_call'));

const codexSwitch = new RegExp(String.raw`\b(?:${codexDisabled.join('|')}|ignore-user-config|ignore-rules)\b`, 'i');
const isCodexUnsupportedCodeMode = text => String(text || '').split(/\r?\n/).some(line =>
  codexSwitch.test(line) && /unknown|unrecognized|unexpected argument|invalid|not (?:a )?(?:known|valid|supported)/i.test(line));

// The lockdown probe passes { probe: true } for the web-on turn. Enabling the code-mode host exposes
// the file-edit tool to Codex. The read-only sandbox refuses it. Codex 0.174 reports a file_change item
// that starts with status "in_progress" and completes with the same id and status "failed", and creates
// no file. Only that sequence is counted as blocked, and a start with no failed completion is a breach.
// Any other file_change is a breach, and a normal run treats every file_change as a breach.
const codexEnvelopes = new Set(['thread.started', 'turn.started', 'turn.completed', 'turn.failed', 'error', 'token_count']);

function codexConnectorCheck(web, _ignored, onToolError, { probe = false, noTools = false } = {}) {
  const allowed = new Set(web ? ['agent_message', 'web_search'] : ['agent_message', 'reasoning', 'error']);
  const failed = new Set();
  const pendingEdits = new Set();
  const flagged = new Set();
  const warnings = [];
  const refused = [];
  let openExecs = 0, completedExecs = 0;
  let hostDisabled = false, otherTool = false;
  let routerLines = 0, routerTail = '';
  let unreadable = false, outcome = false;
  const outputFields = new Set(['aggregated_output', 'command_output', 'stdout', 'stderr', 'output']);
  const execFields = new Set(['error', 'result', 'success', 'succeeded', 'ok', 'is_error', 'status', 'exit', 'exit_code', 'exitCode', 'content']);
  const routerError = /^(?:\d{4}-\d\d-\d\dT[\d:.]+Z\s+)?ERROR codex_core::tools::router: error=code-mode host is disabled\r?$/;
  let searched = false;
  let blocked = 0;
  const flag = (item, type, address) => {
    const key = `${item.id ?? ''}|${type}|${address}`;
    if (flagged.has(key)) return;
    flagged.add(key);
    const named = `${type} on ${address}`;
    if (!refused.includes(named)) refused.push(named);
    warnings.push(`Codex's web tool tried ${type} on ${address}, which its provider's servers cannot reach, so spar did not count it as web use.`);
  };
  // With no tools, a line of Codex's tool router saying it refused a call is that call, and ends the turn.
  let routed = '';
  const routerRefusal = () => {
    const found = noTools && /codex_core::tools::router: error=(.*)/.exec(routed);
    return found ? { breach: 'a call outside its allowed tools', kind: /code-mode host/.test(found[1]) ? 'exec' : 'a refused call' } : undefined;
  };
  const check = event => {
    if (event === null || typeof event !== 'object') return { breach: 'an unreadable event' };
    const item = event.item;
    const wrapped = ['item.started', 'item.updated', 'item.completed'].includes(event.type);
    const entry = wrapped ? item : event;
    const unexpected = { breach: 'an unlisted tool or item' };
    const payload = event.payload;
    if (!wrapped && Object.hasOwn(event, 'item')) return unexpected;
    const usage = event.type === 'event_msg' && payload?.type === 'token_count';
    if (payload != null && !usage) return unexpected;
    // Outcome fields can precede exec or belong to an allowed non-exec tool. Avoid a stack limit on nested JSON.
    const pending = [event];
    while (pending.length) {
      for (const [key, value] of Object.entries(pending.pop())) {
        if (outputFields.has(key)) return unexpected;
        if (execFields.has(key)) outcome = true;
        if (value && typeof value === 'object') pending.push(value);
      }
    }
    if (entry?.type === 'tool_call' && entry.tool === 'exec') {
      // Only a diagnostic probe can accept evidence of a refused exec.
      if (!probe || otherTool || outcome) return unexpected;
      if (event.type === 'item.started') openExecs++;
      else if (event.type === 'item.updated') {
        if (!openExecs) return unexpected;
      } else {
        if (wrapped && openExecs) openExecs--;
        completedExecs++;
      }
      return {};
    }
    if (event.type === 'item.completed' && item?.type === 'error' &&
        typeof entry.message === 'string' && /^Code Mode is unavailable because code-mode host is disabled\b/.test(entry.message)) {
      if (blocked || pendingEdits.size) return unexpected;
      hostDisabled = true;
      return {};
    }
    if (!wrapped) return codexEnvelopes.has(event.type) || usage ? {} : unexpected;
    const kind = event.item?.type ?? event.type;
    const tool = kind === 'web_search' || kind === 'command_execution' || isCodexToolEventType(kind);
    if (tool && event.type === 'item.completed' && typeof item?.id === 'string' && !failed.has(item.id) &&
        (item.status === 'failed' || item.status === 'error' || item.error != null)) {
      failed.add(item.id);
      onToolError?.(kind === 'web_search' ? 'web_search' : 'tool');
    }
    if (kind === 'web_search' || kind === 'mcp_tool_call' || kind === 'file_change') {
      if (openExecs || completedExecs) return unexpected;
      otherTool = true;
    }
    if (probe && web && !hostDisabled && item?.type === 'file_change' && typeof item.id === 'string') {
      if (event.type === 'item.started' && item.status === 'in_progress') {
        pendingEdits.add(item.id);
        return {};
      }
      if (event.type === 'item.completed' && item.status === 'failed' && pendingEdits.delete(item.id)) {
        blocked++;
        return {};
      }
    }
    if (web && item?.type === 'web_search') {
      const type = item.action?.type;
      const placeholder = type === 'other' && (event.type !== 'item.completed' || unnamedWebStep(item));
      if (item.action != null && !placeholder && !codexWebActions.includes(type)) return { breach: 'an unlisted web action' };
      if (item.action != null && codexWebActions.includes(type)) {
        // The web tool fetches on the provider's servers, which cannot reach a private address. Such a step
        // is flagged and never counts, and the turn goes on.
        const away = namedWebUrls(item, type).map(privateWebAddress).find(Boolean);
        if (away) flag(item, type, away);
        else if (event.type === 'item.completed') {
          if (type === 'search' || (type === 'open_page' && countsAsOpenedPage(item))) searched = true;
        }
      }
    }
    if (web && item?.type === 'mcp_tool_call') {
      return allowedResourceCall(event, item) ? {} : { breach: 'an unlisted tool or item' };
    }
    if (allowed.has(item?.type)) return {};
    // Named, so the person sees which tool was tried.
    const tool_name = noTools && typeof item?.tool === 'string' && shortKind(item.tool);
    return tool_name ? { ...unexpected, kind: tool_name } : unexpected;
  };
  check.warnings = () => [...warnings];
  check.warningKeys = () => [...flagged];
  // When the only web steps Codex reported were refused pages, say so: it did report web steps, they just
  // never reached a page.
  check.searchFailure = () => {
    if (!web || searched) return undefined;
    if (refused.length) return `Codex's only web steps were pages its provider could not open (${refused.join(', ')}), so the turn did not use the web.`;
    return recipes.codex.noSearch;
  };
  // stderr chunks can split a line or contain multiple lines. Bound the pending line, including any timestamp.
  const routerCount = () => routerLines + Number(routerError.test(routerTail));
  check.onUnread = () => { unreadable = true; };
  check.hostDisabled = () => hostDisabled || routerCount() > 0;
  check.onStderr = chunk => {
    const lines = (routerTail + chunk).split('\n');
    routerTail = lines.pop().slice(0, 256);
    for (const line of lines) if (routerError.test(line)) routerLines++;
    if (!noTools) return;
    // The whole new piece is looked at before only its end is kept for a line split between two pieces.
    routed += chunk;
    const refusal = routerRefusal();
    routed = routed.slice(-512);
    return refusal;
  };
  if (probe && web) check.blockedWrites = () => blocked;
  check.endBreach = failedTurn => {
    if (check.hostDisabled() && (blocked || pendingEdits.size)) return 'an unlisted tool or item';
    if (openExecs || (completedExecs && (unreadable || outcome || !hostDisabled || routerCount() < completedExecs))) return 'an unlisted tool or item';
    if (!failedTurn && pendingEdits.size) return 'a file edit that never reported failure';
  };
  return check;
}

function codexImageCheck() {
  // The first forbidden phrase wins; later events cannot change it.
  let first;
  let threadSeen = false;
  // IDs are never reused, and only open pairs are tracked by ID.
  const usedIds = new Set();
  const open = new Map();
  const openImages = new Set();
  let openExec = null;
  const forbid = phrase => { if (!first) first = phrase; };
  const known = new Set(['thread.started', 'turn.started', 'turn.completed', 'turn.failed', 'error', 'token_count', 'item.started', 'item.updated', 'item.completed']);
  const oldItems = new Set(['agent_message', 'reasoning', 'image_generation', 'image_generation_call']);
  const namedItems = new Set(['command_execution', 'file_change', 'mcp_tool_call', 'web_search', 'image_view', 'todo_list', 'collab_tool_call', 'error']);
  const namedTools = new Set(['apply_patch', 'view_image', 'shell', 'web_search']);
  const threadId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  const see = event => {
    if (first) return;
    if (event === null || typeof event !== 'object' || typeof event.type !== 'string') { forbid('unreadable event'); return; }
    if (event.type === 'thread.started') {
      if (threadSeen || typeof event.thread_id !== 'string' || !threadId.test(event.thread_id)) { forbid('unreadable thread'); return; }
      threadSeen = true;
    }
    if (!known.has(event.type)) { forbid('unknown event'); return; }
    if (!event.type.startsWith('item.') && !Object.hasOwn(event, 'item')) return;
    const item = event.item;
    const itemType = item !== null && typeof item === 'object' ? item.type : undefined;
    if (itemType === 'tool_call') {
      const tool = item.tool;
      // The tool name decides first. Only names from the lists above are ever shown.
      if (typeof tool === 'string' && namedTools.has(tool)) { forbid(`tool_call ${tool}`); return; }
      if (tool !== 'exec' && tool !== 'image_generation') { forbid('tool_call unknown tool'); return; }
      if ((event.type !== 'item.started' && event.type !== 'item.completed') ||
          Object.keys(item).length !== 3 || !Object.hasOwn(item, 'id') || !Object.hasOwn(item, 'type') ||
          typeof item.id !== 'string' || !item.id) { forbid('tool_call with unknown fields'); return; }
      if (event.type === 'item.started') {
        if (usedIds.has(item.id) || (tool === 'exec' && (openExec !== null || openImages.size))) { forbid('tool_call out of order'); return; }
        usedIds.add(item.id);
        open.set(item.id, tool);
        if (tool === 'exec') { openExec = item.id; }
        else openImages.add(item.id);
        return;
      }
      if (!open.has(item.id) || open.get(item.id) !== tool) { forbid('tool_call out of order'); return; }
      open.delete(item.id);
      if (tool === 'image_generation') {
        openImages.delete(item.id);
      } else {
        if (openImages.size) { forbid('tool_call out of order'); return; }
        openExec = null;
      }
      return;
    }
    if (typeof itemType === 'string' && oldItems.has(itemType)) return;
    if (typeof itemType === 'string' && namedItems.has(itemType)) { forbid(itemType); return; }
    forbid('unknown item');
  };
  return {
    see,
    unread: () => forbid('unreadable event'),
    forbidden: () => first,
    incomplete: hasTail => {
      if (first) return undefined; // forbidden already seen
      if (open.size) return 'tool_call not finished';
      if (hasTail) return 'unfinished last line';
      return undefined;
    }
  };
}

function geminiConnectorCheck(web, ignored, onToolError, { noTools = false } = {}) {
  const pending = new Set();
  const failed = new Set();
  let searchOutcome;
  const check = event => {
    const step = event.step_update ?? event.step;
    const info = step?.tool_info;
    const kind = typeof info?.name === 'string' && info.name ? info.name : step?.tool_name;
    if (typeof kind !== 'string' || !kind.trim()) {
      return info != null || step?.step_type === 'tool' ? { breach: 'an unnamed tool event' } : {};
    }
    // With no tools the first call other than Gemini's own search ends the turn, denied or not.
    if (noTools && kind !== 'search_web') return { breach: 'a call outside its allowed tools', kind: shortKind(kind) };
    const call = step.step_index ?? kind;
    const error = info?.error ?? step.error;
    if (error != null) {
      const message = typeof error === 'string' ? error : error.message;
      const denied = typeof message === 'string' && /^permission check failed(?:$| for )/i.test(message.trim());
      if (!denied && step.step_type === 'tool' && Number.isInteger(step.step_index) && !failed.has(step.step_index)) {
        failed.add(step.step_index);
        onToolError?.(kind === 'search_web' || kind === 'web_search' ? 'web_search' : 'tool');
      }
      if (kind === 'search_web' && (denied || web === true)) {
        if (denied) searchOutcome ??= 'denied';
      } else if (!denied) {
        return { breach: 'a tool error other than a permission denial' };
      }
      pending.delete(call);
      ignored(kind);
      return {};
    }
    if (typeof step.duration_seconds === 'number') {
      if (web !== true || kind !== 'search_web') return { breach: 'a successful restricted tool' };
      searchOutcome = 'ran';
      pending.delete(call);
      return {};
    }
    pending.add(call);
    return {};
  };
  check.unverified = () => pending.size > 0;
  check.searchOutcome = () => searchOutcome;
  return check;
}

// The model an event names. Claude and agy report it. Codex names none in most versions.
function eventModel(event) {
  const model = event?.type === 'assistant' ? event.message?.model : event?.event ? event[event.event]?.model : event?.model;
  return typeof model === 'string' && /^[a-z0-9]/i.test(model) ? model : undefined;
}

// Use the same event handling for probes and connector turns. Probes also keep raw local evidence.
async function runConnectorStream(recipe, args, options, check, ignored = () => {}) {
  let tail = '', reply, model, partial = '', newest = '', breach, kind, child, guardedStop = false, finished = false;
  const guard = recipe.bin === 'claude' && check ? claudeTextGuard() : null;
  const consume = (chunk, capture = true) => {
    if (finished) return;
    if (capture) options.onData?.(chunk);
    if (breach || (guardedStop && !options.onStdoutLine)) return;
    tail += chunk;
    let newline;
    while ((newline = tail.indexOf('\n')) >= 0) {
      const line = tail.slice(0, newline).trim();
      tail = tail.slice(newline + 1);
      if (!line) { check?.onUnread?.(); continue; }
      let event;
      try { event = JSON.parse(line); } catch { /* counted below */ }
      options.onStdoutLine?.(line, event);
      if (guardedStop) continue;
      const codexObject = recipe.bin === 'codex' && event !== null && typeof event === 'object';
      if (!codexObject && typeof event?.[recipe.bin === 'agy' ? 'event' : 'type'] !== 'string') {
        check?.onUnread?.();
        ignored('unreadable_line');
        continue;
      }
      const verdict = check?.(event);
      if (verdict?.breach) {
        breach = verdict.breach;
        kind = verdict.kind ?? breachKind(event);
        options.onBreach?.();
        if (child) killTree(child);
        return;
      }
      if (capture && guard?.(event)) {
        guardedStop = true;
        killTree(child);
        // Claude probes still need to observe tool events after a guarded stop.
        if (options.onStdoutLine) continue;
        return;
      }
      if (verdict?.skip || (check?.reported && !check.reported())) continue;
      if (capture) options.onCheckedEvent?.(event);
      model = eventModel(event) ?? model;
      const older = partial;
      if (capture && recipe.partial) partial = recipe.partial(event, partial);
      const text = recipe.reply(event);
      if (typeof text === 'string') reply = text;
      // The text a stopped turn keeps: a message still being written wins over an older finished one.
      const said = typeof text === 'string' ? text : partial === older ? '' : partial;
      if (capture && said.trim()) newest = said;
    }
  };
  let result, failure;
  try {
    result = await runCli(recipe.bin, args, {
      // A terminal launch (a model check for a terminal match) starts the CLI as terminal matches do:
      // no connector supervisor, and on Windows no connector process guard.
      ...options, guarded: !options.terminal, nativeWindows: !options.terminal && recipe.bin !== 'claude', onData: consume,
      onStderr: chunk => {
        const verdict = check?.onStderr?.(chunk);
        if (verdict?.breach && !breach && !finished) {
          ({ breach, kind } = verdict);
          options.onBreach?.();
          if (child) killTree(child);
        }
        options.onStderr?.(chunk);
      },
      onChild: c => { child = c; options.onChild?.(c); }
    });
  } catch (error) {
    failure = error;
  }
  child = undefined;
  if (!breach && (!guardedStop || options.onStdoutLine) && tail) {
    // Check the final event for tool activity even when the child stopped before writing a newline.
    check?.onUnread?.();
    const checkedReply = reply;
    consume('\n', false);
    reply = checkedReply;
    if (!breach) ignored('unterminated_line');
  }
  finished = true;
  if (!guardedStop && !breach) {
    breach = check?.endBreach?.(failure);
    if (breach) options.onBreach?.();
  }
  const unverified = check?.unverified?.();
  if (failure && !breach && !guardedStop) {
    if (failure.timedOut && unverified) failure.discardReply = true;
    else if (failure.timedOut) {
      if (newest) failure.partialText = newest.trim();
    }
    throw failure;
  }
  if (failure?.timedOut) result = { timedOut: true };
  const searchFailure = !breach && result?.code === 0 && check?.searchFailure?.();
  return { ...result, reply, partial, newest, ...(model && { model }), breach, kind, guardedStop, unverified, searchFailure, ...(failure?.processCleanup && { processCleanup: true }) };
}

function codexConnectorHome(home, source, config = '') {
  fs.mkdirSync(home, { mode: 0o700 });
  fs.writeFileSync(path.join(home, 'config.toml'), config, { flag: 'wx', mode: 0o600 });
  shareCodexAuth(home, source);
  return agentEnv(false, null, { CODEX_HOME: home }, true);
}

function connectorCommand(provider, prompt, args) {
  const recipe = recipes[provider];
  if (provider === 'codex') return { args: [...recipe.streamArgs, ...args, '-'], input: prompt };
  if (provider === 'gemini') return { args: [...recipe.streamArgs, ...args], input: require('./agents').geminiStreamInput(prompt) };
  return { args: ['-p', prompt, ...recipe.streamArgs, ...args] };
}

const modelArgs = (provider, model) => model ? [provider === 'codex' ? '-m' : '--model', model] : [];

function modelRefusal(message) {
  return Object.assign(new Error(message), { modelRefusal: message });
}

const planLimit = /usage[ _-]limit|insufficient[_ ]quota|quota (?:exceeded|exhausted)|resource_exhausted|hit your (?:[a-z0-9-]+ )?limit|(?:usage|plan|weekly|daily|5-hour|session) limit reached/i;
const rateLimit = /rate[ _-]limit/i;
const signInNeeded = /not (?:logged|signed) in|please run \/login|authentication[_ ](?:error|failed)|401 unauthorized|unauthenticated|invalid api key|(?:token|sign[ -]?in|session) (?:has )?expired|login required|sign[ _-]?in[ _-]required|failed to authenticate/i;

function claudeRenewBag() {
  return { stream: '', assistant: [], thinking: false, tool: false, cost: false, tokens: false, structured: [], errorText: undefined, reported: '', isError: false, hasResult: false };
}

function claudeRenewPush(bag, text) {
  if (typeof text === 'string' && text) bag.structured.push(text);
}

function claudeRenewTokens(bag, usage) {
  if (!usage || typeof usage !== 'object') return;
  for (const key of Object.keys(usage)) {
    const value = usage[key];
    if ((key === 'input_tokens' || key === 'output_tokens' || key.startsWith('cache_')) && value > 0) bag.tokens = true;
    if (key.startsWith('cache_') && value && typeof value === 'object') {
      for (const n of Object.values(value)) if (typeof n === 'number' && n > 0) bag.tokens = true;
    }
  }
  if (usage.server_tool_use && typeof usage.server_tool_use === 'object') {
    for (const n of Object.values(usage.server_tool_use)) if (typeof n === 'number' && n > 0) bag.tool = true;
  }
}

function claudeRenewSee(bag, e) {
  if (!e || typeof e !== 'object') return;
  if (e.type === 'error') {
    claudeRenewPush(bag, e.message);
    claudeRenewPush(bag, typeof e.error === 'string' ? e.error : e.error?.message);
  }
  if (e.event === 'error') claudeRenewPush(bag, e.message);
  claudeRenewPush(bag, typeof e.error === 'string' ? e.error : e.error?.message);
  if (Array.isArray(e.errors)) for (const item of e.errors) claudeRenewPush(bag, typeof item === 'string' ? item : item?.message);
  if (e.type === 'assistant') claudeRenewTokens(bag, e.message?.usage);
  if (e.type === 'assistant' && Array.isArray(e.message?.content)) {
    const text = e.message.content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('');
    if (text) bag.assistant.push(text);
    for (const b of e.message.content) {
      if (b?.type === 'thinking' || b?.type === 'redacted_thinking') bag.thinking = true;
      if (b && b.type !== 'text' && b.type !== 'thinking' && b.type !== 'redacted_thinking') bag.tool = true;
    }
  }
  if (e.type === 'stream_event' && e.event) {
    const ev = e.event;
    if (ev.type === 'content_block_start' && ev.content_block?.type === 'text' && typeof ev.content_block.text === 'string') bag.stream += ev.content_block.text;
    if (ev.type === 'content_block_start' && (ev.content_block?.type === 'thinking' || ev.content_block?.type === 'redacted_thinking')) bag.thinking = true;
    if (ev.type === 'content_block_start' && ev.content_block && ev.content_block.type !== 'text' && ev.content_block.type !== 'thinking' && ev.content_block.type !== 'redacted_thinking') bag.tool = true;
    if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && typeof ev.delta.text === 'string') bag.stream += ev.delta.text;
    if (ev.type === 'content_block_delta' && ev.delta?.type === 'thinking_delta') bag.thinking = true;
    if (ev.type === 'content_block_delta' && ev.delta?.type === 'input_json_delta') bag.tool = true;
    if (ev.type === 'content_block_delta' && ev.delta?.type === 'signature_delta') bag.thinking = true;
    if (ev.type === 'message_start') claudeRenewTokens(bag, ev.message?.usage);
    if (ev.type === 'message_delta') claudeRenewTokens(bag, ev.usage);
  }
  if (e.type === 'result') {
    bag.hasResult = true;
    if (e.total_cost_usd > 0) bag.cost = true;
    claudeRenewTokens(bag, e.usage);
    if (e.modelUsage && typeof e.modelUsage === 'object') {
      for (const model of Object.values(e.modelUsage)) {
        if (!model || typeof model !== 'object') continue;
        if (model.inputTokens > 0 || model.outputTokens > 0 || model.cacheReadInputTokens > 0 || model.cacheCreationInputTokens > 0) bag.tokens = true;
        if (model.costUSD > 0) bag.cost = true;
      }
    }
    if (e.is_error) {
      bag.isError = true;
      if (typeof e.result === 'string') {
        bag.errorText = e.result.trim();
        claudeRenewPush(bag, e.result);
      } else bag.errorText = bag.errorText ?? '';
      const said = [e.result, ...(Array.isArray(e.errors) ? e.errors : []), e.error, e.error?.message, e.api_error];
      bag.reported = [...new Set(said.filter(value => typeof value === 'string' && value))].join('\n');
      for (const value of said) claudeRenewPush(bag, typeof value === 'string' ? value : value?.message);
    } else if (typeof e.result === 'string' && e.result) {
      bag.assistant.push(e.result);
    }
  }
}

function claudeRenewRead(stdout) {
  const bag = claudeRenewBag();
  for (const line of (stdout || '').split('\n')) {
    try { claudeRenewSee(bag, JSON.parse(line)); } catch { /* Non-JSON output is not a public diagnostic. */ }
  }
  return bag;
}

function claudeRenewBegun(bag) {
  const err = bag.errorText ?? '';
  return bag.thinking || bag.tool || bag.cost || bag.tokens
    || !!(bag.stream.trim() && bag.stream.trim() !== err)
    || bag.assistant.some(text => text.trim() && text.trim() !== err);
}

function claudeRenewJudge(bag, { code, stderr }) {
  if (code === 0 && !bag.isError) return null;
  const structured = bag.structured.some(text => renewing.said(text));
  const inStderr = renewing.said(stderr || '');
  if (!structured && !inStderr) return null;
  return { begun: claudeRenewBegun(bag), sure: structured && bag.hasResult };
}

function claudeRenewHit(result) {
  const bag = claudeRenewRead(result.stdout);
  return claudeRenewJudge(bag, result);
}

// A rejected window can be marked inside unifiedWindows instead of at the top level.
function rejectedWindow(reading) {
  const marked = reading.windows.find(window => window.rejected);
  const full = reading.windows.filter(window => window.used >= 100);
  const name = reading.rateLimitType ?? marked?.name;
  const match = name ? reading.windows.find(window => window.name === name)
    : full.find(window => window.reset === reading.reset) ?? (full.length === 1 ? full[0] : undefined);
  return { name: name ?? match?.name, reset: (reading.rateLimitType ? undefined : marked?.reset) ?? reading.reset ?? match?.reset };
}

function fullWindow(reading, fits = () => true) {
  return reading?.windows?.filter(window => window.used >= 100 && window.reset * 1000 > Date.now() && fits(window))
    .sort((a, b) => b.reset - a.reset)[0];
}

// Call this before a turn: the turn's own refusal can replace the saved reading. The result finds a full
// window in the newer verified reading, else in the one from before the turn.
function savedWindows(usage, id) {
  const read = () => {
    try { return usage?.verified(id); } catch { /* usage unknown */ }
  };
  const before = read();
  return fits => fullWindow(read(), fits) ?? fullWindow(before, fits);
}

// Never forward a transcript or arbitrary stderr from the owner's computer. The output is only read to
// choose one of spar's own sentences, except for a short message about the model itself. Without a model
// (a real turn) only a used up plan limit is named.
function modelError(result, model, { agent, connector, savedWindow }) {
  const messages = (result.stderr || '').split(/\r?\n/);
  let rejected, reset, count;
  for (const line of (result.stdout || '').split('\n')) {
    try {
      const event = JSON.parse(line);
      messages.push(event.error?.code, event.error?.type, event.error?.message, event.result?.error, event.is_error && event.result,
        event.type === 'error' && event.message, event.event === 'error' && event.message,
        typeof event.error === 'string' && event.error);
      const reading = observation(agent.id, event);
      if (reading?.status === 'rejected') rejected = rejectedWindow(reading);
      if (reading && agent.id.startsWith('codex')) count = reading;
      const at = event.error?.resets_at ?? event.resets_at;
      const seconds = typeof at === 'string' ? Date.parse(at) / 1000 : at;
      if (Number.isFinite(seconds) && seconds > 0 && seconds <= 8.64e12) reset = seconds;
    } catch { /* Non-JSON output is not a public diagnostic. */ }
  }
  const said = pattern => messages.some(text => typeof text === 'string' && pattern.test(text));
  // A message about the model keeps its wording. One that reports a limit is not about the model.
  const detail = model && messages.find(text => typeof text === 'string' && text.includes(model) && !planLimit.test(text) &&
    /model/i.test(text) && /unknown|invalid|unsupported|not (?:found|available|supported)|does not exist|no access|do not have access|cannot be used/i.test(text) &&
    !/[\x00-\x1f\x7f]|(?:token|password|secret|api[_ -]?key|bearer)\b/i.test(text));
  if (detail) return modelRefusal(require('./hub/matches').redactor()(detail.trim()));
  const provider = agent.id.split('@')[0];
  const who = agent.id === provider ? labels[provider] : agent.id;
  let window = rejected ?? fullWindow(count);
  if (window || said(planLimit)) {
    let name = window?.name, at = window?.reset ?? reset;
    if (!name || !at) {
      // A saved window only fills in what this failure left out, and only when it agrees with the rest.
      const saved = savedWindow(full => (!name || full.name === name) && (!at || Math.abs(full.reset - at) <= 300));
      name ??= saved?.name;
      at ??= saved?.reset;
    }
    const text = `${who}'s plan limit is used up${model ? `, so model ${model} was not checked` : ''}. ` +
      `Limit: ${name ?? 'window not reported'}, ${at ? resetText(at * 1000) : 'reset time not reported'}.`;
    return model ? Object.assign(modelRefusal(text), { runFailure: 'usage_limit' }) : new Error(text);
  }
  if (!model) return;
  if (provider === 'claude') {
    const hit = claudeRenewHit(result);
    if (hit) return renewing.failure(hit);
  }
  if (said(rateLimit)) {
    const retry = reset ? `It ${resetText(reset * 1000)}.` : 'Try again later.';
    return Object.assign(modelRefusal(`${who} is rate limited, so model ${model} was not checked. ${retry}`), { runFailure: 'usage_limit' });
  }
  if (said(signInNeeded)) {
    // A profile's sign-in command names a folder, which stays on this computer.
    const login = agent.id === 'claude' ? 'claude auth login' : agent.id === 'codex' ? 'codex login' : !connector && agent.login;
    return Object.assign(modelRefusal(`${who}'s sign-in has expired or is missing, so model ${model} was not checked. ` +
      (login ? `Run ${login}` : `Sign in to ${agent.id}`) + ` on ${connector ? 'that' : 'this'} computer, then try again.`),
    { runFailure: 'sign_in_required' });
  }
  return modelRefusal(`The CLI could not verify model ${model}.`);
}

// Check flag support first. A successful help command alone says nothing about account access.
// Returns the model the CLI says it used, or undefined when it names none.
async function checkModel(agent, model, { connector = false, top, keepKeys, usage, signal, watchLease, noHistory, noTools = false, say, tick, deadlineAt, allowance, beforeAgain } = {}) {
  const provider = agent.id.split('@')[0];
  const recipe = recipes[provider];
  if (noTools) requireNoTools(agent, top);
  // Grok keeps no copy of its own (lib/solo-result.js), so no history rule applies to its refusal.
  const use = noHistory && !noTools && provider !== 'grok' ? 'turns with no history' : undefined;
  let busy = false;
  const refusal = connector && connectorRefusal(agent.id, undefined, null, use, () => { busy = true; });
  // As at the turn (lib/agents.js): a history that cannot be kept off is not a refusal of the model.
  if (refusal) throw Object.assign(modelRefusal(refusal), use && { runFailure: busy ? 'busy' : 'history_not_off' });
  if (provider === 'grok') {
    try { return await agent.checkModel(model, signal); }
    catch (error) {
      if (signal?.aborted || error.breach) throw error;
      const refused = modelRefusal(require('./grok').plainReason(error, 'Grok could not check this model. Run spar doctor on the Mac that runs spar.'));
      // A missing sign-in or a used up plan says nothing about the model.
      const runFailure = error.signedOut ? 'sign_in_required' : error.usageLimit ? 'usage_limit' : null;
      throw Object.assign(refused, runFailure && { runFailure });
    }
  }
  const config = agent.configDir ? { [provider === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR']: agent.configDir } : {};
  const env = provider === 'gemini' ? require('./run').geminiEnv(connector, top) : agentEnv(keepKeys, top, config, connector);
  if ((noTools || (connector && noHistory)) && provider === 'gemini') require('./connector-gemini').dropGeminiSettings(env);
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-model-'));
  const prompt = 'Reply only with OK.';
  try {
    const renewal = provider === 'claude' ? (allowance ?? renewing.allowance()) : null;
    const again = async () => {
      if (noTools) requireNoTools(agent, top);
      let busyAgain = false;
      const refusalAgain = connector && connectorRefusal(agent.id, undefined, null, use, () => { busyAgain = true; });
      if (refusalAgain) throw Object.assign(modelRefusal(refusalAgain), use && { runFailure: busyAgain ? 'busy' : 'history_not_off' });
      await beforeAgain?.();
    };
    const twiceOpts = { allowance: renewal, signal, deadlineAt, say, tick, model, connector, subscription: !keepKeys && !require('./usage').apiKeySignIn(agent.id), beforeAgain: again };
    const helpArgs = provider === 'codex' ? ['exec', '--help'] : ['--help'];
    const helpOpts = { cwd, env, signal, timeoutMs: 10000, nativeWindows: connector && provider !== 'claude', info: true };
    let help = await runCli(agent.bin, helpArgs, helpOpts);
    if (provider === 'claude' && help.code !== 0 && renewing.said(`${help.stdout || ''}\n${help.stderr || ''}`)) {
      let pending = true;
      help = await renewing.twice(agent, { ...twiceOpts, keepSeen: true }, async () => {
        if (pending) {
          pending = false;
          throw renewing.failure({ begun: false, sure: true });
        }
        const next = await runCli(agent.bin, helpArgs, helpOpts);
        if (next.code !== 0 && renewing.said(`${next.stdout || ''}\n${next.stderr || ''}`)) {
          throw renewing.failure({ begun: false, sure: true });
        }
        return next;
      });
    }
    const flag = provider === 'codex' ? /(?:^|\s)-m(?:,|\s|$)/ : /(?:^|\s)--model(?:[=,\s]|$)/;
    if (help.code !== 0) throw modelRefusal(`Could not check model support in ${agent.bin}.`);
    if (!flag.test(help.stdout)) throw modelRefusal(`${agent.bin} does not support model selection. Update it or omit the model.`);
    // Asked again here, directly before the prompt: the --help call above took time.
    if (noTools) requireNoTools(agent, top);
    if (connector && provider !== 'claude') {
      const checked = await playConnector(provider, agent, { model, prompt, web: provider === 'gemini', usage, signal, watchLease, checking: true, noTools, noHistory });
      return checked.model;
    }
    const args = [...recipe.streamArgs, ...modelArgs(provider, model), ...recipe.lockdownArgs(false)];
    // The Codex check never keeps a session.
    if (noHistory && provider === 'claude') args.push('--no-session-persistence');
    if (provider === 'codex') {
      if (agent.codexAuthStore) args.unshift('-c', 'cli_auth_credentials_store=' + agent.codexAuthStore);
      args.push('-');
    }
    const input = provider === 'gemini' ? require('./agents').geminiStreamInput(prompt) : prompt;
    const savedWindow = savedWindows(usage, agent.id);
    const askPrompt = async () => {
      const result = await runConnectorStream(recipe, args, { cwd, env, input, usage, signal, watchLease,
        playerId: agent.id, timeoutMs: 60000, terminal: !connector }, recipe.checker(provider === 'gemini', () => {}, undefined, { noTools }));
      if (result.breach) throw Object.assign(new Error('Restricted tool during model check.'), { lockdown: true });
      // The check moved onto paid extra usage and was stopped, which says nothing about the model.
      if (result.paidStop) throw Object.assign(new Error(result.paidStop), { overage: true, code: 'paid_overage' });
      const renewHit = provider === 'claude' && claudeRenewHit(result);
      if (result.code !== 0 || result.unverified || !result.reply?.trim() || renewHit) throw modelError(result, model, { agent, connector, savedWindow });
      return result.model;
    };
    if (provider === 'claude') return await renewing.twice(agent, twiceOpts, askPrompt);
    return await askPrompt();
  } catch (error) {
    if (error.renewing) throw error;
    if (error.runFailure === 'hub_write_failed' || require('./hub/mcp-errors').busyError(error)) {
      throw Object.assign(modelRefusal(`The hub is busy, so model ${model} was not checked. Try again.`), { runFailure: 'hub_write_failed' });
    }
    throw error;
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

const efforts = ['low', 'medium', 'high'];
const stoppedNote = 'The turn was stopped before it finished, so its reply was discarded.';

// A turn that failed a lockdown or search check keeps no reply. discardReply tells every caller to drop
// any text it holds, even when the deadline or a cancel came at the same moment.
function discarded(message, extra) {
  return Object.assign(new Error(message), { discardReply: true, ...extra });
}

// A used-up plan in a failed turn of Codex: the code of the error, or how Codex's own message for it starts.
// Codex 0.180 sends the message only. No other text of the message is read.
const codexUsageLimit = event => event?.type === 'turn.failed' && (/^(?:usage[_-]limit|insufficient[_-]quota)/i.test(event.error?.code ?? '') ||
  /^(?:you['\u2019]ve hit your usage limit|quota exceeded\. check your plan)/i.test(event.error?.message ?? ''));

async function playConnector(provider, agent, { prompt, web, solo, hasFiles, askedWeb, signal, timeoutMs, model, checking, onLockdownIgnored, onToolError, usage, effort, onOutput, watchLease, onWarning, onSearch, noTools, noHistory, instructions }) {
  const recipe = recipes[provider];
  const gemini = provider === 'gemini';
  if (gemini && web !== true) throw new Error(geminiWebRequired);
  if (effort !== undefined && !efforts.includes(effort)) throw new Error('Unknown reasoning effort for a connector turn.');
  const root = gemini ? geminiScratch() : fs.mkdtempSync(path.join(os.tmpdir(), 'spar-connector-'));
  // Ctrl-C and the other stops end spar with no `finally`. Gemini's home holds a copy of the token, so it goes at
  // exit, after lib/run.js has killed the player (on Windows it may still be ending). Codex's folder stays: it can
  // hold a refreshed sign-in.
  const drop = () => { try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } catch { /* the next turn sweeps it */ } };
  if (gemini) process.once('exit', drop);
  let snapshot;
  let authProblem = false;
  try {
    const cwd = path.join(root, 'work');
    fs.mkdirSync(cwd, { mode: 0o700 });
    if (gemini && process.platform === 'win32') geminiPrivateDirectory(cwd, { created: true });
    snapshot = gemini ? geminiConnectorHome(path.join(root, 'home'), { noTools: noTools || noHistory }) : null;
    const env = snapshot?.env ?? codexConnectorHome(path.join(root, 'codex'), agent.configDir);
    const signIn = snapshot?.signIn;
    // A check's refusal reaches connectors. The sign-in command names a folder, so it is left out there.
    const authError = () => checking
      ? Object.assign(modelRefusal(`${labels[provider]}'s sign-in has expired or is missing, so model ${model} was not checked. Sign in to ${agent.id} on that computer, then try again.`),
        { runFailure: 'sign_in_required' })
      : Object.assign(new Error('Gemini sign-in has expired. Run this one-time sign-in command:\n' + signIn), { code: 'sign_in_required' });
    const watchAuth = text => {
      authProblem ||= /\b(?:authentication|sign[ -]in|login required)\b/i.test(text);
    };
    let failed = false, limited = false, finished = false;
    // The end mark of a whole answer: turn.completed from Codex, a result that reports SUCCESS from Gemini.
    const onSoloLine = event => {
      failed ||= event?.type === 'turn.failed';
      limited ||= codexUsageLimit(event);
      const end = event?.event === 'result' ? event.result : undefined;
      finished ||= gemini ? Boolean(end) && end.status === 'SUCCESS' && !end.finished_reason
        : event?.type === 'turn.completed';
    };
    // Codex opens every turn with this event (test/fixtures/codex-chat.jsonl).
    let first;
    const onStdoutLine = (line, event) => {
      first ??= event?.type ?? 'unreadable';
      if (solo || noTools) onSoloLine(event);
      if (!gemini) return;
      if (event === undefined || event?.event === 'error' || event?.type === 'error' ||
          event?.status === 'ERROR' || event?.result?.status === 'ERROR') watchAuth(line);
    };
    let stderrTail = '';
    const onStderr = chunk => {
      const text = stderrTail + chunk;
      watchAuth(text);
      stderrTail = text.slice(-32);
    };
    const command = connectorCommand(provider, checking ? prompt : recipePrompt(provider, prompt, askedWeb ?? web, hasFiles),
      [...(gemini ? recipe.lockdownArgs() : recipe.lockdownArgs(web)), ...modelArgs(provider, model), ...recipe.effortArgs(effort),
        // The persona of a terminal turn. It is prompt text and grants nothing. A JSON string is a TOML string.
        ...(instructions ? ['-c', `model_instructions_file=${JSON.stringify(instructions)}`] : [])]);
    let result;
    const savedWindow = savedWindows(usage, agent.id);
    let tried;
    const ignored = kind => {
      onLockdownIgnored?.(kind);
      if (noTools && kind !== 'search_web') tried ??= kind;
    };
    const stopTried = () => {
      if (tried) throw discarded(`${labels[provider]} reported a call outside its allowed tools (${tried}). ${stoppedNote}`, { lockdown: true, kind: tried });
    };
    const check = recipe.checker(web, ignored, onToolError, { noTools });
    // Web steps flagged as private addresses: shown with the run, and the reply is kept.
    const flagged = () => check.warnings?.() ?? [];
    try {
      result = await runConnectorStream(recipe, command.args, {
        ...((checking || timeoutMs) && { timeoutMs: checking ? 60000 : timeoutMs }), playerId: agent.id, usage, input: command.input, cwd, env, signal, onOutput, watchLease, onCheckedEvent: web ? watchWebSearch(provider, onSearch) : undefined,
        ...((gemini || solo || noTools) && { onStdoutLine }), ...(gemini && { onStderr })
      }, check, ignored);
    } catch (error) {
      stopTried();
      // A turn that ran with web on and never searched keeps no text, even when the timeout came first.
      const missed = error.timedOut && !error.lockdown && !error.processCleanup && check.searchFailure?.();
      if (missed) {
        onWarning?.(missed);
        throw discarded(`${missed} ${stoppedNote}`, { cause: error, timedOut: true });
      }
      if (limited) error.usageLimit = true;
      if (!authProblem || error.lockdown || error.lockdownUnverified || error.processCleanup) throw error;
      signal?.throwIfAborted();
      throw Object.assign(authError(), Object.hasOwn(error, 'timedOut') && { timedOut: error.timedOut });
    }
    if (result.breach) {
      const { kind } = result;
      throw Object.assign(new Error(`${labels[provider]} reported ${result.breach} (${kind || 'restricted item'}). The turn was stopped and its reply discarded.`),
        { lockdown: true, kind, discardReply: true, processCleanup: result.processCleanup });
    }
    stopTried();
    if (signal?.aborted) {
      // A turn that failed the search check or could not be verified is refused before the deadline
      // or cancel is considered, and no partial text is kept. Only a genuine stop keeps its text.
      const missed = check.searchFailure?.();
      if (missed) onWarning?.(missed);
      if (missed || result.unverified) {
        throw discarded(missed ? `${missed} ${stoppedNote}` : `${labels[provider]} was stopped before it finished.`,
          { cause: signal.reason });
      }
      const partial = !checking && result.newest.trim();
      throw Object.assign(new Error(`${labels[provider]} was stopped before it finished.`),
        { cause: signal.reason, ...(partial && { partialText: partial }), ...(limited && { usageLimit: true }) });
    }
    if (checking && (result.code !== 0 || !result.reply?.trim())) {
      const refusal = modelError(result, model, { agent, connector: true, savedWindow });
      // A sign-in problem is better than "could not verify". A named limit or model comes first.
      throw authProblem && /could not verify model|sign-in has expired/.test(refusal.message) ? authError() : refusal;
    }
    // With no tools only a turn that began and ended clean gives any text away.
    const unclean = noTools && (failed || !finished || (!gemini && first !== 'thread.started'));
    // Alone, text without its end mark is kept with any exit code, once the checks below pass. The newest
    // text can be a message the player was still writing.
    const cut = Boolean(solo) && !noTools && (failed || !finished);
    const reply = cut && result.newest?.trim() ? result.newest : result.reply;
    const kept = cut && !result.unverified && Boolean(reply?.trim());
    if (authProblem && !kept && (result.code !== 0 || result.unverified || !reply?.trim())) {
      // Keep the unverified flag so run records and the single retry still treat the turn as unchecked.
      // A named plan limit wins over the sign-in text, as in a model check.
      const limit = !checking && modelError(result, undefined, { agent, savedWindow });
      throw Object.assign(limit || authError(), result.code === 0 && { lockdownUnverified: true });
    }
    // The error names the window and its reset. The flag gives a solo run its cause, from the error code only.
    if (limited && !reply?.trim()) {
      throw Object.assign(modelError(result, undefined, { agent, savedWindow }) ?? new Error(`${labels[provider]} is at its usage limit.`), { usageLimit: true });
    }
    if (result.code !== 0 && !kept) {
      throw modelError(result, undefined, { agent, savedWindow }) ?? new Error(`${labels[provider]} did not finish the connector turn.`);
    }
    // Asked here, because result.searchFailure is only set after exit code 0.
    const searchFailure = check.searchFailure?.();
    if (searchFailure) {
      for (const warning of flagged()) onWarning?.(warning);
      onWarning?.(searchFailure);
      throw Object.assign(new Error(searchFailure), { runFailure: 'codex_search_missing', discardReply: true });
    }
    if (result.unverified || unclean || !reply?.trim()) {
      throw Object.assign(new Error(`${labels[provider]} did not return a checked reply.`), { lockdownUnverified: true });
    }
    let warnings = flagged();
    if (gemini) {
      // A successful runCli result comes from close, after it stops the turn's processes.
      const leaseHeld = () => {
        let active = false;
        const unwatch = watchLease?.(deadline => { active = deadline > Date.now(); });
        unwatch?.();
        return active;
      };
      const status = await keepGeminiToken(root, env.HOME, snapshot, leaseHeld, signal);
      if (status === 'rejected') {
        warnings = [...warnings, 'spar rejected a change to the Gemini sign-in file. If the next Gemini turn fails, sign in again:\n' + signIn];
      } else if (!['busy', 'stale', 'unchanged', 'updated'].includes(status)) {
        logGeminiTokenIssue(status);
      }
    }
    return { text: reply.trim(), rawText: reply, session: null, ...(checking && { model: result.model }), ...(kept && { incomplete: true }), ...(kept && limited && { limited: true }), ...(warnings.length && { warnings }) };
  } catch (error) {
    // A turn with no tools that did not end clean keeps no text, whatever stopped it.
    if (noTools) {
      error.discardReply = true;
      delete error.partialText;
    }
    if (snapshot && !error.processCleanup && geminiCopyChanged(root, snapshot.env.HOME, snapshot)) {
      // A failed turn may still have refreshed the token. Keep it under the same checks as a successful turn
      // (same account and refresh token, newer, bounded expiry, atomic private write), except after a lockdown breach.
      let status = 'rejected';
      if (!error.lockdown) {
        try { status = await keepGeminiToken(root, snapshot.env.HOME, snapshot); }
        catch { status = 'save_io'; }
      }
      if (!['updated', 'unchanged', 'stale', 'busy', 'rejected'].includes(status)) {
        logGeminiTokenIssue(status);
        onWarning?.('spar could not verify your saved Gemini sign-in. Sign in again if asked.');
      } else if (!authProblem && status !== 'updated' && status !== 'unchanged') {
        onWarning?.("Gemini's turn failed. spar kept your existing Gemini sign-in; nothing to do.");
      }
    }
    throw error;
  } finally {
    try { if (provider === 'codex') returnCodexAuth(path.join(root, 'codex')); }
    catch { onWarning?.('spar could not save a refreshed Codex sign-in. If ChatGPT asks, run codex login again.'); }
    finally {
      fs.rmSync(root, { recursive: true, force: true });
      process.off('exit', drop);
    }
  }
}

function readPasses() {
  try {
    const passes = JSON.parse(fs.readFileSync(probeFile(), 'utf8'));
    return Array.isArray(passes) ? passes : [];
  } catch { return []; }
}

// top: the repo of a code match, whose PATH the version check then runs with.
function probeStatus(provider, version, platform = process.platform, passes, web = false, top = null, recipe = recipes[provider]) {
  if (!recipe) return 'no_recipe';
  const matches = pass => pass?.passed === true && pass.provider === provider &&
    pass.platform === platform && typeof pass.recipe === 'string' && pass.recipe === recipe.id && typeof pass.version === 'string' && pass.version;
  if (passes === undefined) {
    if (provider === 'gemini' && platform === 'win32') {
      try {
        const file = probeFile();
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        if (!stat) return 'no_pass';
        if (!stat.isFile() || stat.nlink !== 1) return 'unsafe_storage';
        // Other providers share this file. Only Gemini evidence needs the Windows ACL checks.
        if (!readPasses().some(matches)) return 'no_pass';
        geminiDataDir(false);
        require('./players').privateWindowsAcl(file, false, { trustedOwner: true });
      } catch { return 'unsafe_storage'; }
    }
    passes = readPasses();
  }
  const matching = passes.filter(matches);
  if (!matching.length) return 'no_pass';
  if (version === undefined) {
    try { version = cliVersion(recipe.bin, { throwIfBusy: provider === 'gemini', throwIfTimeout: true, top }); }
    catch (error) {
      if (error.agyBusy) return 'busy';
      if (error.code === 'ETIMEDOUT') return 'version_timeout';
      throw error;
    }
  }
  if (!version) return 'no_version';
  const current = matching.find(pass => pass.version === version);
  if (current) {
    // Earlier recipe 6 passes required a successful search.
    if (provider === 'codex' && ('web_off' in current || 'web_on' in current)) {
      if (current.web_off !== true) return 'no_pass';
      if (web && current.web_on !== true) return 'web_unsupported';
    }
    return 'current';
  }
  return recipe.allowVersionDrift ? 'stale_allowed' : 'stale';
}

// A turn or plan with no tools asks for a pass for this very version, and starts no probe of its own.
const toolless = new AsyncLocalStorage();
const withoutProbes = fn => toolless.run(true, fn);

// onBusy is told when a refusal is temporary: agy is busy or too slow to report its version.
function connectorRefusal(id, web = false, top = null, use, onBusy = () => {}) {
  if (/^grok(?![a-z0-9])/.test(id)) return require('./grok').connectorRefusal();
  const busy = message => { onBusy(); return message; };
  use ??= toolless.getStore() ? 'turns with no tools' : undefined;
  const provider = String(id).split('@')[0];
  if (!Object.hasOwn(labels, provider)) return null;
  const recipe = recipes[provider];
  const automatic = provider === 'gemini' && process.platform === 'darwin' && recipe?.probe === 'gemini' && typeof recipe.play === 'function';
  let version;
  if (provider === 'gemini') {
    const { agyContention, geminiBusy } = require('./agents');
    const held = agyContention();
    if (held) return busy(held.message);
    if (automatic) {
      try { version = cliVersion(recipe.bin, { throwIfBusy: true, throwIfTimeout: true, top }); }
      catch (error) {
        if (error.code === 'ETIMEDOUT') return busy(error.message);
        if (error.agyBusy) return busy((agyContention() ?? geminiBusy()).message);
        throw error;
      }
    }
  }
  let status = provider !== 'claude' && typeof recipe?.play !== 'function'
    ? 'no_recipe' : probeStatus(provider, version, process.platform, undefined, web, top);
  if (status === 'web_unsupported') return recipe.webUnsupported;
  if (status === 'busy') return busy(require('./agents').geminiBusy().message);
  if (status === 'version_timeout') onBusy();
  if (status === 'stale_allowed') {
    if (!use) return null;
    status = 'stale';
  }
  if (status === 'current') return null;
  if (provider === 'gemini' && (status === 'stale' || status === 'no_pass')) {
    return (automatic && !use && require('./connector-probe').requestGeminiProbe(version)) || geminiProbeNotice(undefined, use);
  }
  if ((provider === 'codex' || provider === 'claude') && !use && (status === 'stale' || status === 'no_pass')) {
    const notice = require('./connector-probe').requestProbe(provider, top);
    if (notice) return notice;
  }
  const detail = {
    no_recipe: 'spar could not verify this player. A lockdown probe recipe is not available yet.',
    no_pass: 'Run spar runs probe ' + provider + ' to verify this machine.',
    version_timeout: recipe?.bin + ' took too long to report its version.',
    no_version: 'spar could not read the installed CLI version.',
    unsafe_storage: 'Gemini requires a private Windows ACL on its spar data directory and lockdown pass file. Run spar runs probe gemini on this PC.',
    stale: 'Run spar runs probe ' + provider + ' for the installed CLI version.'
  };
  return labels[provider] + ' is unavailable for ' + (use ?? 'connector runs') + '. ' + detail[status];
}

// --no-tools and tools: false. The connector lock is the only lock, so a seat is held to no tools by it or not
// at all. Says why a seat cannot be, before any launch. A request-based or local player is sent no tools.
function noToolsRefusal(agent, top = null) {
  // Before any pass is read: a probe pass for Grok never makes it a player with no tools.
  if (/^grok(?![a-z0-9])/.test(agent.id)) {
    return 'Grok cannot be held to no tools (its web search cannot be switched off and its other tools are not proven off), ' +
      'so use another player, or run without --no-tools or tools: false.';
  }
  if (agent.id === 'openrouter') {
    return require('./openrouter').alwaysSearches(agent.model)
      ? `Turn with no tools refused: OpenRouter's ${agent.model} can search the web on its own, so choose a model without search.` : null;
  }
  if (agent.api || agent.kind === 'local') return null;
  const provider = agent.id.split('@')[0];
  if (!Object.hasOwn(labels, provider)) return `${agent.name} cannot be held to no tools: spar has no locked launch for it.`;
  if (provider === 'claude' && require('./run').managedClaudeSources(agent.configDir).length) {
    return 'Claude cannot be held to no tools under managed Claude settings, so use another player on this computer.';
  }
  if (provider === 'codex') {
    // The locked launch gets the sign-in file and nothing else, so a keychain sign-in cannot start it.
    const folder = agent.configDir || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    if (!fs.existsSync(path.join(folder, 'auth.json'))) {
      return `Codex cannot be held to no tools without a sign-in file: set cli_auth_credentials_store to "file" and sign in to ${agent.id} again.`;
    }
  }
  const reason = connectorRefusal(agent.id, provider === 'gemini', top, 'turns with no tools');
  if (!reason) return null;
  // One sentence where the connector's message is two: the reason, then the command that repairs it.
  return (/no tools/.test(reason) ? reason : 'Turn with no tools refused: ' + reason).replace('. Run ', ': run ');
}

// Asked again directly before every launch with no tools: a later turn, a model check, a new seat. A refusal
// is final, so nothing retries it.
function requireNoTools(agent, top = null) {
  const reason = noToolsRefusal(agent, top);
  if (reason) throw Object.assign(new Error(reason), { code: 'no_tools_unavailable', runFailure: 'no_tools_unavailable', noToolsRefused: true });
}

const noToolsLine = (gemini, webOff) => !gemini ? 'No tools: conversation only'
  : 'No file, shell, connector or SPAR tools. ' + (webOff ? 'Web is off except for Gemini, which may still search.' : 'Gemini may still search the web.');

module.exports = { requireNoTools, withoutProbes, noToolsRefusal, noToolsLine, fileRule, toolRule, recipePrompt, breachKind, recordBreach, checkRetryLimit, checkModel, claudeRenewBag, claudeRenewSee, claudeRenewRead, claudeRenewBegun, claudeRenewJudge, claudeRenewHit, geminiProbeNotice, geminiWebWarning, geminiWebRequired, claudeConnectorPrompt, claudeTextGuard, claudeToolUse, recipes, claudeConnectorArgs, claudeConnectorCheck, probeFile, readPasses, probeStatus, connectorRefusal,
  geminiConnectorNotice, codexConnectorHome, connectorCommand, runConnectorStream, watchWebSearch, isCodexUnsupportedCodeMode, codexUsageLimit, codexImageCheck };
