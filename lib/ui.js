'use strict';
// The fun part: a little pong court in your terminal. Everything here goes to stderr,
// so `spar "..." > answer.md` captures only the final answer.
const readline = require('readline');
const anim = require('./pong-anim');
const { clean, controls } = require('./clean');
const { formatDeadline } = require('./run');

const out = process.stderr;
const TTY = !!out.isTTY;
const COLOR = TTY && !process.env.NO_COLOR;
// spar's own colors carry a random number until say() prints them, so other text cannot forge one.
const MARK = `\x1b[${require('crypto').randomInt(1e9, 1e10)};`;
const esc = code => s => (COLOR ? `${MARK}${code}m${s}${MARK}0m` : String(s));
const c = {
  bold: esc('1'), dim: esc('2'), italic: esc('3'),
  orange: esc('38;5;209'), green: esc('38;5;42'), purple: esc('38;5;141'), blue: esc('38;5;75'), yellow: esc('38;5;221'), red: esc('38;5;203'), grey: esc('38;5;245'),
};
const paint = (agent, s) => (c[agent.color] || (x => x))(s);

// Cards fit the smaller of 110 columns and the terminal, less the indent.
const room = (indent = 0) => Math.max(1, Math.min(110, out.columns || 110) - indent);
const oneLine = s => clean(s).replace(/\n/g, ' ');
const width = anim.displayWidth;
// Text is cut only on a terminal. A pipe or a log keeps it whole.
const cut = (s, indent) => (out.columns ? anim.truncateWidth(oneLine(s), room(indent)) : oneLine(s));
const step = (s, indent) => (out.columns ? cut(s, indent) : clean(s));

// Fits a line made of [text, style] parts, before the colors go on: cut on a terminal, continued on
// the next line in a pipe or a log.
function fit(parts) {
  let left = room(), text = '';
  for (const [part, style = String] of parts) {
    if (width(part) > left && !out.columns) return anim.wrapWidth(parts.map(([s]) => s).join(''), room());
    if (width(part) > left) return text + (left ? style(anim.truncateWidth(part, left)) : '');
    text += style(part);
    left -= width(part);
  }
  return text;
}

// Two names in the given width. A short name leaves its share to the long one.
function share(a, b, space) {
  a = oneLine(a); b = oneLine(b);
  space = Math.max(2, space);
  if (!out.columns || width(a) + width(b) <= space) return [a, b];
  const half = Math.floor(space / 2);
  const first = width(a) <= half ? width(a) : width(b) <= space - half ? space - width(b) : half;
  return [anim.truncateWidth(a, first), anim.truncateWidth(b, space - first)];
}

// Room for the names: the tail after them keeps its place while the names still get 16 columns.
const nameRoom = (fixed, tail) => {
  const space = room() - fixed;
  return space - tail >= 16 ? space - tail : space;
};

// The only escape codes that reach the terminal through say() are spar's own colors.
function safe(s, filter) {
  return String(s).split(/(\x1b\[[\d;]*m)/)
    .map((part, i) => (i % 2 ? (part.startsWith(MARK) ? '\x1b[' + part.slice(MARK.length) : '') : filter(part))).join('');
}

const driver = anim.createRally({ out });
// whole: a command or a diff. It gets no added line breaks and keeps its tabs, so it copies as it is.
const say = (s = '', whole) => driver.say(status(s, whole === true));

// Keep short messages styled. A message that needs wrapping loses its colors, so none is left open.
function status(s, whole) {
  if (whole || !out.columns) return safe(s, controls);
  const text = safe(s, clean), limit = room();
  if (text.split('\n').every(line => width(line) <= limit)) return text;
  return anim.stripAnsi(text).split('\n').map(line => anim.wrapWidth(line, limit)).join('\n');
}
const rally = (agent, fromLeft = true, opts) => driver.rally({ ...agent, name: cut(agent?.name || 'Agent', 16) }, fromLeft, opts);
const flourish = (kind, opts) => driver.flourish(kind, opts);

function banner(left, right, opts) {
  say();
  say(fit([['  '], ['SPAR', c.bold], [' '], ['· one ball, no mercy', c.dim]]));
  const tail = [['   '], [opts.code ? 'code match' : 'match', c.dim], [opts.web ? ' · web on' : '', c.dim],
    [opts.deadlineSeconds ? ` · ${formatDeadline(opts.deadlineSeconds)}/turn` : '', c.dim]];
  const [a, b] = share(left.name, right.name, nameRoom(12, width(tail.map(part => part[0]).join(''))));
  say(fit([['  '], ['▌ ' + a, s => paint(left, s)], ['  '], ['vs', c.dim], ['  '], [b + ' ▐', s => paint(right, s)], ...tail]));
  say();
}

// The score between two names, for the running score and the match report.
function scoreLine(label, left, right, pts, tail = '') {
  const [a, b] = share(left.name, right.name, nameRoom(width(label) + width(`${pts.left}${pts.right}`) + 5, width(tail)));
  return fit([[label, c.dim], [a, s => paint(left, s)], [' '], [String(pts.left), c.bold], [' '], ['·', c.dim], [' '],
    [String(pts.right), c.bold], [' '], [b, s => paint(right, s)], [tail, c.dim]]);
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
  return pick(LINES[kind]).replace(/\{(\w+)\}/g, (_, k) => clean(vars[k]));
}

function turnCard(agent, n, parsed, secs, steps = []) {
  const turn = `· turn ${n} · ${secs}s`;
  say(fit([['  '], ['●', s => paint(agent, s)], [' '], [cut(agent.name, 5 + width(turn)), c.bold], [' '], [turn, c.dim]]));
  if (steps.length) {
    const more = steps.length > 4 ? ` +${steps.length - 4} more` : '';
    const joined = '↳ ' + [...new Set(steps)].slice(0, 4).join(', ');
    say(fit([['    '], [cut(joined, 4 + width(more)) + more, c.dim]]));
  }
  const body = clean(parsed.notes || '').split('\n').filter(l => l.trim()).slice(0, 12);
  for (const l of body) say(fit([['    '], [anim.truncateWidth(l, room(4)), c.grey]]));
  if (parsed.answer) say(fit([['    '], [`↳ new version · ${words(parsed.answer)} words`, c.dim]]));
}

function score(left, right, pts) {
  say(scoreLine('  score  ', left, right, pts));
  say();
}

const words = s => (String(s).trim().match(/\S+/g) || []).length;

// The end of input (Ctrl-D, or a pipe that ran dry) is no answer, like Ctrl-C. Left unanswered,
// the question would end spar silently in the middle of a match.
function ask(q) {
  if (process.stdin.readableEnded) return Promise.resolve(null);
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: out });
    rl.question(status(q), a => { resolve(a); rl.close(); });
    rl.on('SIGINT', () => { rl.close(); resolve(null); });
    rl.on('close', () => resolve(null));
  });
}

module.exports = {
  c, paint, say, banner, rally, flourish, line, turnCard, score, scoreLine, ask, TTY, words, clean, cut, step,
  frame: anim.frame,
  courtFrame: anim.courtFrame,
  detectCaps: anim.detectCaps,
  createRally: anim.createRally,
  displayWidth: anim.displayWidth,
  truncateWidth: anim.truncateWidth,
  stripAnsi: anim.stripAnsi,
  CYCLES: anim.CYCLES,
};
