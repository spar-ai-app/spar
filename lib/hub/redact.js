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
const quotedField = /((?:"([\w-]{1,80})"|'([\w-]{1,80})'|(?<![\w-])([\w-]{1,80}))\s*:\s*)(["'`])/g;
// JSON that was encoded once or several times and then pasted into text: \"password\":\"value\".
// It starts at the first backslash of a run and every run has a limit, so a long run of backslashes
// is read once.
const escapedField = /(?<!\\)(\\{1,32}"([\w-]{1,80})\\{1,32}"\s*:\s*\\{1,32}")/g;
const assignment = /^([ \t]*(?:export[ \t]+|\$env:)?([\w-]+)[ \t]*[=:][ \t]*)(?:(["'`])([^\r\n]*?)\3|([^\s"'`]+))(?=[ \t]*(?:#[^\r\n]*)?\r?$)/gim;
// Read the label separately. A second label can end the first value. "password == x" and
// "password => x" are code.
const passwordLabel = /(?<!\w)(\w{0,80}(?:password|passwd|passphrase|pwd)|token(?=[ \t]*[:=][ \t]*\$))[ \t]*(:|=(?!(?:={1,2}|>)\s))[ \t]*/gi;
// PWD=/folder at the start of a line, as an environment listing prints it, names a folder. So does the
// field "cwd" or "pwd" of a tool result. In a sentence the value can be a password.
const folderName = /^(?:old)?pwd$/i;
const folderField = /^(?:cwd|pwd)$/;
const folder = /^(?:~?\/|[a-z]:[\\/])/i;
const listingStart = /(?:^|[\r\n])[ \t]*(?:(?:export|declare[ \t]+-x)[ \t]+)?$/i;
// A value that is the mark of an earlier run, with the punctuation after it. Some rules stop in front
// of its last bracket.
const exactMark = /^\[redacted(?:\][,.;)\]}]*)?$/;
const markedHeader = /^(?:(?:Bearer|Basic|Token|Digest|ApiKey|Negotiate|NTLM)[ \t]+)?\[redacted\][,.;)\]}]*$/i;
// ${NAME}, $NAME, %NAME%, <name> and {{name}} stand for a value.
const keptValue = /^(?:\$\{[A-Z_][A-Z0-9_]*\}|\$[A-Z_][A-Z0-9_]*|%[A-Z_][A-Z0-9_]*%|<[A-Za-z][\w-]*>|\{\{[A-Za-z_]\w*\}\}|%s|\[redacted\])[,.;)\]}]*$/;
// What can stand after the label of an empty field: closing brackets of the text around it, and a comma.
const emptyField = /^[)\]}]{0,2},?$/;
const openers = { ')': '(', ']': '[', '}': '{' };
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
// The parts of a line that decide whether a -u belongs to curl. The groups are those of basicAuth.
const curlStep = /\bcurl\b|[\r\n|;]|&&|([ \t](?:-u|--user)(?:=|[ \t]+))(?:(["'])([^\s:"'$]{0,256}:)(?![$<{%])((?:\\[^\r\n]|(?!\2)[^\\\r\n]){1,4096})\2|(["']?[^\s:"'$]{0,256}:)([^\s"'$<{%);|&][^\s"');|&]{0,4095}))/g;
// scheme://user:password@host. The user name can be empty, as in redis://:password@host.
const oldUrlCredentials = /(\b[a-z][a-z0-9+.-]{0,30}:\/\/)([^\s:/@?#<>"'`]*):([^\s/?#<>"'`]+)@/gi;
// The search starts at "://", so a scheme of any length costs one look.
const urlCredentials = /((?<=[a-z0-9+.-]):\/\/)([^\s:/@?#<>"'`]*):([^\s/?#<>"'`]+)@/gi;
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

// Header text that is documentation or code.
function plainHeader(text) {
  // Prose and code are short. A value of many KiB is data.
  return text.length <= 2000 && (prose.test(text) || placeholder.test(text) || code.test(text) ||
    typed.test(text) || (text.length <= 32 && camel.test(text)));
}

function keepHeader(value) {
  const text = value.trim();
  if (!/\w/.test(text) || markedHeader.test(text)) return true;
  // A mark next to other text exempts nothing: the value must pass with the mark and without it.
  return plainHeader(text) && (!text.includes(MARK) || plainHeader(text.replaceAll(MARK, '').trim()));
}

// 'header' or 'field' when the named value should be replaced, otherwise null.
function fieldLabel(name, value) {
  if (headerKey.test(name)) return keepHeader(value) ? null : 'header';
  const dockerCredential = /^(?:auth|identitytoken)$/.test(name) &&
    /^[a-z0-9+/_~.-]{12,}={0,2}$/i.test(value);
  return dockerCredential || (credentialKey.test(name.replace(tokenizer, '')) && looksLikeCredential(name, value))
    ? 'field' : null;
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
// of the marker lines in a document never take the text between them. Returns where each key ends.
function privateKeyPlaces(text, add) {
  const ends = [];
  if (!text.includes('PRIVATE KEY')) return ends;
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
    add(match.index, end, 'private_key');
    ends.push(end);
    keyBegin.lastIndex = end;
  }
  return ends;
}

function environmentTablePlaces(text, named) {
  const heading = environmentTable.exec(text);
  if (!heading) return;
  environmentRow.lastIndex = heading[0].length;
  for (let row; (row = environmentRow.exec(text));) {
    const [, prefix, name, value] = row;
    named(name, value.trimEnd(), row.index + prefix.length, 'assignment');
  }
}

// Where the quote that closes a value on its line stands, or -1. With `escaped` the value stands in a string
// that was encoded again, and it ends at the backslashes in front of the next quote.
function closingQuote(text, start, quote, escaped = false) {
  for (let at = start; at < text.length; at++) {
    const char = text[at];
    if (char === '\n' || char === '\r') return -1;
    if (char === quote) return escaped ? -1 : at;
    if (char !== '\\') continue;
    if (!escaped) {
      if (text[at + 1] === '\n' || text[at + 1] === '\r') return -1;
      at++;
      continue;
    }
    const run = at;
    while (text[at] === '\\') at++;
    if (text[at] === quote) return at - run > 32 ? at - 32 : run;
    at--;
  }
  return -1;
}

// A curl command in a shell, in cmd, in PowerShell or in a string that holds one of them.
const curlWord = /(?:\b|(?<=\\[nrt]))curl\b/gi;
// -u, --user, -U and --proxy-user, also behind other short options without a value: -sSLu.
const curlUser = /-(?:-(?:proxy-)?user(?=[\s=\\^`"'])|[#0-46aBfgGiIjJklLMnNOpqRsSvVZ]{0,32}[uU])["']?/y;
const lineBreak = /[ \t]*\r?\n/y;
const wordEnd = /[\s,;:)\]}|&"'`\\]/;

// The password after -u in each curl command. The command is read once from left to right, up to a ; | or &
// outside quotes or a line end that does not continue it. A quote that never closes counts as a plain
// character. Text that an earlier command already read outside quotes is not read again, so this is linear.
function curlPlaces(text, add, words) {
  curlWord.lastIndex = 0;
  let word = curlWord.exec(text);
  if (!word) return;
  // The positions of the quotes, by kind and by the backslashes in front of them. In a string that was
  // encoded again, \" opens and \" closes.
  const quotes = new Map();
  for (const { 0: quote, index } of text.matchAll(/["']/g)) {
    let run = 0;
    while (text[index - 1 - run] === '\\') run++;
    const keys = run ? [quote + run] : [];
    if (quote === "'" || run % 2 === 0) keys.push(quote + 0);
    for (const key of keys) {
      if (run > 32 && key !== quote + 0) continue;
      if (!quotes.has(key)) quotes.set(key, []);
      quotes.get(key).push(index);
    }
  }
  const closing = (at, run) => {
    const list = quotes.get(text[at] + run) ?? [];
    let low = 0;
    let high = list.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (list[middle] > at) high = middle;
      else low = middle + 1;
    }
    return list[low] ?? -1;
  };
  let line = { from: 0, end: -1 };
  const lineEnd = at => {
    if (at < line.from || at > line.end) {
      const end = text.indexOf('\n', at);
      line = { from: at, end: end === -1 ? text.length : end };
    }
    return line.end;
  };
  const closingOnLine = (at, run) => {
    const end = closing(at, run);
    return end < lineEnd(at) ? end : -1;
  };
  const slashes = at => {
    let run = 0;
    while (text[at + run] === '\\') run++;
    return run;
  };
  const isQuote = at => text[at] === '"' || text[at] === "'";
  // Just past a line end that continues the command, or 0.
  const continued = at => {
    let next = at + slashes(at);
    if (next === at && (text[at] === '^' || (text[at] === '`' && /\s/.test(text[at - 1])))) next++;
    lineBreak.lastIndex = next;
    return next > at && lineBreak.test(text) ? lineBreak.lastIndex : 0;
  };
  const startsWord = at => /\s/.test(text[at - 1] ?? ' ') || (/[nrt]/.test(text[at - 1]) && text[at - 2] === '\\');

  // Reads user:password at `at`, reports the password and returns where the value ends, or 0.
  const credentials = at => {
    let open = -1; // where the open quote closes
    let broken = false;
    const enter = (start, run) => {
      const end = closingOnLine(start + run, run);
      if (end === -1) broken = true;
      else open = end;
      return start + run + 1;
    };
    let run = slashes(at);
    if (isQuote(at + run)) at = enter(at, run);
    for (; ; at++) {
      const char = text[at];
      if (char === undefined || char === '\n' || char === '\r') return 0;
      if (char === ':') break;
      if (at === open) open = -1;
      else if (char === '$' && /[{(]/.test(text[at + 1] ?? '')) {
        const end = text.slice(at, at + 256).indexOf(text[at + 1] === '{' ? '}' : ')');
        if (end !== -1) at += end;
      } else if (char === '$' && /^env:$/i.test(text.slice(at + 1, at + 5))) at += 4;
      else if (open === -1) {
        if (/[\s;|&]/.test(char)) return 0;
        if (isQuote(at) && !broken) at = enter(at, 0) - 1;
      }
    }
    let start = ++at;
    let end;
    if (open !== -1) {
      end = open;
      while (text[end - 1] === '\\' && end > start) end--;
      at = open + 1;
    } else {
      while (!broken) {
        const char = text[at];
        if (char === undefined || /[\s;|&)]/.test(char)) break;
        run = slashes(at);
        if (isQuote(at + run)) {
          const close = closingOnLine(at + run, run);
          const after = text[at + run + 1] ?? ' ';
          // A quote in front of a space or a comma closes the string around the command.
          if (at !== start && (close === -1 || wordEnd.test(after))) break;
          if (close === -1) {
            broken = true;
            start = at + run + 1;
            break;
          }
          if (at === start && wordEnd.test(text[close + 1] ?? ' ')) {
            start = at + run + 1;
            end = close - run;
            at = close + 1;
            break;
          }
          at = close + 1;
        } else if (run) {
          if (continued(at)) break;
          at += run + 1;
        } else at++;
      }
      if (broken) {
        at = lineEnd(start);
        if (text[at - 1] === '\r') at--;
      }
      end ??= Math.min(at, text.length);
    }
    // A password that starts like a variable or a placeholder is kept.
    if (end > start && !/[$<{%]/.test(text[start])) add(start, end, 'basic_auth');
    return Math.max(at, start);
  };

  const option = at => {
    curlUser.lastIndex = at;
    const match = curlUser.exec(text);
    if (!match) return 0;
    let next = at + match[0].length;
    // A quote right after the name closes a quoted name, or opens the value.
    if (/["']$/.test(match[0]) && !/\s/.test(text[next] ?? '')) next--;
    const name = next;
    for (let past; ;) {
      if (text[next] === ' ' || text[next] === '\t') next++;
      else if ((past = continued(next))) next = past;
      else if (slashes(next) && /[nrt]/.test(text[next + slashes(next)] ?? '')) next += slashes(next) + 1;
      else break;
    }
    if (next === name && text[next] === '=') next++;
    words.push([commandAt, next]);
    return credentials(next) || next;
  };

  const read = new Uint8Array(text.length);
  let commandAt = 0;
  const command = at => {
    commandAt = at;
    while (at < text.length && !read[at]) {
      read[at] = 1;
      const char = text[at];
      if (char === '-' && startsWord(at)) {
        at = option(at) || at + 1;
        continue;
      }
      const next = continued(at);
      if (next) {
        at = next;
        continue;
      }
      const run = slashes(at);
      const quote = at + run;
      if (isQuote(quote)) {
        const before = text.slice(Math.max(0, at - 64), at);
        // The apostrophe of "don't" opens nothing. That of -H'name: value' does.
        const apostrophe = !run && char === "'" && /(?:^|\s)[^\s-]*\w$/.test(before) && /\w/.test(text[quote + 1] ?? '');
        // Only a quote at the start of a value can run over several lines.
        const opens = /(?:^|[\s=:("'$]|(?:^|\s)-\w)$/.test(before);
        const close = apostrophe ? -1 : opens ? closing(quote, run) : closingOnLine(quote, run);
        if (opens && text[quote + 1] === '-') option(quote + 1);
        at = (close === -1 ? quote : close) + 1;
      } else if (run) at = quote + 1;
      else if (char === '^' && /[|&;<>^]/.test(text[at + 1] ?? '')) at += 2;
      else if (/[\r\n;|]/.test(char)) return;
      // The & of an address stands between two characters: ?a=1&b=2.
      else if (char === '&' && !(/[^\s&]/.test(text[at - 1]) && /[^\s&]/.test(text[at + 1] ?? ' '))) return;
      else at++;
    }
  };
  for (; word; word = curlWord.exec(text)) if (!read[word.index]) command(word.index);
}

// The rules above read a value as a piece of text. A shell reads one word: pieces in quotes and without
// that touch, escapes, and line ends behind \, ^ or a backtick. The part below reads such words and only
// ADDS ranges, after every other rule, so nothing that another rule masks can show through it.
// A range that is only variables and placeholders.
const standIn = /^(?:(?:\$\{[^{}]*\}|\$\([^()]*\)|\$env:\w+|\$[A-Za-z_]\w*|%[A-Za-z_]\w*%|<[A-Za-z][\w -]*>|\{\{[ \t]*[\w.]+[ \t]*\}\}|%s|\[redacted\])[,.;)\]}]*)+$/i;
const isStandIn = value => value.length <= 2000 &&
  (standIn.test(value.replace(/^["'`]+|["'`]+$|""|''/g, '').replace(/(\[redacted\])["'](?=\[redacted\])/g, '$1')) || (value.startsWith('$(') && value.endsWith(')')));
const escapes = { n: '\n', r: '\r', t: '\t' };

// The character at `at` in text that was encoded `depth` times, and where the next one starts. null at
// the end of the text and at the quote that closes the string around it.
function unit(text, at, depth) {
  if (depth === 0) return at < text.length ? { char: text[at], next: at + 1 } : null;
  const first = unit(text, at, depth - 1);
  if (!first || first.char === '"') return null;
  if (first.char !== '\\') return first;
  const second = unit(text, first.next, depth - 1);
  return second && { char: escapes[second.char] ?? second.char, next: second.next };
}

// Where a line end behind the character before `at` ends, or 0.
function lineContinued(text, at, depth) {
  let next = unit(text, at, depth);
  while (next && (next.char === ' ' || next.char === '\t' || next.char === '\r')) next = unit(text, next.next, depth);
  return next?.char === '\n' ? next.next : 0;
}

// A backtick at the end of a line can also close `code` in a sentence: one opened in front of the word,
// on the same line.
function closesSpan(text, start) {
  let count = 0;
  for (let i = start - 1; i >= 0 && i >= start - 2000 && text[i] !== '\n' && !(text[i] === 'n' && text[i - 1] === '\\'); i--) {
    if (text[i] === '`') count++;
  }
  return count % 2 === 1;
}

// A string that is the last argument of a call.
const argument = /^(["'])[^"'\r\n]*\1[\])]/;

// One shell word from `start`. `parts` are the ranges to mask. A word that is one quoted piece keeps its
// quotes; a word of several pieces is one range with the quotes inside. With `colon` only what follows the
// first colon counts, and a quote that opened in front of the colon keeps its closing quote. `joined` tells that
// the old rules cannot read the word. With `code` the punctuation of a program ends it too.
function shellWord(text, start, depth, { colon = false, code = false } = {}) {
  const parts = [];
  let value = '';
  let found = !colon;
  let quote = '';
  let opened = 0;
  // The last range can still grow. `quoted` is the quote in front of it, if more of the word follows.
  let open = false;
  let quoted = -1;
  let colonAt = -1;
  let joined = false;
  let closed = false;
  let at = start;
  const take = (from, to, char) => {
    if (!found) {
      if (char === ':') {
        found = true;
        colonAt = from;
      }
      return;
    }
    value += char;
    if (!open) parts.push([from, to]);
    else {
      parts.at(-1)[1] = to;
      if (quoted !== -1) parts.at(-1)[0] = quoted;
      quoted = -1;
    }
    open = true;
  };
  for (let next; (next = unit(text, at, depth)); ) {
    const { char } = next;
    let end = next.next;
    if (quote !== "'" && quote !== "$'") {
      const after = char === '$' ? unit(text, end, depth) : null;
      if (!quote && after?.char === "'") {
        quote = "$'";
        opened = at;
        joined = true;
        at = after.next;
        continue;
      }
      if (after && (after.char === '{' || after.char === '(')) {
        // ${NAME:-x} and $(command) are one piece, also with colons and spaces.
        const close = after.char === '{' ? '}' : ')';
        let level = 0;
        let inside = end;
        let piece = char;
        for (let more, n = 0; n < 256 && (more = unit(text, inside, depth)) && !/[\r\n]/.test(more.char); n++) {
          piece += more.char;
          inside = more.next;
          if (more.char === after.char) level++;
          else if (more.char === close && --level === 0) break;
        }
        if (level === 0) {
          for (let i = at, n = 0; i < inside; n++) {
            const { next: past } = unit(text, i, depth);
            take(i, past, piece[n] === ':' ? '_' : piece[n]);
            i = past;
          }
          at = inside;
          continue;
        }
      }
      if (char === '$' && /^env:$/i.test(text.slice(end, end + 4))) {
        for (const each of '$env:') {
          take(at, at + 1, each === ':' ? '_' : each);
          at++;
        }
        continue;
      }
    }
    if (quote) {
      if (char === (quote === '"' ? '"' : "'")) {
        quote = '';
        closed = true;
        if (open) {
          if (parts.at(-1)[0] < opened) parts.at(-1)[1] = end;
          else if (opened > colonAt) quoted = opened;
          else open = false;
        }
      } else if (char === '\n' || char === '\r') break;
      else if (char === '\\' && quote !== "'") {
        const escaped = unit(text, end, depth);
        const continued = quote === '"' && escaped && /[\r\n]/.test(escaped.char) && lineContinued(text, end, depth);
        if (continued) end = continued;
        else if (escaped) {
          take(at, escaped.next, escaped.char);
          end = escaped.next;
          joined = true;
        }
      } else take(at, end, char);
      at = end;
      continue;
    }
    if (/[ \t\r\n;|&<>)]/.test(char)) break;
    // After a closing quote, such as in `password="a",host=b` or `["-u","a:b"]`, a program goes on.
    if (closed && (code ? /[,.:+\]}=([{]/ : /[,\]}]/).test(char)) break;
    // A written \n in a program's string ends the value there.
    if (code && char === '\\' && /[nrt]/.test(unit(text, end, depth)?.char ?? '')) break;
    if (char === '\\' || char === '^' || char === '`') {
      const continued = lineContinued(text, end, depth);
      if (continued && !(char === '`' && closesSpan(text, start))) {
        joined = true;
        // In front of the value the backtick is masked too: an older rule reads it as an opening quote.
        if (char === '`' && !value) take(at, end, char);
        at = continued;
        continue;
      }
      if (char === '`' && closed) break;
      if (char === '\\') {
        const escaped = unit(text, end, depth);
        if (escaped) {
          take(at, escaped.next, escaped.char);
          at = escaped.next;
          joined = true;
          continue;
        }
      }
    }
    if (char === '"' || char === "'") {
      if (at !== start) {
        const past = unit(text, end, depth);
        // A quote in front of a space or a comma closes the string around the command.
        if (!past || /[\s,;:)\]}|&<>.`]/.test(past.char) || (past.char === '\\' && /[nrt]/.test(unit(text, past.next, depth)?.char ?? ''))) break;
        // `os.environ["X"]` is code, also when a mark already stands in front of `"X")`.
        if (code && !closed && (/[[({,=]/.test(text[at - 1]) || (text[at - 1] === ']' && argument.test(text.slice(at, at + 200))))) {
          return { parts: [], value: '', joined: false, end: at };
        }
        joined = true;
      }
      quote = char;
      opened = at;
      at = end;
      continue;
    }
    if (closed) joined = true;
    take(at, end, char);
    at = end;
  }
  return { parts, value, joined, end: at };
}

// With no string around the word, an escaped quote can also be a quote mark in plain shell text. Then the
// longer of the two readings counts.
function readWord(text, start, { depth, alone }, options) {
  const word = shellWord(text, start, depth, options);
  if (!depth || !alone) return word;
  const plain = shellWord(text, start, 0, options);
  return plain.end > word.end ? plain : word;
}

// How often the text at `position` was encoded: the number of strings that are open there on its line and
// close again, otherwise what a quote at the start of the value or behind its colon shows. Positions must not go back.
function depthFinder(text) {
  const quotes = /["\n]/g;
  const open = [];
  let mark = quotes.exec(text);
  // A quote behind 0, 1, 3 or 7 backslashes belongs to a string of level 0, 1, 2 or 3.
  const level = at => {
    let run = 0;
    while (run < 15 && text[at - 1 - run] === '\\') run++;
    let count = 0;
    while (run % 2 === 1) {
      count++;
      run >>= 1;
    }
    return count;
  };
  const closer = /["\n]/g;
  const seen = [];
  const closes = (from, wanted) => {
    if (!(seen[wanted] >= from)) {
      closer.lastIndex = from;
      let match;
      while ((match = closer.exec(text)) && match[0] !== '\n' && level(match.index) > wanted);
      seen[wanted] = match ? match.index : text.length;
    }
    return text[seen[wanted]] === '"';
  };
  // Whether another quote of this level follows `at` on its line. Each line is searched once per level.
  const lines = [];
  const paired = (at, wanted) => {
    let line = lines[wanted];
    if (!line || at >= line.end) {
      let end = text.indexOf('\n', at);
      if (end === -1) end = text.length;
      let last = text.lastIndexOf('"', end);
      for (let looked = 0; last > at && level(last) !== wanted && looked < 1000; looked++) last = text.lastIndexOf('"', last - 1);
      line = lines[wanted] = { end, last };
    }
    return line.last > at;
  };
  return (position, valueAt) => {
    for (; mark && mark.index < position; mark = quotes.exec(text)) {
      if (mark[0] === '\n') {
        open.length = 0;
        continue;
      }
      const own = level(mark.index);
      let was = false;
      while (open.length && open.at(-1) >= own) was = open.pop() === own || was;
      if (!was) open.push(own);
    }
    const around = open.length && closes(position, open.at(-1)) ? open.length : 0;
    const first = /^(?:[^\s"\\$]{0,256}:)?(\\{0,7})"/.exec(text.slice(valueAt, valueAt + 272));
    // One escaped quote with no partner is a quote mark in plain shell text.
    let own = first ? Math.log2(first[1].length + 1) | 0 : 0;
    if (own && !around && !paired(valueAt + first[0].length - 1, own)) own = 0;
    // A shell escape such as \" makes the quote look deeper, so the strings around it count first.
    return { depth: Math.min(around || own, 3), alone: !around };
  };
}

// Spaces and line continuations in front of a value.
function skipBlank(text, at, depth) {
  let continued = false;
  for (let next; (next = unit(text, at, depth)); ) {
    if (next.char === ' ' || next.char === '\t') at = next.next;
    else if (/[\\^`]/.test(next.char)) {
      const past = lineContinued(text, next.next, depth);
      if (!past) break;
      at = past;
      continued = true;
    } else break;
  }
  return { at, continued };
}

const optionWord = /(?<![\w-])--?([a-z][\w-]{1,80})(?==|[ \t\\^`])|(?<![\w.-])sshpass[ \t]+-p/gi;
const assignmentWord = /(?<=^|[\s("'`]|\\[nrt]|\$env:)([a-z][\w.-]{1,80})=(?![=>])/gim;

// --password, sshpass -p and NAME= in front of a word that the older rules cannot read, or a long one.
function wordPlaces(text, pattern, add) {
  const depthAt = depthFinder(text);
  let through = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index < through) continue;
    const ssh = match[0].toLowerCase().startsWith('sshpass');
    const name = ssh ? 'password' : match[1];
    const password = passwordName.test(name);
    if (!password && !(pattern === optionWord ? optionName.test(name) : credentialKey.test(name.replace(tokenizer, '')))) continue;
    let start = match.index + match[0].length;
    const found = depthAt(match.index, start);
    let continued = false;
    if (pattern === optionWord) {
      if (text[start] === '=') start++;
      else ({ at: start, continued } = skipBlank(text, start, found.depth));
      // The next option is not a value.
      if (text[start - 1] !== '=' && text[start] === '-') continue;
    }
    const word = readWord(text, start, found, { code: true });
    const long = word.end - start > 4096;
    if (word.end - start > 256) through = word.end;
    if (!(word.joined || continued || long) || !word.value || !(password ? /(?:\S\s*){6}/.test(word.value) : looksLikeCredential(name, word.value))) continue;
    through = word.end;
    for (const [from, to] of word.parts) {
      if (!isStandIn(text.slice(from, to))) add(from, to, pattern === optionWord ? 'option' : 'assignment');
    }
  }
}

// ?token=, &client_secret= and ;Password= with more than 4,096 characters.
const parameterName = /(?<![\w.-])([\w.-]{1,80})=/g;
const queryValue = /[^\s&#"'`<>\\;,)\]}]*/y;
const connectionValue = /[^;\s"'`<>\\]*/y;

function longParameterPlaces(text, add) {
  parameterName.lastIndex = 0;
  for (let match; (match = parameterName.exec(text));) {
    const name = match[1];
    if (!credentialKey.test(name.replace(tokenizer, ''))) continue;
    const pattern = text[match.index - 1] === ';' ? connectionValue : queryValue;
    const start = parameterName.lastIndex;
    pattern.lastIndex = start;
    const value = pattern.exec(text)[0];
    if (value.length > 256) parameterName.lastIndex = start + value.length;
    if (value.length > 4096 && fieldLabel(name, value)) add(start, start + value.length, 'parameter');
  }
}

// A field in JSON that was encoded and pasted into text ends at a quote behind as many backslashes as its
// opening quote, or behind more in whole groups, which the value itself ends with. Fewer backslashes mean
// that the string around it ended.
function encodedFieldPlaces(text, add) {
  const lists = new Map();
  const after = (list, at) => {
    let low = 0;
    let high = list.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (list[middle][0] >= at) high = middle;
      else low = middle + 1;
    }
    return list[low];
  };
  const slashes = at => {
    let run = 0;
    while (text[at - 1 - run] === '\\') run++;
    return run;
  };
  let all;
  // Where the value that opens behind `run` backslashes ends, on the same line, or -1.
  const valueClose = (start, run) => {
    all ??= Array.from(text.matchAll(/["\n\r]/g), ({ 0: char, index }) => [index, char === '"' ? slashes(index) : -1]);
    if (!lists.has(run)) {
      lists.set(run, all.filter(([, n]) => n < run || (n - run) % (2 * run + 2) === 0));
    }
    const found = after(lists.get(run), start);
    if (!found || found[1] === -1) return -1;
    return found[0] - Math.min(found[1], run);
  };
  // In plain quotes too: a password that starts with an escaped quote or backslash is not a path.
  let through = 0;
  for (const match of text.matchAll(quotedField)) {
    const start = match.index + match[0].length;
    if (start < through || match[5] !== '"' || !/^\\["\\]/.test(text.slice(start, start + 2))) continue;
    if (!passwordName.test(match[2] ?? match[3] ?? match[4])) continue;
    const end = closingQuote(text, start, '"');
    if (end === -1) continue;
    through = end;
    if (!isStandIn(text.slice(start, end))) add(start, end, 'field');
  }
  through = 0;
  for (const match of text.matchAll(escapedField)) {
    const start = match.index + match[0].length;
    if (start < through) continue;
    const run = slashes(start - 1);
    if (run > 32) continue;
    const end = valueClose(start, run);
    if (end <= start) continue;
    const value = text.slice(start, end);
    // Without a deeper quote or a last backslash, the older rule has read the whole value. It takes a
    // password that starts with a backslash for a path, which in encoded text it need not be.
    const first = value.indexOf('"');
    let older = first === -1 ? value.length : first;
    while (value[older - 1] === '\\') older--;
    if (older === value.length && !(value[0] === '\\' && passwordName.test(match[2]))) continue;
    if (value.length > 4096) through = end;
    if (isStandIn(value) || !(passwordName.test(match[2]) || fieldLabel(match[2], value) || fieldLabel(match[2], value.slice(0, older)))) continue;
    through = end;
    add(start, end, 'field');
  }
}

// A rule can mask the front of a word only. A second pass would then read the mark with what follows it,
// so the words are read once more over the text as it will be stored, and the places mapped back.
function markedWordPlaces(text, ranges, add) {
  const spans = [];
  let view = '';
  let last = 0;
  for (const { start, end } of ranges) {
    view += text.slice(last, start);
    spans.push({ from: view.length, to: view.length + MARK.length, start, end });
    view += MARK;
    last = end;
  }
  view += text.slice(last);
  // The position in `text` of a position in the view. Inside a mark it is the edge of what the mark hides.
  const back = (at, edge) => {
    let low = 0;
    let high = spans.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (spans[middle].from >= at + (edge === 'end' ? 0 : 1)) high = middle;
      else low = middle + 1;
    }
    const span = spans[low - 1];
    if (!span) return at;
    return at < span.to + (edge === 'end' ? 1 : 0) ? span[edge] : span.end + at - span.to;
  };
  const mapped = (from, to, label) => add(back(from, 'start'), back(to, 'end'), label);
  if (view.includes('-')) wordPlaces(view, optionWord, mapped);
  if (view.includes('=')) wordPlaces(view, assignmentWord, mapped);
}

// `curlWords` holds where each curl command and each word after -u starts, and whether the rules that read
// one line found it.
function extraPlaces(text, curlWords, add) {
  if (curlWords.length) {
    const depthAt = depthFinder(text);
    const oneLine = new Set(curlWords.filter(entry => entry[2]).map(entry => entry[1]));
    let through = 0;
    for (const [command, start] of curlWords.sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
      if (start < through) continue;
      const word = readWord(text, start, depthAt(command, start), { colon: true });
      if (word.end - start > 256) through = word.end;
      // As above, a password that starts like a variable or a placeholder is kept, but not what follows it.
      for (const [from, to] of word.parts) {
        if (isStandIn(text.slice(from, to))) continue;
        // Those rules take a backslash at the end of the line with the password, so a second pass would.
        const slash = oneLine.has(start) && text[to] === '\\' && /^\r?\n/.test(text.slice(to + 1, to + 3));
        add(from, slash ? to + 1 : to, 'basic_auth');
      }
    }
  }
  if (text.includes('-')) wordPlaces(text, optionWord, add);
  if (text.includes('=')) {
    wordPlaces(text, assignmentWord, add);
    longParameterPlaces(text, add);
  }
  if (text.includes('\\')) encodedFieldPlaces(text, add);
}

const mysqlClients = new Set(['mysql', 'mysqldump', 'mariadb']);
const mysqlMention = /mysql|mariadb/i;

// `inside` tells whether a position belongs to a value that another rule found. A quote or a
// separator there is part of that value.
function mysqlPlaces(text, add, inside) {
  if (!mysqlMention.test(text)) return;
  for (const { 0: line, index } of text.matchAll(/[^\r\n]+/g)) {
    mysqlLinePlaces(line, (start, end) => add(index + start, index + end, 'option'), at => inside(index + at), 0);
  }
}

function nextMysqlQuotes(line, inside) {
  if (!line.includes('"') && !line.includes("'")) return null;
  const next = new Int32Array(line.length);
  let single = 0;
  let double = 0;
  for (let index = line.length - 1; index >= 0; index--) {
    if (line[index] === "'") {
      if (inside(index)) continue;
      next[index] = single;
      single = index;
    } else if (line[index] === '"') {
      if (inside(index)) continue;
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

// `add` and `inside` take positions in the line. A nested part starts at `offset` in it.
function mysqlLinePlaces(text, add, inside, depth, nextQuote, offset = 0) {
  if (!mysqlMention.test(text)) return;
  const commandEnd = /[|;&]/;
  const separator = /[\s|;&()<>]/;
  const wordChar = /\w/;
  if (depth === 0) nextQuote = nextMysqlQuotes(text, inside);
  // Nested scans share the line's table and ignore quotes beyond their substring.
  const quoteEnd = index => {
    const end = nextQuote[index + offset] - offset;
    return end > index && end < text.length ? end : -1;
  };
  let index = 0;
  let inClient = false;
  while (index < text.length) {
    if (separator.test(text[index])) {
      if (commandEnd.test(text[index]) && !inside(index + offset)) inClient = false;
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
        if (!apostrophe && optionStart !== start && !inside(index + offset)) {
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
        mysqlLinePlaces(text.slice(contentStart, contentEnd), add, inside, depth + 1, nextQuote, offset + contentStart);
      }
      continue;
    }
    if (contentStart === contentEnd) continue;
    const password = text.slice(contentStart, contentEnd);
    if (urlVariable.test(password) || placeholder.test(password)) continue;
    add(offset + contentStart, offset + contentEnd);
  }
}

// Under 8 characters nothing can match without "=", ":" or "@": every other shape is longer. Histories
// hold very many such strings.
const tiny = value => value.length < 8 && !/[=:@]/.test(value);

function byPosition(a, b) {
  return a.start - b.start || b.end - a.end;
}

// Joins ranges that overlap or touch. The widest one names the result, and the first of equals.
function mergeRanges(ranges) {
  const merged = [];
  for (const { start, end, label } of ranges.slice().sort(byPosition)) {
    const last = merged.at(-1);
    if (!last || start > last.end) {
      merged.push({ start, end, label, width: end - start });
      continue;
    }
    last.end = Math.max(last.end, end);
    if (end - start > last.width) Object.assign(last, { label, width: end - start });
  }
  return merged;
}

// The first of these merged ranges that ends after the position.
function nextRange(ranges, position) {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (ranges[mid].end <= position) low = mid + 1;
    else high = mid;
  }
  return ranges[low];
}

// Exact matches of the values this process knows. Two of them can overlap, so the search goes on one
// character after the start of each match.
function knownPlaces(text, context) {
  const places = [];
  const add = (start, end) => {
    const last = places.at(-1);
    if (last && start >= last.start && start <= last.end) last.end = Math.max(last.end, end);
    else places.push({ start, end, label: 'environment' });
  };
  if (context.known) {
    context.known.lastIndex = 0;
    for (let match; (match = context.known.exec(text));) {
      add(match.index, match.index + match[0].length);
      context.known.lastIndex = match.index + 1;
    }
  }
  if (context.extra) {
    let added = false;
    const masked = context.extra(text, (start, end) => {
      added = true;
      add(start, end);
    });
    // A caller that returns only text gives us the unchanged pieces around each match.
    if (!added && masked !== text) {
      let offset = 0;
      const parts = masked.split(MARK);
      for (let i = 1; i < parts.length; i++) {
        const start = offset + parts[i - 1].length;
        let end = text.length - parts.at(-1).length;
        if (text.startsWith(MARK, start)) end = start + MARK.length;
        else if (i < parts.length - 1) {
          let low = start + 1;
          while (low < end) {
            const mid = Math.floor((low + end) / 2);
            const prefix = text.slice(start, mid);
            if (context.extra(prefix) === prefix) low = mid + 1;
            else end = mid;
          }
        }
        if (!text.startsWith(MARK, start)) add(start, end);
        offset = end;
      }
    }
  }
  return mergeRanges(places);
}

// Where a value without quotes ends when the punctuation after it is left out. A closing bracket that
// was opened inside the value belongs to the value.
function valueEnd(text, start, end, marks) {
  const spare = {};
  while (end > start && marks.includes(text[end - 1])) {
    const close = text[end - 1];
    if (openers[close]) {
      const value = text.slice(start, end);
      spare[close] ??= value.split(close).length - value.split(openers[close]).length;
      if (spare[close]-- <= 0) break;
    }
    end--;
  }
  return end;
}

// The end of the masked range. A value of punctuation only is masked whole.
function maskEnd(text, start, end) {
  const last = valueEnd(text, start, end, ',.;)]}');
  return last > start ? last : end;
}

// A known part of a longer credential still leaves the rest to mask.
function assignmentPlaces(text, known, add) {
  if (!known.length) return;
  let i = 0;
  for (const match of text.matchAll(envAssignment)) {
    const [, prefix, name, quote, inner, bare] = match;
    if (!credentialKey.test(name)) continue;
    const start = match.index + prefix.length + (quote ? 1 : 0);
    const end = start + (inner ?? bare).length;
    while (i < known.length && known[i].start < start) i++;
    const part = known[i];
    if (part && part.end <= end && (part.start > start || part.end < end)) {
      add(start, quote ? end : maskEnd(text, start, end), 'assignment');
    }
  }
}

function passwordPlaces(text, known, add) {
  if (!/password|passwd|passphrase|pwd|token/i.test(text)) return;
  let through = 0, i = 0;
  for (const label of text.matchAll(passwordLabel)) {
    while (i < known.length && known[i].end <= label.index) i++;
    if (known[i]?.start <= label.index) continue;
    // "--password=", "?password=" and ";password=" have their own rules.
    if (label[2] === '=' && /[?&;-]/.test(text[label.index - 1] ?? '')) continue;
    let start = label.index + label[0].length;
    if (start < through || start === text.length || /\s/.test(text[start])) continue;
    const quote = /["'`]/.test(text[start]);
    let end = start;
    if (quote) {
      end = ++start;
      while (end < text.length && !/[\r\n]/.test(text[end]) && text[end] !== text[start - 1]) {
        if (text[end] === '\\' && end + 1 < text.length && !/[\r\n]/.test(text[end + 1])) end++;
        end++;
      }
    } else {
      while (end < text.length && !/[\s"'`]/.test(text[end])) end++;
      if (keptValue.test(text.slice(start, end))) continue;
      if (label[2] === ':') {
        const last = valueEnd(text, start, end, ',)]}');
        // A value of punctuation only stays whole, except for what closes the text around an empty field.
        if (last > start || emptyField.test(text.slice(start, end))) end = last;
      }
    }
    // A closing quote belongs to this value. It does not open the next one.
    through = quote ? end + 1 : end;
    const value = text.slice(start, end);
    if (!value || keptValue.test(value)) continue;
    const namesFolder = folderName.test(label[1]);
    if (namesFolder && folder.test(value) && label[0] === label[1] + '=' &&
        listingStart.test(text.slice(Math.max(0, label.index - 64), label.index))) continue;
    if (!quote) {
      // Keep paths, code references and instructions that follow an empty prompt.
      if (/[ \t]=/.test(label[0]) && /^[a-z_$][\w$]{0,80}(?:\.[a-z_$][\w$]{0,80}){1,16};?$/i.test(value)) continue;
      if (text[end] === ',' && /^[a-z_]*password[a-z_]*$/i.test(value)) continue;
      if (!namesFolder && /^(?:\.\.?\/|\/)[a-z/]+$/i.test(value)) continue;
      if (/^(?:password\)?|string;?|<password>|[a-z]+(?:\.[a-z]+)+|\w+\(\))$/i.test(value) ||
          /^[a-z]+_(?:password|token)_\w+,$/.test(value) ||
          /^(?:and|then)$/i.test(value) && text[end] === ' ') continue;
      const sentence = text.slice(start, start + 256);
      if (/^(?:follow|encrypted) /i.test(sentence) && prose.test(sentence)) continue;
    }
    const field = quote && label[2] === ':' && value.length <= 4096 && looksLikeCredential(label[1], value);
    add(start, quote ? end : maskEnd(text, start, end), field ? 'field' : 'assignment');
  }
}

// The rules of commit c36baf38. Each one reads the original text and only reports ranges. They keep
// their order, because a match cannot start inside a value that an earlier rule found.
function storedPlaces(text, known, add, found, curlWords) {
  let covered = [];
  let counted = 0;
  const earlier = () => {
    if (counted !== found.length) {
      covered = mergeRanges(found);
      counted = found.length;
    }
    return covered;
  };
  // `visit` can return the position where the search goes on.
  const each = (pattern, visit) => {
    const before = earlier();
    pattern.lastIndex = 0;
    for (let match; (match = pattern.exec(text));) {
      const next = pattern.lastIndex;
      const range = nextRange(before, match.index);
      if (range && range.start <= match.index) pattern.lastIndex = range.end;
      else pattern.lastIndex = visit(match) ?? next;
    }
  };

  // Values under a credential name that do not look like a credential by themselves.
  const rejected = [];
  const named = (name, value, start, label) => {
    const kind = fieldLabel(name, value);
    if (kind) add(start, start + value.length, kind === 'header' ? kind : label);
    else if (credentialKey.test(name.replace(tokenizer, ''))) rejected.push({ name, start, end: start + value.length, label });
  };
  const parameter = match => { named(match[2], match[3], match.index + match[1].length, 'parameter'); };
  const assigned = match => {
    const [, prefix, name, quote, inner, bare] = match;
    if (bare && bare.length <= 2000 && /^[a-z]+$/.test(name)) {
      if (bare === name && /[ \t]=[ \t]*$/.test(prefix)) return;
      if (/:[ \t]+$/.test(prefix) &&
          /^(?:(?:str|string|String|bytes|bool|boolean|number|int|undefined|required|optional|any)|[a-z]+(?:_(?:[a-z]+|\d{1,4}))+)[;)]$/.test(bare)) return;
    }
    named(name, inner ?? bare, match.index + prefix.length + (quote ? 1 : 0), 'assignment');
  };

  environmentTablePlaces(text, named);
  each(headers, match => {
    const [whole, prefix, content] = match;
    if (quotedCode.test(content) || keepHeader(content)) return;
    add(match.index + prefix.length, match.index + whole.length, 'header');
  });
  each(inlineHeader, match => { named(match[3], match[4], match.index + match[1].length, 'field'); });
  each(escapedHeader, match => { named(match[4], match[5], match.index + match[1].length, 'field'); });
  // These two read the value up to its closing quote, whatever its length. The search goes on after a
  // value, but inside a long one, because a long text can hold fields of its own.
  const readField = (name, start, end, next) => {
    if (end === -1) return undefined;
    named(name, text.slice(start, end), start, 'field');
    return end - start > 4096 ? start : next;
  };
  each(quotedField, match => {
    const start = match.index + match[0].length;
    const end = closingQuote(text, start, match[5]);
    return readField(match[2] ?? match[3] ?? match[4], start, end, end + 1);
  });
  each(escapedField, match => {
    const start = match.index + match[0].length;
    const end = closingQuote(text, start, '"', true);
    return readField(match[2], start, end, end);
  });
  each(assignment, assigned);
  each(envAssignment, assigned);
  each(queryParameter, parameter);
  each(leadingParameter, parameter);
  each(connectionField, parameter);

  const optionPlace = (match, offset) => {
    const [, prefix, name, quote, inner, bare] = match;
    const value = inner ?? bare;
    const start = offset + match.index + prefix.length + (quote ? 1 : 0);
    const dashPassword = prefix.endsWith('=') && passwordName.test(name) && inner?.startsWith('-');
    const secretOption = optionName.test(name) || passwordName.test(name);
    if (dashPassword || (secretOption && looksLikeCredential(name, value))) {
      add(start, start + value.length, 'option');
      return;
    }
    if (secretOption) rejected.push({ name, start, end: start + value.length, label: 'option' });
    // A quoted wrapper can contain options. Each level excludes its own quote, so at most two nest.
    if (!quote || !inner.includes('-')) return;
    option.lastIndex = 0;
    for (const nested of inner.matchAll(option)) optionPlace(nested, start);
  };
  each(option, match => { optionPlace(match, 0); });
  // Check the name before consuming a dashed value. A wrapper must leave inner options searchable.
  each(dashOption, match => {
    const name = match[1];
    if (!optionName.test(name) && !passwordName.test(name)) return undefined;
    const start = match.index + match[0].length;
    dashValue.lastIndex = start;
    const value = dashValue.exec(text)[0];
    if (!passwordName.test(name) && !looksLikeCredential(name, value)) return undefined;
    add(start, start + value.length, 'option');
    return start + value.length;
  });

  const before = earlier();
  mysqlPlaces(text, add, at => nextRange(before, at)?.start <= at);
  each(sshPassword, match => {
    const [, prefix, double, single, bare] = match;
    const password = double ?? single ?? bare;
    if (urlVariable.test(password) || placeholder.test(password)) return;
    const start = match.index + prefix.length + (bare === undefined ? 1 : 0);
    add(start, start + password.length, 'option');
  });
  const basicPlace = match => {
    const [, prefix, quote, quotedUser, quoted, bareUser, bare] = match;
    const start = match.index + prefix.length + (quote ? 1 + quotedUser.length : bareUser.length);
    add(start, start + (quoted ?? bare).length, 'basic_auth');
    // These rules also find a -u that the reading of the command passes over.
    curlWords.push([match.index, match.index + prefix.length, true]);
  };
  each(basicAuth, basicPlace);
  curlPlaces(text, add, curlWords);
  // A ";" or "|" inside a value found above, such as a cookie, does not end the curl command.
  if (before.length) {
    let inCurl = false;
    each(curlStep, match => {
      if (match[1] !== undefined && inCurl) basicPlace(match);
      inCurl = match[0] === 'curl';
    });
  }
  for (const pattern of [oldUrlCredentials, urlCredentials]) {
    each(pattern, match => {
      const [whole, scheme, user, password] = match;
      // redis://:${REDIS_PASSWORD}@host is a template, not a password.
      if (!user && urlVariable.test(password)) return;
      const start = match.index + scheme.length;
      let end = match.index + whole.length - 1;
      const stop = password.search(/[,;()[\]|]/);
      if (stop !== -1) {
        const at = password.lastIndexOf('@', stop);
        // "http://localhost:3000,admin@example.com" is a port, a separator and an address.
        if (at === -1 && /^\d{1,5}$/.test(password.slice(0, stop))) return;
        // "u:p@db1:5432,db2:5432,ops@example.com": the credentials end at the @ in front of the host list.
        if (at !== -1) end = start + user.length + 1 + at;
      }
      add(start, end, 'url_credentials');
    });
  }

  const keyEnds = privateKeyPlaces(text, add);
  for (const [label, pattern, wanted] of tokens) {
    each(pattern, match => {
      if (!wanted || wanted(match[0])) add(match.index, match.index + match[0].length, label);
    });
    // The dashes at the end of a private key do not hide a token right after them.
    const direct = new RegExp(pattern.source, pattern.flags.replace('g', 'y'));
    for (const end of keyEnds) {
      direct.lastIndex = 0;
      const match = direct.exec(text.slice(end));
      if (match && (!wanted || wanted(match[0]))) add(end, end + match[0].length, label);
    }
  }

  // A password with another credential inside is masked whole. So is a credential when letters or
  // digits stand right against a known value in it.
  const all = earlier();
  for (const { name, start, end, label } of rejected) {
    let whole = passwordName.test(name) && nextRange(all, start)?.start < end;
    let last = end;
    for (let part = nextRange(known, start); !whole && part?.start < end; part = nextRange(known, part.end)) {
      whole = (part.start > start && /\w/.test(text[part.start - 1])) || (part.end < end && /\w/.test(text[part.end]));
      if (whole && !/["'`]/.test(text[start - 1] ?? '')) last = maskEnd(text, start, end);
    }
    if (whole) add(start, last, label);
  }
}

// Every rule reports ranges of the original text. The text is replaced once, at the end.
function redactText(value, context) {
  if (!context.extra && tiny(value)) return value;
  const known = knownPlaces(value, context);
  const found = [];
  const add = (start, end, label) => {
    // Only a value that is exactly the mark has nothing left to hide.
    if (end <= start || (value.startsWith('[redacted', start) && exactMark.test(value.slice(start, end)))) return;
    found.push({ start, end, label });
  };
  const curlWords = [];
  storedPlaces(value, known, add, found, curlWords);
  assignmentPlaces(value, known, add);
  passwordPlaces(value, known, add);
  extraPlaces(value, curlWords, add);
  if (found.length) markedWordPlaces(value, mergeRanges(known.concat(found)), add);
  if (!known.length && !found.length) return value;
  const pieces = [];
  let last = 0;
  for (const { start, end, label } of mergeRanges(known.concat(found))) {
    tally(context, label);
    pieces.push(value.slice(last, start), MARK);
    last = end;
  }
  pieces.push(value.slice(last));
  return pieces.join('');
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
  if (context.plainKeys.has(token) || (!context.extra && token.length < 10 && !/[=:@]/.test(token))) return null;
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
  const password = key !== null && /^(?:password|passwd|passphrase|pwd)$/i.test(key);
  const label = key === null ? null : fieldLabel(key, original);
  let redacted;
  if (label || (password && original && !keptValue.test(original) && !(folderField.test(key) && folder.test(original)))) {
    const exact = knownPlaces(original, context).some(place => place.start === 0 && place.end === original.length);
    tally(context, exact ? 'environment' : label || 'field');
    redacted = MARK;
  } else redacted = redactValue(original, context, depth);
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
  if (!context.extra && tiny(value)) return value;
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

function knownValues(env, additional = []) {
  const values = Object.entries(env)
    // Limits and flags such as MAX_OUTPUT_TOKENS=32000 match by name; replacing short or numeric
    // values would blank out timestamps and ordinary words across the whole record. A variable
    // that names a file or folder holds a location, and paths appear all over ordinary history.
    .filter(([name, value]) => value && value.length >= 8 && !/^\d+$/.test(value) && !MARK.includes(value) &&
      /(?:API_?KEY|PRIVATE_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTHORIZATION|CUSTOM_HEADERS)/i.test(name) &&
      !/_(?:FILE|PATH|DIR|HELPER)$/i.test(name) && !ordinaryValue(value) && !environmentMetadata(name, value))
    .map(([, value]) => value).concat(additional);
  const unique = [...new Set(values)].sort((a, b) => b.length - a.length);
  return unique.length ? new RegExp(unique.map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g') : null;
}

// Returns a function that redacts one stored text value. `counts` collects how often each kind of
// pattern matched. It holds labels and numbers only, never a value. Pass `{ id }` with a record that
// carries its own ID, such as a match: that ID stays and everything else is redacted. `extra` masks
// what only the caller knows, on each decoded string.
function redactor({ env = process.env, counts = null, extra = null, values = [] } = {}) {
  const context = { known: knownValues(env, values), counts, extra, plainKeys: new Set() };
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
