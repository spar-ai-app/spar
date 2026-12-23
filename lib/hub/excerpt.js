'use strict';

const MARK = '[redacted]';
// Stands in for the ellipsis in an excerpt SQLite cuts. A private-use character archived text will not hold.
const CUT = '';

// Where a range of the original text sits in its redacted form. Redaction only swaps spans for the mark,
// so the pieces between marks appear in the original in the same order. Null when they do not line up.
function redactedRange(original, redacted, start, end) {
  // Marks side by side stand for one stretch of the original: nothing between them says where each began.
  const marks = redacted.match(/(?:\[redacted\])+/g) ?? [];
  const pieces = redacted.split(/(?:\[redacted\])+/);
  let from = null, to = null, o = 0, r = 0;
  for (const [i, piece] of pieces.entries()) {
    const at = i === 0 ? 0 : i === pieces.length - 1 ? original.length - piece.length : original.indexOf(piece, o);
    if (at < o || !original.startsWith(piece, at)) return null;
    // original[o, at) became the mark that ends at r.
    if (from === null && start < at) from = r - marks[i - 1].length;
    if (from === null && start <= at + piece.length) from = r + start - at;
    if (to === null && end <= at) to = r;
    if (to === null && end <= at + piece.length) to = r + end - at;
    o = at + piece.length;
    r += piece.length + (marks[i]?.length ?? 0);
  }
  return from === null || to === null ? null : [from, Math.max(from, to)];
}

// An excerpt taken from text that was redacted whole. SQLite chose the window from the original, and a
// secret is often recognisable only by a start or an end that falls outside the window, so redacting the
// window alone is not enough. Whatever this returns is a slice of the redacted text.
function safeExcerpt(redact, content, raw) {
  const original = content == null ? '' : Buffer.from(content).toString('utf8');
  const redacted = String(redact(original));
  const window = String(raw ?? '').split(CUT).join('');
  const start = window ? original.indexOf(window) : -1;
  // A window that cannot be placed falls back to the head of the redacted text, at the window's size.
  const [from, to] = (start < 0 ? null : redactedRange(original, redacted, start, start + window.length)) ??
    [0, Math.min(redacted.length, window.length || 200)];
  return redacted.slice(from, to).replace(/[\uD800-\uDBFF]$/, '');
}

module.exports = { safeExcerpt };
