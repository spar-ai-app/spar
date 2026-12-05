'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { geminiEnv } = require('./run');

const geminiTokenParts = ['.gemini', 'antigravity-cli', 'antigravity-oauth-token'];

function geminiSignIn(home) {
  let defaultHome;
  try { defaultHome = path.join(os.userInfo().homedir, '.spar', 'gemini-home'); }
  catch { /* An account without a system home needs an absolute path. */ }
  const quotedHome = "'" + home.replaceAll("'", "'\\''") + "'";
  return (home === defaultHome
    ? 'cd ~/.spar/gemini-home && env -i HOME="$HOME/.spar/gemini-home"'
    : 'cd ' + quotedHome + ' && env -i HOME=' + quotedHome) +
    ' AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 USER="$USER" LOGNAME="$USER" SHELL=/bin/zsh LANG=en_US.UTF-8 TMPDIR="$TMPDIR"' +
    ' PATH="$HOME/.local/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin" agy -p "Reply with the single word PONG."';
}

function validateGeminiToken(home, create) {
  const token = path.join(home, ...geminiTokenParts);
  const uid = process.getuid();
  const directories = [home, path.join(home, '.gemini'), path.dirname(token)];
  for (const dir of directories) {
    let stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat && create) {
      fs.mkdirSync(dir, { mode: 0o700 });
      stat = fs.lstatSync(dir);
    }
    if (!stat?.isDirectory()) throw new Error('Gemini token directory must be a real directory.');
    if (stat.uid !== uid) throw new Error('Gemini token directory owner must be the current user.');
    if ((stat.mode & 0o7777) !== 0o700) throw new Error('Gemini token directory mode must be 0700.');
  }
  const file = fs.lstatSync(token, { throwIfNoEntry: false });
  if (!file) throw new Error('Gemini sign-in token is missing.');
  if (!file.isFile()) throw new Error('Gemini token must be a regular file, without a symlink.');
  if (file.uid !== uid) throw new Error('Gemini token owner must be the current user.');
  if ((file.mode & 0o7777) !== 0o600) throw new Error('Gemini token mode must be 0600.');
  if (file.nlink !== 1) throw new Error('Gemini token must have exactly one hard link.');
  return token;
}

function geminiDataDir(create = true) {
  if (process.platform === 'win32') throw new Error('Gemini connector runs are unsupported on Windows.');
  const base = path.resolve(os.homedir(), '.spar');
  if (create) fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(base);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o022) !== 0) {
    throw new Error('Gemini requires a real spar data directory owned by the current user and writable only by its owner.');
  }
  return base;
}

function geminiToken(home = path.join(geminiDataDir(), 'gemini-home'), signIn = geminiSignIn(home)) {
  try { return validateGeminiToken(home, true); }
  catch (error) {
    throw new Error(error.message + '\nRun this one-time sign-in command:\n' + signIn);
  }
}

function hasValidGeminiToken() {
  try {
    validateGeminiToken(path.join(geminiDataDir(false), 'gemini-home'), false);
    return true;
  } catch { return false; }
}

function geminiConnectorHome(home) {
  const token = geminiToken();
  const dotGemini = path.join(home, '.gemini');
  const link = path.join(home, ...geminiTokenParts);
  const tokenDir = path.dirname(link);
  for (const dir of [home, dotGemini, tokenDir]) fs.mkdirSync(dir, { mode: 0o700 });
  fs.symlinkSync(token, link, 'file');
  const layout = [[home, '.gemini'], [dotGemini, 'antigravity-cli'], [tokenDir, path.basename(link)]];
  if (layout.some(([dir, name]) => {
    const stat = fs.lstatSync(dir);
    return !stat.isDirectory() || (stat.mode & 0o7777) !== 0o700 || fs.readdirSync(dir).join('/') !== name;
  }) || fs.readlinkSync(link) !== token) {
    throw new Error('Unexpected contents in the Gemini fixture HOME.');
  }
  const env = geminiEnv(true);
  for (const name of Object.keys(env)) {
    if (/^(?:XDG_.*|HOME|USERPROFILE|AGY_CLI_FORCE_FILE_TOKEN_STORAGE)$/i.test(name)) delete env[name];
  }
  return { ...env, HOME: home, USERPROFILE: home, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' };
}

module.exports = { geminiConnectorHome, geminiDataDir, geminiSignIn, geminiToken, geminiTokenParts, hasValidGeminiToken };
