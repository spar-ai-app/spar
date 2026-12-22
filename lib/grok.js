'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const run = require('./run');

const name = 'Grok (via Cursor)';
const bin = 'cursor-agent';
const refusal = name + ' is available only in macOS terminal chat with sandbox-exec. Code and connector runs are unavailable.';
const lifetime = 30 * 86400000;
const limitMessage = 'Grok needs a current confirmation. Check https://grok.com/dashboard/billing and turn off or cap extra charges. Then run spar players limit grok off or spar players limit grok capped.';
const login = 'Cursor is signed out. Run cursor-agent login.';
const limits = ['off', 'capped'];

function data() {
  if (process.platform !== 'darwin') throw new Error(refusal);
  const home = fs.realpathSync(os.homedir());
  const dir = path.join(home, '.spar');
  require('./players').directory(dir, true);
  return dir;
}

function recordLimit(value) {
  if (!limits.includes(value)) throw new Error(limitMessage);
  const dir = data();
  const temp = fs.mkdtempSync(path.join(dir, 'limit-'));
  try {
    const record = JSON.stringify({ value, recordedAt: Date.now() });
    fs.writeFileSync(path.join(temp, 'value'), record, { mode: 0o600, flag: 'wx' });
    fs.renameSync(path.join(temp, 'value'), path.join(dir, 'grok-limit'));
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}

function readLimit(dir) {
  const file = path.join(dir, 'grok-limit');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.uid !== process.getuid() || stat.size > 64) return null;
  let record;
  try { record = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return null; }
  if (!limits.includes(record?.value) || !Number.isSafeInteger(record.recordedAt)) return null;
  if (record.recordedAt < 0 || record.recordedAt > Date.now() + 300000) return null;
  return { value: record.value, expiresAt: record.recordedAt + lifetime };
}

function checkLimit(dir) {
  const record = readLimit(dir);
  if (!record || Date.now() >= record.expiresAt) throw new Error(limitMessage);
}

function limitStatus() {
  const record = readLimit(data());
  if (!record) return 'No Grok confirmation is recorded. ' + limitMessage;
  const answer = `Recorded Grok extra charges as ${record.value}.`;
  const expiry = new Date(record.expiresAt).toISOString();
  if (Date.now() >= record.expiresAt) return `${answer} Confirmation expired ${expiry}. ${limitMessage}`;
  return `${answer} Confirmation expires ${expiry}.`;
}

function profile(command, home, scratch, keychains) {
  const sub = p => {
    if (!path.isAbsolute(p) || p === '/' || /[\x00-\x1f\u2028\u2029]/.test(p)) throw new Error('Unsafe Cursor sandbox path.');
    return '(subpath ' + JSON.stringify(p) + ')';
  };
  const install = path.dirname(command);
  sub(command);
  const restricted = new Set(['/Users', '/Users/Shared', '/private/tmp', '/private/var/folders', '/Volumes',
    fs.realpathSync(os.homedir()), fs.realpathSync(os.userInfo().homedir)]);
  // A flat executable in ~/bin needs no access to its siblings. The official launcher
  // runs bundled Node and JS from its version directory.
  const bundled = path.dirname(install).endsWith('/cursor-agent/versions');
  const files = bundled ? sub(install) : '(literal ' + JSON.stringify(command) + ')';
  return [
    '(version 1)', '(allow default)',
    '(deny file-write*)',
    '(allow file-write* (literal "/dev/null"))',
    '(deny file-read* process-exec ' + [...restricted].map(sub).join(' ') + ')',
    '(allow file-read* process-exec ' + files + ')',
    '(allow file-read* ' + sub(keychains) + ')',
    '(allow file-read* file-write* ' + sub(home) + ' ' + sub(scratch) + ')',
    '(allow file-read-metadata ' + [home, install, keychains].flatMap(p => {
      const parents = [];
      for (let d = path.dirname(p); d !== '/'; d = path.dirname(d)) parents.push('(literal ' + JSON.stringify(d) + ')');
      return parents;
    }).join(' ') + ')',
  ].join('\n');
}

const billing = /quota|billing|limit|credits?|payment|spend|\b(?:429|402)\b/i;

const cap = 64 * 1024;

function saveDetails(raw) {
  try {
    const folder = path.join(data(), 'grok-errors');
    require('./players').directory(folder, true, true);
    const stamp = Date.now() + '-' + process.hrtime.bigint().toString().padStart(20, '0');
    const file = path.join(folder, stamp + '.log');
    // wx plus O_NOFOLLOW. Never open an existing entry, including a dangling link.
    const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants;
    fs.writeFileSync(file, raw, { mode: 0o600, flag: O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW });
    const logs = fs.readdirSync(folder, { withFileTypes: true })
      .filter(entry => entry.isFile() && /^\d{13}-\d{20}\.log$/.test(entry.name))
      .map(entry => entry.name).sort();
    for (const old of logs.slice(0, -5)) fs.rmSync(path.join(folder, old), { force: true });
    return ' Details: ' + file;
  } catch {
    return ' Details unavailable.';
  }
}

function failure({ code, stderr = '', stdout = '', raw, timedOut, missingSandbox }) {
  const detail = missingSandbox === undefined ? stdout + '\n' + stderr + '\n' + (raw?.toString() ?? '') : '';
  let message = 'cursor-agent failed or returned an invalid or empty reply.';
  if (missingSandbox || (code !== 0 && /^sandbox-exec:/m.test(stderr))) message = 'Cursor sandbox-exec failed. ' + refusal;
  else if (/sign(ed)?[ -]?(out|in)|not (logged|signed) in|log[ -]?in|unauthenticated|authentication|unauthorized|401/i.test(detail)) message = login;
  else if (billing.test(detail)) message = 'Grok stopped because of quota or billing. Check https://grok.com/dashboard/billing.';
  else if (timedOut || /timed? ?out|ETIMEDOUT/i.test(detail)) message = 'cursor-agent timed out.';
  const error = new Error(message + saveDetails(raw ?? Buffer.from(stdout + stderr).subarray(0, cap)));
  if (timedOut) error.timedOut = true;
  return error;
}

async function invoke(command, args, input, signal, timeoutMs) {
  const dir = data();
  checkLimit(dir);
  const base = fs.mkdtempSync(path.join(dir, 'grok-'));
  try {
    const home = path.join(base, 'home');
    const cwd = path.join(base, 'work');
    const keychains = path.join(path.dirname(dir), 'Library/Keychains');
    fs.mkdirSync(path.join(home, 'Library'), { recursive: true, mode: 0o700 });
    fs.symlinkSync(keychains, path.join(home, 'Library/Keychains'));
    fs.mkdirSync(cwd, { mode: 0o700 });
    const env = { HOME: home, TMPDIR: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8', NO_COLOR: '1' };
    // Capture before runCli trims long stderr or rejects a timeout without its output.
    const buffer = Buffer.alloc(cap);
    let length = 0;
    const capture = chunk => {
      if (length < cap) length += Buffer.from(chunk).copy(buffer, length);
    };
    const response = await run.runCli(bin, args, {
      launch: { command, prefix: [] }, sandboxProfile: profile(command, home, cwd, keychains),
      cwd, env, input, signal, timeoutMs, onData: capture, onStderr: capture,
    }).catch(error => {
      if (error.code === 'ENOENT') {
        let missingSandbox = false;
        try { fs.statSync('/usr/bin/sandbox-exec'); }
        catch (err) { missingSandbox = err.code === 'ENOENT'; }
        throw failure({ missingSandbox, raw: Buffer.from(error.message).subarray(0, cap) });
      }
      throw failure({ raw: buffer.subarray(0, length), timedOut: error.timedOut });
    });
    if (length) response.raw = buffer.subarray(0, length);
    if (response.code !== 0) throw failure(response);
    return response;
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
}

async function prepare(requested) {
  checkLimit(data());
  const found = run.which(bin);
  if (!found) throw new Error('Install cursor-agent and run cursor-agent login.');
  const command = fs.realpathSync(found);
  const response = await invoke(command, ['models'], '', undefined, 30000);
  const { stdout } = response;
  const ids = stdout.replace(/\p{Cf}/gu, '').split(/\r?\n/).flatMap(line => {
    const match = /^\s*((?:cursor-)?grok-[a-zA-Z0-9._-]+)\s+-\s+\S/.exec(line);
    return match ? [match[1]] : [];
  });
  if (!ids.length) throw failure(response);
  const model = requested ?? (ids.includes('grok-4.7-medium') ? 'grok-4.7-medium' : ids[0]);
  if (!ids.includes(model)) throw new Error('Choose a listed Grok model: ' + ids.join(', ') + '.');
  return {
    id: 'grok', name, bin, model, command, color: 'blue',
    async play({ prompt, code, signal, provenance, timeoutMs = 1800000 }) {
      if (code) throw new Error(refusal);
      if (provenance) Object.assign(provenance, { player: 'grok', model, usage: null });
      const args = ['-p', '--mode', 'ask', '--sandbox', 'enabled', '--output-format', 'json', '--model', model];
      const response = await invoke(command, args, prompt, signal, timeoutMs);
      let reply;
      try { reply = JSON.parse(response.stdout); }
      catch { throw failure(response); }
      if (reply?.type !== 'result' || reply.subtype !== 'success' || reply.is_error !== false ||
          typeof reply.result !== 'string' || !reply.result.trim()) throw failure(response);
      if (provenance && typeof reply.session_id === 'string') provenance.session_id = reply.session_id;
      return { text: reply.result, session: null };
    },
  };
}

module.exports = { prepare, recordLimit, limitStatus, refusal, name };
