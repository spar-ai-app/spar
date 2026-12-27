'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-local-endless-'));
fs.mkdirSync(path.join(home, '.spar'), { mode: 0o700 });
fs.mkdirSync(path.join(home, '.spar', 'api-keys'), { mode: 0o700 });
process.env.HOME = home;
process.env.USERPROFILE = home;

const registry = new Map();
const apiKeysPath = require.resolve('../../lib/api-keys');
require.cache[apiKeysPath] = {
  id: apiKeysPath,
  filename: apiKeysPath,
  loaded: true,
  exports: {
    resolve: (_kind, alias) => {
      const key = registry.get(alias);
      if (!key) throw new Error('unknown alias ' + alias);
      return key;
    },
    read: () => 'test-secret',
    localRedactor: () => text => text,
    thinkMinutes: () => 6,
    validAlias: () => true,
  },
};

require('../../lib/stop').check = () => {};

const { speed } = require('../../lib/local-slot');
const { makePlayer, repeating } = require('../../lib/local-player');

const servers = [];

async function startServer(handler) {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

function register(alias, url, contextTokens = 262144) {
  registry.set(alias, {
    id: 'id-' + alias,
    alias,
    url,
    displayName: alias[0].toUpperCase() + alias.slice(1),
    model: 'test-model',
    maxMinutes: 15,
    contextTokens,
    auto: true,
    inputs: { text: true, images: false },
    maxSlots: 1,
  });
  return makePlayer(alias);
}

function sendSse(res, text) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { data += chunk; });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function countPiece(text, piece) {
  let n = 0, from = 0;
  while (true) {
    const at = text.indexOf(piece, from);
    if (at < 0) return n;
    n++;
    from = at + piece.length;
  }
}

function prose(length) {
  let text = '', n = 1;
  while (text.length < length) text += `Sentence number ${n++} is ordinary prose. `;
  return text.slice(0, length);
}

function tiled(unit, length) {
  let text = '';
  while (text.length < length) text += unit;
  return text.slice(0, length);
}

async function main() {
  assert.equal(repeating(prose(8000)), -1);
  assert.equal(repeating(tiled('edit<|message|>', 5999)), -1);

  const begin = 'The model started with a normal sentence. ';
  const piece = 'edit<|message|>';
  let repeated = begin;
  while (repeated.length < 8000) repeated += piece;
  assert.equal(repeating(repeated), begin.length + piece.length);

  assert.equal(repeating(tiled('a'.repeat(199) + 'b', 8000)), 200);
  assert.equal(repeating(tiled('a'.repeat(200) + 'b', 8000)), -1);

  const sentence = 'The local model wrote a normal sentence first.';
  {
    let closed;
    const { url } = await startServer((req, res) => {
      let open = true;
      closed = new Promise(resolve => res.once('close', () => { open = false; resolve(); }));
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: sentence } }] })}\n\n`);
      const pump = () => {
        while (open && res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`)) {}
        if (open) res.once('drain', pump);
      };
      pump();
    });
    const player = register('endless', url);
    await assert.rejects(() => player.play({ prompt: 'Say something.' }), error => {
      assert.equal(error.code, 'local_length');
      assert.ok(error.partialText.includes(sentence));
      assert.ok(countPiece(error.partialText, piece) <= 2);
      return true;
    });
    await closed;
  }

  {
    let closed;
    const { url } = await startServer((req, res) => {
      let open = true;
      closed = new Promise(resolve => res.once('close', () => { open = false; resolve(); }));
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const pump = () => {
        while (open && res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: piece } }] })}\n\n`)) {}
        if (open) res.once('drain', pump);
      };
      pump();
    });
    const player = register('thought', url);
    await assert.rejects(() => player.play({ prompt: 'Say something.' }), error => {
      assert.equal(error.code, 'local_length');
      assert.equal(error.partialText, '');
      return true;
    });
    await closed;
  }

  {
    const word = 'Hello';
    let closed;
    const { url } = await startServer((req, res) => {
      let open = true;
      closed = new Promise(resolve => res.once('close', () => { open = false; resolve(); }));
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: word } }] })}\n\n`);
      const pump = () => {
        while (open && res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: piece } }] })}\n\n`)) {}
        if (open) res.once('drain', pump);
      };
      pump();
    });
    const player = register('afterword', url);
    await assert.rejects(() => player.play({ prompt: 'Say something.' }), error => {
      assert.equal(error.code, 'local_length');
      assert.equal(error.partialText, word);
      return true;
    });
    await closed;
  }

  {
    let body;
    const { url } = await startServer(async (req, res) => {
      body = JSON.parse(await readBody(req));
      sendSse(res, 'ok');
    });
    const player = register('uncapped', url);
    const result = await player.play({ prompt: 'Say something.' });
    assert.equal(result.text, 'ok');
    assert.equal(body.max_tokens, 65536);
  }

  {
    let body;
    const { url } = await startServer(async (req, res) => {
      body = JSON.parse(await readBody(req));
      sendSse(res, 'ok');
    });
    speed(url, { prompt: 1e9, output: 1e9 });
    const player = register('fast', url);
    const result = await player.play({ prompt: 'Say something.' });
    assert.equal(result.text, 'ok');
    assert.equal(body.max_tokens, 65536);
  }

  {
    let body;
    const { url } = await startServer(async (req, res) => {
      body = JSON.parse(await readBody(req));
      const contents = body.messages.reduce((n, message) => n + Buffer.byteLength(message.content), 0);
      if (Math.ceil(contents / 3) + 16 * body.messages.length + body.max_tokens > 262144) {
        res.writeHead(400);
        res.end('too long');
        return;
      }
      sendSse(res, 'ok');
    });
    const player = register('window', url);
    const result = await player.play({ prompt: 'a'.repeat(690000) });
    assert.equal(result.text, 'ok');
    assert.ok(body.max_tokens > 16384);
    assert.ok(body.max_tokens < 65536);
  }

  {
    const caps = [];
    const { url } = await startServer(async (req, res) => {
      const body = JSON.parse(await readBody(req));
      caps.push(body.max_tokens);
      const contents = body.messages.reduce((n, message) => n + Buffer.byteLength(message.content), 0);
      if (Math.ceil(contents / 3) + 16 * body.messages.length + body.max_tokens > 262144) {
        res.writeHead(400);
        res.end('too long');
        return;
      }
      sendSse(res, 'ok');
    });
    const player = register('session', url);
    const result = await player.play({ prompt: 'a'.repeat(300000) });
    assert.equal(result.text, 'ok');
    const again = await player.play({ prompt: 'a'.repeat(300000), resume: result.session });
    assert.equal(again.text, 'ok');
    assert.ok(caps[1] < caps[0]);
  }

  {
    let body;
    const { url } = await startServer(async (req, res) => {
      body = JSON.parse(await readBody(req));
      sendSse(res, 'ok');
    });
    const player = register('small', url, 8192);
    const result = await player.play({ prompt: 'Say something.' });
    assert.equal(result.text, 'ok');
    assert.equal(body.max_tokens, 2048);
  }
}

main()
  .finally(() => {
    for (const server of servers) {
      server.closeAllConnections?.();
      server.close();
    }
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  })
  .catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
