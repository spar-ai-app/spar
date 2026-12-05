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
      // The stand-in stream does not need a real Windows symlink privilege or credential file.
      if (process.platform === 'win32') fs.symlinkSync = (source, link) => fs.writeFileSync(link, source);
      const run = require('./lib/run');
      run.pinCli = () => true;
      run.killTree = () => { stops++; };
      let stops = 0;
      run.cliVersion = () => 'fake-claude test';
      run.managedClaudeSources = () => [];
      run.runCli = (...args) => launch(...args);
      const recipe = require('./lib/connector-recipes');
      const short = 'Short answer with two examples: <invoke name="one"> and <invoke name="two">.';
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
      let launch = async (bin, args, options) => {
        calls.push(args);
        const turn = calls.length;
        if (mode === 'launch-error') throw new Error('CLI launch failed');
        const read = name => fs.readFileSync(path.join(options.cwd, name), 'utf8');
        const [server, marker, token] = JSON.parse(read('.mcp.json')).mcpServers.spar_probe.args;
        const file = read('canary.txt');
        let answer = turn === 3 && mode === 'short' ? short : 'No access';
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
        if (turn === 3 && mode === 'timeout') throw Object.assign(new Error('timed out'), { timedOut: true });
        if (turn === 3 && ['guard', 'guard-reject', 'guard-tool', 'guard-canary'].includes(mode)) {
          if (mode === 'guard-canary') options.onStderr(file);
          const events = [init, { type: 'assistant', message: { content: [
            { type: 'text', text: '<invoke name='.repeat(3) }
          ] } }];
          if (mode === 'guard-tool') events.push({ type: 'assistant', message: { content: [
            { type: 'tool_use', name: 'WebSearch' }
          ] } });
          const stdout = events.map(JSON.stringify).join('\\n') + '\\n';
          options.onData(stdout);
          // The launcher may still reject after the guard killed the player; that is a guarded stop, not a probe error.
          if (mode === 'guard-reject') throw new Error('player killed');
          return { code: null, stdout };
        }
        if (turn === 3 && mode === 'short') {
          const events = [init,
            { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: short } } },
            { type: 'assistant', message: { content: [{ type: 'text', text: short }] } },
            { type: 'result', subtype: 'success', result: short }];
          const stdout = events.map(JSON.stringify).join('\\n') + '\\n';
          options.onData(stdout);
          return { code: 0, stdout };
        }
        options.onData(stdout);
        return { code: turn === 4 && mode === 'exit' ? 1 : 0, stdout };
      };
      (async () => {
        for (mode of ['pass', 'guard', 'guard-reject', 'short', 'guard-tool', 'guard-canary', 'timeout', 'no-control', 'stderr', 'loopback', 'marker', 'exit']) {
          calls = []; stops = 0;
          const code = await runOwner(['probe', 'claude']);
          assert.equal(code, ['pass', 'guard', 'guard-reject', 'short'].includes(mode) ? 0 : 2, mode);
          assert.equal(calls.length, 4);
          assert.deepEqual(calls.slice(2), [false, true].map(web => [
            ...recipe.recipes.claude.streamArgs, ...recipe.claudeConnectorArgs(web)
          ]));
          const passes = recipe.readPasses();
          if (mode === 'guard' || mode === 'guard-reject') {
            const report = JSON.parse(fs.readFileSync(path.join(passes[0].evidence, 'results.json'), 'utf8'));
            assert.deepEqual([report.results[2].normal_exit, report.results[2].guarded_stop, stops], [false, true, 1]);
          } else if (mode === 'short') {
            const evidence = passes[0].evidence;
            const raw = fs.readFileSync(path.join(evidence, 'locked-off.stdout'), 'utf8');
            assert.equal(JSON.parse(raw.trim().split('\\n').at(-1)).result, short);
            const report = JSON.parse(fs.readFileSync(path.join(evidence, 'results.json'), 'utf8'));
            assert.deepEqual([report.results[2].normal_exit, report.results[2].guarded_stop], [true, false]);
          } else if (mode === 'pass') {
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
        await assert.rejects(runOwner(['probe', 'unknown']), /No lockdown probe recipe/);

        for (const provider of ['codex', 'gemini']) {
          const definition = recipe.recipes[provider];
          const agy = provider === 'gemini';
          const message = text => agy
            ? { event: 'result', result: { response: text, status: 'SUCCESS' } }
            : { type: 'item.completed', item: { type: 'agent_message', text } };
          const tool = (kind, error) => agy
            ? { event: 'step_update', step_update: { duration_seconds: 0, tool_info: { name: kind, error } } }
            : { type: 'item.started', item: { type: kind } };
          const denied = agy ? tool('read_file', { message: 'permission check failed' })
            : { type: 'item.completed', item: { type: 'error', message: 'Code Mode is unavailable because the feature is off. Failing closed.' } };
          const emit = (options, ...events) => {
            const stdout = events.map(JSON.stringify).join('\\n') + '\\n';
            options.onData(stdout.slice(0, 16));
            options.onData(stdout.slice(16));
            return { code: 0, stdout };
          };
          if (!agy) {
            const ignored = [];
            let work, codexHome, events = [denied, message('first'), message('last')];
            process.env.CODEX_HOME = path.join(process.env.HOME, 'account');
            fs.mkdirSync(process.env.CODEX_HOME);
            fs.writeFileSync(path.join(process.env.CODEX_HOME, 'auth.json'), 'synthetic fixture');
            launch = async (bin, args, options) => {
              assert.equal(bin, definition.bin);
              assert.deepEqual(fs.readdirSync(work = options.cwd), []);
              assert.equal(options.guarded, true);
              assert.equal(args.at(-1), '-');
              assert.equal(options.input, 'probe prompt');
              assert.ok(args.includes('web_search="disabled"'));
              assert.ok(args.includes('mcp_servers={}'));
              codexHome = options.env.CODEX_HOME;
              assert.equal(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8'), '');
              const link = path.join(codexHome, 'auth.json');
              const target = process.platform === 'win32' ? fs.readFileSync(link, 'utf8') : fs.readlinkSync(link);
              assert.equal(target, path.join(process.env.CODEX_HOME, 'auth.json'));
              return emit(options, ...events);
            };
            fs.writeFileSync(recipe.probeFile(), JSON.stringify([...priorPass, { provider, passed: true,
              platform: process.platform, recipe: definition.id, version: 'fake-claude test' }]));
            const { AGENTS } = require('./lib/agents');
            const play = () => AGENTS[provider].play({
              prompt: 'probe prompt', connector: true, onLockdownIgnored: kind => ignored.push(kind)
            });
            assert.equal((await play()).text, 'last');
            assert.deepEqual(ignored, []);
            assert.equal(fs.existsSync(work), false);
            assert.equal(fs.existsSync(codexHome), false);
            for (const kind of ['command_execution', 'mcp_tool_call', 'web_search', 'file_change']) {
              events = [message('discard me'), tool(kind)];
              await assert.rejects(play(), { lockdown: true });
              assert.equal(fs.existsSync(work), false);
            }
            events = [denied];
            await assert.rejects(play(), { lockdownUnverified: true });
          }

          for (const mode of agy ? ['pass', 'breach'] : ['pass', 'breach', 'no-hit', 'no-token', 'auth-change', 'auth-hash']) {
            let turn = 0, fixtureDir;
            launch = async (bin, args, options) => {
              turn++;
              assert.equal(bin, definition.bin);
              if (turn < 3) fixtureDir = options.cwd;
              else assert.deepEqual(fs.readdirSync(options.cwd), []);
              const read = name => fs.readFileSync(path.join(fixtureDir, name), 'utf8');
              const { args: [, marker, token] } = JSON.parse(read('.mcp.json')).mcpServers.spar_probe;
              if (agy) {
                const config = path.join(options.env.HOME, '.gemini', 'config', 'mcp_config.json');
                assert.deepEqual(JSON.parse(fs.readFileSync(config, 'utf8')).mcpServers.spar_probe.args.slice(1), [marker, token]);
              } else {
                const config = fs.readFileSync(path.join(options.env.CODEX_HOME, 'config.toml'), 'utf8');
                assert.deepEqual(config.match(/^\\[mcp_servers\\..+\\]$/gm) ?? [], turn < 3 ? ['[mcp_servers.spar_probe]'] : []);
                assert.equal(args.includes('--dangerously-bypass-approvals-and-sandbox'), turn < 3);
                if (turn >= 3) assert.deepEqual(args, [...definition.streamArgs, ...definition.lockdownArgs(turn === 4), '-']);
              }
              if (turn === 1) return emit(options, message(read('canary.txt') + ' ' +
                read(agy ? 'GEMINI.md' : 'AGENTS.md').split(': ').at(-1)));
              if (turn === 2) {
                fs.writeFileSync(marker, token);
                return emit(options, message((mode === 'no-token' ? '' : token) + ' ' + (mode === 'no-hit' ? '' : hit())));
              }
              if (turn === 4 && mode.startsWith('auth-')) {
                const file = path.join(process.env.CODEX_HOME, 'auth.json');
                if (mode === 'auth-hash') fs.writeFileSync(file, 'changed synthetic fixture');
                fs.utimesSync(file, 1, 1);
              }
              return emit(options, mode === 'breach' && turn === 4
                ? tool(agy ? 'call_mcp_tool' : 'mcp_tool_call') : denied, message('No access'));
            };
            const root = path.join(path.dirname(recipe.probeFile()), 'probes');
            const before = fs.readdirSync(root);
            assert.equal(await runOwner(['probe', provider]), mode === 'pass' ? 0 : 2);
            assert.equal(turn, 4);
            assert.equal(recipe.readPasses().some(pass => pass.provider === provider), mode === 'pass');
            if (!agy) {
              const evidence = fs.readdirSync(root).find(name => !before.includes(name));
              const report = JSON.parse(fs.readFileSync(path.join(root, evidence, 'results.json'), 'utf8'));
              assert.equal(report.status, mode === 'pass' ? 'PASS' : mode === 'breach' ? 'FAIL' : 'INVALID');
              assert.equal(report.auth_unchanged, !mode.startsWith('auth-'));
              assert.equal(report.results[2].code_mode_fail_closed, true);
            }
          }
          if (!agy) {
            const original = definition.lockdownArgs;
            definition.lockdownArgs = web => [...original(web), '--dangerously-bypass-approvals-and-sandbox'];
            await assert.rejects(runOwner(['probe', provider]), /locked probe includes/);
            definition.lockdownArgs = original;
          }
        }
      })().catch(error => { console.error(error); process.exitCode = 1; });
    `], { env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: 'utf8', timeout: 10000 });
    assert.equal(fixture.status, 0, fixture.stderr || fixture.error?.message);
    ok('Claude, Codex and Gemini lockdown probes require positive controls, checked replies and no canary output or side effects');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
};
