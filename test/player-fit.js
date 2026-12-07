'use strict';
const assert = require('assert');
const { fable, fableFit } = require('../lib/hub/player-fit');

module.exports = function testPlayerFit(ok) {
  {
    for (const task of ['Review this PR for bugs', 'Check whether the cache is safe', 'Prove the merge is correct',
      'Write the architecture for sync', 'Make a plan for the launch']) assert.ok(fableFit(task).score > 0, task);
    for (const task of ['Fix the health check endpoint', 'Implement the pricing plans page', 'Update the design tokens',
      'Implement pagination', 'Write a poem']) assert.equal(fableFit(task).score, 0, task);
    assert.equal(fable, 'anthropic:claude-fable-5-2');
    ok('Fable fits reviews, checks, proofs and design, not everyday tasks that share a word');
  }
};
