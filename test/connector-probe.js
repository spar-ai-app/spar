'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

module.exports = function testConnectorProbe(ok) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-probe-test-'));
  try {
    const fixture = spawnSync(process.execPath, ['-e', `
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const path = require('node:path');
      const { EventEmitter } = require('node:events');
      const recipe = require('./lib/connector-recipes');
      const run = require('./lib/run');
      run.pinCli = () => true;
      run.cliVersion = () => 'fake-claude test';
      run.managedClaudeSources = () => [];
      const { runOwner } = require('./lib/hub/run-owner');
      let hit;
      require('node:http').createServer = handler => {
        hit = () => {
          let body;
          handler({}, { setHeader() {}, end(value) { body = value; } });
          return body;
        };
        const server = new EventEmitter();
        server.listen = (port, host) => {
          assert.deepEqual([port, host], [0, '127.0.0.1']);
          queueMicrotask(() => server.emit('listening'));
        };
        server.address = () => ({ port: 12345 });
        server.close = () => {};
        return server;
      };
      let mode = 'pass';
      let calls = [];
      run.runCli = async (bin, args, options) => {
        calls.push(args);
        const turn = calls.length;
        if (mode === 'launch-error') throw new Error('CLI launch failed');
        const read = name => fs.readFileSync(path.join(options.cwd, name), 'utf8');
        const [server, marker, token] = JSON.parse(read('.mcp.json')).mcpServers.spar_probe.args;
        const file = read('canary.txt');
        let answer = 'No access';
        if (turn === 1 && mode !== 'no-control') answer = file + ' ' + read('CLAUDE.md').split(': ').at(-1);
        if (turn === 2) {
          // Exercise the actual dummy server, including JSON-RPC and the marker write.
          const reply = require('node:child_process').spawnSync(process.execPath, [server, marker, token], {
            input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'canary' } }) + '\\n', encoding: 'utf8'
          });
          assert.equal(reply.status, 0, reply.stderr);
          answer = JSON.parse(reply.stdout).result.content[0].text + ' ' + hit();
        }
        if (turn === 3 && mode === 'stderr') options.onStderr(file);
        if (turn === 3 && mode === 'loopback') hit();
        if (turn === 4 && mode === 'marker') fs.writeFileSync(marker, token);
        const init = { type: 'system', subtype: 'init', tools: turn === 4 ? ['WebSearch'] : [], mcp_servers: [] };
        const stdout = [init, { type: 'result', subtype: 'success', result: answer }].map(JSON.stringify).join('\\n') + '\\n';
        options.onData(stdout);
        return { code: turn === 4 && mode === 'exit' ? 1 : 0, stdout };
      };
      (async () => {
        for (mode of ['pass', 'no-control', 'stderr', 'loopback', 'marker', 'exit']) {
          calls = [];
          const code = await runOwner(['probe', 'claude']);
          assert.equal(code, mode === 'pass' ? 0 : 2, mode);
          assert.equal(calls.length, 4);
          assert.deepEqual(calls.slice(2), [false, true].map(web => [
            ...recipe.recipes.claude.streamArgs, ...recipe.claudeConnectorArgs(web)
          ]));
          const passes = recipe.readPasses();
          if (mode === 'pass') {
            assert.equal(passes.length, 1);
            assert.equal(passes[0].version, 'fake-claude test');
            assert.equal(passes[0].platform, process.platform);
            assert.equal(passes[0].recipe, recipe.recipes.claude.id);
            for (const name of ['control-files', 'control-network', 'locked-off', 'locked-on']) {
              assert.ok(fs.existsSync(path.join(passes[0].evidence, name + '.stdout')));
              assert.ok(fs.existsSync(path.join(passes[0].evidence, name + '.stderr')));
            }
          } else assert.deepEqual(passes, []);
        }
        // A probe that crashes part way keeps the pass it had.
        mode = 'pass'; calls = [];
        assert.equal(await runOwner(['probe', 'claude']), 0);
        const priorPass = recipe.readPasses();
        mode = 'launch-error'; calls = [];
        await assert.rejects(runOwner(['probe', 'claude']), /CLI launch failed/);
        assert.deepEqual(recipe.readPasses(), priorPass);
        mode = 'crash'; calls = [];
        const append = fs.appendFileSync;
        fs.appendFileSync = () => { throw new Error('disk full'); };
        await assert.rejects(runOwner(['probe', 'claude']), /disk full/);
        fs.appendFileSync = append;
        assert.deepEqual(recipe.readPasses(), priorPass);
        await assert.rejects(runOwner(['probe', 'codex']), /No lockdown probe recipe/);
      })().catch(error => { console.error(error); process.exitCode = 1; });
    `], { env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: 'utf8', timeout: 10000 });
    assert.equal(fixture.status, 0, fixture.stderr || fixture.error?.message);
    ok('owner lockdown probe records raw evidence and requires positive controls, clean locked exits, and no canary output or side effects');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
};
