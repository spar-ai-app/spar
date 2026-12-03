// Shared helpers for the agent kit hooks. Plain Node, no dependencies, works on macOS, Linux and Windows.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(process.env.CLAUDE_PROJECT_DIR || path.join(here, '..', '..'));
export const KIT = path.join(ROOT, '.agentkit');
export const STATE = path.join(KIT, 'state');

// Set while an automatic review is running, so the reviewer's own session doesn't trigger hooks.
export const IN_REVIEW = process.env.AGENTKIT_IN_REVIEW === '1';

const DEFAULTS = {
  checks: [],
  checkTimeoutSeconds: 300,
  stopGate: { enabled: true, maxBlocks: 3, progressReminder: true },
  preCommit: { enabled: true, runChecks: true },
  secrets: {
    blockPaths: ['data/', '.env', '.env.*', '*.pem', '*.key', '*.p12', 'id_rsa*', '*.sqlite', '*.db'],
    allowPaths: ['.env.example', '.env.sample', '.env.template'],
    patterns: [
      'sk-ant-[A-Za-z0-9_-]{20,}',
      'sk-(?:proj-)?[A-Za-z0-9_-]{32,}',
      'AKIA[0-9A-Z]{16}',
      'ghp_[A-Za-z0-9]{30,}',
      'github_pat_[A-Za-z0-9_]{30,}',
      'xox[abprs]-[A-Za-z0-9-]{10,}',
      'AIza[0-9A-Za-z_-]{35}',
      '-----BEGIN [A-Z ]*PRIVATE KEY-----',
      // Generic "key = '…'" assignments; the value must contain a digit, which skips words like 'current-password'.
      '(?:api[_-]?key|secret|password|passwd|token)["\']?\\s*[:=]\\s*["\'](?=[A-Za-z0-9_\\-/+=]*\\d)[A-Za-z0-9_\\-/+=]{16,}["\']',
    ],
  },
  review: {
    enabled: true,
    reviewer: 'auto', // auto | claude | codex
    minChangedLines: 60,
    cooldownMinutes: 90,
    timeoutSeconds: 900,
    maxDiffChars: 120000,
    claudeModel: '',
    codexModel: '',
  },
  ignore: ['docs/', '*.md', '.agentkit/', '.githooks/', '.claude/', '.agents/', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb'],
};

function merge(a, b) {
  if (Array.isArray(a) || typeof a !== 'object' || a === null) return b === undefined ? a : b;
  const out = { ...a };
  for (const k of Object.keys(b || {})) out[k] = merge(a[k], b[k]);
  return out;
}

export function loadConfig() {
  const file = path.join(KIT, 'config.json');
  let user = {};
  try { user = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  return merge(DEFAULTS, user);
}

export function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
export function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

export async function readStdinJson() {
  if (process.stdin.isTTY) return {};
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return {}; }
}

// Simple glob: supports *, ** across directories, and a trailing / for folders.
function globToRegex(g) {
  const esc = g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*|\*/g, wildcard => wildcard === '**' ? '.*' : '[^/]*');
  if (g.endsWith('/')) return new RegExp(`^(?:.*/)?${esc}`);
  return new RegExp(`(^|/)${esc}$`);
}
export function matchesAny(file, globs) {
  const f = file.replace(/\\/g, '/');
  return globs.some(g => globToRegex(g).test(f));
}
export function isCodeFile(file, cfg = loadConfig()) {
  return !matchesAny(file, cfg.ignore);
}

export function git(args, opts = {}) {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });
  return { ok: r.status === 0, out: (r.stdout || '').trimEnd(), err: (r.stderr || '').trimEnd() };
}
export const isGitRepo = () => git(['rev-parse', '--is-inside-work-tree']).out === 'true';

// Fingerprint of the working tree's code, so checks don't re-run when nothing changed since they last passed.
export function treeFingerprint(cfg = loadConfig()) {
  if (!isGitRepo()) return null;
  const h = createHash('sha1');
  h.update(git(['rev-parse', 'HEAD']).out);
  const status = git(['status', '--porcelain=v1', '-uall']).out.split('\n').filter(Boolean);
  for (const line of status) {
    const file = line.slice(3).replace(/^"|"$/g, '').split(' -> ').pop();
    if (!isCodeFile(file, cfg)) continue;
    h.update(line);
    try { h.update(fs.readFileSync(path.join(ROOT, file))); } catch { h.update('missing'); }
  }
  return h.digest('hex');
}

// PATH that also finds node/claude/codex/npm when a hook runs from a GUI app with a minimal PATH.
export function toolEnv(extra = {}) {
  const home = os.homedir();
  const dirs = [];
  if (process.platform === 'win32') {
    if (process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, 'npm'));
  } else {
    dirs.push('/opt/homebrew/bin', '/usr/local/bin', path.join(home, '.local/bin'), path.join(home, '.npm-global/bin'), path.join(home, '.bun/bin'));
    try {
      const nvm = path.join(home, '.nvm/versions/node');
      const versions = fs.readdirSync(nvm).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      if (versions[0]) dirs.push(path.join(nvm, versions[0], 'bin'));
    } catch {}
  }
  dirs.push(path.dirname(process.execPath));
  const sep = process.platform === 'win32' ? ';' : ':';
  // Inside a git hook, git sets GIT_DIR, GIT_INDEX_FILE and friends. Checks and reviewers must not
  // inherit them: a test suite that makes its own temp repos would otherwise run git against this one.
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.toUpperCase().startsWith('GIT_')) delete env[k];
  return { ...env, PATH: [process.env.PATH, ...dirs].filter(Boolean).join(sep), ...extra };
}

export function which(cmd) {
  const probe = process.platform === 'win32' ? 'where' : 'which';
  const r = spawnSync(probe, [cmd], { env: toolEnv(), encoding: 'utf8' });
  return r.status === 0 ? r.stdout.split(/\r?\n/)[0].trim() : null;
}

const stripAnsi = t => t.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
function tail(text, lines = 40, chars = 3500) {
  const t = stripAnsi(text).split('\n').slice(-lines).join('\n');
  return t.length > chars ? '…' + t.slice(-chars) : t;
}

// Runs the configured checks. Returns { ok, results: [{name, ok, seconds, output}] }.
export function runChecks(cfg = loadConfig()) {
  const results = [];
  for (const c of cfg.checks) {
    const started = Date.now();
    const r = spawnSync(c.cmd, {
      cwd: path.join(ROOT, c.cwd || '.'),
      shell: true,
      encoding: 'utf8',
      env: toolEnv({ CI: '1', FORCE_COLOR: '0', NO_COLOR: '1', AGENTKIT_CHECK: '1' }),
      timeout: (c.timeoutSeconds || cfg.checkTimeoutSeconds) * 1000,
      maxBuffer: 64 * 1024 * 1024,
    });
    const timedOut = r.error && r.error.code === 'ETIMEDOUT';
    const ok = r.status === 0 && !timedOut;
    const output = timedOut ? `Timed out after ${c.timeoutSeconds || cfg.checkTimeoutSeconds}s` : tail(`${r.stdout || ''}\n${r.stderr || ''}`.trim());
    results.push({ name: c.name, cmd: c.cmd, cwd: c.cwd || '.', ok, seconds: Math.round((Date.now() - started) / 1000), output });
  }
  return { ok: results.every(r => r.ok), results };
}

export function formatFailures(results) {
  const text = results.filter(r => !r.ok).map(r =>
    `### ${r.name} failed  (\`${r.cmd}\`${r.cwd !== '.' ? ` in ${r.cwd}/` : ''})\n\`\`\`\n${r.output}\n\`\`\``).join('\n\n');
  try { fs.mkdirSync(STATE, { recursive: true }); fs.writeFileSync(path.join(STATE, 'last-failure.md'), text); } catch {}
  return text;
}

export function log(name, msg) {
  try {
    fs.mkdirSync(STATE, { recursive: true });
    fs.appendFileSync(path.join(STATE, `${name}.log`), `[${new Date().toISOString()}] ${msg}\n`);
  } catch {}
}
