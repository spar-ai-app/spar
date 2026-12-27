'use strict';
// Claude API budget players: request bodies, stream parsing, prices, budget locking and settlement.
// Every request goes to an injected fetch. Nothing here opens a socket.
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const anthropic = require('../lib/anthropic');
const budget = require('../lib/anthropic-budget');
const { configure } = budget;
const { SYSTEM } = require('../lib/openrouter');

const key = 'fixture-budget-key-never-print';
const url = 'https://api.anthropic.com/v1/messages';
const stream = events => new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
const plain = (text, usage = { input_tokens: 50 }, stop = 'end_turn', output = 200) => stream([
  { type: 'message_start', message: { usage: { ...usage, output_tokens: 1 } } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
  { type: 'message_delta', delta: { stop_reason: stop }, usage: { output_tokens: output } },
  { type: 'message_stop' },
]);
// Thinking, a signature, a server web search with its result, a citation and a ping, around the text.
const searched = () => stream([
  { type: 'message_start', message: { usage: { input_tokens: 50, output_tokens: 1 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'private reasoning' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'c2lnbmF0dXJl' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'content_block_start', index: 1, content_block: { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: {} } },
  { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"query":"fixture"}' } },
  { type: 'content_block_stop', index: 1 },
  { type: 'content_block_start', index: 2, content_block: { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1',
    content: [{ type: 'web_search_result', title: 'Result', url: 'https://example.com', encrypted_content: 'opaque' }] } },
  { type: 'content_block_stop', index: 2 },
  { type: 'content_block_start', index: 3, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 3, delta: { type: 'citations_delta', citation: { type: 'web_search_result_location',
    url: 'https://example.com', title: 'Result', cited_text: 'cited words' } } },
  { type: 'content_block_delta', index: 3, delta: { type: 'text_delta', text: 'Final ' } },
  { type: 'content_block_delta', index: 3, delta: { type: 'text_delta', text: 'answer.' } },
  { type: 'content_block_stop', index: 3 },
  { type: 'ping' },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 200, server_tool_use: { web_search_requests: 1 } } },
  { type: 'message_stop' },
]);

module.exports = async ok => {
  // Model IDs, prices and request shapes need no budget storage.
  {
    const usage = { input_tokens: 1000, output_tokens: 2000, cache_read_input_tokens: 3000,
      cache_creation_input_tokens: 400, server_tool_use: { web_search_requests: 2 } };
    // Nanodollars: input, output, cache read, cache write, then two searches at $0.01.
    assert.equal(anthropic.usageCost('claude-fable-5-2', usage).cost, 1000 * 8000 + 2000 * 40000 + 3000 * 200 + 400 * 10000 + 2 * 1e7);
    assert.equal(anthropic.usageCost('claude-fable-5-2', usage).cost, 112600000);
    assert.equal(anthropic.usageCost('claude-opus-5-5', usage).cost, 67200000);
    assert.equal(anthropic.usageCost('claude-sonnet-5-5', usage).cost, 1000 * 2000 + 2000 * 10000 + 3000 * 100 + 400 * 2500 + 2 * 1e7);
    assert.equal(anthropic.usageCost('claude-haiku-5-5', usage).cost, 1000 * 100 + 2000 * 500 + 3000 * 10 + 400 * 125 + 2 * 1e7);
    // Haiku's top tier applies above 100K prompt tokens, counting cache reads; the other models have one rate.
    const long = { input_tokens: 100000, cache_read_input_tokens: 1, output_tokens: 2000 };
    assert.equal(anthropic.usageCost('claude-haiku-5-5', long).cost, 100000 * 500 + 50 + 2000 * 2500);
    assert.equal(anthropic.usageCost('claude-haiku-5-5', { ...long, cache_read_input_tokens: 0 }).cost, 100000 * 100 + 2000 * 500);
    assert.equal(anthropic.usageCost('claude-opus-5-5', long).cost, 100000 * 4000 + 400 + 2000 * 20000);
    assert.equal(anthropic.usageCost('claude-sonnet-5-5', { ...long, input_tokens: 900000 }).cost, 900000 * 2000 + 100 + 2000 * 10000);
    assert.equal(anthropic.usageCost('claude-fable-5-2', { input_tokens: 1, output_tokens: 1, server_tool_use: { web_search_requests: -1 } }), null);
    // Reservations: the prompt estimate plus the full output allowance. With web, usage is taken to be
    // cumulative over up to four sampling passes: the prompt 4 times, search results 1 + 2 + 3 = 6 times at
    // 25,000 tokens each, and three search fees, all at the top tier.
    assert.equal(anthropic.searchInput, 25000);
    assert.equal(anthropic.reservationFor('claude-fable-5-2', 1000, false), 1000 * 8000 + 128000 * 40000);
    assert.equal(anthropic.reservationFor('claude-fable-5-2', 1000, true), 4 * 1000 * 8000 + 6 * 25000 * 8000 + 128000 * 40000 + 3 * 1e7);
    assert.equal(anthropic.reservationFor('claude-fable-5-2', 0, true), 6350000000); // $6.35 before the prompt.
    assert.equal(anthropic.reservationFor('claude-opus-5-5', 1000, true), 4 * 1000 * 4000 + 6 * 25000 * 4000 + 128000 * 20000 + 3 * 1e7);
    assert.equal(anthropic.reservationFor('claude-sonnet-5-5', 1000, false), 1000 * 2000 + 128000 * 10000);
    assert.equal(anthropic.reservationFor('claude-sonnet-5-5', 1000, true), 4 * 1000 * 2000 + 6 * 25000 * 2000 + 128000 * 10000 + 3 * 1e7);
    assert.equal(anthropic.reservationFor('claude-haiku-5-5', 1000, false), 1000 * 100 + 128000 * 500);
    assert.equal(anthropic.reservationFor('claude-haiku-5-5', 1000, true), 4 * 1000 * 500 + 6 * 25000 * 500 + 128000 * 2500 + 3 * 1e7);
    // A Fable history long enough to be priced near the old reservation is still covered by the new one:
    // four passes over a 200,000-token prompt with three full results each time.
    const history = 200000;
    const worst = anthropic.usageCost('claude-fable-5-2', { input_tokens: 4 * history + 6 * 25000, output_tokens: 128000,
      server_tool_use: { web_search_requests: 3 } }).cost;
    assert.ok(anthropic.reservationFor('claude-fable-5-2', history, true) >= worst);
    assert.deepEqual(Object.fromEntries(anthropic.models.map(model => [model, anthropic.catalog[model].name])),
      { 'claude-fable-5-2': 'Claude Fable 5.2', 'claude-opus-5-5': 'Claude Opus 5.5',
        'claude-sonnet-5-5': 'Claude Sonnet 5.5', 'claude-haiku-5-5': 'Claude Haiku 5.5' });
    assert.throws(() => anthropic.makePlayer('claude-fable-5-2', { fetch: async () => assert.fail('no request') }), /injected key reader/);
    ok('Claude API prices cover input, output, cache reads and writes, the Haiku tier and web search fees, and reserve the worst case');
  }

  // A chat match records the same web value it sends to an API player, even when webExplicit is not a boolean.
  {
    const { play } = require('../lib/match');
    for (const [web, webExplicit, expected] of [[true, 1, true], [true, false, false], [false, true, false]]) {
      const sent = [];
      const agent = { id: 'anthropic', name: 'Fake API', color: 'purple', api: true,
        play: async options => { sent.push(options.web); return { text: 'Answer.', session: 'fake' }; } };
      const history = { turns: [], players: [{}, {}], git: {} };
      await play({ task: 'Question', leftAgent: agent, rightAgent: agent, web, webExplicit, turns: 1, quiet: true,
        noHistory: true, models: {}, efforts: {}, history, persistHistory: () => {} });
      assert.deepEqual(sent, [expected]);
      assert.equal(history.turns[0].attempts[0].web, expected);
    }
    ok('a chat match sends an API player the same web value it records for the attempt');
  }
  if (!process.getuid) return; // Budget storage requires POSIX ownership and modes.

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-budget-api-'));
  const dir = path.join(home, '.spar');
  const file = path.join(dir, 'anthropic-budget.json');
  const lock = path.join(dir, 'anthropic-budget.lock');
  const log = path.join(dir, 'anthropic-spend.log');
  const readBudget = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const nano = value => Math.round(value * 1e9);
  const original = { HOME: process.env.HOME, base: process.env.SPAR_TEST_ANTHROPIC_BASE_URL };
  const originalError = console.error;
  const until = () => new Date(Date.now() + 2 * 3600000).toISOString();
  let ns = '';
  if (process.platform === 'linux') ns = fs.readlinkSync('/proc/self/ns/pid');
  const scope = [os.hostname(), process.platform, ns].join(' ');
  const plantLock = pid => {
    fs.mkdirSync(lock, { mode: 0o700 });
    fs.writeFileSync(path.join(lock, 'owner'), JSON.stringify({ pid, scope, token: 'fixture-' + pid }), { mode: 0o600 });
  };
  try {
    process.env.HOME = home;
    delete process.env.SPAR_TEST_ANTHROPIC_BASE_URL;
    configure(['--cap', '100', '--until', until()], () => {});
    const requests = [];
    let respond = () => plain('Plain answer.');
    const fetch = async (target, options) => {
      requests.push({ url: target, headers: options.headers, body: JSON.parse(options.body) });
      return respond();
    };
    let keyReadUnderLock = false;
    const keyReader = () => {
      // The key is read before the budget lock is taken (checked for calls made one at a time).
      keyReadUnderLock ||= fs.existsSync(lock);
      return key;
    };
    const make = model => anthropic.makePlayer(model, { keyReader, fetch });

    {
      const write = fs.writeSync;
      const warnings = [];
      console.error = message => warnings.push(message);
      fs.writeSync = (fd, data, ...args) => {
        if (String(data).includes('"cost_usd"')) throw new Error('spend log full');
        return write(fd, data, ...args);
      };
      try {
        const reply = await budget.charge('fake', 10, () => async (until, settle) => {
          settle({ cost: 5 });
          return 'answer';
        }).catch(error => error.message);
        assert.equal(readBudget().spent_usd, 5 / budget.scale);
        assert.equal(reply, 'answer');
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /spend log.*missing/);
        const result = await make('claude-haiku-5-5').play({ prompt: 'Question', connector: true });
        assert.equal(result.text, 'Plain answer.');
        assert.equal(result.warnings.length, 1);
        assert.match(result.warnings[0], /spend log.*missing/);
        assert.equal(warnings.length, 1);
        assert.equal(nano(readBudget().spent_usd), 5 + nano(result.cost));
      } finally {
        fs.writeSync = write;
        console.error = originalError;
      }
      fs.unlinkSync(file);
      fs.unlinkSync(log);
      configure(['--cap', '100', '--until', until()], () => {});
      requests.length = 0;
      ok('a missing spend log line preserves settled replies and warns once');
    }

    // Two fresh processes replay the same persistent log on every pass.
    const run = require('util').promisify(require('child_process').execFile);
    const replay = `require(process.argv[1]).configure(['--off'], () => {})`;
    for (const count of [1, 50, 51, 200]) {
      const lines = Array.from({ length: count }, () => JSON.stringify({ settle_failed: true,
        reservation_id: require('crypto').randomUUID(), reservation: 1, cost: 2, exceeded_bound: true }));
      fs.writeFileSync(log, lines.join('\n') + '\n', { mode: 0o600 });
      const before = nano(readBudget().spent_usd);
      for (let pass = 1; pass <= 3; pass++) {
        const child = () => run(process.execPath, ['-e', replay, require.resolve('../lib/anthropic-budget')]);
        await Promise.all([child(), child()]);
        assert.equal(nano(readBudget().spent_usd), before + count, `${count} settlements, pass ${pass}`);
      }
      fs.unlinkSync(file);
      fs.unlinkSync(log);
      configure(['--cap', '100', '--until', until()], () => {});
    }
    ok('two processes replay 1, 50, 51 and 200 failed settlements three times without double counting');
    for (const model of anthropic.models) {
      const maxTokens = 128000;
      const thinking = model === 'claude-opus-5-5' || model === 'claude-sonnet-5-5';
      for (const web of [false, true]) {
        await make(model).play({ prompt: 'Question', web });
        const { url: target, headers, body } = requests.at(-1);
        assert.equal(target, url);
        assert.equal(headers['x-api-key'], key);
        assert.deepEqual(body, { model, system: SYSTEM, messages: [{ role: 'user', content: 'Question' }], stream: true,
          max_tokens: maxTokens, output_config: { effort: model === 'claude-haiku-5-5' ? 'low' : 'medium' },
          ...(thinking && { thinking: { type: 'adaptive' } }),
          ...(web && { tools: [{ type: 'web_search_20260209', name: 'web_search', max_uses: 3 }] }) });
        assert.doesNotMatch(JSON.stringify(body), /budget_tokens/);
      }
    }
    assert.deepEqual(requests.map(request => request.body.thinking ?? null), [null, null,
      { type: 'adaptive' }, { type: 'adaptive' }, { type: 'adaptive' }, { type: 'adaptive' }, null, null]);
    assert.deepEqual(requests.map(request => 'tools' in request.body), [false, true, false, true, false, true, false, true]);
    for (const model of ['claude-opus-5-5', 'claude-sonnet-5-5']) {
      await make(model).play({ prompt: 'Question', effort: 'high' });
      assert.deepEqual(requests.at(-1).body.output_config, { effort: 'high' });
      await assert.rejects(make(model).play({ prompt: 'Question', effort: 'extreme' }), /effort must be one of/);
    }
    assert.equal(keyReadUnderLock, false);
    ok('Claude API requests set max tokens and effort per model, adaptive thinking only for Opus and Sonnet, never budget_tokens, and the search tool only with web');

    respond = searched;
    const before = nano(readBudget().spent_usd);
    const searcher = make('claude-fable-5-2');
    const result = await searcher.play({ prompt: 'Search question', web: true });
    assert.equal(result.text, 'Final answer.\n\nSources:\n- Result: https://example.com');
    assert.equal(result.warnings, undefined);
    assert.equal(nano(result.cost), 50 * 8000 + 200 * 40000 + 1e7);
    assert.equal(nano(readBudget().spent_usd), before + 50 * 8000 + 200 * 40000 + 1e7);
    // The next turn sends the earlier reply back without its Sources list.
    respond = () => plain('Follow-up answer.');
    await searcher.play({ prompt: 'Follow-up', resume: result.session, web: true });
    assert.deepEqual(requests.at(-1).body.messages, [{ role: 'user', content: 'Search question' },
      { role: 'assistant', content: 'Final answer.' }, { role: 'user', content: 'Follow-up' }]);
    respond = searched;
    ok('a Claude API reply shows its Sources list but keeps it out of the conversation history');
    const beforeSolo = requests.length;
    respond = () => requests.length === beforeSolo + 1 ? plain('Half', undefined, 'max_tokens') : plain('More');
    const solo = await make('claude-haiku-5-5').play({ prompt: 'Name a boat', solo: true });
    assert.equal(requests.length, beforeSolo + 1, 'a solo limit never starts a second paid call');
    assert.equal(solo.text, 'Half');
    assert.equal(solo.incomplete, true);
    ok('a solo Claude API turn stops at the first output limit');
    const continuation = make('claude-haiku-5-5');
    const parts = ['Juniper ', 'Orchard ', 'Station'];
    const beforeContinuation = requests.length;
    respond = () => {
      const part = requests.length - beforeContinuation - 1;
      return plain(parts[part], undefined, part < 2 ? 'max_tokens' : 'end_turn');
    };
    const continued = await continuation.play({ prompt: 'Question' });
    assert.ok(continued.text === parts.join(''), 'all continuation text reaches the caller');
    assert.equal(continued.warnings, undefined);
    assert.equal(nano(continued.cost), 3 * (50 * 100 + 200 * 500));
    assert.deepEqual(requests.slice(beforeContinuation).map(request => request.body.messages.map(msg => msg.role)),
      [['user'], ['user', 'assistant', 'user'], ['user', 'assistant', 'user', 'assistant', 'user']]);
    assert.equal(requests.at(-2).body.messages[1].content, parts[0]);
    assert.match(requests.at(-1).body.messages.at(-1).content, /continue/i);
    respond = () => plain('Next answer');
    await continuation.play({ prompt: 'Next question', resume: continued.session });
    assert.deepEqual(requests.at(-1).body.messages.map(msg => msg.content), ['Question', parts.join(''), 'Next question']);
    let continuationCalls = 0;
    respond = () => ++continuationCalls === 1
      ? plain('Juniper ', undefined, 'max_tokens') : new Response('', { status: 429 });
    const partial = await continuation.play({ prompt: 'Continue despite a temporary error' });
    assert.equal(partial.text, 'Juniper');
    assert.match(partial.warnings[0], /could not finish/);
    assert.equal(nano(partial.cost), 50 * 100 + 200 * 500);
    respond = () => plain('Next answer');
    await continuation.play({ prompt: 'Next question', resume: partial.session });
    assert.deepEqual(requests.at(-1).body.messages.map(msg => msg.content),
      ['Continue despite a temporary error', 'Juniper ', 'Next question']);

    let brokenCalls = 0;
    const brokenPass = () => stream([
      { type: 'message_start', message: { usage: { input_tokens: 50, output_tokens: 1 } } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Grove' } },
      { type: 'message_delta', usage: { output_tokens: 10 } },
    ]);
    respond = () => ++brokenCalls === 1 ? plain('Juniper ', undefined, 'max_tokens') : brokenPass();
    const incomplete = await continuation.play({ prompt: 'Continue through a broken stream' });
    assert.equal(incomplete.text, 'Juniper Grove');
    assert.match(incomplete.warnings[0], /could not finish/);
    assert.equal(nano(incomplete.cost), 100 * 100 + 210 * 500);

    let abortCalls = 0;
    const controller = new AbortController();
    respond = () => {
      if (++abortCalls === 1) return plain('Juniper ', undefined, 'max_tokens');
      return brokenPass();
    };
    await assert.rejects(continuation.play({
      prompt: 'Cancel the continuation',
      signal: controller.signal,
      onOutput: () => {
        if (abortCalls === 2) controller.abort();
      },
    }), error => {
      assert.equal(nano(error.cost), 100 * 100 + 210 * 500);
      return true;
    });
    // An empty end_turn continuation keeps the text already received instead of throwing it away.
    let boundaryCalls = 0;
    respond = () => ++boundaryCalls === 1
      ? plain('Finished right at the boundary.', undefined, 'max_tokens')
      : stream([
          { type: 'message_start', message: { usage: { input_tokens: 50, output_tokens: 1 } } },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
          { type: 'message_stop' },
        ]);
    const boundary = await make('claude-haiku-5-5').play({ prompt: 'Boundary question' });
    assert.equal(boundary.text, 'Finished right at the boundary.');
    assert.equal(boundary.warnings, undefined);
    // Citations across continuations merge into one deduplicated Sources list.
    let citedCalls = 0;
    respond = () => ++citedCalls === 1
      ? stream([
          { type: 'message_start', message: { usage: { input_tokens: 50, output_tokens: 1 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'citations_delta', citation: { url: 'https://juniper.example/a', title: 'Juniper A' } } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'First half ' } },
          { type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 200 } },
          { type: 'message_stop' },
        ])
      : stream([
          { type: 'message_start', message: { usage: { input_tokens: 50, output_tokens: 1 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'citations_delta', citation: { url: 'https://juniper.example/a', title: 'Duplicate' } } },
          { type: 'content_block_delta', index: 0, delta: { type: 'citations_delta', citation: { url: 'https://orchard.example/b', title: 'Orchard B' } } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'second half.' } },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 200 } },
          { type: 'message_stop' },
        ]);
    const citedContinued = await make('claude-haiku-5-5').play({ prompt: 'Cited question', web: true });
    assert.equal(citedContinued.text,
      'First half second half.\n\nSources:\n- Juniper A: https://juniper.example/a\n- Orchard B: https://orchard.example/b');
    respond = () => plain('Partial', undefined, 'pause_turn');
    assert.deepEqual((await make('claude-opus-5-5').play({ prompt: 'Question' })).warnings,
      ['Claude Opus 5.5 paused before finishing its turn, so its reply may be incomplete.']);
    respond = () => stream([
      { type: 'message_start', message: { usage: { input_tokens: 50, output_tokens: 1 } } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'only thinking' } },
      { type: 'message_delta', delta: { stop_reason: 'pause_turn' }, usage: { output_tokens: 20 } },
      { type: 'message_stop' },
    ]);
    await assert.rejects(make('claude-opus-5-5').play({ prompt: 'Question' }),
      { message: 'Claude API stopped before returning a complete reply (stop reason: pause_turn).' });
    ok('Claude API streams keep only text through thinking, signature, search, result and citation events, and continue max_tokens and report pause_turn');

    // Text before and after a search is split by a new line. Text blocks that follow each other (a
    // citation splits a sentence into blocks) join with nothing added. Cited URLs are listed once each,
    // and a non-web URL is left out.
    const textBlock = (index, value, citation) => [
      { type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
      ...(citation ? [{ type: 'content_block_delta', index, delta: { type: 'citations_delta', citation } }] : []),
      { type: 'content_block_delta', index, delta: { type: 'text_delta', text: value } },
      { type: 'content_block_stop', index },
    ];
    respond = () => stream([
      { type: 'message_start', message: { usage: { input_tokens: 50, output_tokens: 1 } } },
      ...textBlock(0, 'Let me check.'),
      { type: 'content_block_start', index: 1, content_block: { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: {} } },
      { type: 'content_block_stop', index: 1 },
      { type: 'content_block_start', index: 2, content_block: { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [] } },
      { type: 'content_block_stop', index: 2 },
      ...textBlock(3, 'The sky is '),
      ...textBlock(4, 'blue', { type: 'web_search_result_location', url: 'https://sky.example/a', title: 'Sky\nfacts' }),
      ...textBlock(5, ' and ', { type: 'web_search_result_location', url: 'javascript:alert(1)', title: 'Bad' }),
      ...textBlock(6, 'wide.', { type: 'web_search_result_location', url: 'https://sky.example/a', title: 'Sky facts' }),
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 20, server_tool_use: { web_search_requests: 1 } } },
      { type: 'message_stop' },
    ]);
    assert.equal((await make('claude-opus-5-5').play({ prompt: 'Sky', web: true })).text,
      'Let me check.\nThe sky is blue and wide.\n\nSources:\n- Sky facts: https://sky.example/a');
    ok('Claude API puts text after a search on a new line, keeps cited sentences whole and lists cited web URLs once');

    // Any stop reason other than end_turn or stop_sequence warns, and an empty reply names its stop reason.
    respond = () => plain('I would rather not.', undefined, 'refusal');
    assert.deepEqual((await make('claude-fable-5-2').play({ prompt: 'Question' })).warnings,
      ['Claude Fable 5.2 declined to continue (stop reason: refusal), so its reply may be incomplete.']);
    respond = () => plain('Odd stop.', undefined, 'model_context_window_exceeded');
    assert.deepEqual((await make('claude-fable-5-2').play({ prompt: 'Question' })).warnings,
      ['Claude Fable 5.2 stopped for an unexpected reason (stop reason: model_context_window_exceeded), so its reply may be incomplete.']);
    respond = () => plain('Bounded.', undefined, 'stop_sequence');
    assert.equal((await make('claude-fable-5-2').play({ prompt: 'Question' })).warnings, undefined);
    let thinkingCalls = 0;
    respond = () => {
      assert.equal(++thinkingCalls, 1, 'a thinking-only pass must not be retried');
      return stream([
        { type: 'message_start', message: { usage: { input_tokens: 50, output_tokens: 1 } } },
        { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'thought until the limit' } },
        { type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 128000 } },
        { type: 'message_stop' },
      ]);
    };
    await assert.rejects(make('claude-fable-5-2').play({ prompt: 'Question' }), error => {
      assert.match(error.message, /stop reason: max_tokens/);
      assert.equal(nano(error.cost), 50 * 8000 + 128000 * 40000);
      return true;
    });
    assert.equal(thinkingCalls, 1);
    ok('Claude API warns on refusals and unexpected stops and stops a thinking-only output limit');

    // A refused request settles at zero. A broken stream settles from the latest usable usage.
    for (const status of [429, 529]) {
      const beforeRefused = readBudget();
      respond = () => new Response('{"type":"error"}', { status });
      const refused = await make('claude-fable-5-2').play({ prompt: 'Question', web: true }).catch(error => error);
      assert.equal(refused.message, `Claude API request failed (HTTP ${status}).`);
      assert.equal(refused.cost, 0);
      assert.equal(nano(readBudget().spent_usd), nano(beforeRefused.spent_usd));
      assert.equal(readBudget().calls, beforeRefused.calls + 1);
      assert.equal(JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').pop()).cost_usd, 0);
    }
    const beforeBroken = readBudget();
    respond = () => stream([{ type: 'message_start', message: { usage: { input_tokens: 50, output_tokens: 1 } } }]);
    const broken = await make('claude-haiku-5-5').play({ prompt: 'Broken' }).catch(error => error);
    const brokenCost = anthropic.reservationFor('claude-haiku-5-5', Buffer.byteLength(SYSTEM + 'Broken') + 80, false);
    assert.equal(broken.message, 'Claude API stopped before returning a complete reply.');
    assert.equal(nano(broken.cost), brokenCost);
    assert.equal(nano(readBudget().spent_usd), nano(beforeBroken.spent_usd) + brokenCost);
    // Summarised thinking streams far fewer characters than the thinking tokens billed, so a stream that
    // ends without final usage keeps the full reservation instead of an estimate from characters.
    const beforeSummarised = readBudget();
    respond = () => stream([
      { type: 'message_start', message: { usage: { input_tokens: 50, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Weighed the Blue Lake Supply options.' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Cedar.' } },
    ]);
    const summarised = await make('claude-opus-5-5').play({ prompt: 'Summarised' });
    const summarisedReservation = anthropic.reservationFor('claude-opus-5-5', Buffer.byteLength(SYSTEM + 'Summarised') + 80, false);
    assert.equal(summarised.text, 'Cedar.');
    assert.match(summarised.warnings[0], /could not finish/);
    assert.equal(nano(summarised.cost), summarisedReservation);
    assert.equal(nano(readBudget().spent_usd), nano(beforeSummarised.spent_usd) + summarisedReservation);
    assert.equal(JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').pop()).cost_usd, summarisedReservation / 1e9);
    ok('a Claude API stream that ends with thinking but no final usage keeps the full reservation and the partial text');
    respond = () => stream([
      { type: 'message_start', message: { usage: { input_tokens: 50, output_tokens: 1 } } },
      { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'Think for a moment.' } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Spruce.' } },
    ]);
    const startedReply = await make('claude-haiku-5-5').play({ prompt: 'Interrupted' });
    assert.equal(startedReply.text, 'Spruce.');
    assert.match(startedReply.warnings[0], /could not finish/);
    assert.equal(nano(startedReply.cost),
      anthropic.reservationFor('claude-haiku-5-5', Buffer.byteLength(SYSTEM + 'Interrupted') + 80, false));
    ok('a refused Claude API request settles at zero, a broken stream settles from usage, and the error carries the cost');

    const beforeBudgetRefusal = readBudget();
    fs.writeFileSync(file, JSON.stringify({ ...beforeBudgetRefusal, cap_usd: beforeBudgetRefusal.spent_usd + 0.0641 }));
    const beforeBudgetCalls = requests.length;
    respond = () => plain('Juniper.', undefined, 'max_tokens', 128000);
    const budgetPartial = await continuation.play({ prompt: 'Question' });
    assert.equal(requests.length, beforeBudgetCalls + 1);
    assert.equal(budgetPartial.text, 'Juniper.');
    assert.match(budgetPartial.warnings[0], /could not finish/);
    assert.equal(nano(budgetPartial.cost), 50 * 100 + 128000 * 500);
    fs.writeFileSync(file, JSON.stringify({ ...readBudget(), cap_usd: beforeBudgetRefusal.cap_usd }));
    ok('Claude API keeps the partial reply and cost when the budget refuses a continuation');

    const fetches = requests.length;
    fs.writeFileSync(file, JSON.stringify({ ...readBudget(), until: '2000-01-01T00:00:00.000Z' }));
    await assert.rejects(make('claude-fable-5-2').play({ prompt: 'Question' }), /budget has expired/);
    fs.writeFileSync(file, JSON.stringify({ ...readBudget(), until: until(), cap_usd: readBudget().spent_usd + 0.16 }));
    // Without web the shortest Fable turn is $0.16 plus the prompt, so $0.16 left is not enough.
    await assert.rejects(make('claude-fable-5-2').play({ prompt: 'Question' }), /exceed the remaining budget/);
    assert.equal(requests.length, fetches);
    ok('an expired or exceeded Claude API budget makes no request');

    configure(['--cap', '100', '--until', until()], () => {});
    let arrived = 0, open;
    const gate = new Promise(resolve => { open = resolve; });
    respond = async () => {
      if (++arrived === 2) open();
      await gate;
      return plain('Together.');
    };
    const start = readBudget();
    const pair = await Promise.all([make('claude-haiku-5-5').play({ prompt: 'One' }), make('claude-opus-5-5').play({ prompt: 'Two' })]);
    assert.deepEqual(pair.map(item => item.text), ['Together.', 'Together.']);
    const costs = [50 * 100 + 200 * 500, 50 * 4000 + 200 * 20000];
    assert.deepEqual(pair.map(item => nano(item.cost)), costs);
    assert.equal(nano(readBudget().spent_usd), nano(start.spent_usd) + costs[0] + costs[1]);
    assert.equal(readBudget().calls, start.calls + 2);
    assert.equal(fs.existsSync(lock), false);
    ok('two concurrent Claude API calls both succeed and their spend adds up');

    respond = () => plain('Recovered.');
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    plantLock(dead);
    assert.equal((await make('claude-haiku-5-5').play({ prompt: 'Question' })).text, 'Recovered.');
    assert.equal(fs.existsSync(lock), false);
    assert.equal(fs.existsSync(lock + '.clearing'), false);
    ok('a Claude API budget lock left by a dead process is recovered');

    // Crash leftovers: an ownerless lock (empty, or with a stale budget.json) and a .clearing folder are
    // cleared once they are older than 30 seconds, and left alone while they are fresh.
    const age = folder => {
      const old = new Date(Date.now() - 60000);
      fs.utimesSync(folder, old, old);
    };
    const previousWait = budget.setLockWait(200);
    try {
      // A fresh ownerless lock with a leftover file is left alone. (An empty folder is simply replaced,
      // since a lock built by this code always has its owner record.)
      fs.mkdirSync(lock, { mode: 0o700 });
      fs.writeFileSync(path.join(lock, 'budget.json'), '{}', { mode: 0o600 });
      await assert.rejects(make('claude-haiku-5-5').play({ prompt: 'Question' }), /budget is locked/);
      assert.equal(fs.existsSync(lock), true);
      fs.rmSync(lock, { recursive: true });
      for (const leftover of [null, 'budget.json']) {
        fs.mkdirSync(lock, { recursive: true, mode: 0o700 });
        if (leftover) fs.writeFileSync(path.join(lock, leftover), '{}', { mode: 0o600 });
        age(lock);
        assert.equal((await make('claude-haiku-5-5').play({ prompt: 'Question' })).text, 'Recovered.');
        assert.equal(fs.existsSync(lock), false);
      }
      plantLock(dead);
      fs.mkdirSync(lock + '.clearing', { mode: 0o700 });
      await assert.rejects(make('claude-haiku-5-5').play({ prompt: 'Question' }), /budget is locked/);
      age(lock + '.clearing');
      assert.equal((await make('claude-haiku-5-5').play({ prompt: 'Question' })).text, 'Recovered.');
      assert.equal(fs.existsSync(lock), false);
      assert.equal(fs.existsSync(lock + '.clearing'), false);
      // Nothing is left beside the lock: staging and released folders are removed.
      assert.deepEqual(fs.readdirSync(dir).filter(name => name.startsWith('anthropic-budget.lock')), []);
    } finally { budget.setLockWait(previousWait); }
    ok('an ownerless Claude API lock or a .clearing folder left by a crash is cleared after 30 seconds, not before');

    // A stale .clearing that is replaced by a fresh one between the age check and the move is put back.
    {
      const clearing = lock + '.clearing';
      const beside = () => fs.readdirSync(dir).filter(name => name.startsWith('anthropic-budget.lock'));
      fs.mkdirSync(clearing, { mode: 0o700 });
      age(clearing);
      const realRename = fs.renameSync;
      let swapped = false;
      fs.renameSync = (from, to) => {
        if (!swapped && from === clearing && String(to).endsWith('.old')) {
          swapped = true;
          fs.rmSync(clearing, { recursive: true });
          fs.mkdirSync(clearing, { mode: 0o700 });
          fs.writeFileSync(path.join(clearing, 'fresh'), '');
        }
        return realRename(from, to);
      };
      try { budget.discardStale(clearing); } finally { fs.renameSync = realRename; }
      assert.equal(swapped, true);
      assert.equal(fs.existsSync(path.join(clearing, 'fresh')), true);
      assert.deepEqual(beside(), ['anthropic-budget.lock.clearing']);
      budget.discardStale(clearing);
      assert.equal(fs.existsSync(clearing), true); // Fresh, so left alone.
      age(clearing);
      budget.discardStale(clearing);
      assert.deepEqual(beside(), []);
    }
    ok('a fresh .clearing folder that replaces a stale one just before it is moved is put back');

    // Staging and released folders left by a crash are swept once they are older than 30 seconds.
    {
      const { randomUUID } = require('crypto');
      const staleNew = `${lock}.${randomUUID()}.new`, staleOld = `${lock}.clearing.${randomUUID()}.old`;
      const freshNew = `${lock}.${randomUUID()}.new`, unrelated = `${lock}.notes.old`;
      for (const folder of [staleNew, staleOld, freshNew, unrelated]) fs.mkdirSync(folder, { mode: 0o700 });
      fs.writeFileSync(path.join(staleOld, 'budget.json'), '{}', { mode: 0o600 });
      for (const folder of [staleNew, staleOld, unrelated]) age(folder);
      assert.equal((await make('claude-haiku-5-5').play({ prompt: 'Question' })).text, 'Recovered.');
      assert.deepEqual([staleNew, staleOld, freshNew, unrelated].map(folder => fs.existsSync(folder)), [false, false, true, true]);
      for (const folder of [freshNew, unrelated]) fs.rmSync(folder, { recursive: true });
    }
    ok('Claude API lock staging and released folders older than 30 seconds are swept, and fresh or unrelated ones kept');

    // A lock held by a live process is never cleared. If settling cannot get the lock in time (shortened
    // here from 5 seconds), the full reservation stays in the budget.
    const warnings = [];
    console.error = message => warnings.push(message);
    const held = readBudget();
    const prompt = 'Held question';
    respond = () => {
      plantLock(process.pid);
      return plain('Unsettled.');
    };
    const waitBefore = budget.setLockWait(200);
    const unsettled = await make('claude-haiku-5-5').play({ prompt }).finally(() => budget.setLockWait(waitBefore));
    assert.equal(unsettled.text, 'Unsettled.');
    assert.equal(fs.existsSync(lock), true);
    fs.rmSync(lock, { recursive: true });
    const reservation = anthropic.reservationFor('claude-haiku-5-5',
      Buffer.byteLength(SYSTEM + prompt, 'utf8') + 16 + 64, false);
    assert.equal(nano(readBudget().spent_usd), nano(held.spent_usd) + reservation);
    assert.equal(JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').pop()).cost_usd, reservation / 1e9);
    assert.deepEqual(warnings, ['WARNING: Claude API spend could not be settled, so the full reservation stays in the budget.']);
    assert(!fs.readFileSync(log, 'utf8').includes(key));
    ok('a live Claude API budget lock is never cleared, and a failed settlement keeps the reservation');

    // A settle that fails on every try (a live lock holder here) after an overrun must not lose the overrun
    // or claim the budget is off.
    {
      const haiku = 'claude-haiku-5-5';
      const overrunReply = () => plain('Over.', { input_tokens: 100000 }, 'end_turn', 128000);
      const overrunCost = 100000 * 100 + 128000 * 500; // Above the reservation of a short prompt.
      const marks = () => fs.readdirSync(dir).filter(name => name.startsWith('anthropic-budget.json.overrun-'));
      const lastLog = () => JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').pop());
      const reserved = text => anthropic.reservationFor(haiku, Buffer.byteLength(SYSTEM + text, 'utf8') + 16 + 64, false);
      const fresh = () => { configure(['--cap', '100', '--until', until()], () => {}); warnings.length = 0; };
      const waitBefore = budget.setLockWait(100);
      try {
        // 1. Overrun, settle fails every time: the overrun is saved and the next reserve is refused.
        fresh();
        const start = readBudget();
        const text = 'Overrun question';
        assert.ok(overrunCost > reserved(text));
        respond = () => {
          plantLock(process.pid);
          return overrunReply();
        };
        assert.equal((await make(haiku).play({ prompt: text })).text, 'Over.');
        fs.rmSync(lock, { recursive: true });
        assert.equal(nano(readBudget().spent_usd), nano(start.spent_usd) + reserved(text));
        assert.notEqual(readBudget().until, '1970-01-01T00:00:00.000Z');
        assert.equal(lastLog().cost_usd, overrunCost / 1e9);
        assert.equal(lastLog().settle_failed, true);
        assert.equal(warnings.some(line => /now off/.test(line)), false);
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /could not be updated.*saved.*refuses further calls/);
        assert.equal(marks().length, 1);
        const markFile = path.join(dir, marks()[0]);
        assert.equal(fs.statSync(markFile).mode & 0o777, 0o600);
        const mark = JSON.parse(fs.readFileSync(markFile, 'utf8'));
        assert.deepEqual([mark.reservation, mark.cost, typeof mark.reservation_id], [reserved(text), overrunCost, 'string']);
        const sent = requests.length;
        respond = () => assert.fail('a refused call must not send a request');
        await assert.rejects(make(haiku).play({ prompt: 'Next' }), /switched off because an earlier call cost more/);
        assert.equal(requests.length, sent);
        assert.equal(nano(readBudget().spent_usd), nano(start.spent_usd) + overrunCost);
        assert.equal(readBudget().until, '1970-01-01T00:00:00.000Z');
        assert.deepEqual(marks(), []);
        await assert.rejects(make(haiku).play({ prompt: 'Again' }), /no budget set/);
        assert.deepEqual(fs.readdirSync(dir).filter(name => name.endsWith('.tmp')), []);

        // 2. The same overrun already applied (a crash before the marker was removed) is not counted twice.
        fresh();
        const id = '11111111-2222-4333-8444-555555555555';
        const again = readBudget();
        fs.writeFileSync(file, JSON.stringify({ ...again, reconciled: [...(again.reconciled ?? []), id] }));
        fs.writeFileSync(path.join(dir, 'anthropic-budget.json.overrun-' + id), JSON.stringify({ version: 1,
          reservation_id: id, reservation: 1000, cost: 5000000, exceeded_bound: false, time: new Date().toISOString() }), { mode: 0o600 });
        respond = () => plain('After a crash.');
        assert.equal((await make(haiku).play({ prompt: 'Next' })).text, 'After a crash.');
        assert.equal(nano(readBudget().spent_usd), nano(again.spent_usd) + 50 * 100 + 200 * 500);
        assert.deepEqual(marks(), []);

        // 3. Settle fails and the overrun is not above the reservation: the reservation stays, no off message.
        fresh();
        const small = readBudget();
        const quiet = 'Quiet question';
        respond = () => {
          plantLock(process.pid);
          return plain('Fine.');
        };
        await make(haiku).play({ prompt: quiet });
        fs.rmSync(lock, { recursive: true });
        assert.equal(nano(readBudget().spent_usd), nano(small.spent_usd) + reserved(quiet));
        assert.equal(readBudget().until, small.until);
        assert.deepEqual(marks(), []);
        assert.equal(lastLog().cost_usd, reserved(quiet) / 1e9);
        assert.equal(lastLog().settle_failed, true);
        assert.deepEqual(warnings, ['WARNING: Claude API spend could not be settled, so the full reservation stays in the budget.']);
        respond = () => plain('Still open.');
        assert.equal((await make(haiku).play({ prompt: 'Next' })).text, 'Still open.');

        // 4. Neither settle nor the marker can be written: the overrun is kept in memory and in the spend log,
        // the warning says so, and the next call applies it and is refused.
        const failBoth = async () => {
          respond = () => {
            plantLock(process.pid);
            return overrunReply();
          };
          const realRename = fs.renameSync;
          fs.renameSync = (from, to) => {
            if (String(to).includes('.overrun-')) throw Object.assign(new Error('read-only'), { code: 'EROFS' });
            return realRename(from, to);
          };
          try { await make(haiku).play({ prompt: text }); } finally { fs.renameSync = realRename; }
          fs.rmSync(lock, { recursive: true });
        };
        const ids = () => readBudget().reconciled ?? [];
        fresh();
        const blocked = readBudget();
        const idsBlocked = ids().length;
        await failBoth();
        assert.equal(warnings.some(line => /now off/.test(line)), false);
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /could not be updated or saved.*not off.*memory.*spend log.*next spar call.*another one.*applies it.*switches the budget off/);
        assert.deepEqual(marks(), []);
        assert.deepEqual(fs.readdirSync(dir).filter(name => name.endsWith('.tmp')), []);
        assert.equal(lastLog().cost_usd, overrunCost / 1e9);
        assert.equal(lastLog().settle_failed, true);
        // The log line carries the whole record, so another process can apply it.
        assert.deepEqual([typeof lastLog().reservation_id, lastLog().reservation, lastLog().cost, lastLog().exceeded_bound],
          ['string', reserved(text), overrunCost, true]);
        assert.equal(readBudget().until, blocked.until);
        const beforeRefusal = requests.length;
        respond = () => assert.fail('a refused call must not send a request');
        await assert.rejects(make(haiku).play({ prompt: 'Next' }), /switched off because an earlier call cost more/);
        assert.equal(requests.length, beforeRefusal);
        assert.equal(nano(readBudget().spent_usd), nano(blocked.spent_usd) + overrunCost);
        assert.equal(readBudget().until, '1970-01-01T00:00:00.000Z');
        assert.equal(ids().length, idsBlocked + 1);
        fresh(); // Setting the budget again must not count the same overrun a second time.
        assert.equal(ids().length, idsBlocked + 1);
        assert.equal(nano(readBudget().spent_usd), nano(blocked.spent_usd) + overrunCost);
        respond = () => plain('Checked.');
        assert.equal((await make(haiku).play({ prompt: 'Next' })).text, 'Checked.');

        // 4b. Setting the budget again applies the kept overrun, it never just forgets it.
        fresh();
        const kept = readBudget();
        await failBoth();
        warnings.length = 0;
        fresh();
        assert.equal(nano(readBudget().spent_usd), nano(kept.spent_usd) + overrunCost);
        assert.notEqual(readBudget().until, '1970-01-01T00:00:00.000Z');
        respond = () => plain('Checked again.');
        assert.equal((await make(haiku).play({ prompt: 'Next' })).text, 'Checked again.');
        const settledOnce = nano(readBudget().spent_usd);
        fresh();
        assert.equal(nano(readBudget().spent_usd), settledOnce);

        // 4c. The spend log cannot be written either: the warning says the overrun lives only in this process's
        // memory and never claims a log record. The next call in this process still applies it and is refused.
        fresh();
        const memoryOnly = readBudget();
        const realWrite = fs.writeSync;
        fs.writeSync = (fd, data, ...rest) => {
          if (typeof data === 'string' && data.includes('"settle_failed"')) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
          return realWrite(fd, data, ...rest);
        };
        warnings.length = 0;
        try { await failBoth(); } finally { fs.writeSync = realWrite; }
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /could not be updated or saved.*not off.*only in this spar process's memory.*lost when this process exits.*refuses further calls on this key in this process.*Check the budget.*spar keys budget/);
        assert.doesNotMatch(warnings[0], /kept in the memory|and in the spend log|saved in the spend log|another one|applies it/);
        assert.equal(lastLog().settle_failed, undefined); // No record of this overrun reached the log.
        assert.deepEqual(marks(), []);
        respond = () => assert.fail('a refused call must not send a request');
        await assert.rejects(make(haiku).play({ prompt: 'Next' }), /switched off because an earlier call cost more/);
        assert.equal(nano(readBudget().spent_usd), nano(memoryOnly.spent_usd) + overrunCost);

        // 6. A new spar process (empty memory) reads the overrun from the spend log and refuses.
        fresh();
        const crossed = readBudget();
        await failBoth();
        warnings.length = 0;
        const child = spawnSync(process.execPath, ['-e', `
          const budget = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'anthropic-budget'))});
          budget.charge('claude-haiku-5-5', 1000, () => async () => { console.log('SENT'); throw new Error('sent'); })
            .catch(error => console.log(error.message));`], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
        assert.doesNotMatch(child.stdout, /SENT/);
        assert.match(child.stdout, /switched off because an earlier call cost more/);
        assert.equal(nano(readBudget().spent_usd), nano(crossed.spent_usd) + overrunCost);
        assert.equal(readBudget().until, '1970-01-01T00:00:00.000Z');
        // The in-memory copy of this process was already applied by that child, and applies only once.
        fresh();
        assert.equal(nano(readBudget().spent_usd), nano(crossed.spent_usd) + overrunCost);
        // A settle_failed line that is not an overrun, or has no record, changes nothing.
        const idle = readBudget();
        fs.appendFileSync(log, JSON.stringify({ time: 't', model: haiku, cost_usd: 1, settle_failed: true }) + '\n');
        fs.appendFileSync(log, JSON.stringify({ time: 't', model: haiku, cost_usd: 1, settle_failed: true,
          reservation_id: '99999999-2222-4333-8444-555555555555', reservation: 900, cost: 800, exceeded_bound: false }) + '\n');
        // A real overrun that belongs to another key (key_id differs from this ledger's, which has none) is not applied.
        fs.appendFileSync(log, JSON.stringify({ time: 't', model: haiku, cost_usd: 1, settle_failed: true, key_id: 'someone-else',
          reservation_id: '88888888-2222-4333-8444-555555555555', reservation: 1000, cost: 5000000, exceeded_bound: false }) + '\n');
        respond = () => plain('Lines ignored.');
        assert.equal((await make(haiku).play({ prompt: 'Next' })).text, 'Lines ignored.');
        assert.equal(nano(readBudget().spent_usd), nano(idle.spent_usd) + 50 * 100 + 200 * 500);

        // 7. The settle write landed but releasing the lock failed: the overrun is settled once, with no marker,
        // no settle_failed line and no "not off yet" message, and it is not applied again later.
        fresh();
        const landed = readBudget();
        const idsLanded = ids().length;
        let failUnlock = false;
        respond = () => {
          failUnlock = true;
          return overrunReply();
        };
        const renameBefore = fs.renameSync;
        fs.renameSync = (from, to) => {
          if (failUnlock && from === lock && String(to).endsWith('.old')) throw Object.assign(new Error('busy'), { code: 'EPERM' });
          return renameBefore(from, to);
        };
        try { await make(haiku).play({ prompt: text }); } finally { fs.renameSync = renameBefore; failUnlock = false; }
        fs.rmSync(lock, { recursive: true, force: true }); // The failed release left this process's own lock behind.
        assert.equal(nano(readBudget().spent_usd), nano(landed.spent_usd) + overrunCost);
        assert.equal(readBudget().until, '1970-01-01T00:00:00.000Z');
        assert.equal(ids().length, idsLanded + 1);
        assert.deepEqual(marks(), []);
        assert.equal(lastLog().settle_failed, undefined);
        assert.equal(lastLog().cost_usd, overrunCost / 1e9);
        assert.deepEqual(warnings, ['WARNING: Claude API cost exceeded its reservation. The budget is now off.']);
        const afterLanding = nano(readBudget().spent_usd);
        fresh();
        respond = () => plain('Once.');
        assert.equal((await make(haiku).play({ prompt: 'Next' })).text, 'Once.');
        assert.equal(nano(readBudget().spent_usd), afterLanding + 50 * 100 + 200 * 500);

        // 8. An overrun that settles normally is remembered as applied, so a saved record for it never counts again.
        fresh();
        const idsNormal = ids().length;
        respond = overrunReply;
        await make(haiku).play({ prompt: text });
        assert.equal(ids().length, idsNormal + 1);
        assert.match(ids().at(-1), /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);

        // 5. The budget file is gone: the overrun is saved, and setting a new budget starts clean.
        fresh();
        respond = () => {
          fs.rmSync(file);
          return overrunReply();
        };
        await make(haiku).play({ prompt: text });
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /could not be updated.*saved/);
        assert.equal(marks().length, 1);
        respond = () => assert.fail('a refused call must not send a request');
        await assert.rejects(make(haiku).play({ prompt: 'Next' }), /budget file is missing/);
        fresh();
        assert.deepEqual(marks(), []);
        respond = () => plain('New budget.');
        assert.equal((await make(haiku).play({ prompt: 'Next' })).text, 'New budget.');
        // The old overrun's log line belongs to the budget that is gone, so it is not applied to the new one.
        assert.equal(nano(readBudget().spent_usd), 50 * 100 + 200 * 500);
      } finally { budget.setLockWait(waitBefore); }
      ok('a settle that fails after an overrun saves the overrun, refuses the next call until it is recorded, logs the real cost and never claims the budget is off');
    }

    // Availability needs the model's smallest reservation, with search when the run has web on.
    const runPlayers = require('../lib/hub/run-players');
    const runLeases = require('../lib/hub/run-leases');
    const originalHasKey = anthropic.hasKey;
    let keyChecks = 0, hasKey = true;
    anthropic.hasKey = () => { keyChecks++; return hasKey; };
    try {
      const fable = 'anthropic:claude-fable-5-2', haiku = 'anthropic:claude-haiku-5-5';
      const sonnet = 'anthropic:claude-sonnet-5-5';
      configure(['--cap', '100', '--until', until()], () => {});
      fs.writeFileSync(file, JSON.stringify({ ...readBudget(), cap_usd: readBudget().spent_usd + 1.3 }));
      assert.equal(runPlayers.budgetStatus(fable).ok, true); // $1.30 covers $0.16 without web.
      const webStatus = runPlayers.budgetStatus(fable, true);
      assert.equal(webStatus.ok, false);
      assert.match(webStatus.reason, /^Claude API budget has \$[\d.]+ left, less than the \$1\.39 one turn of this player needs\. Run spar keys budget anthropic --amount <usd> --expires <date>\./);
      fs.writeFileSync(file, JSON.stringify({ ...readBudget(), cap_usd: readBudget().spent_usd + 0.15 }));
      assert.equal(runPlayers.budgetStatus(fable).ok, false);
      assert.equal(runPlayers.budgetStatus(haiku).ok, true);
      const listing = runPlayers.budgetListing(sonnet, null);
      assert.equal(listing.available, true); // Sonnet needs $0.04 before the prompt without web.
      assert.equal(listing.billing, 'api_budget');
      assert.equal(runPlayers.budgetStatus(sonnet, true).ok, false); // $0.37 with web.
      fs.writeFileSync(file, JSON.stringify({ ...readBudget(), cap_usd: readBudget().spent_usd + 0.03 }));
      assert.equal(runPlayers.budgetListing(sonnet, null).available, false);
      assert.equal(runPlayers.budgetPlayer(fable).reason, runPlayers.budgetStatus(fable).reason);
      const player = runPlayers.budgetPlayer(haiku).agent;
      assert.equal(player.precheck(false).ok, true);
      fs.writeFileSync(file, JSON.stringify({ ...readBudget(), cap_usd: readBudget().spent_usd + 0.1 }));
      assert.equal(player.precheck(false).ok, true); // Haiku needs $0.002 without web.
      assert.equal(player.precheck(true).ok, false); // and $0.115 with it.
      assert.equal(player.precheck(1).ok, false); // A web value of 1 (as SQLite would store it) counts as web.
      assert.equal(player.precheck(0).ok, true);
      ok('a Claude API budget player is available only when the budget covers its smallest reservation, with or without web');

      // An effort name the Claude API does not accept is dropped for the model default; a valid one is kept.
      configure(['--cap', '100', '--until', until()], () => {});
      const sent = [];
      const originalMake = anthropic.makePlayer;
      anthropic.makePlayer = model => originalMake(model, { keyReader, fetch: async (target, options) => {
        sent.push(JSON.parse(options.body).output_config.effort);
        return plain('Effort.');
      } });
      try {
        const opus = runPlayers.budgetPlayer('anthropic:claude-opus-5-5').agent;
        assert.equal((await opus.play({ prompt: 'Question', effort: 'minimal' })).text, 'Effort.');
        await opus.play({ prompt: 'Question', effort: 'high' });
        await opus.play({ prompt: 'Question' });
        assert.deepEqual(sent, ['medium', 'high', 'medium']);
        assert.ok(opus.spent > 0);
      } finally { anthropic.makePlayer = originalMake; }
      ok('a Claude API budget player drops an effort name meant for another CLI and keeps a valid one');

      // The turn gets the same web value as the precheck: web 1 searches and is reserved as a web turn.
      const searchedTurns = [];
      anthropic.makePlayer = model => originalMake(model, { keyReader, fetch: async (target, options) => {
        searchedTurns.push('tools' in JSON.parse(options.body));
        return plain('Web.');
      } });
      try {
        const haikuPlayer = runPlayers.budgetPlayer(haiku).agent;
        await haikuPlayer.play({ prompt: 'Question', web: 1 });
        await haikuPlayer.play({ prompt: 'Question', web: 0 });
        assert.deepEqual(searchedTurns, [true, false]);
        // With $0.10 left, the web turn the precheck refuses is also refused when it is charged.
        fs.writeFileSync(file, JSON.stringify({ ...readBudget(), cap_usd: readBudget().spent_usd + 0.1 }));
        assert.equal(haikuPlayer.precheck(1).ok, false);
        await assert.rejects(haikuPlayer.play({ prompt: 'Question', web: 1 }), /exceed the remaining budget/);
        assert.equal(searchedTurns.length, 2);
      } finally { anthropic.makePlayer = originalMake; }
      ok('a Claude API budget turn and its precheck read the web value the same way');

      // Availability reflects a missing, added or deleted secret on the next listing.
      keyChecks = 0;
      hasKey = false;
      const missing = runPlayers.budgetStatus(haiku);
      assert.equal(missing.ok, false);
      assert.match(missing.reason, /spar keys add anthropic <alias>.*spar keys budget anthropic@<alias>/);
      hasKey = true;
      assert.equal(runPlayers.budgetStatus(haiku).ok, true);
      hasKey = false;
      assert.equal(runPlayers.budgetStatus(haiku).ok, false);
      assert.equal(keyChecks, 3);
      ok('the Claude API key check reflects secret changes on the next listing');
    } finally {
      anthropic.hasKey = originalHasKey;
    }

    assert.deepEqual(runPlayers.runBilling([{ billing: 'subscription' }]), ['subscription']);
    assert.deepEqual(runPlayers.runBilling([]), ['subscription']);
    assert.deepEqual(runPlayers.runBilling([{ billing: 'subscription' }, { billing: 'api_budget' }, { billing: 'api_budget' }]), ['api_budget']);
    // Legacy stored values from older hub rows still normalize to api_budget and count toward budget leases.
    assert.deepEqual(runPlayers.runBilling([{ billing: 'promo_api' }, { billing: 'api_budget' }]), ['api_budget']);
    assert.equal(runPlayers.normalizeBilling('promo_credit'), 'api_budget');
    const { summarize } = require('../lib/hub/run-status');
    const legacySummary = summarize({ run_id: 'legacy-1', status: 'completed', record: {
      started_at: '2026-12-07T00:00:00.000Z', ended_at: '2026-12-07T00:00:02.000Z',
      players: [{ side: 'left', id: 'anthropic:claude-fable-5-2' }],
      turns: [{ turn: 1, side: 'left', attempts: [{ started_at: '2026-12-07T00:00:00.000Z', ended_at: '2026-12-07T00:00:02.000Z', reply: 'ok', billing: 'promo_api' }] }]
    } });
    assert.deepEqual(legacySummary.billing, ['api_budget']);
    assert.equal(legacySummary.turns[0].billing, 'api_budget');
    const legacyRows = [{ resource: 'player:promo', run_id: 'r1' }, { resource: 'player:budget', run_id: 'r2' }, { resource: 'player:promo', run_id: 'r3' }];
    assert.equal(runLeases.busy(legacyRows, runLeases.budgetKey)?.run_id, 'r1');
    assert.equal(runLeases.busy(legacyRows.slice(0, 2), runLeases.budgetKey), null);
    const mixed = runPlayers.runBilling([{ billing: 'api_key' }, { billing: 'subscription' }, { billing: 'api_budget' }]);
    assert.deepEqual(mixed, ['api_key', 'api_budget']);
    // Every entry is one kind, so a check for a single kind still matches a run that used two.
    assert.ok(mixed.includes('api_budget') && mixed.every(kind => !kind.includes('+')));
    ok('run billing is a list of single kinds, normalizes legacy stored values, and lists both OpenRouter and Claude API budget players');
  } finally {
    console.error = originalError;
    if (original.HOME === undefined) delete process.env.HOME; else process.env.HOME = original.HOME;
    if (original.base !== undefined) process.env.SPAR_TEST_ANTHROPIC_BASE_URL = original.base;
    fs.rmSync(home, { recursive: true, force: true });
  }
};
