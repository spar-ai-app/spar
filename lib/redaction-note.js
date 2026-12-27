'use strict';

const { MARK } = require('./hub/redact');

const MAX_LINES = 10;

// Count redaction markers in shown answers without keeping any of their text.
function redactions(entries) {
  const found = [];
  for (const entry of entries ?? []) {
    const text = entry?.text;
    if (typeof text !== 'string' || !text.includes(MARK)) continue;
    let count = 0;
    const lines = [];
    let moreLines = false;
    const rows = text.split('\n');
    for (let i = 0; i < rows.length; i += 1) {
      let at = rows[i].indexOf(MARK);
      if (at === -1) continue;
      if (lines.length < MAX_LINES) lines.push(i + 1);
      else moreLines = true;
      while (at !== -1) {
        count += 1;
        at = rows[i].indexOf(MARK, at + MARK.length);
      }
    }
    found.push({
      ...(entry.turn != null && { turn: entry.turn }),
      ...(entry.player != null && { player: entry.player }),
      count,
      lines,
      ...(moreLines && { more_lines: true }),
    });
  }
  return found;
}

function formatLines(lines, moreLines) {
  if (moreLines) return `on lines ${lines.join(', ')} and more`;
  if (lines.length === 1) return `on line ${lines[0]}`;
  return `on lines ${lines.slice(0, -1).join(', ')} and ${lines.at(-1)}`;
}

function redactionLine(entry) {
  const parts = [];
  if (entry.turn != null) parts.push(`Turn ${entry.turn}`);
  if (entry.player != null) parts.push(entry.player);
  const prefix = parts.length ? `${parts.join(', ')}: ` : '';
  const times = entry.count === 1 ? 'once' : `${entry.count} times`;
  const where = formatLines(entry.lines, entry.more_lines);
  return `${prefix}${MARK} appears ${times}, ${where}. spar uses this marker for possible secrets, including false positives in ordinary code. The player may also have written it.`;
}

function matchEntries(log, answer) {
  if (!Array.isArray(log)) return [];
  const wanted = answer?.trim();
  let last = -1;
  if (wanted) {
    log.forEach((entry, index) => {
      if (typeof entry?.text === 'string' && entry.text.includes(wanted)) last = index;
    });
  }
  const entries = [];
  log.forEach((entry, index) => {
    if (!entry || typeof entry.text !== 'string') return;
    entries.push({ turn: entry.turn, player: entry.agent, text: index === last ? wanted : entry.text.trim() });
  });
  return entries;
}

module.exports = { redactions, redactionLine, matchEntries };
