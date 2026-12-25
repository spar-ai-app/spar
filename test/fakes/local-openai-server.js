'use strict';

const http = require('node:http');
const { setTimeout: delay } = require('node:timers/promises');

function fixture(options = {}) {
  const state = { inFlight: 0, maxConcurrency: 0, requests: 0, posts: 0, chats: [], headers: [] };
  const server = http.createServer(async (req, res) => {
    state.requests++;
    state.headers.push({ path: req.url, agent: req.headers['user-agent'], session: req.headers['x-spar-session'] });
    const end = (status, data = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (options.secret && req.headers.authorization !== 'Bearer ' + options.secret) return end(401);
    if (options.redirect) {
      res.setHeader('Location', options.redirect);
      return end(302);
    }
    // stall: accept the health check and never answer it.
    if (req.url === '/health') return options.stall ? undefined : end(200, { status: 'ok' });
    if (req.url === '/v1/models') return end(200, { data: [{ id: 'fixture-qwen', context_length: 262144 }] });
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return end(404);
    state.posts++;
    if (state.inFlight || options.busy) {
      if (options.retryAfter) res.setHeader('Retry-After', options.retryAfter);
      return end(503);
    }
    state.inFlight++;
    state.maxConcurrency = Math.max(state.maxConcurrency, state.inFlight);
    state.closed = new Promise(resolve => res.once('close', () => {
      state.inFlight--;
      resolve();
    }));
    let body = '';
    for await (const chunk of req) body += chunk;
    if (options.secret && body.includes(options.secret)) return end(400);
    const chat = JSON.parse(body);
    if (!chat.stream) return end(400);
    state.chats.push(chat);
    if (options.refuseEffort && 'reasoning_effort' in chat) {
      await delay(options.refuseDelay || 0);
      return end(options.refuseEffort);
    }
    if (options.refuseAll) return end(options.refuseAll);
    if (options.hang) return;
    await delay(options.prefill || 0);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = event => res.write('data: ' + JSON.stringify(event) + '\r\n\r\n');
    const token = (content, finish_reason = null) => send({ model: options.reportedModel ?? chat.model, id: 'fixture-completion',
      choices: [{ delta: { content }, finish_reason }] });
    for (const reasoning_content of options.reasoning || []) {
      if (res.destroyed) return;
      send({ choices: [{ delta: { reasoning_content, content: '' } }] });
      if (options.hangAfterThought) return;
      await delay(options.thinkDelay || 0);
    }
    for (const part of options.parts || ['Blue ', 'Lake ', 'Supply']) {
      if (res.destroyed) return;
      token(part);
      await delay(options.delay || 0);
      if (options.drop) return res.destroy();
      if (options.error) { send({ error: { message: 'fixture error' } }); return res.end(); }
    }
    token('', options.length ? 'length' : 'stop');
    send({ choices: [], timings: options.timings, usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } });
    res.end(options.truncated ? 'data: [DO' : 'data: [DONE]\n\n');
  });
  return { server, state };
}

if (require.main === module) {
  const { server } = fixture(JSON.parse(process.env.SPAR_LOCAL_FIXTURE || '{}'));
  server.listen(0, '127.0.0.1', () => console.log(server.address().port));
}

module.exports = fixture;
