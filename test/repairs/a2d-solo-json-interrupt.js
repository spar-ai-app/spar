'use strict';
// Ctrl-C while a --solo --json player is still answering: nothing stands on stdout.
// Runs alone: node test/repairs/a2d-solo-json-interrupt.js
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
if (process.platform === 'win32') { console.log('skip: no fake CLIs on Windows'); process.exit(0); }
const BIN = path.join(__dirname, '..', '..', 'bin', 'spar.js');
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function dump(err, stdout, code, signal, stderr) {
  console.error(err && err.stack ? err.stack : err);
  console.error(stdout);
  console.error(code);
  console.error(signal);
  console.error(stderr);
  process.exitCode = 1;
}
async function main() {
  let home, temp, state, child, stdout = '', stderr = '', code, signal, closed = false, childErr, closeP;
  const failIf = () => { if (childErr) throw childErr; };
  try {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-a2d-home-'));
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-a2d-'));
    state = fs.mkdtempSync(path.join(temp, 'state-'));
    const env = {};
    for (const k of Object.keys(process.env)) {
      if (!/^GIT_/i.test(k) && k !== 'SPAR_PLAYER' && k !== 'SPAR_LEDGER_DIR') env[k] = process.env[k];
    }
    const init = { type: 'system', subtype: 'init', session_id: 's1', tools: [], mcp_servers: [], model: 'opus' };
    const text = { type: 'assistant', session_id: 's1', message: { role: 'assistant', model: 'opus', content: [{ type: 'text', text: 'PART' }] } };
    Object.assign(env, {
      HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
      SPAR_HUB_DIR: path.join(home, 'hub'), SPAR_ERROR_LOG: path.join(temp, 'mcp-errors.log'),
      SPAR_TEST_DISABLE_API_KEYCHAIN: '1', SPAR_MANAGED_PATHS: '', NO_COLOR: '1', FAKE_PASS_AT: '99',
      PATH: path.join(__dirname, '..', 'fakes', 'bin') + path.delimiter + process.env.PATH,
      FAKE_STATE: state, FAKE_LIVE: JSON.stringify({ events: [init, text], wait: 30000 }),
    });
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    require('../private-folder')(path.join(home, '.spar'));
    child = spawn(process.execPath, [BIN, '--solo', 'claude', '--no-history', '--json', 'Q'], { cwd: state, env, stdio: ['ignore', 'pipe', 'pipe'] });
    closeP = new Promise((resolve) => { child.on('close', (c, s) => { code = c; signal = s; closed = true; resolve(); }); });
    const onErr = (e) => { childErr = e; };
    child.on('error', onErr);
    child.stdout.on('error', onErr);
    child.stderr.on('error', onErr);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const emitted = path.join(state, 'live-emitted');
    const t0 = Date.now();
    for (;;) {
      failIf();
      if (closed) throw new Error('child closed before live-emitted');
      if (Date.now() - t0 >= 20000) throw new Error('timeout waiting for live-emitted');
      if (fs.existsSync(emitted)) break;
      await sleep(50);
    }
    await sleep(500);
    failIf();
    if (closed) throw new Error('child closed during wait');
    if (child.kill('SIGINT') !== true) throw new Error('kill SIGINT returned false');
    let timer;
    try {
      await Promise.race([closeP, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout waiting for close')), 15000); })]);
    } finally { clearTimeout(timer); }
    failIf();
    if (code !== 130 || signal !== null) throw new Error('bad exit');
    if (stdout !== '') throw new Error('stdout not empty');
    const lines = fs.readFileSync(path.join(state, 'configs.log'), 'utf8').split('\n').filter((l) => l.length);
    let plays = 0;
    for (const line of lines) if (JSON.parse(line)[1] === 'play') plays++;
    if (plays !== 1) throw new Error('configs.log play count');
    const pid = Number(fs.readFileSync(path.join(state, 'live-pid'), 'utf8').trim());
    if (!Number.isInteger(pid) || pid <= 0) throw new Error('bad live-pid');
    const t1 = Date.now();
    for (;;) {
      let gone = false;
      try { process.kill(pid, 0); }
      catch (e) { if (e.code === 'ESRCH') gone = true; }
      if (!gone && process.platform === 'linux') {
        try {
          const st = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
          const m = st.slice(st.lastIndexOf(')') + 1).match(/[A-Za-z]/);
          if (m && m[0] === 'Z') gone = true;
        } catch (_) {}
      }
      if (Date.now() - t1 >= 5000) throw new Error('player still running');
      if (gone) break;
      await sleep(50);
    }
  } catch (e) {
    dump(e, stdout, code, signal, stderr);
  } finally {
    try {
      if (child && !closed) {
        try { child.kill('SIGKILL'); } catch (e) { dump(e, stdout, code, signal, stderr); }
        let t;
        await Promise.race([closeP || Promise.resolve(), new Promise((r) => { t = setTimeout(r, 5000); })]);
        clearTimeout(t);
        if (!closed) {
          dump(new Error('child did not close after SIGKILL'), stdout, code, signal, stderr);
          child.stdout.destroy();
          child.stderr.destroy();
          child.unref();
        }
      }
    } catch (e) { dump(e, stdout, code, signal, stderr); }
    try {
      const pf = state && path.join(state, 'live-pid');
      if (pf && fs.existsSync(pf)) {
        const pid = Number(fs.readFileSync(pf, 'utf8').trim());
        if (Number.isInteger(pid) && pid > 0) {
          try { process.kill(pid, 'SIGKILL'); }
          catch (e) { if (e.code !== 'ESRCH') throw e; }
        }
      }
    } catch (e) { dump(e, stdout, code, signal, stderr); }
    try { if (temp) fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 }); }
    catch (e) { dump(e, stdout, code, signal, stderr); }
    try { if (home) fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }); }
    catch (e) { dump(e, stdout, code, signal, stderr); }
  }
}
main();
