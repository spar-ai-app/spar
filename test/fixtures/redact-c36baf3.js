'use strict';

// Best-effort credential redaction for everything the hub stores: spar matches, imported history,
// captured sessions, and the cleanup in `spar hub redact`. Pure string work: no files, no SQLite.
//
// Stored text can hold megabytes on one line (base64 images in session files), so every loop over
// unbounded input is either one character class or has a fixed limit. V8 overflows its stack on an
// alternation repeated across megabytes, and an unbounded name scan turns quadratic.

const MARK = '[redacted]';

const credentialKey = /secret|password|passwd|passphrase|token|api[_-]?key|private[_-]?key|access[_-]?key|account[_-]?key|auth[_-]?key|subscription[_-]?key|credential|(?:^|[_-])pwd$|^(?:pass|pw|bearer)$|(?:^|-)auth$/i;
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
const assignment = /^([ \t]*(?:export[ \t]+|\$env:)?([\w-]+)[ \t]*[=:][ \t]*)(?:(["'`])([^\r\n]*?)\3|([^\s"'`]+))(?=[ \t]*(?:#[^\r\n]*)?\r?$)/gim;
// PowerShell's environment listing is a table with an explicit heading.
const environmentTable = /^[ \t\r\n]*Name[ \t]{2,}Value[ \t]*\r?\n-{2,}[ \t]{2,}-{2,}[ \t]*\r?\n/;
const environmentRow = /(([a-z_][\w.-]{0,80})[ \t]{2,})([^\r\n]*)(\r?\n|$)/iy;
// SECRET=value in front of a command or inside one, such as `docker run -e`, and key=value log fields.
// The command can also open a quoted string, as in an error that quotes it: "API_KEY=value node ...".
const envAssignment = /((?:^|[\s("'`])([a-z][\w.-]{1,80})=)(?:(["'])((?:(?!\3)[^\\\r\n]){1,4096})\3|([^\s"'`;&|()<>\\]{1,4096}))(?=[\s;|]|$)/gi;
// ?token=value and &client_secret=value in URLs and form bodies.
const queryParameter = /([?&]([\w.-]{1,80})=)([^\s&#"'`<>\\;,)\]}]{1,4096})/g;
// The first parameter stands where a value cannot continue. Otherwise every name in "a=a=a=..."
// would start its own scan of the same 4096 characters.
const leadingParameter = /((?<![^\s&#"'`<>\\;,)\]}])([\w.-]{1,80})=)([^\s&#"'`<>\\;,)\]}]{1,4096})(?=&[\w.-]{1,80}=)/g;
// ;Password=value; in connection strings.
const connectionField = /(;[ \t]*([a-z]\w{0,79})=)([^;\s"'`<>\\]{1,4096})/gi;
// --password value and --token=value, when the option name ends with the credential word.
const option = /((?<![\w-])--?([a-z][\w-]{1,80})(?:=|[ \t]+))(?:(["'])((?:(?!\3)[^\\\r\n]){1,4096})\3|([^\s"'`;&|()<>\\-][^\s"'`;&|()<>\\]{0,4095}))/gi;
const dashOption = /(?<![\w-])--?([a-z][\w-]{1,80})=(?=-)/gi;
const dashValue = /-[^\s"'`;&|()<>\\]{0,4095}/y;
const passwordName = /(?:password|passwd|passphrase)$|(?:^|[_-])pwd$|^(?:pass|pw)$/i;
const optionName = /(?:password|passwd|pwd|passphrase|token|secret|api[_-]?key|access[_-]?key|private[_-]?key|auth[_-]?key)$/i;
const sshPrefix = /((?<![\w.-])sshpass[ \t]+-p[ \t]+)(?![ \t])/;
const passwordArgument = /(?:"((?:\\[^\r\n]|[^"\\\r\n]){1,4096})"|'([^'\r\n]{1,4096})'|([^\s"'\\;&|()<>]{1,4096}))(?=$|[\s;&|()<>])/;
const sshPassword = new RegExp(sshPrefix.source + passwordArgument.source, 'g');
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
const pemBreak = /[ \t]*(?:\r?\n|\\n)[ \t\r\n]*/y;
const pemEndBoundary = /[ \t]*(?:$|\r?\n|\\n|["',\]})])/y;
const pgpChecksum = /=[A-Za-z0-9+/]{4}/y;
const pemData = /[A-Za-z0-9+/]+={0,2}/y;
const keyLine = new RegExp(`${keyGap}([A-Za-z0-9+/=]{16,})`, 'y');

// Label, pattern, and an optional check on the matched text. A prefix counts only at the start of a
// run of letters, digits, "_" and "-": base64url data holds every short prefix somewhere by chance.
const tokens = [
  // spar's own connector tokens.
  ['spar_token', /(?<![\w-])spar_(?:access|refresh|code|csrf)_[a-f0-9]{48}\b/gi],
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

function randomApiPart(part) {
  if (part.length < 8) return false;
  if (part.length >= 12 && /[a-z]/.test(part) && /[A-Z]/.test(part) && /\d/.test(part)) return true;
  let switches = 0;
  for (let i = 1; i < part.length; i++) {
    if (/[a-z]\d|\d[a-z]/i.test(part.slice(i - 1, i + 1)) && ++switches === 3) return true;
  }
  return false;
}

function slashApiKey(value) {
  if (/^(?:[\\/]|\.{1,2}[\\/]|~[\\/]|[a-z]:[\\/]|[a-z][\w+.-]*:\/\/)/i.test(value)) return false;
  const extension = /\.[a-z0-9]{1,5}$/i.exec(value);
  if (extension && /[a-z]/i.test(extension[0])) {
    return randomApiPart(value.slice(value.lastIndexOf('/') + 1, extension.index));
  }
  // Also keep recognizing two short groups of three letters and three digits.
  if (/^[a-z]{3}-?\d{3}_?\/[a-z]{3}\d{3}$/i.test(value)) return true;
  for (const [part] of value.matchAll(/[^/]+/g)) {
    if (randomApiPart(part)) return true;
  }
  return false;
}

function looksLikeCredential(name, value) {
  if (/(?:secret|credential)s?[_-]?(?:name|id)$/i.test(name) &&
      value.length <= 2000 && /^[a-z]+(?:[_-](?:[a-z]+|\d{1,4}))+$/.test(value)) return false;
  const awsKey = /^(?:aws_)?secret_?(?:access_?)?key$/i.test(name) && /^[a-z0-9/+]{40}$/i.test(value);
  const sessionToken = /session_?token/i.test(name) && /^[a-z0-9+][a-z0-9/+]{39,}={0,2}$/i.test(value);
  // An embedded slash can belong to an opaque API key. Keep path prefixes, extensions and URLs.
  const slash = value.indexOf('/');
  if (slash !== -1 && /api[_-]?key$/i.test(name) && slashApiKey(value)) return true;
  // Keep path and member expressions. AWS credentials and padded base64 can contain slashes.
  // A member expression is short. Megabytes of dotted text are data and would overflow the regex stack.
  if ((value.length <= 2000 && /^[a-z_$][\w$]*(?:(?:\?\.|!\.|\.)#?[a-z_$][\w$]*){1,64}$/i.test(value)) ||
      (slash !== -1 && !awsKey && !sessionToken && !/^[a-z0-9+/]+={1,2}$/i.test(value))) return false;
  if (passwordName.test(name) && value !== MARK && !urlVariable.test(value) &&
      !placeholder.test(value) && !/^(?:\.{1,2}[\\/]|~[\\/]|[a-z]:[\\/]|\\)/i.test(value) &&
      !/^[a-z_$][\w$]*,$/i.test(value) &&
      /(?:\S\s*){6}/.test(value)) return true;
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

// A matching END immediately after base64 lines confirms a key of any line width.
function completePemEnd(text, start, closing) {
  pemBreak.lastIndex = start;
  if (!pemBreak.test(text)) return 0;
  pemData.lastIndex = pemBreak.lastIndex;
  while (pemData.test(text)) {
    pemBreak.lastIndex = pemData.lastIndex;
    if (!pemBreak.test(text)) return 0;
    if (closing === '-----END PGP PRIVATE KEY BLOCK-----' && text[pemBreak.lastIndex] === '=') {
      pgpChecksum.lastIndex = pemBreak.lastIndex;
      if (!pgpChecksum.test(text)) return 0;
      pemBreak.lastIndex = pgpChecksum.lastIndex;
      if (!pemBreak.test(text) || !text.startsWith(closing, pemBreak.lastIndex)) return 0;
    }
    if (text.startsWith(closing, pemBreak.lastIndex)) {
      const end = pemBreak.lastIndex + closing.length;
      pemEndBoundary.lastIndex = end;
      return pemEndBoundary.test(text) ? end : 0;
    }
    pemData.lastIndex = pemBreak.lastIndex;
  }
  return 0;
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
    const closing = '-----END ' + match[1] + '-----';
    let end = completePemEnd(text, keyLine.lastIndex, closing);
    if (!end) {
      // A cut-off or annotated key needs stronger evidence than a word in prose.
      const first = keyLine.exec(text);
      if (!first || !/[0-9+/]/.test(first[1])) continue;
      end = keyLine.lastIndex;
      while (keyLine.test(text)) end = keyLine.lastIndex;
      // A short last line and a checksum can stand in front of the END line.
      const close = text.slice(end, end + 256).indexOf(closing);
      if (close !== -1) end += close + closing.length;
    }
    out += text.slice(last, match.index) + MARK;
    last = keyBegin.lastIndex = end;
    tally(context, 'private_key');
  }
  return last ? out + text.slice(last) : text;
}

function redactEnvironmentTable(text, context) {
  const heading = environmentTable.exec(text);
  if (!heading) return text;
  let out = heading[0];
  let end = out.length;
  environmentRow.lastIndex = end;
  for (let row; (row = environmentRow.exec(text));) {
    const [, prefix, name, value, newline] = row;
    const trimmed = value.trimEnd();
    out += credentialField(name, trimmed, context, 'assignment')
      ? prefix + MARK + value.slice(trimmed.length) + newline : row[0];
    end = environmentRow.lastIndex;
  }
  return out + text.slice(end);
}

const mysqlClients = new Set(['mysql', 'mysqldump', 'mariadb']);
const mysqlMention = /mysql|mariadb/i;

function redactMysqlPasswords(text, context) {
  if (!mysqlMention.test(text)) return text;
  return text.replace(/[^\r\n]+/g, line => redactMysqlLine(line, context, 0));
}

function nextMysqlQuotes(line) {
  if (!line.includes('"') && !line.includes("'")) return null;
  const next = new Int32Array(line.length);
  let single = 0;
  let double = 0;
  for (let index = line.length - 1; index >= 0; index--) {
    if (line[index] === "'") {
      next[index] = single;
      single = index;
    } else if (line[index] === '"') {
      next[index] = double;
      let before = index - 1;
      while (before >= 0 && line[before] === '\\') before--;
      if ((index - before) % 2 === 1) double = index;
    }
  }
  return next;
}

function isMysqlClient(line, start, end) {
  if (end - start > 4 && line.slice(end - 4, end).toLowerCase() === '.exe') end -= 4;
  // Only the basename can match. The longest supported name is nine characters.
  let base = end;
  while (base > start && end - base <= 9 && line[base - 1] !== '/' && line[base - 1] !== '\\') base--;
  return end - base <= 9 && mysqlClients.has(line.slice(base, end).toLowerCase());
}

function redactMysqlLine(text, context, depth, nextQuote, offset = 0) {
  if (!mysqlMention.test(text)) return text;
  const commandEnd = /[|;&]/;
  const separator = /[\s|;&()<>]/;
  const wordChar = /\w/;
  if (depth === 0) nextQuote = nextMysqlQuotes(text);
  // Nested scans share the line's table and ignore quotes beyond their substring.
  const quoteEnd = index => {
    const end = nextQuote[index + offset] - offset;
    return end > index && end < text.length ? end : -1;
  };
  const chunks = [];
  let copied = 0;
  let index = 0;
  let inClient = false;
  while (index < text.length) {
    if (separator.test(text[index])) {
      if (commandEnd.test(text[index])) inClient = false;
      index++;
      continue;
    }

    if ((text[index] === '"' || text[index] === "'") && quoteEnd(index) === -1) {
      index++;
      continue;
    }

    const start = index;
    const optionStart = inClient && text.startsWith('-p', start) ? start + 2 : start;
    const opening = text[optionStart];
    let closing = -1;
    while (index < text.length) {
      const char = text[index];
      if (separator.test(char)) break;
      if (char === '\\' && index + 1 < text.length) {
        index += 2;
        continue;
      }
      if (char === '"' || char === "'") {
        const apostrophe = char === "'" && optionStart === start && index > start &&
          wordChar.test(text[index - 1]) && (index + 1 === text.length ||
            wordChar.test(text[index + 1]) || separator.test(text[index + 1]));
        const end = quoteEnd(index);
        if (!apostrophe && end !== -1) {
          if (closing === -1) closing = end;
          index = end + 1;
          continue;
        }
        // Preserve coverage for a truncated quoted password, including any spaces after it.
        if (!apostrophe && optionStart !== start) {
          index = text.length;
          break;
        }
      }
      index++;
    }

    const wrapped = (opening === '"' || opening === "'") && closing === index - 1;
    let contentStart = optionStart + Number(wrapped);
    const contentEnd = index - Number(wrapped);
    const wrappedOption = inClient && wrapped && optionStart === start &&
      contentEnd - contentStart >= 2 && text.startsWith('-p', contentStart);
    if (wrappedOption) contentStart += 2;
    if (optionStart === start && !wrappedOption) {
      if (isMysqlClient(text, contentStart, contentEnd)) {
        inClient = true;
      } else if (wrapped && depth < 2) {
        const content = text.slice(contentStart, contentEnd);
        const redacted = redactMysqlLine(content, context, depth + 1, nextQuote, offset + contentStart);
        if (redacted !== content) {
          chunks.push(text.slice(copied, contentStart), redacted);
          copied = contentEnd;
        }
      }
      continue;
    }
    if (contentStart === contentEnd) continue;
    const password = text.slice(contentStart, contentEnd);
    if (password === MARK || urlVariable.test(password) || placeholder.test(password)) continue;
    tally(context, 'option');
    chunks.push(text.slice(copied, contentStart), MARK);
    copied = contentEnd;
  }
  if (!chunks.length) return text;
  chunks.push(text.slice(copied));
  return chunks.join('');
}

// Under 8 characters nothing can match without "=", ":" or "@": every other shape is longer. Histories
// hold very many such strings.
const tiny = value => value.length < 8 && !/[=:@]/.test(value);

function redactText(value, context) {
  if (tiny(value)) return value;
  const named = label => (match, prefix, name, content) =>
    credentialField(name, content, context, label) ? prefix + MARK : match;
  const assigned = (match, prefix, name, quote, inner, bare) => {
    if (bare && bare.length <= 2000 && /^[a-z]+$/.test(name)) {
      if (bare === name && /[ \t]=[ \t]*$/.test(prefix)) return match;
      if (/:[ \t]+$/.test(prefix) &&
          /^(?:(?:str|string|String|bytes|bool|boolean|number|int|undefined|required|optional|any)|[a-z]+(?:_(?:[a-z]+|\d{1,4}))+)[;)]$/.test(bare)) return match;
    }
    return credentialField(name, inner ?? bare, context, 'assignment')
      ? prefix + (quote || '') + MARK + (quote || '') : match;
  };

  let text = redactEnvironmentTable(value, context).replace(headers, (match, prefix, content) => {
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
  function maskOption(match, prefix, name, quote, inner, bare) {
    const dashPassword = prefix.endsWith('=') && passwordName.test(name) && inner?.startsWith('-');
    if (dashPassword || ((optionName.test(name) || passwordName.test(name)) && looksLikeCredential(name, inner ?? bare))) {
      tally(context, 'option');
      return prefix + (quote || '') + MARK + (quote || '');
    }
    // A quoted wrapper can contain options. Each level excludes its own quote, so at most two nest.
    return quote && inner.includes('-') ? prefix + quote + inner.replace(option, maskOption) + quote : match;
  }
  text = text.replace(option, maskOption);

  // Check the name before consuming a dashed value. A wrapper must leave inner options searchable.
  let start = 0;
  let result = '';
  for (let found; (found = dashOption.exec(text));) {
    const name = found[1];
    if (!optionName.test(name) && !passwordName.test(name)) continue;
    dashValue.lastIndex = dashOption.lastIndex;
    const value = dashValue.exec(text)[0];
    if (!passwordName.test(name) && !looksLikeCredential(name, value)) continue;
    tally(context, 'option');
    result += text.slice(start, dashOption.lastIndex) + MARK;
    start = dashOption.lastIndex = dashValue.lastIndex;
  }
  if (start) text = result + text.slice(start);
  text = redactMysqlPasswords(text, context);
  text = text.replace(sshPassword, (match, prefix, double, single, bare) => {
    const password = double ?? single ?? bare;
    if (password === MARK || urlVariable.test(password) || placeholder.test(password)) return match;
    tally(context, 'option');
    const quote = double !== undefined ? '"' : single !== undefined ? "'" : '';
    return prefix + quote + MARK + quote;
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
  if (context.plainKeys.has(token) || (token.length < 10 && !/[=:@]/.test(token))) return null;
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
  if (tiny(value)) return value;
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

// Match the shape as well as the name so a credential in a misleadingly named variable
// still gets exact-value matching. URLs carrying user info or arbitrary queries stay eligible.
function environmentMetadata(name, value) {
  if (/(?:^|_)(?:URL|URI|ENDPOINT|HOST)$/i.test(name)) {
    const endpoint = /^https?:\/\/[^\/\s@?#]+(\/[^\s@?#]*)?(?:\?api-version=\d+(?:\.\d+)?)?$/i.exec(value);
    if (endpoint) {
      let path = endpoint[1] ?? '';
      if (/^ACTIONS_ID_TOKEN_REQUEST_URL$/i.test(name)) {
        // These two path components label the workflow plan and job.
        path = path.replace(/\/(?:plans|jobs)\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?=\/|$)/gi, '');
      }
      if (!path.split('/').some(part => looksLikeCredential(name, part))) return true;
    }
    if (/_HOST$/i.test(name) && /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)+(?::\d{1,5})?$/i.test(value)) return true;
  }
  return (/_HEADER$/i.test(name) && /^(?:authorization|[a-z]+(?:-[a-z]+)+)$/i.test(value)) ||
    (/_PROMPT$/i.test(name) && /^[a-z][a-z \t]*:[ \t]*$/i.test(value)) ||
    (/_(?:SCOPE|BACKEND|PROVIDER|NAME)$/i.test(name) && value.length <= 2000 &&
      /^[a-z]+(?:[-_.:,][a-z]+)+$/.test(value)) ||
    (/^GOOGLE_APPLICATION_CREDENTIALS$/i.test(name) && /^[\w.\\/-]+\.json$/i.test(value));
}

function knownValues(env) {
  const values = Object.entries(env)
    // Limits and flags such as MAX_OUTPUT_TOKENS=32000 match by name; replacing short or numeric
    // values would blank out timestamps and ordinary words across the whole record. A variable
    // that names a file or folder holds a location, and paths appear all over ordinary history.
    .filter(([name, value]) => value && value.length >= 8 && !/^\d+$/.test(value) && !MARK.includes(value) &&
      /(?:API_?KEY|PRIVATE_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTHORIZATION|CUSTOM_HEADERS)/i.test(name) &&
      !/_(?:FILE|PATH|DIR|HELPER)$/i.test(name) && !ordinaryValue(value) && !environmentMetadata(name, value))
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

// Scan valid UTF-8 and BOM-marked UTF-16 attachments. Preserve the bytes of other attachments.
function redactBytes(redact, bytes, onUnscanned) {
  const bigEndian = bytes[0] === 0xfe && bytes[1] === 0xff;
  const utf16 = bigEndian || (bytes[0] === 0xff && bytes[1] === 0xfe);
  const encoding = utf16 ? 'utf16le' : 'utf8';
  const body = utf16 ? bytes.subarray(2) : bytes;
  const input = bigEndian && body.length % 2 === 0 ? Buffer.from(body).swap16() : body;
  const text = input.toString(encoding);
  if (text.includes('\0') || !Buffer.from(text, encoding).equals(input)) {
    onUnscanned?.();
    return bytes;
  }
  const redacted = redact(text);
  if (redacted === text) return bytes;
  const clean = Buffer.from(redacted, encoding);
  return utf16 ? Buffer.concat([bytes.subarray(0, 2), bigEndian ? clean.swap16() : clean]) : clean;
}

// A spar match record: drop the fields that only ever hold credentials, then redact every string.
// Bulk callers (sync publishes thousands of rows) pass known = knownValues(env) once per chunk,
// because building it scans the whole environment. Leaving it out builds it here, as before.
function redactCredentials(record, env = process.env, known = knownValues(env)) {
  const context = { known, counts: null, plainKeys: new Set() };
  const structural = new Set(['mode', 'side', 'status', 'hostname_hash', 'point', 'verdict', 'provider', 'surface', 'sign_in', 'ended_reason']);
  // A file copy whose text holds a credential is not kept: its bytes must match its checksum, so they
  // cannot be redacted in place. Its metadata and searchable text are still recorded, redacted.
  if (record.artifacts) record = { ...record, artifacts: record.artifacts.map(artifact => {
    if (artifact.bytes === undefined) return artifact;
    const bytes = Buffer.from(artifact.bytes, 'base64');
    let unscanned = false;
    const clean = redactBytes(text => redactValue(text, context), bytes, () => { unscanned = true; });
    // Preserve the existing best-effort scan of non-text copies.
    const raw = unscanned ? bytes.toString('utf8') : '';
    return clean !== bytes || (unscanned && redactValue(raw, context) !== raw)
      ? { ...artifact, bytes: undefined } : artifact;
  }) };
  const artifacts = new Set(record.artifacts);
  return JSON.parse(JSON.stringify(record, function (key, value) {
    if (/^(?:api_key|authorization|access_token|refresh_token|oauth_token|password|secret|environment|env)$/i.test(key)) return undefined;
    // The match's own ID and the project it recalled from decide where the record is filed: both stay exact.
    if (typeof value !== 'string' || (key === 'bytes' && artifacts.has(this)) || structural.has(key) ||
        (key === 'id' && (value === record.id || value === record.recall?.project?.id))) return value;
    return fieldLabel(key, value) ? MARK : redactValue(value, context);
  }));
}

module.exports = { MARK, redactor, redactBytes, redactCredentials, knownValues };
