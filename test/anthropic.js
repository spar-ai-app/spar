'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFile, spawnSync } = require('child_process');
const exec = require('util').promisify(execFile);
const { once } = require('events');
const { makePlayer } = require('../lib/anthropic');
const { SYSTEM } = require('../lib/openrouter');
const { agentEnv } = require('../lib/run');

const model = 'claude-haiku-5-5';
const key = 'fixture-promo-key-never-print';
const bin = path.join(__dirname, '..', 'bin', 'spar.js');

module.exports = async (ok, { transportStub = false } = {}) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-promo-'));
  const dir = path.join(home, '.spar');
  const file = path.join(dir, 'anthropic-budget.json');
  const log = path.join(dir, 'anthropic-spend.log');
  const readBudget = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const original = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE,
    SPAR_TEST_ANTHROPIC_BASE_URL: process.env.SPAR_TEST_ANTHROPIC_BASE_URL };
  const run = (...args) => spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', PATH: path.join(__dirname, 'fakes', 'bin') + path.delimiter + path.dirname(process.execPath) } });
  const command = (...args) => {
    const result = run('players', 'budget', 'anthropic', ...args);
    assert.equal(result.status, 0, result.stderr);
    assert(!result.stderr.includes(key));
    return result.stderr;
  };
  const until = new Date(Date.now() + 3600000).toISOString();
  const prompt = 'fixture prompt';
  const reservation = (Math.ceil((SYSTEM.length + prompt.length) / 3) * 100 + 2048 * 500) / 1e9;
  const cost = 0.00002025;
  let calls = 0, keyReads = 0, seen, pending, reservedAtRequest;
  let mode = 'ok';
  const requests = [];
  const fetchBefore = global.fetch;

  function respond(url, headers, body) {
    calls++;
    reservedAtRequest = readBudget().spent_usd;
    requests.push({ url, headers, body });
    if (mode === 'http') return [401, key];
    if (mode === 'stream') return [200, 'data: ' + JSON.stringify({ type: 'error', error: { message: key } })];
    const events = [
      { type: 'message_start', message: { usage: { input_tokens: mode === 'long' ? 100001 : 100, output_tokens: 1,
        cache_read_input_tokens: 100, cache_creation_input_tokens: 10 } } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Answer ' + key.slice(0, 10) } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: key.slice(10) } },
      { type: 'message_delta', usage: { output_tokens: 16 } },
      { type: 'message_stop' },
    ];
    return [200, events.map(event => 'data: ' + JSON.stringify(event)).join('\n\n')];
  }
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const [status, payload] = respond(req.url, req.headers, JSON.parse(raw));
    seen?.();
    await pending;
    res.writeHead(status, { 'content-type': 'text/event-stream' });
    res.end(payload);
  });

  try {
    process.env.HOME = process.env.USERPROFILE = home;
    delete process.env.SPAR_TEST_ANTHROPIC_BASE_URL;
    assert.throws(() => makePlayer('constructor'), /Allowed models: claude-haiku-5-5/);
    assert.match(run('--right', 'anthropic:constructor', 'fixture').stderr, /Allowed models: claude-haiku-5-5/);
    assert.match(run('players', 'list').stderr, /anthropic:claude-haiku-5-5 .* API player/);
    const code = run('--code', '--right', 'anthropic:' + model, 'fixture');
    assert.equal(code.status, 1, code.stderr);
    assert.match(code.stderr, /only play chat matches/);
    const player = makePlayer(model, { keyReader: () => { keyReads++; return key; } });
    await assert.rejects(player.play({ prompt, connector: true }), /unavailable for hub connector/);
    ok('Claude API player is listed, validates model IDs and refuses code and connector runs');
    if (!process.getuid) return; // POSIX ownership and mode are required by this player.

    assert.match(command(), /no budget set/);
    await assert.rejects(player.play({ prompt }), /no budget set/);
    command('--cap', '0.000001', '--until', until);
    const budget = readBudget();
    await assert.rejects(player.play({ prompt }), /exceed the remaining budget/);
    fs.writeFileSync(file, JSON.stringify({ ...budget, until: '2000-01-01T00:00:00.000Z' }));
    await assert.rejects(player.play({ prompt }), /budget has expired/);
    assert.equal(keyReads, 0);
    assert.equal(calls, 0);
    assert.equal(fs.existsSync(log), false);
    ok('Claude API refuses missing, expired and insufficient budgets before reading the key or sending a request');

    command('--cap', '0.01', '--until', until);
    assert.match(run('doctor').stderr, /Claude API \(promo\): budget \$0.01 left until/);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    process.env.SPAR_TEST_ANTHROPIC_BASE_URL = 'https://example.invalid';
    await assert.rejects(player.play({ prompt }), /test endpoint/);
    assert.equal(keyReads, 0);
    if (transportStub) {
      process.env.SPAR_TEST_ANTHROPIC_BASE_URL = 'http://localhost';
      global.fetch = async (url, options) => {
        assert.equal(options.redirect, 'error');
        const [status, payload] = respond(new URL(url).pathname, options.headers, JSON.parse(options.body));
        seen?.();
        await pending;
        return new Response(payload, { status });
      };
    } else {
      const listening = once(server, 'listening');
      server.listen(0, '127.0.0.1');
      await listening;
      process.env.SPAR_TEST_ANTHROPIC_BASE_URL = 'http://127.0.0.1:' + server.address().port;
    }

    let release, streamed;
    pending = new Promise(resolve => { release = resolve; });
    const received = new Promise(resolve => { seen = resolve; });
    const first = player.play({ prompt, onText: text => { streamed = text; } });
    try {
      await Promise.race([received, first]);
      assert.equal(reservedAtRequest, reservation);
      await assert.rejects(player.play({ prompt }), /budget is locked/);
      assert.match(run('players', 'budget', 'anthropic', '--off').stderr, /budget is locked/);
    } finally { release(); }
    const result = await first;
    assert.equal(result.text, 'Answer [redacted]');
    assert.equal(streamed, result.text);
    assert.equal(result.cost, cost);
    assert.equal(readBudget().spent_usd, cost);
    assert.equal(readBudget().calls, 1);
    assert.equal(requests[0].url, '/v1/messages');
    assert.equal(requests[0].headers['x-api-key'], key);
    assert.equal(requests[0].headers['anthropic-version'], '2026-10-21');
    assert.deepEqual(requests[0].body, { model, system: SYSTEM, messages: [{ role: 'user', content: prompt }],
      stream: true, max_tokens: 2048, output_config: { effort: 'low' } });
    await player.play({ prompt: 'Follow-up', resume: result.session });
    assert.deepEqual(requests[1].body.messages.map(msg => msg.content), [prompt, result.text, 'Follow-up']);
    assert(!JSON.stringify(agentEnv(false, null)).includes(key));
    assert(!JSON.stringify(agentEnv(true, null)).includes(key));
    assert.equal(readBudget().spent_usd, cost * 2);
    ok('Claude API reserves before sending, serializes requests and settles cached usage without exposing its key');

    mode = 'http';
    await assert.rejects(player.play({ prompt }), { message: 'Claude API request failed (HTTP 401).' });
    mode = 'stream';
    await assert.rejects(player.play({ prompt }), { message: 'Claude API stopped before returning a complete reply.' });
    assert.equal(readBudget().spent_usd, cost * 2 + reservation * 2);
    const raw = fs.readFileSync(log, 'utf8');
    const entries = raw.trim().split('\n').map(JSON.parse);
    assert.equal(entries.length, 4);
    assert.equal(entries[0].input_tokens, 210);
    assert.equal(entries[0].output_tokens, 16);
    assert.equal(entries[0].cost_usd, cost);
    assert.equal(entries[2].cost_usd, reservation);
    assert.equal(entries[3].cost_usd, reservation);
    assert(!raw.includes(key) && !raw.includes(prompt));
    assert.equal(fs.statSync(log).mode & 0o777, 0o600);
    assert.match(command('--off'), /no budget set/);
    await assert.rejects(player.play({ prompt }), /no budget set/);
    assert.equal(calls, 4);
    command('--until', until, '--cap', '1');
    assert.equal(readBudget().calls, 4);
    assert.equal(readBudget().spent_usd, cost * 2 + reservation * 2);
    ok('Claude API records one private line per request, retains failed reservations and preserves spend through off and re-enable');
    mode = 'long';
    const longPrompt = 'x'.repeat(300001);
    const longReservation = (Math.ceil((SYSTEM.length + longPrompt.length) / 3) * 500 + 2048 * 2500) / 1e9;
    const prior = readBudget().spent_usd;
    const long = await player.play({ prompt: longPrompt });
    assert.equal(Math.round(reservedAtRequest * 1e9), Math.round(prior * 1e9) + Math.round(longReservation * 1e9));
    assert.equal(long.cost, 0.05005175);
    ok('Claude API applies the higher rate to long prompts and actual long-context usage');

    mode = 'ok';
    const preload = path.join(home, 'inject-player.js');
    const modulePath = path.join(__dirname, '..', 'lib', 'anthropic');
    const fixtureReply = 'data: {"type":"message_start","message":{"usage":{"input_tokens":1}}}\n' +
      'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Fixture reply"}}\n' +
      'data: {"type":"message_delta","usage":{"output_tokens":1}}\ndata: {"type":"message_stop"}';
    fs.writeFileSync(preload, `
      const provider = require(${JSON.stringify(modulePath)});
      const make = provider.makePlayer;
      provider.makePlayer = model => make(model, { keyReader: () => ${JSON.stringify(key)} });
      ${transportStub ? 'global.fetch = async () => new Response(' + JSON.stringify(fixtureReply) + ');' : ''}
    `, { mode: 0o600 });
    const matchRun = exec(process.execPath, ['--require', preload, bin, '--auto', '--turns', '2',
      '--left', 'anthropic:' + model, '--right', 'anthropic:' + model, 'fixture match'],
    { env: { ...process.env, NO_COLOR: '1' }, timeout: 10000 });
    matchRun.child.stdin.end();
    const match = await matchRun;
    assert.match(match.stderr, /Claude API cost this match: \$0\.0+\d+/);
    assert.match(match.stderr, /Claude API \(promo\): budget \$.* left until/);
    assert(!match.stderr.includes(key) && !match.stdout.includes(key));
    assert.match(match.stdout, transportStub ? /Fixture reply/ : /Answer \[redacted\]/);
    ok('Claude API chat match reports cost and remaining budget without exposing its key');

  } finally {
    global.fetch = fetchBefore;
    server.close();
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
};
