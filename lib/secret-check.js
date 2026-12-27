'use strict';
// What spar does not send to Grok, because the text leaves for Cursor and xAI: files whose name says they
// can hold a secret, and text that spar's own redaction would change. Nothing is masked and sent anyway.
// The turn stops, and the owner reads which part it was. It knows common shapes, not every secret.
const fs = require('node:fs');
const path = require('node:path');
const { privateMatchPath, sensitiveName, keyFile } = require('./hub/artifacts');

// Dotfiles that can hold a password, key or token. Others, such as .github/ or .eslintrc, are normal code.
const secretDotfile = /^\.(?:env.*|dev\.vars.*|npmrc|yarnrc.*|netrc|pypirc|pgpass|my\.cnf|htpasswd|git-credentials|gitconfig|ssh|gnupg|aws|azure|gcloud|kube|docker|dockercfg|gem|terraformrc|terraform\.d|boto|s3cfg|mcp\.json|vault.*|.*(?:token|passw|history).*|bashrc|bash_profile|zshrc|zshenv|zprofile|profile)$/i;
const secretFile = /^(?:mcp|settings\.local)\.json$/i;
// Without its dot a name is judged like any other, so .credentials.json counts too.
const undotted = part => part.replace(/^\.+(?=.)/, '');

// The part of a path that can hold a secret: one of its folders, or the file.
const secretPart = name => name.split(/[\\/]/).find((part, index, all) => secretDotfile.test(part) || secretFile.test(part) ||
  sensitiveName(undotted(part)) || (index === all.length - 1 && keyFile.test(part)));
const secretName = name => secretPart(name) !== undefined;
// Also generated folders, which are no use in a review.
const heldBack = name => secretName(name) || privateMatchPath(name.split('/').map(undotted).join('/'));

const list = parts => [...new Set(parts.map(part => part.name))].join(', ');

// Where a file is, as named and with every link followed: .aws/config shows up as plain config in a message,
// also when it was named from inside its folder or through a link.
function placesOf(file) {
  const places = [path.resolve(file)];
  try { places.push(fs.realpathSync(file)); } catch { /* A pipe has no other place. */ }
  return places;
}

const mark = '[redacted]';

function lineCounter(text) {
  const breaks = [];
  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) breaks.push(at);
  return index => {
    let lo = 0;
    let hi = breaks.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (breaks[mid] < index) lo = mid + 1;
      else hi = mid;
    }
    return 1 + lo;
  };
}

// Plain words for a redactor label, never using the secret itself.
function kindOf(label) {
  return label === 'field' ? 'value of a secret field'
    : label === 'environment' ? 'value from this environment'
    : label ? label.replace(/_/g, ' ') : 'possible secret';
}

// Line spans that redaction hid, using the places reported by the redactor directly.
function hits(text, local) {
  const { redactor } = require('./hub/redact');
  const found = [];
  const places = [];
  redactor({ hits: places })(text);
  const lineOf = lineCounter(text);
  for (const { label, start, end } of places) {
    if (start === undefined) continue;
    let last = end - 1;
    while (last > start && text[last] === '\n') last--;
    found.push({ from: lineOf(start), to: lineOf(last), kind: kindOf(label) });
  }
  const out = local(text);
  if (out !== text) {
    const before = text.split('\n');
    const afterLines = out.split('\n');
    if (before.length === afterLines.length) {
      before.forEach((line, index) => {
        if (line !== afterLines[index]) found.push({ from: index + 1, to: index + 1, kind: 'a key saved in spar' });
      });
    }
  }
  return found;
}

function sideHits(text, sign, local) {
  const lines = [];
  const map = [];
  text.split('\n').forEach((line, index) => {
    if (line[0] === sign || line[0] === ' ') {
      lines.push(line.slice(1));
      map.push(index + 1);
    }
  });
  return hits(lines.join('\n'), local).map(({ from, to, kind }) => ({ from: map[from - 1], to: map[to - 1], kind }));
}

// Line locations for one part, capped at five so a long refusal stays readable.
function where(part, local) {
  if (!part.text) return '';
  const all = part.diff
    ? [...sideHits(part.text, '+', local), ...sideHits(part.text, '-', local), ...hits(part.text, local)]
    : hits(part.text, local);
  if (part.masked) {
    part.text.split('\n').forEach((line, index) => {
      if (line.includes(mark)) all.push({ from: index + 1, to: index + 1, kind: 'already hidden' });
    });
  }
  const seen = new Set();
  const unique = all.filter(({ from, to, kind }) => {
    const key = `${from}:${to}:${kind}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  // One entry per line span, kinds kept in the order found.
  const entries = [];
  const bySpan = new Map();
  unique.forEach(({ from, to, kind }) => {
    const key = `${from}:${to}`;
    let entry = bySpan.get(key);
    if (!entry) {
      entry = { from, to, kinds: [] };
      bySpan.set(key, entry);
      entries.push(entry);
    }
    if (!entry.kinds.includes(kind)) entry.kinds.push(kind);
  });
  entries.sort((a, b) => a.from - b.from);
  if (!entries.length) return '';
  const shown = entries.slice(0, 5).map(({ from, to, kinds }) =>
    `${from === to ? `line ${from}` : `lines ${from} to ${to}`} (${kinds.join(', ')})`).join(', ');
  const extra = entries.length > 5 ? ` and ${entries.length - 5} more` : '';
  return `${part.name} ${shown}${extra}`;
}

// parts: { name, text, file, folder, places, diff, recall, masked }. masked: the text already had a password or
// key hidden on its way here. file: the name is a file name and is judged too. places: see
// placesOf. diff: also read without its + and - signs, as the file was before and after. Returns the refusal in
// plain words, or null.
function secretRefusal(player, parts, way, local = require('./api-keys').localRedactor()) {
  const stored = require('./hub/redact').redactor();
  const changed = text => stored(text) !== text || local(text) !== text;
  const side = (text, sign) => text.split('\n').filter(line => line[0] === sign || line[0] === ' ').map(line => line.slice(1)).join('\n');
  const named = parts.filter(({ name, file }) => file && secretName(name));
  const placed = parts.filter(part => !named.includes(part) && part.places?.some(secretName));
  const found = parts.filter(({ text, diff, masked }) => masked ||
    (text && (changed(text) || (diff && (changed(side(text, '+')) || changed(side(text, '-')))))));
  if (!named.length && !placed.length && !found.length) return null;
  const why = [named.length && 'by its name, ' + list(named) + ' can hold secrets',
    placed.length && 'by where it is kept (' + [...new Set(placed.map(part => local(stored(part.places.map(secretPart).find(Boolean)))))].join(', ') + '), ' + list(placed) + ' can hold secrets',
    found.length && list(found) + ' holds something that looks like a password or key'].filter(Boolean).join(', and ');
  // A project cannot be taken out of its own match.
  const out = !named.length && !found.length && placed.every(part => part.folder) ? 'Move it to another folder' : 'Take it out';
  const places = [...new Set(found.map(part => where(part, local)).filter(Boolean))];
  const detail = places.length ? ` Where: ${places.join('; ')}.` : '';
  return `This was not sent to ${player}: ${why}. ${out}${found.some(part => part.recall) ? ', turn recall off' : ''}${placed.length && out === 'Take it out' ? ', move it to another folder' : ''}, or ${way}.${detail}`;
}

// A file name in a message, without what looks like a password or key in it.
const shownName = name => require('./api-keys').localRedactor()(require('./hub/redact').redactor()(name)).replace(/[\x00-\x1f\x7f-\x9f]/g, '?');

function refuseSecrets(...args) {
  const refusal = secretRefusal(...args);
  if (refusal) throw new Error(refusal);
}

module.exports = { secretName, placesOf, heldBack, shownName, secretRefusal, refuseSecrets };
