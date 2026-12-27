'use strict';

// Turn a local player's health check and slot state into plain status text for people.
function describe(agent, check, standing = agent.standing?.()) {
  if (!check?.ok) return { state: 'unavailable', text: check?.message ?? '' };
  const status = standing ?? {};
  if (status.stuck) {
    const minutes = Number.isFinite(status.failed_at)
      ? Math.max(0, Math.floor((Date.now() - status.failed_at) / 60_000))
      : 0;
    return {
      state: 'stuck',
      text: `may be stuck: its last ${status.failures} turns got no answer at all, the last one ${minutes} min ago. Check or restart the model on its computer.`,
    };
  }
  const { playing, waiting = 0 } = status;
  if (playing || waiting > 0) {
    let text;
    if (playing === 'writing') text = 'busy, writing';
    else if (playing) text = 'busy, started, no byte yet';
    else text = `busy, ${waiting} waiting in line`;
    if (playing && waiting > 0) text += `, ${waiting} waiting in line`;
    if (check.slow) text = 'answers slowly, ' + text;
    return { state: 'busy', text };
  }
  if (check.slow) return { state: 'slow', text: 'answers slowly' };
  return { state: 'ready', text: 'ready' };
}

module.exports = { describe };
