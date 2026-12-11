'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { makePlayer } = require('../lib/anthropic');
const { configure } = require('../lib/anthropic-budget');
const { SYSTEM } = require('../lib/openrouter');

module.exports = async ok => {
  if (!process.getuid) return;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-reservation-'));
  const dir = path.join(home, '.spar');
  const file = path.join(dir, 'anthropic-budget.json');
  const log = path.join(dir, 'anthropic-spend.log');
  const lock = path.join(dir, 'anthropic-budget.lock');
  const readBudget = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const endpoint = 'SPAR_TEST_ANTHROPIC_BASE_URL';
  const originalEnv = { HOME: process.env.HOME, [endpoint]: process.env[endpoint] };
  const originalFetch = global.fetch;
  const originalError = console.error;
  const model = 'claude-haiku-5-5';
  let keyReads = 0;
  const player = makePlayer(model, { keyReader: () => { keyReads++; return 'fixture-key'; } });
  const until = new Date(Date.now() + 2 * 3600000).toISOString();
  const setBudget = expiry => configure(['--cap', '1', '--until', expiry], () => {});
  const prompts = ['漢😀', '漢😀'.repeat(15000)];
  // Haiku 5.5 rates in nanodollars per token.
  // https://platform.claude.com/docs/en/about-claude/pricing
  const tiers = [[100, 500], [500, 2500]];

  try {
    process.env.HOME = home;
    process.env[endpoint] = 'http://127.0.0.1:12345';
    setBudget(until);
    global.fetch = async () => assert.fail('request should have been refused');
    await assert.rejects(makePlayer(model).play({ prompt: prompts[0] }), /test endpoint.*injected key reader/i);
    setBudget(new Date(Date.now() + 5399000).toISOString());
    await assert.rejects(player.play({ prompt: prompts[0] }), /less than 5400 seconds/);
    assert.equal(keyReads, 0);
    assert.equal(readBudget().calls, 0);
    assert.equal(fs.existsSync(log), false);
    ok('Claude API refuses endpoint overrides with the real reader and budgets that expire within the 90-minute request timeout');

    setBudget(until);
    const reply = (input, output) => new Response([
      { type: 'message_start', message: { usage: { input_tokens: input } } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: '回答😀' } },
      { type: 'message_delta', usage: { output_tokens: output } },
      { type: 'message_stop' },
    ].map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));

    let session;
    const contents = [];
    for (const [index, prompt] of prompts.entries()) {
      const [inputRate, outputRate] = tiers[index];
      const input = index === 0 ? 100 : 100001;
      const actual = (input * inputRate + 16 * outputRate) / 1e9;
      const before = readBudget().spent_usd;
      contents.push(prompt);
      const bytes = Buffer.byteLength(SYSTEM + contents.join(''), 'utf8') + 16 * contents.length + 64;
      let reservedAtRequest;
      global.fetch = async () => {
        reservedAtRequest = readBudget().spent_usd;
        return reply(input, 16);
      };
      const result = await player.play({ prompt, resume: session });
      assert.equal(Math.round(reservedAtRequest * 1e9),
        Math.round(before * 1e9) + bytes * inputRate + 128000 * outputRate);
      assert.equal(result.cost, actual);
      session = result.session;
      contents.push(result.text);
    }
    ok('Claude API reserves UTF-8 bytes for CJK and emoji history using the published price tiers');

    const beforeAbort = Math.round(readBudget().spent_usd * 1e9);
    const reservation = (Buffer.byteLength(SYSTEM + prompts[0], 'utf8') + 16 + 64) * 100 + 128000 * 500;
    const controller = new AbortController();
    let started;
    const inFlight = new Promise(resolve => { started = resolve; });
    global.fetch = async (url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      started();
    });
    const request = player.play({ prompt: prompts[0], signal: controller.signal });
    await Promise.race([inFlight, request]);
    // The lock is released once the reservation is written, so other requests can start.
    assert.equal(fs.existsSync(lock), false);
    controller.abort();
    await assert.rejects(request, /Claude API request failed/);
    assert.equal(Math.round(readBudget().spent_usd * 1e9), beforeAbort + reservation);
    assert.equal(JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').pop()).cost_usd, reservation / 1e9);
    assert.equal(fs.existsSync(lock), false);
    ok('Claude API abort before usage arrives keeps the full reservation and holds no lock while the request is out');

    // Fire the timers on demand so the idle reset and total deadline can be checked without waiting.
    const timers = [];
    const realSetTimeout = global.setTimeout;
    let requestSignal;
    global.setTimeout = (callback, ms, ...args) => {
      if (ms !== 120_000 && ms !== 5_400_000) return realSetTimeout(callback, ms, ...args);
      const handle = realSetTimeout(callback, ms, ...args);
      timers.push({ callback, ms });
      return handle;
    };
    global.fetch = async (_url, { signal }) => {
      requestSignal = signal;
      return new Response(new ReadableStream({
        start(body) {
          signal.addEventListener('abort', () => body.error(signal.reason), { once: true });
          body.enqueue(Buffer.from('data: {"type":"message_start","message":{"usage":{"input_tokens":50}}}\n'
            + 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Alder."}}\n'));
        },
      }));
    };
    try {
      const idleReply = await player.play({ prompt: 'Idle stream', onOutput: () => {
        if (timers.length === 4) queueMicrotask(() => timers.at(-1).callback());
      } });
      assert.deepEqual(timers.map(timer => timer.ms), [5_400_000, 120_000, 120_000, 120_000]);
      assert.equal(requestSignal.reason.message, 'Claude API stopped sending data.');
      assert.equal(idleReply.text, 'Alder.');
      assert.match(idleReply.warnings[0], /could not finish/);
    } finally {
      global.setTimeout = realSetTimeout;
    }
    ok('Claude API resets the idle deadline on data while keeping a single total deadline');

    const beforeOverrun = Math.round(readBudget().spent_usd * 1e9);
    const warnings = [];
    console.error = message => warnings.push(message);
    global.fetch = async () => reply(100000, 128000);
    const overrun = await player.play({ prompt: prompts[0] });
    assert.equal(overrun.cost, 0.074);
    assert.equal(Math.round(readBudget().spent_usd * 1e9), beforeOverrun + 74000000);
    assert.equal(readBudget().until, '1970-01-01T00:00:00.000Z');
    assert.equal(JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').pop()).cost_usd, overrun.cost);
    assert.deepEqual(warnings, ['WARNING: Claude API cost exceeded its reservation. The budget is now off.']);
    await assert.rejects(player.play({ prompt: prompts[0] }), /no budget set/);
    ok('Claude API records actual overruns at the 100K price boundary and switches off the budget');
  } finally {
    global.fetch = originalFetch;
    console.error = originalError;
    for (const [name, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
};
