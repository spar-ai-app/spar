'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makePlayer } = require('../../lib/openrouter.js');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-home-'));
const before = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.HOME = process.env.USERPROFILE = home;
process.on('exit', () => {
  for (const [name, value] of Object.entries(before)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(home, { recursive: true, force: true });
});

process.env.OPENROUTER_API_KEY = 'lq-test-key';

const keyJson = { data: { limit: 10, limit_remaining: 10 } };
const modelsJson = { data: [{ id: 'x/y', pricing: { prompt: '0.000001', completion: '0.000001' }, context_length: 32000 }, { id: 'x/z', pricing: { prompt: '0.000001', completion: '0.000001' }, context_length: 32000 }] };
const hi = '{"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}';

function jsonRes(body) {
  return { ok: true, status: 200, headers: { get: () => null }, json: async () => body, body: { cancel: async () => {} } };
}
function sseRes(lines) {
  const payload = lines.map(l => 'data: ' + l).join('\n') + '\n';
  return {
    ok: true, status: 200,
    body: { async *[Symbol.asyncIterator]() { yield Buffer.from(payload); }, cancel: async () => {} },
  };
}

let streamLines = [];
global.fetch = async (url) => {
  const u = String(url);
  if (u.includes('/key')) return jsonRes(keyJson);
  if (u.includes('/models')) return jsonRes(modelsJson);
  if (u.includes('/chat/completions')) return sseRes(streamLines);
  throw new Error('unexpected fetch ' + u);
};

async function play(lines) {
  streamLines = lines;
  const player = makePlayer('x/y');
  const result = await player.play({ prompt: 'hi' });
  return { player, result };
}

async function main() {
  {
    const { player, result } = await play([hi, '[DONE]']);
    assert.equal(result.text, 'hi');
    assert.equal(result.rawText, 'hi');
    assert.equal(typeof result.session, 'string');
    assert.equal(result.cost, null);
    assert.equal(player.spent, 0);
    assert.equal(player.unpriced, 1);
  }
  {
    const { player, result } = await play([hi, '{"usage":{"cost":-2}}', '[DONE]']);
    assert.equal(result.text, 'hi');
    assert.equal(result.cost, null);
    assert.equal(player.spent, 0);
    assert.equal(player.unpriced, 1);
  }
  {
    const { player, result } = await play([hi, '{"usage":{"cost":"abc"}}', '[DONE]']);
    assert.equal(result.text, 'hi');
    assert.equal(result.cost, null);
    assert.equal(player.spent, 0);
    assert.equal(player.unpriced, 1);
  }
  {
    const { player, result } = await play([hi, '{"usage":{"cost":0.0042}}', '[DONE]']);
    assert.equal(result.text, 'hi');
    assert.equal(result.rawText, 'hi');
    assert.equal(typeof result.session, 'string');
    assert.equal(result.cost, 0.0042);
    assert.equal(player.spent, 0.0042);
    assert.ok(!player.unpriced);
  }
  {
    const { player } = await play([hi, '{"usage":{"cost":"0.0042"}}', '[DONE]']);
    assert.equal(player.spent, 0.0042);
  }
  {
    const { player, result } = await play([hi, '{"usage":{"cost":0}}', '[DONE]']);
    assert.equal(result.cost, 0);
    assert.ok(!player.unpriced);
  }
  {
    streamLines = ['{"usage":{"cost":0.02}}', '[DONE]'];
    const player = makePlayer('x/y');
    await assert.rejects(player.play({ prompt: 'hi' }), /sent back an empty reply/);
    assert.equal(player.spent, 0.02);
  }
  {
    streamLines = ['{"error":{"code":500,"message":"made up"},"usage":{"cost":0.02}}', '[DONE]'];
    const player = makePlayer('x/y');
    await assert.rejects(player.play({ prompt: 'hi' }));
    assert.equal(player.spent, 0.02);
    assert.ok(!player.unpriced);
  }
  report();
}

// A whole match, with the same stand-in for OpenRouter and no usage chunk.
function report() {
  const preload = path.join(home, 'preload.js');
  fs.writeFileSync(preload, `
    const json = body => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => body, body: { cancel: async () => {} } });
    global.fetch = async url => {
      if (String(url).endsWith('/key')) return json(${JSON.stringify(keyJson)});
      if (String(url).endsWith('/models')) return json(${JSON.stringify(modelsJson)});
      const reply = Buffer.from(${JSON.stringify('data: ' + hi + '\n')});
      return { ok: true, status: 200, body: { async *[Symbol.asyncIterator]() { yield reply; }, cancel: async () => {} } };
    };`);
  const run = spawnSync(process.execPath, ['--require', preload, path.join(__dirname, '..', '..', 'bin', 'spar.js'),
    '--auto', '--turns', '2', '--left', 'openrouter:x/y', '--right', 'openrouter:x/z', 'Question'], {
    cwd: home, encoding: 'utf8', timeout: 60000,
    env: { ...process.env, SPAR_TEST_DISABLE_API_KEYCHAIN: '1', OPENROUTER_BASE_URL: 'https://router.invalid/api/v1' },
  });
  const output = run.stdout + run.stderr;
  assert.match(output, /OpenRouter cost this match: \$0\.0000 \(your key\), 2 turns reported no cost/, output);
}

main();
