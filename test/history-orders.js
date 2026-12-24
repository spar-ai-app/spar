'use strict';

// The orders of steps that history-header.js tries, shared between the quarantine-orders parts.
const assert = require('node:assert/strict');

const ORDER_SHARES = 3;

const orders = steps => steps.length ? steps.flatMap((step, index) =>
  orders(steps.filter((_, other) => other !== index)).map(rest => [step, ...rest])) : [[]];

// Every order of a move, the renames (one account takes the old name of the first), a local write and a
// new save by the first app. Try every upgrade position and no upgrade.
// All orders with syncIn and renameOne too would be 12960. For these two a fixed rule picks the orders:
// start the list at each step in turn, and read it forwards and backwards.
function orderCases() {
  const actions = ['move', 'rename', 'publish', 'save'];
  const turns = steps => steps.flatMap((_, at) => {
    const turned = [...steps.slice(at), ...steps.slice(0, at)];
    return [turned, [...turned].reverse()];
  });
  const cases = [...orders(actions), ...orders([...actions, 'upgrade']),
    ...turns([...actions, 'syncIn', 'renameOne']), ...turns([...actions, 'upgrade', 'syncIn', 'renameOne'])];
  // A newer piece exists only when the move or upgrade came before the save.
  for (const order of cases.slice()) {
    const save = order.indexOf('save');
    if (!order.slice(0, save).some(step => step === 'move' || step === 'upgrade')) continue;
    for (let at = save + 1; at < order.length; at++) {
      cases.push([...order.slice(0, at), 'remove', ...order.slice(at)]);
    }
  }
  // Every pair of steps runs in both orders. Only a remove before the save cannot be.
  const names = [...actions, 'upgrade', 'syncIn', 'renameOne', 'remove'];
  for (const one of names) {
    for (const two of names) {
      if (one === two || (one === 'remove' && two === 'save')) continue;
      assert.ok(cases.some(order => order.includes(one) && order.indexOf(one) < order.indexOf(two)), `${one} before ${two}`);
    }
  }
  return cases;
}

// Every third order, so each share has long and short orders.
const orderShare = share => orderCases().filter((_, index) => index % ORDER_SHARES === share);

module.exports = { ORDER_SHARES, orderCases, orderShare };
