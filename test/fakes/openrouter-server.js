'use strict';
// Stand-in for OpenRouter: /models with prices, /key with credit, /chat/completions streaming a reply with a cost.
const http = require('http'), fs = require('fs'), path = require('path');
const state = process.argv[2];
let n = 0;
http.createServer((req, res) => {
  let body = ''; req.on('data', d => { body += d; });
  req.on('end', () => {
    if (req.url.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      const pricing = { prompt: '0.000002', completion: '0.00001' };
      const models = ['google/gemini-test', 'google/gemini-cutoff', 'google/gemini-cutoff-finish',
        'google/gemini-cutoff-text', 'google/gemini-cutoff-tail', 'fixture/grove'];
      return res.end(JSON.stringify({ data: models.map(id => ({ id, pricing, top_provider: { max_completion_tokens: 32000 } })) }));
    }
    if (req.headers.authorization !== 'Bearer sk-or-test') { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"error":{"message":"bad key"}}'); }
    if (req.url.endsWith('/key')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: { limit: 1, limit_remaining: 1 } }));
    }
    const j = JSON.parse(body); n++;
    fs.appendFileSync(path.join(state, 'or-requests.log'), JSON.stringify({ model: j.model, messages: j.messages.length, plugins: j.plugins || null }) + '\n');
    const text = `- the plan ignores the budget\n<answer>Version from Gemini ${n}</answer>\nVERDICT: REVISE: budget`;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const half = Math.floor(text.length / 2);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text.slice(0, half) } }] })}\n\n`);
    // A provider that fails after the reply has started: the status is already 200, so the error arrives in the stream.
    if (j.model === 'google/gemini-cutoff') {
      res.write(`data: ${JSON.stringify({ error: { code: 502, message: 'Provider disconnected' }, choices: [{ delta: { content: '' }, finish_reason: 'error' }] })}\n\n`);
      return res.end('data: [DONE]\n\n');
    }
    // Other shapes of the same failure: no error object, an error that is plain text, and a last line with no line break.
    const cut = /^google\/gemini-cutoff-(\w+)$/.exec(j.model)?.[1];
    if (cut === 'finish') { res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '' }, finish_reason: 'error' }] })}\n\n`); return res.end('data: [DONE]\n\n'); }
    if (cut === 'text') { res.write(`data: ${JSON.stringify({ error: 'upstream timeout' })}\n\n`); return res.end('data: [DONE]\n\n'); }
    if (cut === 'tail') return res.end(`data: ${JSON.stringify({ error: { message: 'Provider disconnected' } })}`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text.slice(half) } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: j.model === 'fixture/grove' ? 'length' : 'stop' }], usage: { cost: 0.0123 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
}).listen(0, '127.0.0.1', function () { process.stdout.write(String(this.address().port) + '\n'); });
