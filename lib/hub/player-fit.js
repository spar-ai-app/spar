'use strict';

const fable = 'anthropic:claude-fable-5-2';

const fits = [
  [/\b(?:code |design |security |pr )?reviews?\b|\breview(?:ing)? (?:this|the|my|our|a)\b/i, 'the task is a review'],
  [/\baudit(?:s|ing)?\b/i, 'the task is an audit'],
  [/\b(?:verify|verifies|verifying|verification|double[- ]check|sanity[- ]check|check (?:whether|if|that))\b/i, 'the task asks for a check'],
  [/\b(?:prove|proving|proofs?)\b/i, 'the task asks for a proof'],
  [/\b(?:architecture|architectural|system design|design (?:doc|review|decision)s?|(?:make|write|draft) a plan|plan (?:out|for)|trade-?offs?)\b/i,
    'the task asks for planning or design'],
  [/\b(?:(?:hard|deep|complex|advanced|multi[- ]step)[- ]reasoning|reason (?:carefully|through)|think (?:hard|carefully))\b/i,
    'the task asks for careful reasoning']
];

// Each matched group adds one point. The first matching group explains the pick.
function fableFit(task) {
  const matches = fits.filter(([pattern]) => pattern.test(task));
  return { score: matches.length, reason: matches[0]?.[1] };
}

module.exports = { fable, fableFit };
