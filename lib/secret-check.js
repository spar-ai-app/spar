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
  return `This was not sent to ${player}: ${why}. ${out}${found.some(part => part.recall) ? ', turn recall off' : ''}${placed.length && out === 'Take it out' ? ', move it to another folder' : ''}, or ${way}.`;
}

// A file name in a message, without what looks like a password or key in it.
const shownName = name => require('./api-keys').localRedactor()(require('./hub/redact').redactor()(name)).replace(/[\x00-\x1f\x7f-\x9f]/g, '?');

function refuseSecrets(...args) {
  const refusal = secretRefusal(...args);
  if (refusal) throw new Error(refusal);
}

module.exports = { secretName, placesOf, heldBack, shownName, secretRefusal, refuseSecrets };
