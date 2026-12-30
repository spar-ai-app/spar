'use strict';
// One pending JSON solo turn: holds the options and selection until finish writes the record.
// The collector is read at finish, and A1 decides completion from the exit code alone.
const { soloJson } = require('./solo-json');

let pending = null;

function accept(options, requestedPlayer) {
  pending = { options, requestedPlayer, player: undefined, model: null };
}

function setPlayer(id) {
  if (pending) pending.player = id;
}

function setModel(model) {
  if (pending) pending.model = model ?? null;
}

function active() {
  return pending !== null;
}

function finish(code, write) {
  if (!pending) return;
  const { options, player, requestedPlayer, model } = pending;
  pending = null;
  const result = soloJson({
    answer: options.answer?.text() ?? '',
    player: player ?? requestedPlayer,
    model,
    exitCode: code,
  });
  write(JSON.stringify(result) + '\n');
}

module.exports = { accept, setPlayer, setModel, active, finish };
