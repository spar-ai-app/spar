'use strict';
// The outcome of one player alone (spar --solo) as an object ready for JSON. Nothing is read or written here.
const { soloExit } = require('./solo-result');

const causes = new Map(Object.entries(soloExit).map(([cause, code]) => [code, cause]));

const trimmed = value => (typeof value === 'string' ? value.trim() : '') || null;

// exitCode is the final exit code of the turn. It alone decides complete and cause.
// model is what the player reported, so it stays null when nothing was reported.
function soloJson({ answer, player, model, exitCode }) {
  const complete = exitCode === 0;
  return {
    answer: typeof answer === 'string' ? answer : '',
    player: trimmed(player),
    model: trimmed(model),
    complete,
    cause: complete ? null : causes.get(exitCode) ?? 'other',
  };
}

module.exports = { soloJson };
