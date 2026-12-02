'use strict';
// Running the official agent CLIs (Claude Code, Codex) and small helpers like git.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const IS_WIN = process.platform === 'win32';

function which(bin) {
  const sep = IS_WIN ? ';' : ':';
  const exts = IS_WIN ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';').map(e => e.toLowerCase()) : [''];
  for (const dir of (process.env.PATH || '').split(sep)) {
    if (!dir) continue;
    for (const ext of exts) {
      const f = path.join(dir, bin + ext);
      try { if (fs.statSync(f).isFile()) return f; } catch { /* next */ }
    }
  }
  return null;
}

function quoteWin(a) {
  a = String(a);
  if (a.includes('"')) throw new Error('Arguments with double quotes are not supported on Windows.');
  return /[\s&|<>^()%!,;=]/.test(a) || a === '' ? `"${a}"` : a;
}

// The agents should use the subscription you signed in with, not a stray API key in your shell.
const API_KEY_VARS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY'];
function agentEnv(keepKeys) {
  const env = { ...process.env };
  if (!keepKeys) for (const v of API_KEY_VARS) delete env[v];
  return env;
}

function killTree(child) {
  if (!child || child.exitCode !== null) return;
  try {
    if (IS_WIN) spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true });
    else process.kill(-child.pid, 'SIGKILL');
  } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } }
}

const running = new Set();
process.on('exit', () => { for (const c of running) killTree(c); });

function runCli(bin, args, { input = '', cwd, env, timeoutMs = 30 * 60 * 1000, onData, onChild } = {}) {
  return new Promise((resolve, reject) => {
    const exe = which(bin);
    if (!exe) return reject(Object.assign(new Error(`${bin} isn't installed or isn't on your PATH.`), { missing: bin }));
    const child = IS_WIN
      ? spawn([quoteWin(exe), ...args.map(quoteWin)].join(' '), { cwd, env, shell: true, windowsHide: true })
      : spawn(exe, args, { cwd, env, detached: true });
    running.add(child);
    if (onChild) onChild(child);
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', d => { stdout += d; if (onData) onData(d); });
    child.stderr.on('data', d => { stderr += d; if (stderr.length > 200000) stderr = stderr.slice(-100000); });
    const timer = setTimeout(() => { killTree(child); reject(new Error(`${bin} timed out after ${Math.round(timeoutMs / 60000)} minutes.`)); }, timeoutMs);
    child.on('error', e => { clearTimeout(timer); running.delete(child); reject(e); });
    child.on('close', code => { clearTimeout(timer); running.delete(child); resolve({ code, stdout, stderr }); });
    child.stdin.on('error', () => { /* exited early */ });
    child.stdin.end(input, 'utf8');
  });
}

// Code matches run only where both agents' OS sandboxes have passed the release check.
const CODE_PLATFORMS = ['darwin', 'linux'];

// spar's own git in code mode: a known git binary, no shell, no inherited GIT_* settings, and no
// repo hooks, fsmonitor, signing, submodule recursion or background maintenance.
let hooksDir = null;
function emptyHooksDir() {
  if (hooksDir) return hooksDir;
  hooksDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'spar-nohooks-'));
  fs.chmodSync(hooksDir, 0o700);
  process.on('exit', () => { try { fs.rmSync(hooksDir, { recursive: true, force: true }); } catch { /* gone */ } });
  return hooksDir;
}
function gitEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.toUpperCase().startsWith('GIT_')) delete env[k];
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_NO_LAZY_FETCH = '1';
  return env;
}
function gitSafe(args, cwd) {
  return new Promise((resolve, reject) => {
    const exe = which('git');
    if (!exe) return reject(new Error("git isn't installed or isn't on your PATH."));
    const pre = ['-c', `core.hooksPath=${emptyHooksDir()}`, '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false',
      '-c', 'submodule.recurse=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false'];
    const child = spawn(exe, [...pre, ...args], { cwd, env: gitEnv(), windowsHide: true });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { err += d; });
    child.on('error', e => resolve({ code: 127, out: '', err: e.message }));
    child.on('close', code => resolve({ code, out: out.trim(), err: err.trim(), raw: out }));
  });
}

// Repo config keys spar accepts in code mode. Anything else (include, filter, diff, alias, hook,
// sshCommand, pager, other extensions...) is refused, even if it was there before the match.
const CONFIG_KEYS = new Set(['core.repositoryformatversion', 'core.filemode', 'core.bare', 'core.logallrefupdates', 'core.ignorecase',
  'core.precomposeunicode', 'core.symlinks', 'core.autocrlf', 'core.eol', 'core.safecrlf', 'core.hookspath', 'core.fsmonitor',
  'user.name', 'user.email', 'lfs.repositoryformatversion', 'extensions.objectformat']);
const CONFIG_PATTERNS = [/^remote\..+\.(url|pushurl|fetch)$/, /^branch\..+\.(remote|merge|rebase)$/];
function configKeyAllowed(key, value) {
  const k = key.toLowerCase();
  if (k === 'core.bare') return String(value).toLowerCase() === 'false';
  return CONFIG_KEYS.has(k) || CONFIG_PATTERNS.some(re => re.test(k));
}

// The repo top that holds a real .git folder, found without running git.
function findRepoTop(cwd) {
  let dir = fs.realpathSync(cwd);
  for (;;) {
    let st = null;
    try { st = fs.lstatSync(path.join(dir, '.git')); } catch { /* keep looking */ }
    if (st) return dir;
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

async function checkRepoConfig(top) {
  let st;
  try { st = fs.lstatSync(path.join(top, '.git')); } catch { st = null; }
  if (!st || !st.isDirectory()) throw new Error("Code matches need a normal git repository with its own .git folder (not a linked worktree or submodule).");
  const r = await gitSafe(['config', '--file', path.join(top, '.git', 'config'), '--no-includes', '--null', '--list'], top);
  if (r.code !== 0) throw new Error(`spar couldn't read this repo's git config: ${r.err}`);
  for (const entry of r.raw.split('\0')) {
    if (!entry) continue;
    const nl = entry.indexOf('\n');
    const key = nl < 0 ? entry : entry.slice(0, nl), value = nl < 0 ? '' : entry.slice(nl + 1);
    if (!configKeyAllowed(key, value)) throw new Error(`This repo's git config sets ${key}, which spar doesn't allow in code matches. Remove it from .git/config, or run without --code.`);
  }
}

module.exports = { IS_WIN, CODE_PLATFORMS, which, runCli, gitSafe, checkRepoConfig, findRepoTop, configKeyAllowed, agentEnv, killTree };
