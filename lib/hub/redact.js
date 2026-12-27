'use strict';

// Best-effort credential redaction for everything the hub stores: spar matches, imported history,
// captured sessions, and the cleanup in `spar hub redact`. Pure string work: no files, no SQLite.
//
// Stored text can hold megabytes on one line (base64 images in session files), so every loop over
// unbounded input is either one character class or has a fixed limit. V8 overflows its stack on an
// alternation repeated across megabytes, and an unbounded name scan turns quadratic.

const MARK = '[redacted]';

const credentialKey = /secret|password|passwd|passphrase|token|api[_-]?key|private[_-]?key|access[_-]?key|account[_-]?key|auth[_-]?key|subscription[_-]?key|credential|(?:^|[_-])pwd$|_(?:pass|pw)$|^(?:pass|pw|bearer)$|(?:^|-)auth$/i;
// A tokenizer setting names an encoding. It is not a credential.
const tokenizer = /tokeni[sz](?:ers?|ed|ing|ation|e)?/gi;
const headerKey = /^(?:(?:proxy-)?authorization|cookie|set-cookie)$/i;
const { templateHeader } = require('./template-header');
// The next header rule. It is only used to compare a copy that another version masked.
let nextRule = false;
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
// A name written as variables are: db_password_2024, apiToken.
const variableName = /^(?:[A-Za-z_$]+|[a-z]+\d{0,3}(?:_[a-z0-9]+)+|[a-z]+(?:[A-Z][a-z]+)+\d{0,3})$/;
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
const passwordLabel = /(?<!\w)(\w{0,80}(?:password|passwd|passphrase|pwd|_pass|_pw)|token(?=[ \t]*[:=][ \t]*\$))[ \t]*(:|=(?!(?:={1,2}|>)\s))[ \t]*/gi;
// PWD=/folder at the start of a line, as an environment listing prints it, names a folder. So does the
// field "cwd" or "pwd" of a tool result. In a sentence the value can be a password.
const folderName = /^(?:old)?pwd$/i;
const folder = /^(?:~?\/|[a-z]:[\\/])/i;
// A field or listing line named pwd or cwd that holds a folder path. In a sentence pwd can be a password,
// so a label counts only when nothing but indentation or "export" stands in front of it on its line.
const folderMark = /^(?:old)?pwd$|^cwd$/i;
const folderLine = (text, at, name, value) => folderMark.test(name) && folder.test(value) &&
  listingStart.test(text.slice(Math.max(0, at - 64), at));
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
const environmentTable = /^[ \t]*Name[ \t]{2,}Value[ \t]*\r?\n[ \t]*-{2,}[ \t]{2,}-{2,}[ \t]*\r?\n/gm;
const environmentRow = /(([a-z_][\w.-]{0,80})[ \t]{2,})([^\r\n]*)(\r?\n|$)/iy;
// SECRET=value in front of a command or inside one, such as `docker run -e`, and key=value log fields.
// The command can also open a quoted string, as in an error that quotes it: "API_KEY=value node ...".
const envAssignment = /((?:^|[\s("'`])([a-z][\w.-]{1,80})=)(?:(["'])((?:(?!\3)[^\\\r\n])+)\3|([^\s"'`;&|()<>\\]{1,4096}))(?=[\s;|)\]},]|$)/gi;
const powershellAssignment = /(\$env:([a-z_]\w{0,79})[ \t]*=[ \t]*)(?:(["'])((?:(?!\3)[^\r\n`]){1,4096})\3|([^\s"'`;&|()<>{},]{1,4096}))(?=[\s;|&)}\]#,"'`]|\.(?:\s|$)|$)/gi;
// A header without quotes behind curl's -H or --header. The value is one word, so an address after it
// stays. A scheme word stays in front of it.
const headerOption = /((?<![\w-])(?:-H|--header)(?:=|[ \t]+)([\w-]{1,80}):[ \t]*(?:(?:Bearer|Basic|Token|Digest|ApiKey|Negotiate|NTLM)[ \t]+)?)([^\s"'`;&|()<>\\]{1,4096})/g;
// A bare number of 8 or more digits under a quoted name, in JSON that is part of other text.
const numberField = /(?<=")([\w-]{1,80})(\\{0,32}"[ \t]*:[ \t]*)(\d{8,})(?![\w.])/g;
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
// A name can end in a short password word after an underscore, as in DB_PASS and user_pw. "compass",
// "bypass" and "--pass-through" do not.
const passwordName = /(?:password|passwd|passphrase)$|(?:^|[_-])pwd$|_(?:pass|pw)$|^(?:pass|pw)$/i;
const shortName = /(?:^|_)(?:pass|pw)$/i;
// An option whose last word is a password word, as in --db-pass. These words before "pass" name a run or
// a switch, as in --two-pass.
const passOption = /-(?:pass|pw)$/i;
const passFlag = /(?:^|-)(?:one|two|three|single|double|first|second|third|last|multi|next|low|high|band|all|each|per|no|skip|ask|by)-pass$/i;
// The name an option is judged by: --db-pass counts as DB_PASS does.
const optionAsName = name => passOption.test(name) && !passFlag.test(name) ? name.replaceAll('-', '_') : name;
// "pass" also means a run of something. A count or a result word after such a name is kept, as in
// "tests_pass: 12" and "first_pass: completed".
const shortResult = /^(?:\d{1,5}|true|false|yes|no|none|null|ok|done|complete|completed|passed|failed|skipped|finished|success|successful|pending)[,;.)\]}]*$/i;
const optionName = /(?:password|passwd|pwd|passphrase|token|secret|secret[_-]?key|api[_-]?key|access[_-]?key|private[_-]?key|auth[_-]?key)$/i;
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
const lineStop = /[ \t]*(?:$|\r?\n|\\[rnt]|["'])/y;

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
  ['bot_token', /(?:(?<![\w-])|(?<=\/bot))\d{6,12}:AA[A-Za-z0-9_-]{30,35}(?![A-Za-z0-9_-])/g],
  ['aws_key_id', /(?<![\w-])(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ['google_api_key', /(?<![\w-])AIza[a-zA-Z0-9_-]{35}(?![a-zA-Z0-9_-])/g],
  ['jwt', /(?<![\w-])eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]{8,}/g],
  ['service_token', /(?<![\w-])(?:glpat-[a-zA-Z0-9_-]{20,}|npm_[a-zA-Z0-9]{36,}|hf_[a-zA-Z0-9]{30,}|ya29\.[a-zA-Z0-9_-]{20,}|[sr]k_(?:live|test)_[a-zA-Z0-9]{16,}|SG\.[a-zA-Z0-9_-]{16,}\.[a-zA-Z0-9_-]{16,}|tskey-[a-z]+-[a-zA-Z0-9]+-[a-zA-Z0-9]{8,}|xapp-\d-[a-zA-Z0-9-]{10,})/g],
];

function tally(context, label, start, end) {
  if (context.counts) context.counts[label] = (context.counts[label] || 0) + 1;
  if (context.hits) context.hits.push({ label, start, end });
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
  const parts = value.split('/');
  if (parts.length > 1 && parts.every(p => /^[a-z0-9]{8,}$/i.test(p) && /[a-z]/i.test(p) && /\d/.test(p))) return true;
  // Also keep recognizing two short groups of three letters and three digits.
  if (/^[a-z]{3}-?\d{3}_?\/[a-z]{3}\d{3}$/i.test(value)) return true;
  for (const [part] of value.matchAll(/[^/]+/g)) {
    if (randomApiPart(part)) return true;
  }
  return false;
}

function looksLikeCredential(name, value) {
  if (shortName.test(name) && shortResult.test(value)) return false;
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
function plainHeader(text, name) {
  // Prose and code are short. A value of many KiB is data.
  return text.length <= 2000 && (prose.test(text) || (nextRule && text.includes('${') ? templateHeader(name, text) : placeholder.test(text)) || code.test(text) ||
    typed.test(text) || (text.length <= 32 && camel.test(text)));
}

function keepHeader(value, name) {
  const text = value.trim();
  if (!/\w/.test(text) || markedHeader.test(text)) return true;
  // A mark next to other text exempts nothing: the value must pass with the mark and without it.
  return plainHeader(text, name) && (!text.includes(MARK) || plainHeader(text.replaceAll(MARK, '').trim(), name));
}

// 'header' or 'field' when the named value should be replaced, otherwise null.
function fieldLabel(name, value) {
  if (headerKey.test(name)) return keepHeader(value, name) ? null : 'header';
  const dockerCredential = /^(?:auth|identitytoken)$/.test(name) &&
    /^[a-z0-9+/_~.-]{12,}={0,2}$/i.test(value);
  const bearerCredential = value.length <= 2000 && /^bearer$/i.test(name) && /^[a-z0-9+_~-]{12,}={0,2}$/i.test(value) && !/^(?:[a-z]+(?:[_-][a-z]+)+|[A-Z]+(?:[_-][A-Z]+)+)$/.test(value) && !/^[A-Za-z][a-z]*(?:[A-Z][a-z]+)+$/.test(value);
  // The patterns overflow on several million characters, so the start of the value decides.
  return (credentialKey.test(name.replace(tokenizer, '')) && looksLikeCredential(name, value.slice(0, 1000000))) || dockerCredential || bearerCredential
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
      if (!first) continue; if (!/[0-9+/]/.test(first[1])) { lineStop.lastIndex = keyLine.lastIndex; if (first[1].length < 32 || !/[A-Z]/.test(first[1]) || !/[a-z]/.test(first[1]) || !/\n|\\n/.test(text.slice(start, keyLine.lastIndex - first[1].length)) || !lineStop.test(text)) continue; }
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

// Every table in the text, wherever it starts. A table ends at the first line that is no row.
function environmentTablePlaces(text, named) {
  for (const heading of text.matchAll(environmentTable)) {
    environmentRow.lastIndex = heading.index + heading[0].length;
    for (let row; (row = environmentRow.exec(text));) {
      const [, prefix, name, value] = row;
      named(name, value.trimEnd(), row.index + prefix.length, 'assignment');
    }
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
    const past = credentials(next);
    if (past) words.push([next, 'curl']);
    return past || next;
  };

  const read = new Uint8Array(text.length);
  const command = at => {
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

// ?token=, &client_secret= and ;Password= with more than 4,096 characters. The rules above stop there. The
// last rule has marks at these names too, but it leaves a plain value to the rules above, so this rule stays.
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

// The last rule. The rules above read a value as a piece of text, so a password that is written in several
// pieces shows. Reading shell text exactly is not possible from a fragment, so this rule does not try: a
// value that is not plainly one piece hides the rest of its line. It only adds ranges.
// The forms that stand for a value. None of them is a password.
const holder = String.raw`(?:\$\{[\w.]{1,80}\}|\$[A-Za-z_]\w{0,79}|%[A-Za-z_]\w{0,79}%|<[A-Za-z][\w -]{0,80}>|\{\{?[ \t]{0,8}[A-Za-z_][\w.]{0,80}[ \t]{0,8}\}?\}|%s)`;
// Alone, or as a pair. The mark stands alone or behind a placeholder.
const holders = String.raw`(?:\[redacted\]|${holder}(?::(?:${holder}|\[redacted\]))?)`;
// Behind -u, --user, -U and --proxy-user, $env:NAME stands for a value too: the rules above keep it only
// there. The user name can also be a plain name, or a variable with a default name. `:[redacted]` is what
// stays of a password without a user name, so it is finished too.
const userHolder = String.raw`(?:\$env:\w{1,80}|${holder})`;
const userHolders = String.raw`(?:\[redacted\]|${userHolder}(?::(?:${userHolder}|\[redacted\]))?|(?:[\p{L}\p{N}_./@%+~-]+|\$\{[A-Za-z_]\w{0,79}:-[\w.@-]{0,80}\}):(?:${userHolder}|\[redacted\])|:\[redacted\])`;
// After a quoted piece or a placeholder: a space, the end, or closing punctuation and then one of those.
const follow = String.raw`(?=(?:[,;)\]}]+)?(?!\S))`;
const standing = new RegExp(String.raw`(["']?)${holders}\1${follow}`, 'uy');
const standingUser = new RegExp(String.raw`(["']?)${userHolders}\1${follow}`, 'uy');
const plainCommand = new RegExp(String.raw`(?:[\p{L}\p{N}_./@:%+~-]+(?!\S)|(["'])[^\\\r\n"']*\1${follow})`, 'uy');
const followsQuote = new RegExp(follow, 'y');
// What joins a closed quoted value: a whole letter or digit, a quote, a backslash or "$".
const joinsValue = /[\p{L}\p{N}"'\\$]/uy;

const optionMark = /(?<![\w-])--?([a-z][\w-]{1,80})(?:=|[ \t]+(?![ \t-]))/gi;
const sshMark = /(?<![\w.-])sshpass[ \t]+-p[ \t]+(?![ \t])/gi;
// The password can stand directly behind a lower-case -p. -P names the prompt.
const sshAttached = /(?<![\w.-])sshpass[ \t]+-p(?=\S)/g;
// The older rules for a name and its value, up to where the value starts.
const nameMarks = [
  quotedField,
  escapedField,
  /^([ \t]*(?:export[ \t]+|\$env:)?([\w-]+)[ \t]*[=:][ \t]*)/gim,
  /((?:^|[\s("'`])([a-z][\w.-]{1,80})=)/gi,
  /([?&]([\w.-]{1,80})=)/g,
  /(;[ \t]*([a-z]\w{0,79})=)/gi,
  passwordLabel,
];
const secretName = value => credentialKey.test(value.replace(tokenizer, '')) || passwordName.test(value);

// The first match of a pattern at or behind a position. Positions that only grow cost one pass.
function finder(text, pattern) {
  let found = -1;
  return at => {
    if (found < at) {
      pattern.lastIndex = at;
      const match = pattern.exec(text);
      found = match ? match.index : text.length;
    }
    return found;
  };
}

// Where hidden text ends that starts at `start`: at the end of its line, or of a later line while the line
// ends in \, ^ or a backtick or a quote that was opened in it is open. At most 20 lines, and a further line
// is taken only when it ends within 8,192 characters of the start. The first line is never cut.
function hiddenEnds(text) {
  const states = ['', '"', "'"];
  let line = { from: 0, end: -1 };
  const chains = new Map();
  const step = (state, at) => {
    const char = text[at];
    if (char === '\\' && state !== 2) return [state, at + 2];
    if (state === 0) return [char === '"' ? 1 : char === "'" ? 2 : 0, at + 1];
    return [char === states[state] ? 0 : state, at + 1];
  };
  // The quote state at the end of the line, for a reader that starts at each position of it.
  const scan = from => {
    let end = text.indexOf('\n', from);
    if (end === -1) end = text.length;
    const table = [new Uint8Array(end - from + 2), new Uint8Array(end - from + 2), new Uint8Array(end - from + 2)];
    for (let state = 0; state < 3; state++) table[state][end - from] = table[state][end - from + 1] = state;
    for (let at = end - 1; at >= from; at--) {
      for (let state = 0; state < 3; state++) {
        const [next, past] = step(state, at);
        table[state][at - from] = table[next][past - from];
      }
    }
    line = { from, end, table };
  };
  const goesOn = (end, state) => {
    let last = end;
    if (text[last - 1] === '\r') last--;
    return state !== 0 || text[last - 1] === '\\' || text[last - 1] === '^' || text[last - 1] === '`';
  };
  // The ends of the lines behind a line end, with the state carried over: at most 19.
  const chain = (end, state) => {
    const key = end * 3 + state;
    let ends = chains.get(key);
    if (ends) return ends;
    ends = [];
    for (let at = end, open = state; ends.length < 19 && at < text.length && goesOn(at, open); ) {
      let next = text.indexOf('\n', at + 1);
      if (next === -1) next = text.length;
      // A line beyond the limit is never read.
      for (let i = at + 1; i < Math.min(next, at + 8193); ) [open, i] = step(open, i);
      ends.push(next);
      at = next;
    }
    chains.set(key, ends);
    return ends;
  };
  // Starts must not go back.
  return start => {
    if (start > line.end) scan(start);
    let end = line.end;
    const state = line.table[0][start - line.from];
    for (const next of chain(end, state)) {
      if (next - start > 8192) break;
      end = next;
    }
    return text[end - 1] === '\r' ? end - 1 : end;
  };
}

// `words` holds where the rules above found a password behind -u or -p.
function lastPlaces(text, words, hidden, add) {
  const marks = [];
  for (const [start, kind] of words) marks.push({ start, kind });
  for (const match of text.matchAll(optionMark)) {
    const name = optionAsName(match[1]);
    if (optionName.test(name) || passwordName.test(name)) marks.push({ start: match.index + match[0].length, kind: 'option' });
  }
  for (const pattern of [sshMark, sshAttached]) {
    for (const match of text.matchAll(pattern)) marks.push({ start: match.index + match[0].length, kind: 'ssh' });
  }
  for (const pattern of nameMarks) {
    for (const match of text.matchAll(pattern)) {
      let start = match.index + match[0].length;
      let name = match[2];
      if (pattern === quotedField) {
        start--;
        name = match[2] ?? match[3] ?? match[4];
      } else if (pattern === escapedField) {
        start--;
        while (text[start - 1] === '\\') start--;
      } else if (pattern === passwordLabel) name = match[1];
      const value = text.slice(start, start + 48).replace(/^\\{0,32}["'`]?/, '');
      if (folderMark.test(name ?? '') && folder.test(value) && (pattern === quotedField || pattern === escapedField ||
          folderLine(text, match.index, name, value))) continue;
      if (pattern === passwordLabel || secretName(name)) {
        marks.push({ start, kind: 'name', tight: text[start - 1] === '=' && /[\w.\\"'-]/.test(text[start - 2] ?? '') });
      }
    }
  }
  marks.sort((a, b) => a.start - b.start);

  const hiddenEnd = hiddenEnds(text);
  const space = finder(text, /\s/g);
  const quote = finder(text, /["']/g);
  const single = finder(text, /['\r\n]/g);
  const double = finder(text, /["\r\n]/g);
  const backslash = finder(text, /\\/g);
  const escapedEnd = finder(text, /[`^]\\/g);
  // Whether a value behind a secret name is joined or goes on.
  const joined = ({ start, tight }) => {
    const open = text[start];
    if (open === '"' || open === "'") {
      const close = (open === '"' ? double : single)(start + 1);
      if (text[close] !== open || backslash(start + 1) < close) return true;
      if (tight) {
        followsQuote.lastIndex = close + 1;
        return !followsQuote.test(text);
      }
      joinsValue.lastIndex = close + 1;
      return joinsValue.test(text);
    }
    const end = space(start);
    if (quote(start) < end || escapedEnd(start) + 1 < end) return true;
    const last = text[end - 1];
    // A backslash in front of any space, but a line end, joins the next word.
    if (last === '\\' && end < text.length && text[end] !== '\n' && text[end] !== '\r') return true;
    return (end === text.length || text[end] === '\n' || text[end] === '\r') && (last === '\\' || last === '^' || last === '`');
  };

  let through = 0;
  // The latest quoted value of each kind of quote, with the place of its closing quote.
  const quoted = new Map();
  for (const mark of marks) {
    const { start, kind } = mark;
    if (start >= text.length || /\s/.test(text[start])) continue;
    const opening = text[start];
    if (opening === '"' || opening === "'") {
      const close = (opening === '"' ? double : single)(start + 1);
      if (text[close] === opening && quoted.get(opening)?.start !== start) quoted.set(opening, { start, close });
    }
    if (kind !== 'name') {
      const exempt = kind === 'curl' ? standingUser : standing;
      exempt.lastIndex = start;
      if (exempt.test(text)) continue;
      plainCommand.lastIndex = start;
      const found = plainCommand.exec(text);
      if (found) {
        let from = start + (found[1] ? 1 : 0);
        const to = start + found[0].length - (found[1] ? 1 : 0);
        // Behind -u the user name and the first colon stay, and the password has no minimum.
        const colon = kind === 'curl' ? text.slice(from, to).indexOf(':') : -1;
        from += colon + 1;
        // Otherwise a plain value is left to the rules above, and hidden whole when they hide a part of it,
        // so a second pass finds nothing new. -p has no minimum, and those rules stop at 4,096 characters.
        const part = nextRange(hidden, from);
        if (to > from && (colon >= 0 || part?.start < to || to - from > 4096 || kind === 'ssh')) {
          add(from, to, part?.start < to ? part.label : kind === 'curl' ? 'basic_auth' : 'option');
        }
        continue;
      }
    } else if (!joined(mark)) continue;
    // A mark inside text that is hidden can reach further.
    const end = hiddenEnd(start);
    if (end <= through) continue;
    // A place that starts at the closing quote of a value hidden by the rules above takes the opening quote
    // with it. Alone, that quote would open a value that a second pass hides.
    let from = start;
    const before = nextRange(hidden, start - 1);
    if ((text[start] === '"' || text[start] === "'") && before?.end === start && text[before.start - 1] === text[start]) from = before.start - 1;
    // An earlier value whose closing quote is hidden here counts as open: it is hidden from its own start.
    for (let moved = true; moved; ) {
      moved = false;
      for (const value of quoted.values()) {
        if (value.start < from && value.close >= from && value.close < end) {
          from = value.start;
          moved = true;
        }
      }
    }
    // A place that reaches further keeps the label of what the rules above found in it.
    const part = nextRange(hidden, from);
    add(from, end, part?.start < end ? part.label : kind === 'curl' ? 'basic_auth' : kind === 'name' ? 'assignment' : 'option');
    through = end;
  }
}

const mysqlClients = new Set(['mysql', 'mysqldump', 'mariadb']);
const mysqlMention = /mysql|mariadb/i;

// `inside` tells whether a position belongs to a value that another rule found. A quote or a
// separator there is part of that value.
function mysqlPlaces(text, add, inside, mark) {
  if (!mysqlMention.test(text)) return;
  for (const { 0: line, index } of text.matchAll(/[^\r\n]+/g)) {
    mysqlLinePlaces(line, (start, end) => add(index + start, index + end, 'option'), at => inside(index + at), 0, undefined, 0, at => mark(index + at));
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
function mysqlLinePlaces(text, add, inside, depth, nextQuote, offset, mark) {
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
        mysqlLinePlaces(text.slice(contentStart, contentEnd), add, inside, depth + 1, nextQuote, offset + contentStart, mark);
      }
      continue;
    }
    if (contentStart === contentEnd) continue;
    const password = text.slice(contentStart, contentEnd);
    if (urlVariable.test(password) || placeholder.test(password)) continue;
    mark(offset + (wrappedOption ? contentStart : optionStart));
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
  if (!/password|passwd|passphrase|pwd|token|_pass|_pw/i.test(text)) return;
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
    if (!value || keptValue.test(value) || (shortName.test(label[1]) && shortResult.test(value))) continue;
    const namesFolder = folderName.test(label[1]);
    if (folderLine(text, label.index, label[1], value)) continue;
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
function storedPlaces(text, known, add, found, words) {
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

  // Inside a command or a call, a bracket or a comma behind a value without quotes is not part of it. In
  // code a variable stands there: login(user, token=oauth2_access_token).
  const inline = match => {
    const [whole, prefix, name, , , bare] = match;
    if (bare === undefined) return assigned(match);
    const value = bare.slice(0, valueEnd(bare, 0, bare.length, ',)]}') || bare.length);
    const variable = value.length <= 2000 && variableName.test(value);
    if (value === bare && variable && text[match.index + whole.length] === ')') return undefined;
    // Where the shorter value would no longer be hidden, the whole one is judged as written.
    if (value !== bare && (passwordName.test(name) || variable || keptValue.test(value) || !fieldLabel(name, value))) return assigned(match);
    named(name, value, match.index + prefix.length, 'assignment');
  };
  environmentTablePlaces(text, named);
  each(headerOption, match => { named(match[2], match[3], match.index + match[1].length, 'header'); });
  each(numberField, match => {
    const [, name, between, digits] = match;
    const start = match.index + name.length + between.length;
    if (secretNumber(name, digits)) add(start, start + digits.length, 'field');
  });
  each(headers, match => {
    const [whole, prefix, content] = match;
    if (quotedCode.test(content) || keepHeader(content, /([\w-]+):[ \t]*$/.exec(prefix)[1])) return;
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
  each(envAssignment, inline);
  each(powershellAssignment, assigned);
  each(queryParameter, parameter);
  each(leadingParameter, parameter);
  each(connectionField, parameter);

  const optionPlace = (match, offset) => {
    const [, prefix, written, quote, inner, bare] = match;
    const name = optionAsName(written);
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
    const name = optionAsName(match[1]);
    if (!optionName.test(name) && !passwordName.test(name)) return undefined;
    const start = match.index + match[0].length;
    dashValue.lastIndex = start;
    const value = dashValue.exec(text)[0];
    if (!passwordName.test(name) && !looksLikeCredential(name, value)) return undefined;
    add(start, start + value.length, 'option');
    return start + value.length;
  });

  const before = earlier();
  mysqlPlaces(text, add, at => nextRange(before, at)?.start <= at, at => words.push([at, 'mysql']));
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
    words.push([match.index + prefix.length, 'curl']);
  };
  each(basicAuth, basicPlace);
  curlPlaces(text, add, words);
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
  const words = [];
  storedPlaces(value, known, add, found, words);
  assignmentPlaces(value, known, add);
  passwordPlaces(value, known, add);
  lastPlaces(value, words, mergeRanges(known.concat(found)), add);
  if (value.includes('=')) longParameterPlaces(value, add);
  if (!known.length && !found.length) return value;
  const pieces = [];
  let last = 0;
  for (const { start, end, label } of mergeRanges(known.concat(found))) {
    tally(context, label, start, end);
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

// A number under a clear credential name is one: a name that ends in a credential word, not a port, a
// count or a time.
const secretNumber = (name, digits) => optionName.test(name.replace(tokenizer, '')) && /^\d{8,}$/.test(digits);
// The whole token, however long. One character class, so it stays linear.
const numberToken = /[\w.+-]+/y;

function jsonString(keyToken, token, context, depth) {
  // Work on decoded strings so a replacement cannot consume JSON delimiters or break an escape.
  const original = JSON.parse(token);
  const key = keyToken === null ? null : JSON.parse(keyToken);
  // A record keeps its own ID.
  if (key === 'id' && depth === 1 && original === context.id) return null;
  const password = key !== null && /^(?:password|passwd|passphrase|pwd)$/i.test(key);
  const label = key === null ? null : fieldLabel(key, original);
  let redacted;
  if (label || (password && original && !keptValue.test(original) && !(folderMark.test(key) && folder.test(original)))) {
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
  // Everything found inside one JSON string gets that string's own place in the outermost text.
  const placed = (from, start, end) => {
    if (context.hits && depth === 1) for (const hit of context.hits.slice(from)) Object.assign(hit, { start, end });
  };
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
      const seen = context.hits?.length;
      const renamed = jsonKey(token, text, context, keys);
      placed(seen, open, close);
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
      numberToken.lastIndex = next;
      const number = numberToken.exec(text)?.[0];
      if (number && secretNumber(JSON.parse(token), number)) {
        tally(context, 'field', next, next + number.length);
        replace(next, next + number.length, JSON.stringify(MARK));
        at = next + number.length;
        continue;
      }
      if (text[next] !== '"') continue;
      key = token;
      start = next;
      end = stringEnd(text, start);
      if (end === -1) break;
    } else if (lists.length && level === lists.at(-1).level) {
      key = lists.at(-1).token;
    }
    const found = context.hits?.length;
    const replaced = jsonString(key, text.slice(start, end), context, depth);
    placed(found, start, end);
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
// pattern matched. It holds labels and numbers only, never a value. `hits` collects the label and the
// place (start and end in the text) of each match, never a value. Pass `{ id }` with a record that
// carries its own ID, such as a match: that ID stays and everything else is redacted. `extra` masks
// what only the caller knows, on each decoded string.
function redactor({ env = process.env, counts = null, hits = null, extra = null, values = [] } = {}) {
  const context = { known: knownValues(env, values), counts, hits, extra, plainKeys: new Set() };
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
  const context = { known, counts: null, hits: null, plainKeys: new Set() };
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

// The same record as the next version of the filter masks it. Never used to publish.
function redactNext(record, env = process.env, known = knownValues(env)) {
  const before = nextRule;
  nextRule = true;
  try {
    return redactCredentials(record, env, known);
  } finally {
    nextRule = before;
  }
}

module.exports = { MARK, redactor, redactBytes, redactCredentials, knownValues, redactNext };
