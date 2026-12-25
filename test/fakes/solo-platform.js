'use strict';
// Loaded with --require. Stands in for another system in the spar process only, not in the players it starts.
// SOLO_PLATFORM: the platform to report. SOLO_CLOSED: the error code a closed pipe gives at the first write.
// SOLO_NO_PYTHON: the output watch sees a Linux pipe and finds no Python.
const path = require('node:path');

if (path.basename(process.argv[1] || '') === 'spar.js') {
  if (process.env.SOLO_PLATFORM) Object.defineProperty(process, 'platform', { value: process.env.SOLO_PLATFORM });
  if (process.env.SOLO_NO_PYTHON) {
    const watch = require('../../lib/output-watch'), real = watch.watchOutput;
    watch.watchOutput = (closed, options) => real(closed, { ...options, platform: 'linux',
      stat: { isFIFO: () => true, isSocket: () => false }, pythons: [] });
  }
  if (process.env.SOLO_CLOSED) {
    process.stdout.write = () => {
      setImmediate(() => process.stdout.emit('error', Object.assign(new Error('closed'), { code: process.env.SOLO_CLOSED })));
      return false;
    };
  }
  // SOLO_RETRY: Claude loses its session after "Half" and is asked again. This is the text of the second
  // try, and SOLO_RETRY_FAILS makes that try stop with an error after it.
  if (process.env.SOLO_RETRY !== undefined) {
    let tries = 0;
    require('../../lib/agents').AGENTS.claude.play = async ({ onText }) => {
      if (++tries === 1) {
        onText('Half');
        throw Object.assign(new Error('The session is gone.'), { lostSession: true });
      }
      const text = process.env.SOLO_RETRY;
      if (text) onText(text);
      if (process.env.SOLO_RETRY_FAILS) throw new Error('The second try stopped.');
      return { text, rawText: text, session: 'sess-retry' };
    };
  }
}

if (process.env.SOLO_ROUTER) {
  global.fetch = async url => {
    const [stage, status] = process.env.SOLO_ROUTER.split(':');
    if (status && url.endsWith('/' + stage)) return new Response(null, { status: Number(status) });
    if (url.endsWith('/key')) return Response.json({ data: { limit: 1, limit_remaining: 1 } });
    if (url.endsWith('/models')) return Response.json({ data: [
      { id: 'fixture/pond', pricing: { prompt: '0', completion: '0' }, context_length: 8192 },
    ] });
    const first = 'data: {"choices":[{"delta":{"content":"Blue"}}]}\n\n';
    const reason = process.env.SOLO_ROUTER;
    if (reason === 'disconnect') return new Response(first);
    return new Response(first + 'data: ' + JSON.stringify({ choices: [{ finish_reason: reason }] }) + '\n\ndata: [DONE]\n\n');
  };
}
