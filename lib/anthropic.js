'use strict';
const { randomUUID } = require('crypto');
const { SYSTEM, limitNotice } = require('./openrouter');
const budget = require('./anthropic-budget');
const api = require('./api-player');

// Prices in nanodollars per token (dollars per million tokens x 1000), from Anthropic's model docs.
// Each tier lists input, output, cache read and 5-minute cache write. Only Haiku has a second tier,
// used when the prompt (input plus cache reads and writes) is over `tier` tokens.
const rates = (input, output, cacheRead, cacheWrite) => Object.freeze({ input, output, cacheRead, cacheWrite });
// `thinking` means spar sends thinking: { type: 'adaptive' }. Fable always thinks and must not be sent a
// thinking parameter, so it is false there; its thinking still counts as output and fits in maxTokens.
const catalog = Object.freeze({
  'claude-fable-5-2': Object.freeze({ name: 'Claude Fable 5.2', prices: Object.freeze([rates(8000, 40000, 200, 10000)]),
    maxTokens: 128000, thinking: false, effort: 'medium' }),
  'claude-opus-5-5': Object.freeze({ name: 'Claude Opus 5.5', prices: Object.freeze([rates(4000, 20000, 400, 5000)]),
    maxTokens: 128000, thinking: true, effort: 'medium' }),
  'claude-sonnet-5-5': Object.freeze({ name: 'Claude Sonnet 5.5', prices: Object.freeze([rates(2000, 10000, 100, 2500)]),
    maxTokens: 128000, thinking: true, effort: 'medium' }),
  'claude-haiku-5-5': Object.freeze({ name: 'Claude Haiku 5.5', prices: Object.freeze([rates(100, 500, 10, 125), rates(500, 2500, 50, 625)]),
    tier: 100000, maxTokens: 128000, thinking: false, effort: 'low' }),
});
const models = Object.keys(catalog);
const searchFee = 10000000; // $10 per 1000 web searches.
const webSearch = Object.freeze({ type: 'web_search_20260209', name: 'web_search', max_uses: 3 });
// Result tokens reserved per search, billed as input. This is the estimate's cap for one search result;
// it is not confirmed from Anthropic's docs that a result can never be larger.
const searchInput = 25000;
const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];
const isAnthropic = id => typeof id === 'string' && id.startsWith('anthropic:');
const codeRefusal = 'Claude API players can only play chat matches.';

function rate(model, tokens) {
  const { prices, tier } = catalog[model];
  return prices[tier && tokens > tier ? 1 : 0];
}

function usageCost(model, usage) {
  const { input_tokens: input, output_tokens: output } = usage;
  const reads = usage.cache_read_input_tokens ?? 0;
  const writes = usage.cache_creation_input_tokens ?? 0;
  const tools = usage.server_tool_use;
  if (tools != null && (typeof tools !== 'object' || Array.isArray(tools))) return null;
  const searches = tools?.web_search_requests ?? 0;
  if (![input, output, reads, writes, searches].every(n => Number.isSafeInteger(n) && n >= 0)) return null;
  const total = input + reads + writes;
  const price = rate(model, total);
  const cost = input * price.input + reads * price.cacheRead + writes * price.cacheWrite + output * price.output +
    searches * searchFee;
  return Number.isSafeInteger(cost) ? { input: total, output, searches, cost } : null;
}

// The most a request can cost: the prompt estimate in UTF-8 bytes (never fewer than its tokens) plus the
// full output allowance, which includes thinking. With web search on, the turn can sample up to
// max_uses + 1 times, and usage is taken to be cumulative: every pass bills the prompt again plus every
// earlier search result. So the prompt is reserved max_uses + 1 times and results 1 + 2 + ... + max_uses
// times, each at searchInput tokens, plus every search fee, all at the top tier.
function reservationFor(model, input, web, maxTokens = catalog[model].maxTokens) {
  const { prices } = catalog[model];
  const top = prices.at(-1);
  if (!web) {
    const price = rate(model, input);
    return input * price.input + maxTokens * price.output;
  }
  const uses = webSearch.max_uses;
  return (uses + 1) * input * top.input + (uses * (uses + 1) / 2) * searchInput * top.input +
    maxTokens * top.output + uses * searchFee;
}

function requestBody(model, { system, messages, effort, web, maxTokens = catalog[model].maxTokens }) {
  const { thinking } = catalog[model];
  return { model, system, messages, stream: true, max_tokens: maxTokens,
    ...(thinking && { thinking: { type: 'adaptive' } }),
    output_config: { effort },
    ...(web === true && { tools: [{ ...webSearch }] }) };
}

// Cited web pages as a Sources list under the reply. Only http and https URLs are kept.
function sourceList(citations) {
  if (!citations.size) return '';
  const lines = [...citations].map(([url, title]) => `- ${title ? title.replace(/\s+/g, ' ').trim() + ': ' : ''}${url}`);
  return '\n\nSources:\n' + lines.join('\n');
}

// Builds the reply from text blocks and deltas. Text that resumes after another block starts on a new
// line. Cited URLs are listed after the text.
async function readReply(response, { onText }) {
  const requestId = response.headers.get('request-id');
  const status = response.status;
  if (!response.ok) {
    const detail = status === 400 ? await response.text().catch(() => '') : '';
    if (!detail) await response.body?.cancel().catch(() => {});
    return { status, requestId, budgetUnavailable: status === 401 || status === 403 || /credit balance/i.test(detail),
      evidence: { refusal: status } };
  }
  let text = '', buffer = '', usage = {}, started = false, complete = false, finalUsage = false, stopReason = null;
  let afterOther = false;
  const citations = new Map();
  const decoder = new TextDecoder();
  function read(line) {
    if (!line.startsWith('data:')) return;
    const event = JSON.parse(line.slice(5));
    if (event.type === 'error') throw new Error('stream error');
    if (event.type === 'message_start') {
      started = true;
      usage = { ...(event.message?.usage || {}) };
    }
    if (event.type === 'content_block_start') {
      const block = event.content_block;
      if (block?.type !== 'text') afterOther = true;
      else if (afterOther) {
        if (text && !text.endsWith('\n')) text += '\n';
        afterOther = false;
      }
      if (block?.type === 'text' && typeof block.text === 'string') text += block.text;
    }
    if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta' &&
        typeof event.delta.text === 'string') text += event.delta.text;
    if (event.type === 'content_block_delta' && event.delta?.type === 'citations_delta') {
      const { url, title } = event.delta.citation || {};
      if (typeof url === 'string' && /^https?:\/\/[^\s]+$/i.test(url) && !citations.has(url)) {
        citations.set(url, typeof title === 'string' ? title : '');
      }
    }
    if (event.type === 'message_delta') {
      if (typeof event.delta?.stop_reason === 'string') stopReason = event.delta.stop_reason;
      if (event.usage != null) {
        if (typeof event.usage !== 'object' || Array.isArray(event.usage)) throw new Error('invalid usage');
        for (const [key, value] of Object.entries(event.usage)) {
          if (value != null) usage[key] = value;
        }
        finalUsage ||= started && Number.isSafeInteger(event.usage.output_tokens) && event.usage.output_tokens >= 0;
      }
    }
    if (event.type === 'message_stop') complete = true;
  }
  let reachedEof = false;
  try {
    for await (const chunk of response.body) {
      onText();
      buffer += decoder.decode(chunk, { stream: true });
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        read(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
      }
    }
    read(buffer + decoder.decode());
    // A cancel that cuts the stream throws above. A drained stream's final usage stays valid evidence.
    reachedEof = true;
  } catch {
    complete = false;
    await response.body?.cancel().catch(() => {});
  }
  // A clean EOF can carry final billing usage even when the reply lacks message_stop.
  const evidence = reachedEof && started && finalUsage ? { usage,
    input: usage.input_tokens + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0),
    output: usage.output_tokens } : null;
  return { text, citations: [...citations], stopReason, status, requestId, evidence, failed: !complete };
}

const provider = 'anthropic';
const adapter = {
  provider,
  label: 'Claude API',
  catalog: { models: catalog, priceRevision: '2026-12-12', limits: { webSearches: webSearch.max_uses },
    capabilities: { web: true, code: false, efforts } },
  prepare({ model, messages, options: { effort, web } }) {
    const input = Buffer.byteLength(SYSTEM, 'utf8') +
      messages.reduce((sum, msg) => sum + Buffer.byteLength(msg.content, 'utf8') + 16, 64);
    const withOutput = maxTokens => ({ model, input, web: web === true, maxTokens, withOutput,
      body: JSON.stringify(requestBody(model, { system: SYSTEM, messages, effort, web, maxTokens })) });
    return withOutput(catalog[model].maxTokens);
  },
  bound: ({ model, input, web, maxTokens }) => reservationFor(model, input, web, maxTokens),
  // With web search on, the whole turn is reserved at the top price tier.
  output: ({ model, input, web, maxTokens }) => ({ tokens: maxTokens,
    rate: (web ? catalog[model].prices.at(-1) : rate(model, input)).output }),
  limit: (prepared, tokens) => prepared.withOutput(tokens),
  request: ({ body }, secret) => ({
    url: 'https://api.anthropic.com/v1/messages',
    method: 'POST',
    headers: { 'x-api-key': secret, 'anthropic-version': '2026-10-21', 'content-type': 'application/json' },
    body,
  }),
  read: readReply,
  actual(evidence, { model }) {
    if (!evidence) return null;
    // Authentication, rate limiting and Anthropic's overload response explicitly refuse the request.
    if ([401, 403, 429, 529].includes(evidence.refusal)) return 0;
    return evidence.usage ? usageCost(model, evidence.usage)?.cost ?? null : null;
  },
};

// A stop reason from the API, safe to show in a message.
const stopReasons = new Set(['end_turn', 'stop_sequence', 'max_tokens', 'pause_turn', 'refusal',
  'model_context_window_exceeded', 'tool_use']);
const reasonName = reason => stopReasons.has(reason) ? reason : 'unknown';

function makePlayer(model, options) {
  if (!Object.hasOwn(catalog, model)) throw new Error(`Unknown Claude API model. Allowed models: ${models.join(', ')}.`);
  const { name } = catalog[model];
  const conversations = new Map();
  const runner = api.createRunner(adapter, options);
  return {
    id: provider, model, name, color: 'purple', api: true, spent: 0,
    get budgetKey() { return runner.key; },
    budgetStatus: runner.budgetStatus,
    async play({ prompt, resume, connector, solo, onStep, onText, onMode, code, web, effort, provenance, signal, onOutput }) {
      if (code) throw new Error(codeRefusal);
      const level = effort ?? catalog[model].effort;
      if (!efforts.includes(level)) throw new Error(`Claude API effort must be one of ${efforts.join(', ')}.`);
      const session = resume && conversations.has(resume) ? resume : randomUUID();
      const messages = [...(conversations.get(session) || []), { role: 'user', content: prompt }];
      let text = '', total = 0, stopReason;
      const citations = new Map();
      const warnings = [];
      let limited;
      const request = async () => {
        try {
          const reply = await runner.run({ model, messages, signal, onMode, onStep, onOutput, onWarning: warning => warnings.push(warning),
            options: { effort: level, web, previousText: text } });
          total += reply.cost;
          limited = reply.outputLimit;
          this.spent += reply.cost / budget.scale;
          const reason = reasonName(reply.stopReason);
          const failed = reply.failed || (stopReason !== 'max_tokens' && !reply.text.trim());
          if (failed && !text.trim() && !reply.text.trim()) {
            const detail = reply.stopReason ? ` (stop reason: ${reason})` : '';
            throw new Error(`Claude API stopped before returning a complete reply${detail}.` +
              (limited ? ' ' + limitNotice(limited, 'the Claude API budget') : ''));
          }
          return { ...reply, stopReason: reason, failed };
        } catch (error) {
          total += error.cost ?? 0;
          this.spent += (error.cost ?? 0) / budget.scale;
          error.cost = total / budget.scale;
          for (const [citedUrl, title] of error.partialCitations ?? []) {
            if (!citations.has(citedUrl)) citations.set(citedUrl, title);
          }
          const partial = error.partialText ?? (text.trim() ? text : undefined);
          if (partial?.trim()) error.partialText = partial.trim() + sourceList(citations);
          throw error;
        }
      };
      const originalLength = messages.length;
      let couldNotFinish = false;
      do {
        let result;
        try {
          result = await request();
        } catch (error) {
          if (stopReason !== 'max_tokens' || signal?.aborted || (connector && error.keyRemoved)) throw error;
          couldNotFinish = true;
          break;
        }
        text = result.combined;
        for (const [citedUrl, title] of result.citations) {
          if (!citations.has(citedUrl)) citations.set(citedUrl, title);
        }
        stopReason = result.stopReason;
        if (result.failed || (stopReason === 'max_tokens' && (solo || !result.text.trim()))) {
          couldNotFinish = true;
          break;
        }
        if (stopReason === 'max_tokens') {
          messages.push({ role: 'assistant', content: result.text });
          messages.push({ role: 'user', content: 'Continue your reply exactly where you stopped. Do not repeat any previous text.' });
        }
      } while (stopReason === 'max_tokens');
      const complete = !couldNotFinish && ['end_turn', 'stop_sequence'].includes(stopReason);
      if (couldNotFinish) {
        warnings.push(`${name} could not finish its reply.`);
      } else if (stopReason === 'pause_turn') {
        warnings.push(`${name} paused before finishing its turn, so its reply may be incomplete.`);
      } else if (stopReason === 'refusal') {
        warnings.push(`${name} declined to continue (stop reason: refusal), so its reply may be incomplete.`);
      } else if (stopReason !== 'end_turn' && stopReason !== 'stop_sequence') {
        warnings.push(`${name} stopped for an unexpected reason (stop reason: ${reasonName(stopReason)}), so its reply may be incomplete.`);
      }
      // The history keeps the reply without its Sources list, so the next turn does not send the list
      // back as if the model wrote it. The caller gets the reply with the list.
      if (text.trim()) conversations.set(session, [...messages.slice(0, originalLength), { role: 'assistant', content: text }]);
      const reply = text + sourceList(citations);
      if (provenance) provenance.system_prompt = SYSTEM;
      onText?.(reply);
      return { text: reply.trim(), rawText: reply, session, cost: total / budget.scale,
        ...(!complete && { incomplete: true }), ...(warnings.length && { warnings }) };
    },
  };
}

const hasKey = (keyReader, key) => api.hasKey(provider, keyReader, key);

module.exports = { adapter, catalog, codeRefusal, efforts, isAnthropic, makePlayer, models, hasKey, usageCost, reservationFor, requestBody,
  searchFee, searchInput };
