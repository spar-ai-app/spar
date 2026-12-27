'use strict';

function templateHeader(name, value) {
  if (typeof name !== 'string' || typeof value !== 'string') return false;
  if (value.length > 2000 || value.indexOf('${') === -1) return false;
  if (value.indexOf('\n') !== -1 || value.indexOf('\r') !== -1) return false;

  let s = value;
  while (s.charAt(0) === ' ') s = s.slice(1);
  while (s.charAt(s.length - 1) === ' ') s = s.slice(0, -1);

  let endQuote = null;
  const last1 = s.charAt(s.length - 1);
  if (last1 === ',' || last1 === ';' || last1 === ')') s = s.slice(0, -1);
  const last2 = s.charAt(s.length - 1);
  if (last2 === '"' || last2 === "'" || last2 === '`') { endQuote = last2; s = s.slice(0, -1); }
  if (s.slice(-4) === '\\r\\n') s = s.slice(0, -4);
  else if (s.slice(-2) === '\\n') s = s.slice(0, -2);
  while (s.charAt(s.length - 1) === ' ') s = s.slice(0, -1);
  if (endQuote !== null && s.charAt(0) === endQuote) s = s.slice(1);
  while (s.charAt(0) === ' ') s = s.slice(1);
  if (s.length === 0) return false;

  const lname = name.toLowerCase();
  let text = s;
  let pos = 0;
  const literalSegments = [];

  function peek() { return text.charAt(pos); }
  function eat(word) {
    if (text.slice(pos, pos + word.length) === word) { pos += word.length; return true; }
    return false;
  }
  function eatCI(word) {
    if (text.slice(pos, pos + word.length).toLowerCase() === word.toLowerCase()) { pos += word.length; return true; }
    return false;
  }
  function isIdentStart(c) { return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c === '_' || c === '$'; }
  function isIdentChar(c) { return isIdentStart(c) || (c >= '0' && c <= '9'); }
  function isDigit(c) { return c >= '0' && c <= '9'; }

  function ident() {
    if (!isIdentStart(peek())) return false;
    let total = 0;
    let inDigit = false;
    let digitGroupSeen = false;
    let digits = 0;
    while (isIdentChar(peek())) {
      if (isDigit(peek())) {
        if (!inDigit) {
          if (digitGroupSeen) return false;
          digitGroupSeen = true;
          inDigit = true;
          digits = 0;
        }
        digits++;
        if (digits > 4) return false;
        pos++;
      } else {
        inDigit = false;
        if (total >= 32) return false;
        total++;
        pos++;
      }
    }
    return total > 0;
  }

  function chain(depth) {
    if (!ident()) return false;
    let links = 0;
    while (links < 8) {
      if (text.startsWith('?.(', pos)) {
        if (depth > 1) return false;
        pos += 3; links++;
        if (!args(depth + 1)) return false;
      } else if (text.startsWith('?.', pos)) {
        pos += 2; links++;
        if (!ident()) return false;
      } else if (peek() === '.') {
        pos++; links++;
        if (!ident()) return false;
      } else if (peek() === '(') {
        if (depth > 1) return false;
        pos++; links++;
        if (!args(depth + 1)) return false;
      } else break;
    }
    return true;
  }

  function args(depth) {
    if (peek() === ')') { pos++; return true; }
    for (let i = 0; i < 4; i++) {
      if (!chain(depth)) return false;
      if (peek() === ')') { pos++; return true; }
      if (peek() !== ',') return false;
      pos++;
      if (peek() === ' ') pos++;
      if (i === 3) return false;
    }
    return false;
  }

  function expr() {
    if (text.startsWith('await ', pos)) pos += 6;
    if (!chain(0)) return false;
    for (let i = 0; i < 2; i++) {
      if (peek() !== ' ') break;
      const save = pos;
      pos++;
      const op = peek();
      if (op !== '*' && op !== '/') { pos = save; break; }
      pos++;
      if (peek() !== ' ') { pos = save; break; }
      pos++;
      if (isDigit(peek())) {
        let n = 0;
        while (isDigit(peek())) { pos++; n++; }
        if (n < 1 || n > 6) return false;
      } else if (!chain(0)) return false;
    }
    return true;
  }

  function placeholder() {
    const start = pos;
    if (!eat('${')) return false;
    const contentStart = pos;
    if (peek() === ' ') pos++;
    if (!expr()) return false;
    if (peek() === ' ') pos++;
    if (!eat('}')) return false;
    if (pos - 1 - contentStart > 120) return false;
    return true;
  }

  function phs() {
    if (!placeholder()) return false;
    let count = 1;
    while (peek() === '.') {
      pos++;
      if (!placeholder()) return false;
      count++;
      if (count > 8) return false;
    }
    return true;
  }

  function cname() {
    let literalCount = 0;
    let any = false;
    let segment = '';
    function flush() {
      if (segment.length) { literalSegments.push(segment); segment = ''; }
    }
    while (true) {
      const c = peek();
      if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c === '_' || c === '-') {
        segment += c; pos++; literalCount++; any = true;
        if (literalCount > 24) return false;
      } else if (text.startsWith('${', pos)) {
        flush();
        if (!placeholder()) return false;
        any = true;
      } else break;
    }
    flush();
    return any;
  }

  function spaces(min, max) {
    let n = 0;
    while (peek() === ' ') { pos++; n++; }
    if (n < min || (max !== null && n > max)) return false;
    return true;
  }

  function attribute(maxAgeDigits, seen) {
    const save = pos;
    if (eatCI('Path=')) {
      if (seen.has('path')) { pos = save; return null; }
      if (peek() === '/' && (pos + 1 >= text.length || text.charAt(pos + 1) === ';')) {
        pos++;
        if (peek() !== '' && peek() !== ';') { pos = save; return null; }
        seen.add('path');
        return 'Path=/';
      }
      if (peek() === '$') {
        if (!placeholder()) { pos = save; return null; }
        if (peek() !== '' && peek() !== ';') { pos = save; return null; }
        seen.add('path');
        return 'Path=PH';
      }
      pos = save; return null;
    }
    if (eatCI('Domain=')) {
      if (seen.has('domain')) { pos = save; return null; }
      if (peek() === '$' && placeholder()) {
        if (peek() !== '' && peek() !== ';') { pos = save; return null; }
        seen.add('domain');
        return 'Domain=PH';
      }
      pos = save; return null;
    }
    if (eatCI('Expires=')) {
      if (seen.has('expires')) { pos = save; return null; }
      if (peek() === '$' && placeholder()) {
        if (peek() !== '' && peek() !== ';') { pos = save; return null; }
        seen.add('expires');
        return 'Expires=PH';
      }
      pos = save; return null;
    }
    if (eatCI('Max-Age=')) {
      if (seen.has('max-age')) { pos = save; return null; }
      if (peek() === '$') {
        if (!placeholder()) { pos = save; return null; }
        if (peek() !== '' && peek() !== ';') { pos = save; return null; }
        seen.add('max-age');
        return 'Max-Age=PH';
      }
      if (isDigit(peek())) {
        let n = 0;
        while (isDigit(peek())) { pos++; n++; }
        if (n >= 1 && n <= maxAgeDigits) {
          if (peek() !== '' && peek() !== ';') { pos = save; return null; }
          seen.add('max-age');
          return 'Max-Age=digits';
        }
      }
      pos = save; return null;
    }
    if (eatCI('SameSite=')) {
      if (seen.has('samesite')) { pos = save; return null; }
      const rest = text.slice(pos);
      const vals = ['Lax', 'Strict', 'None'];
      for (const v of vals) {
        if (rest.slice(0, v.length).toLowerCase() === v.toLowerCase()) {
          const after = rest.charAt(v.length);
          if (after === '' || after === ';') {
            pos += v.length;
            seen.add('samesite');
            return 'SameSite=' + v;
          }
        }
      }
      pos = save; return null;
    }
    for (const flag of ['HttpOnly', 'Secure', 'Partitioned']) {
      const key = flag.toLowerCase();
      if (seen.has(key)) continue;
      const save2 = pos;
      if (eatCI(flag)) {
        const after = peek();
        if (after === '' || after === ';') {
          seen.add(key);
          return flag;
        }
        pos = save2;
      }
    }
    return null;
  }

  function parseAuthorization() {
    const schemes = ['Bearer', 'Basic', 'Token', 'Digest', 'ApiKey', 'Negotiate', 'NTLM'];
    for (const sc of schemes) {
      const save = pos;
      if (eatCI(sc)) {
        if (!spaces(1, null)) return false;
        if (!phs()) return false;
        return pos === text.length;
      }
      pos = save;
    }
    if (text.startsWith('${', pos)) {
      const save = pos;
      const saveSegs = literalSegments.length;
      if (placeholder()) {
        if (peek() === ' ') {
          if (!spaces(1, null)) return false;
          if (!phs()) return false;
          return pos === text.length;
        }
      }
      pos = save;
      literalSegments.length = saveSegs;
    }
    const segSave = literalSegments.length;
    if (!phs()) return false;
    if (literalSegments.length !== segSave) return false;
    return pos === text.length;
  }

  function parseCookie() {
    if (!cname()) return false;
    if (!eat('=')) return false;
    if (!phs()) return false;
    if (pos === text.length) return true;
    if (peek() !== ';') return false;
    const attrs = [];
    const seen = new Set();
    let count = 0;
    while (peek() === ';') {
      pos++;
      if (!spaces(0, null)) return false;
      const a = attribute(7, seen);
      if (!a) return false;
      attrs.push(a);
      count++;
      if (count > 8) return false;
    }
    return pos === text.length && (attrs.indexOf('Path=/') !== -1 || attrs.indexOf('HttpOnly') !== -1);
  }

  function parseSetCookie() {
    const save = pos;
    const saveLen = typeof literalSegments !== 'undefined' ? literalSegments.length : 0;
    if (phs() && pos === text.length) return true;
    pos = save;
    if (typeof literalSegments !== 'undefined') literalSegments.length = saveLen;
    if (!cname()) return false;
    if (!eat('=')) return false;
    if (text.startsWith('${', pos)) { if (!phs()) return false; }
    const seen = new Set();
    let count = 0;
    while (peek() === ';') {
      pos++;
      if (!spaces(0, null)) return false;
      if (!attribute(9, seen)) return false;
      count++;
      if (count > 8) return false;
    }
    return pos === text.length;
  }

  function parseCookieGeneric() {
    let items = 0;
    while (true) {
      items++;
      if (items > 8) return false;
      const save = pos;
      const saveSegs = literalSegments.length;
      if (cname() && eat('=')) {
        const phsSaveSegs = literalSegments.length;
        if (!phs()) return false;
        if (literalSegments.length !== phsSaveSegs) return false;
      } else {
        pos = save;
        literalSegments.length = saveSegs;
        const phsSaveSegs = literalSegments.length;
        if (!phs()) return false;
        if (literalSegments.length !== phsSaveSegs) return false;
      }
      if (pos === text.length) return true;
      if (peek() !== ';') return false;
      pos++;
      if (!spaces(0, null)) return false;
    }
  }

  let ok = false;
  if (lname === 'authorization' || lname === 'proxy-authorization') ok = parseAuthorization();
  else if (lname === 'cookie') {
    ok = parseCookieGeneric();
    if (!ok) { pos = 0; literalSegments.length = 0; ok = parseCookie(); }
  }
  else if (lname === 'set-cookie') ok = parseSetCookie();
  else return false;
  if (!ok || pos !== text.length) return false;

  const free = new Set('sid sess session id token csrf xsrf auth access refresh user app name host secure key jwt state nonce lang locale theme remember me device cart consent sso oauth login'.split(' '));
  let total = 0;
  for (const seg of literalSegments) {
    const runs = seg.split(/[_-]+/);
    for (const run of runs) {
      if (!run) continue;
      const parts = run.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+/g) || [];
      for (const p of parts) if (!free.has(p.toLowerCase())) total += p.length;
    }
  }
  return total <= 10;
}

module.exports = { templateHeader };
