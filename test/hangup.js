'use strict';
// Runs on every system. The Windows test also runs elsewhere, with the platform name replaced.
const assert = require('assert/strict');
const { spawnSync } = require('child_process');
const { test } = require('node:test');

const HANGUP = JSON.stringify(require.resolve('../lib/hangup'));
const TUNNEL = JSON.stringify(require.resolve('../lib/remote/tunnel'));

function run(source) {
  const result = spawnSync(process.execPath, ['-e', source], { encoding: 'utf8', timeout: 20000 });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  return result;
}

test('a Windows console stays open to spar, and remote setup keeps its own SIGHUP handler', () => {
  const { stdout, stderr } = run(`
    Object.defineProperty(process, 'platform', { value: 'win32' });
    process.stdout.isTTY = process.stderr.isTTY = true;
    const hangup = require(${HANGUP}), { setupPrivate, stopSignals } = require(${TUNNEL});
    const count = when => process.stdout.write(when + ' ' + process.listenerCount('SIGHUP') + '\\n');
    process.stdout.write('listed ' + stopSignals.includes('SIGHUP') + '\\n');
    count('before');
    setupPrivate({ init() {}, lockAsync: async () => {
      count('registered');
      process.off('SIGHUP', hangup.closeTerminal);
      count('during');
    } }).then(() => {
      count('after');
      hangup.closeTerminal();
      process.stdout.write('still open\\n');
      hangup.report('still reported');
    });
  `);
  assert.deepEqual(stdout.trim().split(/\r?\n/).filter(line => !line.startsWith('Node ')),
    ['listed true', 'before 0', 'registered 1', 'during 1', 'after 0', 'still open']);
  assert.equal(stderr, 'still reported\n');
});

// The desktop chat connector and the remote connector (phone, web) run spar with pipes.
test('piped output gets no hangup listener and keeps working', () => {
  const { stdout, stderr } = run(`
    const count = () => [process.stdout, process.stderr].map(stream => stream.listenerCount('error')).join();
    const before = count(), hangup = require(${HANGUP}), same = count() === before;
    hangup.closeTerminal();
    process.stdout.write('same ' + same);
    hangup.report('still reported');
  `);
  assert.equal(stdout, 'same true');
  assert.equal(stderr, 'still reported\n');
});
