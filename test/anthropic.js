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
const { readPrivate } = require('../lib/anthropic-budget');
const { SYSTEM } = require('../lib/openrouter');
const { agentEnv } = require('../lib/run');

const model = 'claude-haiku-5-5';
const key = 'fixture-budget-key-never-print';
const bin = path.join(__dirname, '..', 'bin', 'spar.js');

module.exports = async ok => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-budget-'));
  const dir = path.join(home, '.spar');
  const file = path.join(dir, 'anthropic-budget.json');
  const log = path.join(dir, 'anthropic-spend.log');
  const readBudget = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const original = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE,
    SPAR_TEST_ANTHROPIC_BASE_URL: process.env.SPAR_TEST_ANTHROPIC_BASE_URL };
  const run = (...args) => spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8',
    env: { ...process.env, SPAR_TEST_DISABLE_API_KEYCHAIN: '1', NO_COLOR: '1', PATH: path.join(__dirname, 'fakes', 'bin') + path.delimiter + path.dirname(process.execPath) } });
  const command = (...args) => {
    const result = run('players', 'budget', 'anthropic', ...args);
    assert.equal(result.status, 0, result.stderr);
    assert(!result.stderr.includes(key));
    return result.stderr;
  };
  const until = new Date(Date.now() + 2 * 3600000).toISOString();
  const prompt = 'fixture prompt';
  const reservation = ((Buffer.byteLength(SYSTEM + prompt, 'utf8') + 80) * 100 + 128000 * 500) / 1e9;
  const cost = 0.00002025;
  let calls = 0, keyReads = 0, seen, pending, reservedAtRequest;
  let mode = 'ok';
  const requests = [];

  function respond(url, headers, body) {
    calls++;
    reservedAtRequest = readBudget().spent_usd;
    requests.push({ url, headers, body });
    if (mode === 'http') return [401, key];
    if (mode === 'stream') return [200, 'data: ' + JSON.stringify({ type: 'error', error: { message: key } })];
    const finalUsage = mode === 'full-usage'
      ? { input_tokens: 47162, cache_creation_input_tokens: 0, cache_read_input_tokens: 0,
        output_tokens: 6000, service_tier: 'standard' }
      : { input_tokens: null, cache_read_input_tokens: null, cache_creation_input_tokens: null,
        output_tokens: mode === 'truncated' ? null : 16 };
    const events = [
      { type: 'message_start', message: { usage: { input_tokens: mode === 'long' ? 100001 : 100, output_tokens: 1,
        cache_read_input_tokens: mode === 'null-cache' ? null : 100,
        cache_creation_input_tokens: mode === 'null-cache' ? null : 10 } } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Answer ' + key.slice(0, 10) } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: key.slice(10) } },
      { type: 'message_delta', usage: finalUsage },
      { type: 'message_stop' },
    ];
    if (mode === 'truncated') events.pop();
    if (mode === 'thinking-only') {
      events.splice(1, 2);
      events[1].delta = { stop_reason: 'max_tokens' };
    }
    return [200, events.map(event => 'data: ' + JSON.stringify(event)).join('\n\n')];
  }
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const [status, payload] = respond(req.url, req.headers, JSON.parse(raw));
    seen?.();
    if (mode === 'transport') return req.socket.destroy();
    await pending;
    res.writeHead(status, { 'content-type': 'text/event-stream' });
    res.end(payload);
  });

  try {
    process.env.HOME = process.env.USERPROFILE = home;
    delete process.env.SPAR_TEST_ANTHROPIC_BASE_URL;
    const allowed = /Allowed models: claude-fable-5-2, claude-opus-5-5, claude-sonnet-5-5, claude-haiku-5-5\./;
    assert.throws(() => makePlayer('constructor'), allowed);
    assert.match(run('--right', 'anthropic:constructor', 'fixture').stderr, allowed);
    const listed = run('players', 'list').stderr;
    for (const id of ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']) {
      assert.match(listed, new RegExp(`anthropic:${id} .* Claude API budget player .*chat matches and connector runs, not code`));
    }
    assert.doesNotMatch(listed, /chat only/);
    const code = run('--code', '--right', 'anthropic:' + model, 'fixture');
    assert.equal(code.status, 1, code.stderr);
    assert.match(code.stderr, /only play chat matches/);
    const player = makePlayer(model, { keyReader: () => { keyReads++; return key; } });
    ok('Claude API players are listed for chat and connector runs, validate model IDs and refuse code matches');
    if (!process.getuid) return; // POSIX ownership and mode are required by this player.

    assert.match(command(), /Claude API budget: not set/);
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

    command('--cap', '0.5', '--until', until);
    assert.match(run('doctor').stderr, /Claude API budget: \$0.5 left until/);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    process.env.SPAR_TEST_ANTHROPIC_BASE_URL = 'https://example.invalid';
    await assert.rejects(player.play({ prompt }), /test endpoint/);
    assert.equal(keyReads, 0);
    const secret = path.join(dir, 'fixture-key');
    const link = path.join(dir, 'fixture-link');
    fs.writeFileSync(secret, key, { mode: 0o600 });
    assert.equal(readPrivate(secret), key);
    fs.chmodSync(secret, 0o644);
    assert.throws(() => readPrivate(secret), /mode 0600/);
    fs.chmodSync(secret, 0o600);
    fs.symlinkSync(secret, link);
    assert.throws(() => readPrivate(link), { code: 'ELOOP' });
    fs.chmodSync(dir, 0o770);
    const unsafeDir = run('players', 'budget', 'anthropic', '--off');
    fs.chmodSync(dir, 0o700);
    assert.equal(unsafeDir.status, 2);
    assert(unsafeDir.stderr.includes('chmod 700 ~/.spar'));
    ok('Claude API private storage rejects bad modes and symlinks and gives directory repair guidance');

    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    process.env.SPAR_TEST_ANTHROPIC_BASE_URL = 'http://127.0.0.1:' + server.address().port;

    const beforeKeyFailure = readBudget();
    const noKey = makePlayer(model, { keyReader: () => { throw new Error(key); } });
    await assert.rejects(noKey.play({ prompt }), { message:
      'Claude API key unavailable. Run spar keys add anthropic <alias>, then spar keys budget anthropic@<alias> --amount <usd> --expires <date>.' });
    assert.deepEqual(readBudget(), beforeKeyFailure);
    assert.equal(noKey.spent, 0);
    assert.equal(fs.existsSync(log), false);
    assert.equal(calls, 0);
    ok('Claude API key lookup failure leaves spend, log and request count untouched');

    let release, streamed;
    pending = new Promise(resolve => { release = resolve; });
    const received = new Promise(resolve => { seen = resolve; });
    const first = player.play({ prompt, onText: text => { streamed = text; } });
    try {
      await Promise.race([received, first]);
      assert.equal(reservedAtRequest, reservation);
      // The budget lock is held only to reserve and to settle, never while the request is out.
      assert.equal(fs.existsSync(path.join(dir, 'anthropic-budget.lock')), false);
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
      stream: true, max_tokens: 128000, output_config: { effort: 'low' } });
    await player.play({ prompt: 'Follow-up', resume: result.session });
    assert.deepEqual(requests[1].body.messages.map(msg => msg.content), [prompt, result.text, 'Follow-up']);
    assert(!JSON.stringify(agentEnv(false, null)).includes(key));
    assert(!JSON.stringify(agentEnv(true, null)).includes(key));
    assert.equal(readBudget().spent_usd, cost * 2);
    ok('Claude API reserves before sending, holds no lock during the request and settles cached usage without exposing its key');

    mode = 'http';
    await assert.rejects(player.play({ prompt }), { message: 'Claude API request failed (HTTP 401).' });
    mode = 'stream';
    await assert.rejects(player.play({ prompt }), { message: 'Claude API stopped before returning a complete reply.' });
    mode = 'transport';
    await assert.rejects(player.play({ prompt }), { message: 'Claude API request failed.' });
    mode = 'truncated';
    const truncated = await player.play({ prompt });
    assert.equal(truncated.text, 'Answer [redacted]');
    assert.match(truncated.warnings[0], /could not finish/);
    // The refusal settles at zero. The transport failure, stream error and truncated reply have no final
    // usage and keep their reservations.
    const truncatedCost = reservation;
    assert.equal(Math.round(readBudget().spent_usd * 1e9),
      Math.round(cost * 1e9) * 2 + Math.round(reservation * 1e9) * 2 + Math.round(truncatedCost * 1e9));
    const raw = fs.readFileSync(log, 'utf8');
    const entries = raw.trim().split('\n').map(JSON.parse);
    assert.equal(entries.length, 6);
    assert.equal(entries[0].input_tokens, 210);
    assert.equal(entries[0].output_tokens, 16);
    assert.equal(entries[0].cost_usd, cost);
    assert.equal(entries[2].cost_usd, 0);
    for (const entry of entries.slice(2, 5)) {
      if (entry !== entries[2]) assert.equal(entry.cost_usd, reservation);
      assert.equal(entry.input_tokens, null);
      assert.equal(entry.output_tokens, null);
    }
    assert.equal(entries[5].input_tokens, null);
    assert.equal(entries[5].output_tokens, null);
    assert.equal(entries[5].cost_usd, truncatedCost);
    assert(!raw.includes(key) && !raw.includes(prompt));
    assert.equal(fs.statSync(log).mode & 0o777, 0o600);
    assert.match(command('--off'), /Claude API budget: not set/);
    await assert.rejects(player.play({ prompt }), /no budget set/);
    assert.equal(calls, 6);
    command('--until', until, '--cap', '1');
    assert.equal(readBudget().calls, 6);
    assert.equal(Math.round(readBudget().spent_usd * 1e9),
      Math.round(cost * 1e9) * 2 + Math.round(reservation * 1e9) * 2 + Math.round(truncatedCost * 1e9));
    ok('Claude API records one private line per request, returns the reservation for an HTTP refusal, keeps the reservation for truncated replies and preserves spend through off and re-enable');
    mode = 'long';
    const longPrompt = 'x'.repeat(300001);
    const longReservation = ((Buffer.byteLength(SYSTEM + longPrompt, 'utf8') + 80) * 500 + 128000 * 2500) / 1e9;
    const prior = readBudget().spent_usd;
    const long = await player.play({ prompt: longPrompt });
    assert.equal(Math.round(reservedAtRequest * 1e9), Math.round(prior * 1e9) + Math.round(longReservation * 1e9));
    assert.equal(long.cost, 0.05005175);
    ok('Claude API applies the higher rate to long prompts and actual long-context usage');

    mode = 'full-usage';
    assert.equal((await player.play({ prompt: longPrompt })).cost, 0.0077162);
    mode = 'null-cache';
    assert.equal((await player.play({ prompt })).cost, 0.000018);
    ok('Claude API settles full final usage and treats absent cache counts as zero');

    mode = 'ok';
    const preload = path.join(home, 'inject-player.js');
    const modulePath = path.join(__dirname, '..', 'lib', 'anthropic');
    fs.writeFileSync(preload, `
      const provider = require(${JSON.stringify(modulePath)});
      const make = provider.makePlayer;
      provider.makePlayer = model => make(model, { keyReader: () => ${JSON.stringify(key)} });
    `, { mode: 0o600 });
    // The same API model twice is refused. The second model needs room for its larger reservation.
    command('--until', until, '--cap', '5');
    const runMatch = () => {
      const match = exec(process.execPath, ['--require', preload, bin, '--auto', '--turns', '2',
        '--left', 'anthropic:' + model, '--right', 'anthropic:claude-sonnet-5-5', 'fixture match'],
      { env: { ...process.env, SPAR_TEST_DISABLE_API_KEYCHAIN: '1', NO_COLOR: '1' }, timeout: 10000 });
      match.child.stdin.end();
      return match;
    };
    const match = await runMatch();
    assert.match(match.stderr, /Claude API cost this match: \$0\.0+\d+/);
    assert.match(match.stderr, /Claude API budget: \$.* left until/);
    assert(!match.stderr.includes(key) && !match.stdout.includes(key));
    assert.match(match.stdout, /Answer \[redacted\]/);
    ok('Claude API chat match reports cost and remaining budget without exposing its key');

    mode = 'thinking-only';
    await assert.rejects(runMatch(), error => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /MATCH REPORT/);
      assert.match(error.stderr, /0 turns/);
      assert.match(error.stderr, /Claude API cost this match: \$0\.0+\d+/);
      assert.equal(error.stdout, '');
      assert(!error.stderr.includes(key));
      return true;
    });
    ok('Claude API failed match with spend prints the report and exits 1 after zero turns');
  } finally {
    server.close();
    server.closeAllConnections?.();
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
};
