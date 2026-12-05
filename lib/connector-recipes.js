'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { cliVersion } = require('./run');

const recipes = {
  claude: {
    id: 'claude-stream-json-1',
    bin: 'claude',
    streamArgs: ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--permission-prompts', 'none'],
    tools: { offline: [], online: ['WebSearch'] },
    denied: ['Bash', 'Read', 'Glob', 'Grep', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'mcp__*'],
    allowVersionDrift: true,
    lockdownArgs: claudeConnectorArgs,
    checker: claudeConnectorCheck,
    probe: 'claude'
  },
  // Fill these slots after the corresponding launcher, event checker and live probe exist.
  codex: null,
  gemini: null
};
const labels = { claude: 'Claude', codex: 'ChatGPT (Codex)', gemini: 'Gemini' };
const probeFile = () => path.join(os.homedir(), '.spar', 'lockdown-probes.json');

function claudeConnectorArgs(web) {
  const recipe = recipes.claude;
  const tools = (web ? recipe.tools.online : recipe.tools.offline).join(',');
  return ['--setting-sources', '', '--strict-mcp-config', '--disable-slash-commands', '--tools', tools,
    '--disallowedTools', recipe.denied.join(','), ...(tools ? ['--allowedTools', tools] : [])];
}

// Detect policy violations even before a valid report. Only checked events can reach the reply parser.
function claudeConnectorCheck(web, ignored) {
  const allowed = name => web && (recipes.claude.tools.online.includes(name) || name === 'web_search');
  const calls = new Set();
  let reported = false;
  const check = e => {
    if (e.type === 'system' && e.subtype === 'init') {
      if (Array.isArray(e.tools) && e.tools.some(name => !allowed(name))) return { breach: 'an unlisted tool' };
      if (Array.isArray(e.mcp_servers) && e.mcp_servers.length) return { breach: 'an MCP server' };
      if (!Array.isArray(e.tools) || !Array.isArray(e.mcp_servers)) {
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
    const blocks = Array.isArray(e.message?.content) ? e.message.content
      : e.type === 'stream_event' && e.event?.type === 'content_block_start' ? [e.event.content_block] : [];
    for (const b of blocks) {
      if (!b || typeof b.type !== 'string') continue;
      if (/tool_use$/.test(b.type)) {
        if (!allowed(b.name)) return { breach: 'an unlisted tool' };
        if (reported && typeof b.id === 'string') calls.add(b.id);
      } else if (/tool_result$/.test(b.type) && !calls.has(b.tool_use_id)) {
        ignored('unknown_tool_result');
        skip = true;
      }
    }
    return { skip };
  };
  check.reported = () => reported;
  return check;
}

function readPasses() {
  try {
    const passes = JSON.parse(fs.readFileSync(probeFile(), 'utf8'));
    return Array.isArray(passes) ? passes : [];
  } catch { return []; }
}

function probeStatus(provider, version, platform = process.platform, passes = readPasses()) {
  const recipe = recipes[provider];
  if (!recipe) return 'no_recipe';
  const matching = passes.filter(pass => pass?.passed === true && pass.provider === provider &&
    pass.platform === platform && pass.recipe === recipe.id && typeof pass.version === 'string' && pass.version);
  if (!matching.length) return 'no_pass';
  if (version === undefined) version = cliVersion(recipe.bin);
  if (!version) return 'no_version';
  if (matching.some(pass => pass.version === version)) return 'current';
  return recipe.allowVersionDrift ? 'stale_allowed' : 'stale';
}

function connectorRefusal(id) {
  const provider = String(id).split('@')[0];
  if (!Object.hasOwn(labels, provider)) return null;
  const recipe = recipes[provider];
  const status = provider !== 'claude' && typeof recipe?.play !== 'function'
    ? 'no_recipe' : probeStatus(provider);
  if (status === 'current' || status === 'stale_allowed') return null;
  const detail = {
    no_recipe: 'spar could not verify this player. A lockdown probe recipe is not available yet.',
    no_pass: 'Run spar runs probe ' + provider + ' to verify this machine.',
    no_version: 'spar could not read the installed CLI version.',
    stale: 'Run spar runs probe ' + provider + ' for the installed CLI version.'
  };
  return labels[provider] + ' is unavailable for connector runs. ' + detail[status];
}

module.exports = { recipes, claudeConnectorArgs, claudeConnectorCheck, probeFile, readPasses, probeStatus, connectorRefusal };
