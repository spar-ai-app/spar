'use strict';

// Best-effort credential redaction for everything the hub stores: spar matches, imported history,
// captured sessions, and the cleanup in `spar hub redact`. Pure string work: no files, no SQLite.
//
// Stored text can hold megabytes on one line (base64 images in session files), so every loop over
// unbounded input is either one character class or has a fixed limit. V8 overflows its stack on an
// alternation repeated across megabytes, and an unbounded name scan turns quadratic.

const MARK = '[redacted]';

const credentialKey = /secret|password|passwd|passphrase|token|api[_-]?key|private[_-]?key|access[_-]?key|account[_-]?key|auth[_-]?key|credential|(?:^|[_-])pwd$/i;
// A tokenizer setting names an encoding. It is not a credential.
const tokenizer = /tokeni[sz](?:ers?|ed|ing|ation|e)?/gi;
const headerKey = /^(?:(?:proxy-)?authorization|cookie|set-cookie)$/i;
// Header values that are documentation or code, not a credential:
// "Authorization: required for every request", "Authorization: see RFC 7235", "Bearer ${token}".
const prose = /^[A-Za-z][a-z']{0,14}(?:[ ,;]+(?:[A-Za-z][a-z']{0,14}|[A-Z]{2,8}|\d{1,5})){2,}[.!?]?$/;
const placeholder = /^(?:(?:Bearer|Basic|Token|Digest|ApiKey|Negotiate|NTLM)\b[ \t]*)?(?:\$\{?[a-z_][\w.]*\}?|\{\{?[ \t]*[a-z_][\w.]*[ \t]*\}?\}|<[a-z][\w -]*>|%s)?$/i;
// Code after a header name: "Authorization: getAuthHeader(req),", "Cookie: req.headers['cookie'],",
// "Cookie: cookie2,", "Cookie: string | undefined;". A name is letters and then at most three digits,
// so a key or a JSON Web Token never reads as one. Anything not listed here is redacted.
const name = '[A-Za-z_$]{1,64}\\d{0,3}';
const call = '\\((?:[^()\\r\\n]|\\([^()\\r\\n]{0,200}\\)){0,400}\\)';
const member = `(?:(?:\\?\\.|!\\.|\\.)#?${name}|\\[[^\\[\\]\\r\\n]{0,200}\\]|${call})`;
// After "," or ";" only a comment may follow: "Cookie: theme, sid=..." is a header, not code.
const rest = '(?:[ \\t]*[;,][ \\t]*(?:(?:\\/\\/|#)[^\\r\\n]*)?|[ \\t]+(?:\\+|\\?\\??|\\|\\|?|&&)[ \\t][^\\r\\n]*)';
// A generic type counts only in front of such an ending: "Authorization: Promise<string>;".
const code = new RegExp(`^(?:(?:await|new|typeof)[ \\t]+)?${name}(?:${member}{1,16}!?(?:${rest})?|(?:<[^<>\\r\\n]{1,120}>)?${rest})$`);
// One plain name with nothing after it, such as `authHeader` in the last line of an object.
const camel = /^[a-z_$]{1,24}(?:[A-Z][a-z_$]{1,24}){0,6}$/;
// A Python parameter with a default: "authorization: str | None = Header(default=None),".
const typed = /^(?:str|bytes|string|(?:Optional|Annotated|Union)\[[^[\]\r\n]{1,120}\])(?:[ \t]*\|[ \t]*None)?[ \t]*=[ \t][^\r\n]*$/;
// A header value that starts with a string literal and goes on as code: `"Bearer " + token,`.
// The field rule reads the string. `"sid"=value` and `'Custom' value` are header text and are not code.
const quotedCode = /^(["'`])(?:\\[^\r\n]|(?!\1)[^\\\r\n]){0,4096}\1[ \t]*(?:[+.,;})\]%]|$)/;

// Header lines, including the "> " and "< " prefixes of curl -v.
const headers = /^([ \t]*(?:[<>][ \t]+)?(?:(?:Proxy-)?Authorization|Cookie|Set-Cookie):[ \t]*)([^\r\n]+)/gim;
// A quoted header or field such as -H "X-Api-Key: value".
// The quote is not escaped: on a line of \"name: every escaped quote would start a long scan that
// cannot end, because the scan reads \" as part of the value.
const inlineHeader = /((?<!\\)(["'])([\w-]{1,80}):[ \t]*)(?![ \t])((?:\\[^\r\n]|(?!\2)[^\\\r\n]){1,16384})\2/g;
// The same header inside an escaped string: "curl -H \"Authorization: Basic ...\" url". The value ends
// at the next quote that is escaped the same way, or at a plain one, so the scan is short.
const escapedHeader = /(?<!\\)((\\{1,7})(["'])((?:proxy-)?authorization|cookie|set-cookie):[ \t]*)(?![ \t])((?:(?!(?<!\\)(?:\2)?\3)[^\r\n]){1,16384})(?=(?<!\\)(?:\2)?\3)/gi;
const quotedField = /((?:"([\w-]{1,80})"|'([\w-]{1,80})'|(?<![\w-])([\w-]{1,80}))\s*:\s*)(?:"((?:\\[^\r\n]|[^"\\\r\n]){0,4096})"|'((?:\\[^\r\n]|[^'\\\r\n]){0,4096})'|`((?:\\[^\r\n]|[^`\\\r\n]){0,4096})`)/g;
// JSON that was encoded once or several times and then pasted into text: \"password\":\"value\".
// It starts at the first backslash of a run and every run has a limit, so a long run of backslashes
// is read once.
const escapedField = /(?<!\\)(\\{1,32}"([\w-]{1,80})\\{1,32}"\s*:\s*\\{1,32}")((?:(?!\\{1,32}")[^"\r\n]){0,4096})(?=\\{1,32}")/g;
const assignment = /^([ \t]*(?:export[ \t]+)?([\w-]+)[ \t]*[=:][ \t]*)(?:(["'`])([^\r\n]*?)\3|([^\s"'`]+))(?=[ \t]*(?:#[^\r\n]*)?\r?$)/gim;
// SECRET=value in front of a command or inside one, such as `docker run -e`, and key=value log fields.
const envAssignment = /((?:^|[\s(])([a-z][\w.-]{1,80})=)(?:(["'])((?:(?!\3)[^\\\r\n]){1,4096})\3|([^\s"'`;&|()<>\\]{1,4096}))(?=[\s;|]|$)/gi;
// ?token=value and &client_secret=value in URLs and form bodies.
const queryParameter = /([?&]([\w.-]{1,80})=)([^\s&#"'`<>\\;,)\]}]{1,4096})/g;
// The first parameter stands where a value cannot continue. Otherwise every name in "a=a=a=..."
// would start its own scan of the same 4096 characters.
const leadingParameter = /((?<![^\s&#"'`<>\\;,)\]}])([\w.-]{1,80})=)([^\s&#"'`<>\\;,)\]}]{1,4096})(?=&[\w.-]{1,80}=)/g;
// ;Password=value; in connection strings.
const connectionField = /(;[ \t]*([a-z]\w{0,79})=)([^;\s"'`<>\\]{1,4096})/gi;
// --password value and --token=value, when the option name ends with the credential word.
const option = /((?<![\w-])--?([a-z][\w-]{1,80})(?:=|[ \t]+))(?:(["'])((?:(?!\3)[^\\\r\n]){1,4096})\3|([^\s"'`;&|()<>\\-][^\s"'`;&|()<>\\]{0,4095}))/gi;
const optionName = /(?:password|passwd|pwd|passphrase|token|secret|api[_-]?key|access[_-]?key|private[_-]?key|auth[_-]?key)$/i;
// curl -u user:password. What follows the colon is a password whatever it looks like. The user name
// can be empty. Inside quotes the password runs to the closing quote. Without quotes it stops at a
// space or at shell punctuation. A password that starts like a variable or a placeholder is kept.
// The search for -u stops at the next "curl", which starts its own search, so no text is read twice.
const basicAuth = /(\bcurl\b(?:(?!&&|\bcurl\b)[^\r\n|;]){0,2000}?[ \t](?:-u|--user)(?:=|[ \t]+))(?:(["'])([^\s:"'$]{0,256}:)(?![$<{%])((?:\\[^\r\n]|(?!\2)[^\\\r\n]){1,4096})\2|(["']?[^\s:"'$]{0,256}:)([^\s"'$<{%);|&][^\s"');|&]{0,4095}))/g;
// scheme://user:password@host. The user name can be empty, as in redis://:password@host.
const urlCredentials = /(\b[a-z][a-z0-9+.-]{0,30}:\/\/)([^\s:/@?#<>"'`]*):([^\s/?#<>"'`]+)@/gi;
const urlVariable = /^(?:\$\{[\w.:-]{1,80}\}|\$[a-z_]\w{0,79}|\{\{?[\w.]{1,80}\}\}?|%s)$/i;

const keyBegin = /-----BEGIN ((?:[A-Z0-9]{1,20} ){0,5}PRIVATE KEY(?: BLOCK)?)-----/g;
// What can stand between the BEGIN line and each base64 line: line breaks (also escaped), indentation,
// quote marks, line numbers, and the prefixes of a diff or a quotation. No words: prose is not a key.
const keyGap = String.raw`(?:\\{1,8}[nrt]|[A-Za-z](?=["'])|[^A-Za-z\\]){0,24}`;
// "Proc-Type: 4,ENCRYPTED" and "Version: GnuPG v2" lines in front of the base64 lines.
const keyHeaders = new RegExp(`(?:${keyGap}[A-Za-z][A-Za-z0-9-]{0,40}:[ \\t][^\\r\\n\\\\]{1,200}){1,8}`, 'y');
const keyLine = new RegExp(`${keyGap}([A-Za-z0-9+/=]{16,})`, 'y');

// Label, pattern, and an optional check on the matched text. A prefix counts only at the start of a
// run of letters, digits, "_" and "-": base64url data holds every short prefix somewhere by chance.
const tokens = [
  ['bearer', /\bBearer[ \t]+[a-z0-9._~+/-]{16,}(?:={1,2}(?![a-z0-9_~+/=-])|(?![a-z0-9._~+/=-]))/gi],
  ['github_token', /(?<![\w-])(?:gh[opsru]_[a-zA-Z0-9]{30,}|github_pat_[a-zA-Z0-9_]{30,})\b/g],
  // Keys start with a lowercase "sk-": "SK-2026-..." is a product code. A long lowercase name such
  // as a CSS class is not a key either. Keys carry digits or capitals.
  ['api_key', /(?<![\w-])sk-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g, match => /[A-Z0-9]/.test(match.slice(3))],
  ['slack_token', /(?<![\w-])xox(?:[baprs]|[ec](?:-xox[baprs])?)-[a-zA-Z0-9-]{10,}/g],
  ['aws_key_id', /(?<![\w-])(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ['google_api_key', /(?<![\w-])AIza[a-zA-Z0-9_-]{35}(?![a-zA-Z0-9_-])/g],
  ['jwt', /(?<![\w-])eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]{8,}/g],
  ['service_token', /(?<![\w-])(?:glpat-[a-zA-Z0-9_-]{20,}|npm_[a-zA-Z0-9]{36,}|hf_[a-zA-Z0-9]{30,}|ya29\.[a-zA-Z0-9_-]{20,}|[sr]k_(?:live|test)_[a-zA-Z0-9]{16,}|SG\.[a-zA-Z0-9_-]{16,}\.[a-zA-Z0-9_-]{16,}|tskey-[a-z]+-[a-zA-Z0-9]+-[a-zA-Z0-9]{8,}|xapp-\d-[a-zA-Z0-9-]{10,})/g],
];

function tally(context, label) {
  if (context.counts) context.counts[label] = (context.counts[label] || 0) + 1;
}

function looksLikeCredential(name, value) {
  const awsKey = /^(?:aws_)?secret_?(?:access_?)?key$/i.test(name) && /^[a-z0-9/+]{40}$/i.test(value);
  const sessionToken = /session_?token/i.test(name) && /^[a-z0-9+][a-z0-9/+]{39,}={0,2}$/i.test(value);
  // Keep path and member expressions. AWS credentials and padded base64 can contain slashes.
  // A member expression is short. Megabytes of dotted text are data and would overflow the regex stack.
  if ((value.length <= 2000 && /^[a-z_$][\w$]*(?:(?:\?\.|!\.|\.)#?[a-z_$][\w$]*){1,64}$/i.test(value)) ||
      (value.includes('/') && !awsKey && !sessionToken && !/^[a-z0-9+/]+={1,2}$/i.test(value))) return false;
  // "#", "*", "?", "&" and ":" are also selectors, operators and separators: "#password2",
  // "maxTokens*2", "vault01:8200", "2026-12-04T10:00:00Z". A generated password mixes capitals, small
  // letters and digits and does not start with one of them. A colon alone is an address or a name,
  // and "&name=" or "?name=" is the rest of a form body or a query string.
  if (/[#*?&:]/.test(value) && (/^[#*?&:]/.test(value) || !/[#*?&]/.test(value) || /[?&][\w.-]{1,80}=/.test(value) ||
      !(/[a-z]/.test(value) && /[A-Z]/.test(value) && /\d/.test(value)) ||
      /^[a-z_$][\w$.]*\*\d+(?:\.\d+)?$|^\d+(?:\.\d+)?\*[a-z_$][\w$.]*$/i.test(value))) return false;
  const opaque = /^[a-f0-9]{32,}$/i.test(value) ||
    (value.length >= 12 && /[a-z]/i.test(value) && /\d/.test(value)) ||
    (value.length >= 20 && /[a-z]/.test(value) && /[A-Z].*[A-Z].*[A-Z]/.test(value)) ||
    (value.length >= 8 && /[a-z]/i.test(value) && /\d/.test(value) && /[!%+@~^=#*?&-]/.test(value));
  return awsKey || (opaque && /^[a-z0-9_~.!%+@^/=#*?&:-]+$/i.test(value));
}

function keepHeader(value) {
  // What an earlier run replaced is gone. The rest of the value still has to pass: a header that
  // holds the mark next to a live credential is redacted in full.
  const text = value.replaceAll(MARK, '').trim();
  if (!/\w/.test(text)) return true;
  // Prose and code are short. A value of many KiB is data.
  return text.length <= 2000 && (prose.test(text) || placeholder.test(text) || code.test(text) ||
    typed.test(text) || (text.length <= 32 && camel.test(text)));
}

// 'header' or 'field' when the named value should be replaced, otherwise null.
function fieldLabel(name, value) {
  if (headerKey.test(name)) return keepHeader(value) ? null : 'header';
  const dockerCredential = /^(?:auth|identitytoken)$/.test(name) &&
    /^[a-z0-9+/_~.-]{12,}={0,2}$/i.test(value);
  return dockerCredential || (credentialKey.test(name.replace(tokenizer, '')) && looksLikeCredential(name, value))
    ? 'field' : null;
}

function credentialField(name, value, context, label) {
  const found = fieldLabel(name, value);
  if (found) tally(context, found === 'header' ? found : label);
  return found !== null;
}

// A key is the BEGIN line, optional header lines and the base64 lines that follow it, up to the END
// line when that comes right after. The END line is not searched for further away, so two mentions
// of the marker lines in a document never take the text between them.
function redactPrivateKeys(text, context) {
  if (!text.includes('PRIVATE KEY')) return text;
  let out = '';
  let last = 0;
  keyBegin.lastIndex = 0;
  for (let match; (match = keyBegin.exec(text));) {
    const start = keyBegin.lastIndex;
    keyHeaders.lastIndex = start;
    keyLine.lastIndex = keyHeaders.test(text) ? keyHeaders.lastIndex : start;
    const first = keyLine.exec(text);
    // No English word has a digit, a plus or a slash.
    if (!first || !/[0-9+/]/.test(first[1])) continue;
    let end = keyLine.lastIndex;
    while (keyLine.test(text)) end = keyLine.lastIndex;
    // A short last line and a checksum can stand in front of the END line.
    const closing = '-----END ' + match[1] + '-----';
    const close = text.slice(end, end + 256).indexOf(closing);
    if (close !== -1) end += close + closing.length;
    out += text.slice(last, match.index) + MARK;
    last = keyBegin.lastIndex = end;
    tally(context, 'private_key');
  }
  return last ? out + text.slice(last) : text;
}

function redactText(value, context) {
  if (value.length < 8) return value;
  const named = label => (match, prefix, name, content) =>
    credentialField(name, content, context, label) ? prefix + MARK : match;
  const assigned = (match, prefix, name, quote, inner, bare) =>
    credentialField(name, inner ?? bare, context, 'assignment')
      ? prefix + (quote || '') + MARK + (quote || '') : match;

  let text = value.replace(headers, (match, prefix, content) => {
    if (quotedCode.test(content) || keepHeader(content)) return match;
    tally(context, 'header');
    return prefix + MARK;
  });
  text = text.replace(inlineHeader, (match, prefix, quote, name, content) =>
    credentialField(name, content, context, 'field') ? prefix + MARK + quote : match);
  text = text.replace(escapedHeader, (match, prefix, slashes, quote, name, content) =>
    credentialField(name, content, context, 'field') ? prefix + MARK : match);
  text = text.replace(quotedField, (match, prefix, doubleKey, singleKey, bareKey, double, single, template) => {
    const quote = double !== undefined ? '"' : single !== undefined ? "'" : '`';
    return credentialField(doubleKey ?? singleKey ?? bareKey, double ?? single ?? template, context, 'field')
      ? prefix + quote + MARK + quote : match;
  });
  text = text.replace(escapedField, named('field'));
  text = text.replace(assignment, assigned);
  text = text.replace(envAssignment, assigned);
  text = text.replace(queryParameter, named('parameter'));
  text = text.replace(leadingParameter, named('parameter'));
  text = text.replace(connectionField, named('parameter'));
  text = text.replace(option, (match, prefix, name, quote, inner, bare) => {
    if (!optionName.test(name) || !looksLikeCredential(name, inner ?? bare)) return match;
    tally(context, 'option');
    return prefix + (quote || '') + MARK + (quote || '');
  });
  text = text.replace(basicAuth, (match, prefix, quote, quotedUser, quoted, bareUser, bare) => {
    if ((quoted ?? bare).startsWith(MARK)) return match;
    tally(context, 'basic_auth');
    return quote ? prefix + quote + quotedUser + MARK + quote : prefix + bareUser + MARK;
  });
  text = text.replace(urlCredentials, (match, scheme, user, password) => {
    // redis://:${REDIS_PASSWORD}@host is a template, not a password.
    if (!user && urlVariable.test(password)) return match;
    let after = '';
    const stop = password.search(/[,;()[\]|]/);
    if (stop !== -1) {
      const at = password.lastIndexOf('@', stop);
      // "http://localhost:3000,admin@example.com" is a port, a separator and an address.
      if (at === -1 && /^\d{1,5}$/.test(password.slice(0, stop))) return match;
      // "u:p@db1:5432,db2:5432,ops@example.com": the credentials end at the @ in front of the host list.
      if (at !== -1) after = password.slice(at + 1) + '@';
    }
    tally(context, 'url_credentials');
    return scheme + MARK + '@' + after;
  });
  text = redactPrivateKeys(text, context);
  for (const [label, pattern, wanted] of tokens) {
    text = text.replace(pattern, match => {
      if (wanted && !wanted(match)) return match;
      tally(context, label);
      return MARK;
    });
  }
  if (!context.known) return text;
  return text.replace(context.known, () => {
    tally(context, 'environment');
    return MARK;
  });
}

const blank = code => code === 32 || code === 9 || code === 10 || code === 13;

// The index just past the closing quote of the JSON string that opens at `start`.
function stringEnd(text, start) {
  for (let at = start + 1; ;) {
    const quote = text.indexOf('"', at);
    if (quote === -1) return -1;
    let slashes = 0;
    while (text.charCodeAt(quote - 1 - slashes) === 92) slashes++;
    if (slashes % 2 === 0) return quote + 1;
    at = quote + 1;
  }
}

// Every key of a JSON text, as written.
function keyNames(text) {
  const names = new Set();
  for (let at = 0; ;) {
    const open = text.indexOf('"', at);
    const close = open === -1 ? -1 : stringEnd(text, open);
    if (close === -1) return names;
    let next = close;
    while (blank(text.charCodeAt(next))) next++;
    if (text[next] === ':') names.add(text.slice(open, close));
    at = close;
  }
}

// A key that holds a credential itself, such as a map from API key to status. The new name is unique
// in the document, so two keys of one object never become the same key and no entry is lost.
function jsonKey(token, text, context, state) {
  if (token.length < 10 || context.plainKeys.has(token)) return null;
  const original = JSON.parse(token);
  const redacted = redactText(original, context);
  if (redacted === original) {
    // The same few keys repeat through a document. Remember the ones that need no change.
    if (context.plainKeys.size >= 4096) context.plainKeys.clear();
    context.plainKeys.add(token);
    return null;
  }
  state.names ??= keyNames(text);
  let renamed = JSON.stringify(redacted);
  let n = state.next.get(redacted) ?? 1;
  while (state.names.has(renamed)) renamed = JSON.stringify(`${redacted} ${++n}`);
  state.next.set(redacted, n);
  state.names.add(renamed);
  return renamed;
}

function jsonString(keyToken, token, context, depth) {
  // Work on decoded strings so a replacement cannot consume JSON delimiters or break an escape.
  const original = JSON.parse(token);
  const key = keyToken === null ? null : JSON.parse(keyToken);
  // A record keeps its own ID.
  if (key === 'id' && depth === 1 && original === context.id) return null;
  const redacted = key !== null && credentialField(key, original, context, 'field')
    ? MARK : redactValue(original, context, depth);
  return redacted === original ? null : JSON.stringify(redacted);
}

// Rewrites valid JSON one string token at a time. Numbers, spacing, key order and every string that
// needs no change keep their exact bytes.
function redactJsonStrings(text, context, depth) {
  let out = '';
  let last = 0;
  const keys = { names: null, next: new Map() };
  // The arrays being read that stand under a header or credential name, innermost last, each with its
  // key and the bracket depth of its direct items. The direct string items of
  // {"Authorization": ["Basic ..."]} are checked under that key, also inside another such array.
  // The depth is counted from the outermost of these arrays.
  const lists = [];
  let level = 0;
  const replace = (start, end, replaced) => {
    out += text.slice(last, start) + replaced;
    last = end;
  };
  for (let at = 0; ;) {
    const open = text.indexOf('"', at);
    if (lists.length) {
      // Follow the brackets between two strings to see where each array ends.
      const stop = open === -1 ? text.length : open;
      for (let i = at; i < stop && lists.length; i++) {
        const c = text.charCodeAt(i);
        if (c === 91 || c === 123) level++;
        else if ((c === 93 || c === 125) && --level < lists.at(-1).level) lists.pop();
      }
    }
    const close = open === -1 ? -1 : stringEnd(text, open);
    if (close === -1) break;
    let next = close;
    while (blank(text.charCodeAt(next))) next++;
    let start = open;
    let end = close;
    let key = null;
    if (text[next] === ':') {
      // A key. Its value is checked by name when it is a string or a list of strings.
      const token = text.slice(open, close);
      const renamed = jsonKey(token, text, context, keys);
      if (renamed !== null) replace(open, close, renamed);
      do next++; while (blank(text.charCodeAt(next)));
      at = next;
      if (text[next] === '[') {
        const decoded = JSON.parse(token);
        if (headerKey.test(decoded) || credentialKey.test(decoded.replace(tokenizer, ''))) {
          if (!lists.length) level = 0;
          lists.push({ token, level: level + 1 });
        }
      }
      if (text[next] !== '"') continue;
      key = token;
      start = next;
      end = stringEnd(text, start);
      if (end === -1) break;
    } else if (lists.length && level === lists.at(-1).level) {
      key = lists.at(-1).token;
    }
    const replaced = jsonString(key, text.slice(start, end), context, depth);
    if (replaced !== null) replace(start, end, replaced);
    at = end;
  }
  return last ? out + text.slice(last) : text;
}

function isJson(value) {
  if (!/^\s*[[{"]/.test(value)) return false;
  try { JSON.parse(value); } catch { return false; }
  return true;
}

// Text that is itself JSON, such as tool arguments inside a session event, is handled as JSON.
function redactValue(value, context, depth = 0) {
  if (value.length < 8) return value;
  return depth < 4 && isJson(value) ? redactJsonStrings(value, context, depth + 1) : redactText(value, context);
}

// A secret-named variable can hold a mode, a name or a location: AUTH_TOKEN_MODE=standard,
// GOOGLE_APPLICATION_CREDENTIALS=/home/me/adc.json. Replacing such a value everywhere would rewrite
// ordinary words and paths across the whole hub. A 40-character or padded base64 value is a key even
// when it starts with a slash.
function ordinaryValue(value) {
  return /^[a-z]{1,15}$/.test(value) || (/^(?:~?\/|\.\.?\/|[a-z]:[\\/])/i.test(value) &&
    !/^[a-z0-9+/]{40}$/i.test(value) && !/^[a-z0-9+/]+={1,2}$/i.test(value));
}

function knownValues(env) {
  const values = Object.entries(env)
    // Limits and flags such as MAX_OUTPUT_TOKENS=32000 match by name; replacing short or numeric
    // values would blank out timestamps and ordinary words across the whole record. A variable
    // that names a file or folder holds a location, and paths appear all over ordinary history.
    .filter(([name, value]) => value && value.length >= 8 && !/^\d+$/.test(value) && !MARK.includes(value) &&
      /(?:API_?KEY|PRIVATE_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTHORIZATION|CUSTOM_HEADERS)/i.test(name) &&
      !/_(?:FILE|PATH|DIR|HELPER)$/i.test(name) && !ordinaryValue(value))
    .map(([, value]) => value).sort((a, b) => b.length - a.length);
  return values.length ? new RegExp(values.map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g') : null;
}

// Returns a function that redacts one stored text value. `counts` collects how often each kind of
// pattern matched. It holds labels and numbers only, never a value. Pass `{ id }` with a record that
// carries its own ID, such as a match: that ID stays and everything else is redacted.
function redactor({ env = process.env, counts = null } = {}) {
  const context = { known: knownValues(env), counts, plainKeys: new Set() };
  return (value, { id } = {}) => typeof value !== 'string' ? value
    : redactValue(value, id === undefined ? context : { ...context, id });
}

// Attachments are bytes. Only valid UTF-8 without a NUL is treated as text.
function redactBytes(redact, bytes) {
  if (!bytes.length || bytes.includes(0)) return bytes;
  const text = bytes.toString('utf8');
  if (!Buffer.from(text).equals(bytes)) return bytes;
  const redacted = redact(text);
  return redacted === text ? bytes : Buffer.from(redacted);
}

// A spar match record: drop the fields that only ever hold credentials, then redact every string.
function redactCredentials(record, env = process.env) {
  const context = { known: knownValues(env), counts: null, plainKeys: new Set() };
  const structural = new Set(['mode', 'side', 'status', 'hostname_hash', 'point', 'verdict', 'provider', 'surface', 'sign_in', 'ended_reason']);
  return JSON.parse(JSON.stringify(record, (key, value) => {
    if (/^(?:api_key|authorization|access_token|refresh_token|oauth_token|password|secret|environment|env)$/i.test(key)) return undefined;
    if (typeof value !== 'string' || structural.has(key) || (key === 'id' && value === record.id)) return value;
    return fieldLabel(key, value) ? MARK : redactValue(value, context);
  }));
}

module.exports = { MARK, redactor, redactBytes, redactCredentials };
