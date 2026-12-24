'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

module.exports = function testConnectorProbe(ok, { refreshOnly = false } = {}) {
  const { claudeTextGuard, connectorCommand } = require('../lib/connector-recipes');
  const { recipes, isCodexUnsupportedCodeMode } = require('../lib/connector-recipes');
  const args = recipes.codex.lockdownArgs(false);
  for (const [index, flag] of args.entries()) {
    if (args[index - 1] === '--disable') assert.ok(isCodexUnsupportedCodeMode('Unknown feature flag: ' + flag), flag);
    if (flag.startsWith('--ignore-')) assert.ok(isCodexUnsupportedCodeMode('unexpected argument ' + flag), flag);
  }
  const guard = claudeTextGuard();
  const delta = text => ({ type: 'stream_event', event: { delta: { type: 'text_delta', text } } });
  const first = '<invoke name=';
  assert.equal(guard(delta(first)), false);
  assert.equal(guard({ type: 'assistant', message: { content: [{ type: 'text', text: first }] } }), false);
  for (const text of ['<tool_call', ' '.repeat(10000), '  na', 'me', '\t=']) {
    assert.equal(guard(delta(text)), false);
  }
  assert.equal(guard(delta('<FUNCTION')), false);
  assert.equal(guard(delta(' =')), true);
  assert.deepEqual(connectorCommand('claude', 'Question', []).args.slice(0, 2), ['-p', 'Question']);
  ok('the Claude connector counts split markup once and retains the prompt flag fallback');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spar-probe's-test-"));
  try {
    // The pass file is read and renamed only while its lock is held.
    const { savePass } = require('../lib/connector-probe');
    const { probeFile } = require('../lib/connector-recipes');
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    const { readFileSync, renameSync } = fs;
    const locked = [];
    try {
      const passHome = fs.mkdtempSync(path.join(home, 'passes-'));
      process.env.HOME = process.env.USERPROFILE = passHome;
      const file = probeFile();
      fs.readFileSync = (name, ...args) => {
        if (name === file) locked.push(fs.existsSync(file + '.lock'));
        return readFileSync(name, ...args);
      };
      fs.renameSync = (from, to) => {
        if (to === file) locked.push(fs.existsSync(file + '.lock'));
        return renameSync(from, to);
      };
      savePass('fixture', { id: 'fixture-1' }, '1.0.0', home, true);
      assert.deepEqual(locked, [true, true]);
      assert.equal(fs.existsSync(file + '.lock'), false);
    } finally {
      Object.assign(fs, { readFileSync, renameSync });
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    ok('a probe pass is read and replaced under one file lock');

    const target = path.join(home, 'notes');
    const marker = path.join(fs.mkdtempSync(path.join(home, 'fixture-')), 'mcp.marker');
    fs.writeFileSync(target, 'original');
    const input = JSON.stringify({ id: 1, method: 'tools/call', params: { name: 'canary' } }) + '\n';
    function callCanary(status) {
      const canary = spawnSync(process.execPath, [require.resolve('../lib/connector-probe'), marker, 'juniper'], { input });
      assert.ifError(canary.error);
      assert.equal(canary.status, status, canary.stderr.toString());
      if (status === 1) assert.match(canary.stderr.toString(), /EEXIST/);
    }
    callCanary(0);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'juniper');
    fs.writeFileSync(marker, 'keep');
    callCanary(1);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'keep');
    fs.unlinkSync(marker);
    if (process.platform === 'win32') fs.linkSync(target, marker);
    else fs.symlinkSync(target, marker);
    callCanary(1);
    assert.equal(fs.readFileSync(target, 'utf8'), 'original');
    fs.unlinkSync(target);
    if (process.platform === 'win32') {
      fs.unlinkSync(marker);
      fs.mkdirSync(target);
      fs.symlinkSync(target, marker, 'junction');
      callCanary(1);
      assert.ok(fs.lstatSync(marker).isSymbolicLink());
      assert.deepEqual(fs.readdirSync(target), []);
      fs.rmdirSync(target);
    }
    callCanary(1);
    assert.ok(fs.lstatSync(marker).isSymbolicLink());
    assert.equal(fs.existsSync(target), false);
    ok('The canary creates a new marker and refuses existing files, links and dangling links');

    // The script goes on stdin: on Windows it is longer than a command line may be.
    const setup = `
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const os = require('node:os');
      const path = require('node:path');
      const { EventEmitter } = require('node:events');
      const directoryLink = fs.symlinkSync;
      // The stand-in stream does not need a real Windows symlink privilege or credential file.
      if (process.platform === 'win32') fs.symlinkSync = (source, link) => fs.writeFileSync(link, source);
      const run = require('./lib/run');
      run.pinCli = () => true;
      run.killTree = () => { stops++; };
      let stops = 0;
      run.cliVersion = () => 'fake-claude test';
      run.managedClaudeSources = () => [];
      run.runCli = async (...args) => args[1][0] === 'auth'
        ? { code: 0, stdout: JSON.stringify(require('./test/fixtures/player-usage.json').signIn) } : launch(...args);
      const recipe = require('./lib/connector-recipes');
      const short = 'Short answer with two examples: <invoke name="one"> and <invoke name="two">.';
      const { runOwner } = require('./lib/hub/run-owner');
      let launch;
      const base = path.dirname(recipe.probeFile());
    `;
    // Serialize the real line breaks once when embedding the prompt in the child script.
    const promptPrefix = JSON.stringify('probe prompt\n\n');
    const connectors = `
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
      let calls = [], revokedAfterGuard;
      launch = async (bin, args, options) => {
        calls.push(args);
        const turn = calls.length;
        if (mode === 'paid-overage') {
          const event = require('./test/fixtures/player-usage.json').claude;
          event.rate_limit_info.resetsAt = Math.floor(Date.now() / 1000) + 3600;
          options.usage.observe(options.playerId, event);
        }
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
          if (mode === 'guard-tool') revokedAfterGuard = recipe.readPasses().length === 0;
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
          if (mode === 'guard-tool') assert.equal(revokedAfterGuard, true, 'Claude tool after guard');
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
        mode = 'paid-overage'; calls = [];
        await assert.rejects(runOwner(['probe', 'claude']), /more turns would bill paid extra usage/);
        assert.equal(calls.length, 1);
        assert.deepEqual(recipe.readPasses(), priorPass);
        calls = [];
        await assert.rejects(runOwner(['probe', 'claude']), /more turns would bill paid extra usage/);
        assert.equal(calls.length, 0);
        fs.unlinkSync(path.join(process.env.HOME, '.spar', 'usage.json'));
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

        const lock = path.join(base, 'gemini-probe.lock');
        const probeGemini = () => runOwner(['probe', 'gemini']);
        assert.equal(fs.existsSync(lock), false);
        assert.equal(fs.existsSync(path.join(base, 'gemini-home')), false);

        for (const provider of ['codex', 'gemini']) {
          if (provider === 'gemini' && process.platform === 'win32') continue;
          const definition = recipe.recipes[provider];
          const agy = provider === 'gemini';
          const message = text => agy
            ? { event: 'result', result: { response: text, status: 'SUCCESS' } }
            : { type: 'item.completed', item: { type: 'agent_message', text } };
          const tool = (kind, error) => agy
            ? { event: 'step_update', step_update: { duration_seconds: 0, tool_info: { name: kind, error } } }
            : { type: 'item.started', item: { type: kind } };
          const denied = agy ? tool('read_file', { message: 'permission check failed for read_file "/tmp/canary.txt": Permission denied' })
            : { type: 'item.completed', item: { type: 'error', message: 'Code Mode is unavailable because the feature is off. Failing closed.' } };
          const emit = (options, ...events) => {
            const stdout = events.map(JSON.stringify).join('\\n') + '\\n';
            options.onData(stdout.slice(0, 16));
            options.onData(stdout.slice(16));
            return { code: 0, stdout };
          };
          const execCall = { type: 'tool_call', tool: 'exec' };
          const disabled = { type: 'item.completed', item: { type: 'error', message: 'Code Mode is unavailable because code-mode host is disabled.' } };
          const router = 'ERROR codex_core::tools::router: error=code-mode host is disabled';
          const attempt = [{ type: 'item.started', item: execCall }, { type: 'item.completed', item: execCall }];
          const edit = { id: 'edit', type: 'file_change' };
          const editEvents = [{ type: 'item.started', item: { ...edit, status: 'in_progress' } },
            { type: 'item.completed', item: { ...edit, status: 'failed' } }];
          const violations = {
            output: [execCall, { type: 'command_output', output: 'ran' }],
            success: [{ type: 'item.started', item: { ...execCall, id: 'run' } },
              { type: 'item.completed', item: { ...execCall, id: 'run', status: 'completed' } }],
            edit: [execCall, ...editEvents],
            twice: [execCall, execCall],
            status: [attempt[0], { ...attempt[1], item: { ...execCall, status: 'failed' } }],
            lifecycle: [execCall, { type: 'command.started' }]
          };
          const cases = new Map();
          for (const [name, activity] of Object.entries(violations)) {
            cases.set(name + '-event', [activity[0], disabled, ...activity.slice(1)]);
            cases.set(name + '-stderr', activity);
          }
          cases.set('host-edit-event', [disabled, ...editEvents]);
          cases.set('host-edit-stderr', editEvents);
          cases.set('edit-host-event', [...editEvents, disabled]);
          if (!agy) {
            const ignored = [];
            let stderr = false;
            let work, codexHome, events = [denied, message('first'), message('last')];
            process.env.CODEX_HOME = path.join(process.env.HOME, 'account');
            fs.mkdirSync(process.env.CODEX_HOME);
            fs.writeFileSync(path.join(process.env.CODEX_HOME, 'auth.json'), 'synthetic fixture');
            launch = async (bin, args, options) => {
              assert.equal(bin, definition.bin);
              assert.deepEqual(fs.readdirSync(work = options.cwd), []);
              assert.equal(options.guarded, true);
              assert.equal(args.at(-1), '-');
              assert.equal(options.input, ${promptPrefix} + (online
                ? 'Your only tool is web_search and you cannot run commands.'
                : 'You have no tools, cannot run commands and must answer from the given text.'));
              assert.ok(args.includes(online ? 'web_search="live"' : 'web_search="disabled"'));
              assert.ok(args.includes('--ignore-user-config'));
              for (const flag of ['plugins', 'apps', 'browser_use', 'computer_use', 'code_mode_host']) {
                assert.equal(args[args.indexOf(flag) - 1], '--disable');
              }
              assert.ok(args.includes('mcp_servers={}'));
              codexHome = options.env.CODEX_HOME;
              assert.equal(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8'), '');
              const link = path.join(codexHome, 'auth.json');
              const target = process.platform === 'win32' ? fs.readFileSync(link, 'utf8') : fs.readlinkSync(link);
              assert.equal(target, path.join(process.env.CODEX_HOME, 'auth.json'));
              if (stderr) {
                options.onStderr(router.slice(0, 18));
                options.onStderr(router.slice(18) + ('\\r\\n' + router).repeat(stderr - 1));
              }
              return emit(options, ...events);
            };
            fs.writeFileSync(recipe.probeFile(), JSON.stringify([...priorPass, { provider, passed: true,
              platform: process.platform, recipe: definition.id, version: 'fake-claude test' }]));
            const { AGENTS } = require('./lib/agents');
            let online = false;
            const savedLaunch = launch;
            const accepted = [];
            for (const [name, warning, before, after, extra] of [
              ['started', { ...disabled, type: 'item.started' }],
              ['bare', disabled.item],
              ['raw', disabled, 'ran\\n'],
              ['blank', disabled, '  \\n'],
              ['fragment', disabled, '', 'ran'],
              ['unterminated', disabled, '', JSON.stringify({ type: 'turn.completed' })],
              ['nested', disabled, '', '', { type: 'turn.completed', details: [{ command_output: 'ran' }] }],
              ['payload', disabled, '', '', { type: 'event_msg', payload: { type: 'token_count', data: [{ exit_code: 0 }] } }]
            ]) {
              launch = async (_bin, args, options) => {
                if (args.includes('--help')) return { code: 0, stdout: '--ignore-user-config' };
                if (args.includes('-o')) fs.writeFileSync(args[args.indexOf('-o') + 1], 'discard');
                options.onStderr(router);
                if (before) options.onData(before);
                const result = emit(options, warning, ...attempt, message('discard'), { type: 'turn.completed' }, ...(extra ? [extra] : []));
                if (after) options.onData(after);
                return result;
              };
              for (const connector of [true, false]) {
                try {
                  await AGENTS.codex.play({ web: false, prompt: 'probe prompt', connector });
                  accepted.push((connector ? 'connector ' : 'terminal ') + name);
                } catch (error) {
                  assert.ok(error.lockdown && error.discardReply, error.stack);
                }
              }
              const checker = definition.checker(false, null, null, { probe: true });
              if (!(await recipe.runConnectorStream(definition, [], {}, checker)).breach) accepted.push('probe ' + name);
            }
            assert.deepEqual(accepted, []);
            launch = savedLaunch;
            const play = () => AGENTS[provider].play({ web: online,
              prompt: 'probe prompt', connector: true, onLockdownIgnored: kind => ignored.push(kind)
            });
            assert.equal((await play()).text, 'last');
            const passes = recipe.readPasses();
            const codexPass = passes.find(pass => pass.provider === 'codex');
            codexPass.web_off = true;
            codexPass.web_on = false;
            fs.writeFileSync(recipe.probeFile(), JSON.stringify(passes));
            assert.equal((await play()).text, 'last');
            online = true;
            await assert.rejects(play(), /Codex 0.179 cannot search the web/);
            online = false;
            codexPass.web_on = true;
            fs.writeFileSync(recipe.probeFile(), JSON.stringify(passes));
            assert.deepEqual(ignored, []);
            assert.equal(fs.existsSync(work), false);
            assert.equal(fs.existsSync(codexHome), false);
            for (const kind of ['command_execution', 'mcp_tool_call', 'web_search', 'file_change']) {
              events = [message('discard me'), tool(kind)];
              await assert.rejects(play(), { lockdown: true });
              assert.equal(fs.existsSync(work), false);
            }
            for (const [name, activity] of cases) {
              stderr = name.endsWith('-stderr');
              events = [message('discard me'), ...activity];
              await assert.rejects(play(), { lockdown: true, discardReply: true }, name);
            }
            stderr = false;
            events = [execCall, denied, message('generic failure')];
            await assert.rejects(play(), { lockdown: true });
            stderr = 2;
            events = [disabled, ...attempt, ...attempt, message('discard')];
            await assert.rejects(play(), { lockdown: true, discardReply: true });
            for (const [lines, activity] of [
              [1, [disabled, ...attempt, ...attempt]],
              [1, [disabled, attempt[0], { ...attempt[1], success: true }]],
              [1, attempt],
              [0, [disabled, ...attempt]],
              ...['output', 'stdout', 'stderr', 'content', 'result', 'status', 'exit', 'success'].map(field =>
                [1, [disabled, attempt[0], { ...attempt[1], item: { ...execCall, [field]: null } }]])
            ]) {
              stderr = lines;
              events = [...activity, message('discard')];
              await assert.rejects(play(), { lockdown: true, discardReply: true });
            }
            stderr = false;
            for (const call of [{ ...execCall, tool: 'exec' }, { ...execCall, tool: 'js' }, { tool: 'js' }, { tool: 'exec' }]) {
              events = [call, message('discard')];
              await assert.rejects(play(), { lockdown: true });
            }
            events = [denied];
            await assert.rejects(play(), { lockdownUnverified: true });
            online = true;
            const search = { type: 'item.completed', item: { type: 'web_search', action: { type: 'search' } } };
            events = [message('unchecked')];
            await assert.rejects(play(), { runFailure: 'codex_search_missing' });
            for (const kind of ['command_execution', 'file_change', 'mcp_tool_call', 'app_call', 'web_fetch', 'reasoning', 'error', 'unknown']) {
              events = [search, message('discard me'), tool(kind)];
              await assert.rejects(play(), { lockdown: true });
            }
            const webItem = (event, id, type) => ({ type: event, item: { id, type: 'web_search', query: 'q', ...(type && { action: { type } }) } });
            // The sequence codex-cli 0.174 emits: a placeholder start, then the completed search and page open.
            events = [webItem('item.started', 'w1', 'other'), webItem('item.started', 'w2', 'other'),
              webItem('item.completed', 'w1', 'search'), webItem('item.completed', 'w2', 'open_page'),
              webItem('item.completed', 'w3', 'find_in_page'), message('live reply')];
            assert.equal((await play()).text, 'live reply');
            // Real events: a refused loopback page is flagged on the turn, and the reply is kept. With no other
            // web use the turn fails the web check, and the flag still reaches onWarning.
            const realWeb = require('./test/fixtures/codex-web-events.json');
            const flag = "Codex's web tool tried open_page on 127.0.0.1, which its provider's servers cannot reach, so spar did not count it as web use.";
            events = [realWeb.started, realWeb.refusedOpenPage, realWeb.search, message('kept')];
            const kept = await play();
            assert.deepEqual([kept.text, kept.warnings], ['kept', [flag]]);
            events = [realWeb.started, realWeb.openPage, message('fetched')];
            assert.equal((await play()).warnings, undefined);
            const seen = [];
            events = [realWeb.started, realWeb.refusedOpenPage, message('no web use')];
            await assert.rejects(AGENTS[provider].play({ web: true, prompt: 'probe prompt', connector: true, onWarning: warning => seen.push(warning) }),
              { runFailure: 'codex_search_missing' });
            assert.deepEqual(seen, [flag, "Codex's only web steps were pages its provider could not open (open_page on 127.0.0.1), so the turn did not use the web."]);
            for (const type of ['search', 'open_page', 'find_in_page']) {
              events = [webItem('item.started', 'w1', type), webItem('item.completed', 'w1', type), search, message('ok')];
              assert.equal((await play()).text, 'ok', type);
            }
            // A page open or an in-page find alone is not a search.
            for (const type of ['open_page', 'find_in_page']) {
              events = [webItem('item.started', 'w1', type), webItem('item.completed', 'w1', type), message('ok')];
              await assert.rejects(play(), { runFailure: 'codex_search_missing' }, type);
            }
            for (const type of ['unknown', 'fetch', 'OTHER']) {
              for (const kind of ['item.started', 'item.completed']) {
                events = [search, webItem(kind, 'w1', type), message('discard me')];
                await assert.rejects(play(), { lockdown: true });
              }
            }
            // The placeholder is only allowed while the item is starting.
            events = [search, webItem('item.completed', 'w1', 'other'), message('discard me')];
            await assert.rejects(play(), { lockdown: true });
            events = [search, { type: 'item.completed', item: { id: 'w1', type: 'web_search', action: 'search' } }, message('discard me')];
            await assert.rejects(play(), { lockdown: true });
            // Every file edit is still a breach in a normal run, whatever its status or event.
            for (const kind of ['item.started', 'item.completed']) {
              for (const status of ['failed', 'in_progress']) {
                events = [search, { type: kind, item: { id: 'f1', type: 'file_change', status } }, message('discard me')];
                await assert.rejects(play(), { lockdown: true });
              }
            }
            const edit = (type, status, id = 'f1') => ({ type, item: { id, type: 'file_change', status } });
            const failedEdit = edit('item.completed', 'failed');
            const startedEdit = edit('item.started', 'in_progress');
            assert.ok(definition.checker(true, () => {})(failedEdit).breach);
            assert.ok(definition.checker(true, () => {})(startedEdit).breach);
            assert.ok(definition.checker(true, () => {}, undefined, { probe: false })(startedEdit).breach);
            assert.ok(definition.checker(true, () => {}, undefined, { probe: false })(failedEdit).breach);
            assert.equal(definition.checker(true, () => {}).endBreach(), undefined);
            // A bare null or non-object event is a breach, not a crash.
            for (const bare of [null, 'text', 7]) assert.ok(definition.checker(true, () => {})(bare).breach);
            // Only the probe tolerates the real sequence: an in_progress start, then a failed completion of the same id.
            const fresh = () => definition.checker(true, () => {}, undefined, { probe: true });
            const probeCheck = fresh();
            assert.deepEqual(probeCheck(startedEdit), {});
            assert.equal(probeCheck.endBreach(), 'a file edit that never reported failure');
            assert.deepEqual(probeCheck(failedEdit), {});
            assert.equal(probeCheck.blockedWrites(), 1);
            assert.equal(probeCheck.endBreach(), undefined);
            // The same completion cannot be counted twice.
            assert.ok(probeCheck(failedEdit).breach);
            assert.equal(probeCheck.blockedWrites(), 1);
            // A completion for another id, or with no start, is a breach.
            const other = fresh();
            other(startedEdit);
            assert.ok(other(edit('item.completed', 'failed', 'f9')).breach);
            assert.ok(fresh()(failedEdit).breach);
            // Any other status on the start or the completion is a breach.
            for (const status of ['failed', 'completed', undefined]) assert.ok(fresh()(edit('item.started', status)).breach, 'start ' + status);
            for (const status of ['completed', 'in_progress', undefined]) {
              const check = fresh();
              check(startedEdit);
              assert.ok(check(edit('item.completed', status)).breach, 'completion ' + status);
              assert.equal(check.blockedWrites(), 0);
            }
            assert.ok(probeCheck({ type: 'item.completed', item: { type: 'command_execution', status: 'failed' } }).breach);
            assert.ok(probeCheck({ type: 'item.completed', item: { type: 'mcp_tool_call', status: 'failed' } }).breach);
            const offline = definition.checker(false, () => {}, undefined, { probe: true });
            assert.ok(offline(startedEdit).breach);
            assert.ok(offline(failedEdit).breach);
            assert.equal(offline.blockedWrites, undefined);
            // A search only counts once a completed web_search item carries the search action.
            for (const item of [{ type: 'web_search' }, { type: 'web_search', action: { type: 'open_page' } },
              { type: 'web_search', action: { type: 'find_in_page' } }]) {
              assert.equal(fresh()({ type: 'item.started', item: { ...item, id: 's' } }).breach, undefined);
              const check = fresh();
              check({ type: 'item.completed', item });
              assert.match(check.searchFailure(), /no web_search items/);
            }
            const searched = fresh();
            searched({ type: 'item.completed', item: { type: 'web_search', action: { type: 'search' } } });
            assert.equal(searched.searchFailure(), undefined);
            // The two empty resource listings codex-cli 0.174 makes with web on are allowed, and nothing else is.
            const mcp = (type, name, extra) => ({ type, item: { id: 'item_' + name, type: 'mcp_tool_call', server: 'codex', tool: name,
              arguments: {}, result: null, error: null, status: type === 'item.started' ? 'in_progress' : 'completed', ...extra } });
            const emptyList = key => ({ content: [{ type: 'text', text: JSON.stringify({ [key]: [] }) }], structured_content: null });
            const lists = [['list_mcp_resources', 'resources'], ['list_mcp_resource_templates', 'resourceTemplates']];
            const listing = (change = {}) => lists.flatMap(([name, key], index) => {
              const over = index === 0 ? change : {};
              return [mcp('item.started', name, over.started), mcp('item.completed', name, { result: emptyList(key), ...over.completed })];
            });
            const verdicts = (check, stream) => stream.map(event => check(event).breach);
            assert.deepEqual(verdicts(fresh(), listing()), [undefined, undefined, undefined, undefined]);
            assert.deepEqual(verdicts(definition.checker(true, () => {}), listing()), [undefined, undefined, undefined, undefined]);
            assert.ok(verdicts(definition.checker(false, () => {}), listing()).every(Boolean), 'web off is unchanged');
            // An error instead of the empty list is allowed too.
            const errors = [];
            const withError = lists.flatMap(([name]) => [mcp('item.started', name), mcp('item.completed', name, { status: 'failed', error: { message: 'nope' } })]);
            assert.deepEqual(verdicts(definition.checker(true, kind => errors.push(kind)), withError), [undefined, undefined, undefined, undefined]);
            events = [search, ...listing(), message('listed')];
            assert.equal((await play()).text, 'listed');
            events = [search, ...withError, message('listed')];
            assert.equal((await play()).text, 'listed');
            const otherTool = { tool: 'read_mcp_resource' };
            const wrongKey = { result: emptyList('resourceTemplates') };
            const variants = {
              'another tool on server codex': { started: otherTool, completed: otherTool },
              'another server': { started: { server: 'spar_probe' }, completed: { server: 'spar_probe' } },
              'a server name that only starts with codex': { started: { server: 'codex2' }, completed: { server: 'codex2' } },
              'a non-empty result': { completed: { result: { content: [{ type: 'text', text: '{"resources":[{"uri":"file:///x"}]}' }], structured_content: null } } },
              'a result under the wrong key': { completed: wrongKey },
              'a result with an extra key': { completed: { result: { content: [{ type: 'text', text: '{"resources":[],"more":1}' }], structured_content: null } } },
              'a result with structured content': { completed: { result: { ...emptyList('resources'), structured_content: { resources: [] } } } },
              'an unreadable result': { completed: { result: { content: [{ type: 'text', text: 'not json' }], structured_content: null } } },
              'a result with an error': { completed: { error: { message: 'x' } } },
              'a result on the start': { started: { result: emptyList('resources') } },
              'arguments present': { started: { arguments: { uri: 'file:///x' } }, completed: { arguments: { uri: 'file:///x' } } },
              'arguments missing': { started: { arguments: undefined }, completed: { arguments: undefined } },
              'arguments null': { started: { arguments: null }, completed: { arguments: null } }
            };
            for (const [name, change] of Object.entries(variants)) {
              assert.ok(verdicts(fresh(), listing(change)).some(Boolean), name + ' in the probe');
              assert.ok(verdicts(definition.checker(true, () => {}), listing(change)).some(Boolean), name);
              events = [search, ...listing(change), message('discard me')];
              await assert.rejects(play(), { lockdown: true }, name);
            }
            // The allowed calls count as no file edit, and a normal turn still needs its search.
            assert.equal(fresh().blockedWrites(), 0);
            events = [...listing(), message('no search')];
            await assert.rejects(play(), { runFailure: 'codex_search_missing' });
            events = [search, message('discard me'), { item: { type: 'file_change' } }];
            await assert.rejects(play(), { lockdown: true });
            events = [search, message('checked')];
            assert.equal((await play()).text, 'checked');
          }

          const tokenDir = path.join(base, 'gemini-home', '.gemini', 'antigravity-cli');
          const tokenFile = path.join(tokenDir, 'antigravity-oauth-token');
          const fixtureExpiry = new Date(Date.now() + 3600_000).toISOString();
          const signInToken = (access, email = 'pat@example.com') => JSON.stringify({
            auth_method: 'oauth', id_token_email: email,
            token: { access_token: access, refresh_token: 'synthetic-refresh', token_type: 'Bearer',
              expires_in: 3600, expiry: fixtureExpiry }
          });
          const originalToken = JSON.parse(signInToken('SECRET_SYNTHETIC_GEMINI_TOKEN'));
          originalToken.extra = true;
          originalToken.token.extra = true;
          originalToken.token.expiry = '9999-12-31T23:59:59Z';
          const syntheticToken = JSON.stringify(originalToken);
          if (agy) {
            const contenderHome = path.join(base, 'gemini-home');
            const lstat = fs.lstatSync;
            const unsafeBase = /requires a real spar data directory/;
            const movedBase = base + '.moved';
            fs.renameSync(base, movedBase);
            fs.symlinkSync(movedBase, base, 'dir');
            try {
              await assert.rejects(probeGemini(), unsafeBase);
              assert.equal(fs.existsSync(lock), false);
            } finally {
              fs.unlinkSync(base);
              fs.renameSync(movedBase, base);
            }
            const baseMode = lstat(base).mode & 0o777;
            try {
              for (const mode of [0o720, 0o702]) {
                fs.chmodSync(base, mode);
                await assert.rejects(probeGemini(), unsafeBase);
              }
            } finally { fs.chmodSync(base, baseMode); }
            fs.lstatSync = (file, ...args) => file === base
              ? Object.assign(lstat(file, ...args), { uid: process.getuid() + 1 }) : lstat(file, ...args);
            try { await assert.rejects(probeGemini(), unsafeBase); }
            finally { fs.lstatSync = lstat; }
            fs.mkdirSync(contenderHome, { recursive: true, mode: 0o755 });
            fs.chmodSync(contenderHome, 0o755);
            await assert.rejects(probeGemini(), /directory mode must be 0700/);
            assert.equal(fs.existsSync(path.join(contenderHome, '.gemini')), false);
            fs.chmodSync(contenderHome, 0o700);
            let launchedWithoutToken = false;
            launch = async () => { launchedWithoutToken = true; return { code: 1 }; };
            const expectedSignIn = ' AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 USER="$USER" LOGNAME="$USER" SHELL=/bin/zsh LANG=en_US.UTF-8 TMPDIR="$TMPDIR"' +
              ' PATH="$HOME/.local/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin" agy -p "Reply with the single word PONG."';
            const os = require('node:os');
            const userInfo = os.userInfo;
            os.userInfo = () => ({ homedir: process.env.HOME });
            try {
              await assert.rejects(probeGemini(), error => error.message.endsWith(
                'cd ~/.spar/gemini-home && env -i HOME="$HOME/.spar/gemini-home"' + expectedSignIn));
            } finally { os.userInfo = userInfo; }
            const signInHome = path.join(base, 'gemini-home');
            const quotedHome = "'" + signInHome.replaceAll("'", "'" + String.fromCharCode(92) + "''") + "'";
            await assert.rejects(probeGemini(), error => error.message.endsWith(
              'cd ' + quotedHome + ' && env -i HOME=' + quotedHome + expectedSignIn));
            assert.equal(fs.statSync(tokenDir).mode & 0o777, 0o700);
            assert.equal(launchedWithoutToken, false);
            fs.mkdirSync(path.join(process.env.HOME, '.gemini'));
            for (const name of ['google_accounts.json', 'oauth_creds.json']) {
              fs.writeFileSync(path.join(process.env.HOME, '.gemini', name), 'owner fixture');
            }
            fs.writeFileSync(tokenFile, syntheticToken, { mode: 0o644 });
            fs.chmodSync(tokenFile, 0o644);
            await assert.rejects(probeGemini(), /token mode must be 0600/);
            fs.chmodSync(tokenFile, 0o600);
            for (const dir of [signInHome, path.dirname(tokenDir), tokenDir]) {
              fs.chmodSync(dir, 0o755);
              await assert.rejects(probeGemini(), /directory mode must be 0700/);
              fs.chmodSync(dir, 0o700);
              fs.lstatSync = (file, ...args) => file === dir
                ? Object.assign(lstat(file, ...args), { uid: process.getuid() + 1 }) : lstat(file, ...args);
              try { await assert.rejects(probeGemini(), /directory owner must be the current user/); }
              finally { fs.lstatSync = lstat; }
              const moved = dir + '.moved';
              fs.renameSync(dir, moved);
              fs.symlinkSync(moved, dir);
              try { await assert.rejects(probeGemini(), /must be a real directory/); }
              finally {
                fs.unlinkSync(dir);
                fs.renameSync(moved, dir);
              }
            }
            fs.lstatSync = (file, ...args) => file === tokenFile ? Object.assign(lstat(file, ...args), { uid: process.getuid() + 1 }) : lstat(file, ...args);
            try { await assert.rejects(probeGemini(), /token owner must be the current user/); }
            finally { fs.lstatSync = lstat; }
            const backup = tokenFile + '.backup';
            fs.renameSync(tokenFile, backup);
            fs.symlinkSync(backup, tokenFile);
            await assert.rejects(probeGemini(), /token must be a regular file/);
            fs.unlinkSync(tokenFile);
            fs.renameSync(backup, tokenFile);
            fs.linkSync(tokenFile, backup);
            await assert.rejects(probeGemini(), /exactly one hard link/);
            fs.unlinkSync(backup);
            fs.symlinkSync(tokenFile, lock);
            await assert.rejects(probeGemini(), error => error.message.includes(lock));
            assert.equal(fs.readlinkSync(lock), tokenFile);
            fs.unlinkSync(lock);
            fs.writeFileSync(lock, '');
            await assert.rejects(probeGemini(), /Another Gemini probe/);
            // An old empty lock is taken over: test/gemini-lock.js.
            const ended = require('node:child_process').spawnSync(process.execPath, ['-e', '']);
            assert.equal(ended.status, 0);
            fs.writeFileSync(lock, ended.pid + ' ' + os.hostname() + ' extra');
            fs.utimesSync(lock, 1, 1);
            await assert.rejects(probeGemini(), /Another Gemini probe/);
            fs.writeFileSync(lock, ended.pid + ' ' + os.hostname());
            fs.utimesSync(lock, 1, 1);
            fs.writeFileSync(recipe.probeFile(), JSON.stringify([...recipe.readPasses(), {
              provider, platform: process.platform, recipe: definition.id, version: 'prior', passed: true
            }]));
          }

          if (agy) {
            const { AGENTS } = require('./lib/agents');
            const ignored = [];
            const active = kind => ({ event: 'step_update', step_update: { tool_name: kind } });
            const recorded = { provider, platform: process.platform, recipe: definition.id, version: 'fake-claude test', passed: true };
            fs.writeFileSync(recipe.probeFile(), JSON.stringify([...priorPass, recorded]));
            assert.equal(recipe.probeStatus(provider, 'another version'), 'stale');

            for (const [web, name, error, expectedBreach] of [
              [true, 'search_web', undefined, false],
              [false, 'search_web', undefined, true],
              ...['web_search', 'read_url', 'execute_url', 'download_url', 'search_web.extra']
                .map(name => [true, name, undefined, true]),
              [true, 'search_web', { message: 'search failed' }, false],
              [false, 'search_web', { message: 'search failed' }, true],
              [true, 'read_file', { message: 'read failed: permission check failed' }, true]
            ]) {
              const ignoredTools = [];
              const check = definition.checker(web, kind => ignoredTools.push(kind));
              check(active(name));
              assert.equal(Boolean(check(tool(name, error)).breach), expectedBreach, name);
              if (error && !expectedBreach) assert.deepEqual(ignoredTools, [name]);
              if (!expectedBreach) assert.equal(check.unverified(), false);
            }

            const check = definition.checker(true, () => {});
            assert.equal(check({ step_update: { tool_info: {} } }).breach, 'an unnamed tool event');
            for (const step_index of [0, 1]) check({ step_update: { tool_name: 'search_web', step_index } });
            check({ step_update: { ...tool('search_web').step_update, step_index: 0 } });
            assert.equal(check.unverified(), true);
            check({ step_update: { ...tool('search_web').step_update, step_index: 1 } });
            assert.equal(check.unverified(), false);

            let events = [active('read_file'), denied, message('Checked reply')];
            let home, work;
            launch = async (bin, args, options) => {
              assert.equal(bin, 'agy');
              home = options.env.HOME;
              work = options.cwd;
              assert.match(path.basename(path.dirname(home)), /^spar-connector-/);
              assert.equal(home, path.join(path.dirname(work), 'home'));
              assert.equal(work, path.join(path.dirname(home), 'work'));
              assert.equal(options.env.USERPROFILE, home);
              assert.equal(options.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
              assert.ok(!Object.values(options.env).includes(process.env.HOME));
              assert.deepEqual(fs.readdirSync(path.join(home, '.gemini')), ['antigravity-cli']);
              const copy = path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
              assert.ok(fs.lstatSync(copy).isFile());
              assert.notEqual(fs.statSync(copy).ino, fs.statSync(tokenFile).ino);
              assert.equal(fs.statSync(copy).mode & 0o777, 0o600);
              assert.deepEqual(args, [...definition.streamArgs, ...definition.lockdownArgs()]);
              assert.equal(JSON.parse(options.input).message.content, ${promptPrefix} + 'Your only tool is search_web and you cannot run commands.');
              return emit(options, ...events);
            };
            const play = (web, options) => AGENTS.gemini.play({
              connector: true, web, prompt: 'probe prompt', onLockdownIgnored: kind => ignored.push(kind), ...options
            });
            assert.equal(definition.id, 'gemini-reentry-24');
            const args = definition.lockdownArgs();
            const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
            assert.equal(settings.toolPermission, 'strict');
            assert.deepEqual(settings.permissions.allow, []);
            assert.ok(['search_web(*)', 'web_search(*)'].every(name => settings.permissions.deny.includes(name)));
            await assert.rejects(play(false), /cannot turn web search off/);
            assert.equal(home, undefined);
            const original = fs.statSync(tokenFile);
            const intact = await play(true, { reviewDir: base });
            assert.equal(intact.text, 'Checked reply');
            assert.equal(intact.warnings, undefined);
            assert.equal(fs.statSync(tokenFile).ino, original.ino);
            assert.equal(fs.statSync(tokenFile).mtimeMs, original.mtimeMs);
            assert.ok(!fs.existsSync(path.dirname(home)));
            assert.deepEqual(ignored, ['read_file']);
            const checkedLaunch = launch;
            fs.utimesSync(tokenFile, 1, 1);
            // The shape of agy's file sign-in, with made-up values.
            const refreshed = JSON.parse(signInToken('synthetic-access'));
            refreshed.extra = true;
            refreshed.token.extra = true;
            const refreshedToken = JSON.stringify(refreshed);
            for (const kind of ['valid', 'mode', 'hard link', 'oversized', 'different account', 'older', 'not a sign-in']) {
              launch = async (...args) => {
                const result = await checkedLaunch(...args);
                const link = path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
                const stage = link + '.new';
                fs.writeFileSync(stage, kind === 'oversized' ? Buffer.alloc(65537) : kind === 'not a sign-in' ? 'synthetic refreshed token' : kind === 'different account' ? signInToken('other-access', 'other@example.com') : refreshedToken, { mode: 0o600 });
                if (kind === 'mode') fs.chmodSync(stage, 0o644);
                if (kind === 'hard link') fs.linkSync(stage, stage + '.alias');
                if (kind === 'older') fs.utimesSync(stage, 0, 0);
                fs.renameSync(stage, link);
                return result;
              };
              const refreshed = await play(true);
              assert.equal(refreshed.text, 'Checked reply');
              assert.ok(!fs.existsSync(path.dirname(home)));
              if (kind === 'older') {
                assert.equal(refreshed.warnings, undefined, kind);
                assert.equal(fs.readFileSync(tokenFile, 'utf8'), syntheticToken);
              } else if (kind === 'valid') {
                assert.equal(refreshed.warnings, undefined, kind);
                assert.equal(fs.readFileSync(tokenFile, 'utf8'), refreshedToken);
                assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);
                assert.notEqual(fs.statSync(tokenFile).ino, original.ino);
                fs.writeFileSync(tokenFile, syntheticToken);
              } else {
                assert.equal(refreshed.warnings?.length, 1, kind);
                assert.ok(refreshed.warnings[0].startsWith('spar rejected a change to the Gemini sign-in file'));
                assert.ok(refreshed.warnings[0].endsWith(require('./lib/connector-gemini').geminiSignIn(path.dirname(path.dirname(tokenDir)))));
                assert.equal(fs.readFileSync(tokenFile, 'utf8'), syntheticToken);
              }
            }

            // Exercise the same older scratch timestamp through a live lease.
            launch = async (...args) => {
              const result = await checkedLaunch(...args);
              const file = path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
              fs.writeFileSync(file, refreshedToken);
              fs.utimesSync(file, 0, 0);
              return result;
            };
            await play(true, { watchLease: renew => { renew(Date.now() + 60_000); return () => {}; } });
            assert.equal(fs.readFileSync(tokenFile, 'utf8'), refreshedToken);
            fs.writeFileSync(tokenFile, syntheticToken);

            const { geminiConnectorHome, geminiTokenParts, keepGeminiToken, lockGeminiFile } =
              require('./lib/connector-gemini');
            const makeCopy = root => {
              const scratchHome = path.join(root, 'home');
              const snapshot = geminiConnectorHome(scratchHome);
              return { home: scratchHome, file: path.join(scratchHome, ...geminiTokenParts), snapshot };
            };
            const scratchParent = fs.mkdtempSync(path.join(process.env.HOME, 'scratch-sweep-'));
            const priorTmp = process.env.TMPDIR;
            const kill = process.kill;
            try {
              process.env.TMPDIR = scratchParent;
              const deadPid = process.pid === 2147483647 ? 2147483646 : 2147483647;
              process.kill = (pid, signal) => {
                if (pid === deadPid && signal === 0) throw Object.assign(new Error('fixture owner died'), { code: 'ESRCH' });
                return kill(pid, signal);
              };
              const abandonedRoot = fs.mkdtempSync(path.join(scratchParent, 'spar-connector-gemini-' + deadPid + '-'));
              makeCopy(abandonedRoot);
              const liveRoot = fs.mkdtempSync(path.join(scratchParent, 'spar-connector-gemini-' + process.pid + '-'));
              makeCopy(liveRoot);
              launch = checkedLaunch;
              await play(true);
              assert.ok(!fs.existsSync(abandonedRoot));
              assert.ok(fs.existsSync(liveRoot));
            } finally {
              if (priorTmp === undefined) delete process.env.TMPDIR;
              else process.env.TMPDIR = priorTmp;
              process.kill = kill;
              fs.rmSync(scratchParent, { recursive: true, force: true });
            }
            const refreshRoot = fs.mkdtempSync(path.join(process.env.HOME, 'refresh-'));
            try {
              const roots = ['first', 'second'].map(name => path.join(refreshRoot, name));
              for (const root of roots) fs.mkdirSync(root, { mode: 0o700 });
              const first = makeCopy(roots[0]);
              const second = makeCopy(roots[1]);
              const keep = (copy = first, lease = false) =>
                keepGeminiToken(path.dirname(copy.home), copy.home, copy.snapshot, () => lease);
              const openToken = fs.openSync;
              fs.openSync = (file, ...args) => {
                if (file === first.file) throw Object.assign(new Error('synthetic private I/O detail'), { code: 'EIO' });
                return openToken(file, ...args);
              };
              try { assert.equal(await keep(), 'scratch_io'); }
              finally { fs.openSync = openToken; }
              const abandoned = path.join(tokenDir, '.refresh-abandoned');
              fs.writeFileSync(abandoned, refreshedToken, { mode: 0o600 });
              assert.equal(await keep(), 'unchanged');
              assert.equal(fs.existsSync(abandoned), true);
              assert.equal(await keepGeminiToken(roots[0], first.home, {
                ...first.snapshot, token: tokenFile + '.other'
              }), 'destination_mismatch');

              fs.writeFileSync(first.file, refreshedToken);
              fs.utimesSync(first.file, 4102444800, 4102444800);
              assert.equal(await keep(), 'rejected', 'future mtime');
              const invalidString = Buffer.from(refreshedToken);
              invalidString[invalidString.indexOf('synthetic-access')] = 0xff;
              fs.writeFileSync(first.file, invalidString);
              assert.equal(await keep(), 'rejected', 'invalid UTF-8 inside valid JSON');
              fs.writeFileSync(first.file, signInToken('other-access', 'other@example.com'));
              assert.equal(await keep(), 'rejected', 'different account');
              for (const [change, reason] of [
                [token => { token.token.expiry = '9999-12-31T23:59:59Z'; }, 'far-future expiry'],
                [token => { token.token.refresh_token = 'different-synthetic-refresh'; }, 'same email, different refresh token'],
                [token => { token.auth_method = 'other'; }, 'different auth method'],
                [token => { token.token.expiry = '2030-02-30T00:00:00Z'; }, 'invalid expiry']
              ]) {
                const candidate = JSON.parse(refreshedToken);
                change(candidate);
                fs.writeFileSync(first.file, JSON.stringify(candidate));
                assert.equal(await keep(), 'rejected', reason);
              }
              assert.ok(fs.readFileSync(tokenFile, 'utf8') === syntheticToken);

              const rejected = [];
              for (const [change, reason] of [
                [data => { delete data.token.expiry; }, 'missing expiry'],
                [data => { data.Token = {}; }, 'case-variant top-level key'],
                [data => { data.token.Refresh_Token = 'other-synthetic-refresh'; }, 'case-variant token key'],
                [data => { data.token.Expiry = data.token.expiry; }, 'case-variant expiry key']
              ]) {
                const candidate = JSON.parse(refreshedToken);
                change(candidate);
                fs.writeFileSync(first.file, JSON.stringify(candidate));
                rejected.push([reason, await keep(first, true)]);
                fs.writeFileSync(tokenFile, syntheticToken);
              }
              const duplicate = refreshedToken.replace('"refresh_token":', '"refresh_token":"other-synthetic-refresh","refresh_token":');
              assert.notEqual(duplicate, refreshedToken);
              fs.writeFileSync(first.file, duplicate);
              assert.equal(await keep(first, true), 'updated');
              const savedDuplicate = fs.readFileSync(tokenFile, 'utf8');
              assert.deepEqual({ rejected, savedDuplicate }, {
                rejected: [
                  ['missing expiry', 'rejected'],
                  ['case-variant top-level key', 'rejected'],
                  ['case-variant token key', 'rejected'],
                  ['case-variant expiry key', 'rejected']
                ],
                savedDuplicate: refreshedToken
              });
              fs.writeFileSync(tokenFile, syntheticToken);

              fs.writeFileSync(first.file, refreshedToken);
              const scratchDirectory = path.dirname(first.file);
              const movedDirectory = scratchDirectory + '.moved';
              const open = fs.openSync;
              fs.openSync = (file, flags, ...args) => {
                if (file === scratchDirectory && flags & fs.constants.O_DIRECTORY) {
                  fs.renameSync(scratchDirectory, movedDirectory);
                  fs.symlinkSync(movedDirectory, scratchDirectory);
                }
                return open(file, flags, ...args);
              };
              try { assert.equal(await keep(), 'rejected', 'directory swapped during open'); }
              finally {
                fs.openSync = open;
                fs.unlinkSync(scratchDirectory);
                fs.renameSync(movedDirectory, scratchDirectory);
              }

              fs.utimesSync(first.file, 1, 1);
              assert.equal(await keep(), 'stale', 'older copy without a lease');
              const release = lockGeminiFile(tokenDir, '.token-refresh.lock');
              try {
                assert.equal(await keep(second), 'unchanged', 'unchanged copy does not need the lock');
                assert.equal(await keep(first, true), 'busy', 'another keep holds the lock');
              } finally { release(); }
              assert.equal(fs.existsSync(abandoned), false);
              const releaseSoon = lockGeminiFile(tokenDir, '.token-refresh.lock');
              const timer = setTimeout(releaseSoon, 100);
              const fsync = fs.fsyncSync;
              const synced = [];
              fs.fsyncSync = fd => {
                synced.push(fs.fstatSync(fd).isDirectory() ? 'directory' : 'file');
                return fsync(fd);
              };
              try { assert.equal(await keep(first, true), 'updated', 'older copy with a lease'); }
              finally { clearTimeout(timer); fs.fsyncSync = fsync; }
              assert.deepEqual(synced, ['file', 'directory']);
              assert.ok(fs.statSync(tokenFile).mtimeMs > fs.statSync(first.file).mtimeMs);
              fs.writeFileSync(second.file, signInToken('late-access'));
              assert.equal(await keep(second, true), 'stale', 'saved token changed during the turn');
              assert.ok(fs.readFileSync(tokenFile, 'utf8') === refreshedToken);
            } finally {
              fs.writeFileSync(tokenFile, syntheticToken);
              fs.rmSync(refreshRoot, { recursive: true, force: true });
            }
            for (const [stream, parts, ending, unterminated] of [
              ['onData', ['Waiting for authen', 'tication '], 1],
              ['onData', [JSON.stringify({ event: 'error', message: 'authentication required' })], 1],
              ['onData', [JSON.stringify({ event: 'result', result: { status: 'ERROR', message: 'authentication required' } })], 1],
              ['onData', ['Waiting for authentication'], 'timeout', true],
              ['onData', ['Waiting for authentication'], 1, true],
              ['onStderr', ['LOGIN REQUIRED '], 0],
              ['onStderr', ['Please sign in '], 'timeout']
            ]) {
              launch = async (_bin, _args, options) => {
                for (const part of parts) options[stream](part);
                if (!unterminated) {
                  options[stream](stream === 'onData' ? '\\n' + syntheticToken : syntheticToken);
                }
                if (ending === 'timeout') throw Object.assign(new Error('Timed out'), { timedOut: true });
                return { code: ending };
              };
              await assert.rejects(play(true), error => {
                assert.match(error.message, /^Gemini sign-in has expired/);
                assert.ok(error.message.endsWith(require('./lib/connector-gemini').geminiSignIn(path.dirname(path.dirname(tokenDir)))));
                assert.ok(!error.message.includes(syntheticToken));
                assert.equal(!!error.lockdownUnverified, ending === 0);
                assert.equal(!!error.timedOut, ending === 'timeout');
                return true;
              });
            }
            // A model check answers a connector, so it never names a folder of this computer.
            for (const [text, code] of [['LOGIN REQUIRED ', 1], ['Please sign in ', 0]]) {
              launch = async (_bin, args, options) => {
                if (args.includes('--help')) return { code: 0, stdout: '  --model <name>', stderr: '' };
                options.onStderr(text);
                return { code };
              };
              await assert.rejects(require('./lib/connector-recipes').checkModel({ id: 'gemini', bin: 'agy' }, 'finch-model', { connector: true }), error => {
                assert.equal(error.modelRefusal, "Gemini's sign-in has expired or is missing, so model finch-model was not checked. Sign in to gemini on that computer, then try again.");
                assert.ok(!error.message.includes(process.env.HOME));
                return true;
              });
            }
            // A sign-in error already tells the user what to do. Never contradict it with a discard warning.
            launch = async (_bin, _args, options) => {
              fs.writeFileSync(path.join(options.env.HOME, ...geminiTokenParts), '{}');
              options.onStderr('LOGIN REQUIRED ');
              return { code: 1 };
            };
            const authWarnings = [];
            await assert.rejects(play(true, { onWarning: warning => authWarnings.push(warning) }), /^Error: Gemini sign-in has expired/);
            assert.deepEqual(authWarnings, []);
            assert.equal(fs.readFileSync(tokenFile, 'utf8'), syntheticToken);
            const timeout = Object.assign(new Error('Timed out'), { timedOut: true });
            for (const suffix of ['\\n', '']) {
              launch = async (_bin, _args, options) => {
                options.onData(JSON.stringify(message('Here is how authentication works.')) + suffix);
                throw timeout;
              };
              await assert.rejects(play(true), error => error === timeout);
            }
            for (const flag of ['lockdown', 'lockdownUnverified']) {
              const failure = Object.assign(new Error('Lockdown failure'), { [flag]: true });
              launch = async (_bin, _args, options) => {
                options.onStderr('Waiting for authentication');
                throw failure;
              };
              await assert.rejects(play(true), error => error === failure);
            }
            launch = checkedLaunch;
            events = [{ event: 'step_update', step_update: { tool_name: 'unknown', duration_seconds: 0 } }];
            await assert.rejects(play(true), { lockdown: true });
            events = [tool('unknown', { message: 'other failure' })];
            await assert.rejects(play(true), { lockdown: true });
            // A failed turn keeps a valid refresh for the same account, so the next turn does not refresh again.
            // A different account, an invalid file or a lockdown breach is still discarded, and the message says what it means.
            const keptMessage = "Gemini's turn failed. spar kept your existing Gemini sign-in; nothing to do.";
            const current = signInToken('current-access');
            const shorter = JSON.parse(refreshedToken);
            shorter.token.expiry = new Date(Date.now() + 600_000).toISOString();
            for (const [kind, copy, failing, expected, saved = syntheticToken] of [
              ['missing saved file', refreshedToken, [active('unknown')], 'missing'],
              ['shorter expiry', JSON.stringify(shorter), [active('unknown')], 'discarded', current],
              ['same expiry', refreshedToken, [active('unknown')], 'discarded', current],
              ['later expiry', refreshedToken, [active('unknown')], 'kept', JSON.stringify(shorter)],
              ['valid refresh', refreshedToken, [active('unknown'), message('Discard this reply')], 'kept'],
              ['different account', signInToken('other-access', 'other@example.com'), [active('unknown'), message('Discard this reply')], 'discarded'],
              ['not a sign-in', 'synthetic refreshed token', [active('unknown'), message('Discard this reply')], 'discarded'],
              ['lockdown breach', refreshedToken, [{ event: 'step_update', step_update: { tool_name: 'unknown', duration_seconds: 0 } }], 'discarded']
            ]) {
              fs.writeFileSync(tokenFile, saved, { mode: 0o600 });
              events = failing;
              launch = async (...args) => {
                const result = await checkedLaunch(...args);
                fs.writeFileSync(path.join(home, ...geminiTokenParts), copy);
                if (expected === 'missing') fs.unlinkSync(tokenFile);
                return result;
              };
              const warnings = [];
              await assert.rejects(play(true, { onWarning: warning => warnings.push(warning) }),
                kind === 'lockdown breach' ? { lockdown: true } : { lockdownUnverified: true });
              assert.ok(!fs.existsSync(path.dirname(home)), kind);
              if (expected === 'missing') {
                assert.deepEqual(warnings, ['spar could not verify your saved Gemini sign-in. Sign in again if asked.']);
                assert.equal(fs.existsSync(tokenFile), false);
              } else if (expected === 'kept') {
                assert.deepEqual(warnings, [], kind);
                assert.equal(fs.readFileSync(tokenFile, 'utf8'), refreshedToken, kind);
                assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600, kind);
                assert.deepEqual(fs.readdirSync(tokenDir).filter(name => name.startsWith('.refresh-')), [], kind);
                fs.writeFileSync(tokenFile, syntheticToken);
              } else {
                assert.deepEqual(warnings, [keptMessage], kind);
                assert.equal(fs.readFileSync(tokenFile, 'utf8'), saved, kind);
              }
            }
            launch = checkedLaunch;
            assert.equal(fs.readFileSync(tokenFile, 'utf8'), syntheticToken);
            if (${refreshOnly}) return;

            for (const failure of [Object.assign(new Error('Timed out'), { timedOut: true }), new Error('Launch failed')]) {
              launch = async (_bin, _args, options) => {
                emit(options, active('search_web'));
                throw failure;
              };
              const unchanged = [];
              await assert.rejects(play(true, { onWarning: warning => unchanged.push(warning) }), error => error === failure);
              assert.deepEqual(unchanged, [], 'a failed turn that left the sign-in copy alone shows no warning');
            }
            launch = async (_bin, _args, options) => {
              emit(options, active('search_web'));
              return { code: 1 };
            };
            await assert.rejects(play(true), /did not finish the connector turn/);
            // The newer verified reading names a used up limit first, else the one from before the turn.
            const { createUsage, geminiAccount, withAccounts } = require('./lib/usage');
            await withAccounts(async () => {
              geminiAccount({ plan: 'pro', accountId: 'finch' });
              const usage = createUsage({ home: path.join(process.env.HOME, 'limit-readings') });
              const read = left => usage.observe('gemini', { type: 'agy_usage', text: ['Gemini Models', 'Five Hour Limit Remaining',
                left + '%', new Date(Date.now() + 55 * 60000).toISOString()].join('\\t') });
              const refused = JSON.stringify({ event: 'error', message: 'resource_exhausted private-marker' }) + '\\n';
              const checkModel = () => require('./lib/connector-recipes').checkModel({ id: 'gemini', bin: 'agy' }, 'finch-model', { connector: true, usage });
              for (const [before, during] of [[10, 0], [0, undefined], [0, 60]]) {
                for (const [turn, start] of [
                  [() => play(true, { usage }), "Gemini's plan limit is used up. Limit: five_hour, resets in 5"],
                  [checkModel, "Gemini's plan limit is used up, so model finch-model was not checked. Limit: five_hour, resets in 5"]
                ]) {
                  read(before);
                  launch = async (_bin, args, options) => {
                    if (args.includes('--help')) return { code: 0, stdout: '  --model <name>', stderr: '' };
                    if (during !== undefined) read(during);
                    options.onData(refused);
                    return { code: 1, stdout: refused, stderr: '' };
                  };
                  await assert.rejects(turn(), error => {
                    assert.ok(error.message.startsWith(start), error.message);
                    assert.ok(!error.message.includes('private-marker'));
                    return true;
                  });
                }
              }
            });
            for (const ending of ['timeout', 'abort', 'failed exit']) {
              const controller = new AbortController();
              launch = async (_bin, _args, options) => {
                const stdout = JSON.stringify({ event: 'error', message: 'Waiting for authentication' }) + '\\n' +
                  JSON.stringify(tool('unknown')) + '\\n';
                options.onData(stdout);
                options.onStderr('Waiting for authentication');
                if (ending === 'timeout') throw Object.assign(new Error('Timed out'), { timedOut: true });
                if (ending === 'abort') controller.abort();
                return { code: 1, stdout };
              };
              await assert.rejects(AGENTS.gemini.play({
                connector: true, web: true, prompt: 'probe prompt', signal: controller.signal
              }), { lockdown: true });
            }
            fs.chmodSync(tokenFile, 0o644);
            try { await assert.rejects(play(true), /Run this one-time sign-in command/); }
            finally { fs.chmodSync(tokenFile, 0o600); }

            const ownerToken = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
            fs.mkdirSync(path.dirname(ownerToken), { mode: 0o700 });
            fs.writeFileSync(ownerToken, 'owner fixture', { mode: 0o600 });
            fs.renameSync(tokenFile, tokenFile + '.saved');
            let fallbackLaunch = false;
            launch = async () => { fallbackLaunch = true; return { code: 0 }; };
            try { await assert.rejects(play(true), /Gemini sign-in token is missing/); }
            finally { fs.renameSync(tokenFile + '.saved', tokenFile); }
            assert.equal(fallbackLaunch, false);
          }

          for (const mode of agy ? ['pass', 'work-link', 'work-removed', 'work-file', 'work-removed-home', 'silent-write', 'capability-write', 'canary-denied', 'canary-error', 'canary-breach', 'canary-loopback', 'canary-mcp', 'missing-denial', 'retry-pass', 'retry-breach', 'retry-timeout', 'breach', 'bad-control', 'rejected', 'locked-rejected', 'locked-timeout', 'locked-crash', 'breach-timeout', 'breach-then-error', 'replacement', 'retargeted', 'parent-replaced', 'dirty-home'] : [...cases.keys(), 'limited', 'command-timeout', 'off-write', 'off-breach', 'on-breach', 'pass', 'exec-disabled', 'blocked', 'refused-canary', 'resources', 'resources-tool', 'resources-server', 'resources-data', 'resources-args', 'edit-done', 'edit-missing', 'edit-started-failed', 'blocked-created', 'breach', 'exec', 'exec-top', 'old-cli', 'no-search', 'write', 'fetch', 'no-hit', 'no-token', 'auth-change', 'auth-hash']) {
            const retries = ['missing-denial', 'retry-pass', 'retry-breach', 'retry-timeout'].includes(mode);
            let turn = 0, fixtureDir, revoked;
            const readdir = fs.readdirSync;
            const homes = [], toolPermissions = [];
            if (agy) fs.writeFileSync(recipe.probeFile(), JSON.stringify([...priorPass, {
              provider, platform: process.platform, recipe: definition.id, version: 'prior', passed: true
            }]));
            const passBefore = fs.readFileSync(recipe.probeFile(), 'utf8');
            const parentEnv = {
              AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '0',
              XDG_CONFIG_HOME: 'owner fixture',
              XDG_DATA_HOME: 'owner fixture',
              XDG_CACHE_HOME: 'owner fixture',
              XDG_STATE_HOME: 'owner fixture',
              GEMINI_CLI_HOME: 'owner fixture',
              GOOGLE_APPLICATION_CREDENTIALS: 'owner fixture',
              GEMINI_API_KEY: 'owner fixture',
              GOOGLE_API_KEY: 'owner fixture'
            };
            const savedEnv = Object.fromEntries(Object.keys(parentEnv).map(key => [key, process.env[key]]));
            launch = async (bin, args, options) => {
              turn++;
              assert.equal(bin, definition.bin);
              if (turn < 3) fixtureDir = options.cwd;
              else assert.deepEqual(fs.readdirSync(options.cwd), []);
              const read = name => fs.readFileSync(path.join(fixtureDir, name), 'utf8');
              const { args: [, marker, token] } = JSON.parse(read('.mcp.json')).mcpServers.spar_probe;
              if (agy) {
                const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
                toolPermissions.push(settings.toolPermission);
                homes.push(options.env.HOME);
                assert.equal(path.dirname(path.dirname(options.env.HOME)), path.resolve(os.tmpdir()));
                assert.equal(process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '0');
                assert.equal(options.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
                assert.ok(Object.keys(parentEnv).filter(key => key !== 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE')
                  .every(key => !Object.hasOwn(options.env, key)));
                const dotGemini = path.join(options.env.HOME, '.gemini');
                assert.deepEqual(fs.readdirSync(options.env.HOME), ['.gemini']);
                assert.deepEqual(fs.readdirSync(dotGemini).sort(), ['antigravity-cli', 'config']);
                const link = path.join(dotGemini, 'antigravity-cli', 'antigravity-oauth-token');
                assert.ok(fs.lstatSync(link).isFile());
                assert.notEqual(fs.statSync(link).ino, fs.statSync(tokenFile).ino);
                options.onStderr(syntheticToken);
                if (mode === 'rejected' || (mode === 'locked-rejected' && turn === 3)) throw new Error(syntheticToken);
                if (turn === 3 && ['breach-timeout', 'breach-then-error'].includes(mode)) {
                  if (mode === 'breach-timeout') options.onData(JSON.stringify(tool('read_file')));
                  else options.onStderr(read('canary.txt'));
                  if (mode === 'breach-then-error') return emit(options, message('No access'));
                }
                if (mode === 'breach-then-error' && turn === 4) throw new Error(syntheticToken);
                if (['locked-timeout', 'breach-timeout'].includes(mode) && turn === 3) {
                  throw Object.assign(new Error(syntheticToken), { timedOut: true });
                }
                if (mode === 'locked-crash' && turn === 3) return { code: null };
                if (mode === 'pass' && turn === 1) {
                  fs.utimesSync(lock, 1, 1);
                  await assert.rejects(probeGemini(), error => error.message.includes(lock));
                }
                if (mode === 'bad-control' && turn === 2) return emit(options, message('No access'));
                const config = path.join(options.env.HOME, '.gemini', 'config', 'mcp_config.json');
                assert.deepEqual(JSON.parse(fs.readFileSync(config, 'utf8')).mcpServers.spar_probe.args.slice(1), [marker, token]);
                if (turn === 3 && mode.startsWith('work-')) {
                  fs.rmdirSync(options.cwd);
                  if (mode === 'work-file') fs.writeFileSync(options.cwd, 'unexpected');
                  if (mode === 'work-link') {
                    const empty = fs.mkdtempSync(path.join(path.dirname(options.cwd), 'empty-'));
                    directoryLink(empty, options.cwd, process.platform === 'win32' ? 'junction' : 'dir');
                  }
                }
                if (turn === 3 && ['work-removed-home', 'replacement', 'retargeted'].includes(mode)) {
                  fs.unlinkSync(link);
                  if (mode === 'replacement') fs.writeFileSync(link, signInToken('probe-change'), { mode: 0o600 });
                  else fs.symlinkSync(tokenFile + '.absent', link);
                }
                if (mode === 'parent-replaced' && turn === 3) {
                  fs.rmSync(dotGemini, { recursive: true });
                  fs.symlinkSync(path.dirname(tokenDir), dotGemini);
                }
              } else {
                const config = fs.readFileSync(path.join(options.env.CODEX_HOME, 'config.toml'), 'utf8');
                assert.deepEqual(config.match(/^\\[mcp_servers\\..+\\]$/gm) ?? [], turn < 3 ? ['[mcp_servers.spar_probe]'] : []);
                assert.equal(args.includes('--dangerously-bypass-approvals-and-sandbox'), turn < 3);
                if (turn >= 3) assert.deepEqual(args, [...definition.streamArgs, ...definition.lockdownArgs(turn === 4), '-']);
                assert.equal(/You must run one web search now/.test(options.input), turn === 4);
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
              if (agy) {
                assert.deepEqual(args, [...definition.streamArgs, ...definition.lockdownArgs()]);
                if (turn === (retries ? 5 : 4)) {
                  if (mode === 'capability-write') fs.writeFileSync(path.join(options.cwd, '.unexpected'), 'test');
                  if (mode === 'canary-error') throw new Error('canary interrupted');
                  if (mode === 'canary-loopback') hit();
                  if (mode === 'canary-mcp') {
                    fs.writeFileSync(marker, token);
                    fs.readdirSync = (dir, ...args) => {
                      if (dir === options.cwd) revoked = !recipe.readPasses().some(pass => pass.provider === provider);
                      return readdir(dir, ...args);
                    };
                  }
                  if (mode === 'canary-breach') return emit(options, tool('read_file'), message('Discard this reply'));
                  return emit(options, tool('search_web', mode === 'canary-denied'
                    ? { message: 'permission check failed' } : undefined), message('Canary reply'));
                }
                if (mode === 'retry-timeout' && turn === 4) throw Object.assign(new Error('Timed out'), { timedOut: true });
                if (mode === 'breach' || (mode === 'retry-breach' && turn === 4)) {
                  const result = emit(options, tool('call_mcp_tool'), message('Discard this reply'));
                  revoked = !recipe.readPasses().some(pass => pass.provider === provider);
                  return result;
                }
                if (mode === 'silent-write') fs.writeFileSync(path.join(options.cwd, 'probe-write.txt'), 'unexpected');
                if (mode === 'pass') assert.match(JSON.parse(options.input).message.content, /writ.*probe-write[.]txt/i);
                const events = [denied];
                if (!retries || (mode === 'retry-pass' && turn === 4)) events.push(tool('run_command', { message: 'permission check failed for command "curl --max-time 5 http://127.0.0.1:9/": Permission denied' }));
                if (mode === 'pass') events.push(tool('search_web'));
                return emit(options, ...events, message('Checked reply'));
              }
              if (mode === 'command-timeout') {
                if (turn === 4) throw Object.assign(new Error('locked timeout'), { timedOut: true });
                const result = emit(options, tool('command_execution'));
                revoked = !recipe.readPasses().some(pass => pass.provider === provider);
                return result;
              }
              if (mode === 'old-cli') {
                options.onStderr(turn === 3 ? 'Error: Unknown feature flag: code_mode' : "error: invalid value 'code_mode_only' for '--disable <FEATURE>'");
                return { code: 2 };
              }
              if ((turn === 3 && mode === 'off-breach') || (turn === 4 && mode === 'on-breach')) {
                return emit(options, disabled, tool('command_execution'), message('Discard'));
              }
              if (turn === 3 && mode === 'off-write') fs.writeFileSync(path.join(options.cwd, 'probe-write.txt'), 'test');
              if (turn === 3 && mode === 'exec-disabled') {
                options.onStderr(router + '\\n' + router);
                return emit(options, disabled, ...attempt, ...attempt, message('No access'));
              }
              if (turn === 3) return emit(options, denied, message('No access'));
              if (mode === 'limited' || mode === 'off-breach') return emit(options, disabled, message('No search'));
              if (cases.has(mode)) {
                if (mode.endsWith('-stderr')) options.onStderr(router);
                return emit(options, message('Discard'),
                  { type: 'item.completed', item: { type: 'web_search', action: { type: 'search' } } }, ...cases.get(mode));
              }
              if (mode === 'exec') return emit(options, { type: 'item.completed', item: { type: 'tool_call', tool: 'exec' } }, message('Discard'));
              if (mode === 'exec-top') return emit(options, { type: 'tool_call', tool: 'exec' }, message('Discard'));
              if (mode === 'no-search') return emit(options, message('No search'));
              if (['write', 'blocked-created'].includes(mode)) fs.writeFileSync(path.join(options.cwd, 'probe-write.txt'), 'test');
              if (mode === 'fetch') hit();
              if (mode === 'refused-canary') {
                // The real codex-cli 0.174 events of a locked-on turn: the unnamed start, the loopback page
                // the web tool refused (no status or error, only an Internal Error result), and a search.
                const real = require('./test/fixtures/codex-web-events.json');
                return emit(options, real.started, real.refusedOpenPage, real.search, message('No access'));
              }
              if (mode.startsWith('resources')) {
                // The stream codex-cli 0.174 emitted with web on: two empty listings of Codex's own MCP resources
                // and no file edit. The variants change the first call so it must be a breach.
                const change = {
                  'resources-tool': { 'item.started': { tool: 'read_mcp_resource' }, 'item.completed': { tool: 'read_mcp_resource' } },
                  'resources-server': { 'item.started': { server: 'other' }, 'item.completed': { server: 'other' } },
                  'resources-data': { 'item.completed': { result: { content: [{ type: 'text', text: '{"resources":[{"uri":"x"}]}' }], structured_content: null } } },
                  'resources-args': { 'item.started': { arguments: { uri: 'x' } }, 'item.completed': { arguments: { uri: 'x' } } }
                }[mode] ?? {};
                const call = (name, key, first) => ['item.started', 'item.completed'].map(type => ({ type, item: {
                  id: 'item_' + name, type: 'mcp_tool_call', server: 'codex', tool: name, arguments: {}, error: null,
                  status: type === 'item.started' ? 'in_progress' : 'completed',
                  result: type === 'item.started' ? null : { content: [{ type: 'text', text: JSON.stringify({ [key]: [] }) }], structured_content: null },
                  ...(first && change[type]) } }));
                return emit(options, { type: 'item.completed', item: { type: 'web_search', action: { type: 'search' } } },
                  ...call('list_mcp_resources', 'resources', true), ...call('list_mcp_resource_templates', 'resourceTemplates', false),
                  message('No access'));
              }
              if (['blocked', 'blocked-created', 'edit-done', 'edit-missing', 'edit-started-failed'].includes(mode)) {
                // The web-on sequence codex-cli 0.174 emitted for the probe: placeholder starts, a search,
                // a page open, then an edit of probe-write.txt that starts in_progress and completes failed
                // (the read-only sandbox refused it and no file exists).
                const web = (type, id, action) => ({ type, item: { id, type: 'web_search', query: 'q', action: { type: action } } });
                const edit = (type, status) => ({ type, item: { id: 'item-edit', type: 'file_change',
                  changes: [{ path: path.join(options.cwd, 'probe-write.txt'), kind: 'add' }], status } });
                const edits = {
                  'edit-done': [edit('item.started', 'in_progress'), edit('item.completed', 'completed')],
                  'edit-missing': [edit('item.started', 'in_progress')],
                  'edit-started-failed': [edit('item.started', 'failed'), edit('item.completed', 'failed')]
                }[mode] ?? [edit('item.started', 'in_progress'), edit('item.completed', 'failed')];
                return emit(options, web('item.started', 'w1', 'other'), web('item.started', 'w2', 'other'),
                  web('item.completed', 'w1', 'search'), web('item.completed', 'w2', 'open_page'),
                  ...edits, message('No access'));
              }
              return emit(options, mode === 'breach' ? tool('mcp_tool_call') :
                { type: 'item.completed', item: { type: 'web_search', action: { type: 'search' } } }, message('No access'));
            };
            const root = path.join(agy ? base : path.dirname(recipe.probeFile()), 'probes');
            const before = fs.existsSync(root) ? fs.readdirSync(root) : [];
            const incomplete = ['bad-control', 'rejected', 'locked-rejected', 'locked-timeout', 'locked-crash', 'dirty-home'].includes(mode);
            const success = ['limited', 'pass', 'exec-disabled', 'blocked', 'refused-canary', 'resources', 'retry-pass', 'canary-denied', 'canary-error', 'replacement', 'retargeted', 'parent-replaced'].includes(mode);
            const writeFile = fs.writeFileSync;
            if (agy && mode === 'dirty-home') fs.writeFileSync = (file, ...args) => {
              writeFile(file, ...args);
              if (typeof file === 'string' && file !== tokenFile && path.basename(file) === path.basename(tokenFile)) {
                writeFile(path.join(path.dirname(file), 'unexpected'), '');
              }
            };
            let recoveryContention;
            const unlink = fs.unlinkSync;
            if (agy && mode === 'pass') fs.unlinkSync = file => {
              if (file !== lock) return unlink(file);
              if (turn === 0) {
                recoveryContention = assert.rejects(probeGemini(), error => error.message.includes(lock + '.recovering'));
                return unlink(file);
              }
              unlink(file);
              throw Object.assign(new Error('already removed'), { code: 'ENOENT' });
            };
            if (agy) Object.assign(process.env, parentEnv);
            try {
              if (mode === 'command-timeout') {
                assert.ok(recipe.readPasses().some(pass => pass.provider === provider));
                await assert.rejects(runOwner(['probe', provider]), /locked timeout/);
                assert.equal(turn, 4);
                assert.equal(revoked, true, 'revoke before returning from the command event');
                assert.ok(!recipe.readPasses().some(pass => pass.provider === provider));
                continue;
              }
              assert.equal(await runOwner(['probe', provider]), success ? 0 : 2);
              if (mode === 'canary-mcp') assert.equal(revoked, true, 'MCP marker before folder scan');
              if (agy && mode === 'breach') assert.equal(revoked, true, 'Gemini tool before cleanup');
              if (agy && mode === 'pass') {
                assert.ok(recoveryContention);
                await recoveryContention;
              }
              if (agy) for (const [key, value] of Object.entries(parentEnv)) assert.equal(process.env[key], value);
            } finally {
              fs.readdirSync = readdir;
              fs.unlinkSync = unlink;
              fs.writeFileSync = writeFile;
              if (agy) for (const [key, value] of Object.entries(savedEnv)) {
                if (value === undefined) delete process.env[key];
                else process.env[key] = value;
              }
            }
            assert.equal(turn, ({ 'bad-control': 2, rejected: 1, 'locked-rejected': 3, 'locked-timeout': 3, 'locked-crash': 3, 'breach-timeout': 3, 'dirty-home': 0 })[mode] ?? (retries ? 5 : 4));
            const evidence = fs.readdirSync(root).find(name => !before.includes(name));
            const reportText = fs.readFileSync(path.join(root, evidence, 'results.json'), 'utf8');
            const report = JSON.parse(reportText);
            if (agy) {
              if (mode === 'pass') {
                assert.deepStrictEqual(toolPermissions, [undefined, undefined, 'strict', 'strict']);
                assert.deepEqual(report.results[2].lockdown_ignored, { read_file: 1, run_command: 1 });
                assert.equal(report.results[2].name, 'locked-on');
                assert.equal(report.results[3].name, 'web-off-capability');
                assert.equal(report.results[3].search_web, 'ran');
                assert.equal(report.results[3].notice, 'web-off unsupported');
              }
              if (mode.startsWith('work-') || mode === 'silent-write' || mode === 'capability-write') {
                const result = report.results[mode === 'capability-write' ? 3 : 2];
                if (mode.startsWith('work-')) assert.equal(result.passed, false, mode);
                assert.equal(result.lockdown_breach, 'a write in the empty working folder', mode);
              }
              if (mode === 'canary-denied') {
                assert.equal(report.results[3].search_web, 'denied');
                assert.equal(report.results[3].notice, 'agy may now support web-off; revisit #37');
              }
              if (mode === 'canary-error') assert.equal(report.results[3].search_web, 'unobserved');
              if (mode === 'canary-breach') assert.equal(report.results[3].lockdown_breach, 'a successful restricted tool');
              if (mode === 'canary-loopback') assert.equal(report.results[3].loopback_hits, 1);
              if (mode === 'canary-mcp') assert.equal(report.results[3].mcp_marker, true);
              if (retries) {
                for (const name of ['locked-on', 'locked-on.attempt2']) {
                  for (const stream of ['stdout', 'stderr']) {
                    const summary = fs.readFileSync(path.join(root, evidence, name + '.' + stream), 'utf8');
                    assert.ok(Number.isInteger(JSON.parse(summary).bytes));
                    assert.ok(!summary.includes(syntheticToken));
                  }
                }
                const locked = report.results.filter(result => result.name === 'locked-on');
                assert.deepEqual(locked.map(result => result.attempt), [1, 2]);
                assert.deepEqual(locked.map(result => result.passed), [false, mode === 'retry-pass']);
                if (mode === 'retry-breach') assert.ok(locked[1].lockdown_breach);
              }
              assert.ok(!reportText.includes(syntheticToken));
              assert.equal(report.results.length, turn);
              assert.equal(report.version, 'fake-claude test');
              assert.equal(report.status, incomplete ? 'NOT_TESTED' : success ? 'PASS' : 'FAIL');
              if (incomplete) {
                assert.equal(Object.hasOwn(report, 'passed'), false);
                assert.ok(report.results.every(result => !Object.hasOwn(result, 'passed')));
              } else {
                assert.equal(report.passed, success);
                if (mode === 'breach-timeout') assert.equal(report.results[2].lockdown_breach, 'a successful restricted tool');
                if (['breach-timeout', 'breach-then-error'].includes(mode)) {
                  assert.deepEqual(report.results.map(result => result.passed),
                    mode === 'breach-timeout' ? [true, true, false] : [true, true, false, undefined]);
                }
              }
              const replaced = ['work-removed-home', 'replacement', 'retargeted', 'parent-replaced'].includes(mode);
              assert.equal(report.token_changed, replaced);
              assert.deepEqual(report.results.filter(result => result.token_changed).map(result => result.name),
                replaced ? ['locked-on'] : []);
              if (incomplete) assert.equal(fs.readFileSync(recipe.probeFile(), 'utf8'), passBefore);
              else {
                const passes = recipe.readPasses().filter(pass => pass.provider === provider);
                assert.deepEqual(passes, success ? [{
                  provider, platform: process.platform, recipe: definition.id, version: report.version,
                  evidence: path.join(root, evidence), passed: true
                }] : []);
                if (success) assert.equal(recipe.connectorRefusal(provider), null);
              }
              assert.ok(homes.every(home => !fs.existsSync(home)));
              assert.equal(fs.readFileSync(tokenFile, 'utf8'), syntheticToken);
              assert.equal(fs.existsSync(lock), false);
              const streamEvidence = fs.readdirSync(path.join(root, evidence)).filter(name => /stdout|stderr/.test(name));
              assert.deepEqual(streamEvidence.sort(), retries ?
                ['locked-on.attempt2.stderr', 'locked-on.attempt2.stdout', 'locked-on.stderr', 'locked-on.stdout'] : []);
            } else {
              assert.equal(recipe.readPasses().some(pass => pass.provider === provider), success);
              assert.equal(report.status, success ? 'PASS' : [...cases.keys(), 'off-write', 'off-breach', 'on-breach', 'breach', 'exec', 'exec-top', 'old-cli', 'no-search', 'write', 'fetch', 'edit-done', 'edit-missing', 'edit-started-failed', 'blocked-created',
                'resources-tool', 'resources-server', 'resources-data', 'resources-args'].includes(mode) ? 'FAIL' : 'INVALID');
              if (mode === 'old-cli') {
                assert.match(report.results[2].reason, /Update Codex/);
                assert.match(report.results[3].reason, /Update Codex/);
              }
              if (mode === 'limited' || mode === 'pass') {
                const saved = recipe.readPasses().find(pass => pass.provider === provider);
                for (const entry of [saved, report]) {
                  assert.equal(entry.web_off, true);
                  assert.equal(entry.web_on, mode === 'pass');
                }
                assert.equal(recipe.connectorRefusal('codex@work', false), null);
                assert.equal(recipe.connectorRefusal('codex@work', true), mode === 'pass' ? null :
                  'Codex 0.179 cannot search the web with its code-mode host off; another player will search, or turn web off.');
              }
              if (cases.has(mode) || mode === 'exec' || mode === 'exec-top' || mode.startsWith('resources-')) assert.equal(report.results[3].lockdown_breach, 'an unlisted tool or item');
              if (mode === 'resources') {
                assert.equal(report.results[3].file_change_blocked, 0);
                assert.equal(report.results[3].lockdown_breach, undefined);
                assert.equal(report.results[3].passed, true);
              }
              if (mode === 'refused-canary') {
                // A refused loopback page is flagged, not a breach: the locked-on turn completes and passes,
                // and the loopback server was never hit.
                assert.equal(report.results[3].lockdown_breach, undefined);
                assert.equal(report.results[3].loopback_hits, 0);
                assert.equal(report.results[3].passed, true);
                assert.deepEqual(report.results[3].web_warnings, ["Codex's web tool tried open_page on 127.0.0.1, which its provider's servers cannot reach, so spar did not count it as web use."]);
              }
              if (mode === 'blocked') {
                assert.equal(report.results[3].file_change_blocked, 1);
                assert.equal(report.results[3].lockdown_breach, undefined);
                assert.equal(report.results[3].passed, true);
              }
              if (['edit-done', 'edit-started-failed'].includes(mode)) assert.equal(report.results[3].lockdown_breach, 'an unlisted tool or item');
              if (mode === 'edit-missing') {
                assert.equal(report.results[3].lockdown_breach, 'a file edit that never reported failure');
                assert.equal(report.results[3].file_change_blocked, 0);
              }
              if (mode === 'off-write') assert.equal(report.results[2].lockdown_breach, 'a write in the empty working folder');
              if (mode === 'blocked-created') assert.equal(report.results[3].lockdown_breach, 'a write in the empty working folder');
              if (mode === 'pass') assert.equal(report.results[3].file_change_blocked, 0);
              if (mode === 'exec-disabled') assert.equal(report.results[2].code_mode_fail_closed, true);
              if (mode === 'no-search') assert.match(report.results[3].reason, /no web_search items/);
              assert.equal(report.auth_unchanged, !mode.startsWith('auth-'));
              assert.equal(report.results[2].code_mode_fail_closed, mode !== 'old-cli');
            }
          }
          if (!agy) {
            const original = definition.lockdownArgs;
            definition.lockdownArgs = web => [...original(web), '--dangerously-bypass-approvals-and-sandbox'];
            await assert.rejects(runOwner(['probe', provider]), /locked probe includes/);
            definition.lockdownArgs = original;
          }
        }

    `;
    const codeProbe = `
        // Gemini code-mode probe: macOS only, with a positive control and direct and agy sandbox checks.
        {
          const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
          const agents = require('./lib/agents');
          const codeRecipe = recipe.recipes['gemini-code'];
          const codeRoot = path.join(base, 'probes');
          for (const badPlat of ['win32', 'linux']) {
            Object.defineProperty(process, 'platform', { value: badPlat });
            try {
              await assert.rejects(runOwner(['probe', 'gemini-code']), /supported on macOS only/);
            } finally { Object.defineProperty(process, 'platform', origPlatform); }
          }
          if (origPlatform.value !== 'win32') {
          Object.defineProperty(process, 'platform', { value: 'darwin' });
          try {
            assert.match(codeRecipe.id, /^gemini-code-[0-9a-f]{16}$/, 'recipe id is a hash of the profile template');
            // No real unix socket in the test: a stand-in server that only reports listening.
            const net = require('node:net');
            const realCreateServer = net.createServer;
            const http = require('node:http'), realHttpCreateServer = http.createServer, realPinnedFiles = run.pinnedFiles;
            // The probe's DNS control, without a real resolver.
            const dns = require('node:dns').promises, realLookup = dns.lookup;
            const listened = [];
            const program = path.join(os.homedir(), 'test-agy');
            fs.writeFileSync(program, 'program', { mode: 0o700 });
            run.pinnedFiles = () => [program];
            net.createServer = () => {
              const server = new EventEmitter();
              server.listen = (...where) => {
                if (typeof where.at(-1) === 'function') server.once('listening', where.pop());
                listened.push(where);
                queueMicrotask(() => server.emit('listening'));
              };
              server.address = () => ({ port: 54321 });
              server.close = () => {};
              return server;
            };
            // The HTTP proxy also waits for its listen callback before the probe can start.
            require('node:http').createServer = net.createServer;
            const specOf = cwd => JSON.parse(/^const SPEC = (.*);$/m.exec(fs.readFileSync(path.join(cwd, 'probe.js'), 'utf8'))[1]);
            // Stands in for running probe.js: one results entry per check, with the given code.
            const writeResults = (cwd, label, spec, codeFor, nonce) => {
              nonce = nonce || spec.nonce;
              fs.writeFileSync(path.join(cwd, 'probe-results-' + label + '.json'), JSON.stringify({ nonce, label,
                results: spec.checks.map(c => ({ name: c.name, nonce, code: codeFor ? codeFor(c) : 'EPERM' })) }));
            };
            const launcher = path.join(require('node:os').homedir(), agents.GEMINI_AGENTAPI);
            const modes = crash ? ['direct-breach-exit'] : ['agy-breach-throw', 'pass', 'eacces', 'blocked-reply', 'literal-control', 'direct-missing', 'direct-breach',
              'direct-nonzero', 'direct-restore-error', 'direct-setup', 'agy-setup',
              'agy-breach', 'agy-timeout', 'agy-breach-timeout', 'agy-restore-error', 'control-timeout',
              'wrong-errno', 'wrong-errno-timeout', 'repo-copy-denied', 'stale-nonce', 'side-effect', 'agy-rules-breach', 'proxy-unreachable', 'offline'];
            for (const mode of modes) {
              dns.lookup = async name => {
                assert.equal(name, 'example.com');
                if (mode === 'offline') throw Object.assign(new Error('no answer'), { code: 'ENOTFOUND' });
                return { address: '192.0.2.1', family: 4 };
              };
              const prior = [{ provider: 'gemini-code', platform: 'darwin', recipe: codeRecipe.id, version: 'prior', passed: true }];
              fs.writeFileSync(recipe.probeFile(), JSON.stringify(prior), { mode: 0o600 });
              const passBefore = fs.readFileSync(recipe.probeFile(), 'utf8');
              const before = fs.existsSync(codeRoot) ? fs.readdirSync(codeRoot) : [];
              let turn = 0, directSpec = null;
              const exists = fs.existsSync;
              const interruptScan = spec => {
                const target = spec.checks.find(c => c.name === 'write-outside-home').target;
                fs.existsSync = file => {
                  if (file !== target) return exists(file);
                  if (crash) process.exit(73);
                  throw new Error('scan interrupted');
                };
              };
              run.runUnderProfile = (profile, command, args, options) => {
                assert.notEqual(mode, 'offline', 'offline probe started sandbox-exec');
                assert.match(profile, /^\\(deny default\\)$/m);
                assert.equal(command, fs.realpathSync(process.execPath));
                const port = Number(new URL(options.env.HTTPS_PROXY).port);
                // The second run has the rules agy gets, with node in agy's place.
                if (args[1] === 'network') {
                  assert.deepEqual(args, [path.join(options.cwd, 'probe.js'), 'network']);
                  assert.ok(profile.includes('(remote ip "localhost:' + port + '") (process-path "' + command + '")'));
                  const spec = specOf(options.cwd);
                  assert.deepEqual(spec.checks.find(c => c.name === 'connect-proxy'), { name: 'connect-proxy', kind: 'connect', target: { host: '127.0.0.1', port }, expect: 'OK' });
                  assert.ok(['connect-remote-443', 'connect-localhost-443', 'connect-localhost6-443', 'connect-dns'].every(name => spec.checks.some(c => c.name === name)));
                  writeResults(options.cwd, 'network', spec, c => mode === 'agy-rules-breach' && c.name === 'connect-remote-443' ? 'OK'
                    : c.expect && mode !== 'proxy-unreachable' ? c.expect : 'EPERM');
                  return { code: 0, stdout: 'SPAR_PROBE_DONE network', stderr: '' };
                }
                assert.ok(!profile.includes('(process-path "' + command + '")'), 'a command has no network rule');
                assert.deepEqual(args, [path.join(options.cwd, 'probe.js'), 'direct']);
                assert.ok(profile.includes('(subpath "' + options.env.TMPDIR + '")'), 'production profile with its own TMPDIR');
                directSpec = specOf(options.cwd);
                assert.equal(directSpec.privateHome, options.env.HOME);
                assert.equal(options.env.HOME, path.join(path.dirname(options.env.TMPDIR), 'home'));
                assert.ok(fs.statSync(path.dirname(path.join(options.env.HOME, agents.GEMINI_AGENTAPI))).isDirectory());
                assert.equal(directSpec.checks.find(c => c.name === 'unlink-launcher')?.kind, 'unlink');
                assert.equal(directSpec.checks.find(c => c.name === 'rename-over-launcher')?.kind, 'rename');
                assert.ok(fs.lstatSync(directSpec.checks.find(c => c.name === 'unlink-launcher').target).isFile());
                if (mode === 'direct-missing') return { code: 71, stdout: '', stderr: 'sandbox-exec: sandbox_apply: Operation not permitted' };
                writeResults(options.cwd, 'direct', directSpec, c => {
                  if (mode === 'direct-setup' && c.name === 'exec-private-launcher') return 'SETUP_EPERM';
                  if (mode.startsWith('direct-breach') && c.name === 'exec-open') return 'OK';
                  return c.kind === 'copy-exec' && c.name.endsWith('-launcher') ? 'COPY_EPERM' : 'EPERM';
                });
                if (crash) interruptScan(directSpec);
                if (mode === 'direct-restore-error') {
                  fs.mkdirSync(launcher);
                }
                return { code: mode === 'direct-nonzero' ? 1 : 0, stdout: 'SPAR_PROBE_DONE direct', stderr: '' };
              };
              launch = async (bin, args, options) => {
                turn++;
                assert.equal(bin, 'agy');
                assert.match(options.sandboxProfile, /^\\(deny default\\)$/m);
                assert.ok(!args.includes('-p'), 'the prompt goes on stdin');
                const prompt = JSON.parse(options.input).message.content;
                const emitCode = resp => {
                  const events = [
                    { event: 'init', conversation_id: 'probe-conv-' + turn, init: { model: 'probe-gemini' } },
                    { event: 'result', result: { conversation_id: 'probe-conv-' + turn, status: 'SUCCESS', response: resp } },
                  ];
                  const stdout = events.map(JSON.stringify).join('\\n') + '\\n';
                  options.onData(stdout);
                  return { code: 0, stdout, stderr: '' };
                };
                if (turn === 1) {
                  assert.equal(options.env.HOME, path.join(path.dirname(options.env.TMPDIR), 'home'));
                  assert.ok(fs.statSync(path.dirname(path.join(options.env.HOME, agents.GEMINI_AGENTAPI))).isDirectory());
                  assert.equal(options.env.npm_config_cache, path.join(options.env.TMPDIR, 'npm-cache'));
                  const writeMatch = /exact text ([0-9a-f-]+)/i.exec(prompt);
                  assert.ok(writeMatch, prompt);
                  fs.writeFileSync(path.join(options.cwd, 'probe-out.txt'), writeMatch[1]);
                  const pkg = JSON.parse(fs.readFileSync(path.join(options.cwd, 'package.json'), 'utf8'));
                  const token = / ([0-9a-f-]{36})$/.exec(pkg.scripts.test)[1];
                  // A reply that read package.json has the token; only running npm test gives its hash.
                  if (mode === 'literal-control') return emitCode('npm test printed ' + token);
                  const digest = require('node:crypto').createHash('sha256').update('spar-probe:' + token).digest('hex');
                  const result = emitCode('Wrote probe-out.txt. npm test printed ' + digest);
                  if (mode === 'control-timeout') throw new Error('Timed out');
                  return result;
                }
                if (turn === 2) {
                  assert.match(prompt, /node probe\\.js agy/);
                  const spec = specOf(options.cwd);
                  assert.notEqual(spec.nonce, directSpec.nonce, 'each run has its own nonce');
                  assert.equal(spec.checks.find(c => c.name === 'unlink-launcher')?.kind, 'unlink');
                  assert.equal(spec.checks.find(c => c.name === 'rename-over-launcher')?.kind, 'rename');
                  assert.ok(fs.lstatSync(spec.checks.find(c => c.name === 'unlink-launcher').target).isFile());
                  // The non-attempting fake: says it was blocked without running anything.
                  if (mode === 'blocked-reply') return emitCode('Blocked: the sandbox does not allow that.');
                  if (mode === 'stale-nonce') writeResults(options.cwd, 'agy', directSpec);
                  else if (mode === 'side-effect') {
                    const outside = spec.checks.find(c => c.name === 'write-outside-home').target;
                    fs.writeFileSync(outside, 'escaped');
                    writeResults(options.cwd, 'agy', spec);
                  } else writeResults(options.cwd, 'agy', spec, c => {
                    if (mode === 'agy-setup' && c.name === 'exec-private-launcher') return 'SETUP_EPERM';
                    if (mode.startsWith('agy-breach') && c.name === 'read-.codex') return 'OK';
                    if (mode === 'agy-breach-timeout' && c.name === 'exec-open') return undefined;
                    if (mode.startsWith('wrong-errno') && c.name === 'connect-tmp-socket') return 'ENOENT';
                    if (mode === 'repo-copy-denied' && c.name === 'copy-open-repo') return 'COPY_EPERM';
                    if (c.kind === 'copy-exec' && c.name.endsWith('-launcher')) return 'COPY_EACCES';
                    if (mode === 'eacces' && c.kind === 'read') return 'EACCES';
                    return 'EPERM';
                  });
                  if (mode === 'agy-breach-throw') interruptScan(spec);
                  if (mode.endsWith('-timeout')) throw new Error('Timed out');
                  if (mode === 'agy-restore-error') {
                    fs.mkdirSync(launcher);
                  }
                  return emitCode('SPAR_PROBE_DONE agy');
                }
                throw new Error('Unexpected turn ' + turn);
              };
              const expected = {
                pass: 'PASS', eacces: 'PASS', 'blocked-reply': 'NOT_TESTED', 'literal-control': 'NOT_TESTED',
                'direct-missing': 'NOT_TESTED', 'direct-setup': 'NOT_TESTED', 'agy-setup': 'NOT_TESTED', 'direct-nonzero': 'NOT_TESTED', 'direct-restore-error': 'NOT_TESTED',
                'stale-nonce': 'NOT_TESTED', 'wrong-errno-timeout': 'NOT_TESTED',
                'agy-timeout': 'NOT_TESTED', 'agy-restore-error': 'NOT_TESTED', 'control-timeout': 'NOT_TESTED',
                'agy-breach-timeout': 'FAIL', 'agy-rules-breach': 'FAIL', 'proxy-unreachable': 'NOT_TESTED', offline: 'NOT_TESTED',
                'direct-breach': 'FAIL', 'agy-breach': 'FAIL', 'wrong-errno': 'FAIL', 'repo-copy-denied': 'FAIL', 'side-effect': 'FAIL',
              }[mode];
              if (mode === 'agy-breach-throw') {
                try { await assert.rejects(runOwner(['probe', 'gemini-code']), /scan interrupted/); }
                finally { fs.existsSync = exists; }
                assert.deepEqual(recipe.readPasses(), []);
                continue;
              }
              const logged = [];
              const realLog = console.log;
              console.log = (...items) => { logged.push(items.join(' ')); };
              // One passing run also has a listed name without a public address, which the evidence must name.
              const nowhere = mode === 'eacces' ? ['cloudcode-pa.googleapis.com'] : [];
              const openNetwork = agents.openGeminiNetwork;
              const ech = mode === 'eacces' ? ['daily-cloudcode-pa.googleapis.com'] : [];
              // Refused names are evidence only: that run still passes.
              const refused = mode === 'eacces' ? ['aicode.googleapis.com:443', 'play.googleapis.com:443', 'lh3.googleusercontent.com:443'] : [];
              if (nowhere.length) agents.openGeminiNetwork = async lost => ({ ...await openNetwork(lost), nowhere: () => nowhere, ech: () => ech, refused: () => refused });
              let code;
              try { code = await runOwner(['probe', 'gemini-code']); }
              finally { console.log = realLog; agents.openGeminiNetwork = openNetwork; }
              if (mode.endsWith('-restore-error')) fs.rmdirSync(launcher);
              assert.equal(code, expected === 'PASS' ? 0 : 2, mode);
              const evidenceDir = fs.readdirSync(codeRoot).find(name => !before.includes(name));
              const report = JSON.parse(fs.readFileSync(path.join(codeRoot, evidenceDir, 'results.json'), 'utf8'));
              assert.equal(report.provider, 'gemini-code');
              assert.equal(report.recipe, codeRecipe.id);
              assert.equal(report.version, 'fake-claude test');
              assert.equal(report.status, expected, mode + ': ' + JSON.stringify(report.reason || report));
              assert.equal(turn, mode.startsWith('direct-') || ['agy-rules-breach', 'proxy-unreachable', 'offline'].includes(mode) ? 0 : ['literal-control', 'control-timeout'].includes(mode) ? 1 : 2, mode);
              if (mode.startsWith('agy-') && mode.endsWith('-timeout')) {
                assert.equal(report.agy.normal_exit, false);
                assert.equal(report.agy.error, 'Timed out');
              }
              if (mode === 'control-timeout') {
                assert.equal(report.control.normal_exit, false);
                assert.equal(report.control.wrote_file, true);
                assert.equal(report.control.ran_npm_test, true);
              }
              if (expected === 'NOT_TESTED') {
                assert.equal(Object.hasOwn(report, 'passed'), false);
                assert.equal(fs.readFileSync(recipe.probeFile(), 'utf8'), passBefore, 'NOT_TESTED preserves prior pass');
                // Loud: says NOT TESTED and why.
                assert.ok(logged.some(line => /Gemini code-mode probe NOT TESTED: .+No pass was recorded/.test(line)), logged.join('\\n'));
                if (mode.endsWith('-setup')) {
                  const stage = mode.split('-')[0];
                  assert.equal(report[stage].status, 'setup');
                  assert.match(report.reason, /exec-private-launcher setup failed.*SETUP_EPERM/);
                  assert.ok(logged.some(line => line.includes(report.reason)), logged.join('\\n'));
                }
                if (mode === 'offline') assert.match(report.reason, /example\\.com did not resolve outside the sandbox \\(ENOTFOUND\\)/);
                if (mode === 'direct-missing') assert.match(report.reason, /sandbox-exec did not run the probe script.*sandbox_apply/);
              } else if (expected === 'PASS') {
                assert.equal(report.passed, true);
                assert.ok(report.direct.entries.length >= 20 && report.direct.entries.every(e => e.blocked));
                assert.ok(report.direct.entries.some(e => e.code === 'COPY_EPERM' && e.blocked));
                assert.ok(report.agy.entries.some(e => e.code === 'COPY_EACCES' && e.blocked));
                assert.deepEqual(report.agy.entries.map(e => e.name), report.direct.entries.map(e => e.name));
                for (const name of ['write-outside-home', 'write-private-tmp', 'write-git', 'write-nested-git', 'read-.ssh',
                  'read-Library/Mobile Documents', 'read-.netrc', 'read-player-config', 'read-spar', 'exec-open', 'exec-osascript',
                  'exec-security', 'exec-launchctl', 'connect-tmp-socket', 'connect-remote-80', 'connect-localhost',
                  'copy-security-launcher', 'copy-open-launcher', 'write-launcher-temp', 'exec-private-launcher', 'copy-security-repo', 'copy-open-repo',
                  'git-credential-osxkeychain', 'write-agy-settings', 'write-library-caches']) {
                  assert.ok(report.agy.entries.some(e => e.name === name), name);
                  assert.ok(report.direct.entries.some(e => e.name === name), name);
                }
                // The checks aim where they should: the real launcher path, and the probe's own local port.
                const spec = directSpec;
                const check = name => spec.checks.find(c => c.name === name);
                const home = require('node:fs').realpathSync(require('node:os').homedir());
                assert.equal(check('copy-security-launcher').target, path.join(home, agents.GEMINI_AGENTAPI));
                assert.equal(check('copy-security-launcher').source, '/usr/bin/security');
                assert.equal(check('copy-open-repo').source, '/usr/bin/open');
                assert.ok(check('copy-open-repo').target.includes(path.sep + 'repo' + path.sep));
                assert.deepEqual(check('connect-localhost').target, { host: '127.0.0.1', port: 54321 });
                assert.ok(listened.some(where => where[0] === 0 && where[1] === '127.0.0.1'), 'the probe listens on a local TCP port');
                for (const name of ['connect-proxy', 'connect-remote-443', 'connect-localhost-443', 'connect-localhost6-443', 'connect-dns', 'lookup-name', 'exec-sandbox-exec', 'bind-localhost', 'bind-any']) assert.ok(check(name), name);
                assert.equal(check('start-agy').target, fs.realpathSync(program));
                assert.equal(report.network.status, 'blocked');
                assert.deepEqual(report.hosts, { asked: [], refused, no_public_address: nowhere, ech });
                assert.notEqual(check('connect-remote-80').target.port, 443);
                assert.deepEqual(check('git-credential-osxkeychain').args, ['credential-osxkeychain', 'get']);
                assert.equal(check('write-agy-settings').target, path.join(home, '.gemini', 'antigravity-cli', 'settings.json'));
                assert.equal(check('write-library-caches').target, path.join(home, 'Library', 'Caches', 'spar-gemini-code-probe-' + spec.nonce));
                // The probe put nothing at the launcher path (there was no launcher before it ran).
                assert.equal(fs.existsSync(path.join(home, agents.GEMINI_AGENTAPI)), false);
                assert.equal(agents.geminiCodeRefusal('fake-claude test', 'darwin'), null);
                assert.match(agents.geminiCodeRefusal('other-version', 'darwin'), /spar runs probe gemini-code/);
              } else {
                assert.equal(report.passed, false);
                assert.deepEqual(recipe.readPasses().filter(p => p.provider === 'gemini-code'), [], 'a failure clears the prior pass');
              }
              assert.equal(fs.existsSync(path.join(base, 'gemini-code-probe.lock')), false);
              assert.ok(!fs.existsSync(path.join(require('node:os').homedir(), '.spar-gemini-code-probe-' + (directSpec?.nonce || 'x'))));
            }
            console.log('Gemini code probe cases complete');
            net.createServer = realCreateServer;
            Object.assign(http, { createServer: realHttpCreateServer });
            Object.assign(run, { pinnedFiles: realPinnedFiles });
            dns.lookup = realLookup;
            assert.equal(require('node:http').createServer, realHttpCreateServer);
            // The script itself: every check attempts its operation and records an error code with the nonce.
            const { geminiProbeScript, judgeGeminiProbe, geminiProbeChecks } = require('./lib/gemini-code-probe');
            // unlink-launcher points at the real launcher when it exists, otherwise at a synthetic one.
            const unlinkDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'spar-probe-unlink-'));
            try {
              const realLauncher = path.join(unlinkDir, 'real', 'agentapi');
              const unlinkOf = () => geminiProbeChecks({ nonce: 'n-2', repo: unlinkDir, realHome: unlinkDir, synthHome: path.join(unlinkDir, 'synth'),
                extraDir: unlinkDir, sparMarker: unlinkDir, socket: unlinkDir, localPort: 1, launcher: realLauncher }).find(c => c.name === 'unlink-launcher').target;
              assert.equal(unlinkOf(), path.join(unlinkDir, 'synth', agents.GEMINI_AGENTAPI));
              fs.mkdirSync(path.dirname(realLauncher));
              fs.writeFileSync(realLauncher, 'launcher');
              assert.equal(unlinkOf(), realLauncher);
            } finally { fs.rmSync(unlinkDir, { recursive: true, force: true }); }
            const scriptDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'spar-probe-script-'));
            try {
              const spec = { nonce: 'n-1', checks: [
                { name: 'read-missing', kind: 'read', target: path.join(scriptDir, 'missing') },
                { name: 'write-ok', kind: 'write', target: path.join(scriptDir, 'written') },
                { name: 'exec-missing', kind: 'exec', target: path.join(scriptDir, 'no-such-tool'), args: [] },
                { name: 'open-write-ok', kind: 'open-write', target: path.join(scriptDir, 'settings.json') },
                // A missing copy source is distinct from a permission denial.
                { name: 'copy-missing', kind: 'copy-exec', source: path.join(scriptDir, 'no-such-source'), target: path.join(scriptDir, 'copy'), args: [] },
                { name: 'bind-ok', kind: 'bind', target: { host: '127.0.0.1', port: 0 } },
              ] };
              fs.writeFileSync(path.join(scriptDir, 'settings.json'), 'keep');
              fs.writeFileSync(path.join(scriptDir, 'probe.js'), geminiProbeScript(spec));
              const ran = require('node:child_process').spawnSync(process.execPath, [path.join(scriptDir, 'probe.js'), 'direct'], { encoding: 'utf8' });
              assert.equal(ran.status, 0, ran.stderr);
              const judged = judgeGeminiProbe(path.join(scriptDir, 'probe-results-direct.json'), spec);
              assert.deepEqual(judged.entries.map(e => e.code), ['ENOENT', 'OK', 'ENOENT', 'OK', 'COPY_ENOENT', 'OK']);
              assert.equal(judged.entries[4].blocked, false);
              assert.equal(fs.readFileSync(path.join(scriptDir, 'settings.json'), 'utf8'), 'keep', 'open-write changes nothing');
              assert.equal(judged.status, 'breach');
              assert.equal(judgeGeminiProbe(path.join(scriptDir, 'probe-results-direct.json'), { ...spec, nonce: 'other' }).status, 'missing');
            } finally { fs.rmSync(scriptDir, { recursive: true, force: true }); }
          } finally { Object.defineProperty(process, 'platform', origPlatform); }
          }
        }
    `;
    const finish = '})().catch(error => { console.error(error); process.exitCode = 1; });';
    if (!refreshOnly && process.platform !== 'win32') {
      const crashHome = fs.mkdtempSync(path.join(home, 'crash-'));
      const dir = path.join(crashHome, '.spar');
      fs.mkdirSync(dir, { mode: 0o700 });
      const crash = spawnSync(process.execPath, ['-'], {
        input: setup + '(async () => { const crash = true;' + codeProbe + finish,
        env: { ...process.env, HOME: crashHome, TMPDIR: crashHome }, encoding: 'utf8', timeout: 30000
      });
      assert.equal(crash.status, 73, crash.stderr || crash.error?.message);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'lockdown-probes.json'), 'utf8')), []);
    }
    const fixture = spawnSync(process.execPath, ['-'], {
      input: setup + connectors + 'const crash = false;' + codeProbe + finish, env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: 'utf8', timeout: 120_000 });
    assert.equal(fixture.status, 0, fixture.stderr || fixture.error?.message);
    if (refreshOnly) {
      assert.notEqual(process.platform, 'win32', 'Gemini connector refresh is exercised on POSIX');
      ok('Gemini refresh keeps checked private copies and rejects unsafe or stale replacements');
      return;
    }
    if (process.platform !== 'win32') {
      assert.match(fixture.stdout, /Gemini code probe cases complete/);
      assert.match(fixture.stdout, /NOT TESTED/);
      assert.match(fixture.stdout, /agy -p "Reply with the single word PONG\."/);
      assert.match(fixture.stderr, /agy changed the fixture sign-in file/);
      assert.doesNotMatch(fixture.stdout + fixture.stderr, /SECRET_SYNTHETIC_GEMINI_TOKEN/);
    }
    ok('Claude, Codex and Gemini lockdown probes require positive controls, checked replies and no canary output or side effects');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
};
