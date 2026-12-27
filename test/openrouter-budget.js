'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makePlayer, estimateTurn, knownModel, preflight } = require('../lib/openrouter');

function terminalRefusal(message) {
  const home = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'spar-router-'));
  try {
    const preload = path.join(home, 'offline.cjs');
    fs.writeFileSync(preload, 'global.fetch = () => process.exit(88);');
    for (const address of ['http://example.org', 'http://fixture-user:fixture-pass@example.org/?token=fixture-query']) {
      const result = spawnSync(process.execPath, ['-r', preload, require.resolve('../bin/spar.js'),
        '--auto', '--left', 'openrouter:fixture/spruce', '--right', 'openrouter:fixture/alder', 'Question'], {
        cwd: home, encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: '1',
          OPENROUTER_API_KEY: 'fixture-key', OPENROUTER_BASE_URL: address },
      });
      assert.notEqual(result.status, 88, 'unexpected fetch');
      assert.equal(result.status, 1, result.stderr);
      assert.ok(result.stderr.split(/\r?\n/).some(line => line.trim() === message), result.stderr);
      assert.doesNotMatch(result.stdout + result.stderr, /fixture-key|fixture-user|fixture-pass|fixture-query/);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

module.exports = async function (ok) {
  const fetch = global.fetch;
  const key = process.env.OPENROUTER_API_KEY;
  const connector = process.env.SPAR_CONNECTOR_OPENROUTER_API_KEY;
  const base = process.env.OPENROUTER_BASE_URL;
  const calls = [], urls = [], sent = [];
  let broken = ''; // an error that comes after the text
  let data = { limit: null, limit_remaining: 2 };
  let keyStatus = 200;
  process.env.OPENROUTER_API_KEY = 'fixture-key';
  global.fetch = async (url, options) => {
    const endpoint = url.split('/').at(-1);
    urls.push(url);
    calls.push(endpoint);
    if (endpoint === 'models') {
      assert.equal(options.redirect, 'manual');
      assert.equal(options.headers?.authorization, undefined);
      if (url === 'https://redirect.example/models') return Response.redirect('https://cdn.example/models');
      if (url === 'https://unsafe.example/models') return Response.redirect('http://example.org/models');
      if (url === 'https://loop.example/models') return Response.redirect(url);
      const pricing = { prompt: '0.000002', completion: '0.00001' };
      return new Response(JSON.stringify({ data: [
        { id: 'fixture/spruce', pricing, context_length: 64000, top_provider: { max_completion_tokens: 32000 } },
        { id: 'fixture/sedge', pricing, top_provider: {} },
        { id: 'fixture/alder', pricing, context_length: 64000, top_provider: { max_completion_tokens: null } },
      ] }));
    }
    if (endpoint === 'key') {
      assert.equal(options.headers.authorization, 'Bearer fixture-key');
      assert.equal(options.redirect, 'error');
      return new Response(JSON.stringify({ data }), { status: keyStatus });
    }
    assert.equal(endpoint, 'completions');
    assert.equal(options.redirect, 'error');
    sent.push(JSON.parse(options.body).max_tokens);
    return new Response('data: {"choices":[{"delta":{"content":"A spruce grows."}}],"usage":{"cost":0.02}}\n' + broken);
  };
  try {
    const player = makePlayer('fixture/spruce');
    const turn = { prompt: 'Describe a spruce.' };
    const refused = { message: 'OPENROUTER_BASE_URL must use https without a username or password.' };
    terminalRefusal(refused.message);
    ok('Terminal refuses remote HTTP before fetch and keeps credentials out of output');
    for (const address of ['http://example.org', 'http://localhost.example.org', 'http://127.0.0.1.example.org',
      'http://127.0.0.1@example.org', 'https://user:password@example.org/?secret=fixture-key',
      'https://user@example.org', 'http://user@localhost', 'ftp://localhost', 'file:///tmp', 'bad address']) {
      process.env.OPENROUTER_BASE_URL = address;
      await assert.rejects(preflight(player.model), refused);
      await assert.rejects(player.play(turn), refused);
      await assert.rejects(knownModel(player.model), refused);
    }
    delete process.env.OPENROUTER_BASE_URL;
    await assert.rejects(estimateTurn(player.model, { base: 'http://example.org' }), refused);
    assert.deepEqual(urls, []);
    await assert.rejects(preflight(player.model), /set a credit limit/i);
    assert.deepEqual(urls.splice(0), ['https://openrouter.ai/api/v1/key']);
    for (const host of ['localhost', '127.0.0.1', '[::1]']) {
      const local = `http://${host}:8080/api/v1`;
      process.env.OPENROUTER_BASE_URL = local + '/';
      await assert.rejects(preflight(player.model), /set a credit limit/i);
      assert.deepEqual(urls.splice(0), [local + '/key']);
    }
    assert.equal((await estimateTurn(player.model, { base: 'https://redirect.example' }))?.maxOutput, 32000);
    assert.deepEqual(urls.splice(0), ['https://redirect.example/models', 'https://cdn.example/models']);
    assert.equal(await estimateTurn(player.model, { base: 'https://unsafe.example' }), null);
    assert.deepEqual(urls.splice(0), ['https://unsafe.example/models']);
    assert.equal(await estimateTurn(player.model, { base: 'https://loop.example' }), null);
    assert.deepEqual(urls.splice(0), Array(6).fill('https://loop.example/models'));
    ok('OpenRouter follows safe catalog redirects and stops after five hops');
    calls.length = 0;
    process.env.OPENROUTER_BASE_URL = 'https://router.example/api/v1';
    ok('OpenRouter refuses unsafe addresses before any request and permits local HTTP proxies');

    for (const limit of [null, 0, -1, '2']) {
      data.limit = limit;
      await assert.rejects(player.play(turn), /set a credit limit .*openrouter\.ai\/settings\/keys/i);
    }
    assert.deepEqual(calls.splice(0), ['key', 'key', 'key', 'key']);
    assert.equal(urls[0], 'https://router.example/api/v1/key');
    data = { limit: 2, limit_remaining: 0 };
    await assert.rejects(player.play(turn), /no remaining credit/);
    keyStatus = 401;
    await assert.rejects(player.play(turn), /could not verify/i);
    keyStatus = 200;
    assert.deepEqual(calls.splice(0), ['key', 'key']);

    const { likely, maximum } = await estimateTurn(player.model);
    assert.equal(likely.toFixed(3), '0.023');
    assert.equal(maximum.toFixed(3), '0.328');
    data = { limit: 2, limit_remaining: 0.34 };
    const first = await player.play(turn);
    assert.equal(first.text, 'A spruce grows.');
    assert.equal(first.warnings.some(warning => /limited to/.test(warning)), false);
    data.limit_remaining = 0.04;
    await assert.rejects(player.play({ ...turn, resume: first.session }), /has \$0\.04 left.*cost \$0\.04 even with a short answer/);
    data.limit_remaining = 0.08;
    await assert.rejects(player.play({ prompt: 'spruce '.repeat(3000), resume: first.session }), /next turn could cost/i);
    assert.deepEqual(sent, [32000]);
    await assert.rejects(makePlayer('fixture/sedge').play(turn), /could not estimate the maximum/i);
    assert.deepEqual(calls, ['models', 'key', 'completions', 'key', 'key', 'key']);
    assert.equal((await estimateTurn('fixture/alder')).maxOutput, 64000);
    assert.equal((await estimateTurn(player.model, { web: true })).maximum.toFixed(3), '0.460');
    data = { limit: 2, limit_remaining: 1, include_byok_in_limit: false };
    await assert.rejects(preflight(player.model), /include BYOK usage.*settings\/keys/i);
    data = { limit: 2, limit_remaining: 1, byok_usage: 0.02 };
    await assert.rejects(preflight(player.model), /include BYOK usage.*settings\/keys/i);
    data.include_byok_in_limit = true;
    assert.equal((await preflight(player.model)).maxOutput, 32000);
    // Alone, the text from before the stream broke goes with the error.
    broken = 'data: {"error":{"message":"Stopped"}}\n';
    for (const [solo, kept] of [[true, 'A spruce grows.'], [undefined, undefined]]) {
      const error = await player.play({ ...turn, solo }).then(assert.fail, error => error);
      assert.match(error.message, /partway through its reply/);
      assert.equal(error.partialText, kept);
    }
    // A limit that arrives inside the stream is a limit, like one that refuses the request.
    for (const [code, limit] of [[402, true], [429, true], [500, false]]) {
      broken = 'data: {"error":{"code":' + code + ',"message":"Stopped"}}\n';
      const error = await player.play({ ...turn, solo: true }).then(assert.fail, error => error);
      assert.equal(Boolean(error.usageLimit), limit, 'partway ' + code);
    }
    // A stop that comes at the same moment does not take the limit away.
    broken = 'data: {"error":{"code":402,"message":"Stopped"}}\n';
    const stop = new AbortController();
    const late = await player.play({ ...turn, solo: true, signal: stop.signal, onText: () => stop.abort() }).then(assert.fail, error => error);
    assert.deepEqual([late.usageLimit, late.partialText], [true, 'A spruce grows.'], late.message);
    broken = '';
    process.env.SPAR_CONNECTOR_OPENROUTER_API_KEY = 'fixture-key';
    for (const [status, cause] of [[401, 'sign_in'], [429, 'limit'], [200, 'limit']]) {
      keyStatus = status;
      data = { limit: 2, limit_remaining: 0 };
      const problem = {};
      assert.equal(await require('../lib/openrouter').checkConnectorKey(2, undefined, undefined, problem), false);
      assert.equal(require('../lib/solo-result').soloCause(problem), cause);
    }
    assert.ok(sent.length > 1 && sent.every(tokens => tokens === 32000));
    ok('OpenRouter checks fresh key credit against full-output estimates before sending terminal turns');
  } finally {
    global.fetch = fetch;
    if (connector === undefined) delete process.env.SPAR_CONNECTOR_OPENROUTER_API_KEY;
    else process.env.SPAR_CONNECTOR_OPENROUTER_API_KEY = connector;
    if (base === undefined) delete process.env.OPENROUTER_BASE_URL;
    else process.env.OPENROUTER_BASE_URL = base;
    if (key === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = key;
  }
};
