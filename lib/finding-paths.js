'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const outside = '<path outside repo>';

// The checkout is canonical. Resolve aliases of its directory even when the
// referenced file has been removed or has not been written yet.
function resolveFile(file) {
  let dir = file;
  while (true) {
    try { return path.join(fs.realpathSync.native(dir), path.relative(dir, file)); }
    catch {
      const parent = path.dirname(dir);
      if (parent === dir) return file;
      dir = parent;
    }
  }
}

function relativeFile(top, file) {
  if (!top) return;
  const share = /^[\\/]{2}[^\\/]+[\\/]+[^\\/]/;
  const windowsTop = /^[a-z]:[\\/]/i.test(top) || share.test(top);
  const unc = windowsTop && share.test(file);
  const windows = unc || /^[a-z]:\//i.test(file);
  if (windows !== windowsTop) return;
  const paths = windows ? path.win32 : path.posix;
  const inside = target => {
    const rel = paths.relative(top, target);
    if (paths.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + paths.sep)) return;
    return rel.split(paths.sep).join('/') || '.';
  };
  const normalized = paths.normalize(file);
  // A share outside the repo is never looked up, so text from a model cannot make spar contact a server.
  if (unc && !inside(normalized)) return;
  return inside(paths === path ? resolveFile(normalized) : normalized);
}

function localFile(top, raw) {
  let file = raw;
  try { file = decodeURIComponent(raw); } catch { /* Still redact malformed home paths. */ }
  const uri = /^file:\/\//i.test(file);
  // Forward slashes count only for a Windows repo. Elsewhere // starts comments and web addresses.
  const windowsTop = /^(?:[a-z]:|[\\/]{2}[^\\/]+)[\\/]/i.test(top ?? '');
  const share = /^\\\\[^\s\\/]+[\\/]+[^\\/]/.test(file) || (windowsTop && /^\/\/[^\s\\/]+\/+[^\\/]/.test(file));
  file = file.replace(/^file:\/\/(?:localhost)?/i, '');
  file = file.replace(/\\/g, '/').replace(/^\/(?=[a-z]:\/)/i, '');
  const anchor = /(?:#L|:)(\d+)(?::\d+)?$/i.exec(file);
  if (anchor) file = file.slice(0, anchor.index);
  if (!uri && !/^[a-z]:\/|^\//i.test(file)) file = top + '/' + file;
  if (/^(?:[a-z]:)?\//i.test(file) && !/[\x00-\x1f\x7f-\x9f\u2028\u2029|]/.test(file)) {
    const relative = relativeFile(top, file);
    if (relative) return relative + (anchor ? ':' + anchor[1] : '');
  }
  const home = os.homedir().replace(/\\/g, '/');
  // /tmp/../home/name is a home path too, so test the normalized form as well.
  const isPrivate = value => /^(?:[a-z]:)?\/+(?:users|home|root)(?:\/|$)/i.test(value) ||
    value === home || value.startsWith(home + '/');
  if (uri || share || file.startsWith(top + '/') || isPrivate(file) || isPrivate(path.posix.normalize(file))) return outside;
  return raw;
}

// Consume web URLs as a whole so their paths and query strings stay verbatim.
// Split adjacent links and local paths, preserving embedded schemes in queries.
const web = /https?:\/\/(?:(?:file|https?):\/\/|(?!\[[^\[\]\n]*\]\(|[,;:)](?:\/|[a-z]:|file:\/\/))[^\s|<>"`])+/;
const webTarget = /(?<=\]\() *https?:\/\/(?:[^\s()<>|`]|\([^()\s]*\))+(?= *\))/;
const link = /\[([^\[\]\n]*)\]\( *<?((?![\s#]|(?!file:)[a-z][\w+.-]+:)(?:[^()<>\n]|\([^()\n]*\))+)>? *\)/;
// One or two dots introduce relative paths. An ellipsis or a flag can precede an absolute path.
const boundary = /(?<![\w.])|(?<=(?:^|[^\w./\\-])(?:-[\w-]*|\.{3,}))/;
// The first branch is a Windows share, \\server\share. Escaped text such as "\\r\n" is not one.
const absolute = /\\\\(?!.[\\/].(?:["'`)\]\s]|$))(?=[^\s\\/]+[\\/][^\s\\/])|[a-z](?::|%3a)(?:[\\/]|%5c|%2f)|%2f|\//;
const uri = /file(?::|%3a)(?:\/|%2f){2}(?:(?:localhost)?\/[a-z]:)?/;
const start = new RegExp(uri.source + '|(?:' + boundary.source + ')(?:' + absolute.source + ')');
// Keep punctuation inside names, but split adjacent paths and URLs.
const body = /(?:[,;:](?!\/|[a-z]:|(?:file|https?):\/\/)|[^\s,;:|<>"'`()\[\]]|'(?=\w)| (?!(?:-[\w.-]+|\.+)\/(?:users|home|root)\b)(?=(?:[\w.-]+ )*[\w.-]+[\\/]))+/;
const token = new RegExp([webTarget.source, web.source, link.source, '(?:' + start.source + ')' + body.source].join('|'), 'gi');

function findingPaths(top, text) {
  return text.replace(token, (raw, label, target) => {
    if (/^ *https?:/i.test(raw)) return raw;
    if (target) return findingPaths(top, label) + ' (' + localFile(top, target.trim()) + ')';
    const file = raw.replace(/[.,;!?]+$/, '');
    return localFile(top, file) + raw.slice(file.length);
  });
}

module.exports = findingPaths;
