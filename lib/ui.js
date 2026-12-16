'use strict';
// The fun part: a little pong court in your terminal. Everything here goes to stderr,
// so `spar "..." > answer.md` captures only the final answer.
const readline = require('readline');
const anim = require('./pong-anim');
const { formatDeadline } = require('./run');

const out = process.stderr;
const TTY = !!out.isTTY;
const COLOR = TTY && !process.env.NO_COLOR;
const esc = code => s => (COLOR ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const c = {
  bold: esc('1'), dim: esc('2'), italic: esc('3'),
  orange: esc('38;5;209'), green: esc('38;5;42'), purple: esc('38;5;141'), blue: esc('38;5;75'), yellow: esc('38;5;221'), red: esc('38;5;203'), grey: esc('38;5;245'),
};
const paint = (agent, s) => (c[agent.color] || (x => x))(s);

const driver = anim.createRally({ out });
const say = (s = '') => driver.say(s);
const rally = (agent, fromLeft = true, opts) => driver.rally(agent, fromLeft, opts);
const flourish = (kind, opts) => driver.flourish(kind, opts);

function banner(left, right, opts) {
  say();
  say(`  ${c.bold('SPAR')} ${c.dim('· one ball, no mercy')}`);
  const deadline = opts.deadlineSeconds ? c.dim(` · ${formatDeadline(opts.deadlineSeconds)}/turn`) : '';
  say(`  ${paint(left, '▌ ' + left.name)}  ${c.dim('vs')}  ${paint(right, right.name + ' ▐')}   ${c.dim(opts.code ? 'code match' : 'match')}${opts.web ? c.dim(' · web on') : ''}${deadline}`);
  say();
}

const LINES = {
  serve: ['{a} serves.', '{a} opens the rally.', '{a} steps up to the line.'],
  revise: ['{a} found {n} hole{s}. Point {a}.', '{a} returns with topspin: {n} fix{es}. Point {a}.', '{a} isn\'t having it. Point {a}.'],
  revisePlain: ['{a} sends it back with changes. Point {a}.', '{a} returns it, improved. Point {a}.'],
  concede: ['{a} accepts the answer.'],
  pass: ['{a} can\'t find a hole. Point {b}.', '{a} nods. That one stands. Point {b}.', '{a} lets it through. Game.'],
};
const pick = arr => arr[Math.floor(Math.random() * arr.length)];
function line(kind, vars) {
  return pick(LINES[kind]).replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? '');
}

function turnCard(agent, n, parsed, secs, steps = []) {
  say(`  ${paint(agent, '●')} ${c.bold(agent.name)} ${c.dim(`· turn ${n} · ${secs}s`)}`);
  if (steps.length) say(`    ${c.dim('↳ ' + [...new Set(steps)].slice(0, 4).join(', ') + (steps.length > 4 ? ` +${steps.length - 4} more` : ''))}`);
  const body = (parsed.notes || '').split('\n').filter(l => l.trim()).slice(0, 12);
  for (const l of body) say(`    ${c.grey(l.length > 110 ? l.slice(0, 107) + '…' : l)}`);
  if (parsed.answer) say(`    ${c.dim(`↳ new version · ${words(parsed.answer)} words`)}`);
}

function score(left, right, pts) {
  say(`  ${c.dim('score')}  ${paint(left, left.name)} ${c.bold(pts.left)} ${c.dim('·')} ${c.bold(pts.right)} ${paint(right, right.name)}`);
  say();
}

const words = s => (String(s).trim().match(/\S+/g) || []).length;

// The end of input (Ctrl-D, or a pipe that ran dry) is no answer, like Ctrl-C. Left unanswered,
// the question would end spar silently in the middle of a match.
function ask(q) {
  if (process.stdin.readableEnded) return Promise.resolve(null);
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: out });
    rl.question(q, a => { resolve(a); rl.close(); });
    rl.on('SIGINT', () => { rl.close(); resolve(null); });
    rl.on('close', () => resolve(null));
  });
}

module.exports = {
  c, paint, say, banner, rally, flourish, line, turnCard, score, ask, TTY, words,
  frame: anim.frame,
  courtFrame: anim.courtFrame,
  detectCaps: anim.detectCaps,
  createRally: anim.createRally,
  displayWidth: anim.displayWidth,
  truncateWidth: anim.truncateWidth,
  stripAnsi: anim.stripAnsi,
  CYCLES: anim.CYCLES,
};
