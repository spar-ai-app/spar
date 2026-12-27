'use strict';
// How a turn of one player alone (spar --solo, connector solo: true) ended without a complete answer.
// The cause comes from error codes and flags only, never from the text of a message.

// Exit codes of spar --solo. 0 is a complete answer and 2 a wrong command. Matches without --solo use
// none of 40 to 44, and neither do signals (above 128) or a shell that cannot start a command (126, 127).
const soloExit = { limit: 40, sign_in: 41, unavailable: 42, cut_off: 43, history: 44, other: 1 };

const causes = new Map(Object.entries({
  limit: ['usage_limit', 'weekly_cap', 'paid_overage', 'api_budget_unavailable'],
  sign_in: ['signed_out', 'sign_in_required', 'sign_in_renewing', 'openrouter_key_missing', 'local_auth'],
  unavailable: ['missing_cli', 'unresolvable_cli', 'cli_in_writable_location', 'model_unavailable', 'openrouter_model_unknown',
    'busy', 'local_unreachable', 'local_slot_timeout', 'local_queue', 'no_tools_unavailable'],
  cut_off: ['local_length'],
  history: ['history_not_off'],
}).flatMap(([cause, codes]) => codes.map(code => [code, cause])));

// reason: an error, or a refusal code such as signed_out:claude.
function soloCause(reason) {
  if (typeof reason === 'string') return causes.get(reason.split(':')[0]) ?? 'other';
  if (!reason) return 'other';
  if (reason.keyProblem || reason.signedOut || reason.noKey) return 'sign_in';
  if (reason.overage || reason.usageLimit) return 'limit';
  if (reason.unknownPlayer || reason.missingProfile || reason.missing || reason.modelRefusal || reason.agyBusy) return 'unavailable';
  return causes.get(reason.runFailure) ?? causes.get(reason.code) ?? (reason.budgetUnavailable ? 'limit' : 'other');
}

// The cause of a turn that failed. Text that came first makes it cut off, but a limit or a paid stop stays one.
function failureCause(reason, hasText) {
  const cause = soloCause(reason);
  return hasText && cause !== 'limit' ? 'cut_off' : cause;
}

// Why a player would keep its own copy of the conversation although history is off, or nothing when it
// keeps none. Only the CLI's help is read, so nothing is sent. API and local players store nothing here. Cursor
// writes its copy in the private home of the turn (lib/grok.js), which spar deletes when the turn ends.
// With no tools Gemini runs in a home of its own that spar removes after the turn, so it keeps no copy.
// Without that option, one player alone takes the same private home, which needs a current probe pass.
// onBusy is told when the reason is temporary, so a retry may work and it is not a history refusal.
async function historyProblem(agent, { noTools = false, onBusy } = {}) {
  if (agent.api || agent.kind === 'local' || agent.id === 'grok' || (noTools && agent.bin === 'agy')) return;
  if (agent.bin === 'agy') {
    // Naming the use stops the automatic probe, which would send prompts.
    let busy = false;
    const reason = require('./connector-recipes').connectorRefusal('gemini', true, null, 'turns with no history', () => { busy = true; });
    if (!reason) return;
    if (!busy) return `--no-history cannot be kept for ${agent.name} without its private home. ${reason} Nothing was sent.`;
    onBusy?.();
    return `${reason} Nothing was sent.`;
  }
  const { runCli, agentEnv } = require('./run');
  const [args, flag] = { claude: [['--help'], '--no-session-persistence'], codex: [['exec', '--help'], '--ephemeral'] }[agent.bin] ?? [];
  if (!flag) return `${agent.name} always keeps its own copy of a conversation, so --no-history cannot be kept. Nothing was sent.`;
  const config = agent.configDir && { [agent.bin === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME']: agent.configDir };
  const help = await runCli(agent.bin, args, { env: agentEnv(false, null, config), timeoutMs: 10_000, info: true }).catch(() => null);
  // Codex also mentions --ephemeral in the description of --trust.
  if (help?.code === 0 && help.stdout.split('\n').some(line => line.trim().split(/\s+/, 1)[0] === flag)) return;
  return `${agent.name} on this computer has no ${flag} option, so --no-history cannot be kept. Update it with: ${agent.install}. Nothing was sent.`;
}

module.exports = { soloExit, soloCause, failureCause, historyProblem };
