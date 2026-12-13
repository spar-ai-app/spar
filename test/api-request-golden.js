'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const anthropic = require('../lib/anthropic');
const budget = require('../lib/anthropic-budget');

async function capture() {
  const requests = [];
  const charge = budget.charge;
  const keyReader = () => 'fixture-secret';
  // Capture the outbound call without touching any real key, ledger or socket.
  budget.charge = async (_model, _bound, prepare) =>
    prepare()(new Date(Date.now() + 2 * 3600000).toISOString(), () => {}, 'Claude API');
  try {
    const fetch = async (url, { method, headers, body }) => {
      assert.equal(headers['x-api-key'], keyReader());
      requests.push({ url, method, headers: { ...headers, 'x-api-key': '[redacted]' }, body });
      const events = [
        { type: 'message_start', message: { usage: { input_tokens: 50 } } },
        { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Cedar.' } },
        { type: 'message_delta', delta: { stop_reason: requests.length === 1 ? 'max_tokens' : 'end_turn' },
          usage: { output_tokens: 10 } },
        { type: 'message_stop' },
      ];
      return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
    };
    const player = anthropic.makePlayer('claude-opus-5-5', { keyReader, fetch });
    await player.play({ prompt: 'A plain question about café trees.' });
    await player.play({ prompt: 'Find trees on the web.', web: true });
    assert.equal(requests.length, 3);
    return requests;
  } finally {
    budget.charge = charge;
  }
}

const fixture = path.join(__dirname, 'fixtures', 'anthropic-api-requests.json');
module.exports = async ok => {
  assert.deepEqual(await capture(), JSON.parse(fs.readFileSync(fixture, 'utf8')));
  ok('Anthropic plain, continuation and web requests match the wire bytes captured before extraction');
};

// Run against the pre-extraction code to generate the baseline fixture.
if (require.main === module) {
  const run = process.argv.includes('--capture-before')
    ? capture().then(requests => fs.writeFileSync(fixture, JSON.stringify(requests, null, 2) + '\n', { flag: 'wx' }))
    : module.exports(console.log);
  run.catch(error => { console.error(error); process.exitCode = 1; });
}
