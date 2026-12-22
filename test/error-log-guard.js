'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { maxLogBytes } = require('../lib/hub/mcp-errors');
const { randomUUID } = require('node:crypto');

// Set before any children start. Losing the log override does not lose this mark.
const runId = randomUUID();
process.env.SPAR_TEST_RUN_ID = runId;

function fail(line, reason) {
  throw new Error(`Real MCP error log line ${line}: ${reason}`);
}

function snapshot(file, line, newlyCreated = false) {
  let initial;
  try { initial = fs.lstatSync(file, { bigint: true }); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    fail(line, 'cannot read file');
  }
  if (!initial.isFile() || initial.nlink > 1n) fail(line, 'cannot read log: expected a regular file without links');
  if (newlyCreated && initial.size >= maxLogBytes / 4) fail(line, 'log may have been trimmed');
  const { O_RDONLY, O_NONBLOCK = 0, O_NOFOLLOW = 0 } = fs.constants;
  try {
    const fd = fs.openSync(file, O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      if (!stat.isFile() || stat.dev !== initial.dev || stat.ino !== initial.ino) {
        fail(line, 'cannot read regular file');
      }
      return { stat, bytes: fs.readFileSync(fd) };
    } finally { fs.closeSync(fd); }
  } catch { fail(line, 'cannot read regular file'); }
}

function externalWriter(stack, home, excluded) {
  if (!Array.isArray(stack)) return false;
  let root;
  try {
    for (const frame of stack) {
      if (typeof frame !== 'string' || !frame.startsWith('    at ')) return false;
      const location = frame.slice(7).replace(/^async /, '').replace(/^.*? \((.*)\)$/, '$1');
      if (/^(?:node:[^\\]*|\[eval\](?:-wrapper)?:\d+:\d+|<anonymous>)$/.test(location)) continue;
      const match = /^(.*):\d+:\d+$/.exec(location);
      if (!match) return false;
      const file = match[1].replace(/^~(?=[\\/])/, () => home);
      if (!path.isAbsolute(file)) return false;
      const real = fs.realpathSync.native(file);
      const source = /^(.*)[\\/](?:lib|bin)[\\/].+\.js$/i.exec(real);
      if (!source || !fs.statSync(real).isFile()) return false;
      const folder = source[1];
      if (root && path.relative(root, folder)) return false;
      root = folder;
      for (const dir of excluded) {
        const relative = path.relative(dir, root);
        if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)) return false;
      }
    }
    return !!root && fs.statSync(path.join(root, 'lib/hub/mcp-errors.js')).isFile();
  } catch { return false; }
}

function checkLine(bytes, line, home, excluded) {
  let entry;
  try {
    entry = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch { fail(line, 'invalid line'); }
  const { time, pid, tool, code, testRun } = entry || {};
  if (typeof time !== 'string' || !Number.isFinite(Date.parse(time)) || new Date(time).toISOString() !== time ||
      !Number.isSafeInteger(pid) || pid <= 0 || typeof tool !== 'string' || !/^[a-z0-9_]{1,64}$/i.test(tool) ||
      typeof code !== 'string' || !/^ERR_SQLITE[A-Z0-9_]{0,64}$/.test(code) ||
      (testRun !== undefined && (typeof testRun !== 'string' || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(testRun)))) {
    fail(line, 'invalid line');
  }
  const details = `time=${time} pid=${pid} tool=${tool} code=${code}`;
  if (testRun === runId || pid === process.pid) fail(line, `suite write (${details})`);
  if (!externalWriter(entry.stack, home, excluded)) {
    fail(line, `cannot identify writer (${details})`);
  }
}

// The writer trims at 1 MiB. Keep the original bytes to catch truncation followed by regrowth.
function watchLog(file, { temp, testHome } = {}) {
  const home = path.resolve(file, '../../..');
  const excluded = [path.join(__dirname, '..'), temp, testHome].filter(Boolean).map(dir => fs.realpathSync.native(dir));
  const before = snapshot(file, 1);
  const prefix = before?.bytes ?? Buffer.alloc(0);
  let first = 1;
  for (const byte of prefix) if (byte === 10) first++;
  return () => {
    const after = snapshot(file, first, !before);
    if (!after) {
      if (before) fail(1, 'file removed');
      return;
    }
    const { stat, bytes } = after;
    if (before && ['dev', 'ino', 'birthtimeNs'].some(key => before.stat[key] !== stat[key])) fail(1, 'file replaced, log may have been trimmed');
    if (!bytes.subarray(0, prefix.length).equals(prefix)) {
      let changed = 1;
      for (let i = 0; i < prefix.length && bytes[i] === prefix[i]; i++) if (prefix[i] === 10) changed++;
      fail(changed, bytes.length < prefix.length ? 'file shortened' : 'original content changed');
    }
    // The file may have grown since lstat.
    if (!before && bytes.length >= maxLogBytes / 4) fail(1, 'log may have been trimmed');
    if (bytes.length === prefix.length) return;
    if (prefix.length && prefix.at(-1) !== 10) fail(first, 'invalid line');
    let line = first;
    for (let start = prefix.length; start < bytes.length; line++) {
      const end = bytes.indexOf(10, start);
      if (end < 0) fail(line, 'invalid line');
      checkLine(bytes.subarray(start, end), line, home, excluded);
      start = end + 1;
    }
  };
}

module.exports = { watchLog };
